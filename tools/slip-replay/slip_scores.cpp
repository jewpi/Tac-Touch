// Replays a recorded Motion v1 CSV through the firmware SlipEstimator (S15P31C105-360).
// Build with the sketch folder on the include path and MOT_SLIP_COLUMNS=1 (score.py does this).
// Input: Motion v1 identity/header and rows (34 required columns, optional extra columns ignored).
// A row with exactly one cell more than the header is treated as a capture-tool prefix and that cell is dropped.
// Each channel's read time is approximated by the row's time_ms (the device latches per channel within a scan).
// Reset boundaries follow the firmware where the CSV shows them: the first header (boot) and a committed
// `#FULL event=END` (collection resumes after FULL). A header sent again (START/HEADER) does not reset, as on the
// device. Runtime bus recovery (reset()/resetChannel()) leaves no trace in the CSV and cannot be replayed.
// A frame_seq gap means rows the device computed but did not send; every pair is broken there instead of
// spreading the next row's deltas over the gap, and the number of missing rows is reported on stderr.
// Output CSV: time_ms, then per tip cps, score (0.000..1.000, blank when not computed) and channel count.
#include <cstdio>
#include <iostream>
#include <map>
#include <sstream>
#include <string>
#include <vector>
#include "SlipEstimator.h"

#if !MOT_SLIP_COLUMNS
#error "Build slip_scores.cpp with -DMOT_SLIP_COLUMNS=1."
#endif

static std::vector<std::string> split(const std::string& line) {
  std::vector<std::string> cells;
  size_t begin = 0;
  for (size_t comma; (comma = line.find(',', begin)) != std::string::npos; begin = comma + 1)
    cells.push_back(line.substr(begin, comma - begin));
  cells.push_back(line.substr(begin));
  return cells;
}

int main() {
  std::map<std::string, size_t> at;
  size_t width = 0;
  bool headerSeen = false, haveSeq = false;
  unsigned long previousSeq = 0, missing = 0, gaps = 0;
  SlipEstimator estimator;
  std::string line;
  std::cout << "time_ms,left_cps,left_score,left_channels,right_cps,right_score,right_channels\n";
  while (std::getline(std::cin, line)) {
    if (!line.empty() && line.back() == '\r') line.pop_back();
    if (line.rfind("time_ms,", 0) == 0) {
      at.clear();
      const auto names = split(line);
      for (size_t i = 0; i < names.size(); ++i) at[names[i]] = i;
      width = names.size();
      if (!headerSeen) estimator.reset();
      headerSeen = true;
      continue;
    }
    if (line.rfind("#FULL event=END", 0) == 0 && line.find(" committed=1") != std::string::npos) {
      estimator.reset();
      haveSeq = false;
      continue;
    }
    if (!width || line.empty() || line[0] == '#') continue;
    auto cells = split(line);
    if (cells.size() == width + 1) cells.erase(cells.begin());
    if (cells.size() != width) continue;
    auto cell = [&](const std::string& name) -> const std::string& {
      static const std::string none;
      const auto it = at.find(name);
      return it == at.end() ? none : cells[it->second];
    };
    AcquisitionFrame frame;
    frame.busAvailable = true;
    try {
      frame.scanStartMs = static_cast<uint32_t>(std::stoul(cell("time_ms")));
    } catch (...) {
      continue;
    }
    frame.completedAtMs = frame.scanStartMs;
    const std::string& seqText = cell("frame_seq");
    if (!seqText.empty()) {
      const unsigned long seq = std::stoul(seqText);
      if (haveSeq && seq != previousSeq + 1) {
        if (seq > previousSeq + 1) missing += seq - previousSeq - 1;
        ++gaps;
        AcquisitionFrame gap;  // busAvailable=false: no channel is usable, so every pair restarts
        gap.scanStartMs = frame.scanStartMs;
        gap.completedAtMs = frame.scanStartMs;
        estimator.update(gap);
      }
      previousSeq = seq;
      haveSeq = true;
    }
    for (uint8_t ch = 0; ch < MOT_CHANNEL_COUNT; ++ch) {
      const std::string prefix = "ch" + std::to_string(ch) + "_";
      const std::string& status = cell(prefix + "status");
      const int bits = status.empty() ? 0 : std::stoi(status);
      AcquiredChannel& channel = frame.channel[ch];
      channel.admitted = bits & 4;
      const std::string& dx = cell(prefix + "raw_dx");
      const std::string& dy = cell(prefix + "raw_dy");
      if ((bits & 1) && !dx.empty() && !dy.empty()) {
        channel.motion.valid = true;
        channel.motion.dx = static_cast<int16_t>(std::stoi(dx));
        channel.motion.dy = static_cast<int16_t>(std::stoi(dy));
        channel.motion.motion = channel.motion.dx || channel.motion.dy;
        channel.motion.atUs = frame.scanStartMs * 1000U;
      }
    }
    estimator.update(frame);
    std::cout << frame.scanStartMs;
    for (const SlipScore::Tip& tip : estimator.result().tip) {
      char text[48];
      if (tip.computed)
        std::snprintf(text, sizeof(text), ",%lu,%u.%03u,%u", static_cast<unsigned long>(tip.averageCps),
                      static_cast<unsigned>(tip.scoreMilli / 1000U), static_cast<unsigned>(tip.scoreMilli % 1000U),
                      static_cast<unsigned>(tip.channels));
      else
        std::snprintf(text, sizeof(text), ",,,%u", static_cast<unsigned>(tip.channels));
      std::cout << text;
    }
    std::cout << '\n';
  }
  if (gaps) std::cerr << "frame_seq gaps: " << gaps << ", missing rows: " << missing << '\n';
  return 0;
}
