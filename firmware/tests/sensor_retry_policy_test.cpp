#include "../common/sensor_retry_policy.h"

#include <cstdlib>
#include <iostream>

using tactile::RetryAction;
using tactile::RetryPhase;
using tactile::RetryPolicyConfig;
using tactile::SensorRetryPolicy;

namespace {
int checks = 0;

void check(bool condition, const char* label) {
  ++checks;
  if (!condition) {
    std::cerr << "FAIL: " << label << '\n';
    std::exit(1);
  }
}

void initialize(SensorRetryPolicy& channel, uint32_t now) {
  check(channel.begin_action(now) == RetryAction::Initialize, "claim init");
  check(channel.complete_initialization(true, now), "complete init");
  check(!channel.has_fresh_read(), "init is not a fresh sample");
}

void read(SensorRetryPolicy& channel, bool success, uint32_t now) {
  check(channel.begin_action(now) == RetryAction::Read, "claim read");
  check(!channel.has_fresh_read(), "pending read invalidates prior sample");
  check(channel.complete_read(success, now), "complete read");
}

void invalid_settings() {
  const RetryPolicyConfig invalid[] = {
      {0, 10, 2}, {1, 0, 2}, {1, UINT32_C(0x80000000), 2}, {1, 10, 0}};
  for (const RetryPolicyConfig& config : invalid) {
    SensorRetryPolicy channel(config);
    check(channel.phase() == RetryPhase::InvalidConfiguration, "invalid config");
    check(channel.begin_action(0) == RetryAction::None, "invalid cannot act");
    check(!channel.complete_read(true, 0), "invalid ignores read success");
  }
  check(tactile::is_valid_retry_config({1, UINT32_C(0x7fffffff), 1}),
        "maximum supported interval");
}

void initialization_failure_and_budget() {
  SensorRetryPolicy channel({2, 10, 2});  // Synthetic host-test settings only.
  check(channel.initialization_required(), "starts needing init");
  check(!channel.complete_read(true, 0), "unrequested read cannot clear init");
  check(channel.begin_action(0) == RetryAction::Initialize, "initial init");
  check(channel.begin_action(100) == RetryAction::None, "single in-flight action");
  check(!channel.complete_read(true, 0), "read success cannot finish init");
  check(channel.complete_initialization(false, 5), "initial init failure");
  check(channel.initialization_required(), "init failure persists");
  for (uint32_t now = 5; now < 15; ++now) {
    check(channel.begin_action(now) == RetryAction::None, "no busy retry");
  }
  check(channel.begin_action(15) == RetryAction::Initialize, "exact retry boundary");
  check(channel.complete_initialization(false, 15), "second init failure");
  check(channel.phase() == RetryPhase::Exhausted, "budget exhausted");
  check(channel.total_initialization_failures() == 2, "initialization history");
  check(channel.begin_action(UINT32_MAX) == RetryAction::None, "exhaustion latches");
  check(!channel.complete_initialization(true, 16), "unsolicited success rejected");
  channel.reset_session();
  check(channel.initialization_attempts() == 0, "explicit session resets budget");
  initialize(channel, 20);
  check(channel.phase() == RetryPhase::AwaitingFreshRead, "init needs fresh read");
  read(channel, true, 21);
  check(channel.phase() == RetryPhase::Ready, "fresh read completes recovery");
  check(channel.has_fresh_read(), "fresh sample marked");
  check(channel.initialization_attempts() == 0, "fresh read replenishes budget");
  check(!channel.complete_read(false, 22), "duplicate completion ignored");
}

void transient_and_repeated_failures() {
  SensorRetryPolicy channel({2, 10, 3});
  initialize(channel, 0);
  read(channel, true, 1);
  read(channel, false, 2);
  check(!channel.has_fresh_read(), "failure does not reuse good sample");
  check(!channel.initialization_required(), "single failure below threshold");
  check(channel.begin_action(11) == RetryAction::None, "read backoff before boundary");
  read(channel, true, 12);
  check(channel.consecutive_read_failures() == 0, "success resets failure streak");
  read(channel, false, 13);
  read(channel, false, 23);
  check(channel.initialization_required(), "threshold requires initialization");
  check(channel.consecutive_read_failures() == 2, "failure streak reaches threshold");
  check(channel.total_read_failures() == 3, "history survives transient recovery");
  check(!channel.complete_read(true, 24), "read cannot bypass required init");
  check(channel.initialization_required(), "required init is latched");
  check(channel.begin_action(32) == RetryAction::None, "init respects backoff");
  initialize(channel, 33);
  check(!channel.has_fresh_read(), "old sample not restored by init");
  read(channel, true, 34);
  check(channel.has_fresh_read(), "new read after init restores freshness");
  check(channel.total_read_failures() == 3, "history remains after recovery");
}

void no_endless_successful_init_failed_read_loop() {
  SensorRetryPolicy channel({1, 10, 2});
  initialize(channel, 0);
  read(channel, false, 1);
  initialize(channel, 11);
  read(channel, false, 12);
  check(channel.phase() == RetryPhase::Exhausted,
        "fresh-read failure does not reset initialization budget");
  check(channel.initialization_required(), "exhausted still needs init");
  check(channel.begin_action(1000) == RetryAction::None, "no endless recovery loop");
}

void wrapping_clock_and_channel_independence() {
  SensorRetryPolicy failed({2, 10, 3});
  SensorRetryPolicy healthy({2, 10, 3});
  const uint32_t failed_at = UINT32_MAX - 5;
  check(failed.begin_action(failed_at) == RetryAction::Initialize, "init before wrap");
  check(failed.complete_initialization(false, failed_at), "failure before wrap");
  check(failed.begin_action(3) == RetryAction::None, "wrap elapsed nine");
  initialize(healthy, 0);
  read(healthy, true, 1);
  check(healthy.has_fresh_read(), "another channel continues");
  initialize(failed, 4);
  read(failed, true, 5);
  check(failed.has_fresh_read(), "wrap elapsed ten allows retry");
  read(healthy, false, 6);
  check(failed.total_read_failures() == 0, "channel histories independent");
  check(healthy.total_read_failures() == 1, "other channel failure recorded");
  check(failed.total_initialization_failures() == 1, "init history survives wrap");
}
}  // namespace

int main() {
  invalid_settings();
  initialization_failure_and_budget();
  transient_and_repeated_failures();
  no_endless_successful_init_failed_read_loop();
  wrapping_clock_and_channel_independence();
  std::cout << "PASS: " << checks << " retry-policy checks (synthetic host inputs)\n";
  return 0;
}
