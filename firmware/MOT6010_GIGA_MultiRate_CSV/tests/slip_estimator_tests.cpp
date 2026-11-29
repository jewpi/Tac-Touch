// SlipEstimator and the Motion v1 slip selection columns (S15P31C105-331).
// Build with -DMOT_SLIP_COLUMNS=1 and the default Motion profile.
#include "Arduino.h"
#include "MockI2C.h"
#include "MockTx.h"
#include <algorithm>
#include <functional>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>
#define MOT_I2C_BACKEND MockI2C
#define MOT_TX_BACKEND MockTx
#include "../AutoSelectApp.h"

#if !MOT_SLIP_COLUMNS || !MOT_MOTION_FULL
#error "Build slip_estimator_tests.cpp with -DMOT_SLIP_COLUMNS=1 and the Motion profile."
#endif

namespace {
unsigned cases = 0;

void require(bool ok, const char* message) {
  if (!ok) throw std::runtime_error(message);
}

void test(const char* name, const std::function<void()>& body) {
  fakeUs = 0; busLow = false; digitalReadHook = nullptr; serialTextHook = nullptr;
  pinModes.clear(); Serial = MockSerial{}; mockTx = MockTxState{};
  body();
  ++cases;
  std::cout << "PASS " << name << '\n';
}

// --- Pure estimator helpers ------------------------------------------------
AcquisitionFrame scan(uint32_t ms) {
  AcquisitionFrame frame;
  frame.scanStartMs = ms;
  frame.completedAtMs = ms;
  frame.busAvailable = true;
  return frame;
}

void read(AcquisitionFrame& frame, uint8_t ch, int16_t dx, int16_t dy, uint32_t atUs) {
  AcquiredChannel& channel = frame.channel[ch];
  channel.admitted = true;
  channel.motion.valid = true;
  channel.motion.motion = dx || dy;
  channel.motion.dx = dx;
  channel.motion.dy = dy;
  channel.motion.atUs = atUs;
}

// One scan every 10 ms; every listed channel reads (dx, dy).
const SlipScore::Result& feed(SlipEstimator& estimator, uint32_t ms, std::initializer_list<uint8_t> channels,
                              int16_t dx, int16_t dy) {
  AcquisitionFrame frame = scan(ms);
  for (uint8_t ch : channels) read(frame, ch, dx, dy, ms * 1000U);
  estimator.update(frame);
  return estimator.result();
}

const SlipScore::Tip& left(const SlipEstimator& estimator) { return estimator.result().tip[0]; }
const SlipScore::Tip& right(const SlipEstimator& estimator) { return estimator.result().tip[1]; }

// --- Wire helpers ------------------------------------------------------------
std::vector<std::string> split(std::string text) {
  if (!text.empty() && text.back() == '\n') text.pop_back();
  std::vector<std::string> cells;
  size_t begin = 0;
  for (size_t comma; (comma = text.find(',', begin)) != std::string::npos; begin = comma + 1)
    cells.push_back(text.substr(begin, comma - begin));
  cells.push_back(text.substr(begin));
  return cells;
}

std::vector<std::string> rows(const std::string& bytes) {
  std::vector<std::string> result;
  for (size_t begin = 0, end; (end = bytes.find('\n', begin)) != std::string::npos; begin = end + 1)
    if (end != begin) result.push_back(bytes.substr(begin, end - begin));
  return result;
}

bool dataRow(const std::string& line) { return !line.empty() && line[0] >= '0' && line[0] <= '9'; }

size_t column(const std::vector<std::string>& header, const char* name) {
  const auto it = std::find(header.begin(), header.end(), name);
  require(it != header.end(), "slip column missing from the header");
  return static_cast<size_t>(it - header.begin());
}

std::string formatted(const SlipScore::Result& slip) {
  CsvFrame frame;
  frame.timeMs = 7;
  frame.frameSeq = 9;
  for (CsvChannel& channel : frame.channel) channel.status = CsvStatus::EXCLUDED;
  frame.slip = slip;
  char buffer[MOT_TX_DATA_LINE_BYTES];
  require(MotionProtocol::formatFrame(frame, buffer, sizeof(buffer)) > 0, "row not formatted");
  return buffer;
}

std::string scoreText(uint16_t milli) {
  char text[8];
  snprintf(text, sizeof(text), "%u.%03u", static_cast<unsigned>(milli / 1000U), static_cast<unsigned>(milli % 1000U));
  return text;
}

int packed(int value) { return static_cast<int>(static_cast<unsigned>(value) & 0xFFFU); }

void constantMotion(AutoSelectApp& app, int dx, int dy) {
  app.bus.hardware.sensorValueHook = [=](int ch, uint8_t reg) {
    if (reg == 0x02) return 0x80;
    if (reg == 0x12) return ((packed(dx) >> 8) << 4) | (packed(dy) >> 8);
    if (reg == 0x03) return packed(dx) & 255;
    if (reg == 0x04) return packed(dy) & 255;
    return reg == 0x17 ? 40 + ch : reg == 0x14 ? 17 + ch : reg == 0x13 ? 90 + ch : 0;
  };
}

void pump(AutoSelectApp& app, unsigned count, unsigned stepUs = 1000) {
  for (unsigned i = 0; i < count; ++i) {
    fakeUs += stepUs;
    app.poll();
  }
}

std::vector<std::vector<std::string>> streamRows(AutoSelectApp& app, std::vector<std::string>& header) {
  mockTx.input += "START\nHEADER\n";
  pump(app, 2000);
  const auto lines = rows(mockTx.bytes);
  const auto identity = std::find_if(lines.begin(), lines.end(), [](const std::string& line) {
    return line.rfind("#MOTION ", 0) == 0;
  });
  require(identity != lines.end() && identity + 1 != lines.end(), "Motion identity/header pair missing");
  header = split(*(identity + 1));
  std::vector<std::vector<std::string>> data;
  for (auto it = identity + 2; it != lines.end(); ++it)
    if (dataRow(*it)) data.push_back(split(*it));
  require(data.size() > 50, "too few Motion rows");
  return data;
}
}  // namespace

