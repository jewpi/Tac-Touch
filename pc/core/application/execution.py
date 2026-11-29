"""Bind the MR !148 execution contract to the application's single control service.

The manager owns reservations and lifecycle; this port owns grasp identities and
the mapping to control generations. No device is opened here. Live grasp,
handover and recovery need an injected gripper observer (-329); without one
they stay rejected, and live publication still passes ControlService's
verified-limit and live-authorizer checks.
"""
from __future__ import annotations

import copy
import json
import uuid
from contextlib import nullcontext

from core.application import grasp_observation as evidence
from core.launcher.events import Reject
from core.launcher.liveness import ManagementWatch, Timing
from core.launcher.registry import ScenarioSpec
from core.launcher.run_state import (
    AUTO_HOME_REACHED, AUTO_OPEN_GRIPPER, AUTO_RETURN_HOME, HOME_PREP_PHASES, hold_has_timed_release,
)
from core.launcher.runs import RunManager
from core.control.service import CorrectionInputNotReady, integer
from core.control.hold_policy import HoldPolicySettings
from scenarios.home import GRIPPER_HOME_POSITION
from .scenario_library import ScenarioLibrary, allows_grasp_loss, template_info, template_correction


class UnavailableSpawner:
    def spawn(self, run):
        raise ValueError("Start scenarios through the managed core.launcher entry point")

    def stop(self, run_id):
        pass


def demo_registry():
    from core.launcher.mock_hold import SPEC
    from scenarios.hold import SPEC as HOLD_SPEC
    from scenarios.pick_place_1cycle import SPEC as PICK_PLACE_SPEC
    from scenarios.return_home import SPEC as RETURN_HOME_SPEC
    specs = [ScenarioSpec.from_dict({**SPEC, "contexts": ["mock"], "required_roles": ["gripper"]}),
             ScenarioSpec.from_dict(HOLD_SPEC), ScenarioSpec.from_dict(PICK_PLACE_SPEC),
             ScenarioSpec.from_dict(RETURN_HOME_SPEC)]  # mock only
    return {spec.scenario_id: spec for spec in specs}


INITIAL_TARGET = {"position": 500, "force": 20}  # registered grip target, bounded by the device limits
HISTORY = 8
SENSOR_WAIT_MAX_US = 750_000  # Since the last valid sample on the same sensor assignment.
INHIBITION_WAIT_S = 3.0  # Same acknowledgement window as ControlService.
CYLINDER_DEMO_FILES = ("demo_04_cylinder_water_off.py", "demo_05_cylinder_water_on.py")


class ScenarioFailure(ValueError):
    def __init__(self, code, detail):
        super().__init__(detail)
        self.code = code


COMMAND_STAGE = {"open": "GRIPPER_OPEN", "grip": "GRIPPER_INITIAL", "anchor": "GRIPPER_ANCHOR",
                 "handover": "GRIPPER_FORCE"}


