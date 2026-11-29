#pragma once

#include <Arduino.h>
#include "Types.h"

#if !defined(ARDUINO_SAMD_NANO_33_IOT)
#error "NanoI2C requires Arduino Nano 33 IoT (SAMD21, external I2C on SERCOM4)."
#endif

static_assert(MOT_MUX_RESET_PIN != SDA && MOT_MUX_RESET_PIN != SCL,
              "MUX /RESET GPIO must be different from SDA and SCL.");
static_assert(MOT_MUX_RESET_PIN < NUM_DIGITAL_PINS,
              "MUX /RESET must use an exposed Nano GPIO.");
static_assert(MOT_I2C_CLOCK_HZ > 0 && MOT_I2C_CLOCK_HZ <= 400000UL,
              "TCA9548A I2C clock must be positive and at most 400 kHz.");
static_assert(MOT_MUX_RESET_LOW_US > 0 &&
              MOT_MUX_RESET_LOW_US + MOT_MUX_SETTLE_US < MOT_I2C_TIMEOUT_US,
              "MUX reset pulse and settle time must fit inside the I2C timeout.");

// Polling driver for the Nano's external I2C bus only. It does not call Wire,
// install an ISR, disable global interrupts, or modify installed Arduino files.
// Every hardware wait shares a micros()-based deadline. Timeout includes START,
// address/data, synchronization, STOP and the physical return to bus idle.
// This implementation is single-controller: do not attach a second I2C master.
class NanoI2C {
 public:
  uint8_t lastPulses = 0;

  int begin() { return resetAndIsolate(); }

  int sda() { return digitalRead(SDA); }
  int scl() { return digitalRead(SCL); }
  bool linesIdle() { return sda() == HIGH && scl() == HIGH; }

  int resetAndIsolate() {
    ready_ = false;
    lastPulses = 0;
    const uint32_t started = micros();
    // This GPIO operation can disconnect a stuck target without an I2C write.
    // LOW then high impedance: the external 3.3 V resistor supplies HIGH.
    digitalWrite(MOT_MUX_RESET_PIN, LOW);
    pinMode(MOT_MUX_RESET_PIN, OUTPUT);
    delayMicroseconds(MOT_MUX_RESET_LOW_US);
    pinMode(MOT_MUX_RESET_PIN, INPUT);
    delayMicroseconds(MOT_MUX_SETTLE_US);
    if (expired(started)) return I2C_TIMEOUT;

    int code = enableClock(started);
    if (code != I2C_OK) return code;
    code = disableAndReset(started);
    if (code != I2C_OK) return code;
    releaseLines();
    code = waitLinesHigh(started);
    if (code != I2C_OK) return code;
    return configure(started);
  }

  // Keep the currently selected MUX path connected while clocking the target.
  // A successful clear does not imply that the sensor is initialized or that
  // its partly consumed motion registers still form a valid sample.
  int clearSelected() {
    ready_ = false;
    lastPulses = 0;
    const uint32_t started = micros();
    int code = enableClock(started);
    if (code != I2C_OK) return code;
    code = disableAndReset(started);
    if (code != I2C_OK) return code;
    releaseLines();
    code = waitPinHigh(SCL, started);
    if (code != I2C_OK) return clearFailure(code);
    if (sda() != HIGH) {
      // A HIGH sampled inside a byte can be a data bit. Finish all nine clocks.
      for (uint8_t pulse = 0; pulse < 9; ++pulse) {
        pullLow(SCL);
        delayMicroseconds(5);
        releasePin(SCL);
        code = waitPinHigh(SCL, started);
        if (code != I2C_OK) return clearFailure(code);
        delayMicroseconds(5);
        ++lastPulses;
        if (expired(started)) return clearFailure(I2C_TIMEOUT);
      }
    }

    // STOP: SDA LOW while SCL LOW, release SCL, then release SDA.
    pullLow(SCL);
    delayMicroseconds(5);
    pullLow(SDA);
    delayMicroseconds(5);
    releasePin(SCL);
    code = waitPinHigh(SCL, started);
    if (code != I2C_OK) return clearFailure(code);
    delayMicroseconds(5);
    releasePin(SDA);
    code = waitLinesHigh(started);
    if (code != I2C_OK) return clearFailure(code);
    delayMicroseconds(5);
    code = configure(started);
    if (code != I2C_OK) ready_ = false;
    return code;
  }

