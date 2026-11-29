#include "Arduino.h"
#include "MockI2C.h"
#include "MockTx.h"
#define MOT_I2C_BACKEND MockI2C
#define MOT_TX_BACKEND MockTx
#include "../AutoSelectApp.h"
#include <algorithm>
#include <array>
#include <functional>
#include <iostream>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

// Exercise the actual app, parser and line writer through their wire boundary.
// This fake bus/USB suite is not a board build or an electrical sensor test.
static unsigned cases = 0;
static const std::string session = "0123456789abcdef";
static void check(bool ok, const char* reason) {
  if (!ok) throw std::runtime_error(reason);
}
static void test(const char* name, const std::function<void()>& body) {
  fakeUs = 0; busLow = false; digitalReadHook = nullptr;
  serialTextHook = nullptr; pinModes.clear(); Serial = MockSerial{};
  mockTx = MockTxState{};
  body(); ++cases; std::cout << "PASS " << name << '\n';
}
using Fields = std::map<std::string, std::string>;
static Fields fields(const std::string& line) {
  Fields result; std::istringstream in(line);
  for (std::string word; in >> word;) {
    const auto at = word.find('=');
    if (at != std::string::npos) result[word.substr(0, at)] = word.substr(at + 1);
  }
  return result;
}
static bool matches(const std::string& line, const char* event,
                    const std::string& job = "") {
  if (line.rfind("#CHECK ", 0) != 0) return false;
  const auto f = fields(line);
  const auto e = f.find("event"), j = f.find("job");
  return e != f.end() && e->second == event &&
      (job.empty() || (j != f.end() && j->second == job));
}
static std::vector<std::string> lines(const std::string& wire) {
  std::vector<std::string> result;
  for (size_t start = 0, end; (end = wire.find('\n', start)) != std::string::npos;
       start = end + 1) {
    auto line = wire.substr(start, end - start);
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (!line.empty()) result.push_back(line);
  }
  return result;
}
static std::string lastEvent(const char* event, const std::string& job = "") {
  std::string result;
  for (const auto& line : lines(mockTx.bytes))
    if (matches(line, event, job)) result = line;
  return result;
}
static bool error(const char* reason) {
  for (const auto& line : lines(mockTx.bytes)) {
    if (!matches(line, "ERROR")) continue;
    const auto f = fields(line);
    const auto r = f.find("reason");
    if (r != f.end() && r->second == reason) return true;
  }
  return false;
}
static void pumps(AutoSelectApp& app, unsigned count, uint32_t stepUs = 50) {
  for (unsigned i = 0; i < count; ++i) { app.poll(); delayMicroseconds(stepUs); }
}
static void until(AutoSelectApp& app, const std::function<bool()>& done,
                  const char* reason, unsigned limit = 12000, uint32_t stepUs = 50) {
  for (unsigned i = 0; i < limit && !done(); ++i) {
    app.poll(); delayMicroseconds(stepUs);
  }
  check(done(), reason);
}
static void drain() { for (unsigned i = 0; i < 4000; ++i) csvOutput().poll(); }
static std::string command(const char* verb, uint32_t job,
                           const std::string& token = session) {
  return "CHECK/1 " + std::string(verb) + " " + token + " " +
      std::to_string(job) + "\n";
}
static void bind(AutoSelectApp& app) {
  mockTx.input += "CHECK/1 BIND " + session + "\n";
  until(app, [] { return !lastEvent("BOUND").empty(); }, "BIND did not return BOUND");
  check(fields(lastEvent("BOUND")).at("session") == session, "BIND changed the session nonce");
  drain(); mockTx.bytes.clear();
}
static void boot(AutoSelectApp& app) { app.begin(); drain(); bind(app); }
static std::vector<long long> counters(const AutoSelectApp& app) {
  std::vector<long long> out{app.scans, app.qualifiedCount};
  for (uint8_t i = 0; i < app.qualifiedCount; ++i) out.push_back(app.qualifiedChannels[i]);
  for (const auto& c : app.channel) out.insert(out.end(), {
      c.qualification, c.qualifyValid, c.qualifyQualityValid, c.qualifyRetries,
      c.qualifyElapsedMs, c.valid, c.gap, c.windowValid, c.windowGap,
      c.sumX, c.sumY, c.qualityValid, c.qualityGap, c.qualityGeneration,
      c.windowQualityValid, c.windowQualityGap, c.windowQualityMissed, c.qualityMissed,
      c.recoveryAttempts, c.recoveries, c.reinitCompleted});
  return out;
}
struct Capture {
  AutoSelectApp& app;
  std::string pending;
  std::vector<std::string> output;
  std::vector<long long> atAck, atEnd;
  size_t ackOperations = 0, endOperations = 0;
  bool ack = false, ended = false;
  std::function<void()> onEnd;
  explicit Capture(AutoSelectApp& value) : app(value) {
    mockTx.onWrite = [this](const std::string& part) {
      pending += part;
      for (size_t end; (end = pending.find('\n')) != std::string::npos;) {
        const auto line = pending.substr(0, end); pending.erase(0, end + 1);
        if (line.empty()) continue;
        output.push_back(line);
        if (matches(line, "ACK", "1") && !ack) {
          ack = true; ackOperations = app.bus.hardware.operations.size(); atAck = counters(app);
        }
        if (matches(line, "END", "1") && !ended) {
          ended = true; endOperations = app.bus.hardware.operations.size(); atEnd = counters(app);
          if (onEnd) onEnd();
        }
      }
    };
  }
};
static unsigned reads(const MockI2C& bus, int ch, int reg, size_t first, size_t end) {
  unsigned count = 0;
  for (size_t i = first; i < end; ++i) {
    const auto& o = bus.operations[i];
    count += o.reading && o.addr == MOT_SENSOR_ADDR && o.ch == ch &&
        o.reg == reg && o.code == I2C_OK;
  }
  return count;
}
static void noReinitialize(const MockI2C& bus, size_t first, size_t end) {
  for (size_t i = first; i < end; ++i) {
    const auto& o = bus.operations[i];
    if (!o.reading && o.addr == MOT_SENSOR_ADDR && o.data >= 0)
      check(o.reg == 0x05 && o.data == 0xB8,
            "quick inspection wrote initialization or persistent settings");
  }
}
static void complete(AutoSelectApp& app, const char* result = "complete") {
  until(app, [] { return !lastEvent("END", "1").empty(); }, "inspection never produced END");
  const auto f = fields(lastEvent("END", "1"));
  check(f.at("result") == result, "unexpected inspection terminal result");
  check(f.at("idle") == "1", "terminal did not establish MCU idle");
  std::array<bool, 8> reported{};
  for (const auto& line : lines(mockTx.bytes)) if (matches(line, "CH", "1")) {
    const auto ch = std::stoul(fields(line).at("ch"));
    check(ch < 8, "channel report outside physical slots"); reported[ch] = true;
  }
  check(std::all_of(reported.begin(), reported.end(), [](bool yes) { return yes; }),
        "terminal was sent without all eight channel outcomes");
}
static void streamBarrier(const std::vector<std::string>& output) {
  bool checking = false;
  for (const auto& line : output) {
    if (matches(line, "ACK", "1")) checking = true;
    if (matches(line, "END", "1")) checking = false;
    if (line.empty() || line[0] == '#') continue;
    check(!checking, "normal CSV was interleaved between inspection ACK and END");
    check(std::count(line.begin(), line.end(), ',') == 48,
          "control response split or changed a 49-field CSV row");
  }
}

