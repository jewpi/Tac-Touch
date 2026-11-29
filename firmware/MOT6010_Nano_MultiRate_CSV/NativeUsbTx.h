#pragma once

#include <Arduino.h>

#if !defined(ARDUINO_SAMD_NANO_33_IOT) || !defined(__SAMD21G18A__)
#error "NativeUsbTx supports Arduino Nano 33 IoT (SAMD21) only."
#endif

#include "USB/USBAPI.h"
#include "USB/USBCore.h"
#include "USB/SAMD21_USBDevice.h"

#if !defined(CDC_ENABLED) || !defined(PLUGGABLE_USB_ENABLED)
#error "NativeUsbTx requires the SAMD native USB CDC implementation."
#endif

static_assert(EPX_SIZE == 64, "NativeUsbTx requires 64-byte USB CDC banks.");

// This object belongs to the installed Arduino SAMD USB core.
extern USBDevice_SAMD21G18x usbd;

// Nonblocking native USB CDC TX for Arduino SAMD core 1.8.14.
//
// Use this as the ONLY writer to SerialUSB: ordinary Serial.print/write/flush
// must not run alongside it, including in interrupt handlers. The caller owns
// its line queue and retries unsent bytes on a later loop iteration.
//
// Core layout: PluggableUSB starts at EP1; the one CDC module reserves EP1
// (notification IN), EP2 (data OUT), EP3 (data IN). Extra USB modules, including
// HID/MIDI, are unsupported. The endpoint table check below fails closed if
// that exact layout changes. Recheck this adapter when changing the SAMD core.
class NativeUsbTx {
 public:
  void begin(uint32_t baud) {
    // Native CDC begin() only configures the interface; it does not wait.
    SerialUSB.begin(baud);
  }

  bool connected() {
    // SerialUSB::operator bool() delays 10 ms in core 1.8.14. Do not use it.
    // USBDevice.connected() also delays; configured()+dtr() do not.
    return USBDevice.configured() && SerialUSB.dtr() && endpointLayoutMatches();
  }

  int readByte() {
    return connected() && SerialUSB.available()>0 ? SerialUSB.read() : -1;
  }

  size_t writeSome(const uint8_t* data, size_t length) {
    if (data == nullptr || length == 0) return 0;
    const uint32_t count = length > kMaxChunk ? kMaxChunk : length;

    // Serialize the core's descriptor/cache update against its USB ISR (USB
    // reconfiguration included). This section copies at most 63 bytes, has no
    // waits, and restores the caller's interrupt state rather than enabling
    // interrupts unconditionally.
    InterruptGuard guard;
    if (!USBDevice.configured() || !SerialUSB.dtr() || !endpointLayoutMatches()) {
      return 0;
    }

    const auto& endpoint = USB->DEVICE.DeviceEndpoint[kDataInEndpoint];
    if (endpoint.EPCFG.bit.EPTYPE1 != 3 || endpoint.EPSTATUS.bit.STALLRQ1) {
      return 0;
    }

    // Match the core's bank-ownership test, without its 70-ms wait. Never
    // overwrite a buffer still owned by USB hardware. TRCPT1 is meaningful
    // only together with BK1RDY; initially both flags may be clear.
    if (usbd.epBank1IsReady(kDataInEndpoint) &&
        !usbd.epBank1IsTransferComplete(kDataInEndpoint)) {
      return 0;
    }

    // Every chunk is short (<64 bytes), so no ZLP or deferred flush is needed.
    // armSend() only copies into the core-owned cache and sets its descriptor;
    // acknowledging completion and handing the bank to hardware are separate.
    usbd.epBank1DisableAutoZLP(kDataInEndpoint);
    USBDevice.armSend(kDataInEndpoint, data, count);
    usbd.epBank1AckTransferFailed(kDataInEndpoint);
    usbd.epBank1AckTransferComplete(kDataInEndpoint);
    __DMB();
    usbd.epBank1SetReady(kDataInEndpoint);
    return count;
  }

 private:
  static constexpr uint8_t kDataInEndpoint = 3;
  static constexpr uint32_t kMaxChunk = 63;

  class InterruptGuard {
   public:
    InterruptGuard() : savedPrimask_(__get_PRIMASK()) { __disable_irq(); }
    ~InterruptGuard() { __set_PRIMASK(savedPrimask_); }
    InterruptGuard(const InterruptGuard&) = delete;
    InterruptGuard& operator=(const InterruptGuard&) = delete;

   private:
    uint32_t savedPrimask_;
  };

  static bool endpointLayoutMatches() {
    // epBuffer() is the SAMD core's public PluggableUSB endpoint-table hook.
    // Checking EP4 rejects modules appended after CDC; checking EP1..3 also
    // rejects a module that was registered before CDC.
    return *static_cast<const unsigned int*>(epBuffer(1)) ==
               (USB_ENDPOINT_TYPE_INTERRUPT | USB_ENDPOINT_IN(0)) &&
           *static_cast<const unsigned int*>(epBuffer(2)) ==
               (USB_ENDPOINT_TYPE_BULK | USB_ENDPOINT_OUT(0)) &&
           *static_cast<const unsigned int*>(epBuffer(3)) ==
               (USB_ENDPOINT_TYPE_BULK | USB_ENDPOINT_IN(0)) &&
           *static_cast<const unsigned int*>(epBuffer(4)) == 0;
  }
};
