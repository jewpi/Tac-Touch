#pragma once
#include "Arduino.h"
#include "../Types.h"
#include <array>
#include <functional>
#include <stdexcept>
#include <vector>

// Host-side substitute for NanoI2C. It models one MUX route at a time and
// exposes failures at the actual I2C boundaries, not at application results.
class MockI2C {
 public:
  struct Operation {
    bool reading;
    uint8_t addr;
    int ch, reg, data, code;
    uint32_t atMs;
    uint32_t atUs;
  };
  enum ActionKind { BEGIN, RESET, CLEAR, WRITE, READ };
  struct Action { ActionKind kind; int ch; };

  std::array<bool, 8> present{{true, true, true, true, true, true, true, true}};
  std::array<bool, 8> channelHeldLow{};
  std::array<uint8_t, 8> pointer{};
  std::array<unsigned, 8> sensorWrites{}, sensorReads{};
  uint8_t mask = 0, lastPulses = 0;
  int selected = -1;
  bool busHeldLow = false, clearSucceeds = true, resetSucceeds = true;
  // Optional ideal wire-time model. It intentionally excludes electrical rise
  // time, software overhead and host USB output, so it is not a hardware result.
  bool wireClockTiming = false;
  unsigned beginCalls = 0, resetCalls = 0, clearCalls = 0;
  unsigned operationCount = 0;
  std::vector<Operation> operations;
  std::vector<Action> actions;
  // -1 means normal behavior; a nonzero I2cCode injects an error.
  std::function<int(bool, uint8_t, int, int)> faultHook;
  // Inject after a write physically takes effect (e.g. ACKed MUX selection
  // followed by a failed STOP/idle check). -1/0 leave the result unchanged.
  std::function<int(uint8_t, int, int)> afterWriteHook;
  std::function<int(int, uint8_t)> sensorValueHook;
  std::function<int()> resetHook, clearHook;
  std::function<uint8_t(uint8_t)> muxReadHook;

  int begin() {
    ++beginCalls;
    actions.push_back({BEGIN, selected});
    return resetAndIsolate();
  }

  int resetAndIsolate() {
    ++resetCalls;
    actions.push_back({RESET, selected});
    delayMicroseconds(MOT_MUX_RESET_LOW_US + 100);
    if (resetHook) {
      const int code = resetHook();
      if (code != I2C_OK) return code;
    }
    if (!resetSucceeds) return I2C_TIMEOUT;
    mask = 0;
    selected = -1;
    busHeldLow = false;
    return I2C_OK;
  }

  int clearSelected() {
    ++clearCalls;
    actions.push_back({CLEAR, selected});
    lastPulses = linesIdle() ? 0 : 9;
    delayMicroseconds(120);
    if (clearHook) {
      const int code = clearHook();
      if (code != I2C_OK) return code;
    }
    if (!clearSucceeds) return I2C_BUS_LOW;
    busHeldLow = false;
    if (selected >= 0) channelHeldLow[static_cast<unsigned>(selected)] = false;
    return I2C_OK;
  }

  bool linesIdle() {
    return !busHeldLow && (selected < 0 || !channelHeldLow[static_cast<unsigned>(selected)]);
  }
  int sda() { return linesIdle() ? HIGH : LOW; }
  int scl() { return HIGH; }

  int write(uint8_t addr, const uint8_t* bytes, uint8_t length) {
    const int reg = length ? bytes[0] : -1;
    const int data = length > 1 ? bytes[1] : -1;
    const int ch = selected;
    int code = start(false, addr, ch, reg, length);
    if (code == I2C_OK) {
      if (addr == MOT_MUX_ADDR) {
        if (length != 1) throw std::runtime_error("MUX write must have one byte");
        const uint8_t value = bytes[0];
        if (value && (value & static_cast<uint8_t>(value - 1)))
          throw std::runtime_error("simultaneous same-address MUX channels opened");
        mask = value;
        selected = -1;
        for (unsigned i = 0; i < 8; ++i)
          if (value == (1U << i)) selected = static_cast<int>(i);
      } else if (addr == MOT_SENSOR_ADDR) {
        checkSensorSelected();
        ++sensorWrites[static_cast<unsigned>(ch)];
        if (!present[static_cast<unsigned>(ch)]) code = I2C_ADDRESS_ERROR;
        else if (length == 1 || length == 2) pointer[static_cast<unsigned>(ch)] = bytes[0];
        else throw std::runtime_error("unexpected sensor write shape");
      } else throw std::runtime_error("unexpected I2C address");
    }
    if (code == I2C_OK && afterWriteHook) {
      const int afterCode = afterWriteHook(addr, selected, reg);
      if (afterCode > I2C_OK) code = afterCode;
    }
    finish(false, addr, ch, reg, data, code);
    return code;
  }

  int read(uint8_t addr, uint8_t* bytes, uint8_t length) {
    const int ch = selected;
    const int reg = ch < 0 ? -1 : pointer[static_cast<unsigned>(ch)];
    int code = start(true, addr, ch, reg, length);
    if (code == I2C_OK) {
      if (length != 1) throw std::runtime_error("read must request exactly one byte");
      if (addr == MOT_MUX_ADDR) bytes[0] = muxReadHook ? muxReadHook(mask) : mask;
      else if (addr == MOT_SENSOR_ADDR) {
        checkSensorSelected();
        ++sensorReads[static_cast<unsigned>(ch)];
        if (!present[static_cast<unsigned>(ch)]) code = I2C_ADDRESS_ERROR;
        else bytes[0] = static_cast<uint8_t>(sensorValueHook
                         ? sensorValueHook(ch, static_cast<uint8_t>(reg))
                         : defaultValue(ch, static_cast<uint8_t>(reg)));
      } else throw std::runtime_error("unexpected I2C read address");
    }
    finish(true, addr, ch, reg, code == I2C_OK ? bytes[0] : -1, code);
    return code;
  }

 private:
  static int defaultValue(int ch, uint8_t reg) {
    if (reg == 0x00) return 88;
    if (reg == 0x01) return 91;
    if (reg == 0x02) return 0;
    if (reg == 0x17) return 40 + ch;
    if (reg == 0x14) return 17;
    if (reg == 0x13) return 9;
    return 0;
  }
  int start(bool reading, uint8_t addr, int ch, int reg, uint8_t length) {
    ++operationCount;
    if (wireClockTiming) {
      const uint32_t clocks = static_cast<uint32_t>(length + 1U) * 9U;
      delayMicroseconds((clocks * 1000000UL + MOT_I2C_CLOCK_HZ - 1) / MOT_I2C_CLOCK_HZ);
    } else delayMicroseconds(100);
    actions.push_back({reading ? READ : WRITE, ch});
    if (!linesIdle()) return I2C_BUS_LOW;
    if (faultHook) {
      const int code = faultHook(reading, addr, ch, reg);
      if (code >= 0) {
        if (code == I2C_TIMEOUT) delayMicroseconds(MOT_I2C_TIMEOUT_US);
        return code;
      }
    }
    return I2C_OK;
  }
  void finish(bool reading, uint8_t addr, int ch, int reg, int data, int code) {
    operations.push_back({reading, addr, ch, reg, data, code, millis(), micros()});
  }
  void checkSensorSelected() const {
    if (selected < 0 || mask != static_cast<uint8_t>(1U << selected))
      throw std::runtime_error("sensor transaction without exclusive MUX selection");
  }
};
