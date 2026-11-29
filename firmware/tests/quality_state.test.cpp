#include "../common/sensor_quality_state.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(condition)                                                   \
  do {                                                                     \
    if (!(condition)) {                                                    \
      fprintf(stderr, "FAILED line %d: %s\n", __LINE__, #condition);         \
      exit(1);                                                             \
    }                                                                      \
  } while (false)

using namespace tactile;

// Synthetic test-only thresholds. They do not define a physical sensor policy.
static QualityPolicy syntheticPolicy() {
  QualityPolicy policy;
  policy.configured = true;
  policy.identity = {"synthetic-test", "test-v1", "host-test-only"};
  policy.frame_avg.enabled = true;
  policy.frame_avg.direction = QualityDirection::AtLeast;
  policy.frame_avg.minimum = 10;
  policy.shutter.enabled = true;
  policy.shutter.direction = QualityDirection::AtMost;
  policy.shutter.maximum = 20;
  policy.iqa.enabled = true;
  policy.iqa.direction = QualityDirection::BetweenInclusive;
  policy.iqa.minimum = 30;
  policy.iqa.maximum = 40;
  return policy;
}

static void initialNoPolicyAndDisabledAreDistinct() {
  ChannelReadState channel;
  QualityPolicy policy;
  CHECK(QualityDecision().state == QualityState::NotEvaluated);
  CHECK(!policy.configured);
  CHECK(validateQualityPolicy(policy) == QualityPolicyValidity::NotConfigured);
  QualityDecision result = evaluateQuality(channel, policy);
  CHECK(result.state == QualityState::NotEvaluated);
  CHECK(result.read_state == ReadState::NotMeasured);

  const RawValues zero = {0, 0, 0, 0, 0};
  channel.record(ReadResult::success(zero), 0);
  CHECK(evaluateQuality(channel, policy).state == QualityState::NoPolicy);
  policy = syntheticPolicy();
  policy.enabled = false;
  result = evaluateQuality(channel, policy);
  CHECK(result.state == QualityState::Disabled);
  CHECK(result.policy_validity == QualityPolicyValidity::Valid);
  CHECK(result.rejected_fields == 0);
  CHECK(strcmp(result.policy.id, "synthetic-test") == 0);
  CHECK(strcmp(result.policy.version, "test-v1") == 0);
  CHECK(strcmp(result.policy.source, "host-test-only") == 0);
}

static void inclusiveBoundsAndAllFailuresPreserveRaw() {
  ChannelReadState channel;
  const QualityPolicy policy = syntheticPolicy();
  RawValues raw = {-2048, 2047, 10, 20, 30};
  channel.record(ReadResult::success(raw), 1);
  CHECK(evaluateQuality(channel, policy).state == QualityState::Ok);
  raw.iqa = 40;
  channel.record(ReadResult::success(raw), 2);
  CHECK(evaluateQuality(channel, policy).state == QualityState::Ok);
  raw.frame_avg = 9;
  raw.shutter = 21;
  raw.iqa = 29;
  channel.record(ReadResult::success(raw), 3);
  QualityDecision result = evaluateQuality(channel, policy);
  CHECK(result.state == QualityState::Low);
  CHECK(result.rejected_fields ==
        (QualityFrameAverage | QualityShutter | QualityIqa));
  RawValues current = {};
  CHECK(channel.currentRaw(current));
  CHECK(current.dx == raw.dx && current.dy == raw.dy);
  CHECK(current.frame_avg == 9 && current.shutter == 21 && current.iqa == 29);
  CHECK(channel.statistics().successes == 3 && channel.statistics().failures == 0);
  raw = {0, 0, 255, 0, 41};
  channel.record(ReadResult::success(raw), 4);
  result = evaluateQuality(channel, policy);
  CHECK(result.state == QualityState::Low && result.rejected_fields == QualityIqa);
}

static void failedReadsNeverReuseGoodHistory() {
  ChannelReadState channel;
  QualityPolicy policy = syntheticPolicy();
  const RawValues good = {0, 0, 10, 20, 35};
  channel.record(ReadResult::success(good), 10);
  CHECK(evaluateQuality(channel, policy).state == QualityState::Ok);
  channel.record(ReadResult::failure(ReadFailure::RegisterRead), 11);
  CHECK(evaluateQuality(channel, policy).state == QualityState::NotEvaluated);
  CHECK(evaluateQuality(channel, policy).read_state == ReadState::Failure);
  policy.enabled = false;
  CHECK(evaluateQuality(channel, policy).state == QualityState::NotEvaluated);
  policy.configured = false;
  CHECK(evaluateQuality(channel, policy).state == QualityState::NotEvaluated);
  RawValues retained = {};
  CHECK(channel.lastSuccessfulRaw(retained) && retained.iqa == 35);
  CHECK(!channel.currentRaw(retained));
  channel.record(ReadResult::success(good), 12);
  policy = syntheticPolicy();
  CHECK(evaluateQuality(channel, policy).state == QualityState::Ok);
}

static void malformedPolicyCannotPass() {
  ChannelReadState channel;
  const RawValues raw = {0, 0, 10, 20, 35};
  channel.record(ReadResult::success(raw), 1);
  QualityPolicy policy = syntheticPolicy();
  policy.identity.source = " \t\n";
  CHECK(validateQualityPolicy(policy) == QualityPolicyValidity::MissingIdentity);
  CHECK(evaluateQuality(channel, policy).state == QualityState::InvalidPolicy);
  policy = syntheticPolicy();
  policy.identity.version = 0;
  CHECK(validateQualityPolicy(policy) == QualityPolicyValidity::MissingIdentity);
  policy = syntheticPolicy();
  policy.frame_avg.enabled = policy.shutter.enabled = policy.iqa.enabled = false;
  CHECK(validateQualityPolicy(policy) == QualityPolicyValidity::NoEnabledRules);
  CHECK(evaluateQuality(channel, policy).state == QualityState::InvalidPolicy);
  policy = syntheticPolicy();
  policy.iqa.minimum = 41;
  CHECK(validateQualityPolicy(policy) == QualityPolicyValidity::InvalidRule);
  policy.iqa.minimum = 256;
  CHECK(validateQualityPolicy(policy) == QualityPolicyValidity::InvalidRule);
  policy = syntheticPolicy();
  policy.shutter.maximum = 256;
  CHECK(evaluateQuality(channel, policy).state == QualityState::InvalidPolicy);
  policy = syntheticPolicy();
  policy.frame_avg.direction = static_cast<QualityDirection>(255);
  CHECK(evaluateQuality(channel, policy).state == QualityState::InvalidPolicy);
  policy.enabled = false;
  CHECK(evaluateQuality(channel, policy).state == QualityState::InvalidPolicy);
}

static void disabledFieldsAndExtremeBounds() {
  ChannelReadState channel;
  QualityPolicy policy = syntheticPolicy();
  policy.frame_avg.enabled = policy.shutter.enabled = false;
  policy.iqa.minimum = 0;
  policy.iqa.maximum = 255;
  const RawValues legacy_tuple = {0, 0, 0, 0, 255};
  channel.record(ReadResult::success(legacy_tuple), 0);
  CHECK(evaluateQuality(channel, policy).state == QualityState::Ok);
  policy.iqa.direction = QualityDirection::AtLeast;
  policy.iqa.minimum = 255;
  CHECK(evaluateQuality(channel, policy).state == QualityState::Ok);
  policy.iqa.direction = QualityDirection::AtMost;
  policy.iqa.maximum = 0;
  CHECK(evaluateQuality(channel, policy).state == QualityState::Low);
  const RawValues zero = {0, 0, 0, 0, 0};
  channel.record(ReadResult::success(zero), 1);
  CHECK(evaluateQuality(channel, policy).state == QualityState::Ok);
}

int main() {
  initialNoPolicyAndDisabledAreDistinct();
  inclusiveBoundsAndAllFailuresPreserveRaw();
  failedReadsNeverReuseGoodHistory();
  malformedPolicyCannotPass();
  disabledFieldsAndExtremeBounds();
  puts("quality_state: 5 scenarios passed (synthetic test-only policy)");
}
