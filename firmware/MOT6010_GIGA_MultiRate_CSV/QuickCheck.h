#pragma once
#include <stdio.h>
#include <string.h>
#include "CheckProtocol.h"
#include "CsvOutput.h"
#include "SensorProtocol.h"
#include "QualificationTask.h"

// One fixed-memory diagnostic job. Sensor access is separate from reporting:
// a stopped host can delay delivery, never make a second sensor execution.
class QuickCheck {
 public:
  static const uint8_t READS_PER_CHANNEL = 3;
  static const uint32_t DEADLINE_MS = 10000UL;

  QuickCheck(SensorBus& bus, SensorProtocol& protocol, ChannelRecord* channels,
             uint8_t* qualified, uint8_t& qualifiedCount, const char* board)
      : bus_(bus), protocol_(protocol), channels_(channels), qualified_(qualified),
        qualifiedCount_(qualifiedCount), board_(board), qualification_(bus,protocol) {}

  void begin() {
    parser_.reset(); session_[0]=pending_[0]='\0';
    state_=Idle; hasResult_=reporting_=pauseOwned_=resume_=false;
    connected_=ready_=boundAnnouncing_=linkBound_=flushRx_=false; capsDirty_=true;
    lastConnection_=lastWriteErrors_=lastJob_=epoch_=0;
    ackTicket_=endTicket_=bindTicket_=coalesced_=0;
    reportAt_=0; replay_=false;
    full_=committed_=incomplete_=false; attempted_=qualifiedMask_=0;
    fullTaskActive_=false; abortOutcome_=nullptr; finalAttempt_=1;
  }
  bool pausesAcquisition() const { return pauseOwned_ || incomplete_; }
  bool takeResume() { const bool value=resume_; resume_=false; return value; }

  void poll(bool ready) {
    CsvOutput& out=csvOutput();
    const bool connected=out.connected();
    if (!connected) {
      if (connected_) {
        parser_.reset(); pending_[0]='\0'; boundAnnouncing_=linkBound_=false;
        if (executing()) stop("disconnected");
        if (hasResult_ && !executing()) { reporting_=true; reportAt_=0; replay_=!pauseOwned_; }
      }
      connected_=false;
      // USB loss must not strand a selected target or pending cleanup. No new
      // qualification is started after stop(); only bounded isolation runs.
      if (full_ && executing()) runExecution();
      return;
    }
    if (!connected_ || lastConnection_!=out.connectionCount ||
        lastWriteErrors_!=out.writeErrors) {
      // A failed writer may have discarded an uncompleted ACK. It must never
      // turn an empty TX queue into permission to start fresh sensor I/O.
      if (connected_ && lastConnection_!=out.connectionCount && executing()) stop("disconnected");
      if (connected_ && lastWriteErrors_!=out.writeErrors && executing()) stop("transport_error");
      parser_.reset(); pending_[0]='\0'; capsDirty_=true;
      boundAnnouncing_=linkBound_=false; flushRx_=true; endTicket_=0;
      if (hasResult_ && !executing()) {
        reporting_=true; reportAt_=0; replay_=!pauseOwned_;
      }
    }
    connected_=true; lastConnection_=out.connectionCount;
    lastWriteErrors_=out.writeErrors;
    if (ready_!=ready) {
      ready_=ready; capsDirty_=true;
      // Commands received in the last blocking boot operation must not become
      // deferred runtime requests just because qualification has now ended.
      parser_.reset(); flushRx_=true;
    }
    // Retained terminal reports get the next free control slot before a flood
    // of STATUS/invalid input can consume it. All queues remain bounded.
    if (reporting_) reportOne();
    if (pending_[0] && out.enqueueControl(pending_,strlen(pending_))) pending_[0]='\0';
    if (capsDirty_ && !pending_[0]) advertise();
    if (boundAnnouncing_ && out.controlComplete(bindTicket_)) {
      boundAnnouncing_=false; linkBound_=true;
    }

    SensorCheck::Command command;
    if (parser_.expire(millis())==SensorCheck::ParseResult::Timeout) error("bad_request",0,session());
    for (size_t i=0; i<SensorCheck::BYTES_PER_POLL; ++i) {
      const int value=out.readByte();
      if (value<0) { if (flushRx_) capsDirty_=true; flushRx_=false; break; }
      // Never inherit bytes buffered on an earlier USB connection. The host
      // observes CAPS then BIND/BOUND again before submitting a new job.
      if (flushRx_) continue;
      const auto parsed=parser_.feed(static_cast<uint8_t>(value),millis(),command);
      if (parsed==SensorCheck::ParseResult::Ready) { handle(command); break; }
      if (parsed!=SensorCheck::ParseResult::None) { error("bad_request",0,session()); break; }
    }
    runExecution();
    if (pauseOwned_ && !executing() && !reporting_ && out.controlComplete(endTicket_)) {
      if (!incomplete_) { out.resumeData(); resume_=true; }
      pauseOwned_=false; state_=Idle; capsDirty_=true;
    }
  }