static std::vector<long long> windowCounters(const AutoSelectApp& app) {
  std::vector<long long> out;
  for (const auto& c : app.channel) out.insert(out.end(), {
      c.windowValid, c.windowGap, c.windowQualityValid, c.windowQualityGap,
      c.windowQualityMissed, c.sumX, c.sumY});
  return out;
}
static std::vector<long long> lifetimeCounters(const AutoSelectApp& app) {
  std::vector<long long> out{app.qualifiedCount};
  for (uint8_t i = 0; i < app.qualifiedCount; ++i) out.push_back(app.qualifiedChannels[i]);
  for (const auto& c : app.channel) out.insert(out.end(), {
      c.qualification, c.qualifyValid, c.qualifyQualityValid, c.qualifyRetries,
      c.qualifyElapsedMs, c.valid, c.gap, c.qualityValid, c.qualityGap,
      c.qualityMissed, c.qualityGeneration, c.recoveryAttempts, c.recoveries,
      c.reinitCompleted, c.retrySuccesses, c.finalFailures, c.cycleAttempts,
      c.consecutiveRecoveryFailures, c.awaitingRecoveryRead});
  return out;
}
static std::string lastReport(const char* prefix) {
  std::string result;
  for (const auto& line : lines(mockTx.bytes))
    if (line.rfind(prefix, 0) == 0) result = line;
  return result;
}
static uint32_t hzX10(const std::string& value) {
  const auto dot = value.find('.');
  check(dot != std::string::npos, "rate did not use the documented decimal Hz format");
  return static_cast<uint32_t>(std::stoul(value.substr(0, dot)) * 10 +
                               std::stoul(value.substr(dot + 1)));
}
static uint32_t expectedHzX10(uint32_t count, uint32_t elapsedUs) {
  check(elapsedUs != 0, "report has an empty elapsed window");
  return static_cast<uint32_t>((static_cast<uint64_t>(count) * 10000000ULL +
                                elapsedUs / 2) / elapsedUs);
}

