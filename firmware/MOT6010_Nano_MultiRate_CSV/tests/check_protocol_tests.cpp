#include "../CheckProtocol.h"

#include <functional>
#include <iostream>
#include <stdexcept>
#include <string>
#include <vector>

using SensorCheck::Command;
using SensorCheck::LineParser;
using SensorCheck::ParseResult;
using SensorCheck::Verb;

static unsigned cases = 0;
static const char* SESSION = "0123456789abcdef";

static void check(bool yes, const char* message) {
  if (!yes) throw std::runtime_error(message);
}

struct Received {
  std::vector<ParseResult> events;
  std::vector<Command> commands;
};

static Received feed(LineParser& parser, const std::string& bytes, uint32_t now = 1) {
  Received result;
  Command command;
  for (const unsigned char byte : bytes) {
    const ParseResult event = parser.feed(byte, now, command);
    if (event != ParseResult::None) result.events.push_back(event);
    if (event == ParseResult::Ready) result.commands.push_back(command);
  }
  return result;
}

static std::string line(const char* verb = "QUICK", const char* job = "1") {
  return std::string("CHECK/1 ") + verb + " " + SESSION + " " + job + "\n";
}

static Command ready(const std::string& bytes) {
  LineParser parser;
  const Received result = feed(parser, bytes);
  check(result.events == std::vector<ParseResult>{ParseResult::Ready}, "expected exactly one complete command");
  check(result.commands.size() == 1, "missing parsed command");
  return result.commands[0];
}

static void rejected(const std::string& bytes) {
  LineParser parser;
  check(feed(parser, bytes).commands.empty(), "invalid input became an executable command");
}

static void test(const char* name, const std::function<void()>& body) {
  body();
  ++cases;
  std::cout << "PASS " << name << '\n';
}

