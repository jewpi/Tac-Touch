"""Exercise external sessions, recording compatibility and qualification without serial I/O."""

import contextlib
import io
import json
from pathlib import Path
import shutil
import sys
import tempfile
import time
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import adaptive_demo
import calibrated_wrap
import exhibit
import showcase_demo
from calibrated_wrap import RELEASE_PROFILE, check_release_qualification
from exhibit_gui_backend import Bridge, SHOWCASE_ACTIONS
from exhibit_gui_replay import _frames


class ExternalSessionTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.hand = self.root / "hand"
        self.hand.mkdir()
        self.bridge = Bridge(root=self.root, hand=self.hand)

    def session(self, number, state="READY"):
        folder = self.root / "logs" / f"adaptive_20261110T010000_{number:06d}Z"
        folder.mkdir(parents=True, exist_ok=True)
        (self.hand / "active_session.json").write_text(json.dumps(dict(
            pid=42, kind="exhibition_policy147", folder=str(folder), stop_file=str(folder / "STOP")
        )))
        (folder / "execution.json").write_text(json.dumps(dict(pid=42, controller="policy147")))
        (folder / "live_status.json").write_text(json.dumps(dict(
            state=state, controller="policy147", cycle=0, collision_blocks=0, monotonic_s=time.monotonic()
        )))
        return folder

    def queue(self, action):
        with patch("exhibit_gui_backend.threading.Thread") as thread:
            self.bridge.launch(action)
            thread.return_value.start.assert_called_once()
        worker = thread.call_args.kwargs
        return lambda: worker["target"](*worker["args"])

    def test_external_macros_deliver_to_validated_folder(self):
        for number, (action, phase) in enumerate((("grasp", "READY"), ("release", "LIMIT_HOLD"), ("finish", "READY"))):
            folder = self.session(number, phase)
            snapshot = self.bridge.snapshot()
            self.assertIn(action, snapshot.allowed_actions)
            self.assertEqual(snapshot.global_collision_block, phase == "LIMIT_HOLD")
            with patch.object(self.bridge, "_run") as invoke:
                self.queue(action)()
                invoke.assert_not_called()
            self.assertTrue((folder / action.upper()).is_file())

    def test_session_replacement_and_stop_cancel_queued_motion(self):
        folder = self.session(1)
        pending = self.queue("grasp")
        self.session(2)
        with patch.object(self.bridge, "_run") as invoke:
            pending()
            invoke.assert_not_called()
            pending = self.queue("grasp")
            stop = self.queue("stop")
            pending()
            invoke.assert_not_called()
            stop()
            self.assertEqual(invoke.call_args.args[0].action, "stop")
        self.assertFalse((folder / "GRASP").exists())

    def test_external_stop_marker_blocks_macro(self):
        folder = self.session(1)
        pending = self.queue("grasp")
        (folder / "STOP").touch()
        with patch.object(self.bridge, "_run") as invoke:
            pending()
            invoke.assert_not_called()
        self.assertNotIn("grasp", self.bridge.snapshot().allowed_actions)


