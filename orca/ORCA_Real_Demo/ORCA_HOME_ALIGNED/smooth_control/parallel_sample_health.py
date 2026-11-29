"""Experimental joined full-fresh health; existing transport and every guard retained."""

import contextlib
import hashlib
import inspect
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


MODE_REFRESH_S = .080


class SplitFingerHealthRead:
    """Read live RAM every cycle and reuse torque-locked mode for short intervals."""

    def __init__(self, original, make_reader):
        self.port = original.port
        self.ids = tuple(sorted(original.ids))
        self.mode = make_reader(self.port, original.packet, 10, 2)
        self.ram = make_reader(self.port, original.packet, 60, 87)
        self.valid = False
        self.mode_started = None
        for reader in (self.mode, self.ram):
            for mid in self.ids:
                if not reader.addParam(mid):
                    raise ValueError(f"ID{mid}: compact health reader registration failed")

    def _read(self, reader):
        sdk = self.port.sdk
        result = reader.txRxPacket()
        if result == sdk.COMM_SUCCESS:
            for mid in self.ids:
                child = reader.children[sdk.routes[mid]]
                if len(child.data_dict[mid]) != reader.length:
                    self.port.abort(f"ID{mid}: incomplete compact health block at {reader.address}")
        return result

    def txRxPacket(self):
        sdk = self.port.sdk
        with sdk._read_gate:
            mode_started = self.mode_started if self.valid else None
            self.valid = False
            now = sdk.clock()
            refreshed = mode_started is None or now - mode_started >= MODE_REFRESH_S
            if refreshed:
                mode_started = now
                result = self._read(self.mode)
                if result != sdk.COMM_SUCCESS:
                    return result
            result = self._read(self.ram)
            if result != sdk.COMM_SUCCESS:
                return result
            # Startup torque-on could hide an intervening reboot from the live torque bit.
            can_reuse = all(self.ram.getData(mid, 64, 1) == 1 and (self.ram.getData(mid, 60, 1) & 1) == 0
                            for mid in self.ids)
            if not refreshed and (not can_reuse or sdk.clock() - mode_started >= MODE_REFRESH_S):
                mode_started = sdk.clock()
                result = self._read(self.mode)
                if result != sdk.COMM_SUCCESS:
                    return result
            self.mode_started = mode_started if can_reuse else None
            self.valid = True
            return sdk.COMM_SUCCESS

    def isAvailable(self, mid, address, size):
        reader = self.mode if address < 60 else self.ram
        return self.valid and reader.isAvailable(mid, address, size)

    def getData(self, mid, address, size):
        if not self.isAvailable(mid, address, size):
            self.port.abort(f"ID{mid}: unavailable compact health field at {address}")
        reader = self.mode if address < 60 else self.ram
        return reader.getData(mid, address, size)


def use_split_finger_health(fingers):
    from dual_finger_parallel_bus import ParallelDualSyncRead

    fingers.reader = SplitFingerHealthRead(fingers.reader, ParallelDualSyncRead)


def parallel_sample_health(session, pool, runtime_module):
    """Owner runs original finger health; one persistent worker runs original wrist health.

    The owner always joins the wrist before propagating any error to the existing
    retry/cleanup policy. A fatal non-RX error must dominate a transient RX error.
    """
    future = pool.submit(session.wrist.health, 1)
    errors, positions, wrist = [], None, None
    try:
        positions = session.fingers.health(1)
        for row in session.fingers.last_snapshot["motors"]:
            mid = row["motor_id"]
            for name, address, size, bits in (
                ("present_velocity_raw", 128, 4, 32),
                ("present_pwm_raw", 124, 2, 16),
                ("velocity_trajectory_raw", 136, 4, 32),
                ("position_trajectory_raw", 140, 4, 32),
            ):
                row[name] = runtime_module.hold.base.signed(session.fingers.reader.getData(mid, address, size), bits)
    except BaseException as exc:
        errors.append(exc)
    finally:
        while True:
            try:
                wrist = future.result()
                break
            except BaseException as exc:
                errors.append(exc)
                if future.done():
                    break
    if errors:
        fatal = [error for error in errors if not isinstance(error, runtime_module.TransientReadError)]
        if fatal:
            raise fatal[0]
        raise runtime_module.TransientReadError("; ".join(str(error) for error in errors)) from errors[0]
    positions[1] = wrist["present_position_raw"]
    runtime_module.validate_pose({str(key): value for key, value in positions.items()}, session.bounds)
    event = dict(
        monotonic_s=time.monotonic(),
        phase=session.phase,
        pose=session.last_pose,
        fingers=session.fingers.last_snapshot,
        wrist=wrist,
    )
    return positions, event


@contextlib.contextmanager
def joined_full_health(runtime_module):
    """Root-only experimental process patch; no source/controller files changed."""
    original = runtime_module.HandSession._sample_health
    audit = dict(
        original_runtime_path=runtime_module.__file__,
        original_runtime_sha256=hashlib.sha256(Path(runtime_module.__file__).read_bytes()).hexdigest(),
        original_method_sha256=hashlib.sha256(inspect.getsource(original).encode()).hexdigest(),
        experimental_helper_sha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        strategy="owner original fingers.health plus one persistent original wrist.health worker, always joined",
        guards_and_full_register_cohorts_unchanged=True,
        source_file_edits=False,
    )
    with ThreadPoolExecutor(max_workers=1, thread_name_prefix="wrist-full-health") as pool:

        def sample(session):
            return parallel_sample_health(session, pool, runtime_module)

        runtime_module.HandSession._sample_health = sample
        try:
            yield audit
        finally:
            runtime_module.HandSession._sample_health = original
            audit["method_restored"] = runtime_module.HandSession._sample_health is original
            audit["original_runtime_bytes_unchanged"] = (
                hashlib.sha256(Path(runtime_module.__file__).read_bytes()).hexdigest()
                == audit["original_runtime_sha256"]
            )
