"""The upload lifecycle uses only synthetic ports, bytes and an uploader double."""

import hashlib
import tempfile
import threading
import time
import unittest
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from core.application.firmware_display_layout import FirmwareDisplayLayout
from core.application.firmware_jobs import RECEPTION_TIMEOUT_S, _bootloader_port, _prepare_giga, _prepare_nano
from core.application.firmware_upload import GIGA_BOARD, GIGA_RUNTIME_PID, FirmwareImage, FirmwareProtocol, FirmwareUploadError
from core.application.giga_dfu import GigaDfuTarget
from core.application.runtime import ApplicationRuntime
from core.gateway.server import DESKTOP_CALLER, DESKTOP_MCP_OPERATE
from core.sensor.motion_parser import EXPECTED_HEADER
from core.tests.test_motion_connection import FakeMotionSerial
from core.tests.test_motion_v1 import HEADER as MOTION_V1_HEADER, IDENTITY as MOTION_V1_IDENTITY, INITIAL as MOTION_V1_SAMPLE

PORT = "/dev/ttyACM2"
BOOT = "/dev/ttyACM3"
RETURN = "/dev/ttyACM4"
GIGA_SERIAL = "0123456789ABCDEF01234567"
LEGACY = b"time_ms,dx,dy,frame_avg,shutter,iqa\n10,1,2,3,4,5\n"
SUSPECT = b"time_ms,dx,dy,frame_avg,shutter,iqa\n10,0,0,0,0,255\n"
NAMED_CSV = (b"time_ms,UR_dx,UR_dy,UR_frame_avg,UR_shutter,UR_iqa,UR_status,"
             b"UL_dx,UL_dy,UL_frame_avg,UL_shutter,UL_iqa,UL_status\n"
             b"10,6,7,8,9,5,1,1,2,3,4,5,1\n")


def port(path, *, location="2-1.3:1.0", serial="nano123", pid=0x8057):
    return {"path": path, "info": "test Arduino", "location": location,
            "serial_number": serial, "vid": 0x2341, "pid": pid}


class FakeSerial:
    def __init__(self, data):
        self.data = data
        self.closed = False

    def read(self, _length):
        data, self.data = self.data, b""
        if not data:
            time.sleep(0.002)
        return data

    def close(self):
        self.closed = True


class FakeUploader:
    reason = ""

    def __init__(self, images):
        self.images = images
        self.calls = []
        self.entered = threading.Event()
        self.proceed = threading.Event()
        self.proceed.set()
        self.finish = lambda: None

    @property
    def ready_images(self):
        return self.images

    def upload(self, image, path, *, stopping):
        self.calls.append((image, path))
        self.entered.set()
        while not self.proceed.wait(timeout=0.01):
            if stopping.is_set():
                raise FirmwareUploadError("앱이 종료 중입니다.")
        self.finish()


class FirmwareLifecycleTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.image_file = self.root / "sensor.bin"
        self.image_file.write_bytes(b"test firmware")
        image = FirmwareImage("nano33iot", "Arduino Nano 33 IoT", "1", "csv", self.image_file,
                              hashlib.sha256(b"test firmware").hexdigest())
        self.uploader = FakeUploader((image,))
        self.uploader.finish = lambda: self.ports.__setitem__(slice(None), [port(RETURN)])
        self.ports = [port(PORT)]
        self.prepared = []
        self.opened = []
        self.events = []
        self.sample = LEGACY
        self.now = 0.0
        self.runtime = ApplicationRuntime(
            self.events.append, data_dir=self.root, ports=lambda: list(self.ports), opener=self.open,
            firmware_uploader=self.uploader, firmware_prepare=self.prepare, firmware_clock=lambda: self.now,
        )
        self.addCleanup(self.runtime.close)
        self.addCleanup(self.uploader.proceed.set)
        self.handlers = self.runtime.handlers()

    def prepare(self, target, ports, stopping):
        self.prepared.append(target.port)
        self.ports[:] = [port(BOOT, pid=0x0057, serial=None, location="2-1.3:2.0")]
        return BOOT

    def open(self, path):
        connection = FakeSerial(self.sample)
        self.opened.append((path, connection))
        return connection

    def call(self, kind, body=None, caller=DESKTOP_CALLER):
        result = []
        self.handlers[kind](body or {}, lambda status, detail="", data=None: result.append((status, detail, data)), caller)
        return result[-1]

    def selection(self):
        row, = self.call("firmware/options")[2]["options"]
        return {"port": row["port"], "target_id": row["target_id"]}

    def poll_until(self, predicate):
        deadline = time.monotonic() + 1
        while time.monotonic() < deadline:
            self.runtime.poll()
            if predicate():
                return
            self.now += 0.2
            time.sleep(0.004)
        self.fail("firmware lifecycle did not reach the expected state")

    def job(self):
        return self.call("firmware/status")[2]

    def test_unregistered_board_uses_transient_probe_and_legacy_csv_counts(self):
        self.assertEqual(self.call("firmware/upload", self.selection())[2]["upload"], "running")
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        self.assertEqual((self.job()["upload"], self.job()["port"]), ("succeeded", RETURN))
        self.assertEqual(self.uploader.calls, [(self.uploader.images[0], BOOT)])
        self.assertTrue(self.opened[-1][1].closed)
        self.assertFalse(self.runtime.devices.connections)
        self.assertFalse(any(event["topic"] == "sensor/frame" for event in self.events))
        self.assertEqual(self.job()["channel_reception"], [{"channel_id": 0, "state": "valid"}])
        self.assertIsNone(self.job()["display_layout"])

    def test_view_rediscoveries_require_latest_confirmed_job_and_same_usb(self):
        self.call("firmware/upload", self.selection())
        body = {"id": self.job()["id"]}
        self.assertEqual(self.call("firmware/view", body)[0], "rejected")
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        self.ports[:] = [port(PORT)]
        self.assertEqual(self.call("firmware/view", body)[2],
                         {**body, "port": PORT, "device_key": None, "input_format": "csv"})
        self.assertFalse(self.runtime.devices.connections)
        self.assertEqual(self.call("firmware/view", {"id": "old"})[0], "rejected")
        self.assertEqual(self.call("firmware/view", body, DESKTOP_MCP_OPERATE)[0], "rejected")
        self.ports.append(port(RETURN, serial="other"))
        self.assertEqual(self.call("firmware/view", body)[0], "rejected")
        self.ports[:] = [port(PORT, serial="replacement")]
        self.assertEqual(self.call("firmware/view", body)[0], "rejected")

    def test_view_connection_rechecks_usb_port_format_and_registered_key(self):
        self.configure_protocol(FirmwareProtocol("motion_v1", (0, 3), "demo_gripper", 1), "motion")
        self.runtime.devices.motion_opener = lambda _: FakeMotionSerial([MOTION_V1_IDENTITY, MOTION_V1_HEADER, MOTION_V1_SAMPLE])
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        view = {"id": self.job()["id"]}
        self.assertEqual(self.call("firmware/view", view)[2]["input_format"], "motion")
        body = {"role": "collector", "port": RETURN, "device_key": "collector", "input_format": "motion",
                "firmware_job_id": view["id"]}
        self.assertEqual(self.call("device/connect", {**body, "input_format": "csv"})[0], "rejected")
        self.assertEqual(self.call("device/connect", {**body, "port": PORT})[0], "rejected")
        self.assertEqual(self.call("device/connect", body, DESKTOP_MCP_OPERATE)[0], "rejected")
        self.ports[:] = [port(RETURN, serial="replacement")]
        self.assertEqual(self.call("device/connect", body)[0], "rejected")
        self.assertFalse(self.runtime.devices.connections)
        self.ports[:] = [port(RETURN)]
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        self.assertEqual(self.call("firmware/view", view)[2]["device_key"], "collector")
        self.assertEqual(self.call("device/connect", {**body, "device_key": "duplicate"})[0], "rejected")
        self.assertEqual(self.call("device/connect", body)[0], "rejected")

    def test_uno_is_not_an_upload_candidate_and_direct_motion_receives_eight_channels(self):
        channel_ids = tuple(range(8))
        self.ports[:] = [port(PORT, serial="uno123", pid=0x0043)]
        identity = "#MOTION v=1 layout=uno_r3_demo layout_rev=1 algo=none algo_rev=0 status_v=1 channels=0,1,2,3,4,5,6,7"
        fields = ("raw_dx", "raw_dy", "iqa", "status")
        header = ",".join(["time_ms", "frame_seq", *(f"ch{ch}_{field}" for ch in channel_ids for field in fields)])
        row = ",".join(["1000,1", *("12,-3,81,7" for _ in channel_ids)])
        self.runtime.devices.motion_opener = lambda _: FakeMotionSerial([identity, header, row])

        self.assertEqual(self.call("firmware/options")[2]["options"], [])
        self.assertEqual(self.call("firmware/upload", {"port": PORT, "target_id": "uno"})[0], "rejected")
        self.assertEqual(self.prepared, [])
        self.assertEqual(self.uploader.calls, [])
        body = {"role": "collector", "port": PORT, "device_key": "uno", "input_format": "motion"}
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frame = next(event["payload"] for event in self.events if event["topic"] == "sensor/frame")
        self.assertEqual(tuple(channel["channel_id"] for channel in frame["channels"]), channel_ids)
        self.assertTrue(all(channel["read_ok"] for channel in frame["channels"]))

    def test_known_board_requires_returned_port_and_reconnects_by_usb_identity(self):
        body = {"role": "collector", "port": PORT, "device_key": "collector", "input_format": "csv"}
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        selection = self.selection()
        self.assertEqual(self.call("firmware/upload", selection)[0], "rejected")
        self.assertEqual(self.call("device/disconnect", {"role": "collector", "device_key": "collector"})[0], "applied")
        self.assertTrue(self.opened[0][1].closed)
        self.uploader.proceed.clear()
        self.assertEqual(self.call("firmware/upload", selection)[0], "applied")
        self.assertTrue(self.uploader.entered.wait(timeout=1))
        self.assertEqual(self.call("firmware/upload", selection)[0], "rejected")
        self.assertEqual(self.call("device/connect", {**body, "port": BOOT, "device_key": "alias"})[0], "rejected")
        self.assertEqual(self.call("device/connect", {**body, "port": "/dev/other"})[0], "rejected")
        self.assertIn(BOOT, self.runtime._sensor_ports())
        self.uploader.proceed.set()
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        self.assertEqual(self.runtime.devices.connections["collector"].port, RETURN)
        self.assertFalse(self.opened[-1][1].closed)
        self.assertEqual(self.call("firmware/view", {"id": self.job()["id"]})[2]["device_key"], "collector")

    def configure_giga(self):
        layout = self.register_display_layout(FirmwareProtocol("motion_v1", (0, 3), "demo_gripper", 1), (3, 0), "motion")
        self.uploader.images = (replace(self.uploader.images[0], board=GIGA_BOARD, model="Arduino GIGA R1 WiFi (CM7)"),)
        self.ports[:] = [port(PORT, serial=GIGA_SERIAL, pid=GIGA_RUNTIME_PID)]
        self.uploader.finish = lambda: self.ports.__setitem__(slice(None), [
            port(RETURN, serial=GIGA_SERIAL, pid=GIGA_RUNTIME_PID),
        ])
        bootloader = GigaDfuTarget("2-1.3", 7, GIGA_SERIAL)

        def prepare(_target, _ports, _stopping):
            self.ports.clear()  # DFU does not have a ttyACM port.
            return bootloader

        self.runtime.firmware.prepare = prepare
        return bootloader, layout

    def test_giga_known_board_keeps_reservation_and_receives_verified_display(self):
        bootloader, layout = self.configure_giga()
        self.reconnect_known_collector()
        motion = FakeMotionSerial([MOTION_V1_IDENTITY, MOTION_V1_HEADER, MOTION_V1_SAMPLE])
        self.runtime.devices.motion_opener = lambda _: motion
        self.uploader.proceed.clear()
        with patch("core.application.firmware_jobs.find_giga_dfu", return_value=bootloader), patch.object(
            self.runtime.recording, "append", wraps=self.runtime.recording.append
        ) as record:
            self.assertEqual(self.call("firmware/upload", self.selection())[0], "applied")
            self.assertTrue(self.uploader.entered.wait(timeout=1))
            self.assertEqual(self.uploader.calls, [(self.uploader.images[0], bootloader)])
            self.assertIn(PORT, self.runtime._sensor_ports())
            self.ports[:] = [port(RETURN, serial=GIGA_SERIAL, pid=GIGA_RUNTIME_PID)]
            self.assertIn(RETURN, self.runtime._sensor_ports())
            request = {"role": "collector", "port": RETURN, "device_key": "alias", "input_format": "motion"}
            self.assertEqual(self.call("device/connect", request)[0], "rejected")
            self.uploader.proceed.set()
            self.poll_until(lambda: self.job()["reception"] == "confirmed")
            job = self.job()
            self.assertEqual((job["device_key"], job["port"]), ("collector", RETURN))
            motion.chunks.append(b"1005,41,12,-3,137,7,0,0,101,7\n")
            self.poll_until(lambda: any(
                event["topic"] == "sensor/frame" and "display_layout_job_id" in event["payload"] for event in self.events
            ))
        verified_frame = next(event for event in self.events if event["topic"] == "sensor/frame"
                              and "display_layout_job_id" in event["payload"])
        self.assertEqual(verified_frame["payload"]["display_layout"], layout)
        self.assertEqual(verified_frame["payload"]["display_layout_job_id"], job["id"])
        self.assertEqual(verified_frame["link_gen"], job["connection_generation"])
        self.assertTrue(all("display_layout_job_id" not in call.args[0]["payload"] for call in record.call_args_list))

    def test_giga_mismatched_header_does_not_annotate_known_board(self):
        bootloader, _ = self.configure_giga()
        self.reconnect_known_collector()
        wrong_identity = MOTION_V1_IDENTITY.replace("layout_rev=1", "layout_rev=2")
        self.runtime.devices.motion_opener = lambda _: FakeMotionSerial([wrong_identity, MOTION_V1_HEADER, MOTION_V1_SAMPLE])
        with patch("core.application.firmware_jobs.find_giga_dfu", return_value=bootloader):
            self.assertEqual(self.call("firmware/upload", self.selection())[0], "applied")
            self.poll_until(lambda: self.job()["reception"] == "unverified")
        self.assertEqual((self.job()["upload"], self.job()["header_status"]), ("succeeded", "mismatch"))
        self.assertIsNone(self.runtime.firmware.verified_display_upload)
        self.assertTrue(all("display_layout_job_id" not in event["payload"] for event in self.events
                            if event["topic"] == "sensor/frame"))

    def test_giga_first_connection_after_confirmed_upload_uses_registered_grid(self):
        bootloader, layout = self.configure_giga()
        self.runtime.devices.motion_opener = lambda _: FakeMotionSerial([MOTION_V1_IDENTITY, MOTION_V1_HEADER, MOTION_V1_SAMPLE])
        with patch("core.application.firmware_jobs.find_giga_dfu", return_value=bootloader):
            self.assertEqual(self.call("firmware/upload", self.selection())[0], "applied")
            self.poll_until(lambda: self.job()["reception"] == "confirmed")
        self.assertFalse(self.runtime.devices.connections)
        job_id = self.job()["id"]
        request = {"role": "collector", "port": RETURN, "device_key": "new", "input_format": "motion"}
        self.assertEqual(self.call("device/connect", request, DESKTOP_MCP_OPERATE)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frame = next(event for event in self.events if event["topic"] == "sensor/frame")
        self.assertEqual(frame["payload"]["display_layout"], layout)
        self.assertEqual(frame["payload"]["display_layout_job_id"], job_id)

        self.assertEqual(self.call("device/disconnect", {"role": "collector", "device_key": "new"}, DESKTOP_MCP_OPERATE)[0],
                         "applied")
        self.events.clear()
        self.assertEqual(self.call("device/connect", {**request, "device_key": "again"}, DESKTOP_MCP_OPERATE)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frame = next(event for event in self.events if event["topic"] == "sensor/frame")
        self.assertNotIn("display_layout_job_id", frame["payload"])

    def test_giga_changed_dfu_device_number_never_starts_uploader(self):
        bootloader, _ = self.configure_giga()
        changed = replace(bootloader, device_number=bootloader.device_number + 1)
        with patch("core.application.firmware_jobs.find_giga_dfu", return_value=changed):
            self.assertEqual(self.call("firmware/upload", self.selection())[0], "applied")
            self.poll_until(lambda: self.job()["upload"] == "failed")
        self.assertEqual(self.uploader.calls, [])
        self.assertIsNone(self.runtime.firmware.target)

    def configure_protocol(self, protocol, input_format="csv"):
        self.uploader.images = (replace(self.uploader.images[0], input_format=input_format, expected_protocol=protocol),)

    def register_display_layout(self, protocol, order, input_format="csv"):
        self.configure_protocol(protocol, input_format)
        layout = FirmwareDisplayLayout(1, len(order), order)
        self.uploader.images = (replace(self.uploader.images[0], display_layout=layout),)
        return layout.as_payload()

    def test_new_motion_board_uses_only_its_declared_layout_revision(self):
        layout = self.register_display_layout(FirmwareProtocol("motion_v1", (0, 3), "demo_gripper", 1), (3, 0), "motion")
        motion = FakeMotionSerial([MOTION_V1_IDENTITY, MOTION_V1_HEADER, MOTION_V1_SAMPLE])
        self.runtime.devices.motion_opener = lambda _: motion
        body = {"role": "collector", "port": PORT, "device_key": "new", "input_format": "motion", "auto_layout": True}
        with patch.object(self.runtime.recording, "append", wraps=self.runtime.recording.append) as record:
            self.assertEqual(self.call("device/connect", body)[0], "applied")
            self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frames = [event for event in self.events if event["topic"] == "sensor/frame"]
        self.assertEqual(frames[-1]["payload"]["display_layout"], layout)
        self.assertTrue(all("display_layout" not in call.args[0]["payload"] for call in record.call_args_list))

    def test_mismatched_motion_layout_keeps_existing_receive_path(self):
        self.register_display_layout(FirmwareProtocol("motion_v1", (0, 3), "demo_gripper", 2), (3, 0), "motion")
        self.runtime.devices.motion_opener = lambda _: FakeMotionSerial([MOTION_V1_IDENTITY, MOTION_V1_HEADER, MOTION_V1_SAMPLE])
        body = {"role": "collector", "port": PORT, "device_key": "new", "input_format": "motion", "auto_layout": True}
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frames = [event for event in self.events if event["topic"] == "sensor/frame"]
        self.assertNotIn("display_layout", frames[-1]["payload"])

    def test_numeric_csv_does_not_imply_layout_without_verified_upload(self):
        self.register_display_layout(FirmwareProtocol("csv", (0,)), (0,))
        body = {"role": "collector", "port": PORT, "device_key": "new", "input_format": "csv", "auto_layout": True}
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frames = [event for event in self.events if event["topic"] == "sensor/frame"]
        self.assertNotIn("display_layout", frames[-1]["payload"])

    def test_same_board_registration_reuses_exact_verified_numeric_header_once(self):
        layout = self.register_display_layout(FirmwareProtocol("csv", (0,)), (0,))
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        body = {"role": "collector", "port": RETURN, "device_key": "new", "input_format": "csv", "auto_layout": True}
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frame = next(event["payload"] for event in self.events if event["topic"] == "sensor/frame")
        self.assertEqual(frame["display_layout"], layout)
        self.assertIsNone(self.runtime.firmware.verified_display_upload)

    def test_numeric_layout_is_withheld_when_header_changed_after_verified_upload(self):
        self.register_display_layout(FirmwareProtocol("csv", (0,)), (0,))
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        self.sample = b"time_ms,dy,dx,frame_avg,shutter,iqa\n10,2,1,3,4,5\n"
        body = {"role": "collector", "port": RETURN, "device_key": "new", "input_format": "csv", "auto_layout": True}
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frame = next(event["payload"] for event in self.events if event["topic"] == "sensor/frame")
        self.assertNotIn("display_layout", frame)
        self.assertEqual(frame["channels"][0]["dx"], 1)

    def test_preflashed_named_csv_arranges_new_board_and_keeps_named_reconnect(self):
        layout = self.register_display_layout(FirmwareProtocol("csv_v2", (0, 4), aliases=(("UL", 4), ("UR", 0))), (4, 0), "csv_v2")
        self.uploader.reason = "펌웨어 업로더가 준비되지 않았습니다."
        self.sample = NAMED_CSV
        body = {"role": "collector", "port": PORT, "device_key": "new", "input_format": "csv", "auto_layout": True}
        self.assertEqual(self.call("firmware/options")[2]["options"], [])
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frames = [event for event in self.events if event["topic"] == "sensor/frame"]
        self.assertEqual(frames[-1]["payload"]["display_layout"], layout)
        self.assertEqual(self.call("device/disconnect", {"role": "collector", "device_key": "new"})[0], "applied")
        self.events.clear()
        self.assertEqual(self.call("device/connect", {**body, "auto_layout": False})[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frame = next(event["payload"] for event in self.events if event["topic"] == "sensor/frame")
        self.assertNotIn("display_layout", frame)
        self.assertEqual({item["channel_id"]: item["dx"] for item in frame["channels"]}, {0: 6, 4: 1})

    def test_registered_aliases_do_not_hide_valid_numeric_csv(self):
        self.register_display_layout(FirmwareProtocol("csv_v2", (0, 4), aliases=(("UL", 4),)), (4, 0), "csv_v2")
        self.sample = (b"time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,ch0_status,"
                       b"UL_dx,UL_dy,UL_frame_avg,UL_shutter,UL_iqa,UL_status\n"
                       b"10,6,7,8,9,5,1,1,2,3,4,5,1\n")
        body = {"role": "collector", "port": PORT, "device_key": "new", "input_format": "csv", "auto_layout": True}
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frame = next(event["payload"] for event in self.events if event["topic"] == "sensor/frame")
        self.assertNotIn("display_layout", frame)
        self.assertEqual({item["channel_id"]: item["dx"] for item in frame["channels"]}, {0: 6})

    def test_verified_upload_layout_is_not_reused_on_replacement_usb_board(self):
        self.register_display_layout(FirmwareProtocol("csv", (0,)), (0,))
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        self.ports[:] = [port(RETURN, serial="replacement")]
        body = {"role": "collector", "port": RETURN, "device_key": "new", "input_format": "csv", "auto_layout": True}
        self.assertEqual(self.call("device/connect", body)[0], "applied")
        self.poll_until(lambda: any(event["topic"] == "sensor/frame" for event in self.events))
        frames = [event for event in self.events if event["topic"] == "sensor/frame"]
        self.assertNotIn("display_layout", frames[-1]["payload"])

    def reconnect_known_collector(self):
        self.assertEqual(self.call("device/connect", {"role": "collector", "port": PORT, "device_key": "collector"})[0], "applied")
        self.assertEqual(self.call("device/disconnect", {"role": "collector", "device_key": "collector"})[0], "applied")

    def test_named_csv_confirms_exact_header_and_reports_canonical_channel_ids(self):
        self.configure_protocol(FirmwareProtocol("csv_v2", (0, 4), aliases=(("UL", 0), ("UR", 4))), "csv_v2")
        self.sample = (b"UR_iqa,UL_status,UL_shutter,UR_dx,UL_frame_avg,time_ms,UR_frame_avg,UL_dx,"
                       b"UR_status,UL_dy,UR_dy,UR_shutter,UL_iqa,extra\n"
                       b"5,1,4,6,3,10,8,1,1,2,7,9,5,ignored\n")
        options = self.call("firmware/options")[2]["options"]
        self.assertEqual(options[0]["expected_protocol"], "csv_v2")
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        job = self.job()
        self.assertEqual((job["header_status"], job["detected_protocol"]), ("matched", "csv_v2"))
        self.assertEqual(job["verified_layout"], {"protocol_id": "csv_v2", "channel_ids": [0, 4],
                                                 "layout": None, "layout_rev": None, "aliases": {"UL": 0, "UR": 4}})
        self.assertIsNone(job["connection_generation"])

    def test_same_format_but_wrong_channels_fails_header_before_observing_rows(self):
        self.configure_protocol(FirmwareProtocol("csv", (2,)))
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "unverified")
        self.assertEqual((self.job()["upload"], self.job()["header_status"]), ("succeeded", "mismatch"))
        self.assertEqual(self.job()["detected_protocol"], "csv")
        self.assertIn("채널 ID", self.job()["header_detail"])
        self.assertIsNone(self.job()["verified_layout"])

    def test_duplicate_header_columns_fail_closed(self):
        self.configure_protocol(FirmwareProtocol("csv"))
        self.sample = b"time_ms,dx,dx,dy,frame_avg,shutter,iqa\n10,1,1,2,3,4,5\n"
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "unverified")
        self.assertEqual(self.job()["header_status"], "mismatch")

    def test_header_match_needs_frame_from_the_same_generation_and_clears_on_change(self):
        self.reconnect_known_collector()
        self.configure_protocol(FirmwareProtocol("csv", (0,)))
        header, row, _ = LEGACY.split(b"\n")
        self.sample = header + b"\n"
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["header_status"] == "matched")
        job = self.job()
        self.assertEqual(job["reception"], "checking")
        self.assertIsNone(job["verified_layout"])
        self.assertEqual(job["device_key"], "collector")
        self.assertEqual(job["channel_reception"], [{"channel_id": 0, "state": "unobserved"}])
        generation = job["connection_generation"]
        self.runtime.firmware.observe_frame({"source_profile": "csv",
            "channels": [{"channel_id": 0, "read_ok": None, "suspect_fail": False}]}, generation - 1)
        self.runtime.poll()
        self.assertEqual(self.job()["reception"], "checking")
        self.opened[-1][1].data = row + b"\n"
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        self.assertEqual(self.job()["verified_layout"]["channel_ids"], [0])
        self.assertEqual(self.job()["channel_reception"], [{"channel_id": 0, "state": "valid"}])
        self.opened[-1][1].data = b"time_ms,dy,dx,frame_avg,shutter,iqa\n20,2,1,3,4,5\n"
        self.poll_until(lambda: self.job()["header_status"] == "mismatch")
        self.assertEqual(self.job()["reception"], "unverified")
        self.assertIsNone(self.job()["verified_layout"])
        self.assertEqual(self.job()["channel_reception"], [{"channel_id": 0, "state": "unobserved"}])
        self.assertEqual(self.call("firmware/view", {"id": self.job()["id"]})[0], "rejected")
        self.assertTrue(self.opened[-1][1].closed)

    def test_product_profile_required_channels_are_checked_before_upload(self):
        self.reconnect_known_collector()
        self.configure_protocol(FirmwareProtocol("csv", (0,)))
        installation = {"profile_id": "demo", "version": 1}
        profile = {"input_format": "csv", "sensors": [{"channel_id": 4}]}
        with patch.object(self.runtime, "_installation", return_value=installation), patch.object(
            self.runtime.profiles, "get", return_value=profile
        ):
            status, detail, _ = self.call("firmware/upload", self.selection())
        self.assertEqual(status, "rejected")
        self.assertIn("필요한 채널", detail)
        self.assertFalse(self.prepared)

    def test_motion_v1_confirms_layout_and_revision(self):
        self.configure_protocol(FirmwareProtocol("motion_v1", (0, 3), "demo_gripper", 1), "motion")
        serial = FakeMotionSerial([MOTION_V1_IDENTITY, MOTION_V1_HEADER, MOTION_V1_SAMPLE])
        self.runtime.devices.motion_opener = lambda _: serial
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        self.assertEqual(self.job()["verified_layout"], {"protocol_id": "motion_v1", "channel_ids": [0, 3],
                                                         "layout": "demo_gripper", "layout_rev": 1, "aliases": {}})

    def test_motion_v1_snapshots_first_usable_eight_channel_frame_and_registered_grid(self):
        channel_ids = tuple(range(8))
        self.configure_protocol(FirmwareProtocol("motion_v1", channel_ids, "mot6010_mux", 1), "motion")
        # Two adjacent 2×2 arrays in the demonstration fixture. Actual positions come from the catalog.
        grid = FirmwareDisplayLayout(2, 4, (0, 2, 4, 6, 1, 3, 5, 7))
        self.uploader.images = (replace(self.uploader.images[0], display_layout=grid),)
        identity = "#MOTION v=1 layout=mot6010_mux layout_rev=1 algo=none algo_rev=0 status_v=1 channels=0,1,2,3,4,5,6,7"
        columns = ("raw_dx", "raw_dy", "iqa", "status")
        header = ",".join(["time_ms", "frame_seq", *(f"ch{ch}_{column}" for ch in channel_ids for column in columns)])
        first = ",".join(["1000,1", *(",,,0" if ch == 5 else "12,-3,81,7" for ch in channel_ids)])
        later = ",".join(["1010,2", *("12,-3,81,7" for _ in channel_ids)])
        serial = FakeMotionSerial([identity, header, first, later])
        self.runtime.devices.motion_opener = lambda _: serial

        started = self.call("firmware/upload", self.selection())[2]
        self.assertEqual(started["channel_reception"], [
            {"channel_id": ch, "state": "unobserved"} for ch in channel_ids])
        self.poll_until(lambda: self.job()["reception"] == "confirmed")
        job = self.job()
        self.assertEqual(job["expected_layout"], {"layout": "mot6010_mux", "layout_rev": 1})
        self.assertEqual(job["detected_layout"], job["expected_layout"])
        self.assertEqual(job["display_layout"], grid.as_payload())
        self.assertEqual(job["channel_reception"], [
            {"channel_id": ch, "state": "invalid" if ch == 5 else "valid"} for ch in channel_ids])

    def test_motion_v1_mismatched_revision_shows_detected_layout_without_observations(self):
        self.register_display_layout(FirmwareProtocol("motion_v1", (0, 3), "demo_gripper", 2), (3, 0), "motion")
        self.runtime.devices.motion_opener = lambda _: FakeMotionSerial([MOTION_V1_IDENTITY, MOTION_V1_HEADER, MOTION_V1_SAMPLE])
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "unverified")
        job = self.job()
        self.assertEqual(job["header_status"], "mismatch")
        self.assertEqual(job["expected_layout"]["layout_rev"], 2)
        self.assertEqual(job["detected_layout"]["layout_rev"], 1)
        self.assertEqual(job["display_layout"], {"rows": 1, "cols": 2, "channels": [3, 0]})
        self.assertEqual(job["channel_reception"], [
            {"channel_id": ch, "state": "unobserved"} for ch in (0, 3)])

    def test_motion_legacy_is_detected_as_the_wrong_motion_variant(self):
        self.configure_protocol(FirmwareProtocol("motion_v1"), "motion")
        serial = FakeMotionSerial([",".join(EXPECTED_HEADER)])
        self.runtime.devices.motion_opener = lambda _: serial
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["reception"] == "unverified")
        self.assertEqual((self.job()["header_status"], self.job()["detected_protocol"]), ("mismatch", "motion_legacy"))

    def test_wrong_identity_invalidates_previous_confirmation(self):
        selection = self.selection()
        self.ports[:] = [port(PORT, serial="replacement")]
        self.assertEqual(self.call("firmware/upload", selection)[0], "rejected")
        self.assertFalse(self.prepared)

    def test_stale_disconnected_collector_path_is_not_a_board_identity(self):
        self.call("device/connect", {"role": "collector", "port": PORT, "device_key": "old"})
        self.call("device/disconnect", {"role": "collector", "device_key": "old"})
        self.ports[:] = [port(PORT, serial="replacement")]
        row, = self.call("firmware/options")[2]["options"]
        self.assertIsNone(row["device_key"])

    def test_unverified_image_fails_before_device_reset(self):
        self.image_file.write_bytes(b"changed")
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["upload"] == "failed")
        self.assertIn("해시", self.job()["detail"])
        self.assertFalse(self.prepared)

    def test_wrong_bootloader_location_never_flashes(self):
        def wrong_bootloader(*_args):
            self.ports[:] = [port(BOOT, pid=0x0057, location="2-1.4:1.0")]
            return BOOT
        self.runtime.firmware.prepare = wrong_bootloader
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["upload"] == "failed")
        self.assertFalse(self.uploader.calls)

    def test_wrong_bootloader_serial_never_flashes(self):
        def wrong_bootloader(*_args):
            self.ports[:] = [port(BOOT, pid=0x0057, serial="replacement")]
            return BOOT
        self.runtime.firmware.prepare = wrong_bootloader
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["upload"] == "failed")
        self.assertFalse(self.uploader.calls)

    def test_successful_upload_does_not_confirm_a_replacement_device(self):
        self.uploader.finish = lambda: self.ports.__setitem__(slice(None), [port(PORT, serial="replacement")])
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["upload"] == "succeeded")
        self.now += RECEPTION_TIMEOUT_S
        self.runtime.poll()
        self.assertEqual(self.job()["reception"], "unverified")
        self.assertFalse(self.opened)

    def test_suspect_legacy_row_cannot_confirm_reception(self):
        self.sample = SUSPECT
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: bool(self.job()["channel_reception"]))
        self.now += RECEPTION_TIMEOUT_S
        self.runtime.poll()
        self.assertEqual((self.job()["upload"], self.job()["reception"]), ("succeeded", "unverified"))
        self.assertEqual(self.job()["channel_reception"], [{"channel_id": 0, "state": "invalid"}])
        self.assertTrue(self.opened[0][1].closed)

    def test_reception_waits_through_nano_qualification(self):
        self.sample = b""
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: bool(self.opened))
        self.now += 40
        self.runtime.poll()
        self.assertEqual(self.job()["reception"], "checking")
        self.opened[0][1].data = LEGACY
        self.poll_until(lambda: self.job()["reception"] == "confirmed")

    def test_injected_uploader_failure_is_not_retried(self):
        def fail():
            raise FirmwareUploadError("mock CLI timeout")
        self.uploader.finish = fail
        self.call("firmware/upload", self.selection())
        self.poll_until(lambda: self.job()["upload"] == "failed")
        self.runtime.poll()
        self.assertEqual(self.job()["detail"], "mock CLI timeout")
        self.assertEqual(len(self.uploader.calls), 1)
        self.assertFalse(self.opened)

    def test_busy_recording_and_non_desktop_requests_are_rejected(self):
        selection = self.selection()
        self.assertEqual(self.call("firmware/upload", selection, DESKTOP_MCP_OPERATE)[0], "rejected")
        with patch.object(self.runtime.recording, "state", return_value={"active": True}):
            self.assertIn("기록", self.call("firmware/upload", selection)[1])
        self.assertFalse(self.prepared)

    def test_two_bootloader_ports_at_same_location_are_ambiguous(self):
        target, = self.runtime.firmware.targets(lambda _port: None).values()
        with self.assertRaises(FirmwareUploadError):
            _bootloader_port(target, lambda: [port(BOOT, pid=0x0057), port(RETURN, pid=0x0057)])

    def test_nano_reset_uses_1200_baud_and_selected_usb_location(self):
        target, = self.runtime.firmware.targets(lambda _port: None).values()
        ports = self.ports
        calls = []

        class Serial:
            def __init__(self, **kwargs):
                calls.append(kwargs)
                self.port = None

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                calls.append("closed")

            def open(self):
                calls.append(self.port)

            @property
            def dtr(self):
                return True

            @dtr.setter
            def dtr(self, value):
                calls.append(value)
                if not value:
                    ports[:] = [port(RETURN, pid=0x0057, location="2-8:1.0"), port(BOOT, pid=0x0057)]

        with patch.dict("sys.modules", {"serial": SimpleNamespace(Serial=Serial)}), patch(
            "core.application.firmware_jobs.sys.platform", "linux"
        ):
            selected = _prepare_nano(target, lambda: list(ports), threading.Event())
        self.assertEqual(selected, BOOT)
        self.assertEqual(calls, [{"port": None, "baudrate": 1200, "exclusive": True}, True, PORT, False, "closed"])

    def test_giga_rechecks_open_runtime_port_before_setting_reset_baud(self):
        bootloader, _ = self.configure_giga()
        target, = self.runtime.firmware.targets(lambda _port: None).values()
        calls = []

        class Serial:
            def __init__(self, **kwargs):
                calls.append(kwargs)

            def __setattr__(self, name, value):
                if name in ("baudrate", "dtr"):
                    calls.append((name, value))
                super().__setattr__(name, value)

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                calls.append("closed")

            def open(self):
                calls.append(self.port)

        def runtime_ports():
            calls.append("recheck USB identity")
            return self.ports

        with patch.dict("sys.modules", {"serial": SimpleNamespace(Serial=Serial)}), patch(
            "core.application.firmware_jobs.sys.platform", "linux"
        ), patch("core.application.firmware_jobs.find_giga_dfu", return_value=bootloader) as discovery:
            self.assertEqual(_prepare_giga(target, runtime_ports, threading.Event()), bootloader)
            discovery.assert_called_once_with("2-1.3")
            self.assertEqual(calls, [{"port": None, "baudrate": 921600, "exclusive": True}, ("dtr", True), PORT,
                                     "recheck USB identity", ("baudrate", 1200), ("dtr", False), "closed"])
            calls.clear()
            self.ports[:] = [port(PORT, serial="replacement", pid=GIGA_RUNTIME_PID)]
            with self.assertRaisesRegex(FirmwareUploadError, "바뀌었습니다"):
                _prepare_giga(target, runtime_ports, threading.Event())
            self.assertNotIn(("baudrate", 1200), calls)
            discovery.assert_called_once()

    def test_shutdown_cancels_active_worker_before_releasing_the_port(self):
        self.uploader.proceed.clear()
        self.call("firmware/upload", self.selection())
        self.assertTrue(self.uploader.entered.wait(timeout=1))
        self.runtime.firmware.close()
        self.assertTrue(self.runtime.firmware._stopping.is_set())
        self.assertIsNone(self.runtime.firmware.target)
        self.assertFalse(self.opened)
