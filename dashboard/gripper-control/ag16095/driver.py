"""DH AG series Modbus RTU V2.6 registers, narrowed to AG-160-95."""

from dataclasses import dataclass
from enum import IntEnum
from time import monotonic_ns
from typing import Callable

from .model import integer
from .transport import RegisterClient, RequestExpired, TransportError

INIT_COMMAND = 0x0100
FORCE_COMMAND = 0x0101
POSITION_COMMAND = 0x0103
INIT_FEEDBACK = 0x0200
GRIP_FEEDBACK = 0x0201
POSITION_FEEDBACK = 0x0202


class InitState(IntEnum):
    NOT_INITIALIZED = 0
    READY = 1
    INITIALIZING = 2


class GripState(IntEnum):
    MOVING = 0
    AT_POSITION = 1
    HOLDING = 2
    DROPPED = 3


@dataclass(frozen=True)
class Feedback:
    initialization: InitState
    grip: GripState
    position_raw: int
    observed_ns: int


class MoveNotSent(RequestExpired):
    """Position was not sent; a preceding force write may have been acknowledged."""

    def __init__(self, reason: str, force_applied: bool):
        super().__init__(reason)
        self.force_applied = force_applied


class AG16095:
    """No port discovery, automatic homing, flash write, speed or invented stop register."""

    def __init__(self, registers: RegisterClient, clock=monotonic_ns):
        self.registers = registers
        self.clock = clock
        self.simulated = isinstance(registers, MockRegisters)
        self._force_percent = None

    def initialize(self) -> None:
        # Value 1 uses the stored stroke. A5 full homing is intentionally not exposed.
        self._force_percent = None
        self.registers.write_register(INIT_COMMAND, 1)

    def read_feedback(self) -> Feedback:
        values = self.registers.read_registers(INIT_FEEDBACK, 3)
        try:
            if len(values) != 3:
                raise ValueError("expected three feedback registers")
            initialization = InitState(integer(values[0], "initialization", 0, 2))
            grip = GripState(integer(values[1], "grip_state", 0, 3))
            position = integer(values[2], "position_raw", 0, 1000)
        except (TypeError, ValueError) as exc:
            raise TransportError(f"invalid AG-160-95 feedback: {exc}") from exc
        return Feedback(initialization, grip, position, self.clock())

    def move_raw(self, position_raw: int, force_percent: int, *,
                 before_send: Callable[[], None] | None = None) -> None:
        integer(position_raw, "position_raw", 0, 1000)
        integer(force_percent, "force_percent", 20, 100)
        options = {"before_send": before_send} if before_send is not None else {}
        force_applied = False
        try:
            if force_percent != self._force_percent:
                self.registers.write_register(FORCE_COMMAND, force_percent, **options)
                self._force_percent = force_percent
                force_applied = True
            self.registers.write_register(POSITION_COMMAND, position_raw, **options)
        except RequestExpired as exc:
            raise MoveNotSent(str(exc), force_applied) from exc

    def close(self) -> None:
        self.registers.close()


class MockRegisters:
    """Synthetic device. ACK is immediate; position changes only after simulated time."""

    def __init__(self, clock=monotonic_ns, movement_ms=30.0, initialization_ms=50.0):
        self.clock = clock
        self.movement_ns = int(movement_ms * 1_000_000)
        self.initialization_ns = int(initialization_ms * 1_000_000)
        self.position = 800
        self.force = 20
        self.initialization = InitState.NOT_INITIALIZED
        self.grip = GripState.AT_POSITION
        self.target = self.position
        self.due_ns = 0
        self.connected = True
        self.writes: list[tuple[int, int]] = []

    def _check(self):
        if not self.connected:
            raise TransportError("mock disconnected")
        if self.due_ns and self.clock() >= self.due_ns:
            self.due_ns = 0
            if self.initialization == InitState.INITIALIZING:
                self.initialization = InitState.READY
            else:
                self.position = self.target
                self.grip = GripState.AT_POSITION

    def write_register(self, address: int, value: int, *,
                       before_send: Callable[[], None] | None = None) -> None:
        self._check()
        if before_send is not None:
            before_send()
        if address == INIT_COMMAND and value == 1:
            self.initialization = InitState.INITIALIZING
            self.due_ns = self.clock() + self.initialization_ns
        elif address == FORCE_COMMAND:
            self.force = integer(value, "force_percent", 20, 100)
        elif address == POSITION_COMMAND:
            if self.initialization != InitState.READY:
                raise TransportError("mock not initialized")
            self.target = integer(value, "position_raw", 0, 1000)
            self.grip = GripState.MOVING
            self.due_ns = self.clock() + self.movement_ns
        else:
            raise ValueError("unsupported mock register/value")
        self.writes.append((address, value))

    def read_registers(self, address: int, count: int) -> list[int]:
        self._check()
        if address != INIT_FEEDBACK or count != 3:
            raise ValueError("mock supports one three-register feedback snapshot")
        return [int(self.initialization), int(self.grip), self.position]

    def close(self) -> None:
        self.connected = False
