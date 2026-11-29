#pragma once
#include <stdint.h>
#include "Config.h"

static const uint8_t MOT_CHANNEL_COUNT = 8;
static const uint8_t MOT_SENSOR_ADDR = 0x74;
static const uint8_t MOT_MUX_ADDR = 0x70;

enum I2cCode {
  I2C_OK = 0, I2C_BUFFER_ERROR = 1, I2C_ADDRESS_ERROR = 2,
  I2C_DATA_ERROR = 3, I2C_OTHER_ERROR = 4,
  I2C_BUS_LOW = 100, I2C_SHORT_READ = 101, I2C_MUX_MISMATCH = 102,
  I2C_TIMEOUT = 103, I2C_UNSUPPORTED = 105, NO_VALID_SAMPLE = 106,
  QUALIFY_DEADLINE = 107
};

inline const char* i2cCodeName(int code) {
  switch (code) {
    case I2C_OK: return "OK";
    case I2C_BUFFER_ERROR: return "BUFFER_ERROR";
    case I2C_ADDRESS_ERROR: return "ADDRESS_ERROR";
    case I2C_DATA_ERROR: return "DATA_ERROR";
    case I2C_OTHER_ERROR: return "BUS_ERROR";
    case I2C_BUS_LOW: return "BUS_LOW";
    case I2C_SHORT_READ: return "SHORT_READ";
    case I2C_MUX_MISMATCH: return "MUX_MASK_MISMATCH";
    case I2C_TIMEOUT: return "I2C_TIMEOUT";
    case NO_VALID_SAMPLE: return "NO_VALID_SAMPLE";
    case QUALIFY_DEADLINE: return "QUALIFY_DEADLINE";
    default: return "UNSUPPORTED";
  }
}

struct Failure {
  bool valid = false;
  int8_t channel = -1;
  const char* stage = "-";
  const char* operation = "-";
  int16_t reg = -1;
  int code = 0;
  uint8_t attempt = 0;
  uint32_t atMs = 0, event = 0;
};

enum Qualification { Q_UNTESTED, Q_INIT_FAIL, Q_READ_FAIL, Q_PASS, Q_PASS_RETRY, Q_BLOCKED, Q_STARTUP_PASS };
enum RunState { RS_EXCLUDED, RS_READY, RS_RECOVERING, RS_SETTLING, RS_OFFLINE };

struct Sample {
  bool valid = false, motion = false;
  int16_t dx = 0, dy = 0;
  uint32_t atUs = 0; // MCU clock when the motion registers finished reading.
};

// A cached low-rate update, never represented as a fresh motion-rate sample.
struct QualitySample {
  bool valid = false;
  uint8_t frameAvg = 0, shutter = 0, iqa = 0;
  uint32_t atMs = 0, atUs = 0;
};

struct ChannelRecord {
  Qualification qualification = Q_UNTESTED;
  RunState state = RS_EXCLUDED;
  Sample sample;
  QualitySample quality;
  uint32_t qualityGeneration = 0;
  Failure firstIssue, lastIssue, exclusion;
  uint32_t qualifyValid = 0, qualifyRetries = 0;
  uint32_t qualifyQualityValid = 0;
  uint32_t qualifyElapsedMs = 0;
  uint32_t valid = 0, gap = 0;
  uint32_t windowValid = 0, windowGap = 0;
  uint32_t qualityValid = 0, qualityGap = 0;
  uint32_t windowQualityValid = 0, windowQualityGap = 0;
  uint32_t nextQualityUs = 0, qualityMissed = 0, windowQualityMissed = 0;
  int32_t sumX = 0, sumY = 0;
  uint32_t recoveryAttempts = 0, recoveries = 0, reinitCompleted = 0;
  uint32_t retrySuccesses = 0, finalFailures = 0;
  uint32_t nextRecoveryMs = 0, settleStartedMs = 0;
  uint8_t cycleAttempts = 0, consecutiveRecoveryFailures = 0;
  bool awaitingRecoveryRead = false;
  bool qualified() const {
    return qualification == Q_PASS || qualification == Q_PASS_RETRY || qualification == Q_STARTUP_PASS;
  }
};

inline bool timeDue(uint32_t now, uint32_t deadline) {
  return static_cast<int32_t>(now - deadline) >= 0;
}
