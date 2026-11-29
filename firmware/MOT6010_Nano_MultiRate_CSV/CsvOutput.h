#pragma once
#include <Arduino.h>
#include <stdio.h>
#include <string.h>
#include <type_traits>
#include "CsvProtocol.h"
#if MOT_MOTION_FULL
#include "MotionProtocol.h"
#endif
#ifndef MOT_TX_BACKEND
#include "NativeUsbTx.h"
#define MOT_TX_BACKEND NativeUsbTx
#endif

// Complete frames, diagnostics and required control replies share one stream.
// A line already in progress always finishes before another line starts.
class CsvOutput {
 public:
  MOT_TX_BACKEND hardware;
  uint32_t sentRows = 0, droppedRows = 0, diagnosticsDropped = 0;
  uint32_t acceptedBytes = 0, writeErrors = 0, connectionCount = 0;

  void begin(uint32_t baud) {
    hardware.begin(baud);
    dataHead_=dataCount_=diagHead_=diagCount_=controlHead_=controlCount_=0;
    active_=NONE; activeLength_=activeOffset_=0;
    diagTurn_=false;
    lastControlTicket_=lastCompletedTicket_=activeControlTicket_=0;
    dataReady_=connected_=paused_=false; sessionStage_=3;
#if MOT_MOTION_FULL
    resetMotionSession();
    motionHeaderLength_=MotionProtocol::formatDescription(motionHeader_,sizeof(motionHeader_),true);
#endif
    sentRows=droppedRows=diagnosticsDropped=acceptedBytes=writeErrors=connectionCount=0;
    memset(qualitySeen_,0,sizeof(qualitySeen_));
    memset(lastQualityGeneration_,0,sizeof(lastQualityGeneration_));
    poll();
  }
  bool connected() { return hardware.connected(); }
  int readByte() { return hardware.readByte(); }
  uint8_t queuedRows() const { return dataCount_; }
  // A failed enqueue leaves ownership with the caller: required replies must be retried.
  bool enqueueControl(const char* line, size_t length) {
#if MOT_MOTION_FULL
    const char prefix[]="#FULL ";
#else
    const char prefix[]="#CHECK ";
#endif
    if (!line || length<sizeof(prefix)-1 || length>=CONTROL_LINE_BYTES ||
        memcmp(line,prefix,sizeof(prefix)-1)!=0 || !hardware.connected() || controlCount_>=CONTROL_QUEUE_DEPTH)
      return false;
    for (size_t i=0;i<length;++i)
      if (line[i]=='\r' || line[i]=='\n' || line[i]=='\0') return false;
    const uint8_t slot=(controlHead_+controlCount_)%CONTROL_QUEUE_DEPTH;
    memcpy(control_[slot],line,length); control_[slot][length]='\n';
    controlLength_[slot]=length+1;
    if (++lastControlTicket_==0) ++lastControlTicket_;
    controlTicket_[slot]=lastControlTicket_; ++controlCount_;
    return true;
  }
  bool controlPending() const { return controlCount_!=0 || active_==CONTROL; }
  uint32_t lastControlTicket() const { return lastControlTicket_; }
  // Tickets are ordered within a transport lifetime; callers invalidate them on
  // connectionCount/writeErrors changes. Outstanding comparisons span less than 2^31.
  bool controlComplete(uint32_t ticket) const {
    return ticket!=0 && lastCompletedTicket_!=0 &&
           static_cast<int32_t>(lastCompletedTicket_-ticket)>=0;
  }
  void pauseData() {
    paused_=true;
    droppedRows+=dataCount_; diagnosticsDropped+=diagCount_;
    dataHead_=dataCount_=diagHead_=diagCount_=0;
    // Only an already-started line owns the stream; an unwritten row may be discarded.
    if (activeOffset_==0 && (active_==DATA || active_==DIAG)) {
      if (active_==DATA) ++droppedRows; else ++diagnosticsDropped;
      active_=NONE; activeLength_=activeOffset_=0;
    }
  }
  bool dataBoundaryReady() const { return dataCount_==0 && active_==NONE; }
  void resumeData() {
    paused_=false;
    memset(qualitySeen_,0,sizeof(qualitySeen_));
    memset(lastQualityGeneration_,0,sizeof(lastQualityGeneration_));
  }
  void setDataReady() {
#if MOT_MOTION_FULL
    dataReady_=true;
#else
    if (!dataReady_) { dataReady_=true; if (connected_) sessionStage_=0; }
#endif
  }
#if MOT_MOTION_FULL
  void setMotionStreaming(bool enabled) {
    if (!enabled && motionStreaming_) {
      droppedRows+=dataCount_;
      dataHead_=dataCount_=0;
      if (active_==DATA && activeOffset_==0) { ++droppedRows; active_=NONE; }
      motionHeaderSent_=false;
    }
    motionStreaming_=enabled;
  }
  bool motionFramesEnabled() const {
    return motionStreaming_ && motionHeaderSent_ && dataReady_ && connected_ && !paused_;
  }
  void requestMotionHeader() {
    if (sessionStage_==3) motionHeaderRequested_=true;
  }
#endif
  bool enqueueFrame(const CsvFrame& frame) {
#if MOT_MOTION_FULL
    if (!motionFramesEnabled()) return false;
#endif
    if (paused_ || !dataReady_ || !hardware.connected() || dataCount_ >= MOT_TX_DATA_QUEUE_DEPTH) {
      ++droppedRows; return false;
    }
    data_[(dataHead_+dataCount_)%MOT_TX_DATA_QUEUE_DEPTH]=frame;
    ++dataCount_; return true;
  }
  bool enqueueDiagnostic(const char* text, size_t length) {
    if (!MOT_CSV_DIAGNOSTICS) return true;
    if (paused_ || !hardware.connected() || diagCount_ >= MOT_TX_DIAG_QUEUE_DEPTH ||
        length > MOT_TX_DIAG_LINE_BYTES-4 || (!text && length)) {
      ++diagnosticsDropped; return false;
    }
    for (size_t i=0;i<length;++i)
      if (text[i]=='\r' || text[i]=='\n') { ++diagnosticsDropped; return false; }
    char* line=diag_[(diagHead_+diagCount_)%MOT_TX_DIAG_QUEUE_DEPTH];
    line[0]='#'; line[1]=' ';
    memcpy(line+2,text,length); line[length+2]='\n'; line[length+3]='\0';
    ++diagCount_; return true;
  }

