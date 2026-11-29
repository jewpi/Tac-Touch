"""USB identity and Motion recovery use only an injected inventory and fake ports."""

import os
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from core.application.devices import Devices
from .test_motion_connection import FakeMotionSerial
from .test_motion_v1 import HEADER, IDENTITY, REQUEST


def port_row(path, serial="sensor-fixture"):
    return {"path": str(path), "vid": 0x2341, "pid": 0x8057, "serial_number": serial}


class MotionDeviceIdentityTest(unittest.TestCase):
    def setUp(self):
        self.inventory = []
        self.opened = []

    def open_motion(self, port):
        serial = FakeMotionSerial([IDENTITY, HEADER])
        self.opened.append((port, serial))
        return serial

    def devices(self, **options):
        devices = Devices(lambda *args: None, motion_opener=self.open_motion, **options)
        self.addCleanup(devices.close)
        return devices

    def connect(self, devices, port, key="sensor0"):
        replies = []
        devices.connect({"role": "collector", "port": str(port), "device_key": key, "input_format": "motion"},
                        lambda status, *_: replies.append(status))
        return replies[-1]

    def wait_header(self, connection):
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            connection.poll()
            if connection.full_header_ready:
                return
            time.sleep(0.001)
        self.fail("Motion v1 header was not accepted")

    def test_stable_id_follows_inventory_move_and_refuses_conflicting_endpoints(self):
        devices = self.devices(ports=lambda: self.inventory, live_full_enabled=True)
        self.inventory[:] = [port_row("first-port")]
        identity = devices.physical_identity("first-port")
        self.assertIsNotNone(identity)
        self.assertEqual(self.connect(devices, "first-port"), "applied")
        connection = devices.connections["sensor0"]
        self.assertEqual(connection.physical_id, identity)
        old_connection = connection.connection_id

        self.inventory.append(port_row("second-port"))
        self.assertIsNone(devices.physical_identity("first-port"))
        self.assertIsNone(devices.physical_identity("second-port"))

        self.inventory[:] = [port_row("second-port")]
        self.assertEqual(devices.physical_identity("second-port"), identity)
        self.assertEqual(self.connect(devices, "second-port", "sensor1"), "rejected")
        self.assertEqual(len(self.opened), 1)
        self.assertEqual(self.connect(devices, "second-port"), "applied")
        self.assertEqual(connection.physical_id, identity)
        self.assertNotEqual(connection.connection_id, old_connection)

        self.inventory[:] = [port_row("second-port", "replacement")]
        self.assertNotEqual(devices.physical_identity("second-port"), connection.physical_id)

    @unittest.skipUnless(os.name == "posix", "serial device aliases use POSIX symlinks")
    def test_port_alias_cannot_open_same_physical_endpoint_twice(self):
        devices = self.devices(ports=lambda: self.inventory, live_full_enabled=True)
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "fixture-tty"
            target.touch()
            alias = Path(directory) / "fixture-by-id"
            alias.symlink_to(target)
            self.inventory[:] = [port_row(target), port_row(alias)]
            self.assertIsNotNone(devices.physical_identity(str(target)))
            self.assertEqual(devices.physical_identity(str(alias)), devices.physical_identity(str(target)))
            self.assertEqual(self.connect(devices, alias), "applied")
            self.assertEqual(self.connect(devices, target, "sensor1"), "rejected")
            self.assertEqual(len(self.opened), 1)

    def test_injected_openers_do_not_use_default_hardware_inventory(self):
        comports = Mock(side_effect=AssertionError("must not enumerate real serial ports"))
        with patch.dict(sys.modules, {"serial.tools.list_ports": SimpleNamespace(comports=comports)}):
            live = self.devices(live_full_enabled=True)
            self.assertEqual(self.connect(live, "fixture-live"), "applied")
            connection = live.connections["sensor0"]
            self.wait_header(connection)
            self.assertIsNone(connection.physical_id)
            self.assertFalse(connection.full_ready)
            with self.assertRaisesRegex(ValueError, "transmission disabled"):
                connection.request_full(REQUEST)
            mock = self.devices(mock_full_enabled=True)
            self.assertEqual(self.connect(mock, "fixture-mock"), "applied")
            connection = mock.connections["sensor0"]
            self.wait_header(connection)
            self.assertEqual(connection.physical_id, mock.physical_identity("fixture-mock"))
            self.assertTrue(connection.full_ready)
            comports.assert_not_called()

    def test_power_cycle_confirmation_requires_new_v1_connection_after_fault(self):
        self.inventory[:] = [port_row("first-port")]
        devices = self.devices(ports=lambda: self.inventory, live_full_enabled=True)
        self.assertEqual(self.connect(devices, "first-port"), "applied")
        connection = devices.connections["sensor0"]
        self.wait_header(connection)
        connection.request_full(REQUEST)
        self.assertFalse(connection.confirm_power_cycle())
        connection.full.fault("simulated disconnect after request")
        self.assertTrue(connection.full_header_ready)
        self.assertFalse(connection.full_ready)
        self.assertFalse(connection.confirm_power_cycle())
        old_connection = connection.connection_id

        self.inventory[:] = [port_row("second-port")]
        self.assertEqual(self.connect(devices, "second-port"), "applied")
        self.assertNotEqual(connection.connection_id, old_connection)
        self.assertFalse(connection.confirm_power_cycle())
        self.wait_header(connection)
        self.assertFalse(connection.full_ready)
        self.assertTrue(connection.confirm_power_cycle())
        self.assertTrue(connection.full_ready)
        self.assertEqual(self.opened[-1][1].writes, [b"\nSTART\nHEADER\n"])
