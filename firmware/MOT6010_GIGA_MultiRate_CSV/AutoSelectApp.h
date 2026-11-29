#pragma once
#include <stdio.h>
#include "SensorProtocol.h"
#include "QualificationTask.h"
#include "ScanMetrics.h"
#include "CsvProtocol.h"
#if MOT_MOTION_FULL
#include "MotionFull.h"
#include "SlipEstimator.h"
#elif MOT_CSV_ENABLED
#include "QuickCheck.h"
#endif

class AutoSelectApp {
 public:
  SensorBus bus;
  SensorProtocol protocol;
  ChannelRecord channel[MOT_CHANNEL_COUNT];
  uint8_t qualifiedChannels[MOT_CHANNEL_COUNT] = {};
  uint8_t qualifiedCount = 0;
  uint32_t scans = 0;
  bool started = false;
  ScanMetrics metrics;
  ScanSnapshot lastTiming;

  AutoSelectApp() : protocol(bus)
#if MOT_MOTION_FULL
      , checks_(bus,protocol,channel,qualifiedChannels,qualifiedCount)
#elif MOT_CSV_ENABLED
      , checks_(bus,protocol,channel,qualifiedChannels,qualifiedCount,"giga-cm7")
#endif
      {}

  void begin() {
    started = false;
#if MOT_MOTION_FULL
    frameSeq_=0;
    slipEstimator_.reset();
#endif
    MOT_LOG.begin(MOT_SERIAL_BAUD);
#if MOT_CSV_ENABLED
    checks_.begin();
#endif
    serviceOutput();
    const uint32_t connectedAt = millis();
    while (!MOT_LOG && static_cast<uint32_t>(millis()-connectedAt) < MOT_SERIAL_WAIT_MS) {
      serviceOutput(); delay(1);
    }
#if MOT_MOTION_FULL
    MOT_LOG.println("MOT6010 Motion v1 | D6 RESET | slip not included");
#else
    MOT_LOG.print("MOT6010 GIGA R1 WiFi INTERMEDIATE MULTIRATE CSV v");
    MOT_LOG.print(CsvProtocol::VERSION);
    MOT_LOG.println(" | 49 fields | D6 RESET");
#endif
#if MOT_MOTION_FULL
    MOT_LOG.print("Startup=one verified sample/channel; FULL=");
#else
    MOT_LOG.print("Qualify=");
#endif
    MOT_LOG.print(MOT_QUALIFY_DURATION_MS);
    MOT_LOG.print(" ms/channel, interval="); MOT_LOG.print(MOT_QUALIFY_INTERVAL_MS);
    MOT_LOG.print(" ms, runtime period="); MOT_LOG.print(MOT_READOUT_INTERVAL_US);
    MOT_LOG.print(" us, I2C_clock_limit_hz="); MOT_LOG.print(MOT_I2C_CLOCK_HZ); MOT_LOG.println(" (configured ceiling, not measured)");
    MOT_LOG.println("GPIO I2C D20/D21 | Cortex-M7 DWT timing | USB mbed send_nb | slip not included");
    MOT_LOG.print("Quality period="); MOT_LOG.print(MOT_QUALITY_INTERVAL_US);
    MOT_LOG.println(" us/channel, staggered and piggybacked on motion scans.");
    MOT_LOG.print("Total attempts="); MOT_LOG.print(MOT_I2C_MAX_ATTEMPTS);
    MOT_LOG.print(" (first try included), transfer timeout_us="); MOT_LOG.println(MOT_I2C_TIMEOUT_US);
    MOT_LOG.println("All wiring remains connected. Only one MUX channel is enabled at a time.");
    MOT_LOG.println("Retries can PASS. Partial samples are discarded before recovery/retry.");
    MOT_LOG.println("Runtime chains verified one-hot selections; verifies MUX OFF once per scan.");
    MOT_LOG.println("scan_hz includes failed rounds; valid_hz is per-channel usable reads/s.");
    qualifiedCount = 0;
    for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
      channel[ch] = ChannelRecord();
      qualify(ch);
    }
    // Resetting the MUX does not reset the qualified sensors themselves.
    bus.resetAndVerify("qualification_complete");
    printQualification();
#if MOT_CSV_ENABLED
    csvOutput().setDataReady();
#endif
    started = true;
    firstScan_ = true;
    nextScanUs_ = lastDisplayUs_ = micros();
    metrics.begin(nextScanUs_);
    for (uint8_t i=0;i<qualifiedCount;++i) {
      ChannelRecord& c = channel[qualifiedChannels[i]];
      c.quality = QualitySample();
      c.nextQualityUs = nextScanUs_ + static_cast<uint32_t>(
          static_cast<uint64_t>(i)*MOT_QUALITY_INTERVAL_US/qualifiedCount);
    }
    nextSystemRecoveryMs_ = millis();
    // Advertise ready even when no channel reached the qualification loop.
    serviceOutput();
  }

  void poll() {
    serviceOutput();
#if MOT_CSV_ENABLED
    if (checks_.takeResume()) resetAfterCheck();
    if (checks_.pausesAcquisition()) return;
#endif
    if (!started) return;
    uint32_t now = micros();
    if (firstScan_ || timeDue(now,nextScanUs_)) {
      if (firstScan_) {
        firstScan_ = false;
        nextScanUs_ = now + MOT_READOUT_INTERVAL_US;
      } else {
        const uint32_t skipped = static_cast<uint32_t>(now-nextScanUs_)/MOT_READOUT_INTERVAL_US;
        if (qualifiedCount) metrics.missed(skipped);
        // Advance phase and drop overdue slots. Never burst stale catch-up scans.
        nextScanUs_ += (skipped+1)*MOT_READOUT_INTERVAL_US;
      }
      const uint32_t scanStarted = micros(), before = scans;
      scan(millis());
      if (scans != before) {
        bool allValid = qualifiedCount != 0;
        for (uint8_t i=0;i<qualifiedCount;++i)
          allValid = allValid && channel[qualifiedChannels[i]].sample.valid;
        metrics.record(static_cast<uint32_t>(micros()-scanStarted),allValid);
      }
    }
    now = micros();
    if (static_cast<uint32_t>(now-lastDisplayUs_) >= MOT_DISPLAY_INTERVAL_MS*1000UL) {
      lastTiming = metrics.snapshot(now);
      printRuntime(lastTiming);
      // The next rate window starts BEFORE this print. Its elapsed time thus
      // includes serial output pauses instead of concealing their cost.
      metrics.nextWindow(now); lastDisplayUs_ = now;
    }
    serviceOutput();
  }

  static const char* qualificationName(Qualification value) {
    switch (value) {
      case Q_INIT_FAIL: return "INIT_FAIL";
      case Q_READ_FAIL: return "TEST_FAIL";
      case Q_PASS: return "PASS";
      case Q_PASS_RETRY: return "PASS_RETRY";
      case Q_STARTUP_PASS: return "STARTUP_PASS";
      case Q_BLOCKED: return "SYS_BLOCKED";
      default: return "NOT_TESTED";
    }
  }
  static const char* stateName(RunState value) {
    switch (value) {
      case RS_READY: return "READY";
      case RS_RECOVERING: return "RECOVERING";
      case RS_SETTLING: return "SETTLING";
      case RS_OFFLINE: return "OFFLINE";
      default: return "EXCLUDED";
    }
  }

 private:
  bool firstScan_ = true;
  uint32_t nextScanUs_ = 0, lastDisplayUs_ = 0, nextSystemRecoveryMs_ = 0;
  uint8_t recoveryCursor_ = 0;
  uint8_t qualityCursor_ = 0;
  uint32_t lastTxRows_ = 0;
