#!/usr/bin/env python3
"""Motion v1 기록을 펌웨어 SlipEstimator로 재생해 오탐·미탐·판정 지연을 센다 (S15P31C105-360).

채점 규칙은 docs/firmware/미끄러짐-정답-기준.md 5절을 따른다. 판정은 점수가 임계값 이상인 행이
hold 행 이어지면 slip 시작, 임계값 미만이 release 행 이어지면 해제다. 점수 계산은 펌웨어 코드
(firmware/MOT6010_Nano_MultiRate_CSV/SlipEstimator.h, algo=slip_score rev 1)를 그대로 컴파일해 쓴다.

사용 예:
  python3 tools/slip-replay/score.py --labels labels.csv rec1.csv rec2.csv
  python3 tools/slip-replay/score.py --auto-label --tip right --thresholds 0.05,0.1,0.2 --holds 1,5 rec.csv
"""
from __future__ import annotations

import argparse
import csv
import io
import os
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SKETCH = ROOT / "firmware" / "MOT6010_Nano_MultiRate_CSV"
SOURCE = Path(__file__).resolve().with_name("slip_scores.cpp")
TIPS = {"left": (0, 1, 2, 3), "right": (4, 5, 6, 7)}


@dataclass(frozen=True)
class Label:
    file: str
    tip: str
    occurred: bool
    start_ms: int | None = None
    end_ms: int | None = None
    tolerance_ms: int = 300
    t0_ms: int | None = None


@dataclass
class Result:
    true_positive: int = 0
    missed: int = 0
    false_positive: int = 0
    latency_ms: int | None = None


def build(out_dir: Path) -> Path:
    binary = out_dir / "slip_scores"
    subprocess.run(["g++", "-std=c++17", "-O2", "-Wall", "-Wextra", "-Werror", "-DMOT_SLIP_COLUMNS=1",
                    "-I", str(SKETCH), str(SOURCE), "-o", str(binary)], check=True)
    return binary


def scores(binary: Path, recording: Path) -> list[dict]:
    with recording.open("rb") as stream:
        done = subprocess.run([str(binary)], stdin=stream, capture_output=True, check=True)
    for line in done.stderr.decode().splitlines():
        print(f"{recording.name}: {line}", file=sys.stderr)
    return list(csv.DictReader(io.StringIO(done.stdout.decode())))


def rows(recording: Path) -> list[dict]:
    """Raw Motion v1 rows by column name (a one-cell capture prefix is dropped like slip_scores.cpp)."""
    names, result = None, []
    for line in recording.read_text(encoding="utf-8").splitlines():
        if line.startswith("time_ms,"):
            names = line.split(",")
            continue
        if not names or not line or line.startswith("#"):
            continue
        cells = line.split(",")
        if len(cells) == len(names) + 1:
            cells = cells[1:]
        if len(cells) == len(names):
            result.append(dict(zip(names, cells)))
    return result


def auto_label(recording: Path, tip: str, min_counts: int = 3, run: int = 3, tolerance_ms: int = 300) -> Label:
    """S/E from raw motion only: first and last row of `run` consecutive rows whose tip moved >= min_counts.

    This is a motion-onset reference independent of the score, not a video answer.
    """
    moving, times = [], []
    for row in rows(recording):
        total = 0
        for ch in TIPS[tip]:
            status = int(row.get(f"ch{ch}_status") or 0)
            if status & 1 and row.get(f"ch{ch}_raw_dx"):
                total = max(total, abs(int(row[f"ch{ch}_raw_dx"])) + abs(int(row[f"ch{ch}_raw_dy"])))
        moving.append(total >= min_counts)
        times.append(int(row["time_ms"]))
    starts = [i for i in range(len(moving) - run + 1) if all(moving[i:i + run])]
    if not starts:
        return Label(recording.name, tip, False, tolerance_ms=tolerance_ms)
    return Label(recording.name, tip, True, times[starts[0]], times[starts[-1] + run - 1], tolerance_ms)


def slip_starts(score_rows: list[dict], tip: str, threshold: float, hold: int, release: int) -> list[int]:
    starts, above, below, slipping = [], 0, 0, False
    for row in score_rows:
        value = row[f"{tip}_score"]
        over = value != "" and float(value) >= threshold
        above, below = (above + 1, 0) if over else (0, below + 1)
        if not slipping and above >= hold:
            slipping = True
            starts.append(int(row["time_ms"]))
        elif slipping and below >= release:
            slipping = False
    return starts


