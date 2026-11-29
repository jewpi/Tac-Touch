"""런처 프로세스 시험 (S15P31C105-290). 진짜 파이썬 자식 프로세스만 쓴다. ROS·장치·Gateway는 쓰지 않는다.

Windows(Job 객체)와 POSIX(프로세스 그룹) 모두에서 돈다. 백엔드 자식은 실제 ManagementWatch로 관리 생존 확인을 한 뒤 ready를 보낸다.
"""

import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

from core.launcher.launcher import Launcher, LaunchError
from core.launcher.mock import Caller
from core.launcher.processes import wait_until

PC_DIR = Path(__file__).resolve().parents[2]

BACKEND = r'''
import json, os, sys, threading, time
from core.launcher.liveness import ManagementWatch, Timing
watch = ManagementWatch(os.environ["TACTILE_LAUNCH_GEN"], os.environ[GEN_VAR],
                        Timing(heartbeat_s=0.05, expiry_s=0.5, mgmt_period_s=0.05, mgmt_expiry_s=0.5))
stop = threading.Event()
def read():
    for line in sys.stdin:
        msg = json.loads(line)
        if msg.get("type") == "stop":
            break
        watch.answer(msg)
    stop.set()
threading.Thread(target=read, daemon=True).start()
ready_at = None
while not stop.is_set():
    request = watch.request()
    if request:
        print(json.dumps(request), flush=True)
    if watch.alive() and ready_at is None:
        print(json.dumps({"type": "ready", "launch_gen": watch.launch_gen, "backend_gen": watch.backend_gen}), flush=True)
        ready_at = time.monotonic()
    if EXIT_AFTER is not None and ready_at is not None and time.monotonic() - ready_at > EXIT_AFTER:
        sys.exit(3)
    time.sleep(0.01)
'''


def backend(gen_var="TACTILE_BACKEND_GEN", exit_after=None):
    code = BACKEND.replace("GEN_VAR", repr(gen_var)).replace("EXIT_AFTER", repr(exit_after))
    return [sys.executable, "-u", "-c", code]


def python(code):
    return [sys.executable, "-u", "-c", code]


class LauncherTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.exits = []
        self.env = {**os.environ, "BOGUS_GEN": "b-bogus"}

    def launcher(self, argv=None, **kw):
        launcher = Launcher(Path(self.tmp.name), argv or backend(), PC_DIR, self.env, poll_s=0.02,
                            on_scenario_exit=lambda *a: self.exits.append(a), **kw)
        launcher.open()
        self.addCleanup(launcher.close)
        return launcher

    def test_backend_ready_needs_same_generation_and_management_answer(self):
        launcher = self.launcher(ready_timeout_s=5)
        status = launcher.start_backend()
        self.assertEqual(status["backend_state"], "ready")
        self.assertEqual(status["children"], ["backend"])
        result = launcher.close()
        self.assertEqual(result["stopped"], ["backend"])
        self.assertEqual(result["forced"], [])
        self.assertFalse(result["attention_required"])

    def test_ready_from_other_generation_times_out_and_child_is_stopped(self):
        launcher = self.launcher(backend("BOGUS_GEN"), ready_timeout_s=0.8)
        with self.assertRaises(LaunchError):
            launcher.start_backend()
        self.assertEqual(launcher.status()["backend_state"], "failed")
        self.assertEqual(launcher.status()["children"], [])

    def test_backend_exit_before_ready_fails_without_waiting_full_timeout(self):
        launcher = self.launcher(python("import sys; sys.exit(3)"), ready_timeout_s=10)
        started = time.monotonic()
        with self.assertRaises(LaunchError):
            launcher.start_backend()
        self.assertLess(time.monotonic() - started, 5)

    def test_unexpected_backend_exit_is_detected_and_not_restarted(self):
        launcher = self.launcher(backend(exit_after=0.2), ready_timeout_s=5)
        gen = launcher.start_backend()["backend_gen"]
        self.assertTrue(wait_until(lambda: launcher.status()["backend_state"] == "exited", 5))
        time.sleep(0.3)
        status = launcher.status()
        self.assertEqual((status["backend_state"], status["backend_gen"], status["children"]), ("exited", gen, []))
        self.assertEqual(status["exits"][-1]["returncode"], 3)

    def test_restart_uses_new_generation_after_old_child_is_gone(self):
        launcher = self.launcher(ready_timeout_s=5)
        gen1 = launcher.start_backend()["backend_gen"]
        old = launcher._sup.get("backend").process
        result = launcher.restart()
        self.assertIsNotNone(old.returncode)  # 이전 자식 종료를 확인한 뒤 새로 띄웠다
        self.assertNotEqual(result["start"]["backend_gen"], gen1)
        self.assertEqual(result["start"]["backend_state"], "ready")

    def test_second_launcher_on_same_state_dir_is_refused(self):
        self.launcher()
        with self.assertRaises(LaunchError):
            Launcher(Path(self.tmp.name), backend(), PC_DIR, self.env).open()

    def test_scenario_needs_ready_backend(self):
        launcher = self.launcher()
        with self.assertRaises(LaunchError):
            launcher.start_scenario("r-1", python("pass"))

    def test_scenario_exit_is_reported_once(self):
        launcher = self.launcher(ready_timeout_s=5)
        launcher.start_backend()
        launcher.start_scenario("r-1", python("import sys; sys.exit(5)"))
        self.assertTrue(wait_until(lambda: self.exits, 5))
        time.sleep(0.2)
        self.assertEqual(self.exits, [("r-1", 5, False)])

    def test_scenario_ignoring_stop_is_forced_and_reported_as_forced(self):
        launcher = self.launcher(ready_timeout_s=5)
        launcher.start_backend()
        launcher.start_scenario("r-2", python("import time\nwhile True: time.sleep(0.05)"))
        self.assertFalse(launcher.stop_scenario("r-2", grace_s=0.3))
        self.assertEqual(len(self.exits), 1)
        self.assertEqual(self.exits[0][0], "r-2")
        self.assertTrue(self.exits[0][2])

    def test_stop_leaves_no_orphan_grandchild(self):
        launcher = self.launcher(ready_timeout_s=5)
        launcher.start_backend()
        beat = Path(self.tmp.name) / "grandchild.txt"
        grandchild = f"import time\nwhile True:\n    open({str(beat)!r}, 'a').write('x')\n    time.sleep(0.02)"
        # 손자가 부모가 읽는 stdin 파이프를 물려받으면 Windows에서 파이썬 기동이 멈춘다. 그래서 DEVNULL을 준다
        parent = (f"import subprocess, sys\n"
                  f"subprocess.Popen([sys.executable, '-c', {grandchild!r}], stdin=subprocess.DEVNULL)\n"
                  "for line in sys.stdin:\n    if 'stop' in line: sys.exit(0)")
        launcher.start_scenario("r-3", python(parent))
        self.assertTrue(wait_until(lambda: beat.exists() and beat.stat().st_size > 3, 5))
        self.assertTrue(launcher.stop_scenario("r-3", grace_s=2))  # 부모는 stop에 응해 스스로 끝났다
        time.sleep(0.2)
        size = beat.stat().st_size
        time.sleep(0.4)
        self.assertEqual(beat.stat().st_size, size)  # 손자도 함께 끝났다

    def test_launcher_request_checks_caller_grants(self):
        launcher = self.launcher()
        replies = []
        observer = Caller("gui", "viewer", frozenset({"observe"}))
        launcher.handle({"action": "start"}, lambda *r: replies.append(r), observer)
        launcher.handle({"action": "status"}, lambda *r: replies.append(r), observer)
        self.assertEqual(replies[0][0], "rejected")
        self.assertEqual(replies[0][2]["error_code"], "CALLER_SCOPE")
        self.assertEqual(replies[1][0], "applied")
        self.assertEqual(replies[1][2]["service"], "launcher")
        self.assertEqual(launcher.status()["children"], [])


if __name__ == "__main__":
    unittest.main()
