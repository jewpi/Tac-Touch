#pragma once
#include "MotionProtocol.h"
#include "QualificationTask.h"

// A Motion connection owns at most one original report. The last accepted
// ID remains for duplicate rejection across START/STOP and USB reconnects.
class MotionFull {
 public:
  MotionFull(SensorBus& bus, SensorProtocol& protocol, ChannelRecord* channels,
             uint8_t* qualified, uint8_t& qualifiedCount)
      : bus_(bus), task_(bus,protocol), channels_(channels),
        qualified_(qualified), qualifiedCount_(qualifiedCount) {}

  void begin() {
    state_=Idle; lastId_[0]='\0'; incomplete_=resume_=false;
    live_=headerRequested_=flushRx_=false;
    connection_=writeErrors_=0; resetInput(); error_[0]='\0';
  }

  bool pausesAcquisition() const { return state_!=Idle || incomplete_; }
  bool takeResume() { const bool value=resume_; resume_=false; return value; }

  void poll(bool ready) {
    CsvOutput& out=csvOutput();
    const bool connected=out.connected();
    const bool replaced=connection_ && connection_!=out.connectionCount;
    const bool writeFailed=writeErrors_!=out.writeErrors;
    if ((live_ && !connected) || replaced || writeFailed) {
      resetInput(); error_[0]='\0'; headerRequested_=false; flushRx_=true;
      reportLive_=false;
      if (state_==Reporting) finishReport();
      else if (state_!=Idle) abort(writeFailed?"transport_error":"disconnected");
    }
    live_=connected; connection_=out.connectionCount; writeErrors_=out.writeErrors;
    if (connected && !writeFailed && !replaced) {
      if (state_==Reporting) report();
      if (error_[0] && out.enqueueControl(error_,strlen(error_))) error_[0]='\0';
      readCommands(ready);
    }
    execute();
    if (connected && ready && state_==Idle && headerRequested_) {
      out.requestMotionHeader();
      headerRequested_=false;
    }
  }

 private:
  enum State { Idle, AwaitAck, Running, Isolate, Commit, Cleanup, Reporting };
  static constexpr uint64_t FINAL_BUDGET_MS=
      16ULL*(static_cast<uint64_t>(MOT_I2C_TIMEOUT_US)+999ULL)/1000ULL*
      MOT_I2C_MAX_ATTEMPTS+1000ULL;
  static constexpr uint64_t FULL_BUDGET_MS=
      MOT_CHANNEL_COUNT*QualificationTask::budgetMs()+FINAL_BUDGET_MS+1000ULL;
  static_assert(FULL_BUDGET_MS<2147483648ULL,"FULL deadline must fit wrap-safe millis.");

  SensorBus& bus_;
  QualificationTask task_;
  ChannelRecord* channels_;
  uint8_t* qualified_;
  uint8_t& qualifiedCount_;
  ChannelRecord results_[MOT_CHANNEL_COUNT];
  State state_=Idle;
  bool incomplete_=false, resume_=false, taskActive_=false, committed_=false;
  bool live_=false, headerRequested_=false, flushRx_=false, reportLive_=false;
  bool badInput_=false;
  uint8_t ch_=0, attempts_=0, reportAt_=0;
  size_t inputSize_=0;
  uint32_t connection_=0, writeErrors_=0, startedAt_=0, ackTicket_=0, endTicket_=0;
  const char* outcome_=nullptr;
  char lastId_[MotionProtocol::ID_SIZE+1]={};
  char input_[MotionProtocol::MAX_COMMAND+1]={};
  char error_[256]={};

  void resetInput() { inputSize_=0; badInput_=false; }

  void readCommands(bool ready) {
    CsvOutput& out=csvOutput();
    for (size_t i=0; i<MotionProtocol::MAX_COMMAND; ++i) {
      const int value=out.readByte();
      if (value<0) { flushRx_=false; return; }
      if (flushRx_) continue;
      if (value=='\n') {
        if (inputSize_ && !badInput_) {
          input_[inputSize_]='\0'; handle(ready);
        }
        resetInput();
        return;
      }
      if (value<0x20 || value>0x7e || inputSize_==MotionProtocol::MAX_COMMAND) badInput_=true;
      if (!badInput_) input_[inputSize_++]=static_cast<char>(value);
    }
  }

  void error(const char* id, const char* reason) {
    char line[256];
    const int size=snprintf(line,sizeof(line),"#FULL event=ERROR id=%s reason=%s",id,reason);
    if (size<=0 || static_cast<size_t>(size)>=sizeof(line)) return;
    if (!csvOutput().enqueueControl(line,static_cast<size_t>(size)) && !error_[0])
      memcpy(error_,line,static_cast<size_t>(size)+1);
  }

