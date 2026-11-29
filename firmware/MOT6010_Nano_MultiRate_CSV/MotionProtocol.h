#pragma once
#include <string.h>
#include "CsvProtocol.h"

#if MOT_SLIP_COLUMNS
// Selected columns of algo=slip_score rev 1 (SlipEstimator.h). Per tip:
// window-average speed (counts/s) and score (0.000..1.000), blank when not
// computed, then the number of channels that produced a speed in this scan.
#define MOT_MOTION_ALGO "algo=slip_score algo_rev=1"
#define MOT_MOTION_SLIP_HEADER ",left_slip_cps,left_slip_score,left_slip_channels" \
                               ",right_slip_cps,right_slip_score,right_slip_channels"
#else
#define MOT_MOTION_ALGO "algo=none algo_rev=0"
#define MOT_MOTION_SLIP_HEADER ""
#endif

namespace MotionProtocol {
static constexpr size_t MAX_COMMAND = 64;
static constexpr size_t ID_SIZE = 32;
static constexpr size_t HEADER_CAPACITY = 20 + MOT_CHANNEL_COUNT*64 + sizeof(MOT_MOTION_SLIP_HEADER);

inline bool validId(const char* id) {
  if (strlen(id) != ID_SIZE) return false;
  for (size_t i=0; i<ID_SIZE; ++i) {
    const char c=id[i];
    if (!(c>='0' && c<='9') && !(c>='a' && c<='f')) return false;
  }
  return true;
}

// A generated header uses the same configured channel indices as rows and FULL.
inline size_t formatDescription(char* buffer, size_t capacity, bool header) {
  int written=snprintf(buffer,capacity,"%s",header?"time_ms,frame_seq":
      "#MOTION v=1 layout=mot6010_mux layout_rev=1 " MOT_MOTION_ALGO " status_v=1 channels=");
  if (written<0 || static_cast<size_t>(written)>=capacity) return 0;
  size_t used=static_cast<size_t>(written);
  for (unsigned ch=0; ch<MOT_CHANNEL_COUNT; ++ch) {
    if (header) {
      written=snprintf(buffer+used,capacity-used,",ch%u_raw_dx,ch%u_raw_dy,ch%u_iqa,ch%u_status",
                       ch,ch,ch,ch);
    } else {
      written=snprintf(buffer+used,capacity-used,"%s%u",ch?",":"",ch);
    }
    if (written<0 || static_cast<size_t>(written)>=capacity-used) return 0;
    used+=static_cast<size_t>(written);
  }
  if (header) {
    written=snprintf(buffer+used,capacity-used,"%s",MOT_MOTION_SLIP_HEADER);
    if (written<0 || static_cast<size_t>(written)>=capacity-used) return 0;
    used+=static_cast<size_t>(written);
  }
  if (capacity-used<2) return 0;
  buffer[used++]='\n'; buffer[used]='\0';
  return used;
}

inline size_t formatFrame(const CsvFrame& frame, char* buffer, size_t capacity) {
  int written=snprintf(buffer,capacity,"%lu,%lu",static_cast<unsigned long>(frame.timeMs),
                       static_cast<unsigned long>(frame.frameSeq));
  if (written<0 || static_cast<size_t>(written)>=capacity) return 0;
  size_t used=static_cast<size_t>(written);
  for (const CsvChannel& channel : frame.channel) {
    const bool qualified=!(channel.status & CsvStatus::EXCLUDED);
    const bool usable=qualified && !(channel.status & CsvStatus::BUS_BLOCKED);
    const bool motion=usable && (channel.status & CsvStatus::MOTION_VALID);
    const bool quality=usable && (channel.status & CsvStatus::QUALITY_VALID) &&
        !(channel.status & CsvStatus::QUALITY_STALE);
    // The current register contract has no confirmed overflow flag. Do not
    // infer one from valid signed-12 extrema.
    const unsigned status=(qualified?4U:0U) | (quality?2U:0U) | (motion?1U:0U);
    char dx[8]={}, dy[8]={}, iqa[8]={};
    if (motion) {
      snprintf(dx,sizeof(dx),"%d",static_cast<int>(channel.dx));
      snprintf(dy,sizeof(dy),"%d",static_cast<int>(channel.dy));
    }
    if (quality) snprintf(iqa,sizeof(iqa),"%d",static_cast<int>(channel.iqa));
    written=snprintf(buffer+used,capacity-used,",%s,%s,%s,%u",dx,dy,iqa,status);
    if (written<0 || static_cast<size_t>(written)>=capacity-used) return 0;
    used+=static_cast<size_t>(written);
  }
#if MOT_SLIP_COLUMNS
  for (const SlipScore::Tip& tip : frame.slip.tip) {
    // A tip without a speed in the window is blank; a computed zero stays 0.
    char cps[12]={}, score[8]={};
    if (tip.computed) {
      snprintf(cps,sizeof(cps),"%lu",static_cast<unsigned long>(tip.averageCps));
      snprintf(score,sizeof(score),"%u.%03u",static_cast<unsigned>(tip.scoreMilli/SlipScore::SCORE_SCALE),
               static_cast<unsigned>(tip.scoreMilli%SlipScore::SCORE_SCALE));
    }
    written=snprintf(buffer+used,capacity-used,",%s,%s,%u",cps,score,static_cast<unsigned>(tip.channels));
    if (written<0 || static_cast<size_t>(written)>=capacity-used) return 0;
    used+=static_cast<size_t>(written);
  }
#endif
  if (capacity-used<2) return 0;
  buffer[used++]='\n'; buffer[used]='\0';
  return used;
}
}