 private:
  enum State { Idle, Waiting, Motion, Quality, FullRunning, FullFinal, FullCommit, FullCleanup, Finished };
  enum Verdict { NotTested, Pass, Fail };
  struct ChannelResult {
    Verdict verdict=NotTested;
    uint8_t reads=0, motionOk=0, qualityOk=0;
    int code=0;
    bool eligible=false, busFault=false;
    const char* reason="excluded";
    Sample motion;
    QualitySample quality;
  };
  SensorBus& bus_;
  SensorProtocol& protocol_;
  ChannelRecord* channels_;
  uint8_t* qualified_;
  uint8_t& qualifiedCount_;
  const char* board_;
  QualificationTask qualification_;
  ChannelRecord fullResult_[MOT_CHANNEL_COUNT];
  bool fullAttempted_[MOT_CHANNEL_COUNT] = {};
  SensorCheck::LineParser parser_;
  char session_[17] = {}, pending_[256] = {};
  ChannelResult result_[MOT_CHANNEL_COUNT];
  State state_=Idle;
  bool connected_=false,ready_=false,capsDirty_=true,boundAnnouncing_=false;
  bool linkBound_=false,flushRx_=false;
  bool hasResult_=false,reporting_=false,pauseOwned_=false,resume_=false,replay_=false;
  uint32_t lastConnection_=0,lastWriteErrors_=0,lastJob_=0,epoch_=0,startedAt_=0,finishedAt_=0;
  uint32_t ackTicket_=0,endTicket_=0,bindTicket_=0,coalesced_=0;
  uint8_t channelAt_=0,reportAt_=0;
  const char* outcome_="none";
  bool full_=false,committed_=false,incomplete_=false,fullTaskActive_=false;
  uint8_t attempted_=0,qualifiedMask_=0,finalAttempt_=1;
  uint32_t lastProgressAt_=0;
  const char* abortOutcome_=nullptr;
  static constexpr uint64_t FINAL_BUDGET_MS=
      16ULL*(static_cast<uint64_t>(MOT_I2C_TIMEOUT_US)+999ULL)/1000ULL*
      MOT_I2C_MAX_ATTEMPTS+1000ULL;
  static constexpr uint64_t FULL_BUDGET_MS=
      static_cast<uint64_t>(MOT_CHANNEL_COUNT)*QualificationTask::budgetMs()+FINAL_BUDGET_MS+1000ULL;
  static_assert(FULL_BUDGET_MS<2147483648ULL,"FULL deadline must fit wrap-safe millis.");

