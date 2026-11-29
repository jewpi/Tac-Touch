// Default: Motion v1 / FULL. MOT_MOTION_FULL=0 selects 49-field CSV and CHECK/1.
// GIGA R1 WiFi D6 -> MUX /RST; /RST -> 10k ohm -> 3.3V; common GND.
// GIGA intermediate readout build: slip detection is not included.
// All sensor wiring stays connected. See Config.h for timing/attempt settings.
#include <Arduino.h>
#include "AutoSelectApp.h"

AutoSelectApp app;

void setup() {
  app.begin(); // Each channel initializes, then qualifies for the configured duration.
}

void loop() {
  app.poll(); // Continuous readout and recovery of initially qualified sensors only.
  delayMicroseconds(MOT_IDLE_YIELD_US);
}
