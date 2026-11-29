#pragma once

// Motion 100 Hz + quality 10 Hz targets, GPIO I2C ceiling 400 kHz, 1 s display.
// Actual clock/rates depend on GPIO overhead and interrupts; hardware not measured.
// Edit these values in Arduino IDE. Durations use milliseconds unless named _US.
#ifndef MOT_QUALIFY_DURATION_MS
#define MOT_QUALIFY_DURATION_MS 5000UL
#endif
#ifndef MOT_QUALIFY_INTERVAL_MS
#define MOT_QUALIFY_INTERVAL_MS ((MOT_MOTION_INTERVAL_US + 999UL) / 1000UL)
#endif
#ifndef MOT_MOTION_INTERVAL_US
#ifdef MOT_READOUT_INTERVAL_US
#define MOT_MOTION_INTERVAL_US MOT_READOUT_INTERVAL_US
#elif defined(MOT_READOUT_INTERVAL_MS)
#define MOT_MOTION_INTERVAL_US (MOT_READOUT_INTERVAL_MS * 1000UL)
#else
#define MOT_MOTION_INTERVAL_US 10000UL
#endif
#endif
#ifndef MOT_QUALITY_INTERVAL_US
#define MOT_QUALITY_INTERVAL_US 100000UL
#endif
// Zero automatically budgets enough channel updates for the requested rates.
// At 8 channels, 100/10 Hz, this is one quality update per motion scan.
#ifndef MOT_QUALITY_MAX_PER_SCAN
#define MOT_QUALITY_MAX_PER_SCAN 0
#endif
#ifndef MOT_QUALITY_STALE_PERIODS
#define MOT_QUALITY_STALE_PERIODS 2UL
#endif
#ifndef MOT_READOUT_INTERVAL_US
#define MOT_READOUT_INTERVAL_US MOT_MOTION_INTERVAL_US
#endif
// Compatibility for older test/build flags; scheduling uses the _US value.
#ifndef MOT_READOUT_INTERVAL_MS
#define MOT_READOUT_INTERVAL_MS ((MOT_READOUT_INTERVAL_US + 999UL) / 1000UL)
#endif
#ifndef MOT_DISPLAY_INTERVAL_MS
#define MOT_DISPLAY_INTERVAL_MS 1000UL
#endif
#ifndef MOT_I2C_CLOCK_HZ
#define MOT_I2C_CLOCK_HZ 400000UL
#endif
// Total attempts, INCLUDING the first try: 3 means first try + two retries.
#ifndef MOT_I2C_MAX_ATTEMPTS
#define MOT_I2C_MAX_ATTEMPTS 3
#endif
#ifndef MOT_I2C_TIMEOUT_US
#define MOT_I2C_TIMEOUT_US 20000UL
#endif
#ifndef MOT_BUS_IDLE_TIMEOUT_US
#define MOT_BUS_IDLE_TIMEOUT_US 2000UL
#endif
#ifndef MOT_SENSOR_SETTLE_MS
#define MOT_SENSOR_SETTLE_MS 100UL
#endif
#ifndef MOT_RECOVERY_COOLDOWN_MS
#define MOT_RECOVERY_COOLDOWN_MS 1000UL
#endif
#ifndef MOT_RECOVERY_MAX_COOLDOWN_MS
#define MOT_RECOVERY_MAX_COOLDOWN_MS 8000UL
#endif
#ifndef MOT_MUX_RESET_PIN
#define MOT_MUX_RESET_PIN 6
#endif
#ifndef MOT_MUX_RESET_LOW_US
#define MOT_MUX_RESET_LOW_US 1000UL
#endif
#ifndef MOT_MUX_SETTLE_US
#define MOT_MUX_SETTLE_US 100UL
#endif
#ifndef MOT_TRACE_IO
#define MOT_TRACE_IO false
#endif
#ifndef MOT_SERIAL_BAUD
#define MOT_SERIAL_BAUD 921600UL
#endif
#ifndef MOT_SERIAL_WAIT_MS
#define MOT_SERIAL_WAIT_MS 3000UL
#endif
#ifndef MOT_IDLE_YIELD_US
#define MOT_IDLE_YIELD_US 50UL
#endif
#ifndef MOT_CSV_ENABLED
#define MOT_CSV_ENABLED 1
#endif
// Motion/FULL is the default USB profile. Select MOT_MOTION_FULL=0 for
// the existing 49-column CSV and CHECK/1 compatibility profile.
#ifndef MOT_MOTION_FULL
#define MOT_MOTION_FULL MOT_CSV_ENABLED
#endif
#if MOT_MOTION_FULL && !MOT_CSV_ENABLED
#error "The Motion/FULL profile requires the nonblocking USB transport."
#endif
#ifndef MOT_CSV_DIAGNOSTICS
#define MOT_CSV_DIAGNOSTICS 1
#endif
#ifndef MOT_TX_DATA_QUEUE_DEPTH
#define MOT_TX_DATA_QUEUE_DEPTH 4
#endif
#ifndef MOT_TX_DIAG_QUEUE_DEPTH
#define MOT_TX_DIAG_QUEUE_DEPTH 8
#endif
#ifndef MOT_TX_DATA_LINE_BYTES
#define MOT_TX_DATA_LINE_BYTES 384
#endif
#ifndef MOT_TX_DIAG_LINE_BYTES
#define MOT_TX_DIAG_LINE_BYTES 512
#endif
#ifndef MOT_TX_POLL_PACKETS
#define MOT_TX_POLL_PACKETS 2
#endif
// Motion v1 slip selection columns (S15P31C105-331). 0 keeps algo=none with
// the 34 required columns only. 1 appends per-tip slip speed, score and
// channel count as algo=slip_score algo_rev=1 (see SlipEstimator.h).
// The window and score range below define algo_rev 1. When a changed value is
// deployed, raise the revision in MotionProtocol.h together.
#ifndef MOT_SLIP_COLUMNS
#define MOT_SLIP_COLUMNS 0
#endif
// Channel bit masks per gripper tip (bit n = chn). algo_rev 1 fixes ch0-3 left, ch4-7 right.
#ifndef MOT_SLIP_LEFT_MASK
#define MOT_SLIP_LEFT_MASK 0x0FU
#endif
#ifndef MOT_SLIP_RIGHT_MASK
#define MOT_SLIP_RIGHT_MASK 0xF0U
#endif
// Two consecutive usable reads of one channel form a speed only within this gap.
#ifndef MOT_SLIP_MAX_INTERVAL_US
#define MOT_SLIP_MAX_INTERVAL_US (MOT_MOTION_INTERVAL_US * 3UL)
#endif
// Average window and the speeds (counts/s) mapped to score 0 and 1.
// Defaults: 2026-11-12 SSAFY classroom hand-rubbing records.
#ifndef MOT_SLIP_WINDOW_MS
#define MOT_SLIP_WINDOW_MS 300UL
#endif
#ifndef MOT_SLIP_FLOOR_CPS
#define MOT_SLIP_FLOOR_CPS 200UL
#endif
#ifndef MOT_SLIP_CEILING_CPS
#define MOT_SLIP_CEILING_CPS 3000UL
#endif
// Tip speeds kept for one window at the configured scan rate, with margin.
#define MOT_SLIP_HISTORY ((MOT_SLIP_WINDOW_MS * 1000UL + MOT_MOTION_INTERVAL_US - 1UL) / MOT_MOTION_INTERVAL_US + 2UL)

