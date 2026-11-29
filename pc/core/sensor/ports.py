"""시리얼 포트 목록과 센서 보드 식별 (S15P31C105-74).

코어가 포트를 열고 GUI는 사용자가 고른 포트로 연결을 요청한다(GUI 연동 설계 1절). 여기서는 자동으로 연결하지 않는다.
"""

from __future__ import annotations

import hashlib
import time

from .csv_parser import CsvParser
from .line_reader import SerialLineReader

ARDUINO_VID = 0x2341
# Arduino SAMD 1.8.14 boards.txt의 Nano 33 IoT 값. 0x8057(스케치 실행)은 10/30 실물에서 관찰, 0x0057(부트로더)은 실물 미확인
NANO_33_IOT_PIDS = (0x8057, 0x0057)


def usb_physical_identity(vid, pid, serial):
    """Return the same board identity even when its runtime port changes."""
    if (type(vid) is not int or not 1 <= vid <= 0xFFFF or type(pid) is not int or not 0 <= pid <= 0xFFFF
            or not isinstance(serial, str) or not 1 <= len(serial) <= 255
            or serial != serial.strip() or not serial.isprintable()):
        return None
    digest = hashlib.sha256(serial.encode("utf-8")).hexdigest()
    return f"usb:{vid:04x}:{pid:04x}:{digest}"


def list_ports(comports=None) -> list[dict]:
    """연결된 시리얼 포트 목록. 센서 보드 후보(Nano 33 IoT)를 앞에 둔다.

    `path`·`info`는 GUI의 `device/ports` 응답 형식(PortInfo)과 같다. 후보 표시는 USB 정보로만 정하며 실물 동일성을 보장하지 않는다.
    """
    if comports is None:
        try:
            from serial.tools.list_ports import comports
        except ImportError as exc:
            raise RuntimeError("포트 목록에는 pyserial이 필요하다") from exc
    ports = []
    for p in comports():
        sensor = p.vid == ARDUINO_VID and p.pid in NANO_33_IOT_PIDS
        usb = f" [{p.vid:04X}:{p.pid:04X}{f' SN {p.serial_number}' if p.serial_number else ''}]" if p.vid is not None else ""
        ports.append({
            "path": p.device,
            "info": f"{'Arduino Nano 33 IoT' if sensor else p.description}{usb}",
            "vid": p.vid,
            "pid": p.pid,
            "serial_number": p.serial_number,
            "location": getattr(p, "location", None),
            "sensor_candidate": sensor,
        })
    return sorted(ports, key=lambda p: (not p["sensor_candidate"], p["path"]))


def probe_profile(conn, timeout_s: float = 3.0) -> CsvParser | None:
    """열어 둔 포트에서 헤더를 기다려 전송 프로필(`csv`·`csv_v2`)과 채널을 판별한다.

    시간 안에 알아볼 수 있는 헤더가 오지 않으면 None(`profile_unknown`). 열 수로 프로필을 추정하지 않는다.
    """
    reader = SerialLineReader(conn)
    parser = CsvParser()
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        reader.poll()
        for _, line in reader.drain():
            parser.feed(line)
            if parser.profile:
                return parser
    return None
