"""Replay input owns no serial ports and cannot dispatch recorded commands."""

from __future__ import annotations

import copy
import math
import random
import time
from pathlib import Path

from core.sensor.csv_parser import CsvParser
from core.sensor.line_reader import now_us


class CsvReplaySource:
    def __init__(self, runtime, lines, name, device_key="mcu0"):
        self.runtime, self.lines, self.name = runtime, list(lines), name
        self.device_key = device_key
        self.source = f"sensor:{device_key}"
        self.port = f"replay:{name}"
        self.active = True
        self.parser = CsvParser()
        self._index = self._frames = 0
        self._channels = []
        self._link = None

    def handlers(self):
        # device_key: replay accepts only its own name (connect below), so the GUI connects with it instead of guessing.
        return {"device/ports": lambda body, reply: reply("applied", "", [{"path": self.port, "info": "CSV 재생 (실물 구동 없음)", "device_key": self.device_key}]),
                "device/connect": self.connect, "device/disconnect": self.disconnect}

    def connect(self, body, reply):
        if body.get("role") != "collector" or body.get("port") != self.port or body.get("device_key") != self.device_key:
            return reply("rejected", f"재생에서는 {self.device_key} / {self.port}만 연결 가능")
        self.active = True
        reply("accepted", "재생 연결 요청 접수")
        if self._link:
            self._link["state"] = "connected"
            self.runtime.emit("sensor/link", self.source, copy.deepcopy(self._link), now_us())
        reply("applied", "재생 입력 연결")

    def disconnect(self, body, reply):
        if body.get("device_key") != self.device_key or body.get("role") != "collector":
            return reply("rejected", "재생 장치가 아님")
        self.active = False
        if self._link:
            self._link["state"] = "disconnected"
            self.runtime.emit("sensor/link", self.source, copy.deepcopy(self._link), now_us())
        reply("applied", "재생 입력 연결 해제")

    def tick(self):
        if not self.active:
            return False
        payload = self._next_frame()
        ids = [channel["channel_id"] for channel in payload["channels"]]
        if ids != self._channels or self._link is None:
            self._channels = ids
            self._link = {"state": "connected", "port": self.port, "lost": 0,
                          "invalid_lines": self.parser.invalid_lines, "profile_unknown": False,
                          "channels": ids, "missing_channels": [], "detail": None}
            self.runtime.emit("sensor/link", self.source, copy.deepcopy(self._link), now_us())
        self.runtime.emit("sensor/frame", self.source, payload, now_us(), payload["time_ms"])
        return True

    def _next_frame(self):
        # At most one file pass. Empty/header-only input must not busy-loop.
        for _ in range(len(self.lines) + 1):
            if self._index >= len(self.lines):
                if self._frames == 0:
                    raise ValueError("재생할 유효 프레임이 없음")
                self._index = self._frames = 0
                self.parser = CsvParser()
                self.runtime._sensor_fault(self.source, "재생 반복 시작")
            line = self.lines[self._index]
            self._index += 1
            parsed = self.parser.feed(line)
            if not parsed or parsed[0] != "frame":
                continue
            self._frames += 1
            return parsed[1]
        raise ValueError("재생할 유효 프레임이 없음")


DEMO_HEADER = "time_ms," + ",".join(f"ch{k}_{field}" for k in range(8) for field in ("dx", "dy", "frame_avg", "shutter", "iqa"))


_CYCLE = 200  # demo grasp cycle in samples: idle → grasp ramp → hold → release


def _load(t):
    t %= _CYCLE
    if t < 30 or t >= 185:
        return 0.0
    if t < 45:
        return 5.0 * (t - 30) / 15
    if t < 170:
        return 5.0
    return 5.0 * (185 - t) / 15


def _burst(start, channel):
    """Slip burst started at `start` on this channel (counts, x and y), or None."""
    rng = random.Random(start * 31 + 7)
    if not 50 <= start % _CYCLE < 165 or rng.random() >= 0.03:
        return None
    size, angle = 4 + rng.random() * 5, (rng.random() - 0.5) * 1.2
    if random.Random(start * 31 + channel).random() >= 0.6:
        return None
    return size * math.cos(angle), size * math.sin(angle)