int main() {
  static_assert(SensorCheck::RX_BYTES == 96, "wire payload bound changed");
  static_assert(SensorCheck::PARTIAL_TIMEOUT_MS == 1000, "partial deadline changed");
  static_assert(SensorCheck::BYTES_PER_POLL == 64, "controller polling budget changed");
  try {
    test("BIND canonicalizes a nonzero 16-hex session without a job", [] {
      const Command command = ready("CHECK/1 BIND 0123456789ABCDEF\n");
      check(command.verb == Verb::Bind && command.job == 0, "BIND was misclassified");
      check(std::string(command.session) == SESSION, "session was not canonicalized");
      check(ready("CHECK/1 BIND 000000000000000A\n").session[15] == 'a', "leading-zero session was rejected");
    });
    test("all job verbs and the uint32 maximum are parsed", [] {
      check(ready(line()).verb == Verb::Quick, "QUICK was misclassified");
      check(ready(line("STATUS", "0")).verb == Verb::Status, "STATUS was misclassified");
      check(ready(line("CANCEL", "2")).verb == Verb::Cancel, "CANCEL was misclassified");
      const Command full = ready(line("FULL", "4294967295"));
      check(full.verb == Verb::Full && full.job == UINT32_MAX, "FULL/uint32 maximum was not preserved");
      check(ready(line("QUICK", "0001")).job == 1, "decimal leading zeroes changed the value");
    });
    test("only STATUS accepts job zero", [] {
      check(ready(line("STATUS", "0")).job == 0, "latest STATUS was rejected");
      for (const char* verb : {"QUICK", "CANCEL", "FULL"}) rejected(line(verb, "0"));
      rejected(std::string("CHECK/1 BIND ") + SESSION + " 1\n");
    });
    test("invalid sessions cannot become commands", [] {
      for (const char* session : {"0000000000000000", "0123456789abcde", "0123456789abcdef0", "0123456789abcdeg", "0123456789abcde!"}) {
        rejected(std::string("CHECK/1 QUICK ") + session + " 1\n");
      }
    });
    test("invalid uint32 syntax and overflow cannot become commands", [] {
      for (const char* job : {"", "-1", "+1", "1x", "0x1", "4294967296", "9999999999999999999999999999", "1 2", "1 "}) {
        rejected(line("QUICK", job));
      }
    });
    test("spacing and command words are strict", [] {
      for (const std::string& text : {
             std::string(" CHECK/1 QUICK ") + SESSION + " 1\n",
             std::string("CHECK/1  QUICK ") + SESSION + " 1\n",
             std::string("CHECK/1 QUICK  ") + SESSION + " 1\n",
             std::string("CHECK/1 QUICK ") + SESSION + "  1\n",
             std::string("CHECK/1 quick ") + SESSION + " 1\n",
             std::string("CHECK/1 RESET ") + SESSION + " 1\n",
             std::string("CHECK/1 QUICK\t") + SESSION + " 1\n",
             std::string("CHECK/1 QUICK ") + SESSION + "\t1\n",
             std::string("CHECK/1\n"), std::string("CHECK/1 QUICK\n")}) rejected(text);
    });
    test("foreign prefixes START and noise have no effect", [] {
      LineParser parser;
      const Received result = feed(parser, std::string("START\nnoise\nCHECK/2 QUICK ") + SESSION + " 1\nCHECK/1x\n" + line());
      check(result.events == std::vector<ParseResult>{ParseResult::Ready}, "foreign input produced a parser event");
      check(result.commands.size() == 1, "foreign input affected the following command");
    });
    test("commands are delivered only at LF and support CRLF", [] {
      LineParser parser;
      Command out;
      const std::string body = line().substr(0, line().size() - 1);
      check(feed(parser, body).commands.empty(), "partial command was delivered");
      check(parser.feed('\r', 2, out) == ParseResult::None, "CR prematurely completed a command");
      check(parser.feed('\n', 3, out) == ParseResult::Ready && out.job == 1, "CRLF did not complete the command");
      check(ready("CHECK/1 BIND 0123456789abcdef\r\n").verb == Verb::Bind, "BIND CRLF was rejected");
    });
    test("empty lines do not produce commands", [] {
      LineParser parser;
      check(feed(parser, "\n\r\n\n").events.empty(), "empty line produced an event");
      check(feed(parser, line()).commands.size() == 1, "empty lines changed the following command");
    });
    test("embedded CR discards the entire remaining line", [] {
      LineParser parser;
      const Received result = feed(parser, std::string("CHECK/1 QUI\r") + line() + line("QUICK", "2"));
      check(result.events == std::vector<ParseResult>{ParseResult::Invalid, ParseResult::Ready}, "embedded CR was not one framing failure");
      check(result.commands.size() == 1 && result.commands[0].job == 2, "embedded CR suffix was executed");
    });
    test("NUL non-ASCII and control bytes cannot hide executable suffixes", [] {
      for (const unsigned value : {0U, 1U, 9U, 127U, 128U, 255U}) {
        LineParser parser;
        std::string bytes = "CHECK/1 ";
        bytes.push_back(static_cast<char>(value));
        bytes += line();
        bytes += line("QUICK", "2");
        const Received result = feed(parser, bytes);
        check(result.events == std::vector<ParseResult>{ParseResult::Invalid, ParseResult::Ready}, "invalid byte did not discard through LF");
        check(result.commands.size() == 1 && result.commands[0].job == 2, "a corrupted-line suffix executed");
      }
    });
    test("96 payload bytes exclude LF and CRLF terminators", [] {
      for (const char* end : {"\n", "\r\n"}) {
        LineParser parser;
        check(feed(parser, std::string(SensorCheck::RX_BYTES, 'X') + end).events.empty(), "96 payload bytes overflowed");
        check(feed(parser, line()).commands.size() == 1, "maximum-length line did not resynchronize");
      }
    });
    test("the 97th payload byte overflows once and waits for LF", [] {
      LineParser parser;
      const Received overflow = feed(parser, std::string(SensorCheck::RX_BYTES + 1, 'X') + line());
      check(overflow.events == std::vector<ParseResult>{ParseResult::Overflow}, "overflow event repeated or its suffix executed");
      check(feed(parser, line("QUICK", "2")).commands[0].job == 2, "overflow did not recover at LF");
    });
    test("partial deadline is absolute from the first byte", [] {
      LineParser parser;
      Command out;
      check(parser.feed('C', 0, out) == ParseResult::None, "first byte failed");
      check(feed(parser, "HECK/1 QUICK ", 999).events.empty(), "deadline expired early");
      check(parser.expire(999) == ParseResult::None, "deadline expired before 1000 ms");
      check(parser.expire(1000) == ParseResult::Timeout, "partial bytes extended the absolute deadline");
      check(parser.expire(2000) == ParseResult::None, "timeout was reported repeatedly");
      check(feed(parser, line(), 2000).events.empty(), "late suffix after timeout became a command");
      check(feed(parser, line("QUICK", "2"), 2000).commands[0].job == 2, "timeout did not recover at LF");
    });
    test("feed reports timeout and consumes a late terminating LF", [] {
      LineParser parser;
      Command out;
      check(feed(parser, line().substr(0, line().size() - 1), 50).events.empty(), "partial command completed early");
      check(parser.feed('\n', 1050, out) == ParseResult::Timeout, "late LF completed an expired command");
      check(feed(parser, line("QUICK", "2"), 1050).commands[0].job == 2, "late LF failed to resynchronize");
    });
    test("partial timeouts and valid commands are wrap safe", [] {
      LineParser parser;
      Command out;
      const uint32_t start = UINT32_MAX - 499U;
      check(parser.feed('C', start, out) == ParseResult::None, "first wrap byte failed");
      check(parser.expire(static_cast<uint32_t>(start + 999U)) == ParseResult::None, "wrap expired early");
      check(parser.expire(static_cast<uint32_t>(start + 1000U)) == ParseResult::Timeout, "wrap suppressed the deadline");
      parser.reset();
      check(feed(parser, line().substr(0, line().size() - 1), start).events.empty(), "wrap partial completed early");
      check(parser.feed('\n', static_cast<uint32_t>(start + 500U), out) == ParseResult::Ready, "valid command across wrap was rejected");
    });
    test("out remains untouched until Ready and explicit reset clears framing", [] {
      LineParser parser;
      Command out;
      out.verb = Verb::Full;
      strcpy(out.session, "fedcba9876543210");
      out.job = 42;
      check(parser.feed(0, 0, out) == ParseResult::Invalid, "NUL was not rejected");
      check(out.verb == Verb::Full && out.job == 42 && std::string(out.session) == "fedcba9876543210", "invalid input mutated out");
      parser.reset();
      check(parser.feed('C', 0, out) == ParseResult::None, "partial command failed");
      check(parser.expire(1000) == ParseResult::Timeout, "partial did not time out");
      check(out.verb == Verb::Full && out.job == 42 && std::string(out.session) == "fedcba9876543210", "timeout mutated out");
      parser.reset();
      check(feed(parser, line()).commands.size() == 1, "explicit reset failed to clear discard state");
    });
    std::cout << cases << " parser cases passed\n";
    return 0;
  } catch (const std::exception& error) {
    std::cerr << "FAIL: " << error.what() << '\n';
    return 1;
  }
}
