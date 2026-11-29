#include "Arduino.h"
#include "MockI2C.h"

#include <algorithm>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <fcntl.h>
#include <functional>
#include <iostream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <system_error>
#include <thread>
#include <unistd.h>

namespace {

// The subprocess's pipes stand in for USB. Only bytes accepted by write()
// advance the firmware's transmit cursor.
struct Wire {
  bool open = true;
  bool failed = false;
  bool calibration = false;
  size_t maxChunk = 63;
  size_t inputOffset = 0;
  std::string input;
  std::string line;
  std::function<void(std::string_view)> onLine;
};

Wire wire;

}  // namespace

class PipeTx {
 public:
  void begin(uint32_t) {}
  bool connected() const { return wire.open; }

  int readByte() {
    if (!wire.open) return -1;
    if (wire.calibration) {
      if (wire.inputOffset == wire.input.size()) return -1;
      return static_cast<unsigned char>(wire.input[wire.inputOffset++]);
    }
    uint8_t byte;
    const ssize_t count = ::read(STDIN_FILENO, &byte, 1);
    if (count == 1) return byte;
    if (count == 0) wire.open = false;
    if (count < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
      wire.open = false;
      wire.failed = true;
    }
    return -1;
  }

  size_t writeSome(const uint8_t* bytes, size_t size) {
    if (!wire.open) return 0;
    size = std::min(size, wire.maxChunk);
    const ssize_t count = wire.calibration ? static_cast<ssize_t>(size) : ::write(STDOUT_FILENO, bytes, size);
    if (count < 0) {
      if (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
        wire.open = false;
        wire.failed = true;
      }
      return 0;
    }
    if (wire.onLine) {
      for (ssize_t i = 0; i < count; ++i) {
        if (bytes[i] == '\n') {
          wire.onLine(wire.line);
          wire.line.clear();
        } else {
          wire.line.push_back(static_cast<char>(bytes[i]));
        }
      }
    }
    return static_cast<size_t>(count);
  }
};

#define MOT_I2C_BACKEND MockI2C
#define MOT_TX_BACKEND PipeTx
#include "../AutoSelectApp.h"

namespace {

enum class Scenario { Success, Zero, BusError };

Scenario parseScenario(std::string_view argument) {
  if (argument == "success") return Scenario::Success;
  if (argument == "zero") return Scenario::Zero;
  if (argument == "bus-error") return Scenario::BusError;
  throw std::invalid_argument("scenario must be success, zero or bus-error");
}

void setNonblocking(int fd) {
  const int flags = ::fcntl(fd, F_GETFL);
  if (flags < 0 || ::fcntl(fd, F_SETFL, flags | O_NONBLOCK) < 0)
    throw std::system_error(errno, std::generic_category(), "cannot configure harness pipe");
}

bool hasFullField(std::string_view line, std::string_view field) {
  constexpr std::string_view prefix = "#FULL ";
  if (line.substr(0, prefix.size()) != prefix) return false;
  line.remove_prefix(prefix.size());
  while (!line.empty()) {
    const size_t end = line.find(' ');
    if (line.substr(0, end) == field) return true;
    if (end == std::string_view::npos) break;
    line.remove_prefix(end + 1);
  }
  return false;
}

void tick(AutoSelectApp& app) {
  app.poll();
  delayMicroseconds(1000);
}

// Count resets from a successful ACK to END with the same app and mock bus.
// This identifies the last isolation reset without duplicating its algorithm.
unsigned finalResetIndex(size_t maxChunk) {
  wire.calibration = true;
  wire.maxChunk = maxChunk;
  AutoSelectApp app;
  app.begin();
  unsigned atAck = 0, atEnd = 0;
  bool ack = false, end = false;
  wire.onLine = [&](std::string_view line) {
    if (hasFullField(line, "event=ACK")) {
      atAck = app.bus.hardware.resetCalls;
      ack = true;
    }
    if (hasFullField(line, "event=END")) {
      if (!hasFullField(line, "result=complete"))
        throw std::runtime_error("FULL did not complete during isolation calibration");
      atEnd = app.bus.hardware.resetCalls;
      end = true;
    }
  };
  wire.input = "START\nHEADER\n";
  for (unsigned i = 0; i < 2000; ++i) tick(app);
  wire.input += "FULL 0123456789abcdef0123456789abcdef\n";
  for (unsigned i = 0; i < 200000 && !end; ++i) tick(app);
  if (!ack || !end || atEnd <= atAck)
    throw std::runtime_error("FULL did not expose a final isolation reset");
  wire = Wire{};
  fakeUs = 0;
  Serial = MockSerial{};
  return atEnd - atAck;
}

}  // namespace

// Keep stdin open until the expected transcript arrives. Closing it simulates
// unplugging USB and exits the subprocess.
int main(int argc, char** argv) {
  try {
    if (argc > 3) throw std::invalid_argument("usage: motion_wire_harness [scenario] [max-write-bytes]");
    const Scenario scenario = argc > 1 ? parseScenario(argv[1]) : Scenario::Success;
    size_t maxChunk = 63;
    if (argc > 2) {
      size_t end;
      maxChunk = std::stoul(argv[2], &end);
      if (argv[2][end] != '\0' || maxChunk < 1 || maxChunk > 63)
        throw std::invalid_argument("max-write-bytes must be in 1..63");
    }
    const unsigned failAt = scenario == Scenario::BusError ? finalResetIndex(maxChunk) : 0;
    std::signal(SIGPIPE, SIG_IGN);
    setNonblocking(STDIN_FILENO);
    setNonblocking(STDOUT_FILENO);
    wire.maxChunk = maxChunk;

    AutoSelectApp app;
    bool armed = false;
    unsigned resets = 0;
    if (scenario != Scenario::Success) {
      wire.onLine = [&](std::string_view line) {
        if (armed || !hasFullField(line, "event=ACK")) return;
        armed = true;
        if (scenario == Scenario::Zero) app.bus.hardware.present.fill(false);
        else app.bus.hardware.resetHook = [&] { return ++resets >= failAt ? I2C_TIMEOUT : I2C_OK; };
      };
    }
    app.begin();
    while (wire.open) {
      tick(app);
      std::this_thread::sleep_for(std::chrono::microseconds(100));
    }
    return wire.failed ? 1 : 0;
  } catch (const std::exception& error) {
    std::cerr << "motion_wire_harness: " << error.what() << '\n';
    return 1;
  }
}
