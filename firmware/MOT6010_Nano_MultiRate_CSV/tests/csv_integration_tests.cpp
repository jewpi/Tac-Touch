#include "Arduino.h"
#include "MockI2C.h"
#include "MockTx.h"
#define MOT_I2C_BACKEND MockI2C
#define MOT_TX_BACKEND MockTx
#include "../AutoSelectApp.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <functional>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

static unsigned cases=0;
static void check(bool yes,const char* reason){if(!yes)throw std::runtime_error(reason);}
static void test(const char* name,const std::function<void()>& body){
  fakeUs=0;busLow=false;digitalReadHook=nullptr;serialTextHook=nullptr;pinModes.clear();
  Serial=MockSerial{};mockTx=MockTxState{};body();++cases;std::cout<<"PASS "<<name<<'\n';
}
static void pollFor(AutoSelectApp& app,uint32_t durationUs){
  const uint32_t start=micros();
  while(static_cast<uint32_t>(micros()-start)<durationUs){app.poll();delayMicroseconds(50);}
}
static void drain(){for(unsigned i=0;i<5000;++i)csvOutput().poll();}
static void ideal(AutoSelectApp& app){app.bus.hardware.wireClockTiming=true;}
static void moving(AutoSelectApp& app){
  app.bus.hardware.sensorValueHook=[](int ch,uint8_t reg){
    if(reg==0x02)return 0x80;
    if(reg==0x12)return 0x1E;
    if(reg==0x03)return 0x23;
    if(reg==0x04)return 0xDC;
    return reg==0x17?40+ch:reg==0x14?17+ch:reg==0x13?90+ch:0;
  };
}
static std::vector<std::string> lines(const std::string& text){
  std::vector<std::string> result;std::istringstream input(text);
  for(std::string line;std::getline(input,line);)if(!line.empty())result.push_back(line);
  return result;
}
static std::vector<std::string> split(const std::string& text){
  std::vector<std::string> result;std::istringstream input(text);
  for(std::string cell;std::getline(input,cell,',');)result.push_back(cell);
  return result;
}
static std::vector<std::vector<long long>> rows(const std::string& text){
  std::vector<std::vector<long long>> result;
  for(const auto& line:lines(text)){
    if(line[0]=='#')continue;
    const auto cells=split(line);check(cells.size()==49,"stream includes a malformed non-comment row");
    if(line.rfind("time_ms,",0)==0)continue;
    std::vector<long long> row;
    for(const auto& cell:cells){size_t end=0;row.push_back(std::stoll(cell,&end));check(end==cell.size(),"noninteger CSV field");}
    result.push_back(row);
  }return result;
}
static unsigned reads(const MockI2C& hardware,unsigned ch,int reg,size_t from){
  unsigned result=0;
  for(size_t i=from;i<hardware.operations.size();++i){const auto& op=hardware.operations[i];
    if(op.reading && op.addr==MOT_SENSOR_ADDR && op.ch==static_cast<int>(ch) && op.reg==reg && !op.code)++result;
  }return result;
}
[[maybe_unused]] static std::string latest(const char* prefix){
  std::string result;
  for(const auto& line:lines(mockTx.bytes))if(line.rfind(prefix,0)==0)result=line;
  check(!result.empty(),"required one-second diagnostic missing");return result;
}
[[maybe_unused]] static double field(const std::string& text,const char* name){
  const auto at=text.find(name);check(at!=std::string::npos,"performance field missing");
  return std::stod(text.substr(at+std::string(name).size()));
}

