#pragma once
#include "Types.h"

struct AcquiredChannel {
  Sample motion;
  QualitySample quality;
  Qualification qualification = Q_UNTESTED;
  RunState state = RS_EXCLUDED;
  uint32_t qualityGeneration = 0;
  bool admitted = false;
  bool qualityStale = false;
};

struct AcquisitionFrame {
  uint32_t scanStartMs = 0;
  uint32_t completedAtMs = 0;
  bool busAvailable = false;
  // Array index is the configured physical MUX channel ID.
  AcquiredChannel channel[MOT_CHANNEL_COUNT];

  bool motionUsable(uint8_t ch) const {
    return busAvailable && channel[ch].admitted && channel[ch].motion.valid;
  }

  bool qualityUsable(uint8_t ch) const {
    const AcquiredChannel& sample = channel[ch];
    return busAvailable && sample.admitted && sample.quality.valid && !sample.qualityStale;
  }
};

// Freeze the confirmed runtime sample before recovery can mutate the live
// records. IQA freshness uses scan completion because a read may finish after
// scan start. Keep this snapshot independent of the wire codec and sequence.
inline AcquisitionFrame captureAcquisitionFrame(uint32_t scanStartMs, uint32_t completedAtMs,
                                                const ChannelRecord* channels, bool busAvailable) {
  AcquisitionFrame frame;
  frame.scanStartMs = scanStartMs;
  frame.completedAtMs = completedAtMs;
  frame.busAvailable = busAvailable;
  if (!channels) return frame;
  for (uint8_t ch = 0; ch < MOT_CHANNEL_COUNT; ++ch) {
    const ChannelRecord& source = channels[ch];
    AcquiredChannel& target = frame.channel[ch];
    target.qualification = source.qualification;
    target.state = source.state;
    target.qualityGeneration = source.qualityGeneration;
    target.admitted = source.qualified();
    if (!target.admitted) continue;
    target.motion = source.sample;
    target.quality = source.quality;
    const uint32_t ageMs = completedAtMs - source.quality.atMs;
    target.qualityStale = source.quality.valid && static_cast<uint64_t>(ageMs) * 1000ULL >
        static_cast<uint64_t>(MOT_QUALITY_INTERVAL_US) * MOT_QUALITY_STALE_PERIODS;
  }
  return frame;
}
