"""Nominal motor-to-link mapping; encoder units are not measured link angles."""

import json
import math
from pathlib import Path

import numpy as np

from exhibit import HAND

ROOT = Path(__file__).resolve().parent
TPD = 4096 / 360
IDS = tuple(range(1, 18))


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


class RealMapping:
    def __init__(self, offsets, hand_root=HAND):
        self.offsets = {str(i): offsets[str(i)] for i in IDS}
        if any(type(v) is not int or v % 4096 for v in self.offsets.values()):
            raise ValueError("Exactly17 signed integer revolution offsets required")
        model = read(ROOT / "snapshots/nominal_display_mapping.json")
        self.ids = tuple(model["motor_order"]) + (1,)
        self.names = tuple(model["joint_order"]) + ("left_wrist",)
        self.slope = np.array([a["slope_rad_per_raw_tick"] for a in model["axes"]] + [-2 * math.pi / 4096 / 1.5618])
        # shortcut: wrist3043 is an operating anchor, not a measured CAD zero; calibrate before accuracy claims.
        self.intercept = np.array([a["offset_rad"] for a in model["axes"]] + [-self.slope[-1] * 3043])
        self.offset_vector = np.array([self.offsets[str(i)] for i in self.ids])
        canonical = read(hand_root / "handoff/canonical_intervals.json")["motors"]
        self.bounds = {}
        for i in IDS:
            key = str(i)
            lower = canonical[key]["command_low_raw"] + self.offsets[key]
            upper = canonical[key]["command_high_raw"] + self.offsets[key]
            if lower >= upper:
                raise ValueError(f"ID{i}: invalid latest taught interval")
            self.bounds[i] = {"min_raw": lower, "max_raw": upper}
        self.reference = {i: canonical[str(i)]["reference_raw"] + self.offsets[str(i)] for i in IDS}

    def q(self, raw):
        if set(raw) != set(IDS) or any(type(v) is not int for v in raw.values()):
            raise ValueError("Exactly17 integer native encoder values required")
        return ((np.array([raw[i] for i in self.ids]) - self.offset_vector) * self.slope + self.intercept).astype(np.float32)

    def raw(self, q):
        q = np.asarray(q)
        if q.shape != (17,) or not np.isfinite(q).all():
            raise ValueError("Finite17-axis target required")
        values = np.rint((q - self.intercept) / self.slope + self.offset_vector).astype(np.int64)
        return dict(zip(self.ids, map(int, values), strict=True))

    def velocity(self, finger_rows, wrist_row):
        rows = {r["motor_id"]: r for r in finger_rows}
        rows[1] = wrist_row
        # ROBOTIS PresentVelocity:0.229rev/min; convert motor ticks/s then nominal link rad/s.
        values = [rows[i]["present_velocity_raw"] for i in self.ids]
        result = np.array(values) * (0.229 * 4096 / 60) * self.slope
        if not np.isfinite(result).all():
            raise ValueError("Finite measured velocities required")
        return result.astype(np.float32)

    def translated_route(self):
        path = ROOT / "snapshots/pregrasp_route.json"
        old = read(ROOT / "snapshots/home_state.json")["native_delta_from_canonical_raw"]
        result = []
        for row in read(path):
            if row.get("action") == "stop":
                continue
            raw = {int(k): v + self.offsets[k] - old[k] for k, v in row["changes"].items()}
            self.require_bounds(raw)
            result.append((row["label"], raw))
        return result

    def require_bounds(self, raw):
        if set(raw) != set(IDS):
            raise ValueError("All17 goals required")
        for i in IDS:
            if type(raw[i]) is not int or not self.bounds[i]["min_raw"] <= raw[i] <= self.bounds[i]["max_raw"]:
                raise ValueError(f"ID{i}: outgoing goal outside latest taught command interval")

    def limit(self, requested, previous, actual, dt, motor_speed=240):
        if not math.isfinite(dt) or not 0 < dt <= 0.2:
            raise ValueError("Finite command interval<=200ms required")
        step = min(12 * TPD, motor_speed * TPD * dt)
        result, clipped = {}, []
        for i in IDS:
            b = self.bounds[i]
            lo = max(math.ceil(previous[i] - step), math.ceil(actual[i] - 8 * TPD), b["min_raw"])
            hi = min(math.floor(previous[i] + step), math.floor(actual[i] + 8 * TPD), b["max_raw"])
            if lo > hi:
                raise RuntimeError(f"ID{i}: no goal satisfies rate/8degree lead/bounds")
            result[i] = max(lo, min(hi, requested[i]))
            if result[i] != requested[i]:
                clipped.append(i)
        self.require_bounds(result)
        return result, clipped