  void poll() {
    const bool nowConnected=hardware.connected();
    if (nowConnected != connected_) {
      if (!nowConnected) discardPending();
      else {
        ++connectionCount;
        memset(qualitySeen_,0,sizeof(qualitySeen_));
#if !MOT_MOTION_FULL
        sessionStage_=dataReady_ ? 0 : 3;
#endif
      }
      connected_=nowConnected;
    }
    if (!connected_) return;
    for (uint8_t packet=0;packet<MOT_TX_POLL_PACKETS;++packet) {
      if (active_==NONE && !startLine()) return;
#if MOT_MOTION_FULL
      const char* bytes=active_==HEADER?motionHeader_:activeText_;
#else
      const char* bytes=active_==HEADER?CsvProtocol::header():activeText_;
#endif
      const size_t remaining=activeLength_-activeOffset_;
      const size_t request=remaining>63 ? 63 : remaining;
      const size_t written=hardware.writeSome(reinterpret_cast<const uint8_t*>(bytes+activeOffset_),request);
      if (written>request) {
        ++writeErrors; discardPending();
        memset(qualitySeen_,0,sizeof(qualitySeen_));
#if !MOT_MOTION_FULL
        sessionStage_=dataReady_ ? 0 : 3;
#endif
        return;
      }
      if (!written) return;
      acceptedBytes+=written; activeOffset_+=written;
      if (activeOffset_==activeLength_) finishLine();
    }
  }

