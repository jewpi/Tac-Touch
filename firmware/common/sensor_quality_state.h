#ifndef TACTILE_SENSOR_QUALITY_STATE_H
#define TACTILE_SENSOR_QUALITY_STATE_H

#include "sensor_read_state.h"

namespace tactile {

enum class QualityState : uint8_t {
  NotEvaluated,
  NoPolicy,
  Disabled,
  Ok,
  Low,
  InvalidPolicy
};

enum class QualityDirection : uint8_t { AtLeast, AtMost, BetweenInclusive };

struct QualityRule {
  bool enabled;
  QualityDirection direction;
  uint16_t minimum;
  uint16_t maximum;

  QualityRule()
      : enabled(false),
        direction(QualityDirection::AtLeast),
        minimum(0),
        maximum(255) {}
};

// Borrowed, immutable null-terminated metadata. It must outlive all decisions.
struct QualityPolicyIdentity {
  const char* id;
  const char* version;
  const char* source;
};

struct QualityPolicy {
  bool configured;
  bool enabled;
  QualityPolicyIdentity identity;
  QualityRule frame_avg;
  QualityRule shutter;
  QualityRule iqa;

  // No sensor threshold is selected by default.
  QualityPolicy() : configured(false), enabled(true), identity(),
                    frame_avg(), shutter(), iqa() {}
};

enum class QualityPolicyValidity : uint8_t {
  NotConfigured,
  Valid,
  MissingIdentity,
  NoEnabledRules,
  InvalidRule
};

enum QualityField : uint8_t {
  QualityFrameAverage = 1,
  QualityShutter = 2,
  QualityIqa = 4
};

namespace detail {
inline bool hasQualityText(const char* text) {
  if (text == 0) return false;
  for (; *text != '\0'; ++text) {
    if (*text != ' ' && *text != '\t' && *text != '\r' && *text != '\n' &&
        *text != '\f' && *text != '\v') return true;
  }
  return false;
}

inline bool validQualityRule(const QualityRule& rule) {
  if (!rule.enabled) return true;
  if (rule.minimum > 255 || rule.maximum > 255) return false;
  switch (rule.direction) {
    case QualityDirection::AtLeast:
    case QualityDirection::AtMost:
      return true;
    case QualityDirection::BetweenInclusive:
      return rule.minimum <= rule.maximum;
  }
  return false;
}

inline bool acceptsQualityValue(const QualityRule& rule, uint8_t value) {
  if (!rule.enabled) return true;
  switch (rule.direction) {
    case QualityDirection::AtLeast:
      return value >= rule.minimum;
    case QualityDirection::AtMost:
      return value <= rule.maximum;
    case QualityDirection::BetweenInclusive:
      return value >= rule.minimum && value <= rule.maximum;
  }
  return false;
}
}  // namespace detail

inline QualityPolicyValidity validateQualityPolicy(const QualityPolicy& policy) {
  if (!policy.configured) return QualityPolicyValidity::NotConfigured;
  if (!detail::hasQualityText(policy.identity.id) ||
      !detail::hasQualityText(policy.identity.version) ||
      !detail::hasQualityText(policy.identity.source)) {
    return QualityPolicyValidity::MissingIdentity;
  }
  if (!detail::validQualityRule(policy.frame_avg) ||
      !detail::validQualityRule(policy.shutter) ||
      !detail::validQualityRule(policy.iqa)) {
    return QualityPolicyValidity::InvalidRule;
  }
  if (!policy.frame_avg.enabled && !policy.shutter.enabled && !policy.iqa.enabled) {
    return QualityPolicyValidity::NoEnabledRules;
  }
  return QualityPolicyValidity::Valid;
}

struct QualityDecision {
  QualityState state;
  ReadState read_state;
  QualityPolicyValidity policy_validity;
  QualityPolicyIdentity policy;
  uint8_t rejected_fields;

  QualityDecision()
      : state(QualityState::NotEvaluated),
        read_state(ReadState::NotMeasured),
        policy_validity(QualityPolicyValidity::NotConfigured),
        policy(),
        rejected_fields(0) {}
};

inline QualityDecision evaluateQuality(const ChannelReadState& channel,
                                       const QualityPolicy& policy) {
  QualityDecision decision;
  decision.read_state = channel.state();
  decision.policy_validity = validateQualityPolicy(policy);
  decision.policy = policy.identity;

  RawValues current;
  // Never evaluate retained history as if it were the current measurement.
  if (!channel.currentRaw(current)) return decision;
  if (decision.policy_validity == QualityPolicyValidity::NotConfigured) {
    decision.state = QualityState::NoPolicy;
    return decision;
  }
  if (decision.policy_validity != QualityPolicyValidity::Valid) {
    decision.state = QualityState::InvalidPolicy;
    return decision;
  }
  if (!policy.enabled) {
    decision.state = QualityState::Disabled;
    return decision;
  }

  if (!detail::acceptsQualityValue(policy.frame_avg, current.frame_avg)) {
    decision.rejected_fields |= QualityFrameAverage;
  }
  if (!detail::acceptsQualityValue(policy.shutter, current.shutter)) {
    decision.rejected_fields |= QualityShutter;
  }
  if (!detail::acceptsQualityValue(policy.iqa, current.iqa)) {
    decision.rejected_fields |= QualityIqa;
  }
  decision.state = decision.rejected_fields == 0 ? QualityState::Ok
                                                : QualityState::Low;
  return decision;
}

}  // namespace tactile

#endif
