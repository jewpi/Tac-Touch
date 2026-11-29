#ifndef TACTILE_SENSOR_READ_STATE_H
#define TACTILE_SENSOR_READ_STATE_H

#include <stdint.h>

namespace tactile {

// Register values, before any quality decision or physical-unit conversion.
struct RawValues {
  int16_t dx;
  int16_t dy;
  uint8_t frame_avg;
  uint8_t shutter;
  uint8_t iqa;
};

enum class ReadFailure : uint8_t {
  None,
  Unknown,
  MuxSelection,
  ActiveModeWrite,
  RegisterRead
};

// A result must come from the acquisition operation, never from a raw sentinel.
class ReadResult {
 public:
  static ReadResult success(const RawValues& raw) {
    return ReadResult(true, raw, ReadFailure::None);
  }

  static ReadResult failure(ReadFailure reason = ReadFailure::Unknown) {
    const RawValues no_raw = {0, 0, 0, 0, 0};
    return ReadResult(false, no_raw,
                      reason == ReadFailure::None ? ReadFailure::Unknown : reason);
  }

  bool ok() const { return ok_; }
  ReadFailure failureReason() const { return failure_; }

  // On false, the caller's output is untouched and is not a new measurement.
  bool raw(RawValues& output) const {
    if (!ok_) return false;
    output = raw_;
    return true;
  }

 private:
  ReadResult(bool ok, const RawValues& raw, ReadFailure failure)
      : ok_(ok), raw_(raw), failure_(failure) {}

  bool ok_;
  RawValues raw_;
  ReadFailure failure_;
};

enum class ReadState : uint8_t { NotMeasured, Success, Failure };

struct ReadStatistics {
  uint32_t successes;
  uint32_t failures;
  uint32_t consecutive_failures;
};

namespace detail {
inline uint32_t incrementSaturated(uint32_t value) {
  return value == UINT32_MAX ? value : value + 1U;
}
}  // namespace detail

// Instantiate one state per logical channel. No I/O, allocation or clock access.
class ChannelReadState {
 public:
  ChannelReadState()
      : state_(ReadState::NotMeasured),
        failure_(ReadFailure::None),
        current_(),
        last_successful_(),
        has_success_(false),
        last_attempt_ms_(0),
        last_success_ms_(0),
        statistics_() {}

  void record(const ReadResult& result, uint32_t attempt_ms) {
    last_attempt_ms_ = attempt_ms;
    failure_ = result.failureReason();
    if (result.raw(current_)) {
      state_ = ReadState::Success;
      last_successful_ = current_;
      has_success_ = true;
      last_success_ms_ = attempt_ms;
      statistics_.successes = detail::incrementSaturated(statistics_.successes);
      statistics_.consecutive_failures = 0;
    } else {
      state_ = ReadState::Failure;
      statistics_.failures = detail::incrementSaturated(statistics_.failures);
      statistics_.consecutive_failures =
          detail::incrementSaturated(statistics_.consecutive_failures);
    }
  }

  ReadState state() const { return state_; }
  ReadFailure failureReason() const { return failure_; }
  const ReadStatistics& statistics() const { return statistics_; }

  bool currentRaw(RawValues& output) const {
    if (state_ != ReadState::Success) return false;
    output = current_;
    return true;
  }

  bool lastSuccessfulRaw(RawValues& output) const {
    if (!has_success_) return false;
    output = last_successful_;
    return true;
  }

  bool lastAttemptMs(uint32_t& output) const {
    if (state_ == ReadState::NotMeasured) return false;
    output = last_attempt_ms_;
    return true;
  }

  bool lastSuccessMs(uint32_t& output) const {
    if (!has_success_) return false;
    output = last_success_ms_;
    return true;
  }

 private:
  ReadState state_;
  ReadFailure failure_;
  RawValues current_;
  RawValues last_successful_;
  bool has_success_;
  uint32_t last_attempt_ms_;
  uint32_t last_success_ms_;
  ReadStatistics statistics_;
};

}  // namespace tactile

#endif
