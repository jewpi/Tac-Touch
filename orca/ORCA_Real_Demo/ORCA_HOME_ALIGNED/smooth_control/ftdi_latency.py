"""Inspect explicitly configured FTDI adapters or update wrist USB latency.

The CLI requires a fresh torque-off proof for updates. Importing opens no adapter.
"""

import argparse
import ctypes as ct
import hashlib
import json
import sys
from datetime import UTC, datetime
from pathlib import Path

DLL = Path("C:/Windows/System32/ftd2xx.dll")


ADAPTER_ROLES = ("wrist", "finger_primary", "finger_secondary")


def adapter_config(settings, role):
    """Read the explicitly configured USB identity and link settings."""
    try:
        config = settings["d2xx_adapters"][role]
        logical = config["logical_port"]
        serial = config["serial"]
        vcp_serial = config["vcp_serial"]
        routed_serial = settings["bus_routing"][logical]["adapter_serial"]
    except (KeyError, TypeError) as exc:
        raise ValueError(f"Missing explicit D2XX adapter settings for {role}") from exc
    if not all(isinstance(value, str) and value and value.strip() == value
               for value in (logical, serial, vcp_serial)) or vcp_serial != routed_serial:
        raise ValueError(f"Invalid D2XX/VCP identity or routing for {role}")
    limits = {
        "baudrate": 0xFFFFFFFF,
        "latency_ms": 255,
        "read_timeout_ms": 0xFFFFFFFF,
        "write_timeout_ms": 0xFFFFFFFF,
        "drain_timeout_ms": 0xFFFFFFFF,
    }
    for name, maximum in limits.items():
        value = config.get(name)
        if type(value) is not int or not 1 <= value <= maximum:
            raise ValueError(f"Missing or invalid D2XX {name} for {role}")
    return dict(config)


def adapter_configs(settings, roles=ADAPTER_ROLES):
    configs = {role: adapter_config(settings, role) for role in roles}
    for key in ("logical_port", "serial", "vcp_serial"):
        if len({config[key] for config in configs.values()}) != len(configs):
            raise ValueError(f"D2XX adapters must have unique {key} values")
    return configs


class D2XX:
    def __init__(self):
        self.dll = ct.WinDLL(str(DLL))
        signatures = {
            "FT_CreateDeviceInfoList": ([ct.POINTER(ct.c_uint32)],),
            "FT_GetDeviceInfoDetail": (
                [
                    ct.c_uint32,
                    ct.POINTER(ct.c_uint32),
                    ct.POINTER(ct.c_uint32),
                    ct.POINTER(ct.c_uint32),
                    ct.POINTER(ct.c_uint32),
                    ct.c_void_p,
                    ct.c_void_p,
                    ct.POINTER(ct.c_void_p),
                ],
            ),
            "FT_OpenEx": ([ct.c_void_p, ct.c_uint32, ct.POINTER(ct.c_void_p)],),
            "FT_GetComPortNumber": ([ct.c_void_p, ct.POINTER(ct.c_int32)],),
            "FT_GetLatencyTimer": ([ct.c_void_p, ct.POINTER(ct.c_ubyte)],),
            "FT_SetLatencyTimer": ([ct.c_void_p, ct.c_ubyte],),
            "FT_Close": ([ct.c_void_p],),
        }
        for name, (args,) in signatures.items():
            function = getattr(self.dll, name)
            function.argtypes, function.restype = args, ct.c_uint32

    @staticmethod
    def check(status, operation):
        if status:
            raise RuntimeError(f"{operation}: FT_STATUS={status}")

    def enumerate(self):
        count = ct.c_uint32()
        self.check(self.dll.FT_CreateDeviceInfoList(ct.byref(count)), "enumerate")
        devices = []
        for index in range(count.value):
            flags, kind, ident, location = (ct.c_uint32() for _ in range(4))
            serial, description, handle = ct.create_string_buffer(16), ct.create_string_buffer(64), ct.c_void_p()
            self.check(
                self.dll.FT_GetDeviceInfoDetail(
                    index,
                    ct.byref(flags),
                    ct.byref(kind),
                    ct.byref(ident),
                    ct.byref(location),
                    serial,
                    description,
                    ct.byref(handle),
                ),
                "device info",
            )
            devices.append(dict(serial=serial.value.decode("ascii"), flags=flags.value, device_type=kind.value))
        return devices

    def open(self, serial):
        handle = ct.c_void_p()
        self.check(self.dll.FT_OpenEx(ct.c_char_p(serial.encode("ascii")), 1, ct.byref(handle)), "open by serial")
        return handle

    def port(self, handle):
        number = ct.c_int32()
        self.check(self.dll.FT_GetComPortNumber(handle, ct.byref(number)), "get VCP binding")
        return f"COM{number.value}"

    def latency(self, handle):
        value = ct.c_ubyte()
        self.check(self.dll.FT_GetLatencyTimer(handle, ct.byref(value)), "get latency")
        return value.value

    def set_latency(self, handle, value):
        self.check(self.dll.FT_SetLatencyTimer(handle, value), "set latency")

    def close(self, handle):
        self.check(self.dll.FT_Close(handle), "close")