  int write(uint8_t address, const uint8_t* bytes, uint8_t length) {
    if (address > 0x7F || (length && !bytes)) return I2C_BUFFER_ERROR;
    const uint32_t started = micros();
    int code = prepare(started);
    if (code != I2C_OK) return code;
    SERCOM4->I2CM.CTRLB.bit.ACKACT = 0;
    code = waitSync(SERCOM_I2CM_SYNCBUSY_SYSOP, started);
    if (code != I2C_OK) return transferFailure(code, started);
    SERCOM4->I2CM.ADDR.reg = static_cast<uint32_t>(address) << 1;
    code = waitTransfer(false, true, started);
    if (code != I2C_OK) return transferFailure(code, started);
    for (uint8_t index = 0; index < length; ++index) {
      SERCOM4->I2CM.DATA.reg = bytes[index];
      code = waitTransfer(false, false, started);
      if (code != I2C_OK) return transferFailure(code, started);
    }
    return stop(started);
  }

  int read(uint8_t address, uint8_t* bytes, uint8_t length) {
    if (address > 0x7F || !bytes || length == 0) return I2C_BUFFER_ERROR;
    const uint32_t started = micros();
    int code = prepare(started);
    if (code != I2C_OK) return code;
    // Smart mode is disabled. Reading DATA does not itself send an ACK.
    SERCOM4->I2CM.CTRLB.bit.ACKACT = 0;
    code = waitSync(SERCOM_I2CM_SYNCBUSY_SYSOP, started);
    if (code != I2C_OK) return transferFailure(code, started);
    SERCOM4->I2CM.ADDR.reg = (static_cast<uint32_t>(address) << 1) | 1U;
    for (uint8_t index = 0; index < length; ++index) {
      code = waitTransfer(true, index == 0, started);
      if (code != I2C_OK) return transferFailure(code, started);
      const bool last = index == length - 1;
      SERCOM4->I2CM.CTRLB.bit.ACKACT = last ? 1 : 0;
      code = waitSync(SERCOM_I2CM_SYNCBUSY_SYSOP, started);
      if (code != I2C_OK) return transferFailure(code, started);
      bytes[index] = SERCOM4->I2CM.DATA.reg;
      if (last) return stop(started); // Explicit final-byte NACK + STOP.
      SERCOM4->I2CM.CTRLB.bit.CMD = 2; // ACK and receive the next byte.
      code = waitSync(SERCOM_I2CM_SYNCBUSY_SYSOP, started);
      if (code != I2C_OK) return transferFailure(code, started);
    }
    return I2C_SHORT_READ;
  }

 private:
  bool ready_ = false;

  // The standard Nano core provides GCLK0 at F_CPU and GCLK3 at 8 MHz. Use
  // GCLK3 for low rates which exceed the 8-bit BAUD range at 48 MHz; do not
  // reconfigure the clock generators shared by other peripherals.
  static constexpr bool slowClock_ = F_CPU / (2UL * MOT_I2C_CLOCK_HZ) > 263UL;
  static constexpr uint32_t referenceHz_ = slowClock_ ? 8000000UL : F_CPU;
  static constexpr int32_t baud_ =
      static_cast<int32_t>(referenceHz_ / (2UL * MOT_I2C_CLOCK_HZ)) - 5 -
      static_cast<int32_t>(((referenceHz_ / 1000000UL) * 125UL) / 2000UL);
  static_assert(baud_ >= 0 && baud_ <= 255,
                "Requested I2C rate is outside the Nano polling driver's BAUD range.");

  static bool expired(uint32_t started) {
    return static_cast<uint32_t>(micros() - started) >= MOT_I2C_TIMEOUT_US;
  }

  int enableClock(uint32_t started) {
    NVIC_DisableIRQ(SERCOM4_IRQn);
    NVIC_ClearPendingIRQ(SERCOM4_IRQn);
    PM->APBCMASK.reg |= PM_APBCMASK_SERCOM4;
    while (GCLK->STATUS.reg & GCLK_STATUS_SYNCBUSY) {
      if (expired(started)) return I2C_TIMEOUT;
    }
    GCLK->CLKCTRL.reg = GCLK_CLKCTRL_ID(GCM_SERCOM4_CORE) |
        (slowClock_ ? GCLK_CLKCTRL_GEN_GCLK3 : GCLK_CLKCTRL_GEN_GCLK0) |
        GCLK_CLKCTRL_CLKEN;
    while (GCLK->STATUS.reg & GCLK_STATUS_SYNCBUSY) {
      if (expired(started)) return I2C_TIMEOUT;
    }
    return expired(started) ? I2C_TIMEOUT : I2C_OK;
  }

  int waitSync(uint32_t mask, uint32_t started) {
    while (SERCOM4->I2CM.SYNCBUSY.reg & mask) {
      if (expired(started)) { ready_ = false; return I2C_TIMEOUT; }
    }
    if (expired(started)) { ready_ = false; return I2C_TIMEOUT; }
    return I2C_OK;
  }

