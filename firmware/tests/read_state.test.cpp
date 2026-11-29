#include "../common/sensor_read_state.h"

#include <stdio.h>
#include <stdlib.h>

#define CHECK(condition)                                                   \
  do {                                                                     \
    if (!(condition)) {                                                    \
      fprintf(stderr, "FAILED line %d: %s\n", __LINE__, #condition);         \
      exit(1);                                                             \
    }                                                                      \
  } while (false)

using namespace tactile;

static bool same(const RawValues& left, const RawValues& right) {
  return left.dx == right.dx && left.dy == right.dy &&
         left.frame_avg == right.frame_avg && left.shutter == right.shutter &&
         left.iqa == right.iqa;
}

static void unmeasuredAndInitialFailure() {
  ChannelReadState channel;
  const RawValues marker = {17, -9, 12, 34, 56};
  RawValues output = marker;
  uint32_t time = 123;
  CHECK(channel.state() == ReadState::NotMeasured);
  CHECK(channel.failureReason() == ReadFailure::None);
  CHECK(!channel.currentRaw(output) && same(output, marker));
  CHECK(!channel.lastSuccessfulRaw(output) && same(output, marker));
  CHECK(!channel.lastAttemptMs(time) && time == 123);
  CHECK(!channel.lastSuccessMs(time) && time == 123);
  CHECK(channel.statistics().successes == 0);
  CHECK(channel.statistics().failures == 0);
  CHECK(channel.statistics().consecutive_failures == 0);

  channel.record(ReadResult::failure(ReadFailure::MuxSelection), 0);
  CHECK(channel.state() == ReadState::Failure);
  CHECK(channel.failureReason() == ReadFailure::MuxSelection);
  CHECK(!channel.currentRaw(output) && same(output, marker));
  CHECK(!channel.lastSuccessfulRaw(output) && same(output, marker));
  CHECK(channel.lastAttemptMs(time) && time == 0);
  CHECK(!channel.lastSuccessMs(time));
  CHECK(channel.statistics().successes == 0);
  CHECK(channel.statistics().failures == 1);
  CHECK(channel.statistics().consecutive_failures == 1);
}

static void successfulZeroAndSentinelCollision() {
  ChannelReadState channel;
  RawValues output = {};
  uint32_t time = 1;
  const RawValues zero = {0, 0, 7, 8, 9};
  channel.record(ReadResult::success(zero), 0);
  CHECK(channel.state() == ReadState::Success);
  CHECK(channel.currentRaw(output) && same(output, zero));
  CHECK(channel.lastSuccessMs(time) && time == 0);

  const RawValues legacy_failure_tuple = {0, 0, 0, 0, 255};
  const ReadResult success = ReadResult::success(legacy_failure_tuple);
  CHECK(success.ok() && success.failureReason() == ReadFailure::None);
  channel.record(success, 10);
  CHECK(channel.currentRaw(output) && same(output, legacy_failure_tuple));
  CHECK(channel.statistics().successes == 2);
  CHECK(channel.statistics().failures == 0);
}

static void failureRetainsHistoryAndRecoveryResetsStreak() {
  ChannelReadState channel;
  const RawValues previous = {-2048, 2047, 0, 255, 255};
  const RawValues marker = {1, 2, 3, 4, 5};
  RawValues output = marker;
  uint32_t time = 0;
  channel.record(ReadResult::success(previous), UINT32_MAX);
  channel.record(ReadResult::failure(ReadFailure::ActiveModeWrite), 0);
  channel.record(ReadResult::failure(ReadFailure::RegisterRead), 1);
  CHECK(channel.state() == ReadState::Failure);
  CHECK(channel.failureReason() == ReadFailure::RegisterRead);
  CHECK(!channel.currentRaw(output) && same(output, marker));
  CHECK(channel.lastSuccessfulRaw(output) && same(output, previous));
  CHECK(channel.lastSuccessMs(time) && time == UINT32_MAX);
  CHECK(channel.lastAttemptMs(time) && time == 1);
  CHECK(channel.statistics().successes == 1);
  CHECK(channel.statistics().failures == 2);
  CHECK(channel.statistics().consecutive_failures == 2);

  RawValues next = {2047, -2048, 255, 0, 0};
  channel.record(ReadResult::success(next), 2);
  next.dx = 0;  // Caller mutation must not mutate stored measurements.
  CHECK(channel.currentRaw(output) && output.dx == 2047);
  CHECK(channel.lastSuccessfulRaw(output) && output.dx == 2047);
  CHECK(channel.lastSuccessMs(time) && time == 2);
  CHECK(channel.failureReason() == ReadFailure::None);
  CHECK(channel.statistics().successes == 2);
  CHECK(channel.statistics().failures == 2);
  CHECK(channel.statistics().consecutive_failures == 0);
}

static void channelsAndFailureReasonsAreIndependent() {
  ChannelReadState channels[2];
  const RawValues zero = {0, 0, 0, 0, 0};
  channels[0].record(ReadResult::failure(ReadFailure::None), 3);
  CHECK(channels[0].failureReason() == ReadFailure::Unknown);
  CHECK(channels[1].state() == ReadState::NotMeasured);
  channels[1].record(ReadResult::success(zero), 4);
  CHECK(channels[0].statistics().failures == 1);
  CHECK(channels[0].statistics().successes == 0);
  CHECK(channels[1].statistics().failures == 0);
  CHECK(channels[1].statistics().successes == 1);

  RawValues output = zero;
  const ReadResult failure = ReadResult::failure();
  CHECK(!failure.ok() && failure.failureReason() == ReadFailure::Unknown);
  CHECK(!failure.raw(output) && same(output, zero));
  CHECK(detail::incrementSaturated(0) == 1);
  CHECK(detail::incrementSaturated(UINT32_MAX - 1) == UINT32_MAX);
  CHECK(detail::incrementSaturated(UINT32_MAX) == UINT32_MAX);
}

int main() {
  unmeasuredAndInitialFailure();
  successfulZeroAndSentinelCollision();
  failureRetainsHistoryAndRecoveryResetsStreak();
  channelsAndFailureReasonsAreIndependent();
  puts("read_state: 4 scenarios passed");
}
