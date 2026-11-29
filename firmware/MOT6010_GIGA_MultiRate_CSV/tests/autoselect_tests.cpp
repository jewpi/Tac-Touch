#include "Arduino.h"
#include "MockI2C.h"
#define MOT_I2C_BACKEND MockI2C
#include "../AutoSelectApp.h"
#include <algorithm>
#include <functional>
#include <iostream>
#include <set>
#include <stdexcept>
#include <string>
#include <vector>

static unsigned cases = 0;
static void check(bool yes, const char* message) {
  if (!yes) throw std::runtime_error(message);
}

static void resetHost() {
  fakeUs = 0;
  busLow = false;
  digitalReadHook = nullptr;
  serialTextHook = nullptr;
  pinModes.clear();
  Serial = MockSerial{};
}

static std::vector<uint8_t> qualified(const AutoSelectApp& app) {
  return std::vector<uint8_t>(app.qualifiedChannels,
                              app.qualifiedChannels + app.qualifiedCount);
}

static void checkExclusiveRoutes(const MockI2C& hw) {
  for (const auto& op : hw.operations) {
    if (op.addr == MOT_SENSOR_ADDR) {
      check(op.ch >= 0 && op.ch < MOT_CHANNEL_COUNT,
            "sensor was accessed without a selected MUX channel");
    } else check(op.addr == MOT_MUX_ADDR, "unexpected peripheral accessed");
  }
}

static unsigned completedIqaReads(const MockI2C& hw, uint8_t ch,
                                  size_t from = 0) {
  unsigned count = 0;
  for (size_t i = from; i < hw.operations.size(); ++i) {
    const auto& op = hw.operations[i];
    if (op.reading && op.addr == MOT_SENSOR_ADDR && op.ch == ch &&
        op.reg == 0x13 && op.code == I2C_OK) ++count;
  }
  return count;
}

static unsigned initializationStarts(const MockI2C& hw, uint8_t ch,
                                      size_t from = 0) {
  unsigned count = 0;
  for (size_t i = from; i < hw.operations.size(); ++i) {
    const auto& op = hw.operations[i];
    if (!op.reading && op.addr == MOT_SENSOR_ADDR && op.ch == ch &&
        op.reg == 0x09 && op.data == 0x5A) ++count;
  }
  return count;
}

static void pollFor(AutoSelectApp& app, uint32_t durationMs) {
  const uint32_t start = millis();
  while (static_cast<uint32_t>(millis() - start) < durationMs) {
    app.poll();
    delay(1);
  }
}

static void test(const char* name, const std::function<void()>& body) {
  resetHost();
  body();
  ++cases;
  std::cout << "PASS " << name << '\n';
}

