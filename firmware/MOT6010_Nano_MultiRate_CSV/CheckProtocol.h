#ifndef SENSOR_CHECK_PROTOCOL_H
#define SENSOR_CHECK_PROTOCOL_H

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

namespace SensorCheck {

// Return a complete payload only. Never publish a syntactically plausible
// truncated capability line when a field grows beyond the fixed TX bound.
inline size_t formatCaps(char* line,size_t capacity,const char* board,const char* session,
                         const char* phase,uint32_t job,uint32_t epoch,
                         uint32_t replyCoalesced,bool incomplete) {
  if (!line || !capacity) return 0;
  const int used=snprintf(line,capacity,
      "#CHECK v=1 event=CAPS board=%s modes=quick,full,status,cancel full=1 session=%s phase=%s job=%lu epoch=%lu max_inflight=1 reply_coalesced=%lu incomplete=%u",
      board,session,phase,static_cast<unsigned long>(job),static_cast<unsigned long>(epoch),
      static_cast<unsigned long>(replyCoalesced),incomplete?1U:0U);
  if (used<0 || static_cast<size_t>(used)>=capacity || used>255) { line[0]='\0'; return 0; }
  return static_cast<size_t>(used);
}

// Payload bytes only: an optional CR and the terminating LF are not counted.
constexpr size_t RX_BYTES = 96;
constexpr uint32_t PARTIAL_TIMEOUT_MS = 1000;
constexpr size_t BYTES_PER_POLL = 64;

enum class Verb { Bind, Quick, Status, Cancel, Full };

struct Command {
  Verb verb = Verb::Bind;
  char session[17] = {};
  uint32_t job = 0;
};

enum class ParseResult { None, Ready, Invalid, Overflow, Timeout };

// Framing/parser only. Binding, job ownership and duplicate execution belong to
// the controller. out is changed only when a complete command is Ready.
class LineParser {
 public:
  ParseResult feed(uint8_t byte, uint32_t nowMs, Command& out) {
    const ParseResult timed = expire(nowMs);
    if (discarding_) {
      if (byte == '\n') reset();
      return timed;
    }
    if (byte == '\n') {
      if (length_ == 0) {
        reset();
        return ParseResult::None;
      }
      line_[length_] = '\0';
      const ParseResult result = parse(out);
      reset();
      return result;
    }
    if (pendingCr_) return discard(ParseResult::Invalid);
    if (byte == '\r') {
      begin(nowMs);
      pendingCr_ = true;
      return ParseResult::None;
    }
    // Accept printable ASCII only. In particular NUL cannot truncate a line.
    if (byte < 0x20 || byte > 0x7e) return discard(ParseResult::Invalid);
    if (length_ == RX_BYTES) return discard(ParseResult::Overflow);
    begin(nowMs);
    line_[length_++] = static_cast<char>(byte);
    return ParseResult::None;
  }

  ParseResult expire(uint32_t nowMs) {
    // Bound the entire partial line, not just the gap since the latest byte.
    // Unsigned subtraction also handles the millis() wrap at UINT32_MAX.
    if (!discarding_ && partial_ &&
        static_cast<uint32_t>(nowMs - startedMs_) >= PARTIAL_TIMEOUT_MS) {
      return discard(ParseResult::Timeout);
    }
    return ParseResult::None;
  }

  void reset() {
    length_ = 0;
    startedMs_ = 0;
    partial_ = false;
    pendingCr_ = false;
    discarding_ = false;
    line_[0] = '\0';
  }

 private:
  char line_[RX_BYTES + 1] = {};
  size_t length_ = 0;
  uint32_t startedMs_ = 0;
  bool partial_ = false;
  bool pendingCr_ = false;
  bool discarding_ = false;

  void begin(uint32_t nowMs) {
    if (!partial_) {
      partial_ = true;
      startedMs_ = nowMs;
    }
  }

  ParseResult discard(ParseResult result) {
    length_ = 0;
    partial_ = false;
    pendingCr_ = false;
    discarding_ = true;
    return result;
  }

  static bool token(const char* text, size_t length, const char* expected) {
    return strlen(expected) == length && memcmp(text, expected, length) == 0;
  }

  ParseResult parse(Command& out) const {
    constexpr char prefix[] = "CHECK/1";
    constexpr size_t prefixLength = sizeof(prefix) - 1;
    // Foreign versions, START and ordinary noise are deliberately ignored.
    if (length_ < prefixLength ||
        memcmp(line_, prefix, prefixLength) != 0 ||
        (length_ > prefixLength && line_[prefixLength] != ' ')) {
      return ParseResult::None;
    }
    if (length_ == prefixLength) return ParseResult::Invalid;
    const char* verb = line_ + prefixLength + 1;
    const char* separator = strchr(verb, ' ');
    if (separator == nullptr) return ParseResult::Invalid;
    const size_t verbLength = static_cast<size_t>(separator - verb);
    Command candidate;
    if (token(verb, verbLength, "BIND")) candidate.verb = Verb::Bind;
    else if (token(verb, verbLength, "QUICK")) candidate.verb = Verb::Quick;
    else if (token(verb, verbLength, "STATUS")) candidate.verb = Verb::Status;
    else if (token(verb, verbLength, "CANCEL")) candidate.verb = Verb::Cancel;
    else if (token(verb, verbLength, "FULL")) candidate.verb = Verb::Full;
    else return ParseResult::Invalid;

    const char* session = separator + 1;
    const size_t remaining = strlen(session);
    if (remaining < 16) return ParseResult::Invalid;
    bool nonzero = false;
    for (size_t i = 0; i < 16; ++i) {
      const char c = session[i];
      char canonical;
      if (c >= '0' && c <= '9') canonical = c;
      else if (c >= 'a' && c <= 'f') canonical = c;
      else if (c >= 'A' && c <= 'F') canonical = static_cast<char>(c - 'A' + 'a');
      else return ParseResult::Invalid;
      candidate.session[i] = canonical;
      nonzero = nonzero || canonical != '0';
    }
    if (!nonzero) return ParseResult::Invalid;
    candidate.session[16] = '\0';
    if (candidate.verb == Verb::Bind) {
      if (remaining != 16) return ParseResult::Invalid;
    } else {
      if (remaining < 18 || session[16] != ' ') return ParseResult::Invalid;
      const char* number = session + 17;
      uint32_t value = 0;
      for (; *number != '\0'; ++number) {
        if (*number < '0' || *number > '9') return ParseResult::Invalid;
        const uint32_t digit = static_cast<uint32_t>(*number - '0');
        if (value > (UINT32_MAX - digit) / 10U) return ParseResult::Invalid;
        value = value * 10U + digit;
      }
      if (value == 0 && candidate.verb != Verb::Status) return ParseResult::Invalid;
      candidate.job = value;
    }
    out = candidate;
    return ParseResult::Ready;
  }
};

}  // namespace SensorCheck

#endif
