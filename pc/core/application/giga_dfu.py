"""Find the selected GIGA's DFU identity on the Linux USB bus."""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path

from core.sensor.ports import ARDUINO_VID

GIGA_DFU_PID = 0x0366
GIGA_CM7_ADDRESS = 0x08040000
USB_DEVICES = Path("/sys/bus/usb/devices")
_LOCATION = re.compile(r"[1-9][0-9]*-[1-9][0-9]*(?:\.[1-9][0-9]*)*")
_SERIAL = re.compile(r"[0-9A-F]{24}")


@dataclass(frozen=True)
class GigaDfuTarget:
    location: str
    device_number: int
    serial_number: str


def find_giga_dfu(location: str, *, root: Path = USB_DEVICES) -> GigaDfuTarget | None:
    if not _LOCATION.fullmatch(location):
        return None
    device = root / location
    try:
        device_number = int((device / "devnum").read_text(encoding="ascii"))
        vendor = int((device / "idVendor").read_text(encoding="ascii"), 16)
        product = int((device / "idProduct").read_text(encoding="ascii"), 16)
        if (vendor, product) != (ARDUINO_VID, GIGA_DFU_PID):
            return None
        serial_number = (device / "serial").read_text(encoding="ascii").strip()
        if not (1 <= device_number <= 127 and _SERIAL.fullmatch(serial_number)):
            return None
        # Refuse a mixed snapshot if the endpoint re-enumerated while we read it.
        if int((device / "devnum").read_text(encoding="ascii")) != device_number:
            return None
    except (OSError, ValueError):
        return None
    return GigaDfuTarget(location, device_number, serial_number)