int main() { try {
  test("three fresh pairs preserve qualified membership, zero motion, IQA255 and counters", [] {
    AutoSelectApp app;
    app.bus.hardware.sensorValueHook = [](int, uint8_t reg) { return reg == 0x13 ? 255 : 0; };
    boot(app); Capture c(app); mockTx.input += command("QUICK", 1); complete(app);
    const auto end = fields(lastEvent("END", "1"));
    check(end.at("pass") == "8" && end.at("fail") == "0", "valid zero/IQA255 was declared faulty");
    check(c.ack && c.ended && c.atAck == c.atEnd, "inspection changed cumulative or qualification state");
    for (int ch = 0; ch < 8; ++ch) {
      check(reads(app.bus.hardware, ch, 0x02, c.ackOperations, c.endOperations) == 3 &&
            reads(app.bus.hardware, ch, 0x13, c.ackOperations, c.endOperations) == 3,
            "inspection did not perform exactly three fresh motion/quality pairs");
    }
    noReinitialize(app.bus.hardware, c.ackOperations, c.endOperations); streamBarrier(c.output);
  });
  test("excluded and not-ready channels remain not_tested while one channel failure stays local", [] {
    AutoSelectApp app; app.bus.hardware.present = {true, true, true, false, false, false, false, false};
    boot(app); app.channel[2].state = RS_OFFLINE;
    app.bus.hardware.faultHook = [](bool reading, uint8_t addr, int ch, int reg) {
      return reading && addr == MOT_SENSOR_ADDR && ch == 1 && reg == 0x13 ? I2C_SHORT_READ : -1;
    };
    Capture c(app); mockTx.input += command("QUICK", 1); complete(app);
    const auto f = fields(lastEvent("END", "1"));
    check(f.at("pass") == "1" && f.at("fail") == "1" && f.at("not_tested") == "6",
          "excluded/unready channel was tested or a local fault contaminated peers");
    check(c.atAck == c.atEnd, "failed inspection changed runtime counters or membership");
    for (int ch = 2; ch < 8; ++ch)
      check(reads(app.bus.hardware, ch, 0x02, c.ackOperations, c.endOperations) == 0,
            "unready or uninitialized channel was read");
    noReinitialize(app.bus.hardware, c.ackOperations, c.endOperations);
  });
  test("zero qualified channels complete with eight not_tested outcomes", [] {
    AutoSelectApp app; app.bus.hardware.present.fill(false); boot(app); Capture c(app);
    mockTx.input += command("QUICK", 1); complete(app);
    const auto f = fields(lastEvent("END", "1"));
    check(f.at("pass") == "0" && f.at("fail") == "0" && f.at("not_tested") == "8",
          "no-qualified inspection was a success sample or an indefinite wait");
    check(c.atAck == c.atEnd, "no-qualified inspection mutated its startup history");
  });
  test("all channel read failures and failed final isolation cannot report all-pass", [] {
    for (bool isolation : {false, true}) {
      mockTx = MockTxState{}; AutoSelectApp app; boot(app); Capture c(app); bool injected = false;
      app.bus.hardware.faultHook = [&](bool reading, uint8_t addr, int, int reg) {
        if (!c.ack) return -1;
        if (!isolation && reading && addr == MOT_SENSOR_ADDR) return static_cast<int>(I2C_ADDRESS_ERROR);
        if (isolation && !injected && !reading && addr == MOT_MUX_ADDR && reg == 0) {
          injected = true; return static_cast<int>(I2C_TIMEOUT);
        }
        return -1;
      };
      mockTx.input += command("QUICK", 1); complete(app);
      const auto f = fields(lastEvent("END", "1"));
      check(f.at("pass") != "8" && std::stoul(f.at("fail")) > 0,
            "read/isolation failure became an all-pass report");
      if (isolation) {
        check(injected, "final OFF fault was not exercised");
        bool busFault = false;
        for (const auto& line : lines(mockTx.bytes)) if (matches(line, "CH", "1")) {
          const auto ch = fields(line);
          busFault = busFault || (ch.at("status") == "fail" && ch.at("scope") == "bus");
        }
        check(busFault, "final isolation fault did not identify bus scope");
      }
      noReinitialize(app.bus.hardware, c.ackOperations, c.endOperations);
    }
  });
  test("binding, foreign session, duplicate jobs and old job IDs are bounded", [] {
    AutoSelectApp app; app.begin(); drain();
    mockTx.input += command("QUICK", 1);
    until(app, [] { return error("bind_required"); }, "unbound QUICK was not rejected");
    bind(app); mockTx.input += "CHECK/1 BIND " + session + "\n";
    until(app, [] { return !lastEvent("BOUND").empty(); }, "same BIND was not idempotent");
    mockTx.input += "CHECK/1 BIND fedcba9876543210\n";
    until(app, [] { return error("session_bound"); }, "different BIND replaced the current session");
    mockTx.input += command("QUICK", 1, "fedcba9876543210");
    until(app, [] { return error("session_mismatch"); }, "foreign request was accepted");
    mockTx.bytes.clear(); Capture c(app); mockTx.input += command("QUICK", 1);
    until(app, [&] { return c.ack; }, "missing inspection ACK");
    mockTx.input += command("QUICK", 2);
    complete(app); check(error("busy"), "new job bypassed the active inspection");
    pumps(app, 2, 0); drain(); mockTx.bytes.clear();
    const auto before = app.bus.hardware.operations.size();
    mockTx.input += command("QUICK", 1) + command("STATUS", 0);
    until(app, [] { return !lastEvent("END", "1").empty(); }, "RAM result was not replayed", 12000, 0);
    check(app.bus.hardware.operations.size() == before, "duplicate/status replay performed fresh I2C");
    mockTx.bytes.clear(); mockTx.input += command("QUICK", 0);
    until(app, [] { return error("expired") || error("bad_request"); }, "old/zero job was executable");
    mockTx.bytes.clear(); mockTx.input += command("QUICK", 2);
    until(app, [] { return !lastEvent("END", "2").empty(); }, "next monotonic job did not finish");
    mockTx.bytes.clear(); mockTx.input += command("QUICK", 1);
    until(app, [] { return error("expired"); }, "a stale nonzero job was re-executable");
    AutoSelectApp reboot; mockTx.bytes.clear(); mockTx.input += command("QUICK", 2); reboot.begin(); drain();
    pumps(reboot, 100, 0);
    check(lastEvent("ACK", "2").empty() && !lastEvent("CAPS").empty() &&
              fields(lastEvent("CAPS")).at("session") == "none",
          "a reboot retained the old session or executed buffered old QUICK");
    // The new-link drain may discard queued preboot bytes. A command sent
    // after the unbound advertisement must still receive an explicit refusal.
    mockTx.input += command("QUICK", 2);
    until(reboot, [] { return error("bind_required"); },
          "post-advertisement old-session QUICK bypassed the new boot binding");
  });
  test("cancel and whole-job deadline produce terminal idle without initialization", [] {
    for (bool timeout : {false, true}) {
      mockTx = MockTxState{}; AutoSelectApp app; boot(app); Capture c(app);
      mockTx.input += command("QUICK", 1); until(app, [&] { return c.ack; }, "missing ACK");
      if (timeout) fakeUs += 10001000ULL;
      else mockTx.input += command("CANCEL", 1);
      complete(app, timeout ? "timeout" : "cancelled");
      noReinitialize(app.bus.hardware, c.ackOperations, c.endOperations);
      check(c.atAck == c.atEnd, "cancel/timeout changed cumulative or qualification state");
    }
  });
  test("one-byte TX completes old CSV before ACK and blocks I2C until ACK is delivered", [] {
    AutoSelectApp app; boot(app); Capture c(app);
    mockTx.maxChunk = 1; app.poll();
    mockTx.writable = false; const auto before = app.bus.hardware.operations.size();
    mockTx.input += command("QUICK", 1); pumps(app, 600);
    check(!c.ack && app.bus.hardware.operations.size() == before,
          "inspection or runtime read occurred while partial CSV/ACK was blocked");
    mockTx.writable = true; complete(app); pumps(app, 4000); drain(); streamBarrier(c.output);
    check(c.ack && c.ended, "control responses disappeared with short writes/diagnostics setting");
  });
  test("writer failure before ACK terminates without granting sensor access", [] {
    AutoSelectApp app; boot(app); app.poll(); drain(); Capture c(app);
    mockTx.writable = false;
    const auto before = app.bus.hardware.operations.size();
    mockTx.input += command("QUICK", 1); pumps(app, 100);
    check(!c.ack && app.bus.hardware.operations.size() == before,
          "sensor I2C occurred before delivery of the blocked ACK");
    // The transport unit suite covers invalid write return values. Inject its
    // observable failure counter here without replacing the production writer.
    ++csvOutput().writeErrors; pumps(app, 20);
    check(app.bus.hardware.operations.size() == before,
          "discarded/failed ACK was interpreted as permission to inspect");
    mockTx.writable = true; complete(app, "transport_error");
    check(c.endOperations == before, "transport-error reporting performed sensor I2C");
    const auto f = fields(lastEvent("END", "1"));
    check(f.at("pass") == "0" && f.at("fail") == "0" && f.at("not_tested") == "8",
          "unsent ACK transport failure fabricated sensor outcomes");
  });
  test("blocked reporting remains paused and disconnect replays retained results without new I2C", [] {
    AutoSelectApp app; boot(app); Capture c(app); mockTx.input += command("QUICK", 1);
    until(app, [&] { return c.ack; }, "missing ACK"); mockTx.writable = false;
    pumps(app, 500); const auto reportOps = app.bus.hardware.operations.size();
    pumps(app, 500);
    check(!c.ended && app.bus.hardware.operations.size() == reportOps,
          "report backpressure resumed measurements or repeated sensor inspection");
    mockTx.connected = false; pumps(app, 20); const auto disconnectedOps = app.bus.hardware.operations.size();
    mockTx.connected = true; mockTx.writable = true; mockTx.bytes.clear();
    until(app, [] { return !lastEvent("END", "1").empty(); }, "reconnect did not replay retained terminal result", 12000, 0);
    check(c.endOperations == disconnectedOps,
          "reconnect result retrieval ran another sensor inspection");
    check(!lastEvent("CAPS").empty(), "reconnect did not advertise capabilities");
  });
  test("disconnect during running terminates once and resumed quality cannot reuse old cache", [] {
    AutoSelectApp app; int quality = 71;
    app.bus.hardware.sensorValueHook = [&](int, uint8_t reg) { return reg == 0x13 ? quality : 0; };
    boot(app); Capture c(app); c.onEnd = [&] { quality = 203; };
    mockTx.input += command("QUICK", 1);
    until(app, [&] { return c.ack; }, "missing ACK");
    mockTx.connected = false; pumps(app, 20); const auto atReconnect = app.bus.hardware.operations.size();
    mockTx.connected = true; mockTx.bytes.clear();
    complete(app, "disconnected");
    check(c.endOperations == atReconnect, "disconnect caused fresh I2C while replaying its result");
    // Finish any post-END capability line before starting a new wire slice.
    drain(); mockTx.bytes.clear(); pumps(app, 6000); drain();
    unsigned rows = 0, validQuality = 0;
    for (const auto& line : lines(mockTx.bytes)) {
      if (line[0] == '#' || line.rfind("time_ms,", 0) == 0) continue;
      std::istringstream in(line); std::vector<long> row;
      for (std::string cell; std::getline(in, cell, ',');) row.push_back(std::stol(cell));
      check(row.size() == 49, "resumed stream changed CSV width"); ++rows;
      for (unsigned ch = 0; ch < 8; ++ch) if (row[6 + ch * 6] & CsvStatus::QUALITY_VALID) {
        ++validQuality; check(row[5 + ch * 6] == 203, "old inspection/runtime quality cache leaked into new epoch");
      }
    }
    check(rows > 0 && validQuality > 0, "measurements/quality never resumed after terminal delivery");
  });
  test("continuous STATUS with one-byte TX cannot starve terminal delivery or acquisition", [] {
    AutoSelectApp app; boot(app); Capture c(app); mockTx.maxChunk = 1;
    mockTx.input += command("QUICK", 1);
    until(app, [&] { return c.ack; }, "missing one-byte inspection ACK");
    const auto status = command("STATUS", 1);
    unsigned requests = 0;
    bool resumed = false;
    for (unsigned i = 0; i < 20000 && !resumed; ++i) {
      // Keep input continuously available without an unbounded fake-host queue.
      if (mockTx.input.size() - mockTx.inputOffset < status.size() * 2) {
        mockTx.input += status; ++requests;
      }
      app.poll(); delayMicroseconds(50);
      resumed = c.ended && app.scans > static_cast<uint32_t>(c.atEnd.front());
    }
    check(requests > 1, "STATUS pressure did not overlap the inspection/report");
    check(c.ended && resumed, "STATUS responses starved END or kept acquisition paused");
    complete(app);
    const auto terminal = fields(lastEvent("END", "1"));
    check(terminal.at("result") == "complete", "STATUS pressure converted completion to timeout");
    // Once the finite remainder drains, new-epoch CSV must still be well formed.
    pumps(app, 3000); drain(); streamBarrier(c.output);
    bool sawEnd = false, freshCsv = false;
    for (const auto& line : c.output) {
      if (matches(line, "END", "1")) sawEnd = true;
      else if (sawEnd && line[0] != '#' && line.rfind("time_ms,", 0) != 0) freshCsv = true;
    }
    check(freshCsv, "normal CSV never resumed after the inspection terminal");
  });
  test("a short connection generation change invalidates an undelivered ACK", [] {
    AutoSelectApp app; boot(app); app.poll(); drain(); Capture c(app);
    mockTx.writable = false;
    const auto before = app.bus.hardware.operations.size();
    mockTx.input += command("QUICK", 1); pumps(app, 100);
    check(mockTx.inputOffset == mockTx.input.size() && !c.ack &&
              app.bus.hardware.operations.size() == before,
          "short-disconnect case did not reach ACK waiting without sensor I2C");
    // A loss/reconnect may be observed by the writer between controller polls.
    ++csvOutput().connectionCount; pumps(app, 20);
    check(app.bus.hardware.operations.size() == before,
          "a changed connection generation granted permission to inspect");
    mockTx.writable = true; complete(app, "disconnected");
    check(c.endOperations == before, "short-disconnect result replay performed sensor I2C");
    const auto terminal = fields(lastEvent("END", "1"));
    check(terminal.at("pass") == "0" && terminal.at("fail") == "0" &&
              terminal.at("not_tested") == "8",
          "short-disconnect before ACK fabricated a sensor result");
  });
  test("commands arriving in the last failed boot initialization cannot execute after ready", [] {
    AutoSelectApp app;
    bool injected = false;
    unsigned failures = 0;
    app.bus.hardware.faultHook = [&](bool reading, uint8_t addr, int ch, int reg) {
      if (!reading && addr == MOT_SENSOR_ADDR && ch == 7 && reg == 0x09) {
        if (!injected) {
          injected = true;
          mockTx.input += "CHECK/1 BIND " + session + "\n" + command("QUICK", 1);
        }
        ++failures;
        return static_cast<int>(I2C_ADDRESS_ERROR);
      }
      return -1;
    };
    app.begin(); drain();
    check(injected && failures == MOT_I2C_MAX_ATTEMPTS,
          "last boot initialization did not receive all bounded attempts");
    check(error("booting"), "cooperative boot did not reject incoming commands while unready");
    check(app.qualifiedCount == 7 && !app.channel[7].qualified(),
          "last channel unexpectedly entered the qualification sampling loop");
    until(app, [] {
      const auto cap = lastEvent("CAPS");
      return !cap.empty() && fields(cap).at("phase") == "idle";
    }, "ready capability advertisement never followed late-boot RX drain");
    pumps(app, 100, 0); drain();
    check(lastEvent("BOUND").empty() && lastEvent("ACK", "1").empty() &&
              lastEvent("END", "1").empty(),
          "buffered boot BIND/QUICK became a deferred runtime inspection");
    check(fields(lastEvent("CAPS")).at("session") == "none",
          "late boot BIND bound a runtime session");
    check(mockTx.inputOffset == mockTx.input.size(),
          "late boot command bytes remained available for delayed execution");
  });
  test("inspection resume resets only reporting windows and bases the first rates on the new epoch", [] {
    for (bool cancelled : {false, true}) {
      mockTx = MockTxState{}; AutoSelectApp app; bool moving = true;
      app.bus.hardware.sensorValueHook = [&](int, uint8_t reg) {
        if (reg == 0x02) return moving ? 0x80 : 0;
        if (reg == 0x03) return 5;
        if (reg == 0x04) return 7;
        return reg == 0x13 ? 123 : 0;
      };
      boot(app);
      // Establish the previous TX reporting baseline through a real report.
      until(app, [&] { return app.lastTiming.elapsedUs != 0; },
            "initial ordinary report never established its TX baseline", 12000, 500);
      drain();
      const auto partialAt = micros();
      while (static_cast<uint32_t>(micros() - partialAt) < MOT_DISPLAY_INTERVAL_MS * 400UL) {
        app.poll(); delayMicroseconds(500);
      }
      drain();
      check(app.channel[0].windowValid && app.channel[0].windowQualityValid &&
                app.channel[0].sumX && app.channel[0].sumY,
            "ordinary partial window did not contain motion/quality/displacement");
      // Model already-observed error/missed events in the same partial window,
      // so all five window counters must reset, including the non-rate fields.
      for (auto& channel : app.channel) {
        channel.gap += 11; channel.windowGap += 11;
        channel.qualityGap += 13; channel.windowQualityGap += 13;
        channel.qualityMissed += 17; channel.windowQualityMissed += 17;
      }
      mockTx.bytes.clear(); Capture c(app);
      std::vector<long long> terminalLifetime, resumeLifetime, resumeWindows;
      std::array<uint32_t, 8> validAtEnd{}, qualityAtEnd{};
      uint32_t endScans = 0, resumeScans = 0, resumeAt = 0, txAtResume = 0;
      bool observedResume = false;
      c.onEnd = [&] {
        terminalLifetime = lifetimeCounters(app); endScans = app.scans;
        for (unsigned ch = 0; ch < 8; ++ch) {
          validAtEnd[ch] = app.channel[ch].valid;
          qualityAtEnd[ch] = app.channel[ch].qualityValid;
        }
        // Stationary reads leave time for a cached STATUS query without
        // advancing the fake clock into another normal acquisition.
        moving = false;
      };
      app.bus.hardware.faultHook = [&](bool, uint8_t, int, int) {
        if (c.ended && !observedResume) {
          observedResume = true; resumeWindows = windowCounters(app);
          resumeLifetime = lifetimeCounters(app); resumeScans = app.scans;
          const auto now = micros();
          resumeAt = now - app.metrics.snapshot(now).elapsedUs;
          txAtResume = csvOutput().sentRows;
        }
        return -1;
      };
      mockTx.input += command("QUICK", 1);
      until(app, [&] { return c.ack; }, "report-window inspection did not acknowledge");
      if (cancelled) mockTx.input += command("CANCEL", 1);
      complete(app, cancelled ? "cancelled" : "complete");
      until(app, [&] { return observedResume; }, "normal acquisition never resumed");
      check(c.atAck == c.atEnd, "inspection mutated the active old reporting window before END");
      check(std::all_of(resumeWindows.begin(), resumeWindows.end(),
                        [](long long value) { return value == 0; }),
            "resume retained a previous reporting-window counter or displacement sum");
      check(resumeLifetime == terminalLifetime && resumeScans == endScans + 1,
            "report-window reset erased lifetime counts, qualification or recovery history");

      // A read-only replay of the retained result must not start another epoch.
      drain(); mockTx.bytes.clear();
      const auto beforeStatus = windowCounters(app);
      const auto beforeIo = app.bus.hardware.operations.size();
      const auto beforeElapsed = app.metrics.snapshot(micros()).elapsedUs;
      mockTx.input += command("STATUS", 0);
      until(app, [] { return !lastEvent("END", "1").empty(); },
            "retained STATUS result did not replay", 12000, 0);
      check(fields(lastEvent("END", "1")).at("replay") == "1",
            "STATUS query was not a retained-result replay");
      check(app.bus.hardware.operations.size() == beforeIo &&
                windowCounters(app) == beforeStatus &&
                app.metrics.snapshot(micros()).elapsedUs == beforeElapsed,
            "retained STATUS replay reset a reporting window or restarted sensor I/O");

      drain(); mockTx.bytes.clear();
      check(app.channel[0].windowValid > 0, "new report window had no acquisition to measure");
      until(app, [&] { return app.channel[0].windowValid == 0; },
            "first resumed ordinary report never closed its window", 24000, 50);
      drain();
      const auto elapsed = app.lastTiming.elapsedUs;
      check(elapsed == static_cast<uint32_t>(micros() - resumeAt - 50),
            "the resumed reporting window includes old acquisition/inspection time");
      if (MOT_CSV_DIAGNOSTICS) {
        const auto perf = fields(lastReport("# PERF "));
        const auto rates = fields(lastReport("# RATES "));
        const auto tx = fields(lastReport("# TX "));
        check(perf.count("window_us") && rates.count("motion_hz") &&
                  rates.count("quality_hz") && tx.count("accepted_hz"),
              "first resumed PERF/RATES/TX report was missing");
        check(std::stoul(perf.at("window_us")) == elapsed,
              "wire report elapsed time differs from the resumed window");
        std::istringstream motionRates(rates.at("motion_hz")), qualityRates(rates.at("quality_hz"));
        for (unsigned ch = 0; ch < 8; ++ch) {
          std::string motionRate, qualityRate;
          check(static_cast<bool>(std::getline(motionRates, motionRate, ',')) &&
                    static_cast<bool>(std::getline(qualityRates, qualityRate, ',')),
                "rate report omitted a physical channel");
          check(hzX10(motionRate) == expectedHzX10(app.channel[ch].valid - validAtEnd[ch], elapsed),
                "first resumed motion_hz includes the previous partial window");
          check(hzX10(qualityRate) == expectedHzX10(app.channel[ch].qualityValid - qualityAtEnd[ch], elapsed),
                "first resumed quality_hz includes the previous partial window");
        }
        const auto accepted = static_cast<uint32_t>(std::stoul(tx.at("accepted_rows")));
        check(accepted >= txAtResume &&
                  hzX10(tx.at("accepted_hz")) == expectedHzX10(accepted - txAtResume, elapsed),
              "first resumed accepted_hz includes rows before the new reporting window");
      }
    }
  });
  std::cout << cases << " inspection integration cases passed\n"; return 0;
} catch (const std::exception& e) {
  std::cerr << "FAIL after " << cases << " cases: " << e.what() << '\n'; return 1;
} }
