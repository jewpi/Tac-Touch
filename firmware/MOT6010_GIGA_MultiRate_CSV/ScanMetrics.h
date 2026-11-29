#pragma once
#include <stdint.h>
#include "Config.h"

// One reporting window. Hz values use tenths (1000 means 100.0 Hz).
// elapsedUs deliberately uses unsigned subtraction across micros() rollover.
struct ScanSnapshot {
  uint32_t elapsedUs = 0;
  uint32_t scans = 0, completeScans = 0;
  uint32_t averageUs = 0, maxUs = 0;
  uint32_t overruns = 0, missedSlots = 0;
  uint32_t scanHzX10 = 0, completeHzX10 = 0;
};

class ScanMetrics {
 public:
  void begin(uint32_t nowUs) { nextWindow(nowUs); }

  void record(uint32_t durationUs, bool allValid) {
    ++scans_;
    if (allValid) ++completeScans_;
    const uint32_t before = totalLow_;
    totalLow_ += durationUs;
    if (totalLow_ < before) ++totalHigh_;
    if (durationUs > maxUs_) maxUs_ = durationUs;
    if (durationUs > MOT_READOUT_INTERVAL_US) ++overruns_;
  }

  void missed(uint32_t count) { missedSlots_ += count; }

  ScanSnapshot snapshot(uint32_t nowUs) const {
    ScanSnapshot result;
    result.elapsedUs = static_cast<uint32_t>(nowUs - windowStartedUs_);
    result.scans = scans_;
    result.completeScans = completeScans_;
    const uint64_t total = (static_cast<uint64_t>(totalHigh_) << 32) | totalLow_;
    result.averageUs = scans_ ? static_cast<uint32_t>(total / scans_) : 0;
    result.maxUs = maxUs_;
    result.overruns = overruns_;
    result.missedSlots = missedSlots_;
    result.scanHzX10 = rateX10(scans_, result.elapsedUs);
    result.completeHzX10 = rateX10(completeScans_, result.elapsedUs);
    return result;
  }

  // Pass the timestamp captured BEFORE printing the report. The next window
  // then includes time spent printing, instead of overstating achieved Hz.
  void nextWindow(uint32_t nowUs) {
    windowStartedUs_ = nowUs;
    scans_ = completeScans_ = maxUs_ = overruns_ = missedSlots_ = 0;
    totalLow_ = totalHigh_ = 0;
  }

 private:
  uint32_t windowStartedUs_ = 0;
  uint32_t scans_ = 0, completeScans_ = 0, maxUs_ = 0;
  uint32_t overruns_ = 0, missedSlots_ = 0;
  // Preserve a 64-bit sum using two words. Global alignment then remains four
  // bytes, as expected by the stock Nano SAMD linker script's BSS section.
  uint32_t totalLow_ = 0, totalHigh_ = 0;

  static uint32_t rateX10(uint32_t count, uint32_t elapsedUs) {
    if (!elapsedUs) return 0;
    // Rounded to the nearest 0.1 Hz; 64-bit multiplication avoids overflow
    // even with long report intervals. Saturation protects pathological input.
    const uint64_t rate = (static_cast<uint64_t>(count) * 10000000ULL + elapsedUs / 2) / elapsedUs;
    return rate > UINT32_MAX ? UINT32_MAX : static_cast<uint32_t>(rate);
  }
};