def grade(label: Label, starts: list[int]) -> Result:
    """docs/firmware/미끄러짐-정답-기준.md 5절. Scoring runs from T0 (t0_ms) when given, else from the first row."""
    if label.t0_ms is not None:
        starts = [t for t in starts if t >= label.t0_ms]
    result = Result()
    if not label.occurred:
        result.false_positive = len(starts)
        return result
    lo, hi = label.start_ms - label.tolerance_ms, label.end_ms
    hits = [t for t in starts if lo <= t < hi]
    if hits:
        result.true_positive = 1
        result.latency_ms = hits[0] - label.start_ms
    else:
        result.missed = 1
    result.false_positive = sum(1 for t in starts if t < lo or t > label.end_ms + label.tolerance_ms)
    return result


KINDS = {"발생": True, "occurred": True, "미발생": False, "none": False}
SKIPPED_KINDS = ("판단 어려움", "unclear")


def read_labels(path: Path) -> list[Label]:
    """Unknown kinds or tips stop the run; 판단 어려움 rows are skipped (정답 기준 6절)."""
    labels = []
    with path.open(encoding="utf-8") as stream:
        for line, item in enumerate(csv.DictReader(stream), start=2):
            kind, tip = (item.get("kind") or "").strip(), (item.get("tip") or "").strip()
            if kind in SKIPPED_KINDS:
                print(f"{path.name}:{line}: '{kind}' 행은 채점하지 않음", file=sys.stderr)
                continue
            if kind not in KINDS:
                raise ValueError(f"{path.name}:{line}: kind는 발생·미발생·판단 어려움 중 하나여야 함: {kind!r}")
            if tip not in TIPS:
                raise ValueError(f"{path.name}:{line}: tip은 left·right 중 하나여야 함: {tip!r}")
            occurred = KINDS[kind]
            t0 = (item.get("t0_ms") or "").strip()
            labels.append(Label(item["file"].strip(), tip, occurred,
                                int(item["S_ms"]) if occurred else None, int(item["E_ms"]) if occurred else None,
                                int(item.get("tolerance_ms") or 300), int(t0) if t0 else None))
    return labels


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("recordings", nargs="+", type=Path)
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--labels", type=Path, help="CSV: file,tip,kind(발생/미발생/판단 어려움),S_ms,E_ms[,tolerance_ms,t0_ms]")
    group.add_argument("--auto-label", action="store_true", help="raw-motion onset as the reference (not video)")
    parser.add_argument("--tip", choices=("left", "right"), default="right", help="tip for --auto-label")
    parser.add_argument("--thresholds", default="0.05,0.1,0.2")
    parser.add_argument("--holds", default="1,3,5")
    parser.add_argument("--release", type=int, default=5)
    args = parser.parse_args(argv)
    thresholds = [float(x) for x in args.thresholds.split(",")]
    holds = [int(x) for x in args.holds.split(",")]
    names = [p.name for p in args.recordings]
    duplicates = sorted({name for name in names if names.count(name) > 1})
    if duplicates:
        # Labels and results are keyed by file name; two recordings with one name would mix their scores.
        print(f"같은 파일 이름의 기록이 여러 개임: {', '.join(duplicates)}. 이름을 바꿔서 주세요.", file=sys.stderr)
        return 2
    try:
        labels = read_labels(args.labels) if args.labels else [auto_label(p, args.tip) for p in args.recordings]
    except ValueError as error:
        print(error, file=sys.stderr)
        return 2
    by_name = {p.name: p for p in args.recordings}
    with tempfile.TemporaryDirectory(prefix="slip-replay-") as temporary:
        binary = build(Path(temporary))
        cache = {}
        print("file,tip,kind,S_ms,E_ms,threshold,hold,TP,FN,FP,latency_ms")
        for label in labels:
            if label.file not in by_name:
                print(f"label file not given: {label.file}", file=sys.stderr)
                return 2
            score_rows = cache.setdefault(label.file, scores(binary, by_name[label.file]))
            for threshold in thresholds:
                for hold in holds:
                    r = grade(label, slip_starts(score_rows, label.tip, threshold, hold, args.release))
                    print(f"{label.file},{label.tip},{'발생' if label.occurred else '미발생'},"
                          f"{label.start_ms if label.occurred else ''},{label.end_ms if label.occurred else ''},"
                          f"{threshold:g},{hold},{r.true_positive},{r.missed},{r.false_positive},"
                          f"{'' if r.latency_ms is None else r.latency_ms}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
