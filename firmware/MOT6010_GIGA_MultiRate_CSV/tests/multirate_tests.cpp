#include "Arduino.h"
#include "MockI2C.h"
#define MOT_I2C_BACKEND MockI2C
#include "../AutoSelectApp.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <functional>
#include <iostream>
#include <map>
#include <stdexcept>
#include <string>
#include <vector>

[[maybe_unused]] static unsigned cases = 0;
[[maybe_unused]] static AutoSelectApp* reportingApp = nullptr;
[[maybe_unused]] static uint32_t observedQualityAge = 0;
[[maybe_unused]] static void check(bool yes, const char* reason) { if (!yes) throw std::runtime_error(reason); }
[[maybe_unused]] static void resetHost() {
  fakeUs=0; busLow=false; digitalReadHook=nullptr; serialTextHook=nullptr;
  pinModes.clear(); Serial=MockSerial{};
}
[[maybe_unused]] static void test(const char* name,const std::function<void()>& body) {
  resetHost(); body(); ++cases; std::cout<<"PASS "<<name<<'\n';
}
[[maybe_unused]] static void ideal(AutoSelectApp& app) { app.bus.hardware.wireClockTiming=true; }
[[maybe_unused]] static void pollFor(AutoSelectApp& app,uint32_t durationUs) {
  const uint32_t started=micros();
  while (static_cast<uint32_t>(micros()-started)<durationUs) { app.poll(); delayMicroseconds(50); }
}
[[maybe_unused]] static bool qualityRegister(int reg) { return reg==0x17 || reg==0x14 || reg==0x13; }
[[maybe_unused]] static unsigned reads(const MockI2C& hw,int ch,int reg,size_t from=0) {
  unsigned total=0;
  for (size_t i=from;i<hw.operations.size();++i) {
    const auto& op=hw.operations[i];
    if (op.reading && op.addr==MOT_SENSOR_ADDR && op.ch==ch && op.reg==reg && op.code==I2C_OK) ++total;
  }
  return total;
}
[[maybe_unused]] static void moving(AutoSelectApp& app) {
  app.bus.hardware.sensorValueHook=[](int ch,uint8_t reg) {
    if(reg==0x02)return 0x80;
    if(reg==0x12)return 0x1E;
    if(reg==0x03)return 0x23;
    if(reg==0x04)return 0xDC;
    if(reg==0x17)return 40+ch;
    if(reg==0x14)return 17+ch;
    if(reg==0x13)return 90+ch;
    return 0;
  };
}
[[maybe_unused]] static void until(AutoSelectApp& app,const std::function<bool()>& predicate,uint32_t limitUs) {
  const uint32_t started=micros();
  while(!predicate() && static_cast<uint32_t>(micros()-started)<limitUs) {
    app.poll(); delayMicroseconds(50);
  }
  check(predicate(),"timed out waiting for expected multirate transition");
}
[[maybe_unused]] static std::vector<std::string> rowCells(const std::string& report,
                                                        const char* section,unsigned ch) {
  const auto sectionAt=report.find(section);check(sectionAt!=std::string::npos,"output section missing");
  const std::string prefix="CH"+std::to_string(ch)+"  ";
  const auto begin=report.find(prefix,sectionAt);check(begin!=std::string::npos,"output channel missing");
  const auto end=report.find('\n',begin);std::istringstream row(report.substr(begin,end-begin));
  std::vector<std::string> cells;for(std::string cell;row>>cell;)cells.push_back(cell);return cells;
}
[[maybe_unused]] static uint32_t countGood(const std::string& cell) {
  return static_cast<uint32_t>(std::stoul(cell.substr(0,cell.find('/'))));
}
[[maybe_unused]] static uint32_t displayedRate(const std::string& cell) {
  return static_cast<uint32_t>(std::stod(cell)*10.0+0.5);
}
[[maybe_unused]] static uint32_t expectedRate(uint32_t count,uint32_t elapsed) {
  return static_cast<uint32_t>((static_cast<uint64_t>(count)*10000000ULL+elapsed/2)/elapsed);
}

