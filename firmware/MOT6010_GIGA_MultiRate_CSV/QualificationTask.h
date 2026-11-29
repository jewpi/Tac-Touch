#pragma once
#include "SensorProtocol.h"

// A single channel's qualification, shared by boot and explicit FULL jobs.
// Only this candidate is changed; the caller owns atomic publication of it.
class QualificationTask {
 public:
  QualificationTask(SensorBus& bus, SensorProtocol& protocol)
      : bus_(bus), protocol_(protocol) {}

  enum class Probe { Timed, Single };

  void begin(uint8_t ch, Probe probe = Probe::Timed) {
    if (!done()) return;
    probe_=probe; channel_=ch; result_=ChannelRecord(); state_=Prepare;
    prepareAttempt_=initAttempt_=readAttempt_=cleanupAttempt_=1; index_=0;
    cancelRequested_=isolated_=mutated_=qualificationStarted_=initForSample_=false;
    firstSample_=true; withQuality_=false;
    beganAt_=millis(); qualificationAt_=lastSampleAt_=lastProgressAt_=settleAt_=0;
    nextQualityUs_=0; motion_=Sample(); quality_=QualitySample();
    if (ch>=MOT_CHANNEL_COUNT) {
      bus_.failure(ch,"qualification","channel",-1,I2C_UNSUPPORTED,1);
      noteIssue(); result_.qualification=Q_INIT_FAIL; startCleanup();
    }
  }
  void cancel() { if (!done()) cancelRequested_=true; }
  bool done() const { return state_==Done; }
  const ChannelRecord& result() const { return result_; }
  bool isolated() const { return isolated_; }
  bool cancelled() const { return cancelRequested_; }
  // An ACKed setting write can take effect even when STOP later fails.
  bool mutated() const { return mutated_; }
  static constexpr uint32_t budgetMs() { return static_cast<uint32_t>(TOTAL_MS); }

  const char* stage() const {
    switch (state_) {
      case Prepare: return "prepare_reset";
      case InitRecover: return "init_recover";
      case InitSelect: return "init_select";
      case InitWrite: return "init_write";
      case InitOff: return "init_off";
      case Settle: return "settling";
      case ClearSelect: return "clear_select";
      case ClearRead: return "clear_read";
      case ClearOff: return "clear_off";
      case SampleWait: return "sample_wait";
      case Motion: return "motion";
      case Quality: return "quality";
      case SampleOff: return "sample_off";
      case ReadRecover: return "read_recover";
      case CleanupRecover: return "cleanup_recover";
      case CleanupReset: return "cleanup_reset";
      default: return "done";
    }
  }