int main() {
  try {
    test("speed is |(dx,dy)| per second without floating point and without overflow", [] {
      require(SlipScore::speedCps(3, 4, 10000) == 500, "3-4-5 over 10 ms must be 500 counts/s");
      require(SlipScore::speedCps(0, 0, 10000) == 0, "zero motion is a measured zero");
      require(SlipScore::speedCps(-3, 4, 10000) == 500, "speed ignores direction");
      require(SlipScore::speedCps(1, 0, 0) == 0, "zero interval yields no speed");
      require(SlipScore::speedCps(-2048, -2048, 1) == 2896250000UL, "full-range delta over 1 us must not overflow");
      require(SlipScore::isqrt32(0x7FFFFFFFU) == 46340U, "integer square root boundary");
    });

    test("score maps the window average from floor to ceiling onto 0..1000", [] {
      require(SlipScore::scoreMilli(0) == 0 && SlipScore::scoreMilli(MOT_SLIP_FLOOR_CPS) == 0, "floor must score 0");
      require(SlipScore::scoreMilli(MOT_SLIP_CEILING_CPS) == 1000, "ceiling must score 1000");
      require(SlipScore::scoreMilli(UINT32_MAX) == 1000, "speeds above the ceiling are clipped");
      require(SlipScore::scoreMilli((MOT_SLIP_FLOOR_CPS + MOT_SLIP_CEILING_CPS) / 2) == 500, "midpoint must score 500");
      require(SlipScore::scoreMilli(500) == 107, "500 counts/s must score 107 (300/2800, rounded)");
    });

    test("defaults keep one 0.3 s window of 100 Hz scans with margin", [] {
      require(MOT_SLIP_WINDOW_MS == 300UL && MOT_SLIP_FLOOR_CPS == 200UL && MOT_SLIP_CEILING_CPS == 3000UL,
              "algo_rev 1 defaults changed without a revision");
      require(MOT_SLIP_HISTORY == 32UL, "300 ms at 10 ms scans needs 30 entries plus margin");
    });

    test("the first read pairs nothing; the next read gives the tip speed and score", [] {
      SlipEstimator estimator;
      feed(estimator, 1000, {0}, 3, 4);
      require(!left(estimator).computed && left(estimator).channels == 0, "first read has no interval");
      feed(estimator, 1010, {0}, 3, 4);
      require(left(estimator).computed && left(estimator).channels == 1, "paired read must compute the tip");
      require(left(estimator).averageCps == 500 && left(estimator).scoreMilli == 107, "speed/score mismatch");
      require(!right(estimator).computed && right(estimator).channels == 0, "right tip received no channel");
    });

    test("each tip takes its fastest channel; masks keep the tips apart", [] {
      SlipEstimator estimator;
      AcquisitionFrame first = scan(0), second = scan(10);
      read(first, 0, 0, 0, 0); read(first, 1, 0, 0, 0); read(first, 4, 0, 0, 0);
      read(second, 0, 3, 4, 10000); read(second, 1, 6, 8, 10000); read(second, 4, 0, 0, 10000);
      estimator.update(first); estimator.update(second);
      require(left(estimator).channels == 2 && left(estimator).averageCps == 1000, "left must use its fastest channel");
      require(right(estimator).channels == 1 && right(estimator).computed && right(estimator).averageCps == 0,
              "a resting right tip is a computed zero");
      require(right(estimator).scoreMilli == 0, "resting tip must score 0");
    });

    test("an unusable scan, a blocked bus or a long gap restarts the pair", [] {
      SlipEstimator estimator;
      feed(estimator, 0, {0}, 3, 4);
      feed(estimator, 10, {}, 0, 0);  // ch0 not usable in this scan
      feed(estimator, 20, {0}, 3, 4);
      require(left(estimator).channels == 0, "read after an unusable scan spans an unknown interval");
      feed(estimator, 30, {0}, 3, 4);
      require(left(estimator).channels == 1, "the following read pairs again");

      AcquisitionFrame blocked = scan(40);
      read(blocked, 0, 3, 4, 40000);
      blocked.busAvailable = false;
      estimator.update(blocked);
      feed(estimator, 50, {0}, 3, 4);
      require(left(estimator).channels == 0, "a blocked bus breaks the pair");

      AcquisitionFrame late = scan(60);
      read(late, 0, 3, 4, 50000 + MOT_SLIP_MAX_INTERVAL_US + 1U);
      estimator.update(late);
      require(left(estimator).channels == 0, "a gap above MOT_SLIP_MAX_INTERVAL_US is not paired");
    });

    test("the window dilutes a one-scan spike and follows a steady slip", [] {
      SlipEstimator estimator;
      feed(estimator, 0, {4}, 0, 0);
      for (uint32_t ms = 10; ms <= 290; ms += 10) feed(estimator, ms, {4}, 0, 0);
      feed(estimator, 300, {4}, 30, 0);  // one 3000 counts/s spike among 29 resting scans
      require(right(estimator).averageCps == 100 && right(estimator).scoreMilli == 0, "spike must be diluted");

      SlipEstimator steady;
      feed(steady, 0, {4}, 0, 0);
      for (uint32_t ms = 10; ms <= 400; ms += 10) feed(steady, ms, {4}, 16, 0);
      require(right(steady).averageCps == 1600 && right(steady).scoreMilli == 500, "steady 1600 counts/s scores 0.5");
    });

    test("a tip stays computed for one window after its last speed, then becomes blank", [] {
      SlipEstimator estimator;
      feed(estimator, 0, {0}, 0, 0);
      feed(estimator, 10, {0}, 3, 4);
      feed(estimator, 300, {}, 0, 0);
      require(left(estimator).computed && left(estimator).channels == 0, "window still holds the speed");
      feed(estimator, 310, {}, 0, 0);
      require(!left(estimator).computed, "no speed in the last window means not computed");
    });

    test("resetChannel restarts that channel and clears its tip window", [] {
      SlipEstimator estimator;
      feed(estimator, 0, {0, 1}, 3, 4);
      feed(estimator, 10, {0, 1}, 3, 4);
      estimator.resetChannel(0);
      feed(estimator, 20, {0, 1}, 3, 4);
      require(left(estimator).channels == 1, "only ch1 keeps its pair after resetChannel(0)");
      require(left(estimator).computed && left(estimator).averageCps == 500, "window restarts from ch1's new speed");
      estimator.resetChannel(MOT_CHANNEL_COUNT);  // out of range is ignored
      require(left(estimator).channels == 1, "out-of-range resetChannel must not change anything");
    });

    test("a fast channel's maximum leaves the tip score when that channel is reinitialized", [] {
      SlipEstimator estimator;
      AcquisitionFrame first = scan(0), second = scan(10);
      read(first, 0, 0, 0, 0); read(first, 1, 0, 0, 0);
      read(second, 0, 60, 0, 10000); read(second, 1, 0, 0, 10000);  // ch0 6000 counts/s, ch1 resting
      estimator.update(first); estimator.update(second);
      require(left(estimator).scoreMilli == 1000, "ch0 drives the left score to 1");
      estimator.resetChannel(0);
      feed(estimator, 20, {1}, 0, 0);  // only the resting ch1 is read after ch0's recovery starts
      require(left(estimator).channels == 1 && left(estimator).computed, "ch1 still computes the tip");
      require(left(estimator).averageCps == 0 && left(estimator).scoreMilli == 0,
              "the reinitialized channel's earlier maximum must not remain in the window");
      require(right(estimator).channels == 0, "the other tip is not touched");
    });

    test("reset in the middle of a scan discards that scan; speed needs two later reads", [] {
      SlipEstimator estimator;
      feed(estimator, 0, {0, 4}, 3, 4);
      feed(estimator, 10, {0, 4}, 3, 4);
      require(left(estimator).computed && right(estimator).computed, "both tips computed before the boundary");
      estimator.reset();  // shared-bus recovery during the next scan
      feed(estimator, 20, {0, 4}, 3, 4);  // samples read before the recovery
      require(!left(estimator).computed && !right(estimator).computed &&
              left(estimator).channels == 0 && right(estimator).channels == 0, "the boundary scan is not used");
      feed(estimator, 30, {0, 4}, 3, 4);
      require(left(estimator).channels == 0 && right(estimator).channels == 0, "first read after the boundary only starts pairs");
      feed(estimator, 40, {0, 4}, 3, 4);
      require(left(estimator).channels == 1 && left(estimator).averageCps == 500 &&
              right(estimator).channels == 1, "second read after the boundary gives the speed");
    });

    test("micros and millis wrap without breaking speed or window", [] {
      SlipEstimator estimator;
      AcquisitionFrame first = scan(UINT32_MAX - 5), second = scan(4);
      read(first, 4, 0, 0, UINT32_MAX - 4999U);
      read(second, 4, 3, 4, 5000U);
      estimator.update(first);
      estimator.update(second);
      require(right(estimator).channels == 1 && right(estimator).averageCps == 500, "speed across the micros wrap");
      feed(estimator, 4 + MOT_SLIP_WINDOW_MS, {}, 0, 0);
      require(!right(estimator).computed, "window expiry across the millis wrap");
    });

    test("identity line and header declare algo=slip_score rev 1 with six named columns", [] {
      char buffer[MotionProtocol::HEADER_CAPACITY];
      require(MotionProtocol::formatDescription(buffer, sizeof(buffer), false) > 0, "identity not formatted");
      require(std::string(buffer) ==
              "#MOTION v=1 layout=mot6010_mux layout_rev=1 algo=slip_score algo_rev=1 status_v=1 channels=0,1,2,3,4,5,6,7\n",
              "identity line mismatch");
      require(MotionProtocol::formatDescription(buffer, sizeof(buffer), true) > 0, "header not formatted");
      const auto header = split(buffer);
      require(header.size() == 2 + 4 * MOT_CHANNEL_COUNT + 6, "header must add six columns");
      const char* names[] = {"left_slip_cps", "left_slip_score", "left_slip_channels",
                             "right_slip_cps", "right_slip_score", "right_slip_channels"};
      for (size_t i = 0; i < 6; ++i)
        require(header[2 + 4 * MOT_CHANNEL_COUNT + i] == names[i], "slip column order/name mismatch");
    });

    test("rows keep blank for not computed, 0 for a computed rest and three score decimals", [] {
      SlipScore::Result slip;
      slip.tip[1].computed = true;
      slip.tip[1].channels = 3;
      slip.tip[1].averageCps = 0;
      require(formatted(slip).find(",,,0,0,0.000,3\n") != std::string::npos, "blank vs computed zero mismatch");
      slip.tip[0].computed = true;
      slip.tip[0].channels = 4;
      slip.tip[0].averageCps = 4294967295UL;
      slip.tip[0].scoreMilli = 1000;
      slip.tip[1].averageCps = 520;
      slip.tip[1].scoreMilli = 114;
      require(formatted(slip).find(",4294967295,1.000,4,520,0.114,3\n") != std::string::npos,
              "maximum speed and score formatting");
    });

    test("app stream carries the estimate of each scan in the selected columns", [] {
      AutoSelectApp app;
      constantMotion(app, 3, 4);
      app.begin();
      std::vector<std::string> header;
      const auto data = streamRows(app, header);
      const size_t leftCps = column(header, "left_slip_cps"), rightChannels = column(header, "right_slip_channels");
      require(data.front().size() == header.size(), "row and header column counts differ");
      // |(3,4)| = 5 counts per read; the mock scan period sets the speed.
      const auto& last = data.back();
      const auto& earlier = data[data.size() - 31];
      const double periodMs = (std::stod(last[0]) - std::stod(earlier[0])) / (std::stod(last[1]) - std::stod(earlier[1]));
      const double expected = 5000.0 / periodMs;
      for (size_t at : {leftCps, rightChannels - 2}) {
        const unsigned long cps = std::stoul(last[at]);
        require(cps > expected * 0.95 && cps < expected * 1.05, "tip speed does not follow the scan period");
        require(last[at + 1] == scoreText(SlipScore::scoreMilli(cps)) && last[at + 2] == "4",
                "tip score/channels do not match the reported speed");
      }
    });

    test("app stream leaves a tip blank when none of its channels is admitted", [] {
      AutoSelectApp app;
      constantMotion(app, 3, 4);
      for (uint8_t ch = 0; ch < 4; ++ch) app.bus.hardware.present[ch] = false;
      app.begin();
      std::vector<std::string> header;
      const auto data = streamRows(app, header);
      const size_t leftCps = column(header, "left_slip_cps"), rightCps = column(header, "right_slip_cps");
      const auto& last = data.back();
      require(last[leftCps].empty() && last[leftCps + 1].empty() && last[leftCps + 2] == "0",
              "left tip without channels must be blank with zero channels");
      require(!last[rightCps].empty() && std::stoul(last[rightCps]) > 0 && last[rightCps + 2] == "4",
              "right tip still computed");
    });
  } catch (const std::exception& error) {
    std::cerr << "FAIL: " << error.what() << '\n';
    return 1;
  }
  std::cout << cases << " slip estimator cases passed\n";
  return 0;
}