class ReplayAndQualificationTest(unittest.TestCase):
    def test_home_holds_exact_measured_reference_after_encoder_alignment(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        offsets = {str(i): -4096 if i == 7 else 4096 if i == 15 else 0 for i in adaptive_demo.IDS}
        mapping = adaptive_demo.RealMapping(offsets)
        evidence = exhibit.read(exhibit.ROOT / adaptive_demo.HOME_REFERENCE)
        bounds = adaptive_demo.measured_command_bounds(evidence["motors"])
        reference = {int(i): row["observed_reference_canonical_raw"] for i, row in evidence["motors"].items()}
        actual = {i: raw + offsets[str(i)] for i, raw in reference.items()}
        rows = [dict(motor_id=i, position_raw=raw, torque_enable=0, temperature_c=30) for i, raw in actual.items()]
        control, home_control = Mock(), Mock()
        control.load_configuration.return_value = ({}, {}, {}, {}, {})
        control.inspect_bus.return_value = (rows, [])
        control.session_lock.side_effect = contextlib.nullcontext
        home_control.check.return_value = {"motors": rows}
        constructor = Mock(side_effect=AssertionError("reference requires no torque enable"))
        runtime = SimpleNamespace(HandSession=type("Session", (), {"__init__": constructor}))
        modules = (control, home_control, runtime, None, None, None,
                   lambda *_: contextlib.nullcontext(), lambda *_, **_kw: contextlib.nullcontext(), None)
        guard = adaptive_demo.CollisionGuard(exhibit.ROOT / adaptive_demo.WRAP_GUARD)
        args = SimpleNamespace(command="home", execute=True)
        with (patch.object(adaptive_demo, "HAND", folder),
              patch.object(adaptive_demo, "modules", return_value=modules),
              patch.object(adaptive_demo, "transports", return_value=contextlib.nullcontext({})),
              patch.object(adaptive_demo, "aligned_preflight", return_value=(mapping, {})),
              contextlib.redirect_stdout(io.StringIO())):
            self.assertEqual(adaptive_demo.run_hardware(args, None, guard, folder, home_reference=reference,
                                                       measured_bounds=bounds), 0)

        self.assertEqual(home_control.check.call_args.kwargs["canonical"], adaptive_demo.command_intervals(bounds))

        plan = exhibit.read(folder / "home_plan.json")
        self.assertEqual(plan["reference_raw"], {str(i): raw for i, raw in actual.items()})
        self.assertEqual(plan["reference_raw"]["10"], 1450)
        self.assertEqual(exhibit.read(folder / "result.json")["status"], "already_at_reference")
        constructor.assert_not_called()

    def test_home_plans_from_position_inside_measured_bounds_only(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        from ORCA_HOME_ALIGNED import home_control

        axes = exhibit.read(exhibit.ROOT / adaptive_demo.HOME_REFERENCE)["motors"]
        reference = {int(i): axis["observed_reference_canonical_raw"] for i, axis in axes.items()}
        bounds = adaptive_demo.measured_command_bounds(axes)
        offsets = {i: axis["inferred_capture_offset_raw"] for i, axis in axes.items()}
        actual = {i: raw + offsets[str(i)] for i, raw in reference.items()}
        actual[6] = 3591
        rows = [dict(motor_id=i, position_raw=raw, torque_enable=0, hardware_error=0, temperature_c=30)
                for i, raw in actual.items()]
        control, home = Mock(), Mock(wraps=home_control)
        control.load_configuration.return_value = ({}, {}, {}, {}, {})
        control.inspect_bus.return_value = (rows, [])
        control.session_lock.side_effect = contextlib.nullcontext
        home.check.side_effect = lambda *a, **kw: dict(
            all17_off_confirmed=True, ready=False, motors=rows,
            created_utc=adaptive_demo.datetime.now(adaptive_demo.timezone.utc).isoformat(),
            problems=home_control.infer_frame(rows, kw["canonical"], offsets)["problems"])
        runtime = SimpleNamespace(HandSession=object)
        modules = (control, home, runtime, None, None, None,
                   lambda *_: contextlib.nullcontext(), lambda *_, **_kw: contextlib.nullcontext(), None)
        guard = adaptive_demo.CollisionGuard(exhibit.ROOT / adaptive_demo.WRAP_GUARD)
        args = SimpleNamespace(command="home", execute=False)
        with (patch.object(adaptive_demo, "modules", return_value=modules),
              patch.object(adaptive_demo, "transports", return_value=contextlib.nullcontext({})),
              contextlib.redirect_stdout(io.StringIO())):
            self.assertEqual(adaptive_demo.run_hardware(args, None, guard, folder, home_reference=reference,
                                                       measured_bounds=bounds), 0)
        self.assertEqual(exhibit.read(folder / "home_plan.json")["start_raw"]["6"], 3591)
        self.assertEqual(exhibit.read(folder / "result.json")["status"], "planned")

    def test_wrap_launches_with_measured_poses_without_offline_report(self):
        source = exhibit.ROOT
        manifest = exhibit.read(source / "bundle_manifest.json")
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for relative in ("bundle_manifest.json", *manifest["local_files"]):
            target = root / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source / relative, target)

        def run_cli(command, cwd):
            self.assertEqual(cwd, root)
            with patch.object(sys, "argv", command[3:]):
                return adaptive_demo.main()

        with (patch.object(exhibit, "ROOT", root),
              patch.object(exhibit, "HAND_PYTHON", Path(sys.executable)),
              patch.object(exhibit, "run", side_effect=run_cli),
              patch.object(adaptive_demo, "ROOT", root),
              patch.object(calibrated_wrap, "check_paths") as sample_paths,
              patch.object(adaptive_demo, "run_hardware", return_value=0) as hardware):
            self.assertEqual(exhibit.execute("wrap"), 0)
        hardware.assert_called_once()
        sample_paths.assert_not_called()
        args, policy, guard, folder = hardware.call_args.args
        self.assertTrue(args.execute)
        self.assertEqual(args.controller, "wrap")
        execution = exhibit.read(folder / "execution.json")
        audit = execution["calibrated_wrap"]
        self.assertFalse(audit["approved_for_hardware"])
        self.assertIsNone(audit["qualification_holds"])
        self.assertEqual(audit["variant"], "measured_calibrated_wrap")
        self.assertIsNone(execution["policy_hz"])
        self.assertEqual(execution["policy_update_on"], "fresh_17axis_feedback")
        targets = exhibit.read(source / adaptive_demo.TAUGHT_POSES)["demos"]["main"][:2]
        opened, captured = [{int(i): v for i, v in point["raw"].items()} for point in targets]
        params = hardware.call_args.kwargs
        self.assertEqual(params["measured_wrap_poses"], (opened, captured))
        offsets = {str(i): 0 for i in adaptive_demo.IDS}
        offsets.update({"7": -4096, "15": 4096})
        mapping = calibrated_wrap.CalibratedRealMapping(offsets, params["calibrated_envelope"])
        translate = lambda pose: {i: raw + offsets[str(i)] for i, raw in pose.items()}
        mapping.bounds = adaptive_demo.native_command_bounds(params["measured_bounds"], offsets)
        mapping.reference = translate(params["home_reference"])
        mapping.use_measured_wrap_poses(params["measured_wrap_poses"])
        loop = calibrated_wrap.CalibratedWrapDemoLoop(None, mapping, guard, policy, folder,
                                                      wrap_profile=params["wrap_profile"], measured=True)
        self.assertEqual(loop.prepared_route(), [("WRAP_REFERENCE", mapping.reference), ("WRAP_OPEN", translate(opened))])
        self.assertEqual(mapping.raw(policy.start), translate(opened))
        ctl = Mock()
        ctl.fingers.last_snapshot = {"motors": []}
        ctl.wrist.last = {"estimated_load_percent": 0}
        loop.ctl = ctl
        raw = translate(opened)
        actual = raw | {10: raw[10] + 30}
        clock = 10.0
        loop.health_times = [clock]

        def send(request, measured, *_args, **_kwargs):
            nonlocal raw
            self.assertFalse(guard.check_segment(mapping.q(measured), mapping.q(request)))
            raw = request
            loop.closing_mapping.require_bounds(raw)
            return raw

        with (patch.object(loop, "goals", side_effect=lambda: raw), patch.object(loop, "send", side_effect=send),
              patch.object(mapping, "velocity", return_value=policy.start * 0),
              patch.object(policy, "actor", side_effect=AssertionError("measured WRAP has zero residual"))):
            loop.start_grasp(actual, clock)
            loop.grasp_tick(actual, clock, 0)
            self.assertEqual(loop.policy_updates, 0)
            for index in range(42):
                clock += (.005, .021, .037)[index % 3]
                loop.grasp_tick(actual, clock, 0)
                actual = raw
            self.assertEqual(loop.policy_updates, 42)
        self.assertEqual(raw, translate(captured))
        with patch.object(loop, "goals", side_effect=(raw, *[step[1] for step in calibrated_wrap.release_route(mapping, raw)])), \
                patch.object(loop, "move") as move:
            loop.release(return_reference=True)
        self.assertEqual(move.call_args_list[-2].args[:2], ("WRAP_RELEASE_open", translate(opened)))
        self.assertEqual(move.call_args_list[-1].args[:2], ("RETURN_WRAP_REFERENCE", mapping.reference))

    def test_legacy_policy_row_without_digit_metrics_and_global_block_row(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "policy.jsonl"
            row = dict(controller="model147", relative_time_s=2.0, group_progress=None,
                       blocked_digits=None, contact_latched=[False] * 17, wrist_load_percent=5,
                       finger_input_current_ma={str(i): 0 for i in range(2, 18)})
            path.write_text(json.dumps(row) + "\n" + json.dumps(
                dict(row, relative_time_s=2.05, global_collision_block=True)) + "\n")
            first, collision = _frames(path)
        self.assertEqual(dict(first.progress), {})
        self.assertEqual(dict(first.blocked), {})
        self.assertFalse(first.global_collision_block)
        self.assertTrue(collision.global_collision_block)

    def test_old_qualification_is_rejected_for_changed_envelope_or_timing(self):
        report = exhibit.read(exhibit.ROOT / "evidence/wrap_release_qualification_20261109.json")
        candidate = dict(envelope_sha256="current", release=RELEASE_PROFILE, max_grasp_seconds=20)
        with self.assertRaisesRegex(ValueError, "provenance"):
            check_release_qualification(report, report["calibration_sha256"], report["guard_sha256"],
                                        candidate=candidate, index_support_relief=report.get("index_support_relief", False))
        bound = dict(report, candidate=candidate)
        kwargs = dict(index_support_relief=report.get("index_support_relief", False))
        self.assertGreaterEqual(check_release_qualification(
            bound, report["calibration_sha256"], report["guard_sha256"], candidate=candidate, **kwargs), 22)
        for changed in (dict(candidate, envelope_sha256="other"), dict(candidate, max_grasp_seconds=15)):
            with self.assertRaisesRegex(ValueError, "provenance"):
                check_release_qualification(bound, report["calibration_sha256"], report["guard_sha256"],
                                            candidate=changed, **kwargs)


class ShowcaseDemoTest(unittest.TestCase):
    EXPECTED_SPECS = {
        "demo_main": ("main", "2"),
        "demo_abduction": ("abduction", "2"),
        "demo_kapandji": ("kapandji", "2"),
        "demo_wave": ("wave", "3"),
        "demo_count": ("count", "1"),
        "demo_rps": ("rps", "2"),
    }

    def use_original_showcase_fixture(self, root):
        checkout = root / "original_showcase"
        config = checkout / showcase_demo.DEFAULT_CONFIG_REL
        config.parent.mkdir(parents=True)
        config.touch()
        config.with_name("calibration.yaml").touch()
        (checkout / "orca_core").mkdir()
        (checkout / "orca_core/__init__.py").touch()
        core = ModuleType("orca_core")
        self.showcase_hand = Mock(calibrated=True)
        self.showcase_hand.disconnect.return_value = (True, "disconnected")
        self.showcase_hand.is_connected.return_value = False
        self.showcase_hand._linear_waypoints_to.return_value = ["first", "last"]
        core.load_hand = Mock(return_value=self.showcase_hand)
        core.OrcaJointPositions = Mock()
        poses = ModuleType("orca_core.demo_poses")
        poses.load_demo_poses = lambda: {
            name: SimpleNamespace(sequence=("first",), pose_fractions={"first": {"thumb_cmc": .7}})
            for name in showcase_demo.DEMO_CHOICES
        }
        cli = ModuleType("orca_core.utils.cli")
        cli.connect_hand = Mock()
        self.enterContext(patch.dict(sys.modules, {
            "orca_core": core, "orca_core.demo_poses": poses, "orca_core.utils.cli": cli,
        }))
        self.enterContext(patch.object(showcase_demo, "DEFAULT_ORCA_CORE", checkout))
        self.enterContext(patch.object(sys, "path", sys.path.copy()))
        self.enterContext(patch.dict("os.environ", {"ORCA_CORE_DIR": ""}))
        return config

    def test_exhibit_showcase_specs_match_requested_commands(self):
        self.assertEqual(set(self.EXPECTED_SPECS), set(SHOWCASE_ACTIONS))
        for action, (demo, cycles) in self.EXPECTED_SPECS.items():
            with patch.object(exhibit, "verify_files"), patch.object(exhibit, "run", return_value=0) as invoke:
                self.assertEqual(exhibit.execute(action), 0)
            command, cwd = invoke.call_args.args
            self.assertEqual(cwd, exhibit.ROOT)
            self.assertEqual(
                [str(x) for x in command[3:]],
                [
                    str(exhibit.ROOT / "showcase_demo.py"),
                    "--demo", demo,
                    "--cycles", cycles,
                    "--execute",
                ],
            )

    def test_bridge_showcase_status_and_owned_stop_signal(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        hand = root / "hand"
        hand.mkdir()
        bridge = Bridge(root=root, hand=hand)

        idle = bridge.snapshot()
        self.assertTrue(SHOWCASE_ACTIONS <= idle.allowed_actions)
        self.assertTrue(bridge.close_allowed())

        folder = root / "logs" / "adaptive_20261110T020000_000001Z"
        folder.mkdir(parents=True)
        (hand / "active_session.json").write_text(json.dumps(dict(
            pid=99, kind="exhibition_showcase17", folder=str(folder), stop_file=str(folder / "STOP")
        )), encoding="utf-8")
        (folder / "execution.json").write_text(json.dumps(dict(
            pid=99, command="showcase", controller="showcase"
        )), encoding="utf-8")

        active = bridge.snapshot()
        self.assertEqual(active.state, "WAITING_STATUS")
        self.assertEqual(active.active_kind, "exhibition_showcase17")
        self.assertEqual(active.message, "쇼케이스 데모 진행 중")
        self.assertEqual(active.allowed_actions, frozenset({"stop"}))

        with bridge._lock:
            from exhibit_gui_backend import _Run
            bridge._primary = _Run(action="demo_kapandji", folder=folder, running=True)
        with patch.object(bridge, "_run", return_value=0), patch("exhibit_gui_backend.threading.Thread") as thread:
            bridge.launch("stop")
            thread.return_value.start.assert_called_once()
        self.assertTrue((folder / "STOP").is_file())

    def test_showcase_mock_plan_only_creates_no_logs(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        config = self.use_original_showcase_fixture(root)
        hand = root / "hand"
        hand.mkdir()
        stdout = io.StringIO()
        with (patch.object(showcase_demo, "ROOT", root),
              patch.object(showcase_demo, "HAND", hand),
              contextlib.redirect_stdout(stdout)):
            code = showcase_demo.main(["--original", "--demo", "kapandji", "--cycles", "2", "--num-steps", "15", "--step-size", "0.03"])
        self.assertEqual(code, 0)
        plan = json.loads(stdout.getvalue())
        self.assertEqual(plan["mode"], "plan_only_no_ports")
        self.assertEqual(plan["demo"], "kapandji")
        self.assertEqual(Path(plan["config_path"]), config)
        self.showcase_hand.pose_from_fractions.assert_not_called()
        self.assertFalse((root / "logs").exists())
        self.assertFalse((hand / "active_session.json").exists())

    def test_showcase_mock_execute_all_demos_and_stop_interruption(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.use_original_showcase_fixture(root)
        hand_dir = root / "hand"
        hand_dir.mkdir()
        control, home_control = showcase_demo._load_hand_modules()

        with (patch.object(showcase_demo, "ROOT", root),
              patch.object(showcase_demo, "HAND", hand_dir),
              patch.object(control, "ROOT", hand_dir),
              patch.object(home_control, "ROOT", hand_dir)):
            for demo_name in showcase_demo.DEMO_CHOICES:
                stdout = io.StringIO()
                with contextlib.redirect_stdout(stdout):
                    code = showcase_demo.main([
                        "--demo", demo_name, "--cycles", "1", "--num-steps", "2", "--step-size", "0.0",
                        "--execute", "--mock",
                    ])
                self.assertEqual(code, 0, f"{demo_name} failed: {stdout.getvalue()}")
                self.assertFalse((hand_dir / "active_session.json").exists())

            self.showcase_hand.pose_from_fractions.assert_called_with({"thumb_cmc": .7})
            self.assertEqual([call.args[0] for call in self.showcase_hand._set_joint_positions.call_args_list[:2]],
                             ["first", "last"])

            log_folders = sorted((root / "logs").glob("adaptive_*"))
            self.assertEqual(len(log_folders), len(showcase_demo.DEMO_CHOICES))
            last_result = exhibit.read(log_folders[-1] / "result.json")
            self.assertEqual(last_result["status"], "completed")
            self.assertTrue(last_result["all17_off_confirmed"])
            self.assertEqual(last_result["cycles_completed"], 1)
            last_exec = exhibit.read(log_folders[-1] / "execution.json")
            self.assertEqual(last_exec["command"], "showcase")
            self.assertEqual(last_exec["controller"], "showcase")

            original_move = showcase_demo._move_to_pose
            seen_marker = {"checked": False}

            def wrapped_move(*args, **kwargs):
                if not seen_marker["checked"]:
                    marker = exhibit.read(hand_dir / "active_session.json")
                    seen_marker["kind"] = marker.get("kind")
                    seen_marker["checked"] = True
                    return original_move(*args, **kwargs)
                kwargs["stop_file"].touch()
                return original_move(*args, **kwargs)

            stdout = io.StringIO()
            with patch.object(showcase_demo, "_move_to_pose", side_effect=wrapped_move), contextlib.redirect_stdout(stdout):
                code = showcase_demo.main([
                    "--demo", "wave", "--cycles", "3", "--num-steps", "2", "--step-size", "0.0",
                    "--execute", "--mock",
                ])
            self.assertEqual(code, 0)
            self.assertEqual(seen_marker["kind"], "exhibition_showcase17")
            self.assertFalse((hand_dir / "active_session.json").exists())
            stopped_folder = sorted((root / "logs").glob("adaptive_*"))[-1]
            stopped_result = exhibit.read(stopped_folder / "result.json")
            self.assertEqual(stopped_result["status"], "operator_stop")
            self.assertTrue(stopped_result["all17_off_confirmed"])
            self.assertEqual(stopped_result["cycles_completed"], 0)

    def test_showcase_reports_missing_original_calibration_before_loading_core(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        config = self.use_original_showcase_fixture(root)
        config.with_name("calibration.yaml").unlink()
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            self.assertEqual(showcase_demo.main(["--original", "--demo", "main"]), 1)
        self.assertIn("calibration.yaml", stdout.getvalue())
        self.showcase_hand.connect.assert_not_called()

    def test_measured_showcases_clip_to_margin_and_report_collisions(self):
        expected = {"main": (3, 1), "abduction": (3, 2), "kapandji": (4, 0),
                    "wave": (4, 0), "count": (6, 0), "rps": (3, 0)}
        for name, (count, clipped_count) in expected.items():
            with self.subTest(name=name):
                output = io.StringIO()
                with patch.object(adaptive_demo, "run_hardware") as run, contextlib.redirect_stdout(output):
                    self.assertEqual(showcase_demo.main(["--demo", name]), 0)
                    run.assert_not_called()
                plan = json.loads(output.getvalue())
                self.assertTrue(plan["executable"])
                self.assertEqual(bool(plan["collision_warnings"]), name == "abduction")
                self.assertEqual(len(plan["waypoints"]), count)
                self.assertEqual(sum(len(pose["clamped"]) for pose in plan["waypoints"]), clipped_count)
                self.assertEqual(plan["command_bounds_raw"]["10"], {"min_raw": 1435, "max_raw": 2405})
                for pose in plan["waypoints"]:
                    self.assertEqual(len(pose["raw"]), 17)
                    for axis, raw in pose["raw"].items():
                        limits = plan["command_bounds_raw"][axis]
                        self.assertTrue(limits["min_raw"] <= raw <= limits["max_raw"])
                    if pose["clamped"]:
                        self.assertEqual(pose["clamped"], {"10": {"measured_raw": 1411, "target_raw": 1435}})
                self.assertEqual(plan["reference_raw"]["10"], 1450)

    def test_showcase_collision_advisory_defers_geometry_and_preserves_limited_goal(self):
        mapping = Mock()
        mapping.limit.return_value = ({1: 100}, [1])
        guard = Mock()
        hits = [{"fraction": 0, "a": "thumb", "b": "palm"}]
        guard.check_segment.return_value = hits
        with self.assertRaisesRegex(RuntimeError, "self-intersection"):
            adaptive_demo.safe_goal(mapping, guard, {1: 105}, {1: 99}, {1: 98}, .05)
        guard.reset_mock()
        goal, audit = adaptive_demo.safe_goal(mapping, guard, {1: 105}, {1: 99}, {1: 98}, .05,
                                              collision_advisory=True)
        self.assertEqual(goal, {1: 100})
        self.assertEqual(audit["clipped_ids"], [1])
        self.assertEqual(audit["collision_blocked"], [])
        self.assertTrue(audit["collision_check_deferred"])
        guard.check_segment.assert_not_called()

    def test_showcase_collision_audit_replays_marked_commands_after_off(self):
        folder = Path(self.enterContext(tempfile.TemporaryDirectory()))
        guard = Mock()
        guard.check_segment.return_value = [{"a": "thumb", "b": "palm", "fraction": 0}]
        raw = {str(i): i for i in adaptive_demo.IDS}
        recorded = dict(phase="wave", relative_time_s=.2, actual_raw=raw, applied_raw=raw)
        adaptive_demo.save(folder / "alignment.json", {"native_delta_from_canonical_raw": dict.fromkeys(raw, 0)})
        adaptive_demo.append(folder / "applied_goals.jsonl", recorded)
        adaptive_demo.append(folder / "applied_goals.jsonl", dict(recorded, collision_check_deferred=True))
        with (patch.object(calibrated_wrap, "CalibratedRealMapping"), contextlib.redirect_stdout(io.StringIO())):
            adaptive_demo.save(folder / "result.json", {"all17_off_confirmed": False})
            showcase_demo.audit_showcase_collisions(folder, guard, {})
            guard.check_segment.assert_not_called()
            adaptive_demo.save(folder / "result.json", {"all17_off_confirmed": True})
            showcase_demo.audit_showcase_collisions(folder, guard, {})
        guard.check_segment.assert_called_once()
        audit = exhibit.read(folder / "collision_audit.json")
        self.assertEqual(audit["checked_commands"], 1)
        self.assertEqual(audit["warnings"], [dict(phase="wave", relative_time_s=.2, hits=guard.check_segment.return_value)])

    def test_measured_showcase_joint_move_advances_during_goal_clipping(self):
        initial = dict.fromkeys(adaptive_demo.IDS, 0)
        target = initial | {1: 400}
        loop = adaptive_demo.DemoLoop(Mock(), Mock(), None, None, None)
        now = 10.0
        actual = initial
        requested = []

        def snapshot(label):
            nonlocal now
            now += .025
            return actual, now, 0

        def send(point, measured, timestamp, label, *, use_current):
            nonlocal actual
            self.assertTrue(use_current)
            requested.append(point[1])
            actual = initial | {1: min(point[1], actual[1] + 10)}
            return actual

        with (patch.object(loop, "goals", return_value=initial),
              patch.object(loop, "snapshot", side_effect=snapshot),
              patch.object(loop, "send", side_effect=send),
              patch.object(adaptive_demo.time, "monotonic", return_value=10.0),
              patch.object(adaptive_demo.time, "sleep") as sleep):
            loop.move("wave", target, stop_on_guard=True)
            sleep.assert_not_called()
        self.assertEqual(requested, sorted(requested))
        self.assertEqual(requested[:6], [7, 28, 61, 96, 130, 164])
        self.assertEqual(requested.index(400), 13)
        self.assertEqual(requested[-3:], [400, 400, 400])
        self.assertEqual(actual, target)

    def test_exhibition_gui_renders_all_showcase_buttons(self):
        import tkinter as tk
        import exhibit_gui

        try:
            window = tk.Tk()
        except tk.TclError as exc:
            self.skipTest(f"Tk display unavailable: {exc}")
        window.withdraw()
        try:
            app = exhibit_gui.Exhibition(window, bridge=Bridge(root=self.enterContext(tempfile.TemporaryDirectory()),
                                                                hand=self.enterContext(tempfile.TemporaryDirectory())))
            window.update_idletasks()
            self.assertTrue(SHOWCASE_ACTIONS <= app.buttons.keys())
            self.assertLessEqual(window.winfo_reqheight(), 810)
            app.update_buttons(app.bridge.snapshot())
            for action in SHOWCASE_ACTIONS:
                self.assertNotIn("disabled", app.buttons[action].state())
        finally:
            window.destroy()
