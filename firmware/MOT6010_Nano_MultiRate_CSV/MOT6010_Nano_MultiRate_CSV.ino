// Default: Motion v1 / FULL. MOT_MOTION_FULL=0 selects 49-field CSV and CHECK/1.
// Nano 33 IoT D6 -> MUX /RST; /RST -> 10k ohm -> 3.3V; common GND.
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
