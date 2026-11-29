"""Scenario-side app API client. Never opens sensor/gripper ports or publishes ROS gripper commands."""
from __future__ import annotations

import uuid
import time

from core.gripper_contract import COMMAND_OBSERVATION_TIMEOUT_S, GRIP_REQUEST_TIMEOUT_S
from .scenario import EventRejected


class AppGripper:
    """Grasp/open through the backend; handover/return wait for their applied events.

    Mock acknowledgements stay explicitly synthetic. A future live observation
    adapter must return observed=True; publication alone cannot authorize lifting.
    """
    def __init__(self, runner, link, context, *, wait_s=None, interval_s=.05,
                 clock=time.monotonic, sleep=time.sleep):
        self.runner, self.link, self.context = runner, link, context
        self.wait_s, self.interval_s, self.clock, self.sleep = wait_s, interval_s, clock, sleep
        self.grasp = None
        self.observation = None
        self.inputs = []

    def _request(self, action, **options):
        body = {"action": action, "target_source": self.runner.gripper, **options}
        # One command identity for the entire observation wait. Each API poll is
        # a new transport request; the backend uses command_id to query the same
        # operation rather than publish the target again.
        # One grip includes two independently observed commands (initial target
        # and actual-position anchor). Explicit wait_s remains an overall limit.
        wait_s = self.wait_s
        if wait_s is None:
            wait_s = GRIP_REQUEST_TIMEOUT_S if action == "grip" else COMMAND_OBSERVATION_TIMEOUT_S
        deadline = self.clock() + wait_s
        while True:
            self.runner.check()
            status, detail, result = self.link.send("control/request", body)
            self.runner.check()
            if status != "accepted":
                break
            if isinstance(result, dict) and result.get("context") not in (None, self.context):
                raise EventRejected("BAD_CONTEXT", "App gripper context changed", result)
            remaining = deadline - self.clock()
            if remaining <= 0:
                raise EventRejected("OBSERVATION_TIMEOUT", "App gripper observation timed out", result)
            self.sleep(min(self.interval_s, remaining))
        if status != "applied" or not isinstance(result, dict):
            raise EventRejected((result or {}).get("error_code") if isinstance(result, dict) else None,
                                detail or "App gripper outcome is unconfirmed", result)
        if result.get("context") != self.context:
            raise EventRejected("BAD_CONTEXT", "App gripper context changed", result)
        return result

    def _observation(self, result):
        reference = result.get("observation_ref")
        if not isinstance(reference, str) or not reference:
            raise EventRejected("NO_OBSERVATION", "App gripper observation is missing", result)
        if self.context != "mock" and result.get("observed") is not True:
            raise EventRejected("NO_OBSERVATION", "Physical gripper state was not observed", result)
        return reference

    def prepare(self):
        result = self._request("prepare")
        if result.get("ready") is not True:
            raise EventRejected("NOT_READY", "Backend collection/correction is not ready", result)
        return result

    def open(self, position=1000, force=20):
        result = self._request("open", position=position, force=force, command_id=uuid.uuid4().hex)
        self._observation(result)
        self.grasp, self.observation, self.inputs = None, None, []
        return result

    def grip(self, position, force):
        result = self._request("grip", position=position, force=force, command_id=uuid.uuid4().hex)
        observation = self._observation(result)
        grasp, generation = result.get("grasp_id"), result.get("handover_gen")
        if not isinstance(grasp, str) or not grasp or type(generation) is not int or generation < 0:
            raise EventRejected("BAD_GRASP", "App grasp identity is missing", result)
        self.grasp, self.observation = (grasp, generation), observation
        self.inputs = result.get("inputs", [])
        self.runner.event("initial_grasp", {"observation_ref": observation,
                                           "approved_target_ref": "app-grip:" + grasp}, self.grasp)
        return self.grasp

    def handover(self):
        if self.grasp is None:
            raise ValueError("Confirm the initial app grasp before handing over")
        return self.runner.event("grasp_ready", {"observation_ref": self.observation,
                                                 "inputs": self.inputs}, self.grasp)

    def return_control(self, placement_observation):
        if self.grasp is None:
            raise ValueError("No app grasp to return")
        return self.runner.event("release_requested", {"observation_ref": placement_observation}, self.grasp)
