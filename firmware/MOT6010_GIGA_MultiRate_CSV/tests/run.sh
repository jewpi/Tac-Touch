#!/usr/bin/env bash
set -euo pipefail
test_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
test_binary="$(mktemp /tmp/mot6010-multirate-tests.XXXXXX)"
trap 'rm -f -- "$test_binary"' EXIT

for trace in false true; do
  printf 'Multirate auto-selection regression (shortened qualification): trace=%s\n' "$trace"
  g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
    -DMOT_CSV_ENABLED=0 -DMOT_TRACE_IO="$trace" -DMOT_QUALIFY_DURATION_MS=1000UL \
    "$test_dir/autoselect_tests.cpp" -o "$test_binary"
  "$test_binary"
done

printf 'Auto-selection with independently configured sample/display/cooldown intervals\n'
g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  -DMOT_CSV_ENABLED=0 -DMOT_QUALIFY_DURATION_MS=1500UL -DMOT_QUALIFY_INTERVAL_MS=75UL \
  -DMOT_READOUT_INTERVAL_MS=100UL -DMOT_DISPLAY_INTERVAL_MS=250UL \
  -DMOT_SENSOR_SETTLE_MS=50UL -DMOT_RECOVERY_COOLDOWN_MS=250UL \
  -DMOT_RECOVERY_MAX_COOLDOWN_MS=1000UL \
  "$test_dir/autoselect_tests.cpp" -o "$test_binary"
"$test_binary"

printf 'Multirate copied default five-second qualification\n'
g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  -DMOT_CSV_ENABLED=0 -DMOT_MULTI_FULL_QUALIFY=1 "$test_dir/multirate_tests.cpp" -o "$test_binary"
"$test_binary"

printf 'Independent motion and quality scheduling, validity and recovery\n'
g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  -DMOT_CSV_ENABLED=0 -DMOT_QUALIFY_DURATION_MS=1000UL "$test_dir/multirate_tests.cpp" -o "$test_binary"
"$test_binary"

printf 'Independent motion/quality DEFINE changes\n'
g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  -DMOT_CSV_ENABLED=0 -DMOT_QUALIFY_DURATION_MS=1000UL -DMOT_QUALIFY_INTERVAL_MS=20UL \
  -DMOT_MOTION_INTERVAL_US=20000UL -DMOT_QUALITY_INTERVAL_US=200000UL \
  "$test_dir/multirate_tests.cpp" -o "$test_binary"
"$test_binary"

printf 'Microsecond throughput metrics\n'
g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  "$test_dir/metrics_tests.cpp" -o "$test_binary"
"$test_binary"


printf '49-field CSV codec, validity, generation epochs and wrap-safe freshness\n'
g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  "$test_dir/csv_codec_tests.cpp" -o "$test_binary"
"$test_binary"

for diagnostics in 1 0; do
  printf 'Nonblocking CSV output queues and reconnects: diagnostics=%s\n' "$diagnostics"
  g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
    -DMOT_CSV_DIAGNOSTICS="$diagnostics" \
    "$test_dir/csv_output_tests.cpp" -o "$test_binary"
  "$test_binary"

  printf 'CSV motion/quality integration and host backpressure: diagnostics=%s\n' "$diagnostics"
  g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
    -DMOT_CSV_DIAGNOSTICS="$diagnostics" -DMOT_QUALIFY_DURATION_MS=1000UL \
    "$test_dir/csv_integration_tests.cpp" -o "$test_binary"
  "$test_binary"
done

printf 'Example Python receiver raw range, validity and reserved-bit regressions\n'
PYTHONDONTWRITEBYTECODE=1 python3 "$test_dir/csv_parser_tests.py"


printf 'GIGA GPIO I2C engine: deadline, ACK/NACK, STOP, clear and counter wrap\n'
g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  "$test_dir/gpio_i2c_tests.cpp" -o "$test_binary"
"$test_binary"

printf 'GIGA USB adapter: nonblocking core API, partial acceptance and backpressure\n'
g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -DARDUINO_GIGA -DCORE_CM7 -I "$test_dir" \
  "$test_dir/giga_usb_tests.cpp" -o "$test_binary"
"$test_binary"


printf 'Mirrored sensor inspection command protocol\n'
cmp -- "$test_dir/../CheckProtocol.h" "$test_dir/../../MOT6010_Nano_MultiRate_CSV/CheckProtocol.h"
cmp -- "$test_dir/../QuickCheck.h" "$test_dir/../../MOT6010_Nano_MultiRate_CSV/QuickCheck.h"
cmp -- "$test_dir/../QualificationTask.h" "$test_dir/../../MOT6010_Nano_MultiRate_CSV/QualificationTask.h"