def _demo_row(tick):
    """Integer shear counts shaped like a grasp: sensor noise, load ramp, slip bursts decaying over ~8 samples and rare
    single-sample glitches. Deterministic in `tick`. ponytail: shapes picked by eye, not fitted to sensor logs."""
    values = [str(tick * 10 % (2**32))]  # synthetic MCU time, milliseconds
    load = _load(tick)
    for channel in range(8):
        rng = random.Random(tick * 8 + channel)
        sign, gain = (1 if channel < 4 else -1), 0.7 + 0.6 * random.Random(channel).random()
        jitter = 0.9 if load else 0.5
        dx = sign * load * gain + rng.gauss(0, jitter)
        dy = -0.3 * load * gain + rng.gauss(0, jitter)
        for age in range(8):
            burst = _burst(tick - age, channel)
            if burst:  # only the latest burst: a new slip replaces the decaying one
                dx += sign * burst[0] * gain * 0.65 ** age
                dy += burst[1] * gain * 0.65 ** age
                break
        if rng.random() < 0.004:
            dx += rng.choice((-1, 1)) * (6 + rng.random() * 6)
        values.extend([str(round(dx)), str(round(dy)), "130", "30", "70"])
    return ",".join(values)


def demo_lines():
    """Finite CSV fixture; actual demo input is the continuous source below."""
    return [DEMO_HEADER, *(_demo_row(tick) for tick in range(1000))]


class DemoSource(CsvReplaySource):
    """Generate each mock sample once; no file rewind or artificial sensor fault."""
    def __init__(self, runtime, name="demo.csv"):
        super().__init__(runtime, [], name, "demo")
        self.parser.feed(DEMO_HEADER)
        self._sample = 0

    def _next_frame(self):
        payload = self.parser.feed(_demo_row(self._sample))[1]
        self._sample += 1
        return payload


class CsvPort:
    """CSV 파일을 hz 줄/초로 내보내는 모의 시리얼 포트(-289). 끝나면 헤더부터 다시 보낸다. read(n)만 있으면 수신기가 쓴다."""

    def __init__(self, path: Path, hz: float) -> None:
        if not math.isfinite(hz) or not 0 < hz <= 10000:
            raise ValueError("Mock input hz must be between 0 and 10000")
        self._lines = [f"{line}\n".encode() for line in path.read_text(encoding="utf-8").splitlines()]
        if not self._lines:
            raise OSError(f"빈 CSV: {path}")
        self._period, self._i, self._next = 1 / hz, 0, time.monotonic()

    def read(self, n: int) -> bytes:
        now = time.monotonic()
        if now < self._next:
            time.sleep(min(self._next - now, 0.05))  # 실물 포트의 읽기 타임아웃처럼 빈 값을 돌려준다
            return b""
        line = self._lines[self._i % len(self._lines)]
        self._i += 1
        self._next = max(self._next + self._period, now - 1)  # 늦어도 1초 넘게 몰아서 보내지 않는다
        return line

    def close(self) -> None:
        pass


def mock_ports(paths: list[Path], hz: float) -> dict:
    """CSV-only mock inputs; neither opener can reach a physical serial port."""
    ports = {f"mock:{p.name}": p for p in paths}
    if len(ports) != len(paths):
        raise SystemExit("--mock-ports 파일 이름이 겹침")
    for p in paths:
        if not p.is_file():
            raise SystemExit(f"모의 포트 파일이 없음: {p}")

    def opener(port: str) -> CsvPort:
        if port not in ports:
            raise OSError(f"없는 모의 포트: {port}")
        return CsvPort(ports[port], hz)

    def motion_opener(port: str):
        # Motion setup writes START/HEADER/STOP. CSV fixtures cannot model it,
        # and the default Motion opener must never survive mock composition.
        raise OSError("CSV 모의 포트에서는 Motion 입력을 지원하지 않음")

    listing = [{"path": name, "info": "CSV 모의 포트"} for name in ports]
    return {"ports": lambda: listing, "opener": opener, "motion_opener": motion_opener}
