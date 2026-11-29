#pragma once
#include <Arduino.h>
#include <mbed.h>
#include "Config.h"

#if !defined(ARDUINO_GIGA) || !defined(CORE_CM7)
#error "This intermediate sketch requires Arduino GIGA R1 WiFi, Cortex-M7."
#endif
static_assert(MOT_MUX_RESET_PIN >= 0 && MOT_MUX_RESET_PIN < NUM_DIGITAL_PINS,
              "Select an exposed GIGA GPIO for MUX /RESET.");
static_assert(MOT_MUX_RESET_PIN != 20 && MOT_MUX_RESET_PIN != 21,
              "MUX /RESET cannot share SDA D20 or SCL D21.");
static_assert(MOT_I2C_CLOCK_HZ > 0 && MOT_I2C_CLOCK_HZ <= 400000UL,
              "MOT_I2C_CLOCK_HZ is a positive ceiling of at most 400 kHz.");
static_assert(MOT_MUX_RESET_LOW_US > 0 &&
              MOT_MUX_RESET_LOW_US + MOT_MUX_SETTLE_US < MOT_I2C_TIMEOUT_US,
              "RST pulse and settling must fit inside the I2C deadline.");

// Fixed default GIGA bus pins (Wire pin labels), used as GPIO rather than Wire.
// These permanent open-drain objects avoid Arduino pinMode's per-edge heap use.
// Output 1 is high impedance; all three lines need external 3.3 V pull-ups.
// Do not use Wire or another driver on D20/D21, or ordinary GPIO on D6 here.
class GigaGpio {
 public:
  void begin() {
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
    DWT->LAR = 0xC5ACCE55;
    DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
  }
  uint32_t nowUs() { return micros(); }
  uint32_t cycles() { return DWT->CYCCNT; }
  uint32_t clockHz() { return SystemCoreClock; }
  void delayUs(uint32_t us) { delayMicroseconds(us); }
  int sda() { return sda_.read(); }
  int scl() { return scl_.read(); }
  void sdaLow() { sda_.write(0); }
  void sdaRelease() { sda_.write(1); }
  void sclLow() { scl_.write(0); }
  void sclRelease() { scl_.write(1); }
  void resetLow() { rst_.write(0); }
  void resetRelease() { rst_.write(1); }
 private:
  mbed::DigitalInOut sda_{PB_11, PIN_OUTPUT, OpenDrainNoPull, 1};
  mbed::DigitalInOut scl_{PH_4, PIN_OUTPUT, OpenDrainNoPull, 1};
  mbed::DigitalInOut rst_{digitalPinToPinName(MOT_MUX_RESET_PIN), PIN_OUTPUT, OpenDrainNoPull, 1};
};
