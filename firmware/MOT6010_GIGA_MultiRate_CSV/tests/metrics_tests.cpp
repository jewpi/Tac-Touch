#include <cstdint>
#ifndef MOT_READOUT_INTERVAL_US
#define MOT_READOUT_INTERVAL_US 10000UL
#endif
#include "../ScanMetrics.h"
#include <functional>
#include <iostream>
#include <stdexcept>

static unsigned cases = 0;
static void check(bool condition, const char* message) {
  if (!condition) throw std::runtime_error(message);
}
static void test(const char* name, const std::function<void()>& body) {
  body();
  ++cases;
  std::cout << "PASS " << name << '\n';
}

int main() {
  try {
    test("100 scans and 90 complete scans in one actual second", [] {
      ScanMetrics metrics;
      metrics.begin(12345);
      for (unsigned i=0;i<100;++i) metrics.record(8000, i<90);
      const ScanSnapshot value = metrics.snapshot(1012345);
      check(value.elapsedUs==1000000 && value.scans==100 && value.completeScans==90,
            "wrong reporting window or scan counts");
      check(value.scanHzX10==1000 && value.completeHzX10==900,
            "reported rates are not actual window rates");
      check(value.averageUs==8000 && value.maxUs==8000 && value.overruns==0,
            "wrong duration statistics");
    });
    test("strict duration overrun and skipped target slots are distinct", [] {
      ScanMetrics metrics;
      metrics.begin(0);
      metrics.record(MOT_READOUT_INTERVAL_US-1, true);
      metrics.record(MOT_READOUT_INTERVAL_US, true);
      metrics.record(MOT_READOUT_INTERVAL_US+1, false);
      metrics.missed(2); metrics.missed(3);
      const ScanSnapshot value=metrics.snapshot(1000000);
      check(value.overruns==1 && value.missedSlots==5,
            "overrun boundary or missed slot accumulation wrong");
      check(value.averageUs==MOT_READOUT_INTERVAL_US &&
                value.maxUs==MOT_READOUT_INTERVAL_US+1,
            "duration statistics lost the longest scan");
    });
    test("non-second window is used instead of assuming one second", [] {
      ScanMetrics metrics;
      metrics.begin(800);
      for (unsigned i=0;i<50;++i) metrics.record(5000,true);
      const ScanSnapshot value=metrics.snapshot(1250800);
      check(value.scanHzX10==400 && value.completeHzX10==400,
            "rate ignored elapsed wall-clock time");
    });
    test("micros rollover preserves elapsed window", [] {
      ScanMetrics metrics;
      const uint32_t start=UINT32_MAX-99999U;
      metrics.begin(start);
      for (unsigned i=0;i<100;++i) metrics.record(7500,true);
      const ScanSnapshot value=metrics.snapshot(static_cast<uint32_t>(start+1000000U));
      check(value.elapsedUs==1000000 && value.scanHzX10==1000,
            "micros rollover corrupted rate");
    });
    test("empty and zero-duration windows do not divide by zero", [] {
      ScanMetrics metrics;
      metrics.begin(200);
      auto value=metrics.snapshot(200);
      check(value.elapsedUs==0 && value.scans==0 && value.averageUs==0 &&
                value.scanHzX10==0 && value.completeHzX10==0,
            "empty report has fabricated rate or duration");
      metrics.record(123,true);
      value=metrics.snapshot(200);
      check(value.averageUs==123 && value.scanHzX10==0 && value.completeHzX10==0,
            "zero-duration report divided by zero");
    });
    test("duration sum uses 64-bit arithmetic", [] {
      ScanMetrics metrics;
      metrics.begin(0);
      for (unsigned i=0;i<6;++i) metrics.record(1000000000U,true);
      const ScanSnapshot value=metrics.snapshot(2000000000U);
      check(value.averageUs==1000000000U && value.maxUs==1000000000U,
            "duration sum overflowed at 32 bits");
      check(value.overruns==6, "long scan overruns were lost");
    });
    test("next window resets counters and retains report start timestamp", [] {
      ScanMetrics metrics;
      metrics.begin(0);
      metrics.record(9000,false); metrics.missed(4);
      const uint32_t beforePrint=1000000;
      metrics.nextWindow(beforePrint);
      // Simulate 200 ms spent printing; only 80 scans fit before next report.
      for (unsigned i=0;i<80;++i) metrics.record(6000,true);
      const ScanSnapshot value=metrics.snapshot(2000000);
      check(value.elapsedUs==1000000 && value.scanHzX10==800,
            "printing time was excluded from achieved rate");
      check(value.scans==80 && value.completeScans==80 && value.averageUs==6000 &&
                value.overruns==0 && value.missedSlots==0,
            "previous window statistics leaked into next window");
    });
    test("tenths Hz round to nearest and never truncate an overflowing product", [] {
      ScanMetrics metrics;
      metrics.begin(0); metrics.record(1,true);
      check(metrics.snapshot(3000000).scanHzX10==3,"fractional Hz rounding wrong");
      // Multiplication would exceed 32 bits even though the result fits easily.
      metrics.begin(0);
      for (unsigned i=0;i<1000;++i) metrics.record(1,true);
      check(metrics.snapshot(1000000).scanHzX10==10000,
            "rate numerator overflowed at 32 bits");
    });
    test("snapshot is read-only and can be queried repeatedly", [] {
      ScanMetrics metrics;
      metrics.begin(0); metrics.record(4321,true); metrics.missed(2);
      const auto first=metrics.snapshot(1000000);
      const auto second=metrics.snapshot(2000000);
      check(first.scans==1 && second.scans==1 && second.missedSlots==2 &&
                first.scanHzX10==10 && second.scanHzX10==5,
            "snapshot changed counters");
    });
    std::cout << cases << " scan-metrics scenarios passed\n";
    return 0;
  } catch (const std::exception& error) {
    std::cerr << "FAIL: " << error.what() << '\n';
    return 1;
  }
}