printf 'Shared qualification stepper cancellation and deadline boundaries\n'
g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  -DMOT_CSV_ENABLED=0 -DMOT_QUALIFY_DURATION_MS=1000UL \
  "$test_dir/qualification_task_tests.cpp" -o "$test_binary"
"$test_binary"

for diagnostics in 1 0; do
  printf 'Inspection command parser: diagnostics=%s\n' "$diagnostics"
  g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
    -DMOT_CSV_DIAGNOSTICS="$diagnostics" \
    "$test_dir/check_protocol_tests.cpp" -o "$test_binary"
  "$test_binary"

  printf 'MCU quick inspection wire/bus integration: diagnostics=%s\n' "$diagnostics"
  g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
    -DMOT_CSV_DIAGNOSTICS="$diagnostics" -DMOT_QUALIFY_DURATION_MS=1000UL \
    "$test_dir/check_integration_tests.cpp" -o "$test_binary"
  "$test_binary"
done

for full_duration in shortened default; do
  for diagnostics in 1 0; do
    if [[ "$full_duration" == shortened ]]; then
      full_qualify_flag=-DMOT_QUALIFY_DURATION_MS=1000UL
    else
      full_qualify_flag=-DMOT_FULL_DEFAULT_ONLY=1
    fi
    printf 'MCU FULL wire/bus integration: qualification=%s diagnostics=%s\n' "$full_duration" "$diagnostics"
    g++ -std=c++17 -DMOT_MOTION_FULL=0 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
      -DMOT_CSV_DIAGNOSTICS="$diagnostics" "$full_qualify_flag" \
      "$test_dir/full_check_integration_tests.cpp" -o "$test_binary"
    "$test_binary"
  done
done

printf 'Mirrored Motion/FULL production wire and harness\n'
other_board="$test_dir/../../MOT6010_Nano_MultiRate_CSV"
for file in MotionFull.h MotionProtocol.h SlipEstimator.h tests/motion_full_tests.cpp tests/motion_wire_harness.cpp tests/slip_estimator_tests.cpp; do
  cmp -- "$test_dir/../$file" "$other_board/$file"
done

for diagnostics in 1 0; do
  printf 'Motion FULL acquisition, stop and reconnect: diagnostics=%s\n' "$diagnostics"
  g++ -std=c++17 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
    -DMOT_CSV_DIAGNOSTICS="$diagnostics" -DMOT_QUALIFY_DURATION_MS=1000UL \
    "$test_dir/motion_full_tests.cpp" -o "$test_binary"
  "$test_binary"
done

for diagnostics in 1 0; do
  printf 'Motion v1 slip selection columns (algo=slip_score rev 1): diagnostics=%s\n' "$diagnostics"
  g++ -std=c++17 -Wall -Wextra -Werror -pedantic -I "$test_dir" \
    -DMOT_SLIP_COLUMNS=1 -DMOT_CSV_DIAGNOSTICS="$diagnostics" -DMOT_QUALIFY_DURATION_MS=1000UL \
    "$test_dir/slip_estimator_tests.cpp" -o "$test_binary"
  "$test_binary"
done

printf 'Slip settings checked only in slip builds; rev 1 tip mapping fixed\n'
# algo=none builds ignore slip settings, including a window too long for 1 ms scans.
g++ -std=c++17 -fsyntax-only -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  -DMOT_MOTION_INTERVAL_US=1000UL -DMOT_SLIP_LEFT_MASK=0x1FU "$test_dir/motion_full_tests.cpp"
g++ -std=c++17 -fsyntax-only -Wall -Wextra -Werror -pedantic -I "$test_dir" \
  -DMOT_MOTION_FULL=0 -DMOT_MOTION_INTERVAL_US=1000UL "$test_dir/csv_codec_tests.cpp"
for bad in "-DMOT_SLIP_LEFT_MASK=0x1FU -DMOT_SLIP_RIGHT_MASK=0xE0U" "-DMOT_MOTION_INTERVAL_US=1000UL"; do
  # shellcheck disable=SC2086
  if g++ -std=c++17 -fsyntax-only -I "$test_dir" -DMOT_SLIP_COLUMNS=1 $bad "$test_dir/slip_estimator_tests.cpp" 2>/dev/null; then
    printf 'slip build accepted invalid settings: %s\n' "$bad" >&2
    exit 1
  fi
done
printf 'PASS slip setting checks\n'
