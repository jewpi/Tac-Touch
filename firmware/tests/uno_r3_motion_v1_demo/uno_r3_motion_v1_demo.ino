#include <Arduino.h>
#include <string.h>

#if !defined(ARDUINO_AVR_UNO) || !defined(__AVR_ATmega328P__)
#error "Select Arduino Uno (ATmega328P) for this test sketch."
#endif

namespace {
constexpr unsigned long kSerialBaud = 921600;
constexpr uint32_t kFrameIntervalMs = 50;
constexpr uint8_t kChannelCount = 8;
constexpr uint8_t kValidStatus = 7;  // Motion valid, IQA valid, qualified.

bool streaming = false;
bool headerPending = false;
uint32_t lastFrameAt = 0;
uint32_t frameSequence = 0;

char command[8];  // Six letters, optional CR and terminator.
uint8_t commandLength = 0;
bool discardCommand = false;

void sendHeader() {
  Serial.print(F("#MOTION v=1 layout=uno_r3_demo layout_rev=1 algo=none algo_rev=0 status_v=1 channels=0,1,2,3,4,5,6,7\n"));
  Serial.print(F("time_ms,frame_seq"));
  for (uint8_t channel = 0; channel < kChannelCount; ++channel) {
    Serial.print(F(",ch"));
    Serial.print(channel);
    Serial.print(F("_raw_dx,ch"));
    Serial.print(channel);
    Serial.print(F("_raw_dy,ch"));
    Serial.print(channel);
    Serial.print(F("_iqa,ch"));
    Serial.print(channel);
    Serial.print(F("_status"));
  }
  Serial.write('\n');
}

int16_t triangle(uint8_t phase) {
  phase &= 63;
  return (phase < 32 ? phase : 63 - phase) - 16;
}

void sendFrame(uint32_t now) {
  Serial.print(now);
  Serial.write(',');
  Serial.print(++frameSequence);

  for (uint8_t channel = 0; channel < kChannelCount; ++channel) {
    const uint8_t phase = static_cast<uint8_t>(frameSequence + 5 * channel);
    const int16_t dx = 2 * triangle(phase) + 8 * channel;
    const int16_t dy = 2 * triangle(phase + 15) - 5 * channel;
    const uint8_t iqa = 70 + 8 * channel + (frameSequence & 15);
    Serial.write(',');
    Serial.print(dx);
    Serial.write(',');
    Serial.print(dy);
    Serial.write(',');
    Serial.print(iqa);
    Serial.write(',');
    Serial.print(kValidStatus);
  }
  Serial.write('\n');
}

void handleCommand() {
  if (commandLength > 0 && command[commandLength - 1] == '\r') --commandLength;
  command[commandLength] = '\0';
  if (strcmp(command, "START") == 0) {
    if (!streaming) {
      streaming = true;
      headerPending = true;
      lastFrameAt = millis() - kFrameIntervalMs;
    }
  } else if (strcmp(command, "HEADER") == 0) {
    headerPending = true;
  } else if (strcmp(command, "STOP") == 0) {
    streaming = false;
  }
}

void receiveCommands() {
  for (uint8_t budget = 0; budget < 32 && Serial.available() > 0; ++budget) {
    const int byte = Serial.read();
    if (byte == '\n') {
      if (!discardCommand) handleCommand();
      commandLength = 0;
      discardCommand = false;
    } else if (!discardCommand) {
      if (commandLength == sizeof(command) - 1 || (byte != '\r' && (byte < ' ' || byte > '~'))) {
        discardCommand = true;
      } else {
        command[commandLength++] = static_cast<char>(byte);
      }
    }
  }
}
}  // namespace

void setup() {
  // This sketch only writes synthetic serial data. It does not use the sensor bus.
  Serial.begin(kSerialBaud);
}

void loop() {
  receiveCommands();
  if (headerPending) {
    headerPending = false;
    sendHeader();
  }
  const uint32_t now = millis();
  if (streaming && now - lastFrameAt >= kFrameIntervalMs) {
    lastFrameAt = now;
    sendFrame(now);
  }
}
