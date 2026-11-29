#include "Arduino.h"
#include "MockTx.h"
#define MOT_TX_BACKEND MockTx
#include "../CsvOutput.h"
#include <algorithm>
#include <functional>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

static unsigned cases=0;
static void check(bool condition,const char* reason) { if(!condition)throw std::runtime_error(reason); }
static void test(const char* name,const std::function<void()>& body) {
  fakeUs=0;mockTx=MockTxState{};body();++cases;std::cout<<"PASS "<<name<<'\n';
}
static std::vector<std::string> lines(const std::string& text) {
  std::vector<std::string> result;std::istringstream input(text);
  for(std::string line;std::getline(input,line);)if(!line.empty())result.push_back(line);
  return result;
}
static std::vector<long long> numbers(const std::string& line) {
  std::vector<long long> result;std::istringstream input(line);
  for(std::string cell;std::getline(input,cell,',');) {
    size_t used=0;result.push_back(std::stoll(cell,&used));
    check(used==cell.size(),"numeric field contains injected diagnostic bytes");
  }
  check(result.size()==49,"data row does not contain 49 fields");return result;
}
static std::vector<std::vector<long long>> rows(const std::string& text) {
  std::vector<std::vector<long long>> result;
  for(const auto& line:lines(text))
    if(line[0]!='#' && line.rfind("time_ms,",0)!=0)result.push_back(numbers(line));
  return result;
}
static unsigned occurrences(const std::string& text,const std::string& needle) {
  unsigned count=0;size_t position=0;
  while((position=text.find(needle,position))!=std::string::npos){++count;position+=needle.size();}
  return count;
}
static CsvFrame frame(uint32_t timestamp,uint32_t generation=1,bool quality=true) {
  CsvFrame result;result.timeMs=timestamp;
  for(unsigned ch=0;ch<8;++ch) {
    auto& value=result.channel[ch];value.dx=ch;value.dy=-static_cast<int>(ch);
    value.status=CsvStatus::MOTION_VALID;
    if(quality) {
      value.frameAvg=40+ch;value.shutter=20+ch;value.iqa=100+ch;
      value.status|=CsvStatus::QUALITY_VALID;value.qualityGeneration=generation;
    }
  }
  return result;
}
static void drain(CsvOutput& output,unsigned polls=3000) { for(unsigned i=0;i<polls;++i)output.poll(); }
static void ready(CsvOutput& output) { output.begin(921600);output.setDataReady();drain(output);mockTx.bytes.clear(); }

