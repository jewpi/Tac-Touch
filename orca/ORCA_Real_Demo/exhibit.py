"""Local exhibition launchers; this module never imports a motor SDK or a policy."""

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
HAND = ROOT / "ORCA_HOME_ALIGNED"
HAND_PYTHON = HAND / ".venv/Scripts/python.exe"
SHOWCASE_SPECS = {
    "demo_main": ("main", 2),
    "demo_abduction": ("abduction", 2),
    "demo_kapandji": ("kapandji", 2),
    "demo_wave": ("wave", 3),
    "demo_count": ("count", 1),
    "demo_rps": ("rps", 2),
}


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


def digest(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def stamp():
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S_%fZ")


def run(command, cwd):
    logs = ROOT / "logs"
    logs.mkdir(exist_ok=True)
    path = logs / f"launch_{stamp()}.json"
    record = {"command": [str(x) for x in command], "cwd": str(cwd), "started_utc": stamp()}
    path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    print(subprocess.list2cmdline(record["command"]), flush=True)
    try:
        process = subprocess.Popen(record["command"], cwd=cwd)
        interrupted = False
        while True:
            try:
                code = process.wait()
                break
            except KeyboardInterrupt:
                interrupted = True
                active = HAND / "active_session.json"
                if active.exists():
                    session = read(active)
                    if session.get("pid") == process.pid:
                        Path(session["stop_file"]).touch()
                print("정지 정리/OFF 확인을 기다립니다. 제어기 프로세스를 강제 종료하지 마세요.", flush=True)
        record["exit_code"] = code
        if interrupted:
            raise KeyboardInterrupt
        return code
    except BaseException as exc:
        record["interrupted_or_failed"] = type(exc).__name__
        raise
    finally:
        record["finished_utc"] = stamp()
        path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")


def verify_files(*, include_offline=True):
    manifest = read(ROOT / "bundle_manifest.json")
    files = manifest["local_files"]
    if include_offline:
        files = manifest.get("offline_files", {}) | files
    for relative, expected in files.items():
        path = (ROOT / relative).resolve()
        if not path.is_relative_to(ROOT.resolve()) or digest(path) != expected:
            raise ValueError(f"Desktop file changed: {relative}")
    if not HAND_PYTHON.is_file():
        raise FileNotFoundError("Run SETUP.cmd to create the local hand Python environment")
    return manifest


def hand_command(*args):
    return [HAND_PYTHON, "-X", "utf8", HAND / "home_control.py", *args]


def validate_reference(report, canonical, offsets, now):
    created = datetime.fromisoformat(report["created_utc"])
    if not created.tzinfo or not 0 <= (now - created).total_seconds() <= 60:
        raise ValueError("Fresh preflight required")
    if not report.get("ready") or not report.get("all17_off_confirmed"):
        raise ValueError("Preflight not ready or torque OFF not confirmed")
    if report.get("needs_software_rebase") or report.get("problems"):
        raise ValueError("Coordinate alignment/preflight problem")
    rows = report["motors"]
    if len(rows) != 17 or {row["motor_id"] for row in rows} != set(range(1, 18)):
        raise ValueError("Exactly 17 distinct motor samples required")
    if report["desired_native_delta_from_canonical_raw"] != offsets:
        raise ValueError("Preflight offsets differ from installed coordinate frame")
    for row in rows:
        key = str(row["motor_id"])
        reference = canonical[key]["reference_raw"] + offsets[key]
        if type(row["position_raw"]) is not int:
            raise ValueError(f"ID{key}: integer encoder ticks required")
        if row["torque_enable"] or abs(row["position_raw"] - reference) > 5 * 4096 / 360:
            raise ValueError(f"ID{key}: torque OFF and within 5 motor degrees of reference required")


def request_macro(action, *, root, hand, expected_session=None):
    if action not in ("grasp", "release", "finish"):
        raise ValueError(f"Unsupported exhibition macro: {action}")
    active = read(hand / "active_session.json")
    if (not isinstance(active, dict) or active.get("kind") not in ("exhibition_policy147", "exhibition_wrap17")
            or not isinstance(active.get("folder"), str) or not active["folder"]):
        raise ValueError("Start ADAPTIVE.cmd or WRAP.cmd first and wait for READY")
    folder = Path(active["folder"]).resolve()
    if not folder.is_relative_to((root / "logs").resolve()):
        raise ValueError("Unexpected session folder")
    if expected_session is not None and (folder != expected_session.resolve() or (folder / "STOP").exists()):
        raise ValueError("실물 세션이 바뀌거나 정지 중이라 요청을 보내지 않았습니다.")
    (folder / action.upper()).touch()


def execute(action, *, expected_session=None):
    # Keep STOP independent of model availability and bundle hashes.
    if action == "stop":
        print("Software STOP/OFF request. Confirm all17_off_confirmed in the controller result or direct OFF output.",
              flush=True)
        # STOP must still reach the controller when Desktop logging cannot write.
        return subprocess.call([str(x) for x in hand_command("off")], cwd=HAND)
    if action in ("grasp", "release", "finish"):
        request_macro(action, root=ROOT, hand=HAND, expected_session=expected_session)
        print(f"{action.upper()} requested; observe the running controller for completion.")
        return 0
    if action == "home":
        return run([HAND_PYTHON, "-X", "utf8", ROOT / "adaptive_demo.py", "home", "--execute"], ROOT)
    if action == "wrap":
        return run([HAND_PYTHON, "-X", "utf8", ROOT / "adaptive_demo.py", "run",
                    "--controller", "wrap", "--execute"], ROOT)
    verify_files(include_offline=action == "verify")
    if action == "verify":
        code = run(hand_command("plan"), HAND)
        if code == 0:
            code = run([HAND_PYTHON, "-X", "utf8", ROOT / "adaptive_demo.py", "offline"], ROOT)
            if code == 0:
                code = run([HAND_PYTHON, "-X", "utf8", ROOT / "adaptive_demo.py", "offline", "--controller", "wrap"], ROOT)
            if code == 0:
                print("PASS: Portable files, calibrated WRAP, model147 CPU bridge and finite plans. No USB opened.")
                print("Real grasp retention and long-duration readiness depend on actual object trials.")
        return code
    if action == "check":
        return run([HAND_PYTHON, "-X", "utf8", ROOT / "adaptive_demo.py", "check"], ROOT)
    if action in ("adaptive", "empty-test", "recover"):
        return run([HAND_PYTHON, "-X", "utf8", ROOT / "adaptive_demo.py",
                    "run" if action == "adaptive" else action, "--execute"], ROOT)
    if action in SHOWCASE_SPECS:
        demo_name, cycles = SHOWCASE_SPECS[action]
        return run(
            [
                HAND_PYTHON, "-X", "utf8", ROOT / "showcase_demo.py",
                "--demo", demo_name,
                "--cycles", str(cycles),
                "--execute",
            ],
            ROOT,
        )
    if action in ("reference", "smooth"):
        print("Finite EMPTY-HAND motion. Existing controller cleanup/guards remain active.")
        print("During motion: Ctrl+C here or double-click STOP.cmd in another window; this menu will be busy.")
        path = ROOT / "logs" / f"preflight_{stamp()}.json"
        code = run(hand_command("check", "--output", path), HAND)
        if code:
            return code
        report = read(path)
        if report["settings_sha256"] != digest(HAND / "settings.json"):
            raise ValueError("Settings changed after preflight")
        validate_reference(
            report, read(HAND / "handoff/canonical_intervals.json")["motors"],
            read(HAND / "home_state.json")["native_delta_from_canonical_raw"], datetime.now(timezone.utc),
        )
        args = ("smooth",) if action == "smooth" else ("run", "reference")
        return run(hand_command(*args), HAND)
    raise ValueError(action)


def menu():
    actions = {"1": "verify", "2": "check", "4": "recover", "5": "empty-test", "6": "adaptive", "7": "grasp", "8": "release", "9": "stop", "10": "finish", "11": "wrap", "12": "home"}
    while True:
        print("\nORCA 전시 실행 | 17축 | model147 CPU 실물 정책 브리지")
        print("1 오프라인 파일 검사   2 실물 읽기 점검")
        print("4 최근 실패 경로 되돌리기   5 빈손 정책 유한 검사   6 적응형 실물 모드 시작")
        print("7 파지 요청   8 놓기 요청   9 긴급 정지/OFF   10 빈손 기준복귀·종료   0 메뉴 종료")
        print("11 큰 물체 전손 감싸기 후보 모드 (WRAP.cmd, 실물 미검증)")
        print("12 빈손 기준 복귀 (HOME.cmd)")
        print("동작 중에는 별도 GRASP.cmd / RELEASE.cmd / STOP.cmd를 사용하세요.")
        choice = input("> ").strip()
        if choice == "0":
            return 0
        if choice not in actions:
            continue
        try:
            code = execute(actions[choice])
            print(f"Exit code: {code}")
        except Exception as exc:
            print(f"FAILED: {exc}", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", nargs="?", default="menu",
                        choices=("menu", "verify", "check", "reference", "smooth", "stop",
                                 "adaptive", "empty-test", "grasp", "release", "recover", "finish", "wrap", "home",
                                 *SHOWCASE_SPECS))
    parser.add_argument("--expected-session", type=Path)
    args = parser.parse_args()
    if args.expected_session is not None and args.action not in ("grasp", "release", "finish"):
        parser.error("--expected-session requires grasp, release, or finish")
    try:
        return menu() if args.action == "menu" else execute(args.action, expected_session=args.expected_session)
    except KeyboardInterrupt:
        print("Interrupted. Use STOP.cmd and verify the controller OFF result.", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"FAILED: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