int main(){try{
#ifdef MOT_MULTI_FULL_QUALIFY
  test("default copied five-second qualification checks motion and quality independently",[]{
    check(MOT_QUALIFY_DURATION_MS==5000UL && MOT_MOTION_INTERVAL_US==10000UL &&
              MOT_QUALITY_INTERVAL_US==100000UL,"default copied timings changed");
    AutoSelectApp app;ideal(app);const auto start=millis();app.begin();
    check(app.qualifiedCount==8 && static_cast<uint32_t>(millis()-start)>=40000UL,
          "default five-second per-channel qualification did not complete");
    for(const auto& c:app.channel)
      check(c.qualifyValid>=490 && c.qualifyValid<=505 &&
                c.qualifyQualityValid>=49 && c.qualifyQualityValid<=51,
            "qualification still reads quality at the motion rate or skipped it");
  });
#else
  test("motion protocol performs no quality reads and quality protocol updates atomically",[]{
    AutoSelectApp app;ideal(app);check(app.bus.resetAndVerify("test"),"cannot start test bus");moving(app);
    Sample motion;const auto from=app.bus.hardware.operations.size();
    check(app.protocol.readMotion(3,motion,1) && motion.valid && motion.dx==291 && motion.dy==-292,
          "motion-only protocol changed signed axes or failed");
    for(size_t i=from;i<app.bus.hardware.operations.size();++i)
      check(!app.bus.hardware.operations[i].reading ||
                app.bus.hardware.operations[i].addr!=MOT_SENSOR_ADDR ||
                !qualityRegister(app.bus.hardware.operations[i].reg),
            "motion-only path reads a quality register");
    QualitySample quality;
    check(app.protocol.readQuality(3,quality,1) && quality.valid &&
              quality.frameAvg==43 && quality.shutter==20 && quality.iqa==93,
          "independent quality protocol did not map all fields");
    app.bus.hardware.faultHook=[](bool reading,uint8_t addr,int,int reg)->int{
      return reading && addr==MOT_SENSOR_ADDR && reg==0x13 ? I2C_SHORT_READ : -1;
    };
    check(!app.protocol.readQuality(3,quality,1) && !quality.valid,
          "partly read quality tuple remained valid");
  });

  test("each channel gets configured motion and quality rates without counting cached displays",[]{
    AutoSelectApp app;ideal(app);app.begin();moving(app);
    const auto from=app.bus.hardware.operations.size(); const auto start=micros();
    pollFor(app,2400000UL);const double elapsed=static_cast<uint32_t>(micros()-start)/1000000.0;
    const double motionTarget=1000000.0/MOT_MOTION_INTERVAL_US,qualityTarget=1000000.0/MOT_QUALITY_INTERVAL_US;
    for(unsigned ch=0;ch<8;++ch) {
      const auto m=reads(app.bus.hardware,ch,0x02,from),q=reads(app.bus.hardware,ch,0x13,from);
      check(std::abs(m/elapsed-motionTarget)<=motionTarget*0.03+0.5,
            "motion reads did not track independently configured rate");
      check(std::abs(q/elapsed-qualityTarget)<=qualityTarget*0.08+0.5,
            "quality reads did not track independently configured rate");
      check(app.channel[ch].valid==m && app.channel[ch].qualityValid==q &&
                app.channel[ch].qualityValid<app.channel[ch].valid,
            "cached quality was counted again for motion samples or display");
      check(app.channel[ch].quality.valid && app.channel[ch].quality.frameAvg==40+ch &&
                app.channel[ch].quality.shutter==17+ch && app.channel[ch].quality.iqa==90+ch,
            "quality cache lost physical channel mapping");
    }
  });

  test("quality deadlines are phased and piggyback on existing one-hot motion routes",[]{
    AutoSelectApp app;ideal(app);app.begin();
    std::map<uint32_t,unsigned> perScan;std::array<std::vector<uint32_t>,8> times;
    app.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int ch,int reg)->int{
      if(reading && addr==MOT_SENSOR_ADDR && reg==0x13){++perScan[app.scans];times[ch].push_back(micros());}
      return -1;
    };
    const auto from=app.bus.hardware.operations.size();pollFor(app,1200000UL);
    const unsigned automaticBudget=std::min<unsigned>(8,std::max<unsigned>(1,
        (8ULL*MOT_MOTION_INTERVAL_US+MOT_QUALITY_INTERVAL_US-1)/MOT_QUALITY_INTERVAL_US));
    const unsigned budget=MOT_QUALITY_MAX_PER_SCAN?MOT_QUALITY_MAX_PER_SCAN:automaticBudget;
    for(const auto& pair:perScan)check(pair.second<=budget,"all quality channels bunched into one scan");
    unsigned muxWrites=0,muxReads=0,offWrites=0;
    for(size_t i=from;i<app.bus.hardware.operations.size();++i){const auto& op=app.bus.hardware.operations[i];
      if(op.addr==MOT_MUX_ADDR){if(op.reading)++muxReads;else{++muxWrites;if(op.reg==0)++offWrites;}}
    }
    check(muxWrites==app.scans*17 && muxReads==muxWrites && offWrites==app.scans,
          "quality polling added redundant MUX trips or lost route verification");
    for(const auto& t:times){check(t.size()>2,"a phased channel starved");
      for(size_t i=1;i<t.size();++i){const uint32_t gap=t[i]-t[i-1];
        check(gap>=MOT_QUALITY_INTERVAL_US-2*MOT_MOTION_INTERVAL_US &&
                  gap<=MOT_QUALITY_INTERVAL_US+2*MOT_MOTION_INTERVAL_US,
              "quality cadence drifted outside its scheduling granularity");
      }
    }
  });

  test("completed motion survives a later quality error after verified isolation",[]{
    AutoSelectApp app;ideal(app);app.begin();moving(app);bool injected=false;
    app.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int ch,int reg)->int{
      if(!injected && reading && addr==MOT_SENSOR_ADDR && ch==0 && reg==0x13){injected=true;return I2C_SHORT_READ;}
      return -1;
    };
    until(app,[&]{return injected;},500000UL);
    check(app.channel[0].sample.valid && app.channel[0].valid==1 && app.channel[0].gap==0 &&
              app.channel[0].sample.dx==291 && app.channel[0].sumX==291,
          "quality failure discarded a fully completed and isolated motion sample");
    check(!app.channel[0].quality.valid && app.channel[0].qualityValid==0 &&
              app.channel[0].qualityGap==1 && app.channel[0].recoveries==0 &&
              app.channel[0].cycleAttempts==1 && app.channel[0].awaitingRecoveryRead,
          "quality failure was hidden, partially committed, or falsely counted as already recovered");
    check(app.qualifiedCount==8 && app.bus.available,"quality fault removed membership or blocked peers");
  });

  test("a quality fault with unsuccessful bus isolation cannot commit provisional motion",[]{
    AutoSelectApp app;ideal(app);app.begin();bool injected=false;
    app.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int ch,int reg)->int{
      if(!injected && reading && addr==MOT_SENSOR_ADDR && ch==0 && reg==0x13){
        injected=true;app.bus.hardware.resetSucceeds=false;return I2C_BUS_LOW;
      }return -1;
    };
    until(app,[&]{return injected;},500000UL);
    check(!app.bus.available && !app.channel[0].sample.valid && app.channel[0].valid==0 &&
              app.channel[0].gap==1 && !app.channel[0].quality.valid,
          "unverified isolation committed a provisional sample");
  });

  test("quality cache is invalidated at recovery and remains unavailable until a fresh quality read",[]{
    AutoSelectApp app;ideal(app);app.begin();pollFor(app,300000UL);
    check(app.channel[3].quality.valid,"no initial cache for recovery test");
    const auto qualityBefore=app.channel[3].qualityValid,oldTime=app.channel[3].quality.atMs;
    bool injected=false;app.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int ch,int reg)->int{
      if(!injected && reading && addr==MOT_SENSOR_ADDR && ch==3 && reg==0x02){injected=true;return I2C_SHORT_READ;}
      return -1;
    };
    until(app,[&]{return injected;},500000UL);
    check(!app.channel[3].quality.valid,"pre-reinitialization quality remained presentable as current");
    until(app,[&]{return app.channel[3].qualityValid>qualityBefore;},2000000UL);
    check(app.channel[3].quality.valid && app.channel[3].quality.atMs>oldTime &&
              app.channel[3].sample.valid && app.qualifiedCount==8,
          "fresh motion/quality did not return after recovery");
  });

  test("partial quality tuple cannot replace a previous complete cache",[]{
    AutoSelectApp app;ideal(app);app.begin();pollFor(app,300000UL);
    check(app.channel[0].quality.valid,"initial quality cache absent");
    const auto before=app.channel[0].qualityValid;bool injected=false;
    app.bus.hardware.sensorValueHook=[](int,uint8_t reg){return reg==0x17?200:reg==0x14?201:reg==0x13?202:0;};
    app.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int ch,int reg)->int{
      if(!injected && reading && addr==MOT_SENSOR_ADDR && ch==0 && reg==0x14){injected=true;return I2C_SHORT_READ;}
      return -1;
    };
    until(app,[&]{return injected;},500000UL);
    check(!app.channel[0].quality.valid && app.channel[0].qualityValid==before,
          "a new FRAME with old SHUT/IQA was committed as complete quality");
    until(app,[&]{return app.channel[0].qualityValid>before;},2000000UL);
    check(app.channel[0].quality.frameAvg==200 && app.channel[0].quality.shutter==201 &&
              app.channel[0].quality.iqa==202,"fresh atomic quality tuple did not resume");
  });

  test("last-channel final OFF failure invalidates its motion and quality but preserves earlier channels",[]{
    AutoSelectApp app;ideal(app);app.begin();moving(app);
    for(auto& c:app.channel)c.nextQualityUs=micros()+MOT_QUALITY_INTERVAL_US;
    app.channel[7].nextQualityUs=micros();bool injected=false;
    app.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int,int)->int{
      if(!injected && reading && addr==MOT_MUX_ADDR && app.bus.hardware.mask==0){injected=true;return I2C_ADDRESS_ERROR;}
      return -1;
    };
    app.poll();
    check(injected && !app.channel[7].sample.valid && app.channel[7].valid==0 && app.channel[7].gap==1 &&
              app.channel[7].sumX==0 && !app.channel[7].quality.valid && app.channel[7].qualityValid==0 &&
              app.channel[7].qualityGap==1,"last provisional stream was committed before isolation check");
    for(unsigned ch=0;ch<7;++ch)check(app.channel[ch].valid==1 && app.channel[ch].gap==0,
                                    "late isolation invalidated unrelated earlier motion");
    check(app.metrics.snapshot(micros()).completeScans==0,"final isolation failure became an all-valid round");
  });

  test("boundary motion and independent quality remain valid",[]{
    AutoSelectApp app;ideal(app);app.begin();
    app.bus.hardware.sensorValueHook=[](int ch,uint8_t reg){
      if(ch==3){if(reg==0x02)return 0x80;if(reg==0x12)return 0x78;if(reg==0x03)return 0xFF;}
      return reg==0x17?77:reg==0x14?33:reg==0x13?255:0;
    };
    pollFor(app,1200000UL);
    check(app.channel[3].valid>50 && app.channel[3].gap==0 &&
              app.channel[3].sample.valid && app.channel[3].sample.dx==2047 &&
              app.channel[3].sample.dy==-2048 && app.channel[3].qualityValid>5 &&
              app.channel[3].quality.valid && app.channel[3].quality.iqa==255 &&
              app.channel[3].quality.frameAvg==77 && app.channel[3].state==RS_READY &&
              app.channel[3].recoveryAttempts==0,
          "raw endpoint or IQA255 caused value-based invalidation/recovery");
  });

  test("one-second output reports independent actual motion and quality update rates",[]{
    AutoSelectApp app;ideal(app);app.begin();reportingApp=&app;observedQualityAge=0;
    serialTextHook=[](const char* text){
      if(text && std::string(text).find("QUALITY: cached")!=std::string::npos)
        observedQualityAge=millis()-reportingApp->channel[0].quality.atMs;
    };
    pollFor(app,1200000UL);serialTextHook=nullptr;
    const auto position=Serial.output.rfind("===== LIVE");
    check(position!=std::string::npos,"live multirate report missing");
    const auto report=Serial.output.substr(position);
    check(report.find("quality_target_hz=")!=std::string::npos &&
              report.find("scan_avg_us=")!=std::string::npos &&
              report.find("scan_max_us=")!=std::string::npos,
          "independent targets or scan duration are absent from actual-rate report");
    for(unsigned ch=0;ch<8;++ch) {
      const auto motion=rowCells(report,"MOTION:",ch),quality=rowCells(report,"QUALITY:",ch);
      check(motion.size()==9 && quality.size()==9,"ambiguous motion/quality row layout");
      check(displayedRate(motion[7])==expectedRate(countGood(motion[6]),app.lastTiming.elapsedUs) &&
                displayedRate(quality[7])==expectedRate(countGood(quality[6]),app.lastTiming.elapsedUs),
            "reported actual Hz uses target/sample count instead of real elapsed time");
      check(countGood(quality[6])<countGood(motion[6])/2,
            "quality report counted cache reuse as a fresh high-rate sample");
      check(quality[1]=="CACHED" && quality[2]!="--" && quality[5]!="--",
            "healthy quality cache is missing values or a freshness age");
      if(ch==0)check(static_cast<uint32_t>(std::stoul(quality[5]))==observedQualityAge,
                     "quality age is not based on its last actual read");
    }
  });

  test("serial output pauses remain in rate denominators for both independent streams",[]{
    AutoSelectApp app;ideal(app);app.begin();
    serialTextHook=[](const char* text){
      if(text && std::string(text).find("===== LIVE")!=std::string::npos)delay(100);
    };
    pollFor(app,2300000UL);serialTextHook=nullptr;
    const double targetX10=10000000.0/MOT_MOTION_INTERVAL_US;
    check(app.lastTiming.scanHzX10>=targetX10*0.85 &&
              app.lastTiming.scanHzX10<=targetX10*0.95 && app.lastTiming.missedSlots>0,
          "serial output time was excluded from the achieved scan Hz");
    const auto report=Serial.output.substr(Serial.output.rfind("===== LIVE"));
    for(unsigned ch=0;ch<8;++ch){const auto quality=rowCells(report,"QUALITY:",ch);
      check(displayedRate(quality[7])==expectedRate(countGood(quality[6]),app.lastTiming.elapsedUs),
            "quality Hz ignored output pauses or reused the motion target");
    }
  });

  test("quality cache age becomes stale without fabricating repeated quality updates",[]{
    AutoSelectApp app;ideal(app);app.begin();pollFor(app,300000UL);
    check(app.channel[0].quality.valid,"no initial cached quality");
    const auto updates=app.channel[0].qualityValid;
    app.channel[0].nextQualityUs=micros()+10000000UL;
    pollFor(app,1200000UL);
    check(app.channel[0].quality.valid && app.channel[0].qualityValid==updates &&
              static_cast<uint32_t>(millis()-app.channel[0].quality.atMs)>1000,
          "cached quality timestamp or update count was fabricated");
    const auto report=Serial.output.substr(Serial.output.rfind("===== LIVE"));
    check(report.find("STALE")!=std::string::npos && report.find("AGE")!=std::string::npos,
          "old cached quality was displayed without freshness information");
  });

  test("independent scheduling and quality age survive micros rollover",[]{
    fakeUs=static_cast<uint64_t>(UINT32_MAX)-static_cast<uint64_t>(8*MOT_QUALIFY_DURATION_MS+2000UL)*1000ULL;
    AutoSelectApp app;ideal(app);app.begin();pollFor(app,3000000UL);
    check(fakeUs>UINT32_MAX && app.scans>0 && app.lastTiming.scanHzX10>0,
          "microsecond wrap stopped motion scheduling");
    for(const auto& c:app.channel)check(c.quality.valid && c.qualityValid>10 &&
          static_cast<uint32_t>(millis()-c.quality.atMs)<1000,
          "quality scheduling/cache age failed across micros wrap");
  });

  test("empty qualification produces no motion or quality traffic and zero actual rates",[]{
    AutoSelectApp app;ideal(app);app.bus.hardware.present.fill(false);app.begin();
    const auto before=app.bus.hardware.operationCount;pollFor(app,1200000UL);
    check(app.qualifiedCount==0 && app.scans==0 && app.lastTiming.scanHzX10==0 &&
              app.bus.hardware.operationCount==before,"empty profile probes rejected sensors or inflates Hz");
  });
#endif
  std::cout<<cases<<" multirate scenarios passed\n";return 0;
}catch(const std::exception& e){std::cerr<<"FAIL: "<<e.what()<<'\n';return 1;}}
