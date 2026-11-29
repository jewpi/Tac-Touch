"""Audit a recorded v3 stream with the firmware example and product PC modules.

No serial port is opened. Axis signs/grouping and host times are test mappings;
this replay does not establish physical calibration, latency or slip accuracy.
"""
from __future__ import annotations

import argparse
from collections import Counter
import hashlib
import importlib.util
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "pc"))
from core.detection.detector import Detector
from core.detection.model import SensorFrame
from core.detection.validity import invalid_reason
from core.sensor.csv_parser import CsvParser
from core.sensor.line_reader import LineSplitter


def audit(path: Path) -> dict:
    spec = importlib.util.spec_from_file_location(
        "firmware_csv_example", ROOT / "firmware/MOT6010_Nano_MultiRate_CSV/examples/parse_csv.py")
    reference = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(reference)
    parser, splitter = CsvParser(), LineSplitter()
    detector = Detector({("sensor:audit", i): f"test_group_{i // 4}" for i in range(8)})
    counts, states, channels = Counter(), Counter(), {str(i): Counter() for i in range(8)}
    failures = []
    header_seen = False
    previous_time = None
    digest = hashlib.sha256()

    def failure(line_number, reason):
        counts["failures"] += 1
        if len(failures) < 10:
            failures.append({"line": line_number, "reason": reason})

    def consume(line, line_number):
        nonlocal header_seen, previous_time
        parsed = parser.feed(line)
        try:
            expected = reference.parse_line(line)
        except ValueError as exc:
            counts["strict_rejects_after_header" if header_seen else "preheader_fragments"] += 1
            if header_seen:
                failure(line_number, str(exc))
            return
        if expected["type"] == "header":
            header_seen = True
            counts["headers"] += 1
            return
        if expected["type"] != "data":
            return
        if not header_seen:
            counts["rows_before_header"] += 1
            return
        counts["rows"] += 1
        if not parsed or parsed[0] != "frame":
            failure(line_number, "firmware example accepted a row rejected by the product parser")
            return
        payload = parsed[1]
        if payload["time_ms"] != expected["time_ms"] or [ch["channel_id"] for ch in payload["channels"]] != list(range(8)):
            failure(line_number, "time/channel mismatch")
            return
        for actual, ref in zip(payload["channels"], expected["channels"]):
            if (actual["status"] != ref["status"] or actual["read_ok"] != bool(ref["status"] & 1)
                    or actual["quality_valid"] != bool(ref["status"] & 2)):
                failure(line_number, "status or validity mismatch")
            for field in ("dx", "dy", "frame_avg", "shutter", "iqa"):
                value = ref[field] if ref[field] is not None else 0
                if actual[field] != value:
                    failure(line_number, f"CH{actual['channel_id']} {field} mismatch")
            # Explicit test mapping only. The live gateway does not set this layout.
            actual["tip_dx"], actual["tip_dy"] = actual["dx"], actual["dy"]
            ch = channels[str(actual["channel_id"])]
            ch["motion_valid"] += actual["read_ok"] is True
            ch["quality_valid"] += actual["quality_valid"] is True
            ch[f"status_{actual['status']}"] += 1
        now = payload["time_ms"]
        if previous_time is not None and ((now - previous_time) & 0xffffffff) > 0x7fffffff:
            detector.reset()
            counts["device_time_restarts"] += 1
        previous_time = now
        frame = SensorFrame.from_message({"source": "sensor:audit", "seq": counts["rows"],
            "t_host_us": counts["rows"] * 10000, "t_device_ms": now, "payload": payload})
        for sample, actual in zip(frame.channels, payload["channels"]):
            if (invalid_reason(sample) is None) != actual["read_ok"]:
                failure(line_number, "detector read-validity mismatch")
        try:
            for result in detector.process(frame):
                states[result.tip + ":" + result.state.value] += 1
                if result.actionable:
                    failure(line_number, "control became actionable in an observation-only replay")
            counts["detector_frames"] += 1
        except (ValueError, TypeError, ArithmeticError) as exc:
            failure(line_number, f"detector: {type(exc).__name__}: {exc}")

    line_number = 0
    with path.open("rb") as stream:
        while chunk := stream.read(65536):
            digest.update(chunk)
            for line in splitter.feed(chunk):
                line_number += 1
                consume(line, line_number)
    if splitter.dropped:
        failure(line_number, f"line splitter dropped {splitter.dropped} lines")
    if not counts["rows"]:
        failure(line_number, "no complete rows after a recognized header")
    return {"input_name": path.name, "input_sha256": digest.hexdigest(), "bytes": path.stat().st_size,
        "counts": dict(counts), "channels": {k: dict(v) for k, v in channels.items()},
        "detector_states": dict(states), "first_failures": failures, "parser_invalid_lines": parser.invalid_lines,
        "scope": "recorded real input; synthetic host times and identity axes/test grouping; quality policy unset"}


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("capture", type=Path)
    ap.add_argument("--output", type=Path, help="write summary JSON, preferably outside the repository")
    args = ap.parse_args()
    result = audit(args.capture)
    serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.write_text(serialized, encoding="utf-8")
    print(json.dumps({k: result[k] for k in ("input_name", "input_sha256", "counts", "first_failures")}, ensure_ascii=False))
    return int(bool(result["counts"].get("failures")))


if __name__ == "__main__":
    raise SystemExit(main())