class ControlHandover:
    def __init__(self, runtime, observer=None):
        self.runtime, self.control = runtime, runtime.control
        # observer(device_key) -> newest reading in grasp_observation.normalize form, on the
        # manager's monotonic clock, or None when the query failed. It is called under the run
        # manager lock, so it must not block: return a cache kept fresh by a separate receiver.
        self.observer = observer
        self.history = {}
        self.runs = {}
        self.grasps = {}
        self.operations = {}
        self.prepared = {}
        self.published = {}
        self.live_commands = {}
        self.pending_operations = {}
        self.ending = {}
        self.stopped_cylinders = {}
        self.manager = None

    def now(self):
        return self.manager._now()

    def _observing(self):
        return self.runtime.mode == "live" and self.observer is not None

    def observe(self):
        """Poll the observer for every reserved gripper and advance pending grasps."""
        if not self._observing():
            return
        now = self.now()
        keys = {self.key(run.devices["gripper"]) for run in self.runs.values() if run.devices.get("gripper")}
        for key in keys:
            try:
                obs = evidence.normalize(key, self.observer(key))
            except Exception:  # a failed query is missing evidence, never a normal state
                obs = None
            if obs is None:
                continue
            history = self.history.setdefault(key, [])
            if not history or obs["link_gen"] != history[-1]["link_gen"] or evidence.newer(history[-1], obs):
                self.history[key] = (history + [obs])[-HISTORY:]
            entry = self.grasps.get("gripper:" + key)
            if entry and "watch" in entry:
                # Keep feeding after the grasp is issued so a later loss ends it (agreement 6).
                anchor = entry["watch"].feed(obs, now)
                if anchor is not None and entry["grasp_id"] is None:
                    entry.update(grasp_id="g-" + uuid.uuid4().hex, anchor=anchor, link_gen=obs["link_gen"])
            if entry and entry.get("managed_live") and entry.get("failure") is None:
                failure = self._grasp_observation_failure(entry, obs)
                if failure and (failure.code != "GRASP_LOST" or not self._record_demo_grasp_loss(entry, obs, now)):
                    entry["failure"] = failure

    @staticmethod
    def _allows_grasp_loss(run):
        return run.args.get("allow_grasp_loss") is True and allows_grasp_loss(
            run.spec.scenario_id, (getattr(run, "saved_scenario", None) or {}).get("file_name"), run.correction)

    def _record_demo_grasp_loss(self, entry, obs, now):
        run = self.runs.get(entry["run_id"])
        if run is None or not self._allows_grasp_loss(run):
            return False
        if run.grasp_lost:
            return True
        # Retain the grasp token for the normal return/open sequence.
        if (run.state == "running" and entry["handed_over"]
                and run.handed_over == entry["grasp_id"] and evidence.fresh(obs, now, entry["link_gen"])):
            run.grasp_lost = True
            return True
        return False

    @staticmethod
    def _grasp_observation_failure(entry, obs):
        if obs["link_gen"] != entry["link_gen"]:
            return ScenarioFailure("GRIPPER_CONNECTION_CHANGED", "The gripper connection changed after grasp")
        if obs["init_state"] != evidence.READY:
            return ScenarioFailure("GRIPPER_NOT_READY", "The gripper initialization state changed after grasp")
        if obs["grip_state"] == evidence.LOST:
            return ScenarioFailure("GRASP_LOST", "The gripper reported a lost grasp")
        return None

    def record_failure(self, run_id, failure):
        record = getattr(self.manager, "_record_failure", None)
        if record is not None:
            record(self.runs[run_id], failure.code, str(failure))

    def latest(self, key):
        history = self.history.get(key)
        return history[-1] if history else None

    def stopped(self, target, after):
        return after is not None and evidence.stopped(self.history.get(self.key(target), []), self.now(), after)

    @staticmethod
    def key(target):
        if not isinstance(target, str) or not target.startswith("gripper:") or not target[8:]:
            raise ValueError("A registered gripper source is required")
        return target[8:]

    @staticmethod
    def actor(run_id):
        return "scenario:" + run_id

    def reserve(self, run):
        actor, reserved = self.actor(run.run_id), []
        try:
            for target in run.resources:
                if target.startswith("gripper:"):
                    key = self.key(target)
                    if target != run.devices.get("gripper"):
                        # The manager holds mounted equipment as a mutual-exclusion
                        # bundle. An arm-only run never acquires gripper drive rights.
                        state = self.control.status().get(key, {})
                        if any(state.get(field) for field in ("owner", "reserved_by", "correction", "inhibition_pending", "fault")):
                            raise ValueError("A mounted gripper is in use or requires inspection")
                        continue
                    self.control.reserve(key, actor)
                    reserved.append(key)
            self.runs[run.run_id] = run
            if self.runtime.mode == "live" and hasattr(self.runtime, "authorize_scenario"):
                for key in reserved:
                    self.runtime.authorize_scenario(actor, key, True)
        except ValueError:
            for key in reserved:
                if hasattr(self.runtime, "authorize_scenario"):
                    self.runtime.authorize_scenario(actor, key, False)
                self.control.unreserve(key, actor, confirmed=True)
            self.runs.pop(run.run_id, None)
            raise

    def finish(self, run, release):
        for target in run.resources:
            if target.startswith("gripper:") and target == run.devices.get("gripper"):
                self.stopped_cylinders.pop(target, None)
                self.control.unreserve(self.key(target), self.actor(run.run_id), confirmed=release)
                self.grasps.pop(target, None)
                if hasattr(self.runtime, "authorize_scenario"):
                    self.runtime.authorize_scenario(self.actor(run.run_id), self.key(target), False)
        if release:
            self.runs.pop(run.run_id, None)
        self.ending.pop(run.run_id, None)

    def remember_stopped_cylinder(self, run):
        """Keep a single-use opening allowance tied to the stopped equipment and command generation."""
        target = run.devices["gripper"]
        key = self.key(target)
        observed = self.latest(key)
        if (not evidence.fresh(observed, self.now()) or observed["init_state"] != evidence.READY
                or observed["grip_state"] != evidence.HOLDING):
            return
        self.stopped_cylinders[target] = (
            run.arm_binding, self.control.status(key)["generation"], observed["link_gen"],
            observed["target_position"], observed["force_percent"],
        )

    def _managed(self, run_id):
        run = self.runs.get(run_id)
        return getattr(getattr(run, "spec", None), "scenario_id", None) in ("hold-arm-v1", "pick-place-1cycle-v1")

    def _returning_home(self, run_id):
        run = self.runs.get(run_id)
        return getattr(getattr(run, "spec", None), "scenario_id", None) == "return-home-v1"

    def _managed_arm(self, run_id):
        run = self.runs.get(run_id)
        return getattr(getattr(run, "spec", None), "scenario_id", None) in (
            "hold-arm-v1", "pick-place-1cycle-v1", "return-home-v1")

    def check_live_binding(self, run_id):
        run = self.runs.get(run_id)
        validator = getattr(self.runtime, "scenario_live_binding", None)
        if self.runtime.mode == "live" and self._managed_arm(run_id) and validator is not None:
            try:
                current = validator(run.spec, run.devices)
            except ValueError as exc:
                raise ScenarioFailure("EQUIPMENT_NOT_READY", str(exc)) from exc
            if run.arm_binding is None or current != run.arm_binding:
                raise ScenarioFailure("EQUIPMENT_BINDING_CHANGED", "The arm or gripper route changed after scenario admission")

    def _live_command(self, target, run_id, action, position, force, command_id):
        """Submit once, then inspect fresh observations on retries; never re-publish."""
        if not self._observing() or not self._managed_arm(run_id):
            raise ValueError("A registered managed scenario and live gripper observer are required")
        self.check_live_binding(run_id)
        key, actor = self.key(target), self.actor(run_id)
        state = self.control.status(key)
        if state["reserved_by"] != actor or state["adapter"] != "live":
            raise ScenarioFailure("GRIPPER_OWNERSHIP_CHANGED", "The live gripper reservation changed")
        integer(position, "position", state["limits"]["min_position"], state["limits"]["max_position"])
        integer(force, "force", state["limits"]["min_force"], state["limits"]["max_force"])
        if not isinstance(command_id, str) or not 0 < len(command_id) <= 128:
            raise ValueError("A bounded command_id is required")
        identity, signature = (run_id, command_id), (action, target, position, force)
        operation = self.live_commands.get(identity)
        if operation is None:
            if sum(owner == run_id for owner, _ in self.live_commands) >= 256:
                raise ValueError("Scenario command history is full")
            baseline = self.latest(key)
            if not evidence.fresh(baseline, self.now()) or baseline["init_state"] != 1:
                raise ScenarioFailure("GRIPPER_NOT_READY", "Fresh initialized gripper observation is required")
            run = self.runs[run_id]
            wait_through_grasp_loss = (
                action == "open" and run.phase == "RELEASE" and getattr(run, "grasp_lost", False)
                and self._allows_grasp_loss(run))
            try:
                state = self.control.claim(key, actor)
                requested_at = self.now()
                self.control.move(key, actor, state["generation"], position=position, force=force, command_id=command_id)
            except ValueError as exc:
                raise ScenarioFailure(COMMAND_STAGE[action] + "_FAILED", str(exc)) from exc
            operation = {"signature": signature, "generation": state["generation"], "result": None,
                         "watch": evidence.CommandWatch(requested_at, position, force, baseline["link_gen"],
                                                        wait_through_grasp_loss=wait_through_grasp_loss)}
            self.live_commands[identity] = operation
        elif operation["signature"] != signature:
            raise ValueError("command_id has different contents")
        state = self.control.status(key)
        if (state["owner"] != actor or state["generation"] != operation["generation"]
                or (state["target"] or {}).get("command_id") != command_id):
            raise ScenarioFailure("GRIPPER_OWNERSHIP_CHANGED", "Gripper command owner, generation or target changed")
        publication = state.get("publication") or {}
        if publication.get("command_id") == command_id and publication.get("outcome") in ("rejected", "unconfirmed", "inhibited"):
            raise ScenarioFailure(COMMAND_STAGE[action] + "_FAILED", "Gripper publication was rejected or remains unconfirmed")
        if operation["result"] is not None:
            return operation["result"]
        watch = operation["watch"]
        for observed in self.history.get(key, []):
            watch.feed(observed, self.now())
        watch.feed(None, self.now())  # the deadline also advances without new feedback
        if watch.failure:
            code = COMMAND_STAGE[action] + "_TIMEOUT" if watch.failure_code == "TIMEOUT" else watch.failure_code
            raise ScenarioFailure(code, watch.failure)
        if watch.observation is None:
            return None
        observed = watch.observation
        result = {"context": "live", "observed": True, "physical_completion": True,
                  "observation_ref": f"gripper:{key}:{observed['link_gen']}:{observed['obs_seq']}",
                  "position": observed["actual_position"], "force": force, "generation": state["generation"],
                  "command_id": command_id, "link_gen": observed["link_gen"]}
        operation["result"] = result
        return result

    def _managed_grip(self, target, run_id, position, force, command_id):
        run = self.runs[run_id]
        if getattr(run, "phase", None) != "GRASP":
            raise ValueError("Initial grasp is only allowed in the registered GRASP phase")
        _, plan_type, _ = template_info(run.spec.scenario_id)
        plan = plan_type(**run.args)
        if (position, force) != (plan.grasp_position, plan.initial_force):
            raise ValueError("Grasp target differs from the registered run plan")
        entry = self.grasps.get(target)
        if entry and (entry["run_id"] != run_id or entry.get("command_id") != command_id):
            raise ValueError("Another grasp request is already active")
        if entry and entry.get("failure"):
            raise entry["failure"]
        prepared, ready, waiting = self._prepare_correction(target, run_id, allow_sensor_wait=True)
        if entry and entry.get("grasp_id"):
            if self.current_grasp(target) is None:
                raise ScenarioFailure("GRIPPER_OWNERSHIP_CHANGED", "The confirmed grasp is no longer current")
            return (None, 0) if waiting else (entry["grasp_id"], entry["handover_gen"])
        if entry is None:
            if waiting and (run_id, command_id) not in self.live_commands:
                return None, 0
            initial = self._live_command(target, run_id, "grip", position, force, command_id)
            if initial is None:
                return None, 0
            entry = {"run_id": run_id, "grasp_id": None, "handover_gen": 0, "managed_live": True,
                     "command_id": command_id, "control_gen": initial["generation"], "handed_over": False,
                     "anchor": initial["position"], "anchor_position": initial["position"], "force": force,
                     "link_gen": initial["link_gen"]}
            self.grasps[target] = entry
            observed = self.latest(self.key(target))
            if observed and (failure := self._grasp_observation_failure(entry, observed)):
                entry["failure"] = failure
                raise failure
        anchor_id = "anchor:" + command_id
        if waiting and (run_id, anchor_id) not in self.live_commands:
            return None, 0
        anchor = self._live_command(target, run_id, "anchor", entry["anchor"], force, anchor_id)
        if anchor is None or waiting:
            return None, 0
        inputs = [{"source": prepared["source"], "link_gen": ready["connection_generation"], "seq": ready["seq"]}]
        entry.update(grasp_id="g-" + uuid.uuid4().hex, observation_ref=anchor["observation_ref"], inputs=inputs)
        return entry["grasp_id"], entry["handover_gen"]

    def _mock_device(self, target):
        key = self.key(target)
        if self.runtime.mode != "mock" or self.control.status(key)["adapter"] != "mock":
            raise ValueError("Observed gripper commands are not configured for real equipment")
        return key

    def _publish(self, target, run_id, action, position, force, command_id):
        key, actor = self._mock_device(target), self.actor(run_id)
        state = self.control.status(key)
        integer(position, "position", state["limits"]["min_position"], state["limits"]["max_position"])
        integer(force, "force", state["limits"]["min_force"], state["limits"]["max_force"])
        if not isinstance(command_id, str) or not 0 < len(command_id) <= 128:
            raise ValueError("A bounded command_id is required")
        identity = (run_id, command_id)
        signature = (action, target, position, force)
        previous = self.published.get(identity)
        if previous:
            if previous[0] != signature:
                raise ValueError("command_id has different contents")
            if (state["owner"] != actor or state["generation"] != previous[1]["generation"]
                    or (state["target"] or {}).get("command_id") != (previous[2] if len(previous) > 2 else command_id)):
                raise ValueError("command_id belongs to an earlier gripper state")
            return previous[1]
        if sum(owner == run_id for owner, _ in self.published) >= 256:
            raise ValueError("Scenario command history is full")
        state = self.control.claim(key, actor)
        result = self.control.move(key, actor, state["generation"], position=position, force=force,
                                   command_id=command_id)
        result.update(observed=False, observation_ref="mock-" + action + ":" + command_id,
                      position=position, force=force, context="mock")
        self.published[identity] = (signature, result)
        return result

    def grip(self, target, run_id, *, position=500, force=20, command_id=None):
        """Mock targets use the scenario API; live targets still require observed grasp evidence."""
        if self.runtime.mode == "live" and self._managed(run_id):
            self.check_live_binding(run_id)
            return self._managed_grip(target, run_id, position, force, command_id)
        key, actor = self.key(target), self.actor(run_id)
        mock = self.runtime.mode == "mock" and self.control.status(key)["adapter"] == "mock"
        if mock:
            result = self._publish(target, run_id, "grip", position, force,
                                   "initial:" + uuid.uuid4().hex if command_id is None else command_id)
            if "grasp_id" in result:
                return result["grasp_id"], result["handover_gen"]
            entry = {"run_id": run_id, "grasp_id": "g-" + uuid.uuid4().hex,
                     "handover_gen": 0, "control_gen": self.control.status(key)["generation"], "handed_over": False,
                     "anchor_position": position, "force": force, "observation_ref": result["observation_ref"],
                     "anchor": None, "link_gen": None}
            run = self.runs.get(run_id)
            if getattr(getattr(run, "spec", None), "scenario_id", None) in ("hold-arm-v1", "pick-place-1cycle-v1"):
                # Model the original's initial-force anchor lock before the
                # scenario's settle wait. Mock position is synthetic, not a
                # physical observation. Live keeps its separate evidence gate.
                anchor_command = "anchor:" + entry["grasp_id"]
                self.control.move(key, actor, entry["control_gen"], position=entry["anchor_position"],
                                  force=force, command_id=anchor_command)
                identity = (run_id, result["command_id"])
                self.published[identity] = (self.published[identity][0], result, anchor_command)
        else:
            if not self._observing():
                raise ValueError("Initial grasp observation is not configured for real equipment")
            if position != INITIAL_TARGET["position"] or force != INITIAL_TARGET["force"] or command_id is not None:
                raise ValueError("Custom scenario grasp targets require mock equipment")
            entry = self.grasps.get(target)
            if entry and entry["run_id"] == run_id:
                if entry["watch"].failure:
                    raise ValueError(entry["watch"].failure)
                return entry["grasp_id"], entry["handover_gen"]
            requested_at = self.now()
            state = self.control.claim(key, actor)
            self.control.move(key, actor, state["generation"], **INITIAL_TARGET,
                              command_id="initial:" + uuid.uuid4().hex)
            entry = {"run_id": run_id, "grasp_id": None, "handover_gen": 0,
                     "control_gen": state["generation"], "handed_over": False, "anchor": None, "link_gen": None}
            limits = self.control.status(key)["limits"]
            entry["watch"] = evidence.GraspWatch(requested_at, limits["min_position"], limits["max_position"],
                                                 baseline=self.latest(key))
        self.grasps[target] = entry
        if mock:
            result.update(grasp_id=entry["grasp_id"], handover_gen=entry["handover_gen"])
        return entry["grasp_id"], entry["handover_gen"]

    def open(self, target, run_id, *, position=1000, force=20, command_id=None):
        run = self.runs.get(run_id)
        auto_open = (run is not None and run.phase == AUTO_OPEN_GRIPPER
                     and run.auto_home_open_force is not None)
        if self._returning_home(run_id) or auto_open:
            expected_force = self._home_open_force(self.control.status(self.key(target)))
            if ((not auto_open and run.phase != "OPEN_GRIPPER")
                    or (position, force) != (GRIPPER_HOME_POSITION, expected_force)):
                raise ValueError("Return home may only open the gripper to its registered home target")
            if auto_open:
                running = self.live_commands if self.runtime.mode == "live" else self.published
                if force != run.auto_home_open_force:
                    raise ValueError("The allowed opening force changed after automatic home was prepared")
                if (run_id, command_id) not in running:
                    if any(key[0] == run_id for key in running):
                        raise ValueError("Automatic home can only issue one gripper opening command")
                    if self.auto_home_open_force(target, run_id) != expected_force:
                        raise ValueError("The gripper state changed before automatic opening")
                    self.stopped_cylinders.pop(target, None)
            if self.runtime.mode == "live":
                return self._live_command(target, run_id, "open", position, force, command_id)
            return dict(self._publish(target, run_id, "open", position, force, command_id))
        if self.runtime.mode == "live" and self._managed(run_id):
            self.prepare(target, run_id)
            run = self.runs[run_id]
            _, plan_type, _ = template_info(run.spec.scenario_id)
            plan = plan_type(**run.args)
            expected_force = plan.initial_force
            timed_hold = hold_has_timed_release(run.spec, run.args)
            if run.phase == "RELEASE" and (run.spec.scenario_id == "pick-place-1cycle-v1" or timed_hold):
                if timed_hold and not run.hold_placement_ref:
                    raise ValueError("Confirm the return to the pick position before opening")
                entry = self.grasps.get(target)
                completed = self.live_commands.get((run_id, command_id), {}).get("result")
                if ((not entry and completed is None) or (entry and entry["handed_over"])
                        or getattr(run, "handed_over", None) is not None):
                    raise ValueError("Return correction ownership before opening at placement")
                expected_force = (run.correction or {}).get("force", plan.initial_force)
            elif run.phase != "OPEN_BEFORE_PICK":
                raise ValueError("Opening is only allowed in the registered open/release phase")
            starting_open = run.args.get("start_from_current") is True and run.phase == "OPEN_BEFORE_PICK"
            if starting_open and run.auto_home_open_force is not None:
                expected_force = run.auto_home_open_force
            if (position, force) != (plan.open_position, expected_force):
                raise ValueError("Open target differs from the registered run plan")
            if starting_open and (run_id, command_id) not in self.live_commands:
                if self.auto_home_open_force(target, run_id) != run.auto_home_open_force:
                    raise ValueError("The gripper state changed before opening for the first move")
                self.stopped_cylinders.pop(target, None)
            result = self._live_command(target, run_id, "open", position, force, command_id)
            if result is not None:
                self.grasps.pop(target, None)
            return result
        result = self._publish(target, run_id, "open", position, force,
                               "open:" + uuid.uuid4().hex if command_id is None else command_id)
        self.grasps.pop(target, None)
        return dict(result)

    def validate_plan(self, run, options):
        sid = getattr(getattr(run, "spec", None), "scenario_id", None)
        if sid == "return-home-v1":
            _, plan_type, _ = template_info(sid)
            plan = plan_type(**run.args)
            if plan.home_joints is not None and run.saved_scenario is None:
                raise ValueError("사용자 홈 관절값은 관리형 파일로 저장한 홈 복귀 항목에서만 사용할 수 있습니다")
            state = self.control.status(self.key(run.devices["gripper"]))
            self._home_open_force(state)
            if state["adapter"] != self.runtime.mode or (self.runtime.mode == "live" and not state["limits"]["verified"]):
                raise ValueError("The reserved gripper and its movement limits must be available for return home")
            if state["fault"] or state["inhibition_pending"] or state["correction"]:
                raise ValueError("The gripper is in use or requires inspection")
        if sid in ("hold-arm-v1", "pick-place-1cycle-v1"):
            _, plan_type, _ = template_info(sid)
            plan = plan_type(**(run.args or {}))
            if run.args.get("allow_grasp_loss") is True and not self._allows_grasp_loss(run):
                raise ValueError("Grasp-loss observation is only allowed for the registered correction-off demos")
            key = self.key(run.devices["gripper"])
            limits = self.runtime.control.status(key)["limits"]
            integer(plan.open_position, "open_position", limits["min_position"], limits["max_position"])
            integer(plan.grasp_position, "grasp_position", limits["min_position"], limits["max_position"])
            integer(plan.initial_force, "initial_force", limits["min_force"], limits["max_force"])
            integer(options.get("force", plan.initial_force), "correction force", limits["min_force"], limits["max_force"])
            integer(options.get("max_close_delta", 16), "max_close_delta", 0,
                    plan.grasp_position - limits["min_position"])
            if options.get("policy") == "hold_motion":
                from core.control.hold_policy import HoldCycle, FeedbackController
                settings = {**options.get("settings", {}),
                            "position_feedback_max_close_delta": options.get("max_close_delta", 16)}
                FeedbackController(HoldPolicySettings(**settings)).arm(
                    HoldCycle(plan.grasp_position, options.get("force", plan.initial_force),
                              options.get("max_close_delta", 16)), self.runtime.control.clock())

    @staticmethod
    def _home_open_force(state):
        limits = state["limits"]
        integer(GRIPPER_HOME_POSITION, "home position", limits["min_position"], limits["max_position"])
        return limits["min_force"]

    def _live_gripper_ready(self, target, run_id):
        self.check_live_binding(run_id)
        if not self._observing():
            raise ValueError("Live gripper observations are not configured")
        key = self.key(target)
        state = self.control.status(key)
        if state["adapter"] != "live" or state["reserved_by"] != self.actor(run_id) or state["fault"]:
            raise ScenarioFailure("GRIPPER_NOT_READY", state["fault"] or "Live gripper connection or run reservation is unavailable")
        if not evidence.fresh(self.latest(key), self.now()):
            self.observe()
        observed = self.latest(key)
        if not evidence.fresh(observed, self.now()) or observed["init_state"] != evidence.READY:
            raise ScenarioFailure("GRIPPER_NOT_READY", "Fresh initialized gripper observation is required")
        return state

    def _home_observed_position(self, target, run_id, *, auto_open=False):
        """Read the stationary gripper. A permitted HOLDING state still requires opening."""
        key = self.key(target)
        run = self.runs.get(run_id)
        if run is None or run.devices.get("gripper") != target:
            raise ValueError("This gripper was not assigned to the current scenario")
        if self.runtime.mode == "mock":
            self._mock_device(target)
            state = self.control.status(key)
            target_position = (state["target"] or {}).get("position", GRIPPER_HOME_POSITION)
            if state["reserved_by"] != self.actor(run_id) or state["fault"] or self.grasps.get(target):
                raise ValueError("정지한 빈 그리퍼의 상태를 확인하지 못했습니다")
            return state, target_position
        state = self._live_gripper_ready(target, run_id)
        try:
            observed = evidence.normalize(key, self.observer(key))
        except Exception:
            observed = None
        if (not evidence.fresh(observed, self.now()) or observed["init_state"] != evidence.READY
                or abs(observed["actual_position"] - observed["target_position"]) > 3):
            raise ValueError("정지한 빈 그리퍼가 목표에 도착했는지 확인하지 못했습니다")
        if observed["grip_state"] == evidence.AT_TARGET:
            return state, observed["target_position"]
        if auto_open and observed["grip_state"] == evidence.HOLDING:
            identity = (run.arm_binding, state["generation"], observed["link_gen"],
                        observed["target_position"], observed["force_percent"])
            if self.stopped_cylinders.get(target) == identity:
                return state, None
        raise ValueError("정지한 빈 그리퍼가 목표에 도착했는지 확인하지 못했습니다")

    def verify_home(self, target, run_id):
        """Read the reserved gripper's current position without sending a command."""
        _, position = self._home_observed_position(target, run_id)
        if position != GRIPPER_HOME_POSITION:
            raise ValueError(f"그리퍼 위치 {GRIPPER_HOME_POSITION}을 확인한 뒤 시연을 시작하세요")

    def auto_home_open_force(self, target, run_id):
        state, position = self._home_observed_position(target, run_id, auto_open=True)
        if position == GRIPPER_HOME_POSITION:
            return None
        if self.runtime.mode == "live" and not state["limits"]["verified"]:
            raise ValueError("그리퍼의 확인된 위치와 힘 한계가 필요합니다")
        return self._home_open_force(state)

    def require_home_opening(self, run):
        """Require completed opening in this run before allowing its arm move."""
        self.require_opening(run, GRIPPER_HOME_POSITION)

    def require_opening(self, run, position):
        """Confirm opening at the requested position by the current execution."""
        target = run.devices["gripper"]
        state = self.control.status(self.key(target))
        identity = (run.run_id, (state["target"] or {}).get("command_id"))
        if self.runtime.mode == "live":
            operation = self.live_commands.get(identity, {})
            result = operation.get("result") or {}
            confirmed = (result.get("observed") is True and operation["signature"][:3] == ("open", target, position)
                         and operation["generation"] == state["generation"])
        else:
            operation = self.published.get(identity)
            confirmed = operation is not None and operation[0][:3] == ("open", target, position)
        if not confirmed:
            raise ValueError("복귀 실행에서 그리퍼 개방을 먼저 확인하세요")
        _, observed_position = self._home_observed_position(target, run.run_id)
        if observed_position != position:
            raise ValueError("요청한 그리퍼 개방 위치에 도착했는지 확인하지 못했습니다")

    def prepare(self, target, run_id):
        if self._returning_home(run_id):
            if self.runtime.mode == "live":
                state = self._live_gripper_ready(target, run_id)
            else:
                state = self.control.status(self._mock_device(target))
            return {"ready": True, "context": self.runtime.mode, "open_force": self._home_open_force(state)}
        prepared, _, _ = self._prepare_correction(target, run_id)
        return {"ready": True, "context": self.runtime.mode, "correction": copy.deepcopy({k: v for k, v in prepared.items() if k != "input_format"})}

    def _prepare_correction(self, target, run_id, *, allow_sensor_wait=False):
        if self.runtime.mode == "live" and self._managed_arm(run_id):
            self._live_gripper_ready(target, run_id)
        else:
            self._mock_device(target)
        run = self.runs[run_id]
        options = run.correction or {}
        prior = self.prepared.get(run_id)
        source, policy, ready = self.correction_input(target, options, require_ready=False)
        self.validate_plan(run, {**options, "policy": policy})
        prepared = {**options, "source": source, "policy": policy,
                    "connection_generation": ready.get("connection_generation"),
                    "assignment_revision": ready.get("assignment_revision"),
                    "input_format": ready.get("input_format"),
                    "max_close_delta": options.get("max_close_delta", 16)}
        if prior and prior != prepared:
            raise self._sensor_boundary_failure(prior, ready) or ScenarioFailure(
                "SENSOR_ASSIGNMENT_CHANGED", "Correction input changed after scenario preparation")
        waiting = self._check_sensor(run, ready, allow_wait=bool(prior and allow_sensor_wait))
        self.prepared[run_id] = prepared
        return prepared, ready, waiting

    @staticmethod
    def _sensor_boundary_failure(prior, ready):
        if ready.get("connection_generation") != prior.get("connection_generation"):
            return ScenarioFailure("SENSOR_CONNECTION_CHANGED", "Correction sensor connection generation changed")
        if (ready.get("assignment_revision") != prior.get("assignment_revision")
                or ready.get("input_format") != prior.get("input_format")):
            return ScenarioFailure("SENSOR_ASSIGNMENT_CHANGED", "Correction sensor assignment or input format changed")
        return None

    def _check_sensor(self, run, ready, *, allow_wait=False, update_wait=True):
        """Return True for a bounded stationary wait, False for fresh input, or fail."""
        age = ready.get("sample_age_us")
        prior = self.prepared.get(getattr(run, "run_id", None)) or {}
        fault_abort_s = prior.get("settings", {}).get("sensor_fault_abort_sec") if prior.get("policy") == "hold_motion" else None
        wait_max = SENSOR_WAIT_MAX_US if fault_abort_s is None else min(SENSOR_WAIT_MAX_US, fault_abort_s * 1_000_000)
        stale_only = ready.get("freshness_only")
        if (ready.get("link_state") == "no_data"
                or (ready["ready"] or stale_only) and type(age) is int and age >= wait_max):
            if update_wait:
                run.sensor_wait = False
            raise ScenarioFailure("SENSOR_INPUT_TIMEOUT", f"No valid correction sensor sample within {wait_max / 1_000:g} ms")
        if ready["ready"]:
            if update_wait:
                run.sensor_wait = False
            return False
        if (stale_only and allow_wait and self.runtime.mode == "live" and self._managed(run.run_id)
                and (run.phase == "GRASP" or run.phase == "HOLD" and run.spec.scenario_id == "hold-arm-v1")
                and getattr(run, "open_move", None) is None and type(age) is int):
            run.sensor_wait = True
            return True
        if update_wait:
            run.sensor_wait = False
        if stale_only:
            raise ScenarioFailure("SENSOR_INPUT_STALE", "Correction sensor sample is older than 200 ms")
        if ready.get("link_state") in ("connecting", "disconnected"):
            raise ScenarioFailure("SENSOR_CONNECTION_LOST", ready.get("detail") or "The correction sensor disconnected")
        raise ScenarioFailure("SENSOR_INPUT_NOT_READY", ready.get("detail") or "Sensor collection and correction assignment must be ready")

    def _sensor_readiness(self, run, target):
        prior = self.prepared.get(run.run_id)
        source = self._source(target, prior.get("source") if prior else None)
        ready = self.runtime.source_ready(source)
        if prior and (failure := self._sensor_boundary_failure(prior, ready)):
            raise failure
        return ready

    def correction_input(self, target, options, *, require_ready=True):
        """Inspect collection and assignment without reserving or commanding equipment."""
        source = self._source(target, options.get("source"))
        ready = self.runtime.source_ready(source)
        if require_ready and not ready.get("ready"):
            raise ValueError(ready.get("detail") or "Sensor collection and correction assignment must be ready")
        policy = options.get("policy", "hold_motion" if ready.get("input_format") == "motion" else "bounded_step")
        if (policy == "hold_motion") != (ready.get("input_format") == "motion"):
            raise ScenarioFailure("SENSOR_ASSIGNMENT_CHANGED", "Correction policy and sensor input format disagree")
        if options.get("settings") and policy != "hold_motion":
            raise ValueError("Motion policy settings require a Motion input")
        return source, policy, ready

    def current_grasp(self, target):
        entry = self.grasps.get(target)
        if (entry is None or entry["grasp_id"] is None or entry.get("failure")
                or ("watch" in entry and entry["watch"].failure)):
            return None  # pending, or a live grasp that was observed lost
        state = self.control.status(self.key(target))
        if state["generation"] != entry["control_gen"] or state["owner"] is None:
            return None
        return entry["grasp_id"], entry["handover_gen"]

    def _source(self, target, explicit=None):
        key = self.key(target)
        matches = self.runtime.correction_sources(key)
        if explicit is not None:
            if explicit not in matches:
                raise ScenarioFailure("SENSOR_ASSIGNMENT_CHANGED", "Selected correction sensor is not assigned to this gripper")
            return explicit
        if len(matches) != 1:
            raise ScenarioFailure("SENSOR_ASSIGNMENT_CHANGED", "Exactly one correction sensor board must be assigned to this gripper")
        return matches[0]

    def request(self, run_id, name, target, grasp_id, gen, data):
        identity = (run_id, name, grasp_id, gen)
        signature = json.dumps(data, sort_keys=True, allow_nan=False)
        previous = self.operations.get(identity)
        if previous:
            return self.status(run_id, name, grasp_id, gen) if previous[0] == signature else "rejected"
        entry = self.grasps.get(target)
        if (entry is None or entry["run_id"] != run_id or self.current_grasp(target) != (grasp_id, gen)):
            return "rejected"
        key, actor = self.key(target), self.actor(run_id)
        live = self.runtime.mode != "mock"
        if live and (not self._observing() or entry["anchor"] is None):
            return "rejected"
        if live and entry.get("managed_live"):
            return self._managed_handover(identity, signature, target, entry, data)
        try:
            if name == "grasp_ready":
                if live:
                    if not evidence.still_holding(self.latest(key), self.now(), entry["link_gen"]):
                        raise ValueError("No fresh holding observation on the grasp link")
                    source = self._source(target)
                else:
                    options = self.prepare(target, run_id)["correction"]
                    source = options["source"]
                ready = self.runtime.source_ready(source)
                inputs = data.get("inputs", [])
                if live and not inputs:
                    raise ValueError("Observed input boundaries are required")
                for item in inputs:
                    if (item.get("source") != source or item.get("link_gen") != ready["connection_generation"]
                            or item.get("seq", -1) > ready["seq"]):
                        raise ValueError("Stale or mismatched correction input boundary")
                if live:
                    anchor = entry["anchor"]
                    margin = min(16, anchor - self.control.status(key)["limits"]["min_position"])
                    if margin <= 0:
                        raise ValueError("No closing margin at the observed anchor")
                    correction = {"source": source, "anchor_position": anchor, "force": INITIAL_TARGET["force"],
                                  "max_close_delta": margin}
                else:
                    correction = {"source": source, "policy": options["policy"],
                                  "anchor_position": entry["anchor_position"], "force": options.get("force", entry["force"]),
                                  "max_close_delta": options["max_close_delta"],
                                  "settings": {**options.get("settings", {}),
                                               "position_feedback_max_close_delta": options["max_close_delta"]}}
                state = self.control.start_correction(key, actor, entry["control_gen"], correction)
                if not live and options.get("force", entry["force"]) != entry["force"]:
                    self.control.move(key, state["owner"], state["generation"], position=entry["anchor_position"],
                                      force=options["force"], command_id="handover:" + grasp_id)
                entry["handed_over"] = True
            elif name == "release_requested":
                state = self.control.stop_correction(key, actor, entry["control_gen"])
                entry["handed_over"] = False
            else:
                raise ValueError("Unknown handover operation")
            entry["control_gen"] = state["generation"]
            result = "applied"
        except (ValueError, TypeError, KeyError):
            result = "rejected"
        self.operations[identity] = signature, result
        return result

    def status(self, run_id, name, grasp_id, gen):
        identity = (run_id, name, grasp_id, gen)
        if identity in self.pending_operations:
            return self._advance_handover(identity)
        return self.operations.get(identity, (None, "rejected"))[1]

    def _inhibition_complete(self, key, generation):
        device = self.control._devices.get(key)
        adapter = device.adapter if device else None
        return bool(adapter is not None and (not hasattr(adapter, "inhibition_complete")
                                             or adapter.inhibition_complete(generation)))

    def _managed_handover(self, identity, signature, target, entry, data):
        run_id, name, grasp_id, _ = identity
        try:
            options, ready, _ = self._prepare_correction(target, run_id, allow_sensor_wait=True)
            if name == "grasp_ready":
                if data.get("observation_ref") != entry["observation_ref"] or data.get("inputs") != entry["inputs"]:
                    raise ValueError("Grasp observation and sensor boundary differ from the confirmed grasp")
                for item in entry["inputs"]:
                    if (item["source"] != options["source"] or item["link_gen"] != ready["connection_generation"]
                            or item["seq"] > ready["seq"]):
                        raise ScenarioFailure("SENSOR_ASSIGNMENT_CHANGED", "Correction input boundary is stale")
                phase = "force"
            elif name == "release_requested":
                state = self.control.stop_correction(self.key(target), self.actor(run_id), entry["control_gen"])
                entry.update(control_gen=state["generation"], handed_over=False)
                phase = "return"
            else:
                raise ValueError("Unknown handover operation")
            self.operations[identity] = signature, "accepted"
            self.pending_operations[identity] = {"target": target, "phase": phase, "options": options,
                                                 "inhibit_began": self.now() if phase == "return" else None}
            return self._advance_handover(identity)
        except (ValueError, TypeError, KeyError) as exc:
            failure = exc if isinstance(exc, ScenarioFailure) else ScenarioFailure("HANDOVER_REJECTED", str(exc))
            self.record_failure(run_id, failure)
            self.operations[identity] = signature, "rejected"
            return "rejected"

    def _advance_handover(self, identity):
        pending = self.pending_operations[identity]
        run_id, name, grasp_id, _ = identity
        run = self.runs[run_id]
        target, options = pending["target"], pending["options"]
        key, actor = self.key(target), self.actor(run_id)
        entry = self.grasps.get(target)
        try:
            self.check_live_binding(run_id)
            state = self.control.status(key)
            if pending["phase"] != "force" and state["fault"]:
                raise ScenarioFailure("GRIPPER_INHIBITION_FAILED", state["fault"])
            if entry and entry.get("failure"):
                raise entry["failure"]
            if entry is None or self.current_grasp(target) is None:
                raise ScenarioFailure("GRIPPER_OWNERSHIP_CHANGED", "The live grasp or command generation was invalidated")
            if pending["phase"] == "return" and run.phase == "HOLD":
                self._check_sensor(run, self._sensor_readiness(run, target), allow_wait=True)
            if pending["phase"] == "force":
                _, _, waiting = self._prepare_correction(target, run_id, allow_sensor_wait=True)
                observed = self.latest(key)
                if (not evidence.fresh(observed, self.now(), entry["link_gen"])
                        or observed["init_state"] != evidence.READY or observed["grip_state"] not in (evidence.AT_TARGET, evidence.HOLDING)):
                    # While confirming an already issued force command, the gripper
                    # may report MOVING; its existing CommandWatch still decides.
                    if (run_id, "handover:" + grasp_id) not in self.live_commands:
                        raise ScenarioFailure("GRIPPER_NOT_READY", "No fresh holding observation on the grasp link")
                command_id = "handover:" + grasp_id
                if waiting and (run_id, command_id) not in self.live_commands:
                    return "accepted"
                result = self._live_command(target, run_id, "handover", entry["anchor"],
                                            options.get("force", entry["force"]), command_id)
                if result is None or waiting:
                    return "accepted"
                correction = {"source": options["source"], "policy": options["policy"],
                              "anchor_position": entry["anchor"], "force": options.get("force", entry["force"]),
                              "max_close_delta": options["max_close_delta"],
                              "settings": {**options.get("settings", {}),
                                           "position_feedback_max_close_delta": options["max_close_delta"]}}
                try:
                    state = self.control.start_correction(key, actor, entry["control_gen"], correction)
                except CorrectionInputNotReady:
                    # The sample can cross the age threshold between the two checks.
                    if self._check_sensor(run, self._sensor_readiness(run, target), allow_wait=True):
                        return "accepted"
                    raise
                entry.update(control_gen=state["generation"], handed_over=True)
                pending.update(phase="armed", inhibit_began=self.now())
            state = self.control.status(key)
            if state["fault"]:
                raise ScenarioFailure("GRIPPER_INHIBITION_FAILED", state["fault"])
            if state["generation"] != entry["control_gen"]:
                raise ScenarioFailure("GRIPPER_OWNERSHIP_CHANGED", "Gripper command generation changed")
            if (not self._inhibition_complete(key, state["generation"])
                    or pending["phase"] == "return" and state["owner"] != actor):
                if self.now() - pending["inhibit_began"] >= INHIBITION_WAIT_S:
                    raise ScenarioFailure("GRIPPER_INHIBITION_TIMEOUT", "Previous gripper command inhibition was not confirmed")
                return "accepted"
            result = "applied"
        except (ValueError, TypeError, KeyError) as exc:
            failure = exc if isinstance(exc, ScenarioFailure) else ScenarioFailure("HANDOVER_FAILED", str(exc))
            self.record_failure(run_id, failure)
            result = "rejected"
        self.operations[identity] = self.operations[identity][0], result
        self.pending_operations.pop(identity, None)
        return result

    def monitor_grasp(self, run, *, allow_sensor_wait=False):
        target = run.devices["gripper"]
        entry = self.grasps.get(target)
        if entry and entry.get("failure"):
            raise entry["failure"]
        self._check_sensor(run, self._sensor_readiness(run, target), allow_wait=allow_sensor_wait)
        if run.handed_over is not None:
            if entry is None or self.current_grasp(target) != (run.handed_over, entry["handover_gen"]):
                raise ScenarioFailure("GRIPPER_OWNERSHIP_CHANGED", "The live grasp or command generation was invalidated")
            # On an accepted release, _advance_handover verifies the exact
            # return generation fence. The correction owner is already stopped.
            if (getattr(run, "pending", None) or {}).get("name") == "release_requested":
                return
            if not entry["handed_over"]:
                raise ScenarioFailure("GRIPPER_OWNERSHIP_CHANGED", "Correction is no longer the gripper owner")
            if entry.get("managed_live") and not self._inhibition_complete(self.key(target), entry["control_gen"]):
                raise ScenarioFailure("GRIPPER_INHIBITION_FAILED", "Previous gripper command inhibition is no longer confirmed")

    def detect_ready(self, target):
        try:
            entry = self.grasps.get(target)
            if entry is None or not entry["handed_over"] or not self.current_grasp(target):
                return False
            run = self.runs[entry["run_id"]]
            self._check_sensor(run, self._sensor_readiness(run, target), update_wait=False)
            return not entry.get("managed_live") or self._inhibition_complete(self.key(target), entry["control_gen"])
        except ValueError:
            return False

    def renew_run(self, run_id):
        run = self.runs.get(run_id)
        continuous = bool(run and getattr(getattr(run, "spec", None), "scenario_id", None) == "hold-arm-v1")
        self.control.renew_actor(self.actor(run_id), continuous=continuous)

    def end_run(self, run_id):
        self.control.inhibit_actor(self.actor(run_id), "execution stopped")
        run = self.runs.get(run_id)
        if self.runtime.mode == "live" and self._managed_arm(run_id) and run is not None:
            self.ending[run_id] = {self.key(target): self.control.status(self.key(target))["generation"]
                                   for target in run.resources if target == run.devices.get("gripper")}
        if run is not None and hasattr(self.runtime, "authorize_scenario"):
            for target in run.resources:
                if target.startswith("gripper:") and target == run.devices.get("gripper"):
                    self.runtime.authorize_scenario(self.actor(run_id), self.key(target), False)
        # This confirms application publication has been inhibited. It is not
        # physical stop evidence; RunManager separately checks those conditions.
        for target, entry in list(self.grasps.items()):
            if entry["run_id"] == run_id:
                del self.grasps[target]
        self.operations = {k: v for k, v in self.operations.items() if k[0] != run_id}
        self.pending_operations = {k: v for k, v in self.pending_operations.items() if k[0] != run_id}
        self.prepared.pop(run_id, None)
        self.published = {k: v for k, v in self.published.items() if k[0] != run_id}
        self.live_commands = {k: v for k, v in self.live_commands.items() if k[0] != run_id}
        if run_id in self.ending:
            return self.end_complete(run_id)
        if run is not None and not run.devices.get("gripper"):
            return True
        return bool(run is not None and all(
            self.control.status(self.key(target))["adapter"] == "mock"
            for target in run.resources if target.startswith("gripper:")))

    def end_complete(self, run_id):
        pending = self.ending.get(run_id)
        return pending is not None and all(self._inhibition_complete(key, generation) for key, generation in pending.items())

    def end_pending(self, run_id):
        pending = self.ending.get(run_id)
        return bool(pending and not self.end_complete(run_id)
                    and all(not self.control.status(key)["fault"] for key in pending))