  void handle(bool ready) {
    CsvOutput& out=csvOutput();
    if (strcmp(input_,"START")==0) { out.setMotionStreaming(true); return; }
    if (strcmp(input_,"STOP")==0) { out.setMotionStreaming(false); return; }
    if (strcmp(input_,"HEADER")==0) { headerRequested_=true; return; }
    if (strncmp(input_,"FULL ",5)!=0 || !MotionProtocol::validId(input_+5)) return;

    const char* id=input_+5;
    if (!ready) { error(id,"booting"); return; }
    if (strcmp(id,lastId_)==0) { error(id,"duplicate"); return; }
    if (state_!=Idle) { error(id,"busy"); return; }
    if (incomplete_) { error(id,"incomplete"); return; }
    if (!out.motionFramesEnabled()) { error(id,"not_streaming"); return; }
    char line[256];
    const int size=snprintf(line,sizeof(line),"#FULL event=ACK id=%s deadline_ms=%lu",
                            id,static_cast<unsigned long>(FULL_BUDGET_MS));
    if (size<=0 || static_cast<size_t>(size)>=sizeof(line) ||
        !out.enqueueControl(line,static_cast<size_t>(size))) {
      error(id,"tx_busy"); return;
    }
    out.pauseData();
    memcpy(lastId_,id,sizeof(lastId_));
    ackTicket_=out.lastControlTicket(); startedAt_=millis();
    state_=AwaitAck; ch_=0; committed_=taskActive_=false; reportLive_=true;
  }

  void abort(const char* reason) {
    if (state_==Cleanup) return;
    incomplete_=true;
    if (state_==AwaitAck) { finish(reason); return; }
    outcome_=reason;
    if (taskActive_) task_.cancel();
    state_=Cleanup; attempts_=0;
  }

  void execute() {
    if (state_==Idle || state_==Reporting) return;
    if (state_!=Cleanup &&
        static_cast<uint32_t>(millis()-startedAt_)>=FULL_BUDGET_MS-FINAL_BUDGET_MS)
      abort("timeout");
    switch (state_) {
      case AwaitAck:
        if (csvOutput().controlComplete(ackTicket_)) state_=Running;
        break;
      case Running:
        if (!taskActive_) { task_.begin(ch_); taskActive_=true; }
        task_.poll();
        if (task_.done()) {
          results_[ch_++]=task_.result(); taskActive_=false;
          if (ch_==MOT_CHANNEL_COUNT) { state_=Isolate; attempts_=0; }
        }
        break;
      case Isolate:
        if (bus_.resetAndVerify("full_final_isolate")) state_=Commit;
        else if (++attempts_>=MOT_I2C_MAX_ATTEMPTS) finish("bus_error");
        break;
      case Commit:
        commit(); finish("complete");
        break;
      case Cleanup:
        if (taskActive_) {
          task_.poll();
          if (task_.done()) taskActive_=false;
        } else if (bus_.recover("full_abort_isolate") || ++attempts_>=MOT_I2C_MAX_ATTEMPTS) {
          finish(outcome_);
        }
        break;
      case Idle:
      case Reporting:
        break;
    }
  }

  void commit() {
    uint8_t count=0;
    for (uint8_t ch=0; ch<MOT_CHANNEL_COUNT; ++ch) {
      ChannelRecord& current=channels_[ch];
      const ChannelRecord& candidate=results_[ch];
      current.qualification=candidate.qualification; current.state=candidate.state;
      if (!current.firstIssue.valid) current.firstIssue=candidate.firstIssue;
      if (candidate.lastIssue.valid) current.lastIssue=candidate.lastIssue;
      current.exclusion=candidate.exclusion;
      current.qualifyValid=candidate.qualifyValid;
      current.qualifyQualityValid=candidate.qualifyQualityValid;
      current.qualifyRetries=candidate.qualifyRetries;
      current.qualifyElapsedMs=candidate.qualifyElapsedMs;
      current.sample=Sample(); current.quality=QualitySample();
      current.cycleAttempts=current.consecutiveRecoveryFailures=0;
      current.awaitingRecoveryRead=false;
      current.nextRecoveryMs=current.settleStartedMs=0;
      if (current.qualified()) qualified_[count++]=ch;
    }
    for (uint8_t i=count; i<MOT_CHANNEL_COUNT; ++i) qualified_[i]=0;
    qualifiedCount_=count; committed_=true;
  }

  void finish(const char* outcome) {
    outcome_=outcome;
    incomplete_=!committed_;
    reportAt_=0; endTicket_=0;
    if (reportLive_) state_=Reporting;
    else finishReport();
  }

  void finishReport() {
    if (committed_) { csvOutput().resumeData(); resume_=true; }
    state_=Idle;
  }

  void report() {
    CsvOutput& out=csvOutput();
    if (endTicket_) {
      if (out.controlComplete(endTicket_)) finishReport();
      return;
    }
    char line[256];
    int size;
    if (reportAt_<MOT_CHANNEL_COUNT) {
      const char* verdict=reportAt_>=ch_?"not_tested":results_[reportAt_].qualified()?"pass":"fail";
      size=snprintf(line,sizeof(line),"#FULL event=CH id=%s ch=%u verdict=%s",lastId_,
                    static_cast<unsigned>(reportAt_),verdict);
    } else {
      unsigned pass=0;
      for (uint8_t i=0; i<ch_; ++i) if (results_[i].qualified()) ++pass;
      size=snprintf(line,sizeof(line),
                    "#FULL event=END id=%s result=%s committed=%u incomplete=%u pass=%u fail=%u not_tested=%u",
                    lastId_,outcome_,committed_?1U:0U,incomplete_?1U:0U,pass,
                    static_cast<unsigned>(ch_)-pass,static_cast<unsigned>(MOT_CHANNEL_COUNT-ch_));
    }
    if (size>0 && static_cast<size_t>(size)<sizeof(line) &&
        out.enqueueControl(line,static_cast<size_t>(size))) {
      if (reportAt_==MOT_CHANNEL_COUNT) endTicket_=out.lastControlTicket();
      else ++reportAt_;
    }
  }
};