int main(){try{
  test("startup logs remain comments and failed channels retain fixed 49-field physical slots",[]{
    AutoSelectApp app;ideal(app);app.bus.hardware.present[1]=app.bus.hardware.present[7]=false;app.begin();moving(app);
    pollFor(app,350000UL);drain();
    check(app.qualifiedCount==6 && Serial.output.empty(),"CSV mode leaked raw Serial output or qualification changed");
    const auto data=rows(mockTx.bytes);check(data.size()==app.scans && !data.empty(),"not one CSV row per actual scan");
    const auto header=mockTx.bytes.find("time_ms,");check(header!=std::string::npos,"header not transmitted");
    for(const auto& line:lines(mockTx.bytes.substr(0,header)))check(line[0]=='#',"startup/error diagnostic lacks # prefix");
    if(MOT_CSV_DIAGNOSTICS)check(mockTx.bytes.find("# CH1")!=std::string::npos,"failed qualification not present in comments");
    for(const auto& row:data){
      for(unsigned ch:{1U,7U}){const size_t slot=1+ch*6;
        check(row[slot]==0 && row[slot+1]==0 && row[slot+2]==0 && row[slot+3]==0 &&
                  row[slot+4]==0 && row[slot+5]==CsvStatus::EXCLUDED,"excluded channel columns shifted or values remained valid");}
      check(row[1+2*6]==291 && row[1+2*6+1]==-292,"qualified channel changed physical slot");
      if(row[1+2*6+5]&CsvStatus::QUALITY_VALID)check(row[1+2*6+2]==42,"quality channel mapping shifted");
    }
  });

  test("raw boundary channels qualify and stream without value-driven drains or recovery",[]{
    AutoSelectApp app;ideal(app);
    const std::array<int,8> x={-2048,-2047,2047,37,-29,2047,-2048,0};
    const std::array<int,8> y={37,-29,-2048,-2048,2047,-2047,2047,0};
    app.bus.hardware.sensorValueHook=[=](int ch,uint8_t reg){
      const unsigned packedX=static_cast<unsigned>(x[ch])&0xFFF;
      const unsigned packedY=static_cast<unsigned>(y[ch])&0xFFF;
      if(reg==0x02)return ch==7?0:0x80;
      if(reg==0x12)return static_cast<int>(((packedX>>8)<<4)|(packedY>>8));
      if(reg==0x03)return static_cast<int>(packedX&255);
      if(reg==0x04)return static_cast<int>(packedY&255);
      return reg==0x13?255:0;
    };
    app.begin();drain();mockTx.bytes.clear();
    check(app.qualifiedCount==8,"representable endpoints or IQA255 failed initial qualification");
    const auto from=app.bus.hardware.operations.size();pollFor(app,350000UL);drain();
    const auto data=rows(mockTx.bytes);check(data.size()==app.scans && !data.empty(),"endpoint scans did not emit complete rows");
    for(const auto& row:data)for(unsigned ch=0;ch<8;++ch){const unsigned at=1+ch*6;const auto status=row[at+5];
      check(row[at]==x[ch] && row[at+1]==y[ch] && (status&CsvStatus::MOTION_VALID) &&
                !(status&(CsvStatus::RESERVED_LEGACY_SATURATED|CsvStatus::RECOVERING|
                           CsvStatus::SETTLING|CsvStatus::OFFLINE)),
            "endpoint sample was changed, discarded or treated as recovery");
      if(status&CsvStatus::QUALITY_VALID)
        check(row[at+2]==0 && row[at+3]==0 && row[at+4]==255,"legacy-looking valid quality tuple was replaced");
    }
    for(unsigned ch=0;ch<8;++ch){
      check(app.channel[ch].qualifyValid>0 && app.channel[ch].qualifyQualityValid>0 &&
                app.channel[ch].recoveryAttempts==0 && app.channel[ch].gap==0,
            "raw endpoints triggered reinitialization or qualification exclusion");
      const auto deltas=ch==7?0U:app.scans;
      check(reads(app.bus.hardware,ch,0x12,from)==deltas &&
                reads(app.bus.hardware,ch,0x03,from)==deltas && reads(app.bus.hardware,ch,0x04,from)==deltas,
            "boundary value drained extra motion registers");
    }
  });

  test("runtime CSV rows follow actual motion scans while quality NEW follows 10 Hz register updates",[]{
    AutoSelectApp app;ideal(app);app.begin();moving(app);drain();mockTx.bytes.clear();
    const auto from=app.bus.hardware.operations.size(),start=fakeUs;pollFor(app,2400000UL);drain();
    const double elapsed=(fakeUs-start)/1000000.0;
    const auto data=rows(mockTx.bytes);
    check(data.size()==app.scans && csvOutput().sentRows==app.scans && !csvOutput().droppedRows,
          "CSV timer repeats scans or drops rows on an uncongested host");
    check(std::abs(app.scans/elapsed-1000000.0/MOT_MOTION_INTERVAL_US)<3.0,"CSV transmission reduced ideal motion cadence");
    for(size_t i=1;i<data.size();++i)check(data[i][0]>data[i-1][0],"cached motion emitted twice with duplicate scan time");
    for(unsigned ch=0;ch<8;++ch){unsigned valid=0,fresh=0;
      for(const auto& row:data){const auto status=row[6+6*ch];
        valid+=!!(status&CsvStatus::MOTION_VALID);fresh+=!!(status&CsvStatus::QUALITY_NEW);
        if(status&CsvStatus::QUALITY_VALID)check(row[3+6*ch]==40+ch && row[4+6*ch]==17+ch && row[5+6*ch]==90+ch,
                                               "complete quality tuple corrupted in CSV");}
      check(valid==reads(app.bus.hardware,ch,0x02,from) && fresh==reads(app.bus.hardware,ch,0x13,from),
            "motion validity or QUALITY_NEW counts cached displays instead of acquisitions");
      check(fresh<valid/2,"quality NEW repeated at motion frequency");
    }
  });

  test("scan timestamp freezes at start before I2C work and remains integer boot milliseconds",[]{
    AutoSelectApp app;ideal(app);app.begin();drain();mockTx.bytes.clear();const auto start=millis();
    app.poll();const auto end=millis();drain();const auto data=rows(mockTx.bytes);
    check(data.size()==1 && data[0][0]==start && end>start,"time_ms is completion time or a transmit timer");
  });

  test("quality failure exports completed motion with error state before background reinitialization",[]{
    AutoSelectApp app;ideal(app);app.begin();moving(app);drain();mockTx.bytes.clear();bool injected=false;
    app.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int ch,int reg)->int{
      if(!injected && reading && addr==MOT_SENSOR_ADDR && ch==0 && reg==0x13){injected=true;return I2C_SHORT_READ;}return -1;
    };
    app.poll();drain();const auto data=rows(mockTx.bytes);check(injected && data.size()==1,"quality error not injected in first scan");
    const auto status=data[0][6];
    check((status&CsvStatus::MOTION_VALID) && (status&CsvStatus::RECOVERING) && !(status&CsvStatus::SETTLING) &&
          !(status&CsvStatus::QUALITY_VALID) && data[0][1]==291 && data[0][2]==-292 &&
          data[0][3]==0 && data[0][4]==0 && data[0][5]==0,"snapshot hid failure or discarded complete motion");
    check(app.channel[0].state==RS_SETTLING && app.qualifiedCount==8,"background recovery no longer starts after frozen row");
    pollFor(app,1500000UL);drain();check(app.channel[0].recoveries>=1 && app.channel[0].sample.valid,"qualified sensor did not automatically return");
  });

  test("blocked bus is explicit in every channel status without inventing motion values",[]{
    AutoSelectApp app;ideal(app);app.begin();drain();mockTx.bytes.clear();bool injected=false;
    app.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int ch,int reg)->int{
      if(!injected && reading && addr==MOT_SENSOR_ADDR && ch==0 && reg==0x02){injected=true;app.bus.hardware.resetSucceeds=false;return I2C_BUS_LOW;}return -1;
    };
    app.poll();drain();check(injected && !app.bus.available,"test did not block the shared bus");
    const auto data=rows(mockTx.bytes);check(data.size()==1,"blocked scan did not produce one status row");
    for(unsigned ch=0;ch<8;++ch)check((data[0][6+ch*6]&CsvStatus::BUS_BLOCKED) &&
        !(data[0][6+ch*6]&CsvStatus::MOTION_VALID) && data[0][1+ch*6]==0,"blocked bus produced apparently usable data");
  });

  test("paused USB host drops complete rows while motion and quality acquisition continue",[]{
    AutoSelectApp app;ideal(app);app.begin();drain();mockTx.bytes.clear();mockTx.writable=false;
    const auto from=app.bus.hardware.operations.size();pollFor(app,1200000UL);
    check(app.scans>=115 && app.scans<=122 && csvOutput().droppedRows>100 && csvOutput().sentRows==0,
          "host backpressure stopped acquisition or was not counted");
    for(unsigned ch=0;ch<8;++ch)check(reads(app.bus.hardware,ch,0x02,from)==app.scans &&
              reads(app.bus.hardware,ch,0x13,from)>=11,"paused host interrupted sensor schedule");
    mockTx.writable=true;drain();const auto data=rows(mockTx.bytes);
    check(data.size()<=MOT_TX_DATA_QUEUE_DEPTH+1 && !data.empty(),"stalled transmission queue grew without bound");
    check(csvOutput().sentRows+csvOutput().droppedRows==app.scans,"rows disappeared without acceptance or drop accounting");
  });

  test("one-second diagnostics report separate measured rates and scan durations with # prefixes",[]{
    AutoSelectApp app;ideal(app);app.begin();drain();mockTx.bytes.clear();pollFor(app,2300000UL);drain();
#if MOT_CSV_DIAGNOSTICS
    const auto perf=latest("# PERF "),rates=latest("# RATES "),tx=latest("# TX ");
    check(field(perf,"motion_target_hz=")==1000000.0/MOT_MOTION_INTERVAL_US &&
          field(perf,"quality_target_hz=")==1000000.0/MOT_QUALITY_INTERVAL_US &&
          field(perf,"scan_avg_us=")>0 && field(perf,"scan_max_us=")>=field(perf,"scan_avg_us="),"target or measured duration missing");
    check(field(perf,"window_us=")>=1000000 && std::abs(field(perf,"scan_hz=")-1000000.0/MOT_MOTION_INTERVAL_US)<2,
          "reported scan rate is not using actual elapsed window");
    check(rates.find("quality_hz=")!=std::string::npos && field(rates,"motion_hz=")>90 &&
              field(rates,"quality_hz=")>8 && field(rates,"quality_hz=")<12,"independent rate metadata missing");
    check(field(tx,"row_drops=")==0 && field(tx,"accepted_hz=")>90,"transmission acceptance rate absent");
#else
    for(const auto& line:lines(mockTx.bytes))check(line[0]!='#' || line.rfind("#CHECK ",0)==0,"disabled diagnostics emitted optional comments");
#endif
    check(mockTx.bytes.find("===== LIVE")==std::string::npos && mockTx.bytes.find("MOTION:")==std::string::npos,
          "ASCII runtime table leaked into CSV mode");rows(mockTx.bytes);
  });

  test("CSV acquisition and quality scheduling continue across micros wrap",[]{
    fakeUs=static_cast<uint64_t>(UINT32_MAX)-static_cast<uint64_t>(8*MOT_QUALIFY_DURATION_MS+2000UL)*1000ULL;
    AutoSelectApp app;ideal(app);app.begin();drain();mockTx.bytes.clear();pollFor(app,3000000UL);drain();
    const auto data=rows(mockTx.bytes);
    check(fakeUs>UINT32_MAX && data.size()==app.scans && app.scans>200,"wrap stopped or duplicated scan output");
    for(const auto& c:app.channel)check(c.valid>200 && c.qualityValid>20 && c.sample.valid,"wrap invalidated motion or quality scheduling");
  });
  std::cout<<cases<<" CSV integration scenarios passed\n";return 0;
}catch(const std::exception& e){std::cerr<<"FAIL: "<<e.what()<<'\n';return 1;}}