#if MOT_QUALIFY_DURATION_MS == 0 || MOT_QUALIFY_INTERVAL_MS == 0 || MOT_READOUT_INTERVAL_MS == 0 || MOT_DISPLAY_INTERVAL_MS == 0
#error "Qualification, sampling and display intervals must be positive."
#endif
#if MOT_READOUT_INTERVAL_US < 1 || MOT_READOUT_INTERVAL_US > 2147483647UL
#error "MOT_READOUT_INTERVAL_US must be 1..2147483647 for wrap-safe scheduling."
#endif
#if MOT_MOTION_INTERVAL_US != MOT_READOUT_INTERVAL_US
#error "MOT_MOTION_INTERVAL_US and the legacy MOT_READOUT_INTERVAL_US must agree."
#endif
#if MOT_QUALITY_INTERVAL_US < MOT_MOTION_INTERVAL_US || MOT_QUALITY_INTERVAL_US > 2147483647UL
#error "Quality updates piggyback on motion scans; quality period must be >= motion period and <=2147483647us."
#endif
#if MOT_QUALITY_MAX_PER_SCAN < 0 || MOT_QUALITY_MAX_PER_SCAN > 8 || MOT_QUALITY_STALE_PERIODS < 1
#error "Quality budget must be 0(auto)..8 and stale threshold must be positive."
#endif
#if MOT_I2C_MAX_ATTEMPTS < 1 || MOT_I2C_MAX_ATTEMPTS > 255
#error "MOT_I2C_MAX_ATTEMPTS must be 1..255 (including the first attempt)."
#endif
#if MOT_I2C_TIMEOUT_US == 0 || MOT_BUS_IDLE_TIMEOUT_US == 0 || MOT_RECOVERY_COOLDOWN_MS == 0
#error "I2C and recovery timeouts must be positive."
#endif
#if MOT_RECOVERY_MAX_COOLDOWN_MS < MOT_RECOVERY_COOLDOWN_MS
#error "Maximum recovery cooldown must not be shorter than the initial cooldown."
#endif
#if MOT_MUX_RESET_PIN < 0
#error "This sketch requires MUX /RESET connected to a free GIGA GPIO (default D6)."
#endif
#if MOT_TX_DATA_QUEUE_DEPTH < 1 || MOT_TX_DATA_QUEUE_DEPTH > 32 || MOT_TX_DIAG_QUEUE_DEPTH < 1 || MOT_TX_DIAG_QUEUE_DEPTH > 32
#error "TX queue depths must be 1..32."
#endif
#if MOT_TX_DATA_LINE_BYTES < 272 || MOT_TX_DIAG_LINE_BYTES < 64 || MOT_TX_POLL_PACKETS < 1 || MOT_TX_POLL_PACKETS > 16
#error "TX line capacities/poll packet budget are invalid."
#endif
#if MOT_SLIP_COLUMNS != 0 && MOT_SLIP_COLUMNS != 1
#error "MOT_SLIP_COLUMNS must be 0 (algo=none) or 1 (algo=slip_score rev 1)."
#endif
// Slip settings are checked only in slip builds; algo=none builds ignore them.
#if MOT_SLIP_COLUMNS
#if !MOT_MOTION_FULL
#error "Slip selection columns belong to the Motion v1 profile (MOT_MOTION_FULL=1)."
#endif
#if (MOT_SLIP_LEFT_MASK) != 0x0FU || (MOT_SLIP_RIGHT_MASK) != 0xF0U
#error "algo=slip_score rev 1 fixes left = ch0-3 and right = ch4-7; another mapping needs a new algo_rev."
#endif
#if MOT_SLIP_MAX_INTERVAL_US < MOT_MOTION_INTERVAL_US || MOT_SLIP_MAX_INTERVAL_US > 2147483647UL
#error "MOT_SLIP_MAX_INTERVAL_US must be >= the motion interval and <=2147483647us."
#endif
#if MOT_SLIP_WINDOW_MS < 1 || MOT_SLIP_WINDOW_MS > 2000UL || MOT_SLIP_CEILING_CPS <= MOT_SLIP_FLOOR_CPS
#error "Slip window must be 1..2000 ms and the score ceiling must exceed the floor."
#endif
#if MOT_SLIP_HISTORY > 255
#error "The slip window needs more than 255 scans; shorten MOT_SLIP_WINDOW_MS."
#endif
#endif
