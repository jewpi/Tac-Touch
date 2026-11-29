#pragma once
#include <Arduino.h>
#if !defined(ARDUINO_GIGA) || !defined(CORE_CM7)
#error "GigaUsbTx requires GIGA R1 WiFi Cortex-M7 / mbed_giga 4.6.0."
#endif
#include "USB/PluggableUSBSerial.h"

// Core 4.6.0 USBCDC::send_nb copies only available bytes, or accepts zero when
// its current USB transfer is pending. It never waits for the host's IN token.
// Use as the only CDC writer; Serial.print/write/send are blocking alternatives.
class GigaUsbTx {
 public:
  void begin(uint32_t baud) { _SerialUSB.begin(baud); }
  bool connected() { return _SerialUSB.connected() && _SerialUSB.dtr(); }
  int readByte() { return connected() && _SerialUSB.available()>0 ? _SerialUSB.read() : -1; }
  size_t writeSome(const uint8_t* bytes, size_t length) {
    if (!bytes || !length || !connected()) return 0;
    // One finite core call per poll. send_nb copies into the core-owned buffer.
    const uint32_t count = length > 63 ? 63 : static_cast<uint32_t>(length);
    uint32_t actual = 0;
    _SerialUSB.send_nb(const_cast<uint8_t*>(bytes), count, &actual, true);
    return actual <= count ? actual : 0;
  }
};
