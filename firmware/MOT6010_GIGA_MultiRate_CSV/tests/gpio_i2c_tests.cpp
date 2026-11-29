#include "Arduino.h"
#include "../GpioI2C.h"
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

// Model open-drain wires and byte clocks, not a replacement I2C engine.
// Time advances on polling, including when a clock is permanently held LOW.
struct Wires {
  uint64_t ns = 0;
  bool dataReleased = true, clockReleased = true, resetReleased = true;
  bool forceSda = false, forceScl = false, active = false, readMode = false;
  bool stalledCycles = false, lowAfterStop = false;
  unsigned rises = 0, stops = 0, starts = 0, nackByte = 0, stretchAt = 0, clearReleaseAt = 0;
  uint8_t value = 0xA5;
  uint64_t resetAt = 0, resetDuration = 0;
  std::vector<bool> masterAcks;
  void begin() {}
  uint32_t nowUs() { ns += 100; return static_cast<uint32_t>(ns / 1000); }
  uint32_t cycles() { ns += 100; return stalledCycles ? 0 : static_cast<uint32_t>(ns / 10); }
  uint32_t clockHz() { return 100000000; }
  void delayUs(uint32_t us) { ns += uint64_t(us) * 1000; }
  int sda() {
    if (!dataReleased || (forceSda && (!clearReleaseAt || rises < clearReleaseAt)) ||
        (!active && lowAfterStop && stops)) return 0;
    if (active && rises) {
      if (readMode && rises > 9) {
        const unsigned bit = (rises - 10) % 9;
        if (bit < 8) return (value >> (7 - bit)) & 1;
      } else if (rises % 9 == 0) return rises / 9 == nackByte ? 1 : 0;
    }
    return 1;
  }
  int scl() { return clockReleased && !forceScl && !(stretchAt && rises >= stretchAt); }
  void sdaLow() {
    if (clockReleased && dataReleased) { active = true; rises = 0; ++starts; }
    dataReleased = false;
  }
  void sdaRelease() {
    if (clockReleased && !dataReleased && active) { active = false; ++stops; }
    dataReleased = true;
  }
  void sclLow() { clockReleased = false; }
  void sclRelease() {
    if (!clockReleased) {
      ++rises;
      if (readMode && rises > 9 && (rises - 9) % 9 == 0)
        masterAcks.push_back(!dataReleased);
    }
    clockReleased = true;
  }
  void resetLow() { resetReleased = false; resetAt = ns; }
  void resetRelease() {
    resetReleased = true; resetDuration = ns - resetAt;
    active = false; rises = 0;
  }
};

using Bus = GpioI2C<Wires>;
static unsigned passed = 0;
static void require(bool ok, const char* message) { if (!ok) throw std::runtime_error(message); }
template<class F> void test(const char* name, F run) { run(); ++passed; std::cout << "PASS " << name << '\n'; }