def validate_off_proof(path, now=None):
    raw = Path(path).read_bytes()
    proof = json.loads(raw)
    motors = proof.get("motors", [])
    if not proof.get("all17_off_confirmed") or {m["motor_id"] for m in motors} != set(range(1, 18)):
        raise ValueError("Need an explicit complete all17-OFF read-only proof")
    if len(motors) != 17 or any(m["torque_enable"] != 0 for m in motors):
        raise ValueError("All17 must be observed torque OFF")
    created = datetime.fromisoformat(proof["created_utc"].replace("Z", "+00:00"))
    age = ((now or datetime.now(UTC)) - created).total_seconds()
    if not -2 <= age <= 60:
        raise ValueError("All17-OFF proof must be no older than60seconds")
    return dict(sha256=hashlib.sha256(raw).hexdigest(), age_s=age)


def run(driver, settings, inventory, output, target_ms=None, off_proof=None):
    if output.exists():
        raise FileExistsError("Preserve each latency inspection/change in a new output file")
    if target_ms is not None and (type(target_ms) is not int or not 1 <= target_ms <= 255):
        raise ValueError("Latency must be1..255ms")
    proof = validate_off_proof(off_proof) if target_ms is not None else None
    configs = adapter_configs(settings)
    discovered = driver.enumerate()
    chosen = {}
    physical_ports = set()
    for role, config in configs.items():
        matches = [device for device in discovered if device["serial"] == config["serial"]]
        if len(matches) != 1 or matches[0]["device_type"] != 8 or matches[0]["flags"] & 1:
            raise ValueError(f"Configured adapter missing, ambiguous, wrong type, or already open: {role}")
        physical = inventory.get(config["vcp_serial"])
        if not physical or physical in physical_ports:
            raise ValueError(f"Configured VCP adapter missing or ambiguous: {role}")
        physical_ports.add(physical)
        chosen[role] = matches[0]
    output.parent.mkdir(parents=True, exist_ok=True)
    report = dict(
        started_utc=datetime.now(UTC).isoformat(),
        dll=str(DLL),
        mode="inspect" if target_ms is None else "wrist-only-set",
        requested_wrist_ms=target_ms,
        all17_off_proof=proof,
        devices={},
        motor_register_writes=0,
        registry_edits=0,
        driver_install_or_restart=False,
        status="starting",
        close_errors=[],
    )
    handles, changed = {}, False
    try:
        for logical, device in chosen.items():
            handle = handles[logical] = driver.open(device["serial"])
            actual_port = driver.port(handle)
            if actual_port != inventory[configs[logical]["vcp_serial"]]:
                raise ValueError("D2XX/VCP serial-to-port binding differs")
            report["devices"][logical] = dict(original_latency_ms=driver.latency(handle))
        report["status"] = "original_values_saved"
        output.write_text(json.dumps(report, indent=2) + "\n")
        if target_ms is not None:
            changed = True
            driver.set_latency(handles["wrist"], target_ms)
            if driver.latency(handles["wrist"]) != target_ms:
                raise RuntimeError("Wrist latency readback differs; restoring original")
        for logical, handle in handles.items():
            actual = driver.latency(handle)
            report["devices"][logical]["final_latency_ms"] = actual
            expected = (
                target_ms
                if logical == "wrist" and target_ms is not None
                else report["devices"][logical]["original_latency_ms"]
            )
            if actual != expected:
                raise RuntimeError("An unrelated adapter changed or latency readback differs")
        report["status"] = "verified"
    except BaseException as exc:
        report["status"], report["error"] = "failed", f"{type(exc).__name__}: {exc}"
        if changed:
            try:
                original = report["devices"]["wrist"]["original_latency_ms"]
                driver.set_latency(handles["wrist"], original)
                report["rollback_wrist_latency_ms"] = driver.latency(handles["wrist"])
            except BaseException as rollback:
                report["rollback_error"] = str(rollback)
    finally:
        for logical, handle in handles.items():
            try:
                driver.close(handle)
            except BaseException as exc:
                report["close_errors"].append(dict(logical=logical, error=str(exc)))
        if report["close_errors"]:
            report["status"] = "failed"
        report["finished_utc"] = datetime.now(UTC).isoformat()
        output.write_text(json.dumps(report, indent=2) + "\n")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--wrist-ms", type=int, help="Set explicit wrist latency in milliseconds. Omit for inspection."
    )
    parser.add_argument("--settings", required=True, type=Path)
    parser.add_argument("--off-proof", type=Path)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    if args.wrist_ms is not None and args.off_proof is None:
        parser.error("A fresh --off-proof is required to change wrist USB latency")
    root = Path(__file__).resolve().parents[1]
    sys.path.insert(0, str(root))
    import control
    from serial.tools import list_ports

    settings = json.loads(args.settings.read_text(encoding="utf-8-sig"))
    adapter_configs(settings)
    inventory = {}
    for port in list_ports.comports():
        if not port.serial_number:
            continue
        if port.serial_number in inventory:
            raise ValueError("Duplicate USB serial in the port inventory")
        inventory[port.serial_number] = port.device
    with control.session_lock():
        result = run(D2XX(), settings, inventory, args.output, args.wrist_ms, args.off_proof)
    print(json.dumps(result, indent=2))
    raise SystemExit(0 if result["status"] == "verified" else 1)
