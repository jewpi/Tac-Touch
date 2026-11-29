"""Read completed WRAP and ADAPTIVE policy recordings for local display."""

from dataclasses import dataclass
import json
import math
from pathlib import Path
from types import MappingProxyType
from typing import Mapping


DIGIT_AXES = {
    "thumb": slice(0, 4),
    "index": slice(4, 7),
    "middle": slice(7, 10),
    "ring": slice(10, 13),
    "pinky": slice(13, 16),
}
FINGER_IDS = {str(motor_id) for motor_id in range(2, 18)}
FINISHED = ("completed", "operator_stop", "operator_release")


@dataclass(frozen=True, slots=True)
class Frame:
    time_s: float
    progress: Mapping[str, float]
    contacts: Mapping[str, bool]
    blocked: Mapping[str, bool]
    currents_ma: Mapping[int, float]
    wrist_load_percent: float
    global_collision_block: bool = False


@dataclass(frozen=True, slots=True)
class Replay:
    folder: Path
    frames: tuple[Frame, ...]


def _object(value):
    if not isinstance(value, dict):
        raise ValueError("Expected a JSON object")
    return value


def _number(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError("Expected a finite recorded number")
    return float(value)


def _frames(path):
    frames = []
    start_time = None
    previous_time = -1.0
    with path.open(encoding="utf-8-sig") as stream:
        for line in stream:
            row = _object(json.loads(line))
            if row.get("controller") not in {"analytic_independent_digit_wrap", "taught_residual_wrap", "calibrated_taught_wrap", "model147"}:
                raise ValueError("Expected a WRAP or model147 policy row")
            time_s = _number(row.get("relative_time_s"))
            if time_s < 0 or time_s <= previous_time:
                raise ValueError("Recorded WRAP times must increase")
            if start_time is None:
                start_time = time_s
            previous_time = time_s

            progress = row.get("group_progress")
            if progress is None:
                progress = {}
            else:
                progress = _object(progress)
                if progress.keys() != DIGIT_AXES.keys():
                    raise ValueError("Expected progress for all five digits")
                progress = {digit: _number(progress[digit]) for digit in DIGIT_AXES}
                if any(not 0.0 <= value <= 1.0 for value in progress.values()):
                    raise ValueError("Recorded progress outside [0, 1]")

            latched = row.get("contact_latched")
            if not isinstance(latched, list) or len(latched) != 17 or any(type(value) is not bool for value in latched):
                raise ValueError("Expected the 17-axis contact latch")
            blocked = row.get("blocked_digits")
            if blocked is not None and (not isinstance(blocked, list)
                    or any(type(digit) is not str or digit not in DIGIT_AXES for digit in blocked)):
                raise ValueError("Unknown blocked digit")
            global_block = row.get("global_collision_block", False)
            if type(global_block) is not bool:
                raise ValueError("Invalid global collision status")

            currents = _object(row.get("finger_input_current_ma"))
            if currents.keys() != FINGER_IDS:
                raise ValueError("Expected recorded finger supply current for IDs 2–17")
            frames.append(Frame(
                time_s - start_time,
                MappingProxyType(progress),
                MappingProxyType({digit: any(latched[axes]) for digit, axes in DIGIT_AXES.items()}),
                MappingProxyType({digit: digit in blocked for digit in DIGIT_AXES} if blocked is not None else {}),
                MappingProxyType({motor_id: _number(currents[str(motor_id)]) for motor_id in range(2, 18)}),
                _number(row.get("wrist_load_percent")),
                global_block,
            ))
    if not frames:
        raise ValueError("WRAP policy recording is empty")
    return tuple(frames)


def load_latest_wrap(root):
    """Load the newest usable completed policy run under the exhibition root."""
    latest_error = None
    for folder in sorted((Path(root) / "logs").glob("adaptive_*"), reverse=True):
        if not folder.is_dir():
            continue
        try:
            execution = _object(json.loads((folder / "execution.json").read_text(encoding="utf-8-sig")))
            if execution.get("controller") not in ("wrap", "policy147") or execution.get("command") != "run":
                continue
            result = _object(json.loads((folder / "result.json").read_text(encoding="utf-8-sig")))
            if result.get("status") not in FINISHED or result.get("all17_off_confirmed") is not True:
                continue
            return Replay(folder, _frames(folder / "policy.jsonl"))
        except (OSError, ValueError, OverflowError) as error:
            if latest_error is None:
                latest_error = error
    raise ValueError("No completed WRAP or ADAPTIVE recording is available") from latest_error
