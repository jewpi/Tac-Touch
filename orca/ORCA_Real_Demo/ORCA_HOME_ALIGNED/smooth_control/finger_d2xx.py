"""Select finger D2XX transports using explicitly configured adapter identities."""

from __future__ import annotations

import contextlib
import hashlib
from pathlib import Path

import d2xx_port as transport
from ftdi_latency import adapter_configs

TRANSPORT_SHA256 = "8bde4674256dc0c45ac47537615c35aef106f2b259166390969b0a4608de4f42"


def identity_map(settings, inventory):
    """Resolve configured devices and reject ambiguous assignments."""
    configs = adapter_configs(settings, ("finger_primary", "finger_secondary"))
    result = {}
    for config in configs.values():
        matches = [port for port in inventory if port.serial_number == config["vcp_serial"]]
        if len(matches) != 1 or not matches[0].device or matches[0].device in result:
            raise ValueError("Need two distinct configured finger VCP identities")
        result[matches[0].device] = config
    return result


@contextlib.contextmanager
def finger_backend(sdk, settings, *, inventory_function=None, driver_factory=transport.D2XXDriver):
    """Install a temporary SDK factory without opening handles at context entry."""
    if hashlib.sha256(Path(transport.__file__).read_bytes()).hexdigest() != TRANSPORT_SHA256:
        raise ValueError("Packaged D2XX byte implementation changed")
    if inventory_function is None:
        from serial.tools import list_ports

        inventory_function = list_ports.comports
    identities = identity_map(settings, inventory_function())
    original = sdk.PortHandler
    ports = []

    def factory(name):
        if identity_map(settings, inventory_function()) != identities:
            raise ValueError("Configured finger inventory changed")
        if name not in identities:
            return original(name)
        port = transport.D2XXPortHandler(name, identities[name], driver_factory)
        ports.append(port)
        return port

    sdk.PortHandler = factory
    try:
        yield dict(ports=ports, SDK_parser_unchanged=True,
                   existing_byte_implementation_sha256=TRANSPORT_SHA256,
                   serial_global_mutation=False)
    finally:
        sdk.PortHandler = original
        errors = []
        for port in ports:
            if port.ser is not None and port.ser.is_open:
                try:
                    port.closePort()
                except Exception as exc:
                    errors.append(str(exc))
        if errors:
            raise RuntimeError("Could not close every finger D2XX handle: " + "; ".join(errors))


def self_check():
    """Check factory scope using synthetic identities and no adapter handles."""
    from types import SimpleNamespace

    roles = ("finger_primary", "finger_secondary")
    configs = {
        role: dict(
            logical_port=role,
            serial=f"mock-d2xx-{role}",
            vcp_serial=f"mock-vcp-{role}",
            baudrate=9600,
            latency_ms=16,
            read_timeout_ms=20,
            write_timeout_ms=20,
            drain_timeout_ms=20,
        )
        for role in roles
    }
    settings = dict(
        d2xx_adapters=configs,
        bus_routing={role: dict(adapter_serial=config["vcp_serial"]) for role, config in configs.items()},
    )
    inventory = [
        SimpleNamespace(serial_number=config["vcp_serial"], device=f"fake-{role}")
        for role, config in configs.items()
    ]

    def original(name):
        return ("unchanged", name)

    def forbidden_driver():
        raise AssertionError("The SDK factory must not open a driver")

    sdk = SimpleNamespace(PortHandler=original)
    with finger_backend(sdk, settings, inventory_function=lambda: inventory, driver_factory=forbidden_driver):
        first = sdk.PortHandler(inventory[0].device)
        second = sdk.PortHandler(inventory[1].device)
        assert first.config["serial"] == configs[roles[0]]["serial"]
        assert second.config["serial"] == configs[roles[1]]["serial"]
        assert first.ser is None and second.ser is None
        assert sdk.PortHandler("unrelated") == ("unchanged", "unrelated")
    assert sdk.PortHandler is original
    return {"synthetic_identity_check": True, "actual_handles_opened": 0}