int main() {
  try {
    test("RST holds LOW then releases without an I2C transaction", [] {
      Bus b; require(b.begin() == I2C_OK, "begin");
      require(b.io.resetDuration >= MOT_MUX_RESET_LOW_US * 1000ULL, "pulse");
      require(b.io.resetReleased && b.linesIdle() && !b.io.starts, "released");
    });
    test("ACKed bytes end with STOP and leave both lines released", [] {
      Bus b; b.begin(); const uint8_t d[] = {9, 0xA5};
      require(b.write(0x74, d, 2) == I2C_OK, "write");
      require(b.io.stops == 1 && b.io.starts == 1 && b.linesIdle(), "stop");
    });
    test("address NACK is returned distinctly and STOP completes", [] {
      Bus b; b.begin(); b.io.nackByte = 1; uint8_t d = 9;
      require(b.write(0x74, &d, 1) == I2C_ADDRESS_ERROR, "address NACK");
      require(b.io.stops == 1 && b.linesIdle(), "clean bus after NACK");
    });
    test("data NACK is returned distinctly and STOP completes", [] {
      Bus b; b.begin(); b.io.nackByte = 2; uint8_t d = 9;
      require(b.write(0x74, &d, 1) == I2C_DATA_ERROR, "data NACK");
      require(b.io.stops == 1 && b.linesIdle(), "clean bus after NACK");
    });
    test("reads decode data and ACK intermediate byte then NACK last byte", [] {
      Bus b; b.begin(); b.io.readMode = true; uint8_t d[2] = {};
      require(b.read(0x74, d, 2) == I2C_OK, "read");
      require(d[0] == 0xA5 && d[1] == 0xA5, "bits");
      require(b.io.masterAcks == std::vector<bool>({true, false}), "ACK/NACK");
      require(b.io.stops == 1 && b.linesIdle(), "STOP");
    });
    test("stretched clock times out within one total transaction budget", [] {
      Bus b; b.begin(); b.io.stretchAt = 4; uint8_t d = 9;
      const uint64_t start = b.io.ns;
      require(b.write(0x74, &d, 1) == I2C_TIMEOUT, "timeout");
      require(b.io.ns - start <= (MOT_I2C_TIMEOUT_US + 2ULL) * 1000, "deadline");
      require(b.io.dataReleased && b.io.clockReleased, "cleanup");
      b.io.stretchAt = 0;
      require(b.resetAndIsolate() == I2C_OK && b.write(0x74, &d, 1) == I2C_OK, "recover");
    });
    test("SDA held LOW before START returns bus-low without clocks", [] {
      Bus b; b.begin(); b.io.forceSda = true; uint8_t d = 9;
      const uint64_t start = b.io.ns;
      require(b.write(0x74, &d, 1) == I2C_BUS_LOW, "bus low");
      require(b.io.ns - start <= (MOT_BUS_IDLE_TIMEOUT_US + 2ULL) * 1000, "idle deadline");
      require(!b.io.starts, "no start");
    });
    test("a frozen cycle counter cannot hang the driver", [] {
      Bus b; b.begin(); b.io.stalledCycles = true; uint8_t d = 9;
      const uint64_t start = b.io.ns;
      require(b.write(0x74, &d, 1) == I2C_TIMEOUT, "DWT timeout");
      require(b.io.ns - start <= (MOT_I2C_TIMEOUT_US + 2ULL) * 1000, "bounded");
    });
    test("bus clear emits all nine clocks even when SDA remains LOW", [] {
      Bus b; b.begin(); b.io.forceSda = true;
      require(b.clearSelected() == I2C_BUS_LOW, "clear fails");
      require(b.lastPulses == 9, "nine completed clocks");
      require(b.io.dataReleased && b.io.clockReleased, "released");
    });
    test("bus clear finishes nine clocks after an early HIGH data bit", [] {
      Bus b; b.begin(); b.io.forceSda = true; b.io.clearReleaseAt = 4;
      require(b.clearSelected() == I2C_OK, "recovered");
      require(b.lastPulses == 9 && b.linesIdle(), "full nine clock recovery");
      b.io.forceSda = false; uint8_t d = 9;
      require(b.write(0x74, &d, 1) == I2C_OK, "usable after clear");
    });
    test("SCL held LOW stops bus clear within the shared deadline", [] {
      Bus b; b.begin(); b.io.forceScl = true;
      const uint64_t start = b.io.ns;
      require(b.clearSelected() == I2C_TIMEOUT, "clock low");
      require(b.io.ns - start <= (MOT_I2C_TIMEOUT_US + 2ULL) * 1000, "bounded");
      require(b.lastPulses == 0, "no false recovery clocks");
    });
    test("post-read STOP failure is not reported as a usable read", [] {
      Bus b; b.begin(); b.io.readMode = true; b.io.lowAfterStop = true; uint8_t d = 0;
      require(b.read(0x74, &d, 1) == I2C_BUS_LOW, "STOP failure");
      require(b.io.dataReleased && b.io.clockReleased, "released");
    });
    test("transaction deadline and cycle timing survive counter rollover", [] {
      Bus b; b.begin(); b.io.ns = uint64_t(UINT32_MAX) * 1000 - 1000; uint8_t d = 9;
      require(b.write(0x74, &d, 1) == I2C_OK, "wrapped successful write");
      b.io.ns = uint64_t(UINT32_MAX) * 1000 - 1000; b.io.rises = 0; b.io.stretchAt = 3;
      const uint64_t start = b.io.ns;
      require(b.write(0x74, &d, 1) == I2C_TIMEOUT, "wrapped timeout");
      require(b.io.ns - start <= (MOT_I2C_TIMEOUT_US + 2ULL) * 1000, "bounded");
    });
    test("invalid buffers and addresses cause no bus transaction", [] {
      Bus b; b.begin(); uint8_t d = 0;
      require(b.write(0x80, &d, 1) == I2C_BUFFER_ERROR, "address range");
      require(b.write(0x74, nullptr, 1) == I2C_BUFFER_ERROR, "null write");
      require(b.read(0x74, &d, 0) == I2C_BUFFER_ERROR, "empty read");
      require(!b.io.starts, "no edges");
    });
  } catch (const std::exception& error) {
    std::cerr << "FAIL " << error.what() << '\n'; return 1;
  }
  std::cout << passed << " GPIO I2C scenarios passed\n";
}