int main(){try{
  test("session emits one header before its first 49-field row",[]{
    CsvOutput output;output.begin(921600);output.setDataReady();
    check(output.enqueueFrame(frame(123)),"first frame rejected");drain(output);
    const auto all=lines(mockTx.bytes);
    check(all.size()==(MOT_CSV_DIAGNOSTICS?3U:2U),"unexpected session lines");
    check(occurrences(mockTx.bytes,"time_ms,")==1,"header missing or repeated");
    check((mockTx.bytes.find("#PROTO version=3 fields=49 channels=8")!=std::string::npos)==!!MOT_CSV_DIAGNOSTICS,
          "protocol metadata drifted from v3 or appeared with diagnostics disabled");
    const auto data=rows(mockTx.bytes);check(data.size()==1 && data[0][0]==123,"row missing after header");
    check(output.sentRows==1 && output.droppedRows==0 && mockTx.baud==921600,"accepted row counters differ");
    check(mockTx.bytes.back()=='\n',"last data row is not newline terminated");
  });

  test("partial row completes before diagnostics or later data and commits only at newline",[]{
    CsvOutput output;ready(output);mockTx.maxChunk=1;
    check(output.enqueueFrame(frame(100)),"first partial row rejected");output.poll();
    check(output.sentRows==0 && !mockTx.bytes.empty() && mockTx.bytes.find('\n')==std::string::npos,
          "partial row counted as fully accepted");
    check(output.enqueueDiagnostic("during partial row",18),"diagnostic enqueue failed");
    check(output.enqueueFrame(frame(101)),"second row rejected");drain(output);
    const auto all=lines(mockTx.bytes);const auto data=rows(mockTx.bytes);
    check(data.size()==2 && data[0][0]==100 && data[1][0]==101,"rows reordered or truncated");
    if(MOT_CSV_DIAGNOSTICS)check(all.size()==3 && all[1]=="# during partial row","diagnostic interleaved with a row");
    else check(all.size()==2,"disabled diagnostics reached stream");
    check(output.sentRows==2,"completed rows not counted");
  });

  test("host backpressure remains bounded and drops newest complete queued rows",[]{
    CsvOutput output;ready(output);mockTx.writable=false;
    const auto start=fakeUs,calls=mockTx.calls;
    for(unsigned i=0;i<MOT_TX_DATA_QUEUE_DEPTH;++i)
      check(output.enqueueFrame(frame(i)),"queue rejected a row before capacity");
    check(!output.enqueueFrame(frame(999)),"full queue accepted overflow row");
    check(output.queuedRows()==MOT_TX_DATA_QUEUE_DEPTH && output.droppedRows==1,"queue depth or drop count wrong");
    output.poll();
    check(fakeUs==start && mockTx.calls==calls+1 && output.sentRows==0,"paused USB blocked or spun in poll");
    mockTx.writable=true;drain(output);
    const auto data=rows(mockTx.bytes);check(data.size()==MOT_TX_DATA_QUEUE_DEPTH,"whole-row drop changed queued rows");
    for(unsigned i=0;i<data.size();++i)check(data[i][0]==i,"queued data reordered or overwritten");
  });

  test("dropped fresh-quality frame does not consume QUALITY_NEW for next accepted row",[]{
    CsvOutput output;ready(output);output.enqueueFrame(frame(1,1));drain(output);mockTx.bytes.clear();
    mockTx.writable=false;
    for(unsigned i=0;i<MOT_TX_DATA_QUEUE_DEPTH;++i)output.enqueueFrame(frame(10+i,1));
    check(!output.enqueueFrame(frame(99,2)),"test did not drop the fresh-quality frame");
    mockTx.writable=true;drain(output);check(output.enqueueFrame(frame(100,2)),"new frame rejected after drain");drain(output);
    const auto data=rows(mockTx.bytes);
    for(unsigned i=0;i<MOT_TX_DATA_QUEUE_DEPTH;++i)
      check(!(data[i][6]&CsvStatus::QUALITY_NEW),"unchanged generation marked new");
    check(data.back()[0]==100 && (data.back()[6]&CsvStatus::QUALITY_NEW),"dropped generation suppressed the next NEW");
  });

  test("quality epoch survives an invalid row and recognizes unchanged-value fresh generation",[]{
    CsvOutput output;ready(output);output.enqueueFrame(frame(1,7));drain(output);
    output.enqueueFrame(frame(2,7,false));drain(output);output.enqueueFrame(frame(3,7));drain(output);
    output.enqueueFrame(frame(4,8));drain(output);
    const auto data=rows(mockTx.bytes);check(data.size()==4,"quality epoch test lost rows");
    check((data[0][6]&CsvStatus::QUALITY_NEW) && !(data[1][6]&CsvStatus::QUALITY_NEW) &&
          !(data[2][6]&CsvStatus::QUALITY_NEW) && (data[3][6]&CsvStatus::QUALITY_NEW),"quality generation epoch is not delivery based");
  });

  test("disconnect drops partial and queued rows then reconnects with sync header and reset quality epoch",[]{
    CsvOutput output;ready(output);output.enqueueFrame(frame(1,3));drain(output);
    mockTx.bytes.clear();mockTx.maxChunk=1;output.enqueueFrame(frame(2,3));output.poll();
    output.enqueueFrame(frame(3,3));const auto prefix=mockTx.bytes;
    check(!prefix.empty() && prefix.find('\n')==std::string::npos,"test did not stop inside a row");
    mockTx.connected=false;output.poll();
    check(output.sentRows==1 && output.droppedRows==2 && output.queuedRows()==0,"disconnect did not discard whole pending frames");
    check(!output.enqueueFrame(frame(4,3)),"disconnected host accepted a frame");
    mockTx.connected=true;output.poll();check(output.enqueueFrame(frame(5,3)),"reconnected host rejected data");drain(output);
    check(mockTx.bytes.compare(prefix.size(),1,"\n")==0,"reconnect did not terminate prior partial line");
    const auto session=mockTx.bytes.substr(prefix.size()+1);const auto data=rows(session);
    check(occurrences(session,"time_ms,")==1 && data.size()==1 && data[0][0]==5,"reconnect header missing or stale rows leaked");
    check(data[0][6]&CsvStatus::QUALITY_NEW,"new receiver did not see initial cached quality as new");
    check(output.connectionCount==2,"connection transitions not counted");
  });

  test("diagnostic console prefixes startup lines and drops overlong lines atomically",[]{
    diag().begin(921600);diag().print("startup ");diag().println(42);drain(csvOutput());
    if(MOT_CSV_DIAGNOSTICS)check(mockTx.bytes=="# startup 42\n","startup diagnostic line is not # prefixed");
    else check(mockTx.bytes.empty(),"diagnostics disabled but startup line transmitted");
    mockTx.bytes.clear();const auto dropped=csvOutput().diagnosticsDropped;
    diag().println(std::string(MOT_TX_DIAG_LINE_BYTES,'x').c_str());drain(csvOutput());
    check(mockTx.bytes.empty(),"truncated diagnostic line leaked onto stream");
    check(csvOutput().diagnosticsDropped==dropped+(MOT_CSV_DIAGNOSTICS?1U:0U),"overflow diagnostic counter wrong");
    diag().println("next complete line");drain(csvOutput());
    if(MOT_CSV_DIAGNOSTICS)check(mockTx.bytes=="# next complete line\n","overflow poisoned following diagnostic line");
  });

  test("diagnostic integer limits remain exact in decimal and hexadecimal",[]{
    diag().begin(921600);diag().print("limits ");diag().print(INT32_MIN);diag().print(' ');
    diag().print(UINT32_MAX);diag().print(' ');diag().print(UINT32_MAX,HEX);diag().println();drain(csvOutput());
    if(MOT_CSV_DIAGNOSTICS)check(mockTx.bytes=="# limits -2147483648 4294967295 FFFFFFFF\n",
                                "diagnostic integer boundary formatting is incorrect");
    else check(mockTx.bytes.empty(),"disabled diagnostic integer values were transmitted");
  });

  test("required controls precede queued telemetry and ignore diagnostic suppression",[]{
    CsvOutput output;ready(output);
    check(output.enqueueFrame(frame(400)),"telemetry enqueue failed");
    check(output.enqueueDiagnostic("queued diagnostic",17),"diagnostic enqueue failed");
    const std::string reply="#CHECK ACK boot=b job=j";
    check(output.enqueueControl(reply.data(),reply.size()),"required reply rejected");
    check(output.controlPending(),"queued control not visible");
    drain(output);
    check(mockTx.bytes.rfind(reply+"\n",0)==0,"required reply did not precede queued telemetry/logs");
    check(!output.controlPending(),"completed control remained pending");
    check(rows(mockTx.bytes).size()==1,"required reply corrupted 49-field telemetry");
  });

  test("control queue reports saturation and preserves FIFO across backpressure",[]{
    CsvOutput output;ready(output);mockTx.writable=false;
    for(unsigned i=0;i<4;++i) {
      const std::string reply="#CHECK STATUS job="+std::to_string(i);
      check(output.enqueueControl(reply.data(),reply.size()),"control queue rejected before capacity");
    }
    const std::string retry="#CHECK END job=retry";
    check(!output.enqueueControl(retry.data(),retry.size()),"full control queue silently accepted overflow");
    const auto calls=mockTx.calls;output.poll();
    check(mockTx.calls==calls+1 && output.controlPending() && mockTx.bytes.empty(),
          "blocked control output spun or claimed completion");
    mockTx.writable=true;mockTx.maxChunk=1;drain(output);
    const auto all=lines(mockTx.bytes);check(all.size()==4,"queued controls were dropped or duplicated");
    for(unsigned i=0;i<4;++i)
      check(all[i]=="#CHECK STATUS job="+std::to_string(i),"control FIFO changed");
    check(output.enqueueControl(retry.data(),retry.size()),"caller could not retry after drain");
    drain(output);check(occurrences(mockTx.bytes,retry+"\n")==1,"retried control was duplicated or lost");
  });

  test("control tickets complete only after the final byte and ignore rejected enqueues",[]{
    CsvOutput output;ready(output);
    check(output.lastControlTicket()==0 && !output.controlComplete(0),"new output had a completed ticket");
    const std::string reply="#CHECK "+std::string(180,'a');
    check(output.enqueueControl(reply.data(),reply.size()),"ticketed control rejected");
    const uint32_t ticket=output.lastControlTicket();
    check(ticket==1 && !output.controlComplete(ticket),"enqueue was treated as a completed control");
    check(!output.enqueueControl("bad",3) && output.lastControlTicket()==ticket,
          "rejected enqueue advanced its ticket");
    mockTx.maxChunk=1;mockTx.onWrite=[](const std::string&){mockTx.writable=false;};
    output.poll();
    check(mockTx.bytes.size()==1 && !output.controlComplete(ticket),"partial control was marked complete");
    mockTx.onWrite={};mockTx.writable=true;drain(output);
    check(output.controlComplete(ticket) && !output.controlComplete(0),"newline did not complete its ticket");
  });

  test("a specific control ticket completes while later controls remain pending",[]{
    CsvOutput output;ready(output);mockTx.maxChunk=1;
    const std::string ack="#CHECK ACK job=one", status="#CHECK STATUS job=one";
    check(output.enqueueControl(ack.data(),ack.size()),"ACK rejected");
    const uint32_t ackTicket=output.lastControlTicket();
    check(output.enqueueControl(status.data(),status.size()),"STATUS rejected");
    const uint32_t statusTicket=output.lastControlTicket();
    check(statusTicket==ackTicket+1,"successful tickets were not monotonic");
    mockTx.onWrite=[&](const std::string&){
      if(mockTx.bytes.find(ack+"\n")!=std::string::npos)mockTx.writable=false;
    };
    drain(output);
    check(output.controlComplete(ackTicket) && !output.controlComplete(statusTicket) && output.controlPending(),
          "later pending controls hid the completed ACK or completed prematurely");
    mockTx.onWrite={};mockTx.writable=true;drain(output);
    check(output.controlComplete(statusTicket) && output.controlComplete(ackTicket),
          "ordered control completion lost an earlier ticket");
  });

  test("discarding a partial control does not complete its ticket and begin resets tickets",[]{
    CsvOutput output;ready(output);
    const std::string first="#CHECK ACK job=old", dropped="#CHECK END job=dropped";
    check(output.enqueueControl(first.data(),first.size()),"first control rejected");
    const uint32_t completed=output.lastControlTicket();drain(output);
    check(output.enqueueControl(dropped.data(),dropped.size()),"second control rejected");
    const uint32_t pending=output.lastControlTicket();
    mockTx.maxChunk=1;mockTx.onWrite=[](const std::string&){mockTx.writable=false;};output.poll();
    check(!output.controlComplete(pending),"partial dropped control already complete");
    mockTx.connected=false;output.poll();
    check(!output.controlPending() && !output.controlComplete(pending) && output.controlComplete(completed),
          "discard promoted an unfinished ticket or erased a completed ticket");
    mockTx.onWrite={};mockTx.connected=true;mockTx.writable=true;drain(output);
    check(!output.controlComplete(pending) && output.lastControlTicket()==pending,
          "reconnect completed a discarded control without sending it");
    output.begin(921600);
    check(output.lastControlTicket()==0 && !output.controlComplete(completed) && !output.controlComplete(pending),
          "begin did not reset control ticket history");
  });

  test("control lines reject malformed framing and retain the maximum bounded payload",[]{
    CsvOutput output;ready(output);
    check(!output.enqueueControl(nullptr,12),"null control accepted");
    check(!output.enqueueControl("#CHECK",6),"incomplete prefix accepted");
    check(!output.enqueueControl("#OTHER value",12),"foreign control prefix accepted");
    check(!output.enqueueControl("#CHECK bad\nline",15),"embedded LF accepted");
    check(!output.enqueueControl("#CHECK bad\rline",15),"embedded CR accepted");
    const std::string embedded("#CHECK x\0y",10);
    check(!output.enqueueControl(embedded.data(),embedded.size()),"embedded NUL accepted");
    const std::string maximum="#CHECK "+std::string(248,'x');
    check(maximum.size()==255 && output.enqueueControl(maximum.data(),maximum.size()),
          "maximum control payload rejected");
    const std::string oversized=maximum+"x";
    check(!output.enqueueControl(oversized.data(),oversized.size()),"oversized control accepted");
    drain(output);check(mockTx.bytes==maximum+"\n","bounded control payload was truncated");
  });

  test("pause finishes a partial row and discards queued telemetry before the control boundary",[]{
    CsvOutput output;ready(output);mockTx.maxChunk=1;
    check(output.enqueueFrame(frame(410,7)),"partial row enqueue failed");output.poll();
    check(!mockTx.bytes.empty() && mockTx.bytes.find('\n')==std::string::npos,
          "test did not start a partial row");
    check(output.enqueueFrame(frame(411,7)),"queued row rejected");
    check(output.enqueueDiagnostic("queued",6),"queued diagnostic rejected");
    output.pauseData();
    check(!output.dataBoundaryReady(),"partial row incorrectly reported a completed boundary");
    check(!output.enqueueFrame(frame(412,7)),"pause accepted new telemetry");
    check(output.enqueueDiagnostic("paused",6)==!static_cast<bool>(MOT_CSV_DIAGNOSTICS),
          "paused diagnostic behavior changed");
    const std::string terminal="#CHECK END boot=b job=j idle=1";
    check(output.enqueueControl(terminal.data(),terminal.size()),"pause blocked a required control");
    drain(output);
    const auto all=lines(mockTx.bytes);const auto data=rows(mockTx.bytes);
    check(all.size()==2 && data.size()==1 && data[0][0]==410 && all[1]==terminal,
          "partial row or required boundary was interleaved, dropped or reordered");
    check(output.sentRows==1 && output.droppedRows==2 && output.queuedRows()==0,
          "pause telemetry accounting changed");
    check(output.diagnosticsDropped==(MOT_CSV_DIAGNOSTICS?2U:0U),"pause diagnostic drops not counted");
    check(!output.controlPending() && output.dataBoundaryReady(),"drained pause did not reach a boundary");
    output.resumeData();check(output.enqueueFrame(frame(413,7)),"resume did not accept telemetry");drain(output);
    const auto resumed=rows(mockTx.bytes);
    check(resumed.size()==2 && resumed.back()[0]==413 &&
          (resumed.back()[6]&CsvStatus::QUALITY_NEW),"resume retained the old quality epoch");
  });

  test("pause discards an unwritten active row and preserves controls until disconnect",[]{
    CsvOutput output;ready(output);mockTx.writable=false;
    check(output.enqueueFrame(frame(420)),"row enqueue failed");output.poll();
    check(output.enqueueFrame(frame(421)),"second row enqueue failed");
    output.pauseData();
    check(output.droppedRows==2 && output.dataBoundaryReady(),"unwritten data remained past the pause boundary");
    const std::string reply="#CHECK ACK boot=b job=j";
    check(output.enqueueControl(reply.data(),reply.size()),"control not accepted while paused");
    output.poll();check(output.controlPending(),"blocked active control not pending");
    mockTx.connected=false;output.poll();
    check(!output.controlPending(),"disconnected control was not discarded");
    check(!output.enqueueControl(reply.data(),reply.size()),"disconnected control enqueue did not fail");
    mockTx.connected=true;mockTx.writable=true;output.poll();
    check(output.enqueueControl(reply.data(),reply.size()),"controller could not resend after reconnect");
    drain(output);
    check(occurrences(mockTx.bytes,reply+"\n")==1 && rows(mockTx.bytes).empty(),
          "reconnect duplicated controls or resumed paused telemetry");
    output.resumeData();check(output.enqueueFrame(frame(422)),"explicit resume rejected data");drain(output);
    check(rows(mockTx.bytes).size()==1,"explicit resume did not restore telemetry");
  });

  test("pause preserves a partial diagnostic before a required control",[]{
    CsvOutput output;ready(output);mockTx.maxChunk=1;
    check(output.enqueueDiagnostic("partial diagnostic",18),"diagnostic rejected");output.poll();
    output.pauseData();
    const std::string reply="#CHECK STATUS idle=1";
    check(output.enqueueControl(reply.data(),reply.size()),"required reply rejected");drain(output);
    const auto all=lines(mockTx.bytes);
    if(MOT_CSV_DIAGNOSTICS)
      check(all.size()==2 && all[0]=="# partial diagnostic" && all[1]==reply,
            "partial diagnostic was truncated by pause or control");
    else check(all.size()==1 && all[0]==reply,"diagnostic suppression hid required control");
  });

  test("required controls work before data-ready and receive bytes without a writable TX",[]{
    CsvOutput output;output.begin(921600);
    const std::string capability="#CHECK CAPS version=1";
    check(output.enqueueControl(capability.data(),capability.size()),"startup capability rejected");drain(output);
    check(mockTx.bytes==capability+"\n","startup control depended on telemetry readiness");
    mockTx.input=std::string("Q")+static_cast<char>(255);mockTx.writable=false;
    check(output.readByte()=='Q' && output.readByte()==255 && output.readByte()==-1,
          "receive did not consume one unsigned byte without waiting for TX");
    mockTx.input="R";mockTx.inputOffset=0;mockTx.connected=false;
    check(output.readByte()==-1 && mockTx.inputOffset==0,"disconnected receive consumed input");
    mockTx.connected=true;check(output.readByte()=='R' && output.readByte()==-1,"receive did not recover");
  });

  test("diagnostics reject embedded newlines without corrupting following data",[]{
    CsvOutput output;ready(output);const auto dropped=output.diagnosticsDropped;
    const bool accepted=output.enqueueDiagnostic("bad\nline",8);
    check(accepted==!static_cast<bool>(MOT_CSV_DIAGNOSTICS),"embedded newline diagnostic accepted");
    output.enqueueFrame(frame(300));drain(output);
    check(rows(mockTx.bytes).size()==1 && output.diagnosticsDropped==dropped+(MOT_CSV_DIAGNOSTICS?1U:0U),
          "diagnostic rejection corrupted CSV data");
  });
  std::cout<<cases<<" CSV output scenarios passed\n";return 0;
}catch(const std::exception& e){std::cerr<<"FAIL: "<<e.what()<<'\n';return 1;}}