  // No delay or unbounded retry loop. Each call performs at most one existing
  // bounded logical bus operation, one register cursor step, or a wait check.
  // Motion/quality helpers themselves contain a finite set of timed transfers.
  void poll() {
    if (done()) return;
    if (qualificationStarted_ && !cleaning())
      result_.qualifyElapsedMs=static_cast<uint32_t>(millis()-qualificationAt_);
    if (cancelRequested_ && !cleaning()) {
      result_.qualification=Q_UNTESTED; result_.state=RS_EXCLUDED;
      startCleanup();
    } else if (!cleaning() && static_cast<uint32_t>(millis()-beganAt_)>=EXECUTION_MS) {
      bus_.failure(channel_,"qualification","channel_deadline",-1,QUALIFY_DEADLINE,1);
      noteIssue();
      result_.qualification=qualificationStarted_?Q_READ_FAIL:Q_INIT_FAIL;
      startCleanup();
    }

    switch (state_) {
      case Prepare:
        if (prepareAttempt_>1) retry("qualification_reset",prepareAttempt_);
        if (bus_.resetAndVerify("qualification_reset")) state_=InitSelect;
        else {
          noteIssue();
          if (prepareAttempt_<MOT_I2C_MAX_ATTEMPTS) ++prepareAttempt_;
          else { result_.qualification=Q_BLOCKED; startCleanup(); }
        }
        break;
      case InitRecover:
        retry("qualification_init",initAttempt_);
        if (bus_.recover("qualification_init_recover")) state_=InitSelect;
        else initializationFailed();
        break;
      case InitSelect:
        if (protocol_.selectInitialize(channel_,initializationAttempt())) {
          index_=0; state_=InitWrite;
        } else initializationFailed();
        break;
      case InitWrite:
        mutated_=true;
        if (!protocol_.writeInitialize(channel_,index_,initializationAttempt()))
          initializationFailed();
        else if (++index_==SensorProtocol::INIT_SETTING_COUNT) state_=InitOff;
        break;
      case InitOff:
        if (!protocol_.offInitialize(channel_,initializationAttempt())) initializationFailed();
        else { settleAt_=millis(); state_=Settle; }
        break;
      case Settle:
        if (static_cast<uint32_t>(millis()-settleAt_)>=MOT_SENSOR_SETTLE_MS)
          state_=ClearSelect;
        break;
      case ClearSelect:
        if (protocol_.selectClear(channel_,initializationAttempt())) {
          index_=0; state_=ClearRead;
        } else initializationFailed();
        break;
      case ClearRead:
        if (!protocol_.readClear(channel_,index_,initializationAttempt()))
          initializationFailed();
        else if (++index_==SensorProtocol::CLEAR_REGISTER_COUNT) state_=ClearOff;
        break;
      case ClearOff:
        if (!protocol_.offClear(channel_,initializationAttempt())) initializationFailed();
        else if (initForSample_) { initForSample_=false; state_=Motion; }
        else {
          qualificationStarted_=true;
          qualificationAt_=lastSampleAt_=lastProgressAt_=millis();
          nextQualityUs_=micros(); firstSample_=true; state_=SampleWait;
        }
        break;
      case SampleWait:
        if (probe_==Probe::Timed &&
            static_cast<uint32_t>(millis()-qualificationAt_)>=MOT_QUALIFY_DURATION_MS)
          finishSampling(true);
        else if (firstSample_ ||
                 static_cast<uint32_t>(millis()-lastSampleAt_)>=MOT_QUALIFY_INTERVAL_MS) {
          firstSample_=false; lastSampleAt_=millis(); readAttempt_=1;
          const uint32_t now=micros();
          withQuality_=timeDue(now,nextQualityUs_);
          if (withQuality_) nextQualityUs_+=
              (static_cast<uint32_t>(now-nextQualityUs_)/MOT_QUALITY_INTERVAL_US+1)*
              MOT_QUALITY_INTERVAL_US;
          state_=Motion;
        }
        break;
      case Motion:
        // A sample admitted before the window ends gets all bounded retries.
        if (!protocol_.readMotion(channel_,motion_,readAttempt_,false,withQuality_))
          readFailed();
        else if (withQuality_) state_=Quality;
        else sampleSucceeded();
        break;
      case Quality:
        if (!protocol_.readQuality(channel_,quality_,readAttempt_,true,true)) readFailed();
        else state_=SampleOff;
        break;
      case SampleOff:
        if (!bus_.off(channel_,"readout_final_off",readAttempt_)) readFailed();
        else sampleSucceeded();
        break;
      case ReadRecover:
        retry("qualification_read",readAttempt_);
        if (!bus_.recover("qualification_read_recover")) {
          noteIssue(); advanceReadFailure();
        } else {
          // A partly consumed motion frame cannot be resumed at its last byte.
          initForSample_=true; state_=InitSelect;
        }
        break;
      case CleanupRecover:
        if (bus_.recover("qualification_channel_end")) finishCleanup(true);
        else {
          noteIssue();
          if (cleanupAttempt_<MOT_I2C_MAX_ATTEMPTS) { ++cleanupAttempt_; state_=CleanupReset; }
          else finishCleanup(false);
        }
        break;
      case CleanupReset:
        retry("qualification_channel_end",cleanupAttempt_);
        if (bus_.resetAndVerify("qualification_channel_end_retry")) finishCleanup(true);
        else {
          noteIssue();
          if (cleanupAttempt_<MOT_I2C_MAX_ATTEMPTS) ++cleanupAttempt_;
          else finishCleanup(false);
        }
        break;
      default: break;
    }
    progress();
  }

