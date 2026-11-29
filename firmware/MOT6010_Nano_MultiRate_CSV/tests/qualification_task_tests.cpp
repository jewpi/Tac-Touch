#include "Arduino.h"
#include "MockI2C.h"
#define MOT_I2C_BACKEND MockI2C
#include "../QualificationTask.h"
#include <algorithm>
#include <array>
#include <functional>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

static_assert(MOT_CSV_ENABLED==0, "Run qualification units with direct mock diagnostics.");
static_assert(MOT_QUALIFY_DURATION_MS==1000UL, "Run qualification units with the shortened 1000ms window.");
static unsigned cases=0;
static void check(bool ok,const std::string& why) { if(!ok) throw std::runtime_error(why); }
static void resetHost() {
  fakeUs=0; busLow=false; digitalReadHook=nullptr; serialTextHook=nullptr;
  pinModes.clear(); Serial=MockSerial{};
}
static void test(const std::string& name,const std::function<void()>& body) {
  resetHost(); body(); ++cases; std::cout<<"PASS "<<name<<'\n';
}
static std::vector<long long> liveSnapshot(const std::array<ChannelRecord,8>& live) {
  std::vector<long long> out;
  for(const auto& c:live) out.insert(out.end(),{
      c.qualification,c.state,c.valid,c.gap,c.qualityValid,c.qualityGap,c.qualityMissed,
      c.windowValid,c.windowGap,c.windowQualityValid,c.windowQualityGap,c.windowQualityMissed,
      c.sumX,c.sumY,c.qualityGeneration,c.recoveryAttempts,c.recoveries,c.finalFailures,
      c.qualifyValid,c.qualifyQualityValid,c.qualifyRetries,c.sample.valid,c.quality.valid});
  return out;
}
struct Fixture {
  SensorBus bus;
  SensorProtocol protocol;
  QualificationTask task;
  std::array<ChannelRecord,8> live{};
  Fixture():protocol(bus),task(bus,protocol) {
    for(unsigned ch=0;ch<live.size();++ch) {
      auto& c=live[ch]; c.qualification=Q_PASS; c.state=RS_READY;
      c.valid=100+ch;c.gap=10+ch;c.qualityValid=50+ch;c.qualityGap=20+ch;
      c.qualityMissed=3+ch;c.windowValid=17+ch;c.windowGap=2+ch;
      c.windowQualityValid=9+ch;c.windowQualityGap=4+ch;c.windowQualityMissed=5+ch;
      c.sumX=23+ch;c.sumY=-19-static_cast<int>(ch);c.qualityGeneration=7+ch;
      c.recoveryAttempts=6+ch;c.recoveries=4+ch;c.finalFailures=2+ch;
      c.qualifyValid=30+ch;c.qualifyQualityValid=10+ch;c.qualifyRetries=1+ch;
      c.sample.valid=c.quality.valid=true;
    }
  }
};
static void reach(Fixture& f,const char* stage,unsigned limit=20000) {
  for(unsigned i=0;i<limit && !f.task.done() && std::string(f.task.stage())!=stage;++i) {
    f.task.poll();delay(1);
  }
  check(std::string(f.task.stage())==stage,std::string("did not reach ")+stage);
}
static unsigned finish(Fixture& f,unsigned limit=20000) {
  unsigned polls=0;
  for(;polls<limit && !f.task.done();++polls) {f.task.poll();delay(1);}
  check(f.task.done(),"qualification/cleanup did not finish within bounded polls");
  return polls;
}
static void onlyCleanupAfter(const MockI2C& hw,size_t at) {
  for(size_t i=at;i<hw.operations.size();++i)
    check(hw.operations[i].addr!=MOT_SENSOR_ADDR,
          "cancel/deadline started another sensor initialization or sample");
}
static unsigned initStarts(const MockI2C& hw,size_t from=0,size_t end=SIZE_MAX) {
  unsigned result=0;end=std::min(end,hw.operations.size());
  for(size_t i=from;i<end;++i) {
    const auto& op=hw.operations[i];
    result+=!op.reading && op.addr==MOT_SENSOR_ADDR && op.reg==0x09 &&
            op.data==0x5A && op.code==I2C_OK;
  }
  return result;
}
static unsigned dataWrites(const MockI2C& hw,size_t from) {
  unsigned result=0;
  for(size_t i=from;i<hw.operations.size();++i) {
    const auto& op=hw.operations[i];
    result+=!op.reading && op.addr==MOT_SENSOR_ADDR && op.data>=0;
  }
  return result;
}
static unsigned sensorReads(const MockI2C& hw,size_t from) {
  unsigned result=0;
  for(size_t i=from;i<hw.operations.size();++i)
    result+=hw.operations[i].reading && hw.operations[i].addr==MOT_SENSOR_ADDR;
  return result;
}

