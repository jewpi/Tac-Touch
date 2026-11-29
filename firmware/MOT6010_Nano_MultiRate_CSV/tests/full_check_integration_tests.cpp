#include "Arduino.h"
#include "MockI2C.h"
#include "MockTx.h"
#define MOT_I2C_BACKEND MockI2C
#define MOT_TX_BACKEND MockTx
#include "../AutoSelectApp.h"
#include <algorithm>
#include <array>
#include <cstdlib>
#include <fstream>
#include <functional>
#include <iostream>
#include <map>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

// Actual app/parser/writer through fake bus/time/USB, never a physical port.
static unsigned cases = 0;
static const std::string session = "0123456789abcdef";
using Fields = std::map<std::string, std::string>;
static void check(bool yes, const char* why) { if (!yes) throw std::runtime_error(why); }
static Fields fields(const std::string& row) {
  Fields out; std::istringstream in(row);
  for (std::string word; in >> word;) {
    const auto p = word.find('=');
    if (p != std::string::npos) out[word.substr(0, p)] = word.substr(p + 1);
  }
  return out;
}
static unsigned long number(const Fields& f, const char* key) {
  size_t used = 0; const auto& text = f.at(key);
  const auto n = std::stoul(text, &used, 0);
  check(used == text.size(), "numeric field has trailing garbage"); return n;
}
static std::vector<std::string> rows(const std::string& wire) {
  std::vector<std::string> out;
  for (size_t p = 0, end; (end = wire.find('\n', p)) != std::string::npos; p = end + 1) {
    auto row = wire.substr(p, end - p);
    if (!row.empty() && row.back() == '\r') row.pop_back();
    if (!row.empty()) out.push_back(row);
  }
  return out;
}
static bool event(const std::string& row, const char* type, const std::string& job = "") {
  if (row.rfind("#CHECK ", 0) != 0) return false;
  const auto f = fields(row); const auto e = f.find("event"), j = f.find("job");
  return e != f.end() && e->second == type &&
      (job.empty() || (j != f.end() && j->second == job));
}
static std::string last(const char* type, const std::string& job = "") {
  std::string out;
  for (const auto& row : rows(mockTx.bytes)) if (event(row, type, job)) out = row;
  return out;
}
static bool caps(const char* incomplete, const char* job = nullptr) {
  const auto row = last("CAPS");
  if (row.empty()) return false;
  const auto f = fields(row);
  for (const char* key : {"v","event","board","modes","full","session","phase","job",
                          "epoch","max_inflight","reply_coalesced","incomplete"})
    check(f.count(key) == 1, "CAPS missing field");
  check(f.size() == 12 && row.size() <= 255, "CAPS malformed or truncated");
  return f.at("incomplete") == incomplete && (!job || f.at("job") == job);
}
static bool error(const char* reason) {
  for (const auto& row : rows(mockTx.bytes))
    if (event(row, "ERROR") && fields(row).at("reason") == reason) return true;
  return false;
}
static void tick(AutoSelectApp& app, uint32_t us = 1000) { app.poll(); delayMicroseconds(us); }
static void pumps(AutoSelectApp& app, unsigned n, uint32_t us = 1000) {
  for (unsigned i = 0; i < n; ++i) tick(app, us);
}
static void until(AutoSelectApp& app, const std::function<bool()>& done,
                  const char* why, uint32_t us = 1000) {
  for (unsigned i = 0; i < 200000 && !done(); ++i) tick(app, us);
  check(done(), why);
}
static void drain() { for (unsigned i = 0; i < 4000; ++i) csvOutput().poll(); }
static std::string command(const char* verb, uint32_t job) {
  return "CHECK/1 " + std::string(verb) + " " + session + " " + std::to_string(job) + "\n";
}
static void boot(AutoSelectApp& app) {
  app.begin(); drain(); pumps(app, 3, 0);
  mockTx.input += "CHECK/1 BIND " + session + "\n";
  until(app, [] { return !last("BOUND").empty(); }, "BIND missing");
  drain(); mockTx.bytes.clear();
}
static unsigned mask(const AutoSelectApp& app) {
  unsigned out = 0;
  for (unsigned i = 0; i < app.qualifiedCount; ++i) out |= 1U << app.qualifiedChannels[i];
  return out;
}
static std::vector<uint32_t> lifetime(const AutoSelectApp& app) {
  std::vector<uint32_t> out{app.scans};
  for (const auto& c : app.channel) out.insert(out.end(), {
      c.valid, c.gap, c.qualityValid, c.qualityGap, c.qualityMissed,
      c.recoveryAttempts, c.recoveries, c.reinitCompleted, c.retrySuccesses, c.finalFailures});
  return out;
}
struct Capture {
  AutoSelectApp& app; std::string job, pending;
  std::vector<std::string> output;
  std::vector<uint32_t> atAck, atEnd;
  size_t ackOps = 0, endOps = 0;
  unsigned ackResets = 0, endResets = 0;
  bool ack = false, ended = false;
  std::function<void(const std::string&)> onRow;
  explicit Capture(AutoSelectApp& a, uint32_t id = 1) : app(a), job(std::to_string(id)) {
    mockTx.onWrite = [this](const std::string& part) {
      pending += part;
      for (size_t p; (p = pending.find('\n')) != std::string::npos;) {
        const auto row = pending.substr(0, p); pending.erase(0, p + 1);
        if (row.empty()) continue;
        output.push_back(row);
        if (row.rfind("#CHECK ", 0) == 0) check(row.size() <= 255, "control row exceeds 255 bytes");
        if (event(row, "FULL_STATE", job)) {
          const auto f = fields(row);
          for (const char* k : {"session","job","phase","stage","ch","attempted","committed",
                               "incomplete","result","elapsed_ms","deadline_ms","epoch"})
            check(f.count(k) == 1, "FULL_STATE missing field");
        }
        if (event(row, "ACK", job) && fields(row).at("mode") == "full" && !ack) {
          ack = true; ackOps = app.bus.hardware.operations.size();
          ackResets = app.bus.hardware.resetCalls; atAck = lifetime(app);
          check(number(fields(row), "deadline_ms") >= 8UL * MOT_QUALIFY_DURATION_MS, "FULL deadline shorter than sample windows");
        }
        if (event(row, "FULL_END", job) && !ended) {
          ended = true; endOps = app.bus.hardware.operations.size();
          endResets = app.bus.hardware.resetCalls; atEnd = lifetime(app);
        }
        if (onRow) onRow(row);
      }
    };
  }
  ~Capture() { mockTx.onWrite = nullptr; }
};
static Fields finish(AutoSelectApp& app, Capture& c, const char* result = "complete") {
  until(app, [&] { return c.ended; }, "FULL_END missing");
  const auto end = fields(last("FULL_END", c.job));
  for (const char* k : {"session","job","result","pass","fail","not_tested","idle","epoch","boundary",
                       "replay","elapsed_ms","complete","committed","incomplete","qualified_mask"})
    check(end.count(k) == 1, "FULL_END missing field");
  check(end.at("session") == session && end.at("result") == result && end.at("idle") == "1", "wrong FULL terminal");
  std::array<bool, 8> found{};
  for (const auto& row : c.output) if (event(row, "FULL_CH", c.job)) {
    const auto f = fields(row);
    for (const char* k : {"session","job","ch","status","qualification","motion","quality","retries",
                         "code","scope","qualify_ms","attempted","replay"})
      check(f.count(k) == 1, "FULL_CH missing field");
    const auto ch = number(f, "ch");
    check(ch < 8 && !found[ch], "duplicate or invalid FULL channel"); found[ch] = true;
    if (f.at("status") == "pass")
      check(number(f, "motion") >= 1 && number(f, "quality") >= 1, "FULL passed without both fresh groups");
  }
  check(std::all_of(found.begin(), found.end(), [](bool v) { return v; }), "FULL_END precedes all eight reports");
  return end;
}
static void barrier(const Capture& c) {
  bool active = false;
  for (const auto& row : c.output) {
    if (event(row, "ACK", c.job) && fields(row).at("mode") == "full") active = true;
    if (event(row, "FULL_END", c.job)) active = false;
    if (row[0] == '#' || row.rfind("time_ms,", 0) == 0) continue;
    check(!active && std::count(row.begin(), row.end(), ',') == 48, "CSV crossed FULL boundary or changed width");
  }
}
static void fixture(const char* suffix, const std::vector<std::string>& output) {
  const char* prefix = std::getenv("MOT_FULL_FIXTURE_PREFIX");
  if (!prefix || !*prefix) return;
  check(std::string(prefix).rfind("/tmp/", 0) == 0, "fixture prefix must be outside the repository under /tmp");
  std::ofstream out(std::string(prefix) + "-" + suffix + ".txt");
  check(out.good(), "cannot write requested /tmp fixture");
  for (const auto& row : output)
    if (event(row, "CAPS") || event(row, "BOUND") || event(row, "ACK") || event(row, "CH") || event(row, "END") || event(row, "FULL_STATE") || event(row, "FULL_CH") || event(row, "FULL_END"))
      out << row << '\n';
  check(out.good(), "fixture write failed");
}
static void test(const char* name, const std::function<void()>& body) {
  fakeUs = 0; busLow = false; digitalReadHook = nullptr; serialTextHook = nullptr;
  pinModes.clear(); Serial = MockSerial{}; mockTx = MockTxState{};
  body(); ++cases; std::cout << "PASS " << name << '\n';
}

