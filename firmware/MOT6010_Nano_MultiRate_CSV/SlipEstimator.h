#pragma once
#include "AcquisitionFrame.h"

// Slip estimate for the Motion v1 selected columns (S15P31C105-331).
// Pure computation without I2C, USB or clock access. update() is called once
// per completed acquisition scan, including while USB transmission is stopped.
// Usable samples are read through the frame helpers and copied when retained.
//
// 1. Channel speed: |(dx, dy)| over the interval between two consecutive usable
//    motion reads of the same channel (Sample.atUs), in counts per second. The
//    first read, a read after an unusable scan, a reset boundary or a gap above
//    MOT_SLIP_MAX_INTERVAL_US starts a new pair and yields no speed.
// 2. Tip speed: the largest channel speed of the tip in that scan.
// 3. Average: mean of the tip speeds from the scans that started within the
//    last MOT_SLIP_WINDOW_MS. A single-scan spike is diluted by the window.
//    The tip is not computed (blank, not zero) when the window holds no speed.
// 4. Score: (average - floor) / (ceiling - floor) clipped to 0..1, kept in
//    thousandths. Thresholds and correction decisions stay on the PC.
namespace SlipScore {

static const uint8_t TIP_COUNT = 2;  // 0 = left, 1 = right
static const uint8_t TIP_MASK[TIP_COUNT] = {
  static_cast<uint8_t>(MOT_SLIP_LEFT_MASK), static_cast<uint8_t>(MOT_SLIP_RIGHT_MASK)};
static const uint16_t SCORE_SCALE = 1000;

struct Tip {
  uint8_t channels = 0;     // channels that produced a speed in this scan
  bool computed = false;    // the window holds at least one tip speed
  uint32_t averageCps = 0;  // meaningful only when computed
  uint16_t scoreMilli = 0;  // 0..1000, meaningful only when computed
};

struct Result {
  Tip tip[TIP_COUNT];
};

// floor(sqrt(n)) without floating point (Nano 33 IoT has no FPU).
inline uint32_t isqrt32(uint32_t n) {
  uint32_t root = 0, bit = 1UL << 30;
  while (bit > n) bit >>= 2;
  while (bit) {
    if (n >= root + bit) {
      n -= root + bit;
      root = (root >> 1) + bit;
    } else {
      root >>= 1;
    }
    bit >>= 2;
  }
  return root;
}

// Rounded counts/s. The magnitude keeps 4 fractional bits: dx^2+dy^2 <= 2^23,
// so (dx^2+dy^2) << 8 <= 2^31 fits uint32 and the result fits uint32 for any
// interval >= 1us.
inline uint32_t speedCps(int16_t dx, int16_t dy, uint32_t intervalUs) {
  if (!intervalUs) return 0;
  const int32_t x = dx, y = dy;
  const uint32_t squared = static_cast<uint32_t>(x * x + y * y);
  const uint64_t magnitude16 = isqrt32(squared << 8);
  const uint64_t interval16 = static_cast<uint64_t>(intervalUs) * 16ULL;
  return static_cast<uint32_t>((magnitude16 * 1000000ULL + interval16 / 2ULL) / interval16);
}

inline uint16_t scoreMilli(uint32_t averageCps) {
  if (averageCps <= MOT_SLIP_FLOOR_CPS) return 0;
  if (averageCps >= MOT_SLIP_CEILING_CPS) return SCORE_SCALE;
  const uint64_t span = MOT_SLIP_CEILING_CPS - MOT_SLIP_FLOOR_CPS;
  return static_cast<uint16_t>((static_cast<uint64_t>(averageCps - MOT_SLIP_FLOOR_CPS) * SCORE_SCALE +
                                span / 2ULL) / span);
}

}  // namespace SlipScore