  const char* session() const { return session_[0] ? session_ : "none"; }
  bool executing() const { return state_!=Idle && state_!=Finished; }
  const char* phase() const {
    if (!ready_ || flushRx_) return "boot";
    if (state_==Waiting) return "waiting";
    if (executing()) return "running";
    return reporting_ || pauseOwned_ ? "reporting" : "idle";
  }
  bool emit(const char* text) {
    if (csvOutput().enqueueControl(text,strlen(text))) return true;
    // One pending reply bounds memory. Continue RX for CANCEL; a peer that
    // violates max_inflight=1 may have redundant STATE/errors coalesced. This
    // is counted, never confused with acceptance or loss of the retained job.
    if (!pending_[0]) { strncpy(pending_,text,sizeof(pending_)-1); pending_[sizeof(pending_)-1]='\0'; }
    else { ++coalesced_; capsDirty_=true; }
    return false;
  }
  void setIncomplete(bool value) {
    if (incomplete_!=value) { incomplete_=value; capsDirty_=true; }
  }
  void advertise() {
    char line[256];
    const size_t length=SensorCheck::formatCaps(line,sizeof(line),board_,session(),phase(),
        lastJob_,epoch_,coalesced_,incomplete_);
    if (length && csvOutput().enqueueControl(line,length)) capsDirty_=false;
  }
  void error(const char* reason,uint32_t job,const char* token) {
    char line[256];
    snprintf(line,sizeof(line),"#CHECK v=1 event=ERROR session=%s job=%lu reason=%s epoch=%lu",
      token,static_cast<unsigned long>(job),reason,static_cast<unsigned long>(epoch_));
    emit(line);
  }
  void stateReply(uint32_t job) {
    char line[256];
    if (full_) {
      snprintf(line,sizeof(line),
        "#CHECK v=1 event=FULL_STATE session=%s job=%lu phase=%s stage=%s ch=%d attempted=%u committed=%u incomplete=%u result=%s elapsed_ms=%lu deadline_ms=%lu epoch=%lu",
        session(),static_cast<unsigned long>(job),phase(),fullStage(),
        fullTaskActive_?static_cast<int>(channelAt_):-1,static_cast<unsigned>(attempted_),
        committed_?1U:0U,incomplete_?1U:0U,executing()?"none":outcome_,
        static_cast<unsigned long>((executing()?millis():finishedAt_)-startedAt_),
        static_cast<unsigned long>(FULL_BUDGET_MS),static_cast<unsigned long>(epoch_));
      emit(line); return;
    }
    snprintf(line,sizeof(line),"#CHECK v=1 event=STATE session=%s job=%lu phase=%s result=%s epoch=%lu elapsed_ms=%lu",
      session(),static_cast<unsigned long>(job),phase(),executing()?"none":outcome_,static_cast<unsigned long>(epoch_),
      static_cast<unsigned long>((executing()?millis():finishedAt_)-startedAt_));
    emit(line);
  }
  void handle(const SensorCheck::Command& cmd) {
    if (!ready_) { error("booting",cmd.job,cmd.session); return; }
    if (cmd.verb==SensorCheck::Verb::Bind) {
      if (session_[0] && strcmp(session_,cmd.session)) { error("session_bound",0,cmd.session); return; }
      char line[256];
      snprintf(line,sizeof(line),"#CHECK v=1 event=BOUND session=%s job=0 phase=%s epoch=%lu",
        cmd.session,phase(),static_cast<unsigned long>(epoch_));
      // Bind once per MCU boot. This host nonce is correlation, NOT a credential.
      // Rebinding the same nonce never resets the monotonic job high-water mark.
      if (!csvOutput().enqueueControl(line,strlen(line))) { error("tx_busy",0,cmd.session); return; }
      if (!session_[0]) strcpy(session_,cmd.session);
      boundAnnouncing_=true; bindTicket_=csvOutput().lastControlTicket(); capsDirty_=true; return;
    }
    if (!session_[0]) { error("bind_required",cmd.job,cmd.session); return; }
    if (strcmp(session_,cmd.session)) { error("session_mismatch",cmd.job,cmd.session); return; }
    if (cmd.verb==SensorCheck::Verb::Status || cmd.verb==SensorCheck::Verb::Cancel) {
      const uint32_t wanted=cmd.job ? cmd.job : lastJob_;
      if (!hasResult_ || wanted!=lastJob_) { error("expired",wanted,cmd.session); return; }
      if (cmd.verb==SensorCheck::Verb::Cancel && executing()) stop("cancelled");
      if (executing() || reporting_ || pauseOwned_) stateReply(wanted);
      else { reporting_=true; reportAt_=0; replay_=true; }
      return;
    }
    if (!linkBound_) { error("bind_required",cmd.job,cmd.session); return; }
    if (hasResult_ && cmd.job==lastJob_) {
      if (executing() || reporting_ || pauseOwned_) stateReply(cmd.job);
      else { reporting_=true; reportAt_=0; replay_=true; }
      return;
    }
    if (cmd.job<=lastJob_) { error("expired",cmd.job,cmd.session); return; }
    if (executing() || reporting_ || pauseOwned_) { error("busy",cmd.job,cmd.session); return; }
    if (incomplete_ && cmd.verb!=SensorCheck::Verb::Full) { error("incomplete",cmd.job,cmd.session); return; }
    if (boundAnnouncing_ || pending_[0]) { error("tx_busy",cmd.job,cmd.session); return; }
    char line[256];
    const bool full=cmd.verb==SensorCheck::Verb::Full;
    snprintf(line,sizeof(line),"#CHECK v=1 event=ACK session=%s job=%lu mode=%s phase=waiting epoch=%lu",
      session(),static_cast<unsigned long>(cmd.job),full?"full":"quick",static_cast<unsigned long>(epoch_+1));
    if (full) {
      const size_t used=strlen(line);
      snprintf(line+used,sizeof(line)-used," deadline_ms=%lu",static_cast<unsigned long>(FULL_BUDGET_MS));
    }
    csvOutput().pauseData();
    if (!csvOutput().enqueueControl(line,strlen(line))) {
      if (!incomplete_) { csvOutput().resumeData(); resume_=true; }
      error("tx_busy",cmd.job,cmd.session); return;
    }
    ackTicket_=csvOutput().lastControlTicket(); endTicket_=0;
    lastJob_=cmd.job; ++epoch_; startedAt_=millis();
    state_=Waiting; hasResult_=true; pauseOwned_=true; reporting_=false; replay_=false;
    channelAt_=0; outcome_="none";
    full_=full; committed_=false; attempted_=qualifiedMask_=0;
    fullTaskActive_=false; abortOutcome_=nullptr; finalAttempt_=1;
    lastProgressAt_=millis();
    for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
      fullResult_[ch]=ChannelRecord(); fullAttempted_[ch]=false;
      result_[ch]=ChannelResult();
      result_[ch].eligible=channels_[ch].qualified() && channels_[ch].state==RS_READY;
      result_[ch].reason=result_[ch].eligible?"pending":channels_[ch].qualified()?"uninitialized":"excluded";
    }
  }
  void recordFailure(ChannelResult& r,const char* reason) {
    if (!r.code) {
      r.code=bus_.lastFailure.valid ? bus_.lastFailure.code : I2C_BUS_LOW;
      r.busFault=!bus_.lastFailure.valid || bus_.lastFailure.channel<0;
      r.reason=reason;
    }
    // Isolate a partly consumed/held target with the EXISTING bus/MUX recovery.
    // This does not call SensorProtocol.initialize or apply INIT_SETTINGS.
    if (bus_.selectedChannel>=0 || !bus_.available) bus_.recover("check_isolate");
  }
  const char* fullStage() const {
    if (state_==Waiting) return "ack_wait";
    if (state_==FullFinal) return "final_isolate";
    if (state_==FullCommit) return "commit";
    if (state_==FullCleanup && !fullTaskActive_) return "abort_isolate";
    return fullTaskActive_?qualification_.stage():"done";
  }
  void stop(const char* reason) {
    if (!full_) { finish(reason); return; }
    if (abortOutcome_) return;
    abortOutcome_=reason;
    // Even cancellation before the first setting write is reported incomplete;
    // no new sensor I/O is permitted while the ACK is still uncompleted.
    setIncomplete(true);
    if (state_==Waiting) { finishFull(reason); return; }
    if (fullTaskActive_) qualification_.cancel();
    state_=FullCleanup; finalAttempt_=1;
  }
  void runExecution() {
    if (!executing()) return;
    const uint32_t deadline=full_?static_cast<uint32_t>(FULL_BUDGET_MS-FINAL_BUDGET_MS):DEADLINE_MS;
    if (state_!=FullCleanup && static_cast<uint32_t>(millis()-startedAt_)>=deadline) stop("timeout");
    if (!executing()) return;
    if (state_==Waiting) {
      // Only this ACK's completed LF authorizes diagnostic I/O.
      if (csvOutput().controlComplete(ackTicket_)) state_=full_?FullRunning:Motion;
      return;
    }
    if (!full_) { step(); return; }
    if (state_==FullCleanup) {
      if (fullTaskActive_) {
        qualification_.poll();
        if (!qualification_.done()) return;
        fullResult_[channelAt_]=qualification_.result();
        fullResult_[channelAt_].qualification=Q_UNTESTED;
        fullResult_[channelAt_].state=RS_EXCLUDED;
        fullTaskActive_=false;
      } else {
        // Cleanup remains finite even if the host never reconnects. Preserve
        // the original abort reason; code/scope on CH retain bus evidence.
        const bool isolated=bus_.recover("full_abort_isolate");
        if (isolated || finalAttempt_++>=MOT_I2C_MAX_ATTEMPTS) finishFull(abortOutcome_);
      }
      return;
    }
    if (state_==FullRunning) {
      if (!fullTaskActive_) {
        qualification_.begin(channelAt_); fullTaskActive_=true;
      }
      qualification_.poll();
      if (qualification_.done()) {
        fullResult_[channelAt_]=qualification_.result();
        fullAttempted_[channelAt_]=true; ++attempted_;
        fullTaskActive_=false; ++channelAt_;
        if (channelAt_==MOT_CHANNEL_COUNT) { state_=FullFinal; finalAttempt_=1; }
      }
    } else if (state_==FullFinal) {
      if (bus_.resetAndVerify("full_final_isolate")) state_=FullCommit;
      else if (finalAttempt_++>=MOT_I2C_MAX_ATTEMPTS) {
        finishFull("bus_error");
      }
    } else if (state_==FullCommit) {
      commitFull(); finishFull("complete");
    }
    if (executing() && static_cast<uint32_t>(millis()-lastProgressAt_)>=500UL) {
      lastProgressAt_=millis();
      // Progress is coalescible. Retained CH/END and explicit STATUS retain
      // their normal bounded queue behavior.
      if (!pending_[0]) stateReply(lastJob_);
    }
  }
  void commitFull() {
    uint8_t count=0,mask=0;
    for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
      ChannelRecord& c=channels_[ch]; const ChannelRecord& candidate=fullResult_[ch];
      c.qualification=candidate.qualification; c.state=candidate.state;
      if (!c.firstIssue.valid) c.firstIssue=candidate.firstIssue;
      if (candidate.lastIssue.valid) c.lastIssue=candidate.lastIssue;
      c.exclusion=candidate.exclusion;
      c.qualifyValid=candidate.qualifyValid; c.qualifyQualityValid=candidate.qualifyQualityValid;
      c.qualifyRetries=candidate.qualifyRetries; c.qualifyElapsedMs=candidate.qualifyElapsedMs;
      c.sample=Sample(); c.quality=QualitySample();
      c.cycleAttempts=c.consecutiveRecoveryFailures=0; c.awaitingRecoveryRead=false;
      c.nextRecoveryMs=c.settleStartedMs=0;
      if (c.qualified()) { qualified_[count++]=ch; mask|=static_cast<uint8_t>(1U<<ch); }
    }
    // Acquisition/recovery is paused: publish count last, after every candidate
    // and membership entry is ready. Lifetime counters/generations survive.
    for (uint8_t i=count;i<MOT_CHANNEL_COUNT;++i) qualified_[i]=0;
    qualifiedCount_=count; qualifiedMask_=mask;
    committed_=true; setIncomplete(false); capsDirty_=true;
  }
  void finishFull(const char* reason) {
    outcome_=reason; finishedAt_=millis(); state_=Finished;
    reporting_=true; reportAt_=0; replay_=false;
    if (!committed_) { setIncomplete(true); qualifiedMask_=0; }
  }
  static const char* fullQualification(Qualification q) {
    switch (q) {
      case Q_PASS: return "pass";
      case Q_PASS_RETRY: return "pass_retry";
      case Q_INIT_FAIL: return "init_fail";
      case Q_READ_FAIL: return "read_fail";
      case Q_BLOCKED: return "blocked";
      default: return "untested";
    }
  }
  void reportFull(char* line,size_t capacity) {
    if (reportAt_<MOT_CHANNEL_COUNT) {
      const uint8_t ch=reportAt_; const ChannelRecord& c=fullResult_[ch];
      const bool attempted=fullAttempted_[ch],pass=attempted && c.qualified();
      const Failure& failure=c.lastIssue;
      snprintf(line,capacity,
        "#CHECK v=1 event=FULL_CH session=%s job=%lu ch=%u status=%s qualification=%s motion=%lu quality=%lu retries=%lu code=%d scope=%s qualify_ms=%lu attempted=%u replay=%u",
        session(),static_cast<unsigned long>(lastJob_),static_cast<unsigned>(ch),
        !attempted?"not_tested":pass?"pass":"fail",fullQualification(c.qualification),
        static_cast<unsigned long>(c.qualifyValid),static_cast<unsigned long>(c.qualifyQualityValid),
        static_cast<unsigned long>(c.qualifyRetries),pass||!failure.valid?0:failure.code,
        pass||!failure.valid?"none":failure.channel<0?"bus":"channel",
        static_cast<unsigned long>(c.qualifyElapsedMs),attempted?1U:0U,replay_?1U:0U);
    } else {
      unsigned pass=0,fail=0,untested=0;
      for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
        if (!fullAttempted_[ch]) ++untested;
        else if (fullResult_[ch].qualified()) ++pass;
        else ++fail;
      }
      snprintf(line,capacity,
        "#CHECK v=1 event=FULL_END session=%s job=%lu result=%s pass=%u fail=%u not_tested=%u idle=1 epoch=%lu boundary=%u replay=%u elapsed_ms=%lu complete=%u committed=%u incomplete=%u qualified_mask=%u",
        session(),static_cast<unsigned long>(lastJob_),outcome_,pass,fail,untested,
        static_cast<unsigned long>(epoch_),pauseOwned_?1U:0U,replay_?1U:0U,
        static_cast<unsigned long>(finishedAt_-startedAt_),committed_?1U:0U,committed_?1U:0U,
        incomplete_?1U:0U,static_cast<unsigned>(qualifiedMask_));
    }
  }
  void completeAttempt() {
    ChannelResult& r=result_[channelAt_];
    if (r.reads>=READS_PER_CHANNEL) {
      r.verdict=r.motionOk==READS_PER_CHANNEL && r.qualityOk==READS_PER_CHANNEL && !r.code?Pass:Fail;
      if (r.verdict==Pass) r.reason="ok";
      ++channelAt_;
    }
    state_=Motion;
  }
  void step() {
    while (channelAt_<MOT_CHANNEL_COUNT && !result_[channelAt_].eligible) ++channelAt_;
    if (channelAt_==MOT_CHANNEL_COUNT) { finish("complete"); return; }
    ChannelResult& r=result_[channelAt_];
    if (!bus_.available) {
      r.verdict=Fail; r.reason="bus_unavailable"; r.code=I2C_BUS_LOW; r.busFault=true;
      ++channelAt_; state_=Motion; return;
    }
    if (state_==Motion) {
      ++r.reads;
      Sample fresh;
      if (protocol_.readMotion(channelAt_,fresh,r.reads)) {
        r.motion=fresh; ++r.motionOk; state_=Quality;
      } else { recordFailure(r,"read_error"); completeAttempt(); }
    } else {
      QualitySample fresh;
      if (protocol_.readQuality(channelAt_,fresh,r.reads)) { r.quality=fresh; ++r.qualityOk; }
      else recordFailure(r,"read_error");
      completeAttempt();
    }
  }
  void finish(const char* outcome) {
    outcome_=outcome; finishedAt_=millis(); state_=Finished; reporting_=true; reportAt_=0; replay_=false;
    for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
      ChannelResult& r=result_[ch];
      if (r.eligible && r.verdict==NotTested) {
        if (r.reads) r.verdict=Fail;
        r.reason=outcome;
      }
    }
  }
  void reportOne() {
    char line[256];
    if (full_) reportFull(line,sizeof(line));
    else if (reportAt_<MOT_CHANNEL_COUNT) {
      const uint8_t ch=reportAt_;
      const ChannelResult& r=result_[ch];
      snprintf(line,sizeof(line),
        "#CHECK v=1 event=CH session=%s job=%lu ch=%u status=%s reads=%u motion_ok=%u quality_ok=%u code=%d scope=%s reason=%s dx=%d dy=%d frame=%u shutter=%u iqa=%u replay=%u",
        session(),static_cast<unsigned long>(lastJob_),static_cast<unsigned>(ch),
        r.verdict==Pass?"pass":r.verdict==Fail?"fail":"not_tested",
        static_cast<unsigned>(r.reads),static_cast<unsigned>(r.motionOk),static_cast<unsigned>(r.qualityOk),r.code,
        r.code?(r.busFault?"bus":"channel"):"none",r.reason,r.motion.dx,r.motion.dy,
        static_cast<unsigned>(r.quality.frameAvg),static_cast<unsigned>(r.quality.shutter),
        static_cast<unsigned>(r.quality.iqa),replay_?1U:0U);
    } else {
      unsigned pass=0,fail=0,untested=0;
      for (const auto& r:result_) { pass+=r.verdict==Pass; fail+=r.verdict==Fail; untested+=r.verdict==NotTested; }
      snprintf(line,sizeof(line),
        "#CHECK v=1 event=END session=%s job=%lu result=%s pass=%u fail=%u not_tested=%u idle=1 epoch=%lu boundary=%u replay=%u elapsed_ms=%lu",
        session(),static_cast<unsigned long>(lastJob_),outcome_,pass,fail,untested,
        static_cast<unsigned long>(epoch_),pauseOwned_?1U:0U,replay_?1U:0U,
        static_cast<unsigned long>(finishedAt_-startedAt_));
    }
    if (!csvOutput().enqueueControl(line,strlen(line))) return;
    if (++reportAt_>MOT_CHANNEL_COUNT) {
      if (pauseOwned_) endTicket_=csvOutput().lastControlTicket();
      reporting_=false;
      // A cached replay owns no acquisition pause. FIFO places this refreshed
      // idle capability after its END, without creating another boundary.
      if (!pauseOwned_) capsDirty_=true;
    }
  }
};
