"""Deterministic demonstration: no serial import, connection or physical motion."""

import json

from ag16095 import AG16095, ControlSettings, GripperController, MockRegisters, SlipSample


class DemoClock:
    def __init__(self):
        self.now = 1_000_000_000

    def __call__(self):
        return self.now

    def advance_ms(self, milliseconds):
        self.now += int(milliseconds * 1_000_000)


def main():
    clock = DemoClock()
    registers = MockRegisters(clock=clock)
    engine = GripperController(AG16095(registers, clock=clock),
                               ControlSettings(closing_direction=-1), clock=clock)

    def show(stage, data):
        print(json.dumps({"simulation": True, "stage": stage, "data": data}, ensure_ascii=False))

    try:
        show("initialize_ack", engine.initialize())
        clock.advance_ms(50)
        show("initialized_feedback", engine.poll())
        engine.configure({"force_percent": 30, "correction_step_raw": 5})
        engine.set_mode("auto")
        show("slip_command_ack", engine.on_slip(SlipSample(1, clock(), True)))
        show("before_motion", engine.status())
        clock.advance_ms(30)
        show("after_simulated_motion", engine.poll())
        show("duplicate_ignored", engine.on_slip(SlipSample(1, clock(), True)))
    finally:
        engine.close()


if __name__ == "__main__":
    main()