 private:
  enum Active { NONE, SYNC, PROTO, HEADER, DATA, DIAG, CONTROL };
  static constexpr uint8_t CONTROL_QUEUE_DEPTH=4;
  static constexpr size_t CONTROL_LINE_BYTES=256;
  CsvFrame data_[MOT_TX_DATA_QUEUE_DEPTH];
  CsvFrame activeFrame_;
  char diag_[MOT_TX_DIAG_QUEUE_DEPTH][MOT_TX_DIAG_LINE_BYTES];
  char control_[CONTROL_QUEUE_DEPTH][CONTROL_LINE_BYTES];
  size_t controlLength_[CONTROL_QUEUE_DEPTH] = {};
  uint32_t controlTicket_[CONTROL_QUEUE_DEPTH] = {};
  uint32_t lastControlTicket_=0,lastCompletedTicket_=0,activeControlTicket_=0;
  static const size_t DATA_DIAG_BYTES = MOT_TX_DATA_LINE_BYTES > MOT_TX_DIAG_LINE_BYTES ? MOT_TX_DATA_LINE_BYTES : MOT_TX_DIAG_LINE_BYTES;
  static const size_t ACTIVE_BYTES = DATA_DIAG_BYTES > CONTROL_LINE_BYTES ? DATA_DIAG_BYTES : CONTROL_LINE_BYTES;
  char activeText_[ACTIVE_BYTES];
  uint8_t dataHead_=0,dataCount_=0,diagHead_=0,diagCount_=0;
  uint8_t controlHead_=0,controlCount_=0;
  Active active_=NONE;
  size_t activeLength_=0,activeOffset_=0;
  bool dataReady_=false,connected_=false,paused_=false;
  uint8_t sessionStage_=3;
  uint32_t lastQualityGeneration_[MOT_CHANNEL_COUNT] = {};
  bool qualitySeen_[MOT_CHANNEL_COUNT] = {};
#if MOT_MOTION_FULL
  char motionHeader_[MotionProtocol::HEADER_CAPACITY];
  size_t motionHeaderLength_=0;
  bool motionStreaming_=false, motionHeaderRequested_=false, motionHeaderSent_=false;
  void resetMotionSession() { motionStreaming_=motionHeaderRequested_=motionHeaderSent_=false; }
#endif

  void discardPending() {
    droppedRows+=dataCount_+(active_==DATA ? 1 : 0);
    diagnosticsDropped+=diagCount_+(active_==DIAG ? 1 : 0);
    dataHead_=dataCount_=diagHead_=diagCount_=controlHead_=controlCount_=0;
    active_=NONE; activeLength_=activeOffset_=0; activeControlTicket_=0; sessionStage_=3;
#if MOT_MOTION_FULL
    resetMotionSession();
#endif
  }
  bool startLine() {
    activeOffset_=0;
#if MOT_MOTION_FULL
    // A requested pair yields to controls until its first row starts. Its two
    // protocol rows stay consecutive, including under partial writes.
    if (dataReady_ && sessionStage_==3 && motionHeaderRequested_ && !controlCount_) {
      motionHeaderRequested_=false;
      sessionStage_=0;
    }
    if (dataReady_ && sessionStage_<3) {
      if (sessionStage_==0) { active_=SYNC; activeText_[0]='\n'; activeLength_=1; }
      else if (sessionStage_==1) {
        active_=PROTO;
        activeLength_=MotionProtocol::formatDescription(activeText_,CONTROL_LINE_BYTES,false);
      } else { active_=HEADER; activeLength_=motionHeaderLength_; }
      if (!activeLength_) { active_=NONE; sessionStage_=3; return false; }
      return true;
    }
#else
    if (dataReady_ && sessionStage_<3) {
      if (sessionStage_==1 && !MOT_CSV_DIAGNOSTICS) sessionStage_=2;
      if (sessionStage_==0) { active_=SYNC; activeText_[0]='\n'; activeLength_=1; }
      else if (sessionStage_==1) {
        active_=PROTO;
        activeLength_=static_cast<size_t>(snprintf(activeText_,sizeof(activeText_),
            "#PROTO version=%u fields=%u channels=%u encoding=ASCII delimiter=comma\n",
            static_cast<unsigned>(CsvProtocol::VERSION),
            static_cast<unsigned>(CsvProtocol::FIELD_COUNT),
            static_cast<unsigned>(MOT_CHANNEL_COUNT)));
      } else { active_=HEADER; activeLength_=strlen(CsvProtocol::header()); }
      return true;
    }
#endif
    // Preserve session framing, then prioritize required replies over queued telemetry/logs.
    if (controlCount_) {
      active_=CONTROL; activeLength_=controlLength_[controlHead_];
      activeControlTicket_=controlTicket_[controlHead_];
      memcpy(activeText_,control_[controlHead_],activeLength_);
      controlHead_=(controlHead_+1)%CONTROL_QUEUE_DEPTH; --controlCount_;
      return true;
    }
    // Alternate queued diagnostics and data when both are pending. Otherwise
    // a continuous 100 Hz data stream could permanently hide #PERF/errors.
    const bool chooseDiag=diagCount_ && (!dataCount_ || diagTurn_);
    if (chooseDiag) {
      active_=DIAG;
      activeLength_=strlen(diag_[diagHead_]);
      memcpy(activeText_,diag_[diagHead_],activeLength_);
      diagHead_=(diagHead_+1)%MOT_TX_DIAG_QUEUE_DEPTH; --diagCount_;
      diagTurn_=false; return true;
    }
    if (dataReady_ && dataCount_) {
      activeFrame_=data_[dataHead_];
      dataHead_=(dataHead_+1)%MOT_TX_DATA_QUEUE_DEPTH; --dataCount_;
#if MOT_MOTION_FULL
      activeLength_=MotionProtocol::formatFrame(activeFrame_,activeText_,MOT_TX_DATA_LINE_BYTES);
#else
      activeLength_=CsvProtocol::format(activeFrame_,lastQualityGeneration_,qualitySeen_,activeText_,MOT_TX_DATA_LINE_BYTES);
#endif
      if (!activeLength_) { ++droppedRows; active_=NONE; return false; }
      active_=DATA; diagTurn_=true; return true;
    }
    return false;
  }
  bool diagTurn_=false;
  void finishLine() {
    if (active_==DATA) {
      ++sentRows;
      for (uint8_t ch=0;ch<MOT_CHANNEL_COUNT;++ch)
        if (activeFrame_.channel[ch].status & CsvStatus::QUALITY_VALID) {
          qualitySeen_[ch]=true;
          lastQualityGeneration_[ch]=activeFrame_.channel[ch].qualityGeneration;
        }
    } else if (active_==CONTROL) lastCompletedTicket_=activeControlTicket_;
    else if (active_==SYNC || active_==PROTO || active_==HEADER) {
      ++sessionStage_;
#if MOT_MOTION_FULL
      if (active_==HEADER) motionHeaderSent_=true;
#endif
    }
    active_=NONE; activeLength_=activeOffset_=0; activeControlTicket_=0;
  }
};

