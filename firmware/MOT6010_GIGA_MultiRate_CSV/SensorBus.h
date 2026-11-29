#pragma once
#include <Arduino.h>
#include "Types.h"
#include "LogPort.h"
#ifndef MOT_I2C_BACKEND
#include "GigaI2C.h"
#define MOT_I2C_BACKEND GigaI2C
#endif

class SensorBus {
 public:
  MOT_I2C_BACKEND hardware;
  Failure lastFailure, firstSystemFailure;
  bool available = false;
  int8_t selectedChannel = -1;
  uint32_t events = 0, calls = 0, failedTransfers = 0;
  uint32_t resetAttempts = 0, verifiedResets = 0, clearAttempts = 0, clearSuccesses = 0;

  void prefix(int ch, const char* stage, const char* event) {
    MOT_LOG.print('['); MOT_LOG.print(millis()); MOT_LOG.print(" ms #");
    MOT_LOG.print(++events); MOT_LOG.print("] ");
    if (ch < 0) MOT_LOG.print("SYS"); else { MOT_LOG.print("CH"); MOT_LOG.print(ch); }
    MOT_LOG.print(" | "); MOT_LOG.print(stage); MOT_LOG.print(" | "); MOT_LOG.print(event);
  }

  void failure(int ch, const char* stage, const char* operation, int reg,
               int code, uint8_t attempt) {
    Failure f;
    f.valid = true; f.channel = ch; f.stage = stage; f.operation = operation;
    f.reg = reg; f.code = code; f.attempt = attempt;
    f.atMs = millis(); f.event = events + 1;
    lastFailure = f;
    if (ch < 0 && !firstSystemFailure.valid) firstSystemFailure = f;
    prefix(ch, stage, "ERROR");
    MOT_LOG.print(" operation="); MOT_LOG.print(operation);
    MOT_LOG.print(" reg="); hexByte(reg);
    MOT_LOG.print(" attempt="); MOT_LOG.print(attempt);
    MOT_LOG.print('/'); MOT_LOG.print(MOT_I2C_MAX_ATTEMPTS);
    MOT_LOG.print(" code="); MOT_LOG.print(code); MOT_LOG.print(' '); MOT_LOG.print(i2cCodeName(code));
    MOT_LOG.print(" SDA="); MOT_LOG.print(hardware.sda());
    MOT_LOG.print(" SCL="); MOT_LOG.println(hardware.scl());
  }

  static void hexByte(int value) {
    if (value < 0) { MOT_LOG.print("--"); return; }
    MOT_LOG.print("0x"); if (value < 16) MOT_LOG.print('0'); MOT_LOG.print(value, HEX);
  }

  int transfer(int ch, const char* stage, bool reading, uint8_t addr,
               uint8_t* data, uint8_t length, int reg, uint8_t attempt) {
    if (!available) {
      failure(-1, stage, "bus_unavailable", reg, I2C_BUS_LOW, attempt);
      return I2C_BUS_LOW;
    }
    const uint32_t id = ++calls, started = micros();
    if (MOT_TRACE_IO) {
      prefix(ch, stage, "BEGIN"); MOT_LOG.print(" call_id="); MOT_LOG.print(id);
      MOT_LOG.print(reading ? " read addr=" : " write addr="); hexByte(addr);
      MOT_LOG.print(" reg="); hexByte(reg);
      MOT_LOG.print(" attempt="); MOT_LOG.println(attempt); MOT_LOG.flush();
    }
    const int code = reading ? hardware.read(addr, data, length) : hardware.write(addr, data, length);
    if (MOT_TRACE_IO) {
      prefix(ch, stage, "END"); MOT_LOG.print(" call_id="); MOT_LOG.print(id);
      MOT_LOG.print(" code="); MOT_LOG.print(code);
      MOT_LOG.print(" elapsed_us="); MOT_LOG.println(static_cast<uint32_t>(micros() - started));
    }
    if (code != I2C_OK) {
      ++failedTransfers;
      // An upstream MUX address/data failure with released lines is not a
      // sensor failure. LOW lines after selecting a target still name that path.
      const int origin = addr == MOT_MUX_ADDR && hardware.linesIdle() ? -1 : ch;
      failure(origin, stage, reading ? "read" : "write", reg, code, attempt);
      if (!hardware.linesIdle() || code == I2C_TIMEOUT || code == I2C_OTHER_ERROR)
        available = false;
    }
    return code;
  }

