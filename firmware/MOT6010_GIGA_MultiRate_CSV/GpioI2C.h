#pragma once
#include <stdint.h>
#include "Types.h"

// Single-controller I2C engine. IO only drives LOW or releases an open-drain
// line; it never sources HIGH. Every wait and STOP shares one transaction
// deadline, including clock stretching. This code is also tested with fake IO.
template<class IO> class GpioI2C {
 public:
  IO io;
  uint8_t lastPulses = 0;

  int sda() { return io.sda(); }
  int scl() { return io.scl(); }
  bool linesIdle() { return sda() && scl(); }
  int begin() { return resetAndIsolate(); }

  int resetAndIsolate() {
    ready_ = false;
    lastPulses = 0;
    io.begin();
    const uint32_t started = io.nowUs();
    io.sdaRelease(); io.sclRelease();
    io.resetLow();
    io.delayUs(MOT_MUX_RESET_LOW_US);
    io.resetRelease();
    io.delayUs(MOT_MUX_SETTLE_US);
    int code = expired(started) ? I2C_TIMEOUT : idle(started);
    ready_ = code == I2C_OK;
    return code;
  }

  int clearSelected() {
    ready_ = false;
    lastPulses = 0;
    io.begin();
    const uint32_t started = io.nowUs();
    io.sdaRelease(); io.sclRelease();
    int code = highClock(started);
    if (code != I2C_OK) return failed(code);
    if (!sda()) {
      // Finish nine clocks even if a HIGH data bit appears before the ACK slot.
      for (uint8_t n = 0; n < 9; ++n) {
        io.sclLow();
        if (!pause(started, lowNs())) return failed(I2C_TIMEOUT);
        io.sclRelease();
        code = highClock(started);
        if (code != I2C_OK) return failed(code);
        if (!pause(started, highNs())) return failed(I2C_TIMEOUT);
        ++lastPulses;
      }
    }
    code = stop(started);
    ready_ = code == I2C_OK;
    return code;
  }

  int write(uint8_t address, const uint8_t* bytes, uint8_t length) {
    if (address > 0x7F || (length && !bytes)) return I2C_BUFFER_ERROR;
    const uint32_t started = io.nowUs();
    int code = start(started);
    if (code != I2C_OK) return failed(code);
    code = sendByte(static_cast<uint8_t>(address << 1), true, started);
    for (uint8_t n = 0; code == I2C_OK && n < length; ++n)
      code = sendByte(bytes[n], false, started);
    return finish(code, started);
  }

  int read(uint8_t address, uint8_t* bytes, uint8_t length) {
    if (address > 0x7F || !bytes || !length) return I2C_BUFFER_ERROR;
    const uint32_t started = io.nowUs();
    int code = start(started);
    if (code != I2C_OK) return failed(code);
    code = sendByte(static_cast<uint8_t>((address << 1) | 1U), true, started);
    for (uint8_t n = 0; code == I2C_OK && n < length; ++n)
      code = receiveByte(bytes[n], n + 1 < length, started);
    return finish(code, started);
  }

 private:
  bool ready_ = false;
  static uint32_t lowNs() {
    const uint32_t half = (500000000UL + MOT_I2C_CLOCK_HZ - 1) / MOT_I2C_CLOCK_HZ;
    return half < 1300 ? 1300 : half;
  }
  static uint32_t highNs() {
    const uint32_t half = (500000000UL + MOT_I2C_CLOCK_HZ - 1) / MOT_I2C_CLOCK_HZ;
    return half < 600 ? 600 : half;
  }
  bool expired(uint32_t started) { return uint32_t(io.nowUs() - started) >= MOT_I2C_TIMEOUT_US; }
  bool pause(uint32_t started, uint32_t ns) {
    if (expired(started)) return false;
    const uint32_t tick = io.cycles();
    const uint32_t wanted = static_cast<uint32_t>((uint64_t(io.clockHz()) * ns + 999999999ULL) / 1000000000ULL);
    while (uint32_t(io.cycles() - tick) < wanted) {
      if (expired(started)) return false;
    }
    return !expired(started);
  }
  int highClock(uint32_t started) {
    while (!scl()) if (expired(started)) return I2C_TIMEOUT;
    return expired(started) ? I2C_TIMEOUT : I2C_OK;
  }
  int idle(uint32_t started) {
    const uint32_t idleStarted = io.nowUs();
    while (!linesIdle()) {
      if (expired(started)) return I2C_TIMEOUT;
      if (uint32_t(io.nowUs() - idleStarted) >= MOT_BUS_IDLE_TIMEOUT_US) return I2C_BUS_LOW;
    }
    return expired(started) ? I2C_TIMEOUT : I2C_OK;
  }
  int start(uint32_t started) {
    if (!ready_) return I2C_OTHER_ERROR;
    io.sdaRelease(); io.sclRelease();
    int code = idle(started);
    if (code != I2C_OK) return code;
    if (!pause(started, highNs())) return I2C_TIMEOUT;
    io.sdaLow();
    if (!pause(started, highNs())) return I2C_TIMEOUT;
    io.sclLow();
    return I2C_OK;
  }
  int stop(uint32_t started) {
    io.sclLow(); io.sdaLow();
    if (!pause(started, lowNs())) return failed(I2C_TIMEOUT);
    io.sclRelease();
    int code = highClock(started);
    if (code != I2C_OK) return failed(code);
    if (!pause(started, highNs())) return failed(I2C_TIMEOUT);
    io.sdaRelease();
    // Fast-mode tBUF is at least 1.3 us before a subsequent START.
    if (!pause(started, lowNs())) return failed(I2C_TIMEOUT);
    code = idle(started);
    if (code != I2C_OK) return failed(code);
    return I2C_OK;
  }
  int sendByte(uint8_t byte, bool address, uint32_t started) {
    for (uint8_t mask = 0x80; mask; mask >>= 1) {
      if (byte & mask) io.sdaRelease(); else io.sdaLow();
      if (!pause(started, lowNs())) return I2C_TIMEOUT;
      io.sclRelease();
      int code = highClock(started);
      if (code != I2C_OK) return code;
      if (!pause(started, highNs())) return I2C_TIMEOUT;
      // A released 1 observed LOW is a fault on this single-controller bus.
      if ((byte & mask) && !sda()) return I2C_BUS_LOW;
      io.sclLow();
    }
    io.sdaRelease();
    if (!pause(started, lowNs())) return I2C_TIMEOUT;
    io.sclRelease();
    int code = highClock(started);
    if (code != I2C_OK) return code;
    if (!pause(started, highNs())) return I2C_TIMEOUT;
    const bool ack = !sda();
    io.sclLow();
    return ack ? I2C_OK : address ? I2C_ADDRESS_ERROR : I2C_DATA_ERROR;
  }
  int receiveByte(uint8_t& byte, bool ack, uint32_t started) {
    byte = 0;
    io.sdaRelease();
    for (uint8_t n = 0; n < 8; ++n) {
      if (!pause(started, lowNs())) return I2C_TIMEOUT;
      io.sclRelease();
      int code = highClock(started);
      if (code != I2C_OK) return code;
      if (!pause(started, highNs())) return I2C_TIMEOUT;
      byte = static_cast<uint8_t>((byte << 1) | (sda() ? 1 : 0));
      io.sclLow();
    }
    if (ack) io.sdaLow(); else io.sdaRelease();
    if (!pause(started, lowNs())) return I2C_TIMEOUT;
    io.sclRelease();
    int code = highClock(started);
    if (code != I2C_OK) return code;
    if (!pause(started, highNs())) return I2C_TIMEOUT;
    io.sclLow(); io.sdaRelease();
    return I2C_OK;
  }
  int failed(int code) {
    io.sdaRelease(); io.sclRelease();
    ready_ = false;
    return code;
  }
  int finish(int code, uint32_t started) {
    if (code == I2C_TIMEOUT || expired(started)) return failed(I2C_TIMEOUT);
    const int stopCode = stop(started);
    if (stopCode != I2C_OK) return stopCode;
    return code;
  }
};
