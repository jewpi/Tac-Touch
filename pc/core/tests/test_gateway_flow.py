"""런처 → 모의 백엔드(Gateway) → 시나리오 자식 통합 시험 (S15P31C105-290). 진짜 프로세스와 WebSocket을 쓴다.

GUI 역할의 시험 연결이 토큰으로 등록한 뒤 scenario/request로 시작·중지한다. 시나리오 자식은 런처가 발급한 실행 토큰으로
Gateway에 붙는다. 팔·그리퍼는 모의이며 실물 장비·ROS는 쓰지 않는다.
"""

import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

from core.launcher.bridge import BackendBridge
from core.launcher.launcher import Launcher
from core.launcher.mock_hold import SPEC
from core.launcher.processes import wait_until
from core.launcher.registry import load_registry
from core.launcher.scenario import LinkError
from core.launcher.ws_client import WsLink

PC_DIR = Path(__file__).resolve().parents[2]
GUI_TOKEN, VIEWER_TOKEN = "gui-" + "a" * 40, "viewer-" + "b" * 40
DEVICES = {"robot": "robot:arm_a", "gripper": "gripper:arm_a"}


class GatewayFlowTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        registry_path, tokens_path = root / "scenarios.json", root / "tokens.json"
        registry_path.write_text(json.dumps({"scenarios": [{**SPEC, "contexts": ["mock"]}],
                                             "mounts": {"gripper:arm_a": "robot:arm_a"}}), encoding="utf-8")
        tokens_path.write_text(json.dumps({
            GUI_TOKEN: {"client": "gui", "caller_id": "gui-1", "grants": ["observe", "drive"]},
            VIEWER_TOKEN: {"client": "gui", "caller_id": "viewer", "grants": ["observe"]}}), encoding="utf-8")
        self.bridge = BackendBridge(load_registry(registry_path))
        argv = [sys.executable, "-u", "-m", "core.launcher.backend", "--registry", str(registry_path),
                "--tokens", str(tokens_path), "--heartbeat-ms", "100", "--expiry-ms", "800"]
        self.launcher = Launcher(root / "state", argv, PC_DIR, dict(os.environ), ready_timeout_s=15, poll_s=0.02,
                                 on_scenario_exit=self.bridge.on_scenario_exit,
                                 on_backend_message=self.bridge.on_backend_message)
        self.bridge.attach(self.launcher)
        self.launcher.open()
        self.addCleanup(self.launcher.close)
        self.launcher.start_backend()
        self.assertTrue(wait_until(lambda: self.bridge.gateway_url, 5))
        self.gui = self.connect(GUI_TOKEN)

    def connect(self, token):
        link = WsLink(self.bridge.gateway_url)
        self.addCleanup(link.close)
        link.hello(token, None, client="gui")
        return link

    def request(self, body, link=None):
        return (link or self.gui).send("scenario/request", body)

    def status(self, run_id):
        status, _, result = self.request({"action": "status", "run_id": run_id})
        self.assertEqual(status, "applied")
        return result

    def start(self):
        status, detail, result = self.request({"action": "start", "scenario_id": "hold-v1", "args": {},
                                               "devices": DEVICES, "context": "mock"})
        self.assertIn(status, ("accepted", "applied"), detail)
        return result["run_id"]

    def wait_for(self, run_id, check, timeout=20):
        self.assertTrue(wait_until(lambda: check(self.status(run_id)), timeout, 0.1), self.status(run_id))

    def test_scenario_child_joins_with_run_token_and_stops_cleanly(self):
        run_id = self.start()
        self.wait_for(run_id, lambda s: s["phase"] == "HOLD")
        self.assertIn(f"scenario-{run_id}", self.launcher.status()["children"])
        view = self.status(run_id)
        self.assertEqual(view["resources"], {"gripper:arm_a": "reserved", "robot:arm_a": "reserved"})
        self.request({"action": "stop", "run_id": run_id})
        self.wait_for(run_id, lambda s: s["state"] in ("cancelled", "attention_required"))
        view = self.status(run_id)
        self.assertEqual(view["state"], "cancelled")
        self.assertTrue(view["stop_evidence"]["robot:arm_a"]["observed_stopped"])
        self.assertTrue(wait_until(lambda: f"scenario-{run_id}" not in self.launcher.status()["children"], 5))

    def test_observe_only_caller_cannot_start(self):
        viewer = self.connect(VIEWER_TOKEN)
        status, detail, _ = self.request({"action": "start", "scenario_id": "hold-v1", "args": {},
                                          "devices": DEVICES, "context": "mock"}, viewer)
        self.assertEqual(status, "rejected")
        self.assertIn("drive", detail)
        self.assertEqual(self.request({"action": "list"}, viewer)[0], "applied")
        self.assertNotIn("scenario-", " ".join(self.launcher.status()["children"]))

    def test_unknown_token_is_refused(self):
        link = WsLink(self.bridge.gateway_url)
        self.addCleanup(link.close)
        with self.assertRaises(LinkError):
            link.hello("not-a-token-" + "c" * 30, "r00000000-0000-4000-8000-000000000001")

    def test_killed_scenario_child_leaves_resources_waiting_for_check(self):
        run_id = self.start()
        self.wait_for(run_id, lambda s: s["phase"] == "HOLD")
        self.launcher._sup.get(f"scenario-{run_id}").process.kill()  # 시나리오 비정상 종료
        self.wait_for(run_id, lambda s: s["state"] == "attention_required")
        self.assertEqual(self.status(run_id)["stop_cause"], "child_exit")
        status, detail, result = self.request({"action": "start", "scenario_id": "hold-v1", "args": {},
                                               "devices": DEVICES, "context": "mock"})  # 같은 본문이지만 새 요청이다
        self.assertEqual((status, (result or {}).get("error_code")), ("rejected", "RESOURCE_CONFLICT"), detail)


if __name__ == "__main__":
    unittest.main()
