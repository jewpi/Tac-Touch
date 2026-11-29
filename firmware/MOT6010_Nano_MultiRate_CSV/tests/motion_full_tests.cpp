#include "Arduino.h"
#include "MockI2C.h"
#include "MockTx.h"
#include <algorithm>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>
#define MOT_I2C_BACKEND MockI2C
#define MOT_TX_BACKEND MockTx
#include "../AutoSelectApp.h"

namespace {
const std::string id="0123456789abcdef0123456789abcdef";
const std::string nextId="0123456789abcdef0123456789abcdea";
const std::string description="#MOTION v=1 layout=mot6010_mux layout_rev=1 algo=none algo_rev=0 status_v=1 channels=0,1,2,3,4,5,6,7";

void require(bool ok, const char* message) {
  if (!ok) throw std::runtime_error(message);
}

void reset() {
  fakeUs=0; busLow=false; digitalReadHook=nullptr; serialTextHook=nullptr;
  pinModes.clear(); Serial=MockSerial{}; mockTx=MockTxState{};
}

void pump(AutoSelectApp& app, unsigned count=1, unsigned stepUs=1000) {
  for (unsigned i=0; i<count; ++i) {
    fakeUs+=stepUs;
    app.poll();
  }
}

template<class Predicate>
void until(AutoSelectApp& app, Predicate predicate, const char* detail, unsigned stepUs=1000) {
  for (unsigned i=0; i<50000 && !predicate(); ++i) pump(app,1,stepUs);
  require(predicate(),detail);
}

void send(const std::string& line) { mockTx.input+=line+"\n"; }

std::vector<std::string> rows(const std::string& bytes) {
  std::vector<std::string> result;
  for (size_t begin=0,end; (end=bytes.find('\n',begin))!=std::string::npos; begin=end+1)
    if (end!=begin) result.push_back(bytes.substr(begin,end-begin));
  return result;
}

bool frame(const std::string& line) { return !line.empty() && line[0]>='0' && line[0]<='9'; }

std::string latestFrame() {
  auto lines=rows(mockTx.bytes);
  const auto it=std::find_if(lines.rbegin(),lines.rend(),frame);
  return it==lines.rend()?"":*it;
}

uint32_t frameSequence(const std::string& line) {
  const size_t start=line.find(',');
  require(start!=std::string::npos,"missing measurement sequence");
  return static_cast<uint32_t>(std::stoul(line.substr(start+1)));
}

std::string event(const char* name, const std::string& job=id) {
  return std::string("#FULL event=")+name+" id="+job;
}

bool received(const std::string& prefix) {
  return mockTx.bytes.find(prefix)!=std::string::npos;
}

bool complete(const std::string& prefix) {
  const auto lines=rows(mockTx.bytes);
  return std::any_of(lines.begin(),lines.end(),[&](const std::string& line) {
    return line.rfind(prefix,0)==0;
  });
}

void open(AutoSelectApp& app) {
  send("START"); send("HEADER");
  until(app,[]{return !latestFrame().empty();},"initial Motion pair/frame missing");
}

void expectPair() {
  const auto lines=rows(mockTx.bytes);
  const auto metadata=std::find(lines.begin(),lines.end(),description);
  require(metadata!=lines.end() && metadata+1!=lines.end(),"Motion metadata missing");
  const std::string& header=*(metadata+1);
  require(header.rfind("time_ms,frame_seq,ch0_raw_dx,ch0_raw_dy,ch0_iqa,ch0_status",0)==0 &&
          header.find("ch7_raw_dx,ch7_raw_dy,ch7_iqa,ch7_status")!=std::string::npos,
          "Motion metadata/header pair interrupted or malformed");
  require(std::none_of(lines.begin(),metadata,frame),"data arrived before the header");
  require(!received("#CHECK") && !received("ch0_frame_avg"),"legacy protocol leaked into Motion profile");
}

void expectResult(const std::string& bytes, const std::string& job,
                  const std::string& outcome, unsigned pass, unsigned fail, unsigned skipped) {
  const auto lines=rows(bytes);
  unsigned nextChannel=0,acks=0,ends=0;
  bool running=false;
  for (const auto& line : lines) {
    if (line.rfind(event("ACK",job),0)==0) {
      require(!running,"duplicate ACK");
      running=true; ++acks;
    } else if (line.rfind(event("CH",job),0)==0) {
      require(running && nextChannel<MOT_CHANNEL_COUNT,"unexpected result channel");
      require(line.find(" ch="+std::to_string(nextChannel)+" verdict=")!=std::string::npos,
              "result channels were not reported in ascending order");
      ++nextChannel;
    } else if (line.rfind(event("END",job),0)==0) {
      require(running && nextChannel==MOT_CHANNEL_COUNT,"terminal arrived before every result");
      const std::string state=outcome=="complete"?" committed=1 incomplete=0":" committed=0 incomplete=1";
      require(line==event("END",job)+" result="+outcome+state+
              " pass="+std::to_string(pass)+" fail="+std::to_string(fail)+
              " not_tested="+std::to_string(skipped),"terminal totals or state incorrect");
      running=false; ++ends;
    } else if (running) {
      require(!frame(line) && line!=description,"metadata or frame was emitted inside the FULL result boundary");
    }
    if (line.rfind("#FULL",0)==0) require(line.size()<=255,"FULL control exceeds line limit");
  }
  require(acks==1 && ends==1,"missing or repeated ACK/END");
}

void acquisitionSnapshot() {
  ChannelRecord channels[MOT_CHANNEL_COUNT];
  ChannelRecord& source=channels[0];
  source.qualification=Q_STARTUP_PASS;
  source.state=RS_READY;
  source.sample.valid=true;
  source.sample.atUs=UINT32_MAX-100;
  source.quality.valid=true;
  source.quality.iqa=42;
  source.quality.atMs=UINT32_MAX-15;
  source.quality.atUs=UINT32_MAX-90;
  channels[1].sample=source.sample;

  const AcquisitionFrame fresh=captureAcquisitionFrame(UINT32_MAX-20,4,channels,true);
  require(fresh.scanStartMs==UINT32_MAX-20 && fresh.completedAtMs==4,
          "snapshot lost scan timing across counter rollover");
  require(fresh.motionUsable(0) && fresh.qualityUsable(0) && !fresh.motionUsable(1),
          "snapshot lost a valid zero sample, treated fresh IQA as stale, or admitted an excluded sample");
  const AcquisitionFrame blocked=captureAcquisitionFrame(UINT32_MAX-20,4,channels,false);
  require(!blocked.motionUsable(0) && !blocked.qualityUsable(0),
          "snapshot admitted a sample while the bus was blocked");
  const uint32_t staleAt=source.quality.atMs+
      static_cast<uint32_t>(MOT_QUALITY_INTERVAL_US*MOT_QUALITY_STALE_PERIODS/1000)+1U;
  const AcquisitionFrame stale=captureAcquisitionFrame(UINT32_MAX-20,staleAt,channels,true);
  require(stale.motionUsable(0) && !stale.qualityUsable(0),
          "stale IQA did not remain independent of motion validity");
  source.sample=Sample();
  source.quality=QualitySample();
  require(fresh.channel[0].motion.atUs==UINT32_MAX-100 &&
          fresh.channel[0].quality.atUs==UINT32_MAX-90 && fresh.channel[0].quality.iqa==42,
          "later channel mutation changed the frozen snapshot");
}

void bootCommands() {
  reset(); AutoSelectApp app;
  send("START"); send("START"); send("HEADER"); send("HEADER"); send("FULL "+id);
  app.begin();
  until(app,[]{return !latestFrame().empty();},"boot-time START/HEADER did not become ready");
  expectPair();
  require(received(event("ERROR")+" reason=booting") && !received(event("ACK")),"boot-time FULL was not rejected");
  const uint32_t seq=frameSequence(latestFrame());
  send("START"); send("HEADER");
  until(app,[&]{return frameSequence(latestFrame())>seq;},"repeat START reset sequence or interrupted acquisition");
  require(app.qualifiedCount==MOT_CHANNEL_COUNT,"boot did not admit all mock channels");
  for (const ChannelRecord& ch : app.channel) {
    require(ch.qualification==Q_STARTUP_PASS && ch.qualifyValid==1 && ch.qualifyQualityValid==1,
            "startup did not admit the channel from exactly one verified sample");
    require(ch.qualifyElapsedMs<MOT_QUALIFY_DURATION_MS,"startup used the timed FULL window");
  }
}

void partialStopAndDuplicate() {
  reset(); AutoSelectApp app; app.begin(); open(app);
  const uint32_t seq=frameSequence(latestFrame());
  pump(app,20,0);
  mockTx.maxChunk=1; mockTx.writable=false;
  const size_t operations=app.bus.hardware.operations.size();
  send("FULL "+id);
  pump(app,20);
  require(!complete(event("ACK")) && app.bus.hardware.operations.size()==operations,
          "FULL performed sensor I/O while ACK was backpressured");
  size_t atAck=0;
  mockTx.onWrite=[&](const std::string& part) {
    if (!atAck && part=="\n" && complete(event("ACK")))
      atAck=app.bus.hardware.operations.size();
  };
  mockTx.writable=true;
  until(app,[]{return complete(event("ACK"));},"one-byte ACK did not complete");
  mockTx.onWrite=nullptr;
  require(atAck==operations,"partial ACK authorized sensor I/O");
  send("FULL "+id); send("FULL "+nextId); send("STOP"); send("HEADER");
  until(app,[]{return complete(event("END"));},"STOP incorrectly aborted FULL");
  const size_t atEnd=mockTx.bytes.find('\n',mockTx.bytes.find(event("END")))+1;
  pump(app,400);
  expectResult(mockTx.bytes,id,"complete",8,0,0);
  for (const ChannelRecord& ch : app.channel) {
    require(ch.qualification==Q_PASS && ch.qualifyElapsedMs>=MOT_QUALIFY_DURATION_MS,
            "explicit FULL did not use the timed qualification window");
  }
  require(received(event("ERROR")+" reason=duplicate") && received(event("ERROR",nextId)+" reason=busy"),
          "wrong duplicate/busy response");
  const std::string stopped=mockTx.bytes.substr(atEnd);
  require(stopped.find(description)!=std::string::npos,"deferred HEADER not sent after FULL");
  const auto stoppedRows=rows(stopped);
  require(std::none_of(stoppedRows.begin(),stoppedRows.end(),frame),"STOP allowed post-FULL telemetry");
  send("FULL "+id);
  const size_t old=mockTx.bytes.size();
  until(app,[&]{return mockTx.bytes.find(event("ERROR")+" reason=duplicate",old)!=std::string::npos;},
        "completed ID lost its duplicate protection");
  send("START"); send("HEADER");
  until(app,[&]{return frameSequence(latestFrame())>seq;},"fresh frames did not resume with a stable sequence");
}

void zeroQualified() {
  reset(); AutoSelectApp app; app.begin(); open(app);
  app.bus.hardware.present.fill(false);
  send("FULL "+id);
  until(app,[]{return complete(event("END"));},"zero-qualified FULL did not finish");
  expectResult(mockTx.bytes,id,"complete",0,8,0);
  require(app.qualifiedCount==0,"zero-result commit did not update membership");
  const size_t bytes=mockTx.bytes.size();
  send("HEADER"); pump(app,100);
  const auto after=rows(mockTx.bytes.substr(bytes));
  require(std::none_of(after.begin(),after.end(),frame),"zero-channel result emitted measurements");

  // A header at boot is independent of whether any channel can stream.
  reset(); AutoSelectApp absent; absent.bus.hardware.present.fill(false);
  send("START"); send("HEADER"); absent.begin(); pump(absent,100);
  expectPair();
  require(latestFrame().empty(),"zero-channel boot generated a data row");
  send("FULL "+id);
  until(absent,[]{return complete(event("END"));},"header-only connection could not start FULL");
  expectResult(mockTx.bytes,id,"complete",0,8,0);
}

void timeoutAndIsolationFailure() {
  reset(); AutoSelectApp app; app.begin(); open(app);
  send("FULL "+id);
  until(app,[]{return complete(event("ACK"));},"calibration ACK missing");
  const auto resetsAtAck=app.bus.hardware.resetCalls;
  until(app,[]{return complete(event("END"));},"calibration END missing");
  const auto budget=app.bus.hardware.resetCalls-resetsAtAck;
  require(budget>0,"FULL did not attempt final isolation");
  unsigned resets=0;
  app.bus.hardware.resetHook=[&] {return ++resets>=budget?I2C_TIMEOUT:I2C_OK;};
  send("FULL "+nextId);
  until(app,[]{return complete(event("END",nextId));},"failed isolation did not report END");
  expectResult(mockTx.bytes,nextId,"bus_error",8,0,0);
  require(app.qualifiedCount==8,"failed isolation replaced membership");
  const auto bytes=mockTx.bytes.size();
  send("STOP"); send("START"); send("HEADER"); send("FULL "+id); pump(app,300);
  require(received(event("ERROR")+" reason=incomplete"),"failed isolation did not latch incomplete");
  const auto after=rows(mockTx.bytes.substr(bytes));
  require(std::none_of(after.begin(),after.end(),frame),"failed isolation allowed normal telemetry");

  reset(); AutoSelectApp blocked; blocked.begin(); open(blocked); pump(blocked,20,0);
  mockTx.writable=false;
  const auto operations=blocked.bus.hardware.operations.size();
  send("FULL "+id); pump(blocked,8);
  fakeUs+=120000000UL; pump(blocked,8);
  require(blocked.bus.hardware.operations.size()==operations,"timed-out ACK caused sensor operations");
  mockTx.writable=true;
  until(blocked,[]{return complete(event("END"));},"timed-out ACK did not drain a terminal");
  expectResult(mockTx.bytes,id,"timeout",0,0,8);
}

void reconnect(bool committed) {
  reset(); AutoSelectApp app; app.begin(); open(app);
  if (committed) app.bus.hardware.present[3]=false;
  send("FULL "+id);
  until(app,[]{return complete(event("ACK"));},"disconnect ACK missing");
  const auto atAck=app.bus.hardware.operations.size();
  if (committed) {
    until(app,[]{return complete(event("CH"));},"commit was not reached before disconnect");
    require(app.qualifiedCount==7,"FULL did not commit before its report");
  } else {
    until(app,[&]{return app.bus.hardware.operations.size()>atAck+8;},"FULL never started before disconnect");
  }
  mockTx.connected=false; pump(app,300);
  if (!committed) {
    const auto afterCleanup=app.bus.hardware.operations.size();
    pump(app,300);
    require(app.bus.hardware.operations.size()==afterCleanup,"disconnected cleanup continued indefinitely");
    require(app.qualifiedCount==8,"pre-commit disconnect changed membership");
  }
  mockTx.bytes.clear(); mockTx.connected=true; pump(app,6);
  send("START"); send("HEADER"); pump(app,100);
  expectPair();
  require(!received(event("END")) && !received(event("CH")),"same-boot reconnect replayed an old job");
  if (committed) {
    require(!latestFrame().empty() && app.qualifiedCount==7,"post-commit disconnect erased membership");
  } else {
    require(latestFrame().empty(),"incomplete reconnect resumed measurements");
    send("FULL "+nextId); pump(app,100);
    require(received(event("ERROR",nextId)+" reason=incomplete"),"incomplete state did not survive reconnect");
  }
}
}

int main() {
  try {
    acquisitionSnapshot();
    std::cout<<"PASS acquisition snapshot validity, freshness and timestamps\n";
    bootCommands();
    std::cout<<"PASS boot requests, paired schema and repeat START\n";
    partialStopAndDuplicate();
    std::cout<<"PASS partial ACK/END ordering, STOP, duplicate and busy\n";
    zeroQualified();
    std::cout<<"PASS complete zero channels and header-only boot\n";
    timeoutAndIsolationFailure();
    std::cout<<"PASS independent deadline and final isolation latch\n";
    reconnect(false); reconnect(true);
    std::cout<<"PASS pre/post-commit USB loss, finite cleanup and no replay\n";
  } catch (const std::exception& error) {
    std::cerr<<"FAIL: "<<error.what()<<'\n';
    return 1;
  }
}
