#pragma once
#include "Arduino.h"
#include <algorithm>
#include <functional>
#include <string>

struct MockTxState {
  bool connected = true, writable = true;
  size_t maxChunk = 63;
  uint32_t baud = 0;
  uint64_t calls = 0, acceptedBytes = 0;
  uint32_t costUs = 0;
  std::string bytes, input;
  size_t inputOffset = 0;
  std::function<void(const std::string&)> onWrite;
};
inline MockTxState mockTx;

// Nonblocking transport contract. All instances intentionally share state so
// singleton output can be reset between host cases without exposing internals.
class MockTx {
 public:
  void begin(uint32_t baud) { mockTx.baud = baud; }
  bool connected() { return mockTx.connected; }
  int readByte() {
    if (!mockTx.connected || mockTx.inputOffset>=mockTx.input.size()) return -1;
    return static_cast<unsigned char>(mockTx.input[mockTx.inputOffset++]);
  }
  size_t writeSome(const uint8_t* data, size_t length) {
    ++mockTx.calls;
    fakeUs += mockTx.costUs;
    if (!mockTx.connected || !mockTx.writable || !length) return 0;
    const size_t count = std::min(length, mockTx.maxChunk);
    const std::string part(reinterpret_cast<const char*>(data), count);
    mockTx.bytes += part;
    mockTx.acceptedBytes += count;
    if (mockTx.onWrite) mockTx.onWrite(part);
    return count;
  }
};
