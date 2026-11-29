"""Shared home targets for the managed demonstration and return-home scenarios."""

from core.launcher.run_state import AUTO_HOME_REACHED, AUTO_OPEN_GRIPPER, AUTO_RETURN_HOME

ARM_HOME_JOINTS = (90.0, 0.0, 90.0, 0.0, -90.0, 0.0)
GRIPPER_HOME_POSITION = 1000
# Joint motion with the existing return-home request's empty param_value.
HOME_POSE = (ARM_HOME_JOINTS, None, 60)


def validate_start_from_current(enabled, require_home, auto_return_home, open_position):
    if type(enabled) is not bool:
        raise ValueError("start_from_current must be a boolean")
    if enabled and (require_home or auto_return_home or open_position != GRIPPER_HOME_POSITION):
        raise ValueError("start_from_current requires opening to 1000 and cannot use home-start options")


def connect_for_start(runner, require_home, *, gripper=None, auto_return_home=False, start_from_current=False):
    if start_from_current:
        ready = runner.connect(before_ready=lambda: runner.arm.stationary_readiness(runner._should_abort))
        return ready.get("auto_home_open_force")
    if not require_home:
        runner.connect()
        return
    probe = runner.arm.home_readiness if auto_return_home else runner.arm.verify_home
    ready = runner.connect(before_ready=lambda: probe(runner._should_abort))
    if not auto_return_home:
        return
    open_force = ready.get("auto_home_open_force")
    move_home = ready.get("auto_home_needed") is True
    if open_force is not None:
        runner.change_phase(AUTO_OPEN_GRIPPER)
        gripper.open(GRIPPER_HOME_POSITION, open_force)
    if move_home:
        runner.change_phase(AUTO_RETURN_HOME)
        runner.move("pose:home")
    if open_force is not None or move_home:
        runner.arm.verify_home(runner._should_abort)
        runner.change_phase(AUTO_HOME_REACHED)