static void allConfigured() {
  AutoSelectApp app; app.bus.hardware.present[3] = false; boot(app);
  check(mask(app) == 247, "fixture failed to exclude channel 3");
  app.bus.hardware.present[3] = true;
  for (unsigned i = 0; i < 8; ++i) {
    auto& c = app.channel[i];
    c.valid = 100 + i; c.gap = 200 + i; c.qualityValid = 300 + i;
    c.qualityGap = 400 + i; c.qualityMissed = 500 + i;
    c.recoveryAttempts = 600 + i; c.recoveries = 700 + i;
    c.reinitCompleted = 800 + i; c.retrySuccesses = 900 + i; c.finalFailures = 1000 + i;
  }
  Capture c(app); mockTx.input += command("FULL", 1);
  const auto end = finish(app, c);
  check(end.at("complete") == "1" && end.at("committed") == "1" && end.at("incomplete") == "0", "FULL did not commit complete selection");
  check(number(end, "qualified_mask") == 255 && mask(app) == 255 && app.qualifiedCount == 8, "FULL did not rejoin an excluded configured sensor");
  check(number(end, "pass") == 8 && number(end, "fail") == 0 && number(end, "not_tested") == 0, "FULL skipped configured slots");
  check(number(end, "elapsed_ms") >= 8UL * MOT_QUALIFY_DURATION_MS, "FULL shortened qualification windows");
  check(c.atAck == c.atEnd, "FULL commit changed lifetime acquisition counters");
  barrier(c); fixture("original", c.output);
  pumps(app, 3, 0); drain(); mockTx.bytes.clear(); c.output.clear();
  const auto before = app.bus.hardware.operations.size();
  mockTx.input += command("STATUS", 1);
  until(app, [] { return !last("FULL_END", "1").empty(); }, "STATUS replay missing", 0);
  const auto replay = fields(last("FULL_END", "1"));
  check(replay.at("replay") == "1" && replay.at("boundary") == "0", "STATUS replay created a new boundary");
  check(replay.at("elapsed_ms") == end.at("elapsed_ms"), "STATUS replay extended completed duration");
  check(app.bus.hardware.operations.size() == before, "STATUS replay performed I2C");
  fixture("replay", c.output);
  const size_t cut = mockTx.bytes.size(); pumps(app, 40);
  bool fresh = false;
  for (const auto& row : rows(mockTx.bytes.substr(cut)))
    if (row[0] != '#' && row.rfind("time_ms,", 0) != 0) fresh = true;
  check(fresh, "successful FULL never resumed ordinary CSV");
}
int main() { try {
#ifndef MOT_FULL_DEFAULT_ONLY
  test("terminal drain passively refreshes idle CAPS for original, cached and reconnected jobs", [] {
    bool allIdle = true; unsigned resetBudget = 0;
    for (const std::string kind : {"success", "cancelled", "bus-error", "pressure", "quick", "replay", "reconnect", "reconnect-incomplete"}) {
      fakeUs = 0; busLow = false; digitalReadHook = nullptr; serialTextHook = nullptr;
      pinModes.clear(); Serial = MockSerial{}; mockTx = MockTxState{};
      AutoSelectApp app; boot(app); Capture c(app);
      const bool quick = kind == "quick";
      const bool cancelled = kind == "cancelled" || kind == "reconnect-incomplete";
      const bool failed = kind == "bus-error";
      unsigned resets = 0;
      if (failed) app.bus.hardware.resetHook = [&] { return ++resets >= resetBudget ? I2C_TIMEOUT : I2C_OK; };
      if (kind == "pressure") mockTx.maxChunk = 1;
      mockTx.input += command(quick ? "QUICK" : "FULL", 1);
      until(app, [&] { return !last("ACK", "1").empty(); }, "terminal fixture ACK missing");
      if (quick) {
        // Force a real active capability snapshot; its idle successor must be passive.
        mockTx.input += "CHECK/1 BIND " + session + "\n";
        until(app, [] { return !last("END", "1").empty(); }, "QUICK terminal missing");
      } else {
        if (cancelled) {
          until(app, [&] { return app.bus.hardware.operations.size() > c.ackOps + 12; }, "cancel fixture did not start FULL");
          mockTx.input += command("CANCEL", 1);
        }
        if (kind == "pressure") {
          bool held = false;
          c.onRow = [&](const std::string& row) {
            if (!held && event(row, "CAPS", "1") && fields(row).at("phase") == "reporting") {
              held = true; mockTx.writable = false;
            }
          };
          until(app, [&] { return held; }, "pressure fixture missed reporting CAPS before END");
          const auto before = app.bus.hardware.operations.size(); const auto scans = app.scans;
          pumps(app, 100, 0);
          check(!c.ended && app.scans == scans && app.bus.hardware.operations.size() == before,
                "reporting CAPS released acquisition while END was blocked");
          mockTx.writable = true; c.onRow = nullptr;
        }
        finish(app, c, cancelled ? "cancelled" : failed ? "bus_error" : "complete");
        if (kind == "success") resetBudget = c.endResets - c.ackResets;
      }
      pumps(app, 2000, 0); drain(); pumps(app, 20, 0); drain();
      if (kind == "replay" || kind == "reconnect" || kind == "reconnect-incomplete") {
        c.output.clear(); mockTx.bytes.clear(); c.pending.clear();
        if (kind == "replay") {
          mockTx.input += command("STATUS", 1) + "CHECK/1 BIND " + session + "\n";
        } else {
          mockTx.connected = false; pumps(app, 20, 0); mockTx.connected = true;
        }
        const auto before = app.bus.hardware.operations.size(); const auto scans = app.scans;
        until(app, [] { return !last("FULL_END", "1").empty(); }, "cached terminal fixture missing", 0);
        const auto end = fields(last("FULL_END", "1"));
        check(end.at("replay") == "1" && end.at("boundary") == "0" && end.at("epoch") == "1",
              "cached terminal created a new boundary or epoch");
        pumps(app, 2000, 0); drain(); pumps(app, 20, 0); drain();
        check(app.bus.hardware.operations.size() == before && app.scans == scans,
              "cached capability refresh ran sensor I2C or opened a new acquisition boundary");
      }
      const char* terminal = quick ? "END" : "FULL_END";
      const auto end = fields(last(terminal, "1"));
      const auto capability = last("CAPS", "1");
      const auto cap = fields(capability);
      const bool idle = !capability.empty() && cap.at("phase") == "idle" &&
          cap.at("incomplete") == (cancelled || failed ? "1" : "0") && cap.at("epoch") == "1";
      allIdle = allIdle && idle;
      std::cout << "IDLE_CAPS case=" << kind << " final=" << (capability.empty() ? "missing" : cap.at("phase"))
                << " incomplete=" << (capability.empty() ? "missing" : cap.at("incomplete")) << '\n';
      fixture(("idle-" + kind).c_str(), c.output);
      if (idle) {
        size_t terminalAt = 0, capsAt = 0;
        for (size_t i = 0; i < c.output.size(); ++i) {
          if (event(c.output[i], terminal, "1")) terminalAt = i;
          if (event(c.output[i], "CAPS", "1") && fields(c.output[i]).at("phase") == "idle") capsAt = i;
        }
        check(capsAt > terminalAt, "idle CAPS preceded terminal LF completion");
      }
      check(end.at("epoch") == "1", "idle refresh changed job epoch");
      if (!quick) barrier(c);
    }
    check(allIdle, "terminal drain left passive CAPS in an active phase");
  });
  test("passive CAPS advertises boot, incomplete cancellation and explicit successful recovery", [] {
    AutoSelectApp app; app.begin(); drain(); pumps(app, 3, 0); drain();
    check(caps("0", "0"), "boot CAPS did not advertise incomplete=0");
    fixture("caps-boot", rows(mockTx.bytes));
    mockTx.input += "CHECK/1 BIND " + session + "\n";
    until(app, [] { return !last("BOUND").empty(); }, "BIND missing");
    drain(); mockTx.bytes.clear();
    {
      Capture c(app); mockTx.input += command("FULL", 1);
      until(app, [&] { return c.ack && app.bus.hardware.operations.size() > c.ackOps + 12; }, "FULL did not start");
      mockTx.input += command("CANCEL", 1); finish(app, c, "cancelled");
      until(app, [] { return caps("1", "1"); }, "cancellation did not passively refresh CAPS");
      fixture("caps-cancelled", c.output); barrier(c);
    }
    const auto stopped = app.bus.hardware.operations.size();
    pumps(app, 100); check(app.bus.hardware.operations.size() == stopped, "CAPS resumed incomplete acquisition");
    mockTx.bytes.clear();
    Capture c(app, 2); bool held = false;
    c.onRow = [&](const std::string& row) {
      if (!held && event(row, "CAPS", "2") && fields(row).at("incomplete") == "0") {
        held = true; mockTx.writable = false;
      }
    };
    mockTx.input += command("FULL", 2);
    until(app, [&] { return held; }, "successful recovery did not passively clear CAPS");
    const auto paused = app.bus.hardware.operations.size(); const auto scans = app.scans;
    pumps(app, 100);
    check(!c.ended && app.scans == scans && app.bus.hardware.operations.size() == paused,
          "incomplete=0 released acquisition before END completed");
    mockTx.input += command("QUICK", 3); pumps(app, 20);
    mockTx.writable = true; finish(app, c);
    until(app, [] { return error("busy"); }, "CAPS=0 released job occupancy before END");
    check(last("ACK", "3").empty(), "CAPS=0 accepted an overlapping job");
    fixture("caps-recovered", c.output); barrier(c);
  });
#endif
  test("FULL scans every configured slot and rejoins excluded sensors without resetting lifetime counters", allConfigured);
#ifdef MOT_FULL_DEFAULT_ONLY
  check(MOT_QUALIFY_DURATION_MS == 5000UL, "default runner changed production five seconds");
  std::cout << cases << " FULL cases passed (production qualification duration)\n";
  return 0;
#endif
  test("actual CAPS formatter preserves maximum fields and rejects truncation", [] {
    csvOutput().begin(MOT_SERIAL_BAUD); mockTx.maxChunk = 1;
    for (const char* board : {"nano33iot", "giga-cm7"}) {
      mockTx.bytes.clear(); char line[256];
      const size_t size = SensorCheck::formatCaps(line, sizeof(line), board, session.c_str(),
          "reporting", UINT32_MAX, UINT32_MAX, UINT32_MAX, true);
      check(size == std::string(line).size() && size <= 255 && size >= 202, "maximum CAPS was truncated");
      const auto f = fields(line);
      check(f.size() == 12 && f.at("job") == "4294967295" && f.at("epoch") == "4294967295" &&
                f.at("reply_coalesced") == "4294967295" && f.at("incomplete") == "1" &&
                f.at("session") == session && f.at("phase") == "reporting", "maximum CAPS lost a field");
      check(csvOutput().enqueueControl(line, size), "maximum CAPS could not enter actual control queue");
      drain(); check(caps("1", "4294967295"), "one-byte writer truncated maximum CAPS");
      const auto suffix = "caps-maximum-" + std::string(board);
      fixture(suffix.c_str(), rows(mockTx.bytes));
      char small[32];
      check(!SensorCheck::formatCaps(small, sizeof(small), board, session.c_str(), "reporting",
                UINT32_MAX, UINT32_MAX, UINT32_MAX, true) && !small[0], "small buffer published partial CAPS");
      const std::string huge(100, 'x');
      check(!SensorCheck::formatCaps(line, sizeof(line), huge.c_str(), session.c_str(), "reporting",
                UINT32_MAX, UINT32_MAX, UINT32_MAX, true) && !line[0], "overlong fields published partial CAPS");
    }
  });
  test("all sensor failures commit a complete empty set rather than an incomplete run", [] {
    AutoSelectApp app; boot(app); app.bus.hardware.present.fill(false);
    Capture c(app); mockTx.input += command("FULL", 1); const auto end = finish(app, c);
    check(end.at("complete") == "1" && end.at("committed") == "1" && end.at("incomplete") == "0", "all-failed scan became incomplete");
    check(number(end, "qualified_mask") == 0 && number(end, "fail") == 8 &&
          number(end, "pass") == 0 && number(end, "not_tested") == 0 && mask(app) == 0, "all-failed scan retained stale membership");
    barrier(c); fixture("all-failed", c.output);
  });
  test("one sensor failure preserves healthy channels and channel-local evidence", [] {
    AutoSelectApp app; boot(app); app.bus.hardware.present[2] = false;
    Capture c(app); mockTx.input += command("FULL", 1); const auto end = finish(app, c);
    check(number(end, "pass") == 7 && number(end, "fail") == 1 &&
          number(end, "qualified_mask") == 251 && mask(app) == 251, "partial failure changed healthy selection");
    bool local = false;
    for (const auto& row : c.output) if (event(row, "FULL_CH", "1")) {
      const auto f = fields(row);
      if (number(f, "ch") == 2) local = f.at("status") == "fail" && f.at("scope") == "channel";
    }
    check(local, "sensor failure lost channel-local evidence");
    fixture("partial-failure", c.output);
  });
  test("cancel is incomplete without commit and blocks QUICK and CSV until explicit new FULL", [] {
    AutoSelectApp app; boot(app); const auto previous = mask(app);
    {
      Capture c(app); mockTx.input += command("FULL", 1);
      until(app, [&] { return c.ack && app.bus.hardware.operations.size() > c.ackOps + 12; }, "FULL did not enter initialization");
      mockTx.input += command("CANCEL", 1);
      const auto end = finish(app, c, "cancelled");
      check(end.at("complete") == "0" && end.at("committed") == "0" && end.at("incomplete") == "1", "partial cancellation committed");
      check(mask(app) == previous, "cancellation changed active qualified membership"); barrier(c);
      fixture("cancelled", c.output);
    }
    mockTx.bytes.clear(); const auto stopped = app.bus.hardware.operations.size(); pumps(app, 100);
    check(app.bus.hardware.operations.size() == stopped, "incomplete FULL resumed background I2C");
    for (const auto& row : rows(mockTx.bytes)) check(row[0] == '#', "incomplete FULL emitted measurement CSV");
    mockTx.input += command("QUICK", 2);
    until(app, [] { return error("incomplete"); }, "QUICK bypassed incomplete protection");
    check(app.bus.hardware.operations.size() == stopped, "rejected QUICK performed sensor I2C");
    mockTx.bytes.clear(); Capture c(app, 2); mockTx.input += command("FULL", 2);
    const auto end = finish(app, c);
    check(end.at("committed") == "1" && end.at("incomplete") == "0", "known-idle incomplete run prevented explicit FULL recovery");
  });
  test("disconnect performs finite cleanup and replays incomplete outcome after reconnect", [] {
    AutoSelectApp app; boot(app); Capture c(app); mockTx.input += command("FULL", 1);
    until(app, [&] { return c.ack && app.bus.hardware.operations.size() > c.ackOps + 12; }, "FULL did not start before disconnect");
    mockTx.connected = false; pumps(app, 100); const auto stopped = app.bus.hardware.operations.size();
    pumps(app, 100); check(app.bus.hardware.operations.size() == stopped, "disconnect cleanup did not terminate");
    mockTx.connected = true; mockTx.bytes.clear(); const auto end = finish(app, c, "disconnected");
    check(end.at("committed") == "0" && end.at("incomplete") == "1", "disconnected partial run committed");
    check(c.endOps == stopped, "reconnect requalified sensors instead of reporting retained results");
    until(app, [] { return caps("1", "1"); }, "reconnect did not passively advertise incomplete CAPS");
    fixture("disconnected", c.output);
    pumps(app, 3, 0); drain();
    mockTx.bytes.clear(); mockTx.input += command("STATUS", 1);
    until(app, [] { return !last("FULL_END", "1").empty(); }, "reconnected result not queryable", 0);
    check(fields(last("FULL_END", "1")).at("replay") == "1", "reconnected STATUS not marked replay");
    check(app.bus.hardware.operations.size() == stopped, "STATUS after disconnect repeated I2C");
  });
  test("final isolation failure reports bus_error and prevents commit", [] {
    AutoSelectApp app; boot(app); unsigned budget = 0;
    {
      Capture c(app); mockTx.input += command("FULL", 1); finish(app, c);
      budget = c.endResets - c.ackResets;
    }
    check(budget > 0, "FULL skipped final isolation");
    pumps(app, 3, 0); mockTx.bytes.clear(); const auto previous = mask(app);
    unsigned resets = 0;
    app.bus.hardware.resetHook = [&] { return ++resets >= budget ? I2C_TIMEOUT : I2C_OK; };
    Capture c(app, 2); mockTx.input += command("FULL", 2); const auto end = finish(app, c, "bus_error");
    check(end.at("committed") == "0" && end.at("incomplete") == "1" && mask(app) == previous, "failed isolation committed or erased selection");
    until(app, [] { return caps("1", "2"); }, "final isolation failure did not refresh CAPS");
    barrier(c); fixture("bus-error", c.output);
  });
  test("FULL does no I2C before the exact ACK completes under one-byte TX", [] {
    AutoSelectApp app; boot(app); Capture c(app);
    mockTx.maxChunk = 1; mockTx.writable = false;
    const auto before = app.bus.hardware.operations.size();
    mockTx.input += command("FULL", 1); pumps(app, 20);
    check(!c.ack && app.bus.hardware.operations.size() == before, "FULL executed before ACK could drain");
    mockTx.writable = true; until(app, [&] { return c.ack; }, "one-byte ACK never completed");
    check(c.ackOps == before, "partial ACK authorized initialization");
    finish(app, c); barrier(c);
  });
  test("duplicate FULL and STATUS reuse the terminal without new sensor I2C", [] {
    AutoSelectApp app; boot(app);
    { Capture c(app); mockTx.input += command("FULL", 1); finish(app, c); }
    pumps(app, 3, 0); drain(); const auto before = app.bus.hardware.operations.size();
    for (const char* verb : {"FULL", "STATUS"}) {
      mockTx.bytes.clear(); mockTx.input += command(verb, 1);
      until(app, [] { return !last("FULL_END", "1").empty(); }, "cached FULL result missing", 0);
      const auto f = fields(last("FULL_END", "1"));
      check(f.at("replay") == "1" && f.at("boundary") == "0", "cached FULL created a new epoch");
      check(app.bus.hardware.operations.size() == before, "duplicate/status replay performed sensor I2C");
    }
  });
  test("FULL yields between initialization writes and serves STATUS during qualification", [] {
    AutoSelectApp app; boot(app); Capture c(app); mockTx.input += command("FULL", 1);
    until(app, [&] { return c.ack; }, "FULL ACK missing");
    unsigned maxWrites = 0;
    for (unsigned i = 0; i < 30 && !c.ended; ++i) {
      const auto begin = app.bus.hardware.operations.size(); tick(app); unsigned writes = 0;
      for (size_t p = begin; p < app.bus.hardware.operations.size(); ++p) {
        const auto& op = app.bus.hardware.operations[p];
        if (!op.reading && op.addr == MOT_SENSOR_ADDR && op.data >= 0 && op.reg != 0x05) ++writes;
      }
      maxWrites = std::max(maxWrites, writes);
    }
    check(maxWrites <= 2, "FULL still blocks for the entire 16-register initialization");
    const auto begin = mockTx.bytes.size(); mockTx.input += command("STATUS", 1);
    unsigned polls = 0;
    for (; polls < 64; ++polls) {
      tick(app); bool answered = false;
      for (const auto& row : rows(mockTx.bytes.substr(begin))) answered = answered || event(row, "FULL_STATE", "1");
      if (answered) break;
    }
    check(polls < 64 && !c.ended, "STATUS stalled until qualification completed");
    finish(app, c);
  });
  test("cancel after final isolation keeps all candidate passes uncommitted", [] {
    AutoSelectApp app; boot(app); unsigned budget = 0;
    {
      Capture c(app); mockTx.input += command("FULL", 1); finish(app, c);
      budget = c.endResets - c.ackResets;
    }
    pumps(app, 3, 0); mockTx.bytes.clear();
    unsigned resets = 0; bool queued = false;
    app.bus.hardware.resetHook = [&] {
      if (++resets == budget) { mockTx.input += command("CANCEL", 2); queued = true; }
      return I2C_OK;
    };
    Capture c(app, 2); mockTx.input += command("FULL", 2);
    const auto end = finish(app, c, "cancelled");
    check(queued && number(end, "pass") == 8, "cancel was not injected after all eight candidates passed");
    check(end.at("complete") == "0" && end.at("committed") == "0" &&
              end.at("incomplete") == "1" && number(end, "qualified_mask") == 0,
          "final-isolation cancellation committed the candidate set");
    barrier(c);
  });
  test("FULL qualification and deadline survive millis and micros wrapping", [] {
    for (bool millisWrap : {true, false}) {
      fakeUs = 0; mockTx = MockTxState{};
      AutoSelectApp app; boot(app);
      fakeUs = millisWrap ? (static_cast<uint64_t>(UINT32_MAX) - 3000) * 1000 :
                           static_cast<uint64_t>(UINT32_MAX) - 3000;
      Capture c(app); mockTx.input += command("FULL", 1);
      const auto end = finish(app, c);
      check(end.at("complete") == "1" && end.at("committed") == "1" &&
                number(end, "qualified_mask") == 255,
            "clock wrap lost successful qualification or committed membership");
      check(number(end, "elapsed_ms") >= 8UL * MOT_QUALIFY_DURATION_MS &&
                number(end, "elapsed_ms") < 200000,
            "clock wrap corrupted the finite FULL elapsed time");
      barrier(c);
    }
  });
  test("disconnect after commit before END preserves committed results", [] {
    AutoSelectApp app; app.bus.hardware.present[3] = false; boot(app);
    app.bus.hardware.present[3] = true;
    Capture c(app); bool dropped = false;
    c.onRow = [&](const std::string& row) {
      if (!dropped && event(row, "FULL_CH", "1")) {
        check(mask(app) == 255 && !c.ended, "disconnect did not occur after commit before terminal");
        dropped = true; mockTx.connected = false;
      }
    };
    mockTx.input += command("FULL", 1);
    until(app, [&] { return dropped; }, "FULL did not reach committed reporting");
    pumps(app, 20); const auto stopped = app.bus.hardware.operations.size();
    mockTx.bytes.clear(); c.output.clear(); c.pending.clear();
    mockTx.connected = true;
    const auto end = finish(app, c);
    check(end.at("committed") == "1" && end.at("complete") == "1" &&
              end.at("incomplete") == "0" && number(end, "qualified_mask") == 255 &&
              mask(app) == 255,
          "transport disconnect rolled back an already committed FULL");
    check(c.endOps == stopped, "committed reconnect replay executed new sensor qualification");
    until(app, [] { return caps("0", "1"); }, "committed reconnect lost complete CAPS state");
  });
  test("whole FULL deadline expires after ACK without committing old or partial candidates", [] {
    AutoSelectApp app; boot(app); const unsigned previous = mask(app);
    Capture c(app); mockTx.input += command("FULL", 1);
    until(app, [&] { return c.ack; }, "FULL ACK missing before deadline jump");
    const auto limit = number(fields(last("ACK", "1")), "deadline_ms");
    fakeUs += (static_cast<uint64_t>(limit) + 1) * 1000;
    const auto end = finish(app, c, "timeout");
    check(end.at("complete") == "0" && end.at("committed") == "0" &&
              end.at("incomplete") == "1" && number(end, "qualified_mask") == 0 &&
              mask(app) == previous,
          "FULL deadline committed incomplete candidates or replaced previous membership");
    until(app, [] { return caps("1", "1"); }, "timeout did not passively advertise incomplete CAPS");
    barrier(c);
  });
  test("backend generation change aborts FULL and passively preserves incomplete observation", [] {
    AutoSelectApp app; boot(app); Capture c(app); mockTx.input += command("FULL", 1);
    until(app, [&] { return c.ack && app.bus.hardware.operations.size() > c.ackOps + 12; }, "FULL did not start");
    ++csvOutput().connectionCount;
    const auto end = finish(app, c, "disconnected");
    check(end.at("incomplete") == "1" && end.at("committed") == "0", "backend restart committed FULL");
    until(app, [] { return caps("1", "1"); }, "backend restart did not advertise latest CAPS");
    const auto stopped = app.bus.hardware.operations.size(); pumps(app, 100);
    check(app.bus.hardware.operations.size() == stopped, "passive backend recovery repeated qualification");
    fixture("caps-backend-restart", c.output); barrier(c);
  });
  test("saturated control queue and one-byte TX eventually deliver latest incomplete CAPS", [] {
    AutoSelectApp app; boot(app); Capture c(app, UINT32_MAX); mockTx.input += command("FULL", UINT32_MAX);
    until(app, [] { return !last("ACK", "4294967295").empty(); }, "largest job ACK missing");
    mockTx.maxChunk = 1; mockTx.writable = false;
    // Queue a real older CAPS=0 before the transition, then occupy every
    // remaining slot. The later dirty CAPS=1 must survive this older snapshot.
    mockTx.input += "CHECK/1 BIND " + session + "\n"; pumps(app, 4);
    const char* filler = "#CHECK v=1 event=ERROR session=none job=0 reason=tx_busy epoch=1";
    while (csvOutput().enqueueControl(filler, strlen(filler))) {}
    check(csvOutput().controlPending(), "could not saturate control queue");
    mockTx.input += command("CANCEL", UINT32_MAX); pumps(app, 30);
    mockTx.writable = true;
    until(app, [] { return caps("1", "4294967295"); }, "saturation lost incomplete CAPS update");
    until(app, [] { return !last("FULL_END", "4294967295").empty(); }, "saturation lost FULL_END");
    bool older = false;
    for (const auto& row : rows(mockTx.bytes))
      if (event(row, "CAPS", "4294967295") && fields(row).at("incomplete") == "0") older = true;
    check(older && caps("1", "4294967295"), "older queued CAPS erased the latest incomplete snapshot");
    check(last("ACK", "4294967295").size() && fields(last("FULL_END", "4294967295")).at("incomplete") == "1",
          "CAPS update damaged largest-job correlation");
    for (const auto& row : rows(mockTx.bytes))
      if (row.rfind("#CHECK ", 0) == 0) check(row.size() <= 255, "one-byte control row exceeds bound");
    fixture("caps-saturated", c.output);
  });
  std::cout << cases << " FULL cases passed\n";
  return 0;
} catch (const std::exception& failure) {
  std::cerr << "FAIL: " << failure.what() << '\n'; return 1;
} }