  int waitReset(uint32_t started) {
    while ((SERCOM4->I2CM.CTRLA.reg & SERCOM_I2CM_CTRLA_SWRST) ||
           (SERCOM4->I2CM.SYNCBUSY.reg & SERCOM_I2CM_SYNCBUSY_SWRST)) {
      if (expired(started)) return I2C_TIMEOUT;
    }
    return expired(started) ? I2C_TIMEOUT : I2C_OK;
  }

  int disableAndReset(uint32_t started) {
    int code = waitReset(started);
    if (code != I2C_OK) return code;
    code = waitSync(SERCOM_I2CM_SYNCBUSY_ENABLE, started);
    if (code != I2C_OK) return code;
    SERCOM4->I2CM.INTENCLR.reg = SERCOM_I2CM_INTENCLR_MASK;
    if (SERCOM4->I2CM.CTRLA.reg & SERCOM_I2CM_CTRLA_ENABLE) {
      SERCOM4->I2CM.CTRLA.bit.ENABLE = 0;
      code = waitSync(SERCOM_I2CM_SYNCBUSY_ENABLE, started);
      if (code != I2C_OK) return code;
    }
    SERCOM4->I2CM.CTRLA.reg = SERCOM_I2CM_CTRLA_SWRST;
    return waitReset(started);
  }

  int configure(uint32_t started) {
    if (expired(started)) return I2C_TIMEOUT;
    SERCOM4->I2CM.CTRLA.reg = SERCOM_I2CM_CTRLA_MODE_I2C_MASTER;
    SERCOM4->I2CM.CTRLB.reg = 0; // No smart mode: ACK/NACK is explicit.
    SERCOM4->I2CM.BAUD.reg = static_cast<uint8_t>(baud_);
    connectPin(SDA);
    connectPin(SCL);
    SERCOM4->I2CM.CTRLA.bit.ENABLE = 1;
    int code = waitSync(SERCOM_I2CM_SYNCBUSY_ENABLE, started);
    if (code != I2C_OK) return code;
    // Initialization is allowed only after physical lines are HIGH. Never
    // force BUSSTATE to IDLE to conceal a stuck target during a transaction.
    if (!linesIdle()) return I2C_BUS_LOW;
    SERCOM4->I2CM.STATUS.reg = SERCOM_I2CM_STATUS_BUSSTATE(1);
    code = waitSync(SERCOM_I2CM_SYNCBUSY_SYSOP, started);
    if (code != I2C_OK) return code;
    if (SERCOM4->I2CM.STATUS.bit.BUSSTATE != 1) return I2C_OTHER_ERROR;
    ready_ = true;
    return I2C_OK;
  }

  int waitPinHigh(uint8_t pin, uint32_t started) {
    const uint32_t lineStarted = micros();
    while (digitalRead(pin) != HIGH) {
      if (expired(started)) return I2C_TIMEOUT;
      if (static_cast<uint32_t>(micros() - lineStarted) >= MOT_BUS_IDLE_TIMEOUT_US)
        return I2C_BUS_LOW;
      delayMicroseconds(1);
    }
    return expired(started) ? I2C_TIMEOUT : I2C_OK;
  }

  int waitLinesHigh(uint32_t started) {
    const uint32_t lineStarted = micros();
    while (!linesIdle()) {
      if (expired(started)) return I2C_TIMEOUT;
      if (static_cast<uint32_t>(micros() - lineStarted) >= MOT_BUS_IDLE_TIMEOUT_US)
        return I2C_BUS_LOW;
      delayMicroseconds(1);
    }
    return expired(started) ? I2C_TIMEOUT : I2C_OK;
  }

  int prepare(uint32_t started) {
    if (!ready_) return I2C_OTHER_ERROR;
    int code = waitSync(SERCOM_I2CM_SYNCBUSY_SYSOP, started);
    if (code != I2C_OK) return code;
    code = waitLinesHigh(started);
    if (code != I2C_OK) return code;
    const uint16_t status = SERCOM4->I2CM.STATUS.reg;
    if ((status & (SERCOM_I2CM_STATUS_BUSERR | SERCOM_I2CM_STATUS_ARBLOST)) ||
        SERCOM4->I2CM.STATUS.bit.BUSSTATE != 1) {
      ready_ = false;
      return I2C_OTHER_ERROR;
    }
    return I2C_OK;
  }

