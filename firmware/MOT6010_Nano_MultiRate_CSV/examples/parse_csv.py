#!/usr/bin/env python3
"""Parse an ASCII capture from stdin; standard-library-only protocol example.

    python3 examples/parse_csv.py < examples/example_stream.csv

For a real serial receiver, assemble bytes through LF first and pass each full
line to parse_line(). USB packet boundaries are not CSV row boundaries.
"""
import csv
import json
import sys

HEADER = ["time_ms"] + [
    f"ch{channel}_{field}"
    for channel in range(8)
    for field in ("dx", "dy", "frame_avg", "shutter", "iqa", "status")
]
BITS = {
    "MOTION_VALID": 1, "QUALITY_VALID": 2, "QUALITY_NEW": 4,
    "QUALITY_STALE": 8, "RECOVERING": 16, "SETTLING": 32,
    "OFFLINE": 64, "EXCLUDED": 256,
    "BUS_BLOCKED": 512, "MOTION_DETECTED": 1024,
}
KNOWN_STATUS_MASK = sum(BITS.values())
RESERVED_LEGACY_SATURATED = 128


def parse_line(line):
    """Decode v3 zero padding or v2 sentinels into missing (None) values.

    Validity comes from status. Optional #PROTO lines are not required to
    distinguish valid stationary zeros from unavailable groups.
    """
    line = line.rstrip("\r\n")
    if not line:
        return {"type": "blank"}
    if line.startswith("#"):
        return {"type": "metadata", "text": line}
    fields = next(csv.reader([line]))
    if fields and fields[0] == "time_ms":
        if fields != HEADER:
            raise ValueError("Unexpected CSV header; expected protocol v2/v3 / 49 fields")
        return {"type": "header", "fields": fields}
    if len(fields) != 49:
        raise ValueError(f"Expected 49 fields, received {len(fields)}")
    values = [int(value, 10) for value in fields]
    if not 0 <= values[0] <= 0xFFFFFFFF:
        raise ValueError("time_ms is outside uint32")
    channels = []
    for channel in range(8):
        dx, dy, frame, shutter, iqa, status = values[1 + channel * 6:7 + channel * 6]
        if status < 0 or status & ~KNOWN_STATUS_MASK:
            raise ValueError(f"CH{channel}: reserved or unsupported status bits")
        motion_ok = bool(status & BITS["MOTION_VALID"])
        quality_ok = bool(status & BITS["QUALITY_VALID"])
        if motion_ok:
            if not all(-2048 <= value <= 2047 for value in (dx, dy)):
                raise ValueError(f"CH{channel}: motion value outside valid transmitted range")
        elif (dx, dy) not in ((0, 0), (-32768, -32768)):
            raise ValueError(f"CH{channel}: invalid motion must use v3 zero or v2 sentinel padding")
        if quality_ok:
            if not all(0 <= value <= 255 for value in (frame, shutter, iqa)):
                raise ValueError(f"CH{channel}: quality value outside uint8")
        elif (frame, shutter, iqa) not in ((0, 0, 0), (-1, -1, -1)):
            raise ValueError(f"CH{channel}: invalid quality must use v3 zero or v2 sentinel padding")
        if status & (BITS["QUALITY_NEW"] | BITS["QUALITY_STALE"]) and not quality_ok:
            raise ValueError(f"CH{channel}: quality flags require a valid cache")
        if status & BITS["MOTION_DETECTED"] and not motion_ok:
            raise ValueError(f"CH{channel}: motion flag requires a valid motion sample")
        recovery = status & (BITS["RECOVERING"] | BITS["SETTLING"] | BITS["OFFLINE"])
        if recovery and recovery & (recovery - 1):
            raise ValueError(f"CH{channel}: conflicting recovery states")
        if status & BITS["EXCLUDED"] and (motion_ok or quality_ok or recovery):
            raise ValueError(f"CH{channel}: excluded sensor cannot supply data/recover")
        channels.append({
            "channel": channel,
            "dx": dx if motion_ok else None,
            "dy": dy if motion_ok else None,
            "frame_avg": frame if quality_ok else None,
            "shutter": shutter if quality_ok else None,
            "iqa": iqa if quality_ok else None,
            "status": status,
            "flags": [name for name, mask in BITS.items() if status & mask],
            "quality_new": bool(status & BITS["QUALITY_NEW"]),
            "quality_stale": bool(status & BITS["QUALITY_STALE"]),
        })
    return {"type": "data", "time_ms": values[0], "channels": channels}


def main():
    have_header = False
    rows = errors = 0
    for line in sys.stdin:
        try:
            event = parse_line(line)
            if event["type"] == "header":
                have_header = True
            elif event["type"] == "data":
                if not have_header:
                    raise ValueError("Data before a validated header")
                rows += 1
                print(json.dumps(event, ensure_ascii=False))
        except (ValueError, csv.Error) as error:
            errors += 1
            print(f"Rejected line: {error}", file=sys.stderr)
    print(f"Accepted {rows} data rows; rejected {errors} lines", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