 private:
  enum State { Done, Prepare, InitRecover, InitSelect, InitWrite, InitOff, Settle,
    ClearSelect, ClearRead, ClearOff, SampleWait, Motion, Quality, SampleOff,
    ReadRecover, CleanupRecover, CleanupReset };
  // Compute all products in 64 bits before narrowing to wrap-safe millis.
  // Include initial retries plus a final frame's recovery/reinitialization after
  // the qualification window, then reserve the bounded cleanup sequence.
  static constexpr uint64_t ATTEMPTS=static_cast<uint64_t>(MOT_I2C_MAX_ATTEMPTS);
  static constexpr uint64_t IO_MS=(static_cast<uint64_t>(MOT_I2C_TIMEOUT_US)+999ULL)/1000ULL;
  static constexpr uint64_t MUX_MS=(static_cast<uint64_t>(MOT_MUX_SETTLE_US)+999ULL)/1000ULL;
  static constexpr uint64_t RESET_MS=3ULL*IO_MS+MUX_MS;
  static constexpr uint64_t RECOVER_MS=4ULL*IO_MS+MUX_MS;
  static constexpr uint64_t INIT_MS=
      (8ULL+SensorProtocol::INIT_SETTING_COUNT+2ULL*SensorProtocol::CLEAR_REGISTER_COUNT)*
      IO_MS+4ULL*MUX_MS+static_cast<uint64_t>(MOT_SENSOR_SETTLE_MS);
  static constexpr uint64_t FRAME_MS=23ULL*IO_MS+4ULL*MUX_MS;
  static constexpr uint64_t EXECUTION_MS=static_cast<uint64_t>(MOT_QUALIFY_DURATION_MS)+
      ATTEMPTS*RESET_MS+ATTEMPTS*(RECOVER_MS+INIT_MS)+
      ATTEMPTS*(RECOVER_MS+INIT_MS+FRAME_MS)+64ULL+128ULL*ATTEMPTS;
  static constexpr uint64_t CLEANUP_MS=RECOVER_MS+(ATTEMPTS-1ULL)*RESET_MS+
      2ULL*(ATTEMPTS+1ULL);
  static constexpr uint64_t TOTAL_MS=EXECUTION_MS+CLEANUP_MS;
  static_assert(MOT_QUALIFY_DURATION_MS>0 && MOT_QUALIFY_DURATION_MS<=2147483647UL,
                "Qualification duration must fit a wrap-safe millis window.");
  static_assert(MOT_QUALIFY_INTERVAL_MS>0 && MOT_QUALIFY_INTERVAL_MS<=2147483647UL,
                "Qualification interval must fit a wrap-safe millis window.");
  static_assert(MOT_SENSOR_SETTLE_MS<=2147483647UL &&
                MOT_DISPLAY_INTERVAL_MS>0 && MOT_DISPLAY_INTERVAL_MS<=2147483647UL,
                "Settle and reporting intervals must fit wrap-safe millis.");
  static_assert(MOT_I2C_TIMEOUT_US>0 &&
                static_cast<uint64_t>(MOT_I2C_TIMEOUT_US)<=UINT32_MAX,
                "Transfer timeout must fit the hardware micros counter.");
  static_assert(MOT_MUX_RESET_LOW_US>0 &&
                static_cast<uint64_t>(MOT_MUX_RESET_LOW_US)<=UINT32_MAX &&
                static_cast<uint64_t>(MOT_MUX_SETTLE_US)<=UINT32_MAX,
                "MUX timings must fit the hardware micros counter.");
  static_assert(static_cast<uint64_t>(MOT_MUX_RESET_LOW_US)+
                static_cast<uint64_t>(MOT_MUX_SETTLE_US)<
                static_cast<uint64_t>(MOT_I2C_TIMEOUT_US),
                "MUX reset and settle must fit a transfer timeout without overflow.");
  static_assert(TOTAL_MS<=2147483647ULL,
                "Qualification/retry/cleanup budget overflows wrap-safe millis.");

  SensorBus& bus_;
  SensorProtocol& protocol_;
  ChannelRecord result_;
  State state_=Done;
  Probe probe_=Probe::Timed;
  uint8_t channel_=0,prepareAttempt_=1,initAttempt_=1,readAttempt_=1,cleanupAttempt_=1,index_=0;
  bool cancelRequested_=false,isolated_=false,mutated_=false;
  bool qualificationStarted_=false,initForSample_=false,firstSample_=true,withQuality_=false;
  uint32_t beganAt_=0,qualificationAt_=0,lastSampleAt_=0,lastProgressAt_=0,settleAt_=0,nextQualityUs_=0;
  Sample motion_;
  QualitySample quality_;

