#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include "AcquisitionFrame.h"
#include "SlipEstimator.h"

namespace CsvStatus {
static const uint16_t MOTION_VALID = 1U;
static const uint16_t QUALITY_VALID = 2U;
static const uint16_t QUALITY_NEW = 4U;
static const uint16_t QUALITY_STALE = 8U;
static const uint16_t RECOVERING = 16U;
static const uint16_t SETTLING = 32U;
static const uint16_t OFFLINE = 64U;
// Retired boundary-value heuristic. Keep this bit reserved; never reuse it.
static const uint16_t RESERVED_LEGACY_SATURATED = 128U;
static const uint16_t EXCLUDED = 256U;
static const uint16_t BUS_BLOCKED = 512U;
static const uint16_t MOTION_DETECTED = 1024U;
static const uint16_t KNOWN_MASK = 1919U;
}

struct CsvChannel {
  int16_t dx = -32768, dy = -32768;
  int16_t frameAvg = -1, shutter = -1, iqa = -1;
  uint16_t status = 0;
  uint32_t qualityGeneration = 0;
};

struct CsvFrame {
  uint32_t timeMs = 0;
#if MOT_MOTION_FULL
  uint32_t frameSeq = 0;
#endif
  CsvChannel channel[MOT_CHANNEL_COUNT];
#if MOT_SLIP_COLUMNS
  SlipScore::Result slip;  // estimate updated by this scan
#endif
};

namespace CsvProtocol {
static const uint8_t VERSION = 3;
static const uint8_t FIELD_COUNT = 49;
static const int16_t INVALID_FILL = 0;
static const size_t RECOMMENDED_DATA_CAPACITY = 384;

// The header is longer than a numeric row and is sent directly from this
// read-only string. It includes LF; its terminating NUL is not transmitted.
inline const char* header() {
  return "time_ms,"
    "ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,ch0_status,"
    "ch1_dx,ch1_dy,ch1_frame_avg,ch1_shutter,ch1_iqa,ch1_status,"
    "ch2_dx,ch2_dy,ch2_frame_avg,ch2_shutter,ch2_iqa,ch2_status,"
    "ch3_dx,ch3_dy,ch3_frame_avg,ch3_shutter,ch3_iqa,ch3_status,"
    "ch4_dx,ch4_dy,ch4_frame_avg,ch4_shutter,ch4_iqa,ch4_status,"
    "ch5_dx,ch5_dy,ch5_frame_avg,ch5_shutter,ch5_iqa,ch5_status,"
    "ch6_dx,ch6_dy,ch6_frame_avg,ch6_shutter,ch6_iqa,ch6_status,"
    "ch7_dx,ch7_dy,ch7_frame_avg,ch7_shutter,ch7_iqa,ch7_status\n";
}

// Project the completed acquisition snapshot onto the existing TX row.
inline void capture(CsvFrame& out, const AcquisitionFrame& frame) {
  out = CsvFrame();
  out.timeMs = frame.scanStartMs;
  for (uint8_t ch = 0; ch < MOT_CHANNEL_COUNT; ++ch) {
    const AcquiredChannel& source = frame.channel[ch];
    CsvChannel& target = out.channel[ch];
    target.qualityGeneration = source.qualityGeneration;
    if (!frame.busAvailable) target.status |= CsvStatus::BUS_BLOCKED;
    if (!source.admitted) {
      target.status |= CsvStatus::EXCLUDED;
      continue;
    }
    if (source.state == RS_RECOVERING) target.status |= CsvStatus::RECOVERING;
    if (source.state == RS_SETTLING) target.status |= CsvStatus::SETTLING;
    if (source.state == RS_OFFLINE) target.status |= CsvStatus::OFFLINE;
    if (source.motion.valid) {
      target.dx = source.motion.dx;
      target.dy = source.motion.dy;
      target.status |= CsvStatus::MOTION_VALID;
      if (source.motion.motion) target.status |= CsvStatus::MOTION_DETECTED;
    }
    if (source.quality.valid) {
      target.frameAvg = source.quality.frameAvg;
      target.shutter = source.quality.shutter;
      target.iqa = source.quality.iqa;
      target.status |= CsvStatus::QUALITY_VALID;
      if (source.qualityStale) target.status |= CsvStatus::QUALITY_STALE;
    }
  }
}

inline void capture(CsvFrame& out, uint32_t scanStartMs, uint32_t snapshotMs,
                    const ChannelRecord* channels, bool busAvailable) {
  if (!channels) {
    out = CsvFrame();
    out.timeMs = scanStartMs;
    return;
  }
  capture(out,captureAcquisitionFrame(scanStartMs,snapshotMs,channels,busAvailable));
}

// Build one complete row without mutating the caller's last-sent quality
// generations. The transport updates those only after accepting the full row.
// On any formatting/capacity error return 0 and clear the visible output.
inline size_t format(const CsvFrame& frame,
                     const uint32_t* lastQualityGeneration,
                     const bool* qualitySeen,
                     char* buffer, size_t capacity) {
  if (!buffer || !capacity) return 0;
  buffer[0] = '\0';
  if (!lastQualityGeneration || !qualitySeen) return 0;
  int written = snprintf(buffer, capacity, "%lu", static_cast<unsigned long>(frame.timeMs));
  if (written < 0 || static_cast<size_t>(written) >= capacity) {
    buffer[0] = '\0';
    return 0;
  }
  size_t used = static_cast<size_t>(written);
  for (uint8_t ch = 0; ch < MOT_CHANNEL_COUNT; ++ch) {
    const CsvChannel& source = frame.channel[ch];
    uint16_t status = source.status & CsvStatus::KNOWN_MASK;
    status &= static_cast<uint16_t>(~CsvStatus::QUALITY_NEW);
    if ((status & CsvStatus::QUALITY_VALID) &&
        (!qualitySeen[ch] || source.qualityGeneration != lastQualityGeneration[ch]))
      status |= CsvStatus::QUALITY_NEW;
    // Numeric zero is also a valid measurement. Only status decides which
    // group is usable; pad unavailable groups at the wire-format boundary.
    const bool motionValid = status & CsvStatus::MOTION_VALID;
    const bool qualityValid = status & CsvStatus::QUALITY_VALID;
    written = snprintf(buffer + used, capacity - used, ",%d,%d,%d,%d,%d,%u",
        static_cast<int>(motionValid ? source.dx : INVALID_FILL),
        static_cast<int>(motionValid ? source.dy : INVALID_FILL),
        static_cast<int>(qualityValid ? source.frameAvg : INVALID_FILL),
        static_cast<int>(qualityValid ? source.shutter : INVALID_FILL),
        static_cast<int>(qualityValid ? source.iqa : INVALID_FILL),
        static_cast<unsigned>(status));
    if (written < 0 || static_cast<size_t>(written) >= capacity - used) {
      buffer[0] = '\0';
      return 0;
    }
    used += static_cast<size_t>(written);
  }
  if (capacity - used < 2) {
    buffer[0] = '\0';
    return 0;
  }
  buffer[used++] = '\n';
  buffer[used] = '\0';
  return used;
}
}