#if MOT_CSV_ENABLED
#if MOT_MOTION_FULL
  MotionFull checks_;
  SlipEstimator slipEstimator_;
  uint32_t frameSeq_=0;
#else
  QuickCheck checks_;
#endif
  void resetAfterCheck() {
#if MOT_MOTION_FULL
    slipEstimator_.reset();
#endif
    const uint32_t now=micros();
    firstScan_=true; nextScanUs_=lastDisplayUs_=now; metrics.begin(now);
    // Start every reporting numerator at the same boundary as its elapsed time.
    // sentRows is cumulative; zero would count pre-inspection output again.
    lastTxRows_=csvOutput().sentRows;
    for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
      channel[ch].sample=Sample(); channel[ch].quality=QualitySample();
      channel[ch].nextQualityUs=now;
      channel[ch].windowValid=channel[ch].windowGap=0;
      channel[ch].windowQualityValid=channel[ch].windowQualityGap=channel[ch].windowQualityMissed=0;
      channel[ch].sumX=channel[ch].sumY=0;
    }
  }
#endif
  void serviceOutput() {
#if MOT_CSV_ENABLED
    csvOutput().poll();
    checks_.poll(started);
    csvOutput().poll();
#endif
  }
  void finishScan(uint32_t scanStartMs) {
#if MOT_CSV_ENABLED
    const AcquisitionFrame acquired = captureAcquisitionFrame(scanStartMs,millis(),channel,bus.available);
#if MOT_MOTION_FULL
    slipEstimator_.update(acquired);
    if (!csvOutput().motionFramesEnabled()) return;
#endif
    CsvFrame frame;
    CsvProtocol::capture(frame,acquired);
#if MOT_MOTION_FULL
    frame.frameSeq=++frameSeq_;
#endif
#if MOT_SLIP_COLUMNS
    frame.slip=slipEstimator_.result();
#endif
    csvOutput().enqueueFrame(frame);
#else
    (void)scanStartMs;
#endif
  }

  void noteIssue(uint8_t ch) {
    ChannelRecord& c = channel[ch];
    if (!c.firstIssue.valid) c.firstIssue = bus.lastFailure;
    c.lastIssue = bus.lastFailure;
  }
  void qualify(uint8_t ch) {
    bus.prefix(ch,"qualification","BEGIN");
    QualificationTask task(bus,protocol);
#if MOT_MOTION_FULL
    MOT_LOG.println(" mode=single_probe");
    task.begin(ch,QualificationTask::Probe::Single);
#else
    MOT_LOG.print(" duration_ms="); MOT_LOG.println(MOT_QUALIFY_DURATION_MS);
    task.begin(ch);
#endif
    while (!task.done()) { task.poll(); serviceOutput(); delay(1); }
    channel[ch]=task.result();
    if (channel[ch].qualified()) qualifiedChannels[qualifiedCount++]=ch;
    bus.prefix(ch,"qualification","END");
    MOT_LOG.print(" result="); MOT_LOG.print(qualificationName(channel[ch].qualification));
    MOT_LOG.print(" valid="); MOT_LOG.print(channel[ch].qualifyValid);
    MOT_LOG.print(" retry_attempts="); MOT_LOG.println(channel[ch].qualifyRetries);
  }

  uint32_t cooldown(const ChannelRecord& c) const {
    uint32_t value = MOT_RECOVERY_COOLDOWN_MS;
    for (uint8_t n=1;n<c.consecutiveRecoveryFailures && value<MOT_RECOVERY_MAX_COOLDOWN_MS;++n) {
      if (value > MOT_RECOVERY_MAX_COOLDOWN_MS/2) return MOT_RECOVERY_MAX_COOLDOWN_MS;
      value *= 2;
    }
    return value > MOT_RECOVERY_MAX_COOLDOWN_MS ? MOT_RECOVERY_MAX_COOLDOWN_MS : value;
  }
  void runtimeFailure(uint8_t ch, bool preserveMotion = false) {
    ChannelRecord& c = channel[ch];
    const Sample completedMotion = c.sample;
    c.sample = Sample(); noteIssue(ch);
    c.quality = QualitySample();
    c.awaitingRecoveryRead = true;
    if (c.cycleAttempts < 255) ++c.cycleAttempts;
    // Remove only this path from the bus immediately; qualification membership stays.
    const bool isolated = bus.recover("runtime_isolate");
#if MOT_MOTION_FULL
    if (!isolated) slipEstimator_.reset();
#endif
    if (preserveMotion && isolated) c.sample = completedMotion;
    if (c.cycleAttempts >= MOT_I2C_MAX_ATTEMPTS) {
      ++c.finalFailures;
      if (c.consecutiveRecoveryFailures < 255) ++c.consecutiveRecoveryFailures;
      c.state = RS_OFFLINE; c.cycleAttempts = 0;
      c.nextRecoveryMs = millis()+cooldown(c);
    } else {
      c.state = RS_RECOVERING; c.nextRecoveryMs = millis();
    }
    bus.prefix(ch,"runtime_recovery","WAIT");
    MOT_LOG.print(" state="); MOT_LOG.print(stateName(c.state));
    MOT_LOG.print(" next_ms="); MOT_LOG.println(c.nextRecoveryMs);
  }

  void countSample(uint8_t ch) {
    ChannelRecord& c = channel[ch];
    if (c.sample.valid) {
      ++c.valid; ++c.windowValid; c.sumX += c.sample.dx; c.sumY += c.sample.dy;
    } else {
      ++c.gap; ++c.windowGap;
    }
  }
  void handleRuntimeFailure(uint8_t ch, bool preserveMotion = false) {
    const int origin = bus.lastFailure.channel;
    if (origin >= 0 && origin < MOT_CHANNEL_COUNT && channel[origin].qualified()) {
      // During direct one-hot switching, the PREVIOUS target can hold SDA.
      // Recover the known origin, not the innocent target we wanted to select.
      if (origin != ch) channel[ch].sample = Sample();
      runtimeFailure(origin,preserveMotion && origin == ch);
    } else {
      if (preserveMotion) channel[ch].quality = QualitySample();
      const bool isolated = bus.recover("runtime_system_isolate");
#if MOT_MOTION_FULL
      slipEstimator_.reset();
#endif
      if (!preserveMotion || !isolated) channel[ch].sample = Sample();
    }
  }
  uint8_t qualityBudget() const {
    uint32_t budget = MOT_QUALITY_MAX_PER_SCAN;
    if (!budget) budget = static_cast<uint32_t>(
        (static_cast<uint64_t>(qualifiedCount)*MOT_MOTION_INTERVAL_US+MOT_QUALITY_INTERVAL_US-1)/MOT_QUALITY_INTERVAL_US);
    if (budget < 1) budget = 1;
    return budget > qualifiedCount ? qualifiedCount : static_cast<uint8_t>(budget);
  }
  void chooseQuality(bool* requested) {
    if (!qualifiedCount) return;
    const uint32_t now = micros();
    const uint8_t budget = qualityBudget();
    const uint8_t start = qualityCursor_;
    uint8_t chosen = 0;
    for (uint8_t offset=0;offset<qualifiedCount && chosen<budget;++offset) {
      const uint8_t slot = (start+offset)%qualifiedCount;
      const uint8_t ch = qualifiedChannels[slot];
      ChannelRecord& c = channel[ch];
      if (c.state != RS_READY || !timeDue(now,c.nextQualityUs)) continue;
      requested[ch] = true; ++chosen;
      qualityCursor_ = (slot+1)%qualifiedCount;
    }
  }
  void advanceQuality(uint8_t ch) {
    ChannelRecord& c = channel[ch];
    const uint32_t now = micros();
    const uint32_t skipped = static_cast<uint32_t>(now-c.nextQualityUs)/MOT_QUALITY_INTERVAL_US;
    c.qualityMissed += skipped; c.windowQualityMissed += skipped;
    c.nextQualityUs += (skipped+1)*MOT_QUALITY_INTERVAL_US;
  }
  void scan(uint32_t scanStartMs) {
    if (qualifiedCount == 0) return; // No repeated probing of excluded sensors.
    ++scans;
    for (uint8_t i=0;i<qualifiedCount;++i) channel[qualifiedChannels[i]].sample = Sample();
    if (!bus.available) {
      if (timeDue(millis(),nextSystemRecoveryMs_)) {
        bus.resetAndVerify("runtime_system_recover");
        nextSystemRecoveryMs_ = millis()+MOT_RECOVERY_COOLDOWN_MS;
      }
      if (!bus.available) {
        for (uint8_t i=0;i<qualifiedCount;++i) countSample(qualifiedChannels[i]);
        finishScan(scanStartMs); return;
      }
    }
    completeSettling();
    bool qualityRequested[MOT_CHANNEL_COUNT] = {};
    chooseQuality(qualityRequested);
    // Preserve the GUI/original READOUT Active prepass across all READY sensors.
    bool activeOk[MOT_CHANNEL_COUNT] = {};
    for (uint8_t i=0;i<qualifiedCount;++i) {
      const uint8_t ch = qualifiedChannels[i];
      ChannelRecord& c = channel[ch];
      if (!bus.available || c.state != RS_READY) continue;
      const uint8_t attempt = c.cycleAttempts < 255 ? c.cycleAttempts+1 : 255;
      activeOk[ch] = protocol.activate(ch,attempt,true);
      if (!activeOk[ch]) handleRuntimeFailure(ch);
    }
    bool completed[MOT_CHANNEL_COUNT] = {};
    bool qualityAttempted[MOT_CHANNEL_COUNT] = {}, qualityCompleted[MOT_CHANNEL_COUNT] = {};
    QualitySample pendingQuality[MOT_CHANNEL_COUNT];
    int8_t lastSampleChannel = -1;
    for (uint8_t i=0;i<qualifiedCount;++i) {
      const uint8_t ch = qualifiedChannels[i];
      ChannelRecord& c = channel[ch];
      if (!bus.available) continue;
      if (c.state == RS_READY && activeOk[ch]) {
        const uint8_t attempt = c.cycleAttempts < 255 ? c.cycleAttempts+1 : 255;
        if (!protocol.readMotion(ch,c.sample,attempt,true,true)) handleRuntimeFailure(ch);
        else {
          completed[ch] = true;
          lastSampleChannel = ch;
          if (qualityRequested[ch]) {
            qualityAttempted[ch] = true; advanceQuality(ch);
            if (protocol.readQuality(ch,pendingQuality[ch],attempt,true,true)) {
              qualityCompleted[ch] = true;
            } else {
              c.quality = QualitySample();
              // The motion transaction is complete. A later quality failure
              // does not erase it if recovery confirms bus isolation.
              handleRuntimeFailure(ch,true);
            }
          }
        }
      }
    }
    // A successful select always verifies a one-hot mask. The next select
    // disconnects its predecessor, so normal runtime needs only one final OFF.
    // Save the last sample separately: a successful OFF write may already set
    // selectedChannel=-1 before its readback fails.
    if (bus.available && bus.selectedChannel >= 0) {
      const uint8_t closingChannel = bus.selectedChannel;
      if (!bus.off(closingChannel,"readout_scan_final_off",1)) {
        if (lastSampleChannel >= 0) {
          channel[lastSampleChannel].sample = Sample();
          completed[lastSampleChannel] = false;
        }
        qualityCompleted[closingChannel] = false;
        if (qualityAttempted[closingChannel]) channel[closingChannel].quality = QualitySample();
        handleRuntimeFailure(closingChannel);
      }
    }
    for (uint8_t i=0;i<qualifiedCount;++i) {
      const uint8_t ch = qualifiedChannels[i];
      ChannelRecord& c = channel[ch];
      if (completed[ch] && c.state == RS_READY && c.sample.valid) {
        if (c.cycleAttempts) ++c.retrySuccesses;
        c.cycleAttempts = 0;
        if (c.awaitingRecoveryRead && c.sample.valid) {
          c.awaitingRecoveryRead = false; ++c.recoveries;
          c.consecutiveRecoveryFailures = 0;
          bus.prefix(ch,"runtime_recovery","RESUMED"); MOT_LOG.println();
        }
      }
      if (qualityAttempted[ch]) {
        if (qualityCompleted[ch] && pendingQuality[ch].valid && c.state == RS_READY) {
          c.quality = pendingQuality[ch];
          ++c.qualityGeneration;
          ++c.qualityValid; ++c.windowQualityValid;
        } else {
          c.quality = QualitySample(); ++c.qualityGap; ++c.windowQualityGap;
        }
      }
      countSample(ch);
    }
    // Freeze the acquisition before background reinitialization mutates channel/cache state.
    finishScan(scanStartMs);
    startOneRecovery();
  }

  void completeSettling() {
    for (uint8_t i=0;i<qualifiedCount;++i) {
      const uint8_t ch = qualifiedChannels[i];
      ChannelRecord& c = channel[ch];
      if (!bus.available) return;
      if (c.state != RS_SETTLING || static_cast<uint32_t>(millis()-c.settleStartedMs)<MOT_SENSOR_SETTLE_MS) continue;
      const uint8_t attempt = c.cycleAttempts < 255 ? c.cycleAttempts+1 : 255;
      if (protocol.finishInitialize(ch,attempt)) {
        c.state = RS_READY; ++c.reinitCompleted;
        c.quality = QualitySample(); c.nextQualityUs = micros();
      } else if (bus.lastFailure.channel < 0 || bus.lastFailure.channel != ch) {
        c.state = RS_RECOVERING;
        c.nextRecoveryMs = millis()+MOT_RECOVERY_COOLDOWN_MS;
        bus.recover("runtime_system_isolate");
#if MOT_MOTION_FULL
        slipEstimator_.reset();
#endif
      } else runtimeFailure(ch);
    }
  }
  void startOneRecovery() {
    if (!bus.available) return;
    // At most one reinitialization is in flight. Healthy sensors continue
    // while the recovering sensor waits its nonblocking settling interval.
    for (uint8_t i=0;i<qualifiedCount;++i)
      if (channel[qualifiedChannels[i]].state == RS_SETTLING) return;
    for (uint8_t offset=0;offset<qualifiedCount;++offset) {
      const uint8_t slot = (recoveryCursor_+offset)%qualifiedCount;
      const uint8_t ch = qualifiedChannels[slot];
      ChannelRecord& c = channel[ch];
      if ((c.state != RS_RECOVERING && c.state != RS_OFFLINE) || !timeDue(millis(),c.nextRecoveryMs)) continue;
      recoveryCursor_ = (slot+1)%qualifiedCount;
      ++c.recoveryAttempts;
      c.quality = QualitySample();
      bus.prefix(ch,"runtime_recovery","INIT_BEGIN"); MOT_LOG.println();
#if MOT_MOTION_FULL
      slipEstimator_.resetChannel(ch);
#endif
      const uint8_t attempt = c.cycleAttempts < 255 ? c.cycleAttempts+1 : 255;
      if (protocol.startInitialize(ch,attempt)) {
        c.state = RS_SETTLING; c.settleStartedMs = millis();
      } else if (bus.lastFailure.channel < 0 || bus.lastFailure.channel != ch) {
        c.state = RS_RECOVERING;
        c.nextRecoveryMs = millis()+MOT_RECOVERY_COOLDOWN_MS;
        bus.recover("runtime_system_isolate");
#if MOT_MOTION_FULL
        slipEstimator_.reset();
#endif
      } else runtimeFailure(ch);
      return;
    }
  }

  static void printIssue(const Failure& f) {
    if (!f.valid) { MOT_LOG.print('-'); return; }
    MOT_LOG.print(f.stage); MOT_LOG.print('/'); MOT_LOG.print(f.operation);
    MOT_LOG.print(" reg="); SensorBus::hexByte(f.reg);
    MOT_LOG.print(" code="); MOT_LOG.print(f.code); MOT_LOG.print(' '); MOT_LOG.print(i2cCodeName(f.code));
    MOT_LOG.print(" at_ms="); MOT_LOG.print(f.atMs); MOT_LOG.print(" event=#"); MOT_LOG.print(f.event);
  }
  void printQualification() {
    char line[160];
    MOT_LOG.println("\n================ QUALIFICATION SUMMARY ================");
    MOT_LOG.println("CH   RESULT       MOTION QUALITY RETRIES TEST_MS FIRST ISSUE");
    for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
      const ChannelRecord& c = channel[ch];
      snprintf(line,sizeof(line),"CH%u  %-11s %6lu %7lu %7lu %7lu ",ch,
               qualificationName(c.qualification),(unsigned long)c.qualifyValid,
               (unsigned long)c.qualifyQualityValid,(unsigned long)c.qualifyRetries,
               (unsigned long)c.qualifyElapsedMs);
      MOT_LOG.print(line); printIssue(c.firstIssue); MOT_LOG.println();
      if (!c.qualified()) { MOT_LOG.print("     EXCLUDED: "); printIssue(c.exclusion); MOT_LOG.println(); }
    }
    MOT_LOG.print("QUALIFIED COUNT="); MOT_LOG.print(qualifiedCount); MOT_LOG.print(" CHANNELS=");
    for (uint8_t i=0;i<qualifiedCount;++i) {
      if (i) MOT_LOG.print(',');
      MOT_LOG.print("CH"); MOT_LOG.print(qualifiedChannels[i]);
    }
    if (!qualifiedCount) MOT_LOG.print("(none)");
    MOT_LOG.println("\nRuntime retains this list; temporary OFFLINE sensors are retried automatically.");
    MOT_LOG.println("=======================================================");
  }
  static void printHz(uint32_t x10) {
    MOT_LOG.print(x10/10); MOT_LOG.print('.'); MOT_LOG.print(x10%10);
  }
  static uint32_t rateX10(uint32_t count, uint32_t elapsedUs) {
    return elapsedUs ? static_cast<uint32_t>((static_cast<uint64_t>(count)*10000000ULL+elapsedUs/2)/elapsedUs) : 0;
  }
  void printRuntime(const ScanSnapshot& timing) {
#if MOT_CSV_ENABLED
    MOT_LOG.print("PERF window_us="); MOT_LOG.print(timing.elapsedUs);
    MOT_LOG.print(" motion_target_hz="); printHz(10000000UL/MOT_MOTION_INTERVAL_US);
    MOT_LOG.print(" scan_hz="); printHz(timing.scanHzX10);
    MOT_LOG.print(" all_valid_hz="); printHz(timing.completeHzX10);
    MOT_LOG.print(" scan_avg_us="); MOT_LOG.print(timing.averageUs);
    MOT_LOG.print(" scan_max_us="); MOT_LOG.print(timing.maxUs);
    MOT_LOG.print(" overruns="); MOT_LOG.print(timing.overruns);
    MOT_LOG.print(" missed_slots="); MOT_LOG.print(timing.missedSlots);
    MOT_LOG.print(" quality_target_hz="); printHz(10000000UL/MOT_QUALITY_INTERVAL_US);
    MOT_LOG.print(" qualified="); MOT_LOG.print(qualifiedCount);
    MOT_LOG.print(" bus="); MOT_LOG.println(bus.available ? "AVAILABLE" : "BLOCKED");
    MOT_LOG.print("RATES motion_hz=");
    for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
      if (ch) MOT_LOG.print(',');
      printHz(rateX10(channel[ch].windowValid,timing.elapsedUs));
    }
    MOT_LOG.print(" quality_hz=");
    for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
      if (ch) MOT_LOG.print(',');
      printHz(rateX10(channel[ch].windowQualityValid,timing.elapsedUs));
    }
    MOT_LOG.println();
    CsvOutput& output=csvOutput();
    MOT_LOG.print("TX accepted_rows="); MOT_LOG.print(output.sentRows);
    MOT_LOG.print(" accepted_hz="); printHz(rateX10(output.sentRows-lastTxRows_,timing.elapsedUs));
    lastTxRows_=output.sentRows;
    MOT_LOG.print(" row_drops="); MOT_LOG.print(output.droppedRows);
    MOT_LOG.print(" diagnostic_drops="); MOT_LOG.print(output.diagnosticsDropped);
    MOT_LOG.print(" queued_rows="); MOT_LOG.print(output.queuedRows());
    MOT_LOG.print(" errors="); MOT_LOG.print(output.writeErrors);
    MOT_LOG.print(" sessions="); MOT_LOG.println(output.connectionCount);
    for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch) {
      ChannelRecord& c=channel[ch];
      c.windowValid=c.windowGap=c.windowQualityValid=c.windowQualityGap=c.windowQualityMissed=0;
      c.sumX=c.sumY=0;
    }