  bool cleaning() const { return state_==CleanupRecover || state_==CleanupReset; }
  uint8_t initializationAttempt() const { return initForSample_?readAttempt_:initAttempt_; }
  void noteIssue() {
    if (!result_.firstIssue.valid) result_.firstIssue=bus_.lastFailure;
    result_.lastIssue=bus_.lastFailure;
  }
  void retry(const char* stageName,uint8_t attempt) {
    ++result_.qualifyRetries;
    bus_.prefix(channel_,stageName,"RETRY"); MOT_LOG.print(" attempt="); MOT_LOG.print(attempt);
    MOT_LOG.print('/'); MOT_LOG.println(MOT_I2C_MAX_ATTEMPTS);
  }
  void initializationFailed() {
    noteIssue();
    if (initForSample_) advanceReadFailure();
    else if (initAttempt_<MOT_I2C_MAX_ATTEMPTS) { ++initAttempt_; state_=InitRecover; }
    else {
      result_.qualification=bus_.lastFailure.channel<0?Q_BLOCKED:Q_INIT_FAIL;
      startCleanup();
    }
  }
  void readFailed() {
    motion_=Sample(); quality_=QualitySample(); noteIssue(); advanceReadFailure();
  }
  void advanceReadFailure() {
    if (readAttempt_<MOT_I2C_MAX_ATTEMPTS) { ++readAttempt_; state_=ReadRecover; }
    else finishSampling(false);
  }
  void sampleSucceeded() {
    if (motion_.valid) ++result_.qualifyValid;
    if (withQuality_) ++result_.qualifyQualityValid;
    if (probe_==Probe::Single) finishSampling(true);
    else state_=SampleWait;
  }
  void finishSampling(bool passed) {
    result_.qualifyElapsedMs=static_cast<uint32_t>(millis()-qualificationAt_);
    if (passed && (!result_.qualifyValid || !result_.qualifyQualityValid)) {
      bus_.failure(channel_,"qualification","valid_samples",-1,NO_VALID_SAMPLE,1);
      noteIssue(); passed=false;
    }
    if (!passed) result_.qualification=bus_.lastFailure.channel<0?Q_BLOCKED:Q_READ_FAIL;
    else if (probe_==Probe::Single) result_.qualification=Q_STARTUP_PASS;
    else result_.qualification=result_.qualifyRetries?Q_PASS_RETRY:Q_PASS;
    startCleanup();
  }
  void startCleanup() {
    if (qualificationStarted_)
      result_.qualifyElapsedMs=static_cast<uint32_t>(millis()-qualificationAt_);
    if (!result_.qualified()) result_.exclusion=result_.lastIssue;
    cleanupAttempt_=1; state_=CleanupRecover;
  }
  void finishCleanup(bool clean) {
    isolated_=clean;
    if (!clean && result_.qualified()) {
      result_.qualification=Q_BLOCKED; result_.exclusion=result_.lastIssue;
    }
    if (result_.qualified()) {
      if (probe_==Probe::Timed && result_.qualifyRetries) result_.qualification=Q_PASS_RETRY;
      result_.state=RS_READY;
    }
    // Cancellation can arrive after sampling passed but while isolation is
    // still pending. A cancelled candidate must never remain publishable.
    if (cancelRequested_) {
      result_.qualification=Q_UNTESTED; result_.state=RS_EXCLUDED;
      result_.exclusion=result_.lastIssue;
    }
    state_=Done;
  }
  void progress() {
    if (!qualificationStarted_ || done() || cleaning() ||
        static_cast<uint32_t>(millis()-lastProgressAt_)<MOT_DISPLAY_INTERVAL_MS) return;
    lastProgressAt_=millis();
    bus_.prefix(channel_,"qualification","PROGRESS");
    MOT_LOG.print(" elapsed_ms="); MOT_LOG.print(static_cast<uint32_t>(millis()-qualificationAt_));
    MOT_LOG.print(" valid="); MOT_LOG.print(result_.qualifyValid);
    MOT_LOG.print(" quality_valid="); MOT_LOG.print(result_.qualifyQualityValid);
    MOT_LOG.print(" retries="); MOT_LOG.println(result_.qualifyRetries);
  }
};