  int waitTransfer(bool reading, bool addressPhase, uint32_t started) {
    int code = waitSync(SERCOM_I2CM_SYNCBUSY_SYSOP, started);
    if (code != I2C_OK) return code;
    while (true) {
      if (expired(started)) { ready_ = false; return I2C_TIMEOUT; }
      const uint16_t status = SERCOM4->I2CM.STATUS.reg;
      const uint8_t flags = SERCOM4->I2CM.INTFLAG.reg;
      if (status & (SERCOM_I2CM_STATUS_BUSERR | SERCOM_I2CM_STATUS_ARBLOST))
        return I2C_OTHER_ERROR;
      if (flags & SERCOM_I2CM_INTFLAG_ERROR) return I2C_OTHER_ERROR;
      if (reading && (flags & SERCOM_I2CM_INTFLAG_SB)) {
        return SERCOM4->I2CM.STATUS.bit.BUSSTATE == 2 ? I2C_OK : I2C_OTHER_ERROR;
      }
      if (flags & SERCOM_I2CM_INTFLAG_MB) {
        if (status & SERCOM_I2CM_STATUS_RXNACK)
          return addressPhase ? I2C_ADDRESS_ERROR : I2C_DATA_ERROR;
        if (reading) return I2C_OTHER_ERROR;
        return SERCOM4->I2CM.STATUS.bit.BUSSTATE == 2 ? I2C_OK : I2C_OTHER_ERROR;
      }
    }
  }

  int stop(uint32_t started) {
    if (expired(started)) { ready_ = false; return I2C_TIMEOUT; }
    SERCOM4->I2CM.CTRLB.bit.CMD = 3;
    int code = waitSync(SERCOM_I2CM_SYNCBUSY_SYSOP, started);
    if (code != I2C_OK) return code;
    // An error can also leave BUSSTATE already IDLE. Check it independently
    // of the loop below, including the interval after physical line release.
    if (busFault()) { ready_ = false; return I2C_OTHER_ERROR; }
    while (SERCOM4->I2CM.STATUS.bit.BUSSTATE != 1) {
      if (expired(started)) { ready_ = false; return I2C_TIMEOUT; }
      if (busFault()) {
        ready_ = false;
        return I2C_OTHER_ERROR;
      }
    }
    code = waitLinesHigh(started);
    if (code != I2C_OK) { ready_ = false; return code; }
    if (busFault()) { ready_ = false; return I2C_OTHER_ERROR; }
    if (expired(started)) { ready_ = false; return I2C_TIMEOUT; }
    return I2C_OK;
  }

  static bool busFault() {
    return (SERCOM4->I2CM.STATUS.reg &
            (SERCOM_I2CM_STATUS_BUSERR | SERCOM_I2CM_STATUS_ARBLOST)) ||
           (SERCOM4->I2CM.INTFLAG.reg & SERCOM_I2CM_INTFLAG_ERROR);
  }

  int transferFailure(int code, uint32_t started) {
    if (code == I2C_TIMEOUT || expired(started)) {
      ready_ = false;
      return I2C_TIMEOUT;
    }
    // Only the owning controller can request STOP. After arbitration loss,
    // leave recovery to the caller rather than interfering with another owner.
    if (SERCOM4->I2CM.STATUS.bit.BUSSTATE == 2 &&
        !(SERCOM4->I2CM.STATUS.reg & SERCOM_I2CM_STATUS_ARBLOST)) {
      const int stopped = stop(started);
      if (stopped != I2C_OK) return stopped;
    } else if (SERCOM4->I2CM.STATUS.bit.BUSSTATE != 1) {
      ready_ = false;
    }
    if (code == I2C_OTHER_ERROR) ready_ = false;
    return code;
  }

  static void connectPin(uint8_t pin) {
    const PinDescription& desc = g_APinDescription[pin];
    PortGroup& port = PORT->Group[desc.ulPort];
    const uint8_t shift = (desc.ulPin & 1) ? 4 : 0;
    port.PMUX[desc.ulPin >> 1].reg =
        (port.PMUX[desc.ulPin >> 1].reg & ~(0xFU << shift)) |
        (PORT_PMUX_PMUXE_D_Val << shift); // PB08/PB09: SERCOM4 function D.
    port.PINCFG[desc.ulPin].reg = PORT_PINCFG_PMUXEN | PORT_PINCFG_INEN;
  }

  static void releasePin(uint8_t pin) {
    const PinDescription& desc = g_APinDescription[pin];
    PortGroup& port = PORT->Group[desc.ulPort];
    const uint32_t mask = 1UL << desc.ulPin;
    port.DIRCLR.reg = mask;
    port.OUTCLR.reg = mask;
    port.PINCFG[desc.ulPin].reg = PORT_PINCFG_INEN;
  }

  static void pullLow(uint8_t pin) {
    const PinDescription& desc = g_APinDescription[pin];
    PortGroup& port = PORT->Group[desc.ulPort];
    const uint32_t mask = 1UL << desc.ulPin;
    port.OUTCLR.reg = mask;
    port.DIRSET.reg = mask;
  }

  static void releaseLines() { releasePin(SDA); releasePin(SCL); }
  int clearFailure(int code) { releaseLines(); ready_ = false; return code; }
};