#else
    const uint32_t reportMs = millis();
    uint8_t ready=0,recovering=0;
    for (uint8_t i=0;i<qualifiedCount;++i)
      if (bus.available && channel[qualifiedChannels[i]].state == RS_READY) ++ready; else ++recovering;
    MOT_LOG.print("\n===== LIVE MULTIRATE | qualified="); MOT_LOG.print(qualifiedCount);
    MOT_LOG.print(" ready="); MOT_LOG.print(ready); MOT_LOG.print(" recovering="); MOT_LOG.print(recovering);
    MOT_LOG.print(" bus="); MOT_LOG.print(bus.available ? "AVAILABLE" : "BLOCKED");
    MOT_LOG.print(" scans="); MOT_LOG.print(scans);
    MOT_LOG.print(" I2C_errors="); MOT_LOG.print(bus.failedTransfers);
    MOT_LOG.print(" resets="); MOT_LOG.print(bus.verifiedResets); MOT_LOG.print('/'); MOT_LOG.print(bus.resetAttempts);
    MOT_LOG.println(" =====");
    MOT_LOG.print("PERF window_us="); MOT_LOG.print(timing.elapsedUs);
    MOT_LOG.print(" target_hz="); printHz(10000000UL/MOT_MOTION_INTERVAL_US);
    MOT_LOG.print(" scan_hz="); printHz(timing.scanHzX10);
    MOT_LOG.print(" all_valid_hz="); printHz(timing.completeHzX10);
    MOT_LOG.print(" scan_avg_us="); MOT_LOG.print(timing.averageUs);
    MOT_LOG.print(" scan_max_us="); MOT_LOG.print(timing.maxUs);
    MOT_LOG.print(" overruns="); MOT_LOG.print(timing.overruns);
    MOT_LOG.print(" missed_slots="); MOT_LOG.print(timing.missedSlots);
    MOT_LOG.print(" quality_target_hz="); printHz(10000000UL/MOT_QUALITY_INTERVAL_US);
    MOT_LOG.print(" quality_budget="); MOT_LOG.println(qualityBudget());
    if (!qualifiedCount) MOT_LOG.println("No qualified sensors. Reboot to run qualification again.");
    MOT_LOG.println("MOTION: latest completed dX/dY; sums include valid motion only.");
    MOT_LOG.println("CH   STATE          dX     dY     SumX     SumY GOOD/GAP MOTION_HZ M_RECOVER");
    char line[240];
    for (uint8_t i=0;i<qualifiedCount;++i) {
      const uint8_t ch=qualifiedChannels[i]; ChannelRecord& c=channel[ch];
      char x[16]="--",y[16]="--",sumX[16]="--",sumY[16]="--",rate[20];
      if (c.sample.valid) {
        snprintf(x,sizeof(x),"%+d",c.sample.dx); snprintf(y,sizeof(y),"%+d",c.sample.dy);
      }
      if (c.windowValid) {
        snprintf(sumX,sizeof(sumX),"%+ld",(long)c.sumX); snprintf(sumY,sizeof(sumY),"%+ld",(long)c.sumY);
      }
      const char* state = c.state==RS_READY ? !c.sample.valid ? "WAIT" :
                          c.sample.motion ? "MOTION" : "STILL" : stateName(c.state);
      const uint32_t motionRate = rateX10(c.windowValid,timing.elapsedUs);
      snprintf(rate,sizeof(rate),"%lu.%lu",(unsigned long)(motionRate/10),(unsigned long)(motionRate%10));
      snprintf(line,sizeof(line),"CH%u  %-10s %6s %6s %8s %8s %lu/%lu %9s %lu/%lu",ch,state,
               x,y,sumX,sumY,(unsigned long)c.windowValid,(unsigned long)c.windowGap,rate,
               (unsigned long)c.recoveries,(unsigned long)c.recoveryAttempts);
      MOT_LOG.println(line);
      if (c.state!=RS_READY && c.lastIssue.valid) {
        MOT_LOG.print("     LAST ISSUE: "); printIssue(c.lastIssue); MOT_LOG.println();
      }
    }
    MOT_LOG.println("QUALITY: cached FRAME/SHUT/IQA; AGE_MS is time since the real read.");
    MOT_LOG.println("CH   Q_STATE FRAME SHUT IQA   AGE_MS GOOD/GAP QUALITY_HZ Q_MISSED");
    for (uint8_t i=0;i<qualifiedCount;++i) {
      const uint8_t ch=qualifiedChannels[i]; ChannelRecord& c=channel[ch];
      char frame[12]="--",shut[12]="--",iqa[12]="--",age[16]="--",rate[20];
      const char* state = "WAIT";
      if (c.quality.valid) {
        const uint32_t ageMs = reportMs-c.quality.atMs;
        state = static_cast<uint64_t>(ageMs)*1000ULL >
                static_cast<uint64_t>(MOT_QUALITY_INTERVAL_US)*MOT_QUALITY_STALE_PERIODS ? "STALE" : "CACHED";
        snprintf(frame,sizeof(frame),"%u",c.quality.frameAvg);
        snprintf(shut,sizeof(shut),"%u",c.quality.shutter);
        snprintf(iqa,sizeof(iqa),"%u",c.quality.iqa);
        snprintf(age,sizeof(age),"%lu",(unsigned long)ageMs);
      }
      const uint32_t qualityRate = rateX10(c.windowQualityValid,timing.elapsedUs);
      snprintf(rate,sizeof(rate),"%lu.%lu",(unsigned long)(qualityRate/10),(unsigned long)(qualityRate%10));
      snprintf(line,sizeof(line),"CH%u  %-7s %5s %4s %3s %8s %lu/%lu %10s %lu",ch,state,
               frame,shut,iqa,age,(unsigned long)c.windowQualityValid,(unsigned long)c.windowQualityGap,
               rate,(unsigned long)c.windowQualityMissed);
      MOT_LOG.println(line);
      c.windowValid=c.windowGap=c.windowQualityValid=c.windowQualityGap=c.windowQualityMissed=0;
      c.sumX=c.sumY=0;
    }
    MOT_LOG.println("MOTION_HZ/QUALITY_HZ count actual valid reads, never cache reuse.");
    MOT_LOG.println("all_valid_hz=all qualified motion valid; M_RECOVER=motion resumed/reinit attempts.");
    MOT_LOG.println("GOOD/GAP counts attempted work; missed slots are separate. Scan time includes quality/recovery.");
#endif
  }
};