  bool mask(int ch, uint8_t value, const char* stage, uint8_t attempt) {
    uint8_t data = value;
    // A MUX can connect the target at STOP before the driver notices its LOW
    // lines. Keep that possible path so recovery clocks reach it before /RST.
    if (value != 0) selectedChannel = ch;
    if (transfer(ch, stage, false, MOT_MUX_ADDR, &data, 1, -1, attempt)) return false;
    selectedChannel = value == 0 ? -1 : ch;
    delayMicroseconds(MOT_MUX_SETTLE_US);
    data = 0;
    if (transfer(ch, stage, true, MOT_MUX_ADDR, &data, 1, -1, attempt)) return false;
    if (data != value) {
      available = false;
      failure(-1, stage, "mux_verify", -1, I2C_MUX_MISMATCH, attempt);
      return false;
    }
    return true;
  }
  bool select(uint8_t ch, const char* stage, uint8_t attempt) {
    // A LOW upstream bus before selection is a system fault, not a new sensor failure.
    if (!available || !hardware.linesIdle()) {
      available = false;
      failure(selectedChannel, stage, "before_select", -1, I2C_BUS_LOW, attempt);
      return false;
    }
    return mask(ch, static_cast<uint8_t>(1U << ch), stage, attempt);
  }
  bool off(int ch, const char* stage, uint8_t attempt) { return mask(ch, 0, stage, attempt); }
  bool writeReg(uint8_t ch, uint8_t reg, uint8_t value, const char* stage, uint8_t attempt) {
    uint8_t bytes[2] = {reg, value};
    return transfer(ch, stage, false, MOT_SENSOR_ADDR, bytes, 2, reg, attempt) == I2C_OK;
  }
  bool readReg(uint8_t ch, uint8_t reg, uint8_t& value, const char* stage, uint8_t attempt) {
    uint8_t pointer = reg;
    if (transfer(ch, stage, false, MOT_SENSOR_ADDR, &pointer, 1, reg, attempt)) return false;
    return transfer(ch, stage, true, MOT_SENSOR_ADDR, &value, 1, reg, attempt) == I2C_OK;
  }

  bool resetAndVerify(const char* stage) {
    ++resetAttempts;
    prefix(-1, stage, "RESET_BEGIN"); MOT_LOG.print(" RST=D"); MOT_LOG.println(MOT_MUX_RESET_PIN);
    MOT_LOG.flush();
    const int code = hardware.resetAndIsolate();
    selectedChannel = -1;
    available = code == I2C_OK;
    if (!available) failure(-1, stage, "reset_controller_mux", -1, code, 1);
    if (available) available = off(-1, "reset_mux_off_verify", 1);
    if (available) ++verifiedResets;
    prefix(-1, stage, "RESET_END");
    MOT_LOG.print(" result="); MOT_LOG.print(available ? "READY" : "BLOCKED");
    MOT_LOG.print(" SDA="); MOT_LOG.print(hardware.sda());
    MOT_LOG.print(" SCL="); MOT_LOG.println(hardware.scl());
    return available;
  }

  bool recover(const char* stage) {
    // Clock clear must happen BEFORE /RESET, while the offending target is connected.
    if (selectedChannel >= 0) {
      ++clearAttempts;
      const int code = hardware.clearSelected();
      if (code == I2C_OK) ++clearSuccesses;
      prefix(selectedChannel, stage, "BUS_CLEAR");
      MOT_LOG.print(" result="); MOT_LOG.print(i2cCodeName(code));
      MOT_LOG.print(" pulses="); MOT_LOG.println(hardware.lastPulses);
    }
    // Even an unrecoverable target can be physically isolated by MUX /RESET.
    return resetAndVerify(stage);
  }
};