inline CsvOutput& csvOutput() { static CsvOutput output; return output; }

// Minimal integer/string Print-compatible diagnostics. No Serial.write/flush
// and no Serial.operator bool() occur in the acquisition path.
class DiagnosticConsole {
 public:
  void begin(uint32_t baud) { position_=0; overflow_=false; csvOutput().begin(baud); }
  explicit operator bool() { return csvOutput().connected(); }
  void flush() { csvOutput().poll(); }
  size_t print(char value) { character(value); return 1; }
  size_t print(const char* text) {
    if (!text) text="<null>";
    const size_t n=strlen(text);
    for (size_t i=0;i<n;++i) character(text[i]);
    return n;
  }
  template<class T> typename std::enable_if<std::is_integral<T>::value,size_t>::type print(T value) {
    // SAMD newlib-nano's printf does not support long long integer formats.
    // All counters printed by this application fit the target's 32-bit long.
    static_assert(sizeof(T)<=sizeof(long), "Diagnostic integer exceeds target long.");
    char buffer[32];
    if (std::is_signed<T>::value) snprintf(buffer,sizeof(buffer),"%ld",static_cast<long>(value));
    else snprintf(buffer,sizeof(buffer),"%lu",static_cast<unsigned long>(value));
    return print(buffer);
  }
  template<class T> size_t print(T value,int base) {
    static_assert(std::is_integral<T>::value && sizeof(T)<=sizeof(long), "Invalid diagnostic integer.");
    if (base!=HEX) return print(value);
    char buffer[32]; snprintf(buffer,sizeof(buffer),"%lX",static_cast<unsigned long>(value));
    return print(buffer);
  }
  void println() { character('\n'); }
  template<class T> void println(T value) { print(value); println(); }
 private:
  char line_[MOT_TX_DIAG_LINE_BYTES];
  size_t position_=0;
  bool overflow_=false;
  void character(char value) {
    if (!MOT_CSV_DIAGNOSTICS) return;
    if (value=='\r') return;
    if (value=='\n') {
      if (overflow_) ++csvOutput().diagnosticsDropped;
      else if (position_) csvOutput().enqueueDiagnostic(line_,position_);
      position_=0; overflow_=false; csvOutput().poll(); return;
    }
    if (position_+4>=sizeof(line_)) overflow_=true;
    else if (!overflow_) line_[position_++]=value;
  }
};
inline DiagnosticConsole& diag() { static DiagnosticConsole console; return console; }