#if MOT_SLIP_COLUMNS
class SlipEstimator {
 public:
  void update(const AcquisitionFrame& frame) {
    if (discardScan_) {
      // reset() may run in the middle of a scan (shared-bus recovery). Samples
      // read before it must not start the pairs that follow the boundary.
      discardScan_ = false;
      result_ = SlipScore::Result();
      return;
    }
    uint8_t channels[SlipScore::TIP_COUNT] = {};
    uint32_t peak[SlipScore::TIP_COUNT] = {};
    for (uint8_t ch = 0; ch < MOT_CHANNEL_COUNT; ++ch) {
      if (!frame.motionUsable(ch)) {
        paired_[ch] = false;
        continue;
      }
      const Sample& sample = frame.channel[ch].motion;
      const uint32_t intervalUs = sample.atUs - previousUs_[ch];  // wrap-safe
      const bool paired = paired_[ch] && intervalUs > 0 && intervalUs <= MOT_SLIP_MAX_INTERVAL_US;
      previousUs_[ch] = sample.atUs;
      paired_[ch] = true;
      // The deltas of an unpaired read span an unknown interval.
      if (!paired) continue;
      const uint32_t speed = SlipScore::speedCps(sample.dx, sample.dy, intervalUs);
      for (uint8_t t = 0; t < SlipScore::TIP_COUNT; ++t) {
        if (!(SlipScore::TIP_MASK[t] & (1U << ch))) continue;
        ++channels[t];
        if (speed > peak[t]) peak[t] = speed;
      }
    }
    for (uint8_t t = 0; t < SlipScore::TIP_COUNT; ++t) {
      History& history = history_[t];
      if (channels[t]) history.push(frame.scanStartMs, peak[t]);
      history.expire(frame.scanStartMs);
      SlipScore::Tip& tip = result_.tip[t];
      tip = SlipScore::Tip();
      tip.channels = channels[t];
      if (!history.count) continue;
      tip.computed = true;
      tip.averageCps = history.average();
      tip.scoreMilli = SlipScore::scoreMilli(tip.averageCps);
    }
  }

  // Startup, completed FULL, or a discontinuity affecting the shared bus.
  // Everything is forgotten and the scan in progress is not used, so the first
  // speed needs two usable reads after the boundary.
  void reset() {
    *this = SlipEstimator();
    discardScan_ = true;
  }

  // Before reinitialization of a channel in the runtime recovery path. The
  // channel's pair restarts and its tip window is cleared, because the window
  // keeps tip maxima that may have come from this channel.
  void resetChannel(uint8_t ch) {
    if (ch >= MOT_CHANNEL_COUNT) return;
    paired_[ch] = false;
    for (uint8_t t = 0; t < SlipScore::TIP_COUNT; ++t)
      if (SlipScore::TIP_MASK[t] & (1U << ch)) history_[t].clear();
  }

  // The estimate of the most recent update().
  const SlipScore::Result& result() const { return result_; }

 private:
  struct History {
    uint32_t atMs[MOT_SLIP_HISTORY] = {};
    uint32_t cps[MOT_SLIP_HISTORY] = {};
    uint8_t next = 0, count = 0;

    void clear() { next = count = 0; }
    // Scans start in time order. A full buffer drops its oldest entry.
    void push(uint32_t nowMs, uint32_t speed) {
      atMs[next] = nowMs;
      cps[next] = speed;
      next = static_cast<uint8_t>((next + 1U) % MOT_SLIP_HISTORY);
      if (count < MOT_SLIP_HISTORY) ++count;
    }
    uint8_t oldest() const {
      return static_cast<uint8_t>((next + MOT_SLIP_HISTORY - count) % MOT_SLIP_HISTORY);
    }
    void expire(uint32_t nowMs) {
      while (count && static_cast<uint32_t>(nowMs - atMs[oldest()]) >= MOT_SLIP_WINDOW_MS) --count;
    }
    uint32_t average() const {
      uint64_t sum = 0;
      for (uint8_t i = 0, at = oldest(); i < count; ++i, at = static_cast<uint8_t>((at + 1U) % MOT_SLIP_HISTORY))
        sum += cps[at];
      return count ? static_cast<uint32_t>((sum + count / 2U) / count) : 0;
    }
  };

  uint32_t previousUs_[MOT_CHANNEL_COUNT] = {};
  bool paired_[MOT_CHANNEL_COUNT] = {};
  bool discardScan_ = false;
  History history_[SlipScore::TIP_COUNT];
  SlipScore::Result result_;
};
#else
// algo=none builds send no slip columns, so nothing is computed or retained.
class SlipEstimator {
 public:
  void update(const AcquisitionFrame&) {}
  void reset() {}
  void resetChannel(uint8_t) {}
};
#endif