class ApplicationRuns(RunManager):
    def __init__(self, runtime, registry=None, spawner=None, watch=None, timing=Timing(), mounts=None, arm_stop=None,
                 gripper_observer=None, automatic_recording=False):
        self.runtime = runtime
        port = ControlHandover(runtime, gripper_observer)
        super().__init__(registry or {}, spawner=spawner or UnavailableSpawner(), handover=port,
                         launcher=watch or ManagementWatch("unmanaged", "unmanaged", timing),
                         emit=self._emit, timing=timing, mounts=mounts, arm_stop=arm_stop,
                         admission_lock=runtime._lock,
                         live_admission=getattr(runtime, "scenario_live_binding", None))
        port.manager = self
        self.library = ScenarioLibrary(runtime.data_dir)
        self._state_signature = None
        self._gripper_pending = {}
        self._automatic_recording = automatic_recording
        self._unspawned = set()

    def handlers(self):
        return {**super().handlers(), "scenario/library": self._on_library}

    def _on_library(self, body, reply, caller):
        try:
            if getattr(caller, "run_id", None):
                raise Reject("CALLER_SCOPE", "시나리오 실행에서는 등록 목록을 변경하거나 조회할 수 없습니다")
            if not isinstance(body, dict):
                raise ValueError("시나리오 요청은 객체여야 합니다")
            action = body.get("action")
            fields = {"list": {"action"}, "inspect": {"action", "file_name", "content"},
                      "save": {"action", "file_name", "content", "display_name", "correction", "args",
                               "scenario_id", "expected_revision"},
                      "delete": {"action", "scenario_id", "expected_revision"}}
            if action not in fields or set(body) - fields[action]:
                raise ValueError("지원하지 않는 시나리오 등록 요청 항목입니다")
            self._need(caller, "edit" if action in ("save", "delete") else "observe")
            detail = ""
            with self._lock:
                if action == "list":
                    result = {"scenarios": self.library.list(caller)}
                elif action == "inspect":
                    from .scenario_library import inspect_file
                    result = inspect_file(body.get("file_name"), body.get("content"))
                    source = result["correction"].get("source")
                    if source and not caller.allows(source):
                        raise ValueError("허용 범위 밖의 보정 센서입니다")
                elif action == "save":
                    result = self.library.save(body, caller)
                    detail = "설정을 저장했습니다. 장비 명령은 보내지 않았습니다"
                else:  # delete
                    result = self.library.delete(body, caller)
                    detail = "저장된 시나리오를 삭제했습니다"
            reply("applied", detail, result)
        except Reject as exc:
            reply("rejected", exc.detail, {"error_code": exc.code})
        except (ValueError, TypeError, OSError) as exc:
            reply("rejected", str(exc), {"error_code": "BAD_SCENARIO_FILE"})

    def _request(self, body, reply, caller):
        if body.get("action") == "recover":
            return self._recover(body, caller)
        result = super()._request(body, reply, caller)
        if body.get("action") == "list" and not getattr(caller, "run_id", None):
            result[2]["scenarios"].extend(self.library.list(caller))
        return result

    def _recover(self, body, caller):
        """Explicit recovery after the trusted launcher observed exit.

        This changes application bookkeeping only: it does not stop equipment,
        publish commands, open the gripper or restart a failed run. Live runs
        also need fresh non-moving gripper observations taken after the stop
        began; without a configured observer they stay rejected.
        """
        self._need(caller, "admin")
        if caller.run_id is not None:
            raise Reject("CALLER_SCOPE", "Scenario connections cannot confirm recovery")
        run_id = body.get("run_id")
        run = self._runs.get(run_id) if isinstance(run_id, str) else None
        if run is None:
            raise Reject("RUN_MISMATCH", "Unknown run in this backend session")
        live = (self.runtime.mode == "live" and run.context == "live"
                and (not run.devices.get("gripper") or self.handover._observing()))
        if not live and (self.runtime.mode != "mock" or run.context != "mock"):
            raise Reject("RECOVERY_NOT_SUPPORTED", "Recovery needs mock equipment or configured gripper observations")
        if run.state != "attention_required" or run.recovered_by is not None:
            raise Reject("RUN_STATE", "Only an unrecovered attention_required run can be acknowledged")
        if not run.child_exited:
            raise Reject("CHILD_STILL_RUNNING", "The launcher has not confirmed this child has exited")
        confirmation = "observed_equipment_stopped" if live else "mock_equipment_stopped"
        if body.get("confirmation") != confirmation:
            raise Reject("CONFIRMATION_REQUIRED", f"Explicit confirmation {confirmation!r} is required")
        if not all(caller.allows(source) for source in run.resources):
            raise Reject("CALLER_SCOPE", "Recovery includes equipment outside this caller's scope")
        if any(self._held.get(source) != run.run_id for source in run.resources):
            raise Reject("RESOURCE_CONFLICT", "Reservation ownership changed")
        robot = run.devices.get("robot")
        if robot:
            arm = (run.stop_evidence or {}).get(robot) or run.arm_evidence
            if not isinstance(arm, dict) or arm.get("observed_stopped") is not True:
                raise Reject("STOP_UNCONFIRMED", "No recorded arm stop observation is available")
        expected = body.get("expected_generations")
        grippers = {run.devices["gripper"]} if run.devices.get("gripper") else set()
        if (not isinstance(expected, dict) or set(expected) != grippers
                or any(type(value) is not int or value < 0 for value in expected.values())):
            raise Reject("BAD_GENERATIONS", "Provide the current generation of every reserved gripper")
        if live and not all(self.handover.stopped(source, run.stop_began) for source in grippers):
            raise Reject("STOP_UNCONFIRMED", "No fresh non-moving gripper observation after the stop began")
        states = {self.handover.key(source): {"actor": self.handover.actor(run.run_id), "generation": expected[source]}
                  for source in grippers}
        try:
            if states:
                self.handover.control.recover_reservations(states, confirm_mock=True, observed_stopped=live)
        except ValueError as exc:
            raise Reject("RECOVERY_REJECTED", str(exc)) from exc
        # RunManager's lock encloses both service recovery and resource release;
        # no GUI/scenario command can acquire either reservation in between.
        for source in run.resources:
            run.resources[source] = "released"
            del self._held[source]
            self.handover.grasps.pop(source, None)
        self.handover.runs.pop(run.run_id, None)
        self.handover.operations = {key: value for key, value in self.handover.operations.items() if key[0] != run.run_id}
        run.state, run.recovered_by = "failed", caller.caller_id
        self.poll()
        return "applied", ("Observed" if live else "Mock") + " reservations recovered; no equipment command was sent and the run remains failed", run.view()

    def _emit(self, message):
        self.runtime.emit(message["topic"], message["source"], message["payload"], message["t_host_us"],
                          message.get("t_device_ms"), run_id=message.get("run_id"))

    def has_reservations(self):
        with self._lock:
            return bool(self._held) or self.active()

    def _reserve(self, body, reply, caller):
        recovery = getattr(self.runtime, "recovery", None)
        if (getattr(recovery, "blocks_motion", getattr(recovery, "active", False))
                or getattr(self.runtime, "_closing", False)):
            raise Reject("RECOVERY_IN_PROGRESS", "장비 복구 중에는 시나리오를 시작할 수 없습니다")
        if self.runtime._full_interlocked():
            raise Reject("RESOURCE_CONFLICT", "Motion FULL is active or requires recovery")
        if body.get("context") != self.runtime.mode:
            raise Reject("BAD_CONTEXT", "Scenario context must match the application input context")
        body = copy.deepcopy(body)
        entry = self.library.get(body.get("scenario_id"))
        if entry is not None:
            expected = template_info(entry["template_id"])[0]
            if self.registry.get(entry["template_id"]) != expected:
                raise Reject("TEMPLATE_UNAVAILABLE", "설치된 관리형 템플릿을 사용하는 런처로 실행하세요")
            if body.get("args") or "correction" in body:
                raise Reject("SAVED_SETTINGS", "저장 시나리오의 인자와 보정 설정은 등록 항목에서 수정하세요")
            body.update(scenario_id=entry["template_id"], args=entry["args"], correction=entry["correction"])
        correction = body.get("correction")
        if correction is None and body.get("scenario_id") in ("hold-arm-v1", "pick-place-1cycle-v1", "return-home-v1"):
            correction = template_info(body["scenario_id"])[2]
        if correction is not None:
            try:
                correction = template_correction(body.get("scenario_id"), correction)
                source = correction.get("source")
                if source is not None and not caller.allows(source):
                    raise ValueError("An authorized correction sensor source is required")
            except (ValueError, TypeError) as exc:
                raise Reject("BAD_CORRECTION", str(exc)) from exc
        run, snapshot = super()._reserve(body, reply, caller)
        run.correction = copy.deepcopy(correction)
        snapshot["correction"] = copy.deepcopy(correction)
        if entry:
            run.saved_scenario = {"scenario_id": entry["scenario_id"], "display_name": entry["display_name"],
                                  "file_name": entry["file_name"], "revision": entry["revision"],
                                  "source_sha256": entry["source_sha256"]}
            snapshot["saved_scenario"] = copy.deepcopy(run.saved_scenario)
        try:
            options = correction or {}
            if run.context == "live" and run.spec.scenario_id in ("hold-arm-v1", "pick-place-1cycle-v1"):
                _, policy, _ = self.handover.correction_input(run.devices["gripper"], options)
                options = {**options, "policy": policy}
            self.handover.validate_plan(run, options)
            self.handover.reserve(run)
        except ValueError as exc:
            self._runs.pop(run.run_id, None)
            self._held = {k: v for k, v in self._held.items() if v != run.run_id}
            raise Reject("RESOURCE_CONFLICT", str(exc)) from exc
        return run, snapshot

    def _launch(self, run, snapshot, reply):
        launch_child = super()._launch
        if not self._automatic_recording:
            return launch_child(run, snapshot, reply)

        def launch():
            with self._lock:
                if self.runtime._closing and run.state == "starting":
                    self._begin_stop(run, "shutdown")
                    self._try_finish(run)
                self._unspawned.discard(run.run_id)
                if run.state != "starting":
                    return
            try:
                launch_child(run, snapshot, reply, announce=False)
            except Reject as exc:
                reply("rejected", exc.detail, {"error_code": exc.code, **exc.extra})

        with self._lock:
            self._unspawned.add(run.run_id)
            self.runtime.prepare_scenario_recording(run, launch)
            reply("accepted", "시나리오 시작 준비 중", {"run_id": run.run_id, "state": run.state})

    def _finish(self, run, state, release):
        self._reject_gripper_requests(run.run_id, "Scenario ended before gripper observation completed")
        self.handover.finish(run, release)
        super()._finish(run, state, release)
        if self._automatic_recording:
            self.runtime.finish_scenario_recording(run.run_id, state)
        if (release and state == "cancelled" and run.stop_cause == "user" and run.operator_stop_requested
                and run.context == "live" and run.phase == "HOLD" and run.failure is None
                and hold_has_timed_release(run.spec, run.args)
                and (run.saved_scenario or {}).get("file_name") in CYLINDER_DEMO_FILES):
            self.handover.remember_stopped_cylinder(run)

    def _begin_stop(self, run, cause):
        self._reject_gripper_requests(run.run_id, "Scenario stopped before gripper observation completed")
        if run.run_id in self._unspawned:
            run.child_exited = True
        super()._begin_stop(run, cause)

    def _verify_auto_home_gripper(self, run):
        try:
            if run.auto_home_open_force is not None:
                self.handover.require_home_opening(run)
            else:
                self.handover.verify_home(run.devices["gripper"], run.run_id)
        except ScenarioFailure:
            raise
        except ValueError as exc:
            raise ScenarioFailure("HOME_OPEN_UNCONFIRMED", str(exc)) from exc

    def _check_event_context(self, run, body):
        super()._check_event_context(run, body)
        name, data = body["name"], body["data"]
        if run.args.get("start_from_current") is True:
            first = ("PICK", "pose:pick") if run.spec.scenario_id == "hold-arm-v1" else (
                "APPROACH_PICK_ABOVE", "pose:pick_above")
            if name == "move_started" and (run.phase == "OPEN_BEFORE_PICK" or data["target_ref"] == "pose:home"):
                raise Reject("BAD_EVENT", "개방 후 지정된 첫 파지 목표로 이동할 수 있습니다", phase=run.phase)
            if name == "move_started" and run.phase == first[0] and data["target_ref"] != first[1]:
                raise Reject("BAD_EVENT", "지정된 첫 파지 목표가 아닙니다", phase=run.phase)
            if name == "phase_changed" and run.phase == "OPEN_BEFORE_PICK":
                try:
                    self.handover.require_opening(run, GRIPPER_HOME_POSITION)
                except ValueError as exc:
                    raise Reject("OPEN_UNCONFIRMED", str(exc), phase=run.phase) from exc
        if run.context == "live" and self.handover._managed(run.run_id):
            if name == "move_started":
                if run.phase in ("GRASP", "HOLD"):
                    raise Reject("PHASE", f"The arm must remain stationary during {run.phase}")
                if run.handed_over is not None:
                    try:
                        self.handover.check_live_binding(run.run_id)
                        self.handover.monitor_grasp(run)
                    except ScenarioFailure as exc:
                        raise Reject(exc.code, str(exc), phase=run.phase) from exc
        if ((name == "move_started" and run.phase == AUTO_RETURN_HOME)
                or (name == "phase_changed" and data["to_phase"] in (AUTO_RETURN_HOME, AUTO_HOME_REACHED))):
            try:
                self._verify_auto_home_gripper(run)
            except ScenarioFailure as exc:
                raise Reject(exc.code, str(exc), phase=run.phase) from exc
        if (name == "phase_changed" and data["to_phase"] == "FINISHED"
                and hold_has_timed_release(run.spec, run.args)):
            if run.handed_over is not None:
                raise Reject("HANDOVER_ACTIVE", "그리퍼 개방 전에는 보정 명령권을 반환해야 합니다")
            _, plan_type, _ = template_info(run.spec.scenario_id)
            try:
                self.handover.require_opening(run, plan_type(**run.args).open_position)
            except ValueError as exc:
                raise Reject("OPEN_UNCONFIRMED", str(exc), phase=run.phase) from exc
        if run.spec.scenario_id != "return-home-v1":
            return
        if name == "move_started" and (run.phase != "RETURN_HOME" or data["target_ref"] != "pose:home"):
            raise Reject("BAD_EVENT", "복귀 실행은 그리퍼 개방 이후 홈 자세로만 이동할 수 있습니다")
        if name == "move_started" or (name == "phase_changed" and data["to_phase"] in ("RETURN_HOME", "HOME_REACHED")):
            try:
                self.handover.require_home_opening(run)
            except ValueError as exc:
                raise Reject("HOME_OPEN_UNCONFIRMED", str(exc)) from exc
        if name == "phase_changed" and data["to_phase"] == "HOME_REACHED":
            if (run.last_event or {}).get("name") != "move_arrived":
                raise Reject("BAD_EVENT", "팔의 홈 도착이 확인되지 않았습니다")
        if name == "run_stopped" and data["reason"] == "completed" and run.phase != "HOME_REACHED":
            raise Reject("BAD_EVENT", "홈에 도착한 뒤 완료를 보고할 수 있습니다")

    def _heartbeat(self, body, reply, caller):
        run = self._bound_run(caller, body)
        before = run.hb_last_valid
        answer = super()._heartbeat(body, reply, caller)
        if run.hb_last_valid != before and run.state in ("ready", "running"):
            self.handover.renew_run(run.run_id)
        return answer

    def grip_handler(self, body, reply, caller):
        # Gateway replays one transport request without invoking this handler
        # again. Keep its callback and advance the observed command in poll().
        with getattr(self, "_lock", nullcontext()):
            answer = ApplicationRuns._gripper_answer(self, body, caller)
            if answer[0] == "accepted":
                if not hasattr(self, "_gripper_pending"):
                    self._gripper_pending = {}
                identity = (caller.run_id, body.get("target_source"), body.get("action"), body.get("command_id"))
                pending = self._gripper_pending.setdefault(identity,
                    {"body": copy.deepcopy(body), "caller": caller, "replies": []})
                pending["replies"].append(reply)
            elif (body.get("action") in ("open", "grip") and isinstance(body.get("target_source"), str)
                  and isinstance(body.get("command_id"), (str, type(None)))):
                identity = (caller.run_id, body.get("target_source"), body["action"], body.get("command_id"))
                pending = getattr(self, "_gripper_pending", {}).get(identity)
                if pending and pending["body"] == body and pending["caller"] == caller:
                    del self._gripper_pending[identity]
                    for previous_reply in pending["replies"]:
                        previous_reply(*answer)
            reply(*answer)

    def _gripper_answer(self, body, caller):
        try:
            handler = getattr(self, "_gripper_result", None)
            return handler(body, caller) if handler is not None else ApplicationRuns._gripper_result(self, body, caller)
        except ScenarioFailure as exc:
            self.handover.record_failure(caller.run_id, exc)
            return "rejected", str(exc), {"error_code": exc.code}
        except Reject as exc:
            return "rejected", exc.detail, {"error_code": exc.code, **exc.extra}
        except (ValueError, TypeError) as exc:
            return "rejected", str(exc)

    def _gripper_result(self, body, caller):
        target = body.get("target_source")
        if not caller.run_id or not caller.allows(target):
            return "rejected", "Only the authenticated scenario may perform its registered initial grasp"
        self._need(caller, "drive")
        action = body.get("action")
        run = self._runs.get(caller.run_id)
        if (action in ("open", "grip") and run is not None
                and (run.phase in HOME_PREP_PHASES or (run.phase is None and (
                    getattr(run, "auto_home_needed", False)
                    or getattr(run, "auto_home_open_force", None) is not None)))
                and not (action == "open" and run.phase == AUTO_OPEN_GRIPPER)):
            raise Reject("PHASE", "자동 홈 복귀 중에는 확인된 홈 개방 명령만 허용합니다")
        options = {k: body[k] for k in ("position", "force", "command_id") if k in body}
        if action == "prepare":
            result = self.grip_for(caller, target, lambda t: self.handover.prepare(t, caller.run_id))
        elif action == "open":
            result = self.grip_for(caller, target, lambda t: self.handover.open(t, caller.run_id, **options))
            if result is None:
                return "accepted", "Waiting for observed gripper opening", {"pending": True}
            self._runs[caller.run_id].grasped = None
        elif action == "grip":
            if self.handover._returning_home(caller.run_id):
                return "rejected", "Return home only permits gripper opening"
            grasp, generation = self.grip_for(caller, target, lambda t: self.handover.grip(t, caller.run_id, **options))
            if grasp is None:
                waiting = getattr(self._runs[caller.run_id], "sensor_wait", False)
                detail = "Waiting for a fresh correction sensor sample" if waiting else "Waiting for observed initial grasp"
                return "accepted", detail, {"pending": True}
            result = {"grasp_id": grasp, "handover_gen": generation}
            if self.runtime.mode == "mock":
                entry = self.handover.grasps[target]
                result.update(observed=False, observation_ref=entry["observation_ref"], context="mock",
                              position=entry["anchor_position"], force=entry["force"])
            elif self.handover._managed(caller.run_id):
                entry = self.handover.grasps[target]
                result.update(observed=True, observation_ref=entry["observation_ref"], context="live",
                              position=entry["anchor"], force=entry["force"], inputs=copy.deepcopy(entry["inputs"]))
        else:
            raise ValueError("Unknown scenario gripper action")
        detail = {"prepare": "Gripper prepared", "open": "Observed gripper opening", "grip": "Observed initial grasp"}
        return ("applied", detail[action] if self.runtime.mode == "live"
                else "Backend-managed mock operation; physical completion is not observed", result)

    def _poll_gripper_requests(self):
        for identity, pending in tuple(self._gripper_pending.items()):
            try:
                answer = self._gripper_answer(pending["body"], pending["caller"])
            except Exception as exc:
                # Match Gateway's final rejection when a synchronous handler
                # fails; background failures must also release its request.
                answer = ("rejected", str(exc))
            if answer[0] != "accepted":
                del self._gripper_pending[identity]
                for reply in pending["replies"]:
                    reply(*answer)

    def _reject_gripper_requests(self, run_id, detail):
        for identity, pending in tuple(self._gripper_pending.items()):
            if run_id is None or identity[0] == run_id:
                del self._gripper_pending[identity]
                for reply in pending["replies"]:
                    reply("rejected", detail, {"error_code": "RUN_STOPPED"})

    def poll(self):
        with self._lock:
            self.handover.observe()
            for run_id in tuple(self.handover.ending):
                run = self._runs.get(run_id)
                if run is not None and run.state == "stopping" and self.handover.end_complete(run_id):
                    run.port_ended = True
        self.tick()
        with self._lock:
            for run in tuple(self._runs.values()):
                if run.state in ("ready", "running") and run.context == "live" and self.handover._managed_arm(run.run_id):
                    try:
                        self.handover.check_live_binding(run.run_id)
                        if run.phase == AUTO_RETURN_HOME:
                            self._verify_auto_home_gripper(run)
                    except ScenarioFailure as exc:
                        self._record_failure(run, exc.code, str(exc))
                        self._begin_stop(run, "disconnect")
                        continue
                sensor_monitoring = (run.handed_over is not None
                                     or run.context == "live" and self.handover._managed(run.run_id)
                                     and run.phase == "GRASP" and run.run_id in self.handover.prepared)
                if run.state == "running" and sensor_monitoring:
                    try:
                        self.handover.monitor_grasp(run, allow_sensor_wait=True)
                    except ScenarioFailure as exc:
                        self._record_failure(run, exc.code, str(exc))
                        self._begin_stop(run, "disconnect")
            self._poll_gripper_requests()
        self.publish_state()

    def publish_state(self):
        with self._lock:
            state = {"runs": [r.view() for r in self._runs.values()], "launcher_alive": self.launcher.alive()}
            signature = json.dumps(state, sort_keys=True)
            changed = signature != self._state_signature
            self._state_signature = signature
        if changed:
            self.runtime.emit("scenario/state", "core", copy.deepcopy(state))

    def close(self):
        try:
            self.shutdown()
        finally:
            with self._lock:
                self._reject_gripper_requests(None, "Application closed before gripper observation completed")
