#pragma once
#include <cstdint>
#include <cstddef>
#include <string>
#include <algorithm>

struct FakeGigaUsb {
  bool attached = true, dtrValue = true;
  uint32_t capacity = 63, lastRequest = 0, calls = 0, baud = 0;
  std::string accepted, input;
  size_t inputOffset = 0;
  uint32_t availableCalls = 0, readCalls = 0;
  void begin(uint32_t value) { baud = value; }
  bool connected() { return attached; }
  bool dtr() { return dtrValue; }
  int available() { ++availableCalls; return static_cast<int>(input.size()-inputOffset); }
  int read() {
    ++readCalls;
    if (inputOffset>=input.size()) return -1;
    return static_cast<unsigned char>(input[inputOffset++]);
  }
  void send_nb(uint8_t* bytes, uint32_t length, uint32_t* actual, bool now) {
    ++calls; lastRequest = length;
    *actual = now && attached && dtrValue ? std::min(length, capacity) : 0;
    accepted.append(reinterpret_cast<const char*>(bytes), *actual);
  }
  // There is deliberately no blocking send(), write(), or conversion-to-bool.
};
inline FakeGigaUsb _SerialUSB;
