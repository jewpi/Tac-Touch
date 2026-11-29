#ifndef TACTILE_SENSOR_RETRY_POLICY_H
#define TACTILE_SENSOR_RETRY_POLICY_H

#include <stdint.h>

namespace tactile {

// Values are supplied by the caller; this core does not choose device settings.
struct RetryPolicyConfig {
  uint32_t read_failure_threshold;
  uint32_t retry_interval_ms;
  uint32_t max_initialization_attempts;
};

inline bool is_valid_retry_config(const RetryPolicyConfig& config) {
  return config.read_failure_threshold > 0 &&
         config.retry_interval_ms > 0 &&
         config.retry_interval_ms <= UINT32_C(0x7fffffff) &&
         config.max_initialization_attempts > 0;
}

enum class RetryAction { None, Initialize, Read };
enum class RetryPhase {
  InvalidConfiguration,
  InitializationRequired,
  AwaitingFreshRead,
  Ready,
  Exhausted
};

// One instance per active channel. Calls claim work and accept its result; they
// perform no I/O, sleeps, timestamp reads, or automatic retry loops.
class SensorRetryPolicy {
 public:
  explicit SensorRetryPolicy(const RetryPolicyConfig& config)
      : config_(config) {
    reset_session();
  }

  // Explicit session/operator action only. A polling loop must not use this to
  // bypass an exhausted attempt budget or erase an initialization failure.
  void reset_session() {
    phase_ = is_valid_retry_config(config_)
                 ? RetryPhase::InitializationRequired
                 : RetryPhase::InvalidConfiguration;
    in_flight_ = RetryAction::None;
    initialization_required_ = true;
    fresh_read_ = false;
    waiting_ = false;
    last_failure_ms_ = 0;
    consecutive_read_failures_ = 0;
    initialization_attempts_ = 0;
    total_read_failures_ = 0;
    total_initialization_failures_ = 0;
  }

  bool action_due(uint32_t now_ms) const {
    if (phase_ == RetryPhase::InvalidConfiguration ||
        phase_ == RetryPhase::Exhausted ||
        in_flight_ != RetryAction::None) {
      return false;
    }
    // Unsigned subtraction handles a single millis() wrap. The caller supplies
    // an increasing modulo-2^32 clock and polls within one complete wrap.
    return !waiting_ ||
           static_cast<uint32_t>(now_ms - last_failure_ms_) >=
               config_.retry_interval_ms;
  }

  RetryAction begin_action(uint32_t now_ms) {
    if (!action_due(now_ms)) {
      return RetryAction::None;
    }
    if (initialization_required_) {
      if (initialization_attempts_ >= config_.max_initialization_attempts) {
        phase_ = RetryPhase::Exhausted;
        return RetryAction::None;
      }
      ++initialization_attempts_;
      in_flight_ = RetryAction::Initialize;
    } else {
      in_flight_ = RetryAction::Read;
    }
    fresh_read_ = false;
    waiting_ = false;
    return in_flight_;
  }

  // Wrong-kind, duplicate, or unsolicited completion events are rejected.
  bool complete_initialization(bool success, uint32_t now_ms) {
    if (in_flight_ != RetryAction::Initialize) {
      return false;
    }
    in_flight_ = RetryAction::None;
    fresh_read_ = false;
    if (success) {
      initialization_required_ = false;
      consecutive_read_failures_ = 0;
      phase_ = RetryPhase::AwaitingFreshRead;
      // Keep the attempt budget until a fresh read succeeds. Reinitialization
      // followed by failing reads must not create an unlimited recovery loop.
    } else {
      initialization_required_ = true;
      saturating_increment(total_initialization_failures_);
      schedule_after_failure(now_ms);
      phase_ = initialization_attempts_ >= config_.max_initialization_attempts
                   ? RetryPhase::Exhausted
                   : RetryPhase::InitializationRequired;
    }
    return true;
  }

  bool complete_read(bool success, uint32_t now_ms) {
    if (in_flight_ != RetryAction::Read) {
      return false;
    }
    in_flight_ = RetryAction::None;
    fresh_read_ = success;
    if (success) {
      consecutive_read_failures_ = 0;
      initialization_attempts_ = 0;
      phase_ = RetryPhase::Ready;
    } else {
      saturating_increment(consecutive_read_failures_);
      saturating_increment(total_read_failures_);
      schedule_after_failure(now_ms);
      if (consecutive_read_failures_ >= config_.read_failure_threshold) {
        initialization_required_ = true;
        phase_ = initialization_attempts_ >= config_.max_initialization_attempts
                     ? RetryPhase::Exhausted
                     : RetryPhase::InitializationRequired;
      } else {
        phase_ = RetryPhase::AwaitingFreshRead;
      }
    }
    return true;
  }

  RetryPhase phase() const { return phase_; }
  RetryAction in_flight() const { return in_flight_; }
  bool initialization_required() const { return initialization_required_; }
  bool has_fresh_read() const { return fresh_read_; }
  bool waiting_after_failure() const { return waiting_; }
  uint32_t consecutive_read_failures() const {
    return consecutive_read_failures_;
  }
  uint32_t initialization_attempts() const { return initialization_attempts_; }
  uint32_t total_read_failures() const { return total_read_failures_; }
  uint32_t total_initialization_failures() const {
    return total_initialization_failures_;
  }

 private:
  static void saturating_increment(uint32_t& value) {
    if (value != UINT32_MAX) {
      ++value;
    }
  }

  void schedule_after_failure(uint32_t now_ms) {
    last_failure_ms_ = now_ms;
    waiting_ = true;
  }

  RetryPolicyConfig config_;
  RetryPhase phase_;
  RetryAction in_flight_;
  bool initialization_required_;
  bool fresh_read_;
  bool waiting_;
  uint32_t last_failure_ms_;
  uint32_t consecutive_read_failures_;
  uint32_t initialization_attempts_;
  uint32_t total_read_failures_;
  uint32_t total_initialization_failures_;
};

}  // namespace tactile

#endif  // TACTILE_SENSOR_RETRY_POLICY_H