int main() {
  try {
    test("all eight sensors qualify through separate configured windows", [] {
      AutoSelectApp app;
      const uint32_t start = millis();
      app.begin();
      check(Serial.output.find("MULTIRATE CSV v3 | 49 fields | D6 RESET") != std::string::npos,
            "startup banner disagrees with the CSV protocol version");
      check(qualified(app) == std::vector<uint8_t>({0,1,2,3,4,5,6,7}),
            "normal qualification list is incomplete, reordered or duplicated");
      const uint32_t elapsed = millis() - start;
      check(elapsed >= 8 * MOT_QUALIFY_DURATION_MS &&
                elapsed < 8 * MOT_QUALIFY_DURATION_MS + 16000,
            "qualification windows did not use configured wall-clock duration");
      for (uint8_t ch = 0; ch < MOT_CHANNEL_COUNT; ++ch) {
        check(completedIqaReads(app.bus.hardware, ch) > 0,
              "sensor qualified without a complete sample");
        check(initializationStarts(app.bus.hardware, ch) > 0,
              "sensor qualified without initialization");
      }
      check(app.bus.hardware.resetCalls >= 8,
            "channel windows were not isolated by MUX/controller resets");
      check(app.bus.hardware.mask == 0, "MUX remained selected after qualification");
      checkExclusiveRoutes(app.bus.hardware);
    });

    test("recovered initialization attempt is allowed into qualification list", [] {
      AutoSelectApp app;
      bool injected = false;
      app.bus.hardware.faultHook = [&](bool reading, uint8_t addr, int ch, int reg) -> int {
        if (!reading && addr == MOT_SENSOR_ADDR && ch == 2 && reg == 0x09 && !injected) {
          injected = true;
          return I2C_ADDRESS_ERROR;
        }
        return -1;
      };
      app.begin();
      check(injected && app.qualifiedCount == 8,
            "a successful retry was rejected because the first attempt failed");
      check(app.channel[2].qualification == Q_PASS_RETRY &&
                app.channel[2].qualifyRetries == 1,
            "initialization retry result/counter did not distinguish retry success");
      check(Serial.output.find("PASS_RETRY") != std::string::npos,
            "qualification retry history was hidden");
      checkExclusiveRoutes(app.bus.hardware);
    });

    test("recovered sample read attempt is allowed into qualification list", [] {
      AutoSelectApp app;
      bool injected = false;
      app.bus.hardware.faultHook = [&](bool reading, uint8_t addr, int ch, int reg) -> int {
        if (reading && addr == MOT_SENSOR_ADDR && ch == 3 && reg == 0x13 && !injected) {
          injected = true;
          return I2C_SHORT_READ;
        }
        return -1;
      };
      app.begin();
      check(injected && app.qualifiedCount == 8,
            "sample retry success was rejected");
      check(app.channel[3].qualification == Q_PASS_RETRY &&
                app.channel[3].qualifyRetries == 1,
            "sample retry result/counter did not distinguish retry success");
      check(Serial.output.find("PASS_RETRY") != std::string::npos,
            "read retry was not visible in qualification result");
      checkExclusiveRoutes(app.bus.hardware);
    });

    test("missing and permanently faulty sensors cannot stop later channels", [] {
      AutoSelectApp app;
      app.bus.hardware.present[1] = false;
      app.bus.hardware.clearSucceeds = false;
      app.bus.hardware.faultHook = [&](bool reading, uint8_t addr, int ch, int reg) -> int {
        if (addr == MOT_SENSOR_ADDR && ch == 3 && reading && reg == 0x13) {
          app.bus.hardware.channelHeldLow[3] = true;
          return I2C_BUS_LOW;
        }
        if (addr == MOT_SENSOR_ADDR && ch == 7) return I2C_ADDRESS_ERROR;
        return -1;
      };
      app.begin();
      check(qualified(app) == std::vector<uint8_t>({0,2,4,5,6}),
            "failure leaked into qualification list or prevented later tests");
      check(initializationStarts(app.bus.hardware, 1) == MOT_I2C_MAX_ATTEMPTS &&
                initializationStarts(app.bus.hardware, 7) == MOT_I2C_MAX_ATTEMPTS,
            "configured total attempts was treated as retries plus first try");
      const size_t afterQualification = app.bus.hardware.operations.size();
      pollFor(app, 3000);
      for (size_t i = afterQualification; i < app.bus.hardware.operations.size(); ++i) {
        const auto& op = app.bus.hardware.operations[i];
        check(op.addr != MOT_SENSOR_ADDR || (op.ch != 1 && op.ch != 3 && op.ch != 7),
              "initially rejected sensor was retried by loop");
      }
      checkExclusiveRoutes(app.bus.hardware);
    });

    test("zero qualified sensors remain idle without retrying rejected sensors", [] {
      AutoSelectApp app;
      app.bus.hardware.present.fill(false);
      app.begin();
      check(app.qualifiedCount == 0, "absent sensors were qualified");
      const auto before = app.bus.hardware.operationCount;
      pollFor(app, 3000);
      check(app.bus.hardware.operationCount == before,
            "zero-sensor loop kept accessing rejected sensors");
    });

    test("a transfer timeout rejects only that channel and later tests still run", [] {
      AutoSelectApp app;
      app.bus.hardware.faultHook = [](bool reading, uint8_t addr, int ch, int reg) -> int {
        if (reading && addr == MOT_SENSOR_ADDR && ch == 2 && reg == 0x17)
          return I2C_TIMEOUT;
        return -1;
      };
      const uint32_t start = millis();
      app.begin();
      check(qualified(app) == std::vector<uint8_t>({0,1,3,4,5,6,7}),
            "timeout either passed qualification or prevented later channels");
      check(static_cast<uint32_t>(millis() - start) <
                8 * MOT_QUALIFY_DURATION_MS + 16000,
            "timeout caused an unbounded qualification retry");
      checkExclusiveRoutes(app.bus.hardware);
    });

    test("upstream reset failure is a system fault without sensor transactions", [] {
      AutoSelectApp app;
      app.bus.hardware.resetSucceeds = false;
      app.begin();
      check(app.qualifiedCount == 0, "a failed upstream bus produced a qualified sensor");
      for (const auto& op : app.bus.hardware.operations)
        check(op.addr != MOT_SENSOR_ADDR,
              "sensor was accessed after failed upstream reset");
      const auto before = app.bus.hardware.operationCount;
      pollFor(app, 2000);
      check(app.bus.hardware.operationCount == before,
            "zero-sensor upstream failure retried arbitrary sensor paths");
    });

    test("runtime fault preserves qualification and recovers without stopping peers", [] {
      AutoSelectApp app;
      app.begin();
      const auto initialList = qualified(app);
      const size_t from = app.bus.hardware.operations.size();
      bool injected = false;
      app.bus.hardware.faultHook = [&](bool reading, uint8_t addr, int ch, int reg) -> int {
        if (reading && addr == MOT_SENSOR_ADDR && ch == 3 && reg == 0x13 && !injected) {
          injected = true;
          app.bus.hardware.channelHeldLow[3] = true;
          return I2C_BUS_LOW;
        }
        return -1;
      };
      pollFor(app, 5000);
      check(injected, "runtime bus fault was not injected");
      check(qualified(app) == initialList,
            "runtime fault permanently removed an initially qualified channel");
      check(completedIqaReads(app.bus.hardware, 0, from) > 5 &&
                completedIqaReads(app.bus.hardware, 7, from) > 5,
            "healthy peers stopped during another channel's recovery");
      check(initializationStarts(app.bus.hardware, 3, from) > 0 &&
                completedIqaReads(app.bus.hardware, 3, from) > 0,
            "faulted channel did not reinitialize and resume valid sampling");
      checkExclusiveRoutes(app.bus.hardware);
    });

    test("persistent runtime sensor failure is isolated and rate limited", [] {
      AutoSelectApp app;
      app.begin();
      const auto initialList = qualified(app);
      const size_t from = app.bus.hardware.operations.size();
      app.bus.hardware.faultHook = [](bool, uint8_t addr, int ch, int) -> int {
        return addr == MOT_SENSOR_ADDR && ch == 3 ? I2C_ADDRESS_ERROR : -1;
      };
      pollFor(app, 7000);
      check(qualified(app) == initialList,
            "persistent failure removed the qualification history");
      check(completedIqaReads(app.bus.hardware, 0, from) > 10 &&
                completedIqaReads(app.bus.hardware, 7, from) > 10,
            "bad channel monopolized runtime scans");
      const unsigned starts = initializationStarts(app.bus.hardware, 3, from);
      check(starts <= MOT_I2C_MAX_ATTEMPTS * (7000 / MOT_RECOVERY_COOLDOWN_MS + 2),
            "fault recovery ignored the configured cooldown");
      for (const auto& op : app.bus.hardware.operations)
        check(op.addr != MOT_SENSOR_ADDR || op.ch >= 0,
              "reset caused an unselected sensor access");
      checkExclusiveRoutes(app.bus.hardware);
    });

    test("GUI initialization and signed motion use the original register ordering", [] {
      AutoSelectApp app;
      check(app.bus.resetAndVerify("test_begin"), "cannot initialize test bus");
      check(app.protocol.initialize(0, 1), "normal sensor initialization failed");
      std::vector<std::pair<int,int>> settings;
      for (const auto& op : app.bus.hardware.operations)
        if (!op.reading && op.addr == MOT_SENSOR_ADDR && op.data >= 0)
          settings.emplace_back(op.reg, op.data);
      const std::vector<std::pair<int,int>> expected = {
        {0x09,0x5A},{0x3C,0xAC},{0x09,0xA5},{0x6D,0x39},
        {0x19,0x04},{0x3E,0x73},{0x48,0x00},{0x1F,0xFE},
        {0x73,0x08},{0x68,0x67},{0x7D,0x60},{0x60,0x00},
        {0x0D,0x20},{0x0E,0x20},{0x19,0x1C},{0x05,0xB8}
      };
      check(settings == expected, "original sensor initialization was changed");
      app.bus.hardware.operations.clear();
      app.bus.hardware.sensorValueHook = [](int, uint8_t reg) {
        if (reg == 0x02) return 0x80;
        if (reg == 0x12) return 0x1E;
        if (reg == 0x03) return 0x23;
        if (reg == 0x04) return 0xDC;
        return 42;
      };
      Sample sample;
      QualitySample quality;
      check(app.protocol.readMotion(0, sample, 1, false, true) && sample.valid && sample.motion &&
                app.protocol.readQuality(0, quality, 1, true),
            "normal motion/quality reads did not complete");
      check(sample.dx == 291 && sample.dy == -292 && quality.frameAvg == 42 &&
                quality.shutter == 42 && quality.iqa == 42,
            "motion sign extension, axis mapping or quality fields changed");
      std::vector<int> reads;
      for (const auto& op : app.bus.hardware.operations)
        if (op.reading && op.addr == MOT_SENSOR_ADDR) reads.push_back(op.reg);
      check(reads == std::vector<int>({0x02,0x12,0x03,0x04,0x17,0x14,0x13}),
            "GUI motion/quality register ordering changed");
      check(app.bus.hardware.mask == 0, "normal frame did not release its MUX route");
    });

    test("stationary frames read quality without consuming motion delta registers", [] {
      AutoSelectApp app;
      check(app.bus.resetAndVerify("test_begin"), "cannot initialize test bus");
      Sample sample;
      QualitySample quality;
      check(app.protocol.readMotion(0, sample, 1, false, true) && sample.valid && !sample.motion &&
                sample.dx == 0 && sample.dy == 0 &&
                app.protocol.readQuality(0, quality, 1, true) && quality.valid,
            "stationary frame was rejected or showed nonzero motion");
      std::vector<int> reads;
      for (const auto& op : app.bus.hardware.operations)
        if (op.reading && op.addr == MOT_SENSOR_ADDR) reads.push_back(op.reg);
      check(reads == std::vector<int>({0x02,0x17,0x14,0x13}),
            "stationary motion gate consumed high/X/Y delta registers");
    });

    test("all 4096 signed12 codes decode on both packed axes", [] {
      for (unsigned x = 0; x < 4096; ++x) {
        const unsigned y = (x + 2048) & 0xFFF;
        const uint8_t high = static_cast<uint8_t>(((x >> 8) << 4) | (y >> 8));
        const int expectedX = x >= 2048 ? static_cast<int>(x)-4096 : static_cast<int>(x);
        const int expectedY = y >= 2048 ? static_cast<int>(y)-4096 : static_cast<int>(y);
        check(SensorProtocol::signed12(static_cast<uint8_t>(x), high >> 4) == expectedX &&
                  SensorProtocol::signed12(static_cast<uint8_t>(y), high & 15) == expectedY,
              "signed12 packed-axis decoder lost a representable raw value");
      }
    });

    test("boundary values stay valid and do not drain either raw axis", [] {
      for (unsigned axis = 0; axis < 2; ++axis) {
        for (int boundary : {-2048, -2047, 2047, -2046, 2046}) {
          AutoSelectApp app;
          check(app.bus.resetAndVerify("test_begin"), "cannot initialize boundary test bus");
          const int expectedX = axis == 0 ? boundary : 37;
          const int expectedY = axis == 1 ? boundary : -29;
          const unsigned x = static_cast<unsigned>(expectedX) & 0xFFF;
          const unsigned y = static_cast<unsigned>(expectedY) & 0xFFF;
          app.bus.hardware.sensorValueHook = [=](int, uint8_t reg) {
            if (reg == 0x02) return 0x80;
            if (reg == 0x12) return static_cast<int>(((x >> 8) << 4) | (y >> 8));
            if (reg == 0x03) return static_cast<int>(x & 0xFF);
            if (reg == 0x04) return static_cast<int>(y & 0xFF);
            return 0;
          };
          Sample sample;
          check(app.protocol.readMotion(0, sample, 1) && sample.valid && sample.motion &&
                    sample.dx == expectedX && sample.dy == expectedY,
                "boundary value invalidated motion or erased the other raw axis");
          std::vector<int> reads;
          for (const auto& op : app.bus.hardware.operations)
            if (op.reading && op.addr == MOT_SENSOR_ADDR) reads.push_back(op.reg);
          check(reads == std::vector<int>({0x02,0x12,0x03,0x04}),
                "raw boundary caused extra delta reads/draining");
        }
      }
    });

    test("partial runtime delta is discarded and a fresh frame resumes after recovery", [] {
      AutoSelectApp app;
      app.begin();
      bool injected = false;
      app.bus.hardware.sensorValueHook = [&](int ch, uint8_t reg) {
        if (ch != 3) return 0;
        if (reg == 0x02) return 0x80;
        if (reg == 0x12) return injected ? 0x12 : 0x0F;
        if (reg == 0x03) return injected ? 0x34 : 1;
        if (reg == 0x04) return injected ? 0x56 : 0xFE;
        return 42;
      };
      app.bus.hardware.faultHook = [&](bool reading, uint8_t addr, int ch, int reg) -> int {
        if (reading && addr == MOT_SENSOR_ADDR && ch == 3 && reg == 0x04 && !injected) {
          injected = true;
          return I2C_TIMEOUT;
        }
        return -1;
      };
      app.poll();
      check(injected && !app.channel[3].sample.valid && app.channel[3].sample.dx == 0 &&
                app.channel[3].sample.dy == 0,
            "partial delta survived a failed frame as displayable data");
      check(app.channel[3].state == RS_SETTLING || app.channel[3].state == RS_RECOVERING,
            "failed frame did not enter recovery");
      pollFor(app, 2000);
      check(app.channel[3].sample.valid && app.channel[3].sample.dx == 308 &&
                app.channel[3].sample.dy == 598 && app.channel[3].recoveries > 0,
            "resumed frame mixed delta bytes from before/after the fault");
      check(app.qualifiedCount == 8, "partial frame failure removed qualification membership");
    });

    test("healthy loop does not periodically reinitialize qualified sensors", [] {
      AutoSelectApp app;
      app.begin();
      const size_t from = app.bus.hardware.operations.size();
      pollFor(app, 11000);
      for (uint8_t ch = 0; ch < MOT_CHANNEL_COUNT; ++ch) {
        check(initializationStarts(app.bus.hardware, ch, from) == 0,
              "old five-second periodic reinitialization remained enabled");
        check(app.channel[ch].valid > 0 && app.channel[ch].gap == 0 &&
                  app.channel[ch].state == RS_READY,
              "healthy runtime sensor accrued unexplained gaps or stopped");
      }
    });

    test("qualification and runtime scheduling survive millis wrap", [] {
      fakeUs = (static_cast<uint64_t>(0xFFFFFFFFU) - 45000U) * 1000;
      AutoSelectApp app;
      app.begin();
      check(app.qualifiedCount == 8, "millis wrap prevented channel qualification");
      const size_t from = app.bus.hardware.operations.size();
      pollFor(app, 2000);
      check(completedIqaReads(app.bus.hardware, 0, from) > 1 &&
                completedIqaReads(app.bus.hardware, 7, from) > 1,
            "runtime scans stopped across millis wrap");
    });

    test("qualification cleanup reset can retry and still PASS_RETRY", [] {
      AutoSelectApp app;
      bool injected = false;
      app.bus.hardware.resetHook = [&]() -> int {
        if (!injected && Serial.lastFlushedLine.find(
              "qualification_channel_end | RESET_BEGIN") != std::string::npos) {
          injected = true;
          return I2C_TIMEOUT;
        }
        return I2C_OK;
      };
      app.begin();
      check(injected && app.qualifiedCount == 8 &&
                app.channel[0].qualification == Q_PASS_RETRY &&
                app.channel[0].qualifyRetries == 1 && app.channel[0].firstIssue.valid,
            "a recovered final isolation/reset failure incorrectly rejected the channel");
    });

    test("sample begun before window end receives its bounded successful retry", [] {
      AutoSelectApp app;
      bool haveFirst = false, injected = false;
      uint32_t firstMotionMs = 0;
      app.bus.hardware.faultHook = [&](bool reading, uint8_t addr, int ch, int reg) -> int {
        if (reading && addr == MOT_SENSOR_ADDR && ch == 0 && reg == 0x02) {
          if (!haveFirst) { haveFirst = true; firstMotionMs = millis(); }
          const uint32_t threshold = MOT_QUALIFY_DURATION_MS - MOT_QUALIFY_INTERVAL_MS - 30;
          if (!injected && static_cast<uint32_t>(millis() - firstMotionMs) >= threshold) {
            injected = true;
            delay(MOT_QUALIFY_INTERVAL_MS + 10);
            return I2C_SHORT_READ;
          }
        }
        return -1;
      };
      app.begin();
      check(injected && app.qualifiedCount == 8 &&
                app.channel[0].qualification == Q_PASS_RETRY &&
                app.channel[0].qualifyElapsedMs >= MOT_QUALIFY_DURATION_MS,
            "end-of-window retry success was rejected or restarted the entire window");
    });

    test("runtime MUX address error and mask mismatch do not blame healthy sensors", [] {
      for (const bool mismatch : {false, true}) {
        resetHost();
        AutoSelectApp app;
        app.begin();
        bool injected = false;
        if (mismatch) {
          app.bus.hardware.muxReadHook = [&](uint8_t mask) {
            if (!injected && mask != 0) { injected = true; return uint8_t(0); }
            return mask;
          };
        } else {
          app.bus.hardware.faultHook = [&](bool reading, uint8_t addr, int, int reg) -> int {
            if (!injected && !reading && addr == MOT_MUX_ADDR && reg != 0) {
              injected = true;
              return I2C_ADDRESS_ERROR;
            }
            return -1;
          };
        }
        app.poll();
        check(injected && app.bus.firstSystemFailure.valid &&
                  app.bus.firstSystemFailure.channel == -1 && app.qualifiedCount == 8,
              "upstream MUX failure was not retained as a system error");
        for (uint8_t ch = 0; ch < MOT_CHANNEL_COUNT; ++ch)
          check(app.channel[ch].state == RS_READY && app.channel[ch].cycleAttempts == 0 &&
                    app.channel[ch].finalFailures == 0 && app.channel[ch].recoveryAttempts == 0,
                "upstream failure changed a healthy sensor's failure/recovery state");
        pollFor(app, 1000);
        check(app.channel[0].sample.valid && app.channel[7].sample.valid,
              "healthy sensor data did not resume after upstream recovery");
      }
    });

    test("ACKed MUX selection with failed STOP still clears the selected sensor first", [] {
      AutoSelectApp app;
      check(app.bus.resetAndVerify("test_begin"), "cannot initialize test bus");
      bool injected = false;
      app.bus.hardware.afterWriteHook = [&](uint8_t addr, int selected, int reg) -> int {
        if (!injected && addr == MOT_MUX_ADDR && selected == 3 && reg == (1 << 3)) {
          injected = true;
          app.bus.hardware.channelHeldLow[3] = true;
          return I2C_BUS_LOW;
        }
        return -1;
      };
      check(!app.bus.select(3, "test_select", 1) && injected &&
                app.bus.hardware.selected == 3 && app.bus.selectedChannel == 3,
            "failed STOP lost the physically selected sensor path");
      const size_t from = app.bus.hardware.actions.size();
      check(app.bus.recover("test_recover"), "failed selection did not recover");
      check(app.bus.hardware.actions.size() > from + 1 &&
                app.bus.hardware.actions[from].kind == MockI2C::CLEAR &&
                app.bus.hardware.actions[from].ch == 3 &&
                app.bus.hardware.actions[from+1].kind == MockI2C::RESET,
            "MUX reset isolated the sensor before recovery clocks reached it");
      check(!app.bus.hardware.channelHeldLow[3] && app.bus.hardware.mask == 0,
            "selected path was not clock-cleared and isolated");
    });

    test("all ready channels receive Active before the first runtime motion read", [] {
      AutoSelectApp app;
      app.begin();
      const size_t from = app.bus.hardware.operations.size();
      app.poll();
      std::vector<int> activeChannels;
      bool sawMotion = false;
      for (size_t i = from; i < app.bus.hardware.operations.size(); ++i) {
        const auto& op = app.bus.hardware.operations[i];
        if (op.addr != MOT_SENSOR_ADDR) continue;
        if (!op.reading && op.reg == 0x05 && op.data == 0xB8) activeChannels.push_back(op.ch);
        if (op.reading && op.reg == 0x02) {
          sawMotion = true;
          check(activeChannels == std::vector<int>({0,1,2,3,4,5,6,7}),
                "motion acquisition began before the original Active prepass completed");
          break;
        }
      }
      check(sawMotion, "runtime produced no motion register read");
    });

    std::cout << cases << " auto-selection scenarios passed\n";
    return 0;
  } catch (const std::exception& error) {
    std::cerr << "FAIL: " << error.what() << '\n';
    return 1;
  }
}