int main() {try {
  test("normal qualification advances one INIT/clear cursor at a time and owns only its candidate",[]{
    Fixture f;const auto live=liveSnapshot(f.live);f.task.begin(0);
    unsigned writes=0,clears=0;
    const auto began=millis();
    for(unsigned i=0;i<20000 && !f.task.done();++i) {
      const std::string stage=f.task.stage();const auto at=f.bus.hardware.operations.size();
      f.task.poll();
      if(stage=="init_write") {
        check(dataWrites(f.bus.hardware,at)==1 && sensorReads(f.bus.hardware,at)==0,
              "INIT cursor performed more than one setting operation");++writes;
      } else if(stage=="clear_read") {
        check(sensorReads(f.bus.hardware,at)==1 && dataWrites(f.bus.hardware,at)==0,
              "clear cursor performed more than one register read");++clears;
      }
      delay(1);
    }
    check(f.task.done() && f.task.isolated() && !f.task.cancelled() && f.task.mutated(),
          "normal qualification did not end isolated with mutation evidence");
    check(f.task.result().qualification==Q_PASS && f.task.result().state==RS_READY &&
              f.task.result().qualifyValid>0 && f.task.result().qualifyQualityValid>0,
          "normal qualification did not retain valid motion and quality");
    check(writes==SensorProtocol::INIT_SETTING_COUNT && clears==SensorProtocol::CLEAR_REGISTER_COUNT,
          "initialization/clear sequence was omitted or repeated");
    check(f.task.result().qualifyElapsedMs>=MOT_QUALIFY_DURATION_MS &&
              static_cast<uint32_t>(millis()-began)<QualificationTask::budgetMs(),
          "qualification duration/budget did not use bounded wall-clock time");
    check(liveSnapshot(f.live)==live && &f.task.result()!=&f.live[0],
          "candidate qualification modified the external live channel array");
    check(f.task.result().valid==0 && f.task.result().gap==0 &&
              f.task.result().qualityValid==0 && f.task.result().recoveryAttempts==0,
          "candidate qualification invented runtime lifetime counters");
  });

  const std::array<const char*,16> stages{{
    "prepare_reset","init_recover","init_select","init_write","init_off","settling",
    "clear_select","clear_read","clear_off","sample_wait","motion","quality",
    "sample_off","read_recover","cleanup_recover","cleanup_reset"
  }};
  for(const auto* target:stages) test(std::string("cancel at ")+target+" permits cleanup only",[=]{
    Fixture f;const auto live=liveSnapshot(f.live);bool injected=false;
    if(std::string(target)=="init_recover") {
      f.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int,int reg) {
        if(!injected && !reading && addr==MOT_SENSOR_ADDR && reg==0x09) {
          injected=true;return static_cast<int>(I2C_DATA_ERROR);
        }
        return -1;
      };
    } else if(std::string(target)=="read_recover") {
      f.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int,int reg) {
        if(!injected && reading && addr==MOT_SENSOR_ADDR && reg==0x02 &&
            std::string(f.task.stage())=="motion") {
          injected=true;return static_cast<int>(I2C_SHORT_READ);
        }
        return -1;
      };
    } else if(std::string(target)=="cleanup_reset") {
      f.bus.hardware.resetHook=[&] {
        if(!injected && std::string(f.task.stage())=="cleanup_recover") {
          injected=true;return static_cast<int>(I2C_TIMEOUT);
        }
        return static_cast<int>(I2C_OK);
      };
    }
    f.task.begin(0);reach(f,target);
    const auto at=f.bus.hardware.operations.size();
    const bool mutated=f.task.mutated();f.task.cancel();
    const auto polls=finish(f,MOT_I2C_MAX_ATTEMPTS+1);
    check(polls<=MOT_I2C_MAX_ATTEMPTS && f.task.cancelled() && f.task.isolated(),
          "cancel did not finish through bounded isolation");
    onlyCleanupAfter(f.bus.hardware,at);
    check(!f.task.result().qualified() && f.task.result().state==RS_EXCLUDED,
          "cancelled candidate retained a publishable PASS/READY result");
    check(f.task.mutated()==mutated && liveSnapshot(f.live)==live,
          "cancel altered mutation evidence or the external live channels");
  });

  for(bool duringRead:{false,true}) test(
      duringRead?"channel deadline while sampling reports 107 and finite cleanup":
                 "channel deadline while initializing reports 107 and finite cleanup",[=]{
    Fixture f;const auto live=liveSnapshot(f.live);f.task.begin(0);
    reach(f,duringRead?"motion":"init_write");
    const auto at=f.bus.hardware.operations.size();
    fakeUs+=(static_cast<uint64_t>(QualificationTask::budgetMs())+1ULL)*1000ULL;
    const auto polls=finish(f,MOT_I2C_MAX_ATTEMPTS+1);
    check(polls<=MOT_I2C_MAX_ATTEMPTS && !f.task.cancelled() && f.task.isolated(),
          "channel deadline did not complete bounded cleanup");
    check(f.task.result().qualification==(duringRead?Q_READ_FAIL:Q_INIT_FAIL) &&
              f.task.result().lastIssue.valid && f.task.result().lastIssue.code==QUALIFY_DEADLINE &&
              f.task.result().exclusion.code==QUALIFY_DEADLINE,
          "channel deadline was confused with cancellation or another I2C error");
    onlyCleanupAfter(f.bus.hardware,at);
    check(liveSnapshot(f.live)==live,"channel deadline changed external live channels");
  });

  test("partial delta retry reinitializes and collects a wholly fresh sample",[]{
    Fixture f;bool injected=false;size_t failedAt=0,freshAt=SIZE_MAX;
    unsigned motionStarts=0,qualityCompletions=0;
    f.bus.hardware.sensorValueHook=[](int,uint8_t reg) {
      if(reg==0x02)return 0x80;
      if(reg==0x03)return 41;
      if(reg==0x04)return 59;
      return reg==0x13?255:0;
    };
    f.bus.hardware.faultHook=[&](bool reading,uint8_t addr,int,int reg) {
      if(addr!=MOT_SENSOR_ADDR || !reading)return -1;
      const std::string stage=f.task.stage();
      if(stage=="motion" && reg==0x02) {
        ++motionStarts;
        if(injected && freshAt==SIZE_MAX) freshAt=f.bus.hardware.operations.size();
      }
      if(!injected && stage=="motion" && reg==0x04) {
        injected=true;failedAt=f.bus.hardware.operations.size();
        return static_cast<int>(I2C_SHORT_READ);
      }
      if(stage=="quality" && reg==0x13)++qualityCompletions;
      return -1;
    };
    f.task.begin(0);finish(f);
    check(injected && freshAt!=SIZE_MAX && initStarts(f.bus.hardware)==2 &&
              initStarts(f.bus.hardware,failedAt+1,freshAt)==1,
          "partial sample retry resumed without full reinitialization/clear");
    check(f.task.result().qualification==Q_PASS_RETRY &&
              f.task.result().qualifyRetries==1 &&
              f.task.result().firstIssue.code==I2C_SHORT_READ,
          "successful retry lost its first error or retry qualification");
    check(motionStarts>1 && f.task.result().qualifyValid==motionStarts-1 &&
              f.task.result().qualifyQualityValid==qualityCompletions,
          "partly consumed motion or incomplete quality was counted as a valid sample");
    check(f.task.isolated(),"fresh retry left a sensor selected");
  });

  test("qualification and settle scheduling survive millis and micros rollover",[]{
    fakeUs=(static_cast<uint64_t>(UINT32_MAX)-700ULL)*1000ULL;
    const auto ms=millis(),us=micros();Fixture f;f.task.begin(0);finish(f);
    check(millis()<ms && micros()<us,"rollover fixture did not cross both counters");
    check(f.task.result().qualification==Q_PASS && f.task.isolated() &&
              f.task.result().qualifyElapsedMs>=MOT_QUALIFY_DURATION_MS &&
              f.task.result().qualifyElapsedMs<QualificationTask::budgetMs(),
          "counter rollover corrupted qualification/wait/deadline decisions");
  });

  test("exhausted final cleanup remains blocked and never claims isolation",[]{
    Fixture f;f.task.begin(0);reach(f,"cleanup_recover");
    const auto at=f.bus.hardware.operations.size();const auto resets=f.bus.hardware.resetCalls;
    f.bus.hardware.resetSucceeds=false;
    const auto polls=finish(f,MOT_I2C_MAX_ATTEMPTS+1);
    check(polls==MOT_I2C_MAX_ATTEMPTS &&
              f.bus.hardware.resetCalls-resets==MOT_I2C_MAX_ATTEMPTS,
          "failed cleanup escaped its finite reset attempt budget");
    check(!f.task.isolated() && !f.task.cancelled() &&
              f.task.result().qualification==Q_BLOCKED &&
              f.task.result().lastIssue.valid && f.task.result().exclusion.valid,
          "failed final isolation retained PASS or an unproven isolated result");
    onlyCleanupAfter(f.bus.hardware,at);
  });
  std::cout<<cases<<" qualification task cases passed\n";return 0;
}catch(const std::exception& e){
  std::cerr<<"FAIL after "<<cases<<" cases: "<<e.what()<<'\n';return 1;
}}
