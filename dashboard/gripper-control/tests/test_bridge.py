import io
import json
import os
import subprocess
import sys
import unittest
from pathlib import Path

from ag16095 import AG16095, GripperController, MockRegisters
from ag16095.bridge import SETTINGS_SCHEMA, dispatch, serve
from ag16095.model import ControlSettings


DEEP_JSON_REQUEST = ('{"id":"unparsed","op":"configure","settings":'
                     + '[' * 20000 + '0' + ']' * 20000 + '}\n')


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.registers = MockRegisters()
        self.engine = GripperController(AG16095(self.registers))

    def test_schema_has_every_parameter(self):
        self.assertEqual(set(SETTINGS_SCHEMA), set(ControlSettings().to_dict()))

    def test_config_edits_do_not_write_modbus(self):
        state = dispatch(self.engine, {"op": "configure", "settings": {"force_percent": 35}})
        self.assertEqual(state["settings"]["force_percent"], 35)
        self.assertEqual(state["config_version"], 2)
        self.assertEqual(self.registers.writes, [])

    def test_invalid_requests_preserve_process_and_request_ids(self):
        source = io.StringIO('\n'.join([
            '{"id":1,"op":"move","position_raw":NaN}',
            '{"id":2,"op":"configure","settings":{"force_percent":true}}',
            '{"id":3,"op":"status","typo":1}',
            '{"id":4,"op":"move"}',
            '[]',
            '{"id":"last","op":"status"}',
        ]) + '\n')
        sink = io.StringIO()
        serve(self.engine, source, sink)
        responses = [json.loads(line) for line in sink.getvalue().splitlines()]
        self.assertEqual([r["ok"] for r in responses], [False] * 5 + [True])
        self.assertEqual(responses[1]["id"], 2)
        self.assertEqual(responses[-1]["id"], "last")
        self.assertEqual(responses[-1]["data"]["settings"]["force_percent"], 20)
        self.assertEqual(self.registers.writes, [])
        self.assertEqual(self.engine.mode, "closed")

    def test_deep_json_error_preserves_connection_until_eof(self):
        self.assertLess(len(DEEP_JSON_REQUEST), 65536)
        sink = io.StringIO()

        def requests():
            yield DEEP_JSON_REQUEST
            error = json.loads(sink.getvalue())
            self.assertFalse(error["ok"])
            self.assertIsNone(error["id"])
            self.assertEqual(error["error"]["type"], "ValueError")
            self.assertEqual(error["error"]["message"], "JSON nesting exceeds parser limit")
            self.assertEqual(error["state"]["mode"], "manual")
            self.assertTrue(self.registers.connected)
            self.assertEqual(self.registers.writes, [])
            yield '{"id":"next","op":"status"}\n'
            response = json.loads(sink.getvalue().splitlines()[-1])
            self.assertTrue(response["ok"])
            self.assertEqual(response["id"], "next")
            self.assertEqual(response["data"]["mode"], "manual")
            self.assertTrue(self.registers.connected)
            self.assertEqual(self.registers.writes, [])

        serve(self.engine, requests(), sink)
        self.assertEqual(len(sink.getvalue().splitlines()), 2)
        self.assertEqual(self.engine.mode, "closed")
        self.assertFalse(self.registers.connected)
        self.assertEqual(self.registers.writes, [])

    def test_default_process_recovers_after_deep_json(self):
        result = subprocess.run([sys.executable, "-m", "ag16095"],
                                input=DEEP_JSON_REQUEST + '{"id":8,"op":"status"}\n',
                                capture_output=True, text=True, timeout=5,
                                cwd=Path(__file__).resolve().parents[1])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        responses = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual(len(responses), 2)
        self.assertFalse(responses[0]["ok"])
        self.assertIsNone(responses[0]["id"])
        self.assertEqual(responses[0]["error"]["type"], "ValueError")
        self.assertTrue(responses[1]["ok"])
        self.assertEqual(responses[1]["id"], 8)
        self.assertEqual(responses[1]["data"]["mode"], "manual")
        self.assertTrue(responses[1]["data"]["simulation"])

    def test_inhibit_and_stop_do_not_claim_physical_stop(self):
        sink = io.StringIO()
        serve(self.engine, io.StringIO('{"id":1,"op":"stop"}\n'), sink)
        response = json.loads(sink.getvalue())
        self.assertFalse(response["ok"])
        self.assertEqual(response["state"]["mode"], "inhibited")
        self.assertFalse(response["state"]["physical_stop_supported"])
        self.assertEqual(self.registers.writes, [])

    def test_default_process_preserves_surrogate_ids_and_validation_errors(self):
        requests = ('{"id":"\\ud800","op":"status"}\n'
                    '{"id":"\\udfff","op":"status"}\n'
                    '{"id":"bad-field","op":"configure","settings":{"\\ud800":1}}\n'
                    '{"id":"next","op":"status"}\n')
        result = subprocess.run([sys.executable, "-m", "ag16095"],
                                input=requests, capture_output=True, text=True,
                                encoding="utf-8", timeout=5,
                                cwd=Path(__file__).resolve().parents[1])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        responses = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual(len(responses), 4)
        self.assertEqual([response["ok"] for response in responses], [True, True, False, True])
        self.assertEqual([response["id"] for response in responses],
                         ["\ud800", "\udfff", "bad-field", "next"])
        self.assertEqual(responses[2]["error"]["type"], "ValueError")
        self.assertIn("\ud800", responses[2]["error"]["message"])
        self.assertTrue(responses[-1]["data"]["simulation"])
        self.assertEqual(responses[-1]["data"]["initialization"], "UNKNOWN")
        self.assertEqual(responses[-1]["data"]["settings"]["force_percent"], 20)

    def test_default_process_uses_mock_and_closes_on_eof(self):
        result = subprocess.run([sys.executable, "-m", "ag16095"],
                                input='{"id":7,"op":"status"}\n',
                                capture_output=True, text=True, timeout=5,
                                cwd=Path(__file__).resolve().parents[1])
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        response = json.loads(result.stdout)
        self.assertEqual(response["id"], 7)
        self.assertEqual(response["data"]["initialization"], "UNKNOWN")
        self.assertTrue(response["data"]["simulation"])
        self.assertIsNone(response["data"]["measured_gap_mm"])

    def test_serial_requires_explicit_port_before_importing_pyserial(self):
        result = subprocess.run([sys.executable, "-m", "ag16095", "--backend", "serial"],
                                capture_output=True, text=True, timeout=5,
                                cwd=Path(__file__).resolve().parents[1])
        self.assertEqual(result.returncode, 2)
        self.assertIn("requires an explicit --port", result.stderr)
        self.assertEqual(result.stdout, "")

    def test_stdio_contract_is_utf8_even_with_ascii_parent_override(self):
        result = subprocess.run([sys.executable, "-m", "ag16095"],
                                input='{"id":"설정","op":"schema"}\n{"id":2,"op":"status"}\n',
                                capture_output=True, text=True, encoding="utf-8", timeout=5,
                                env={**os.environ, "PYTHONIOENCODING": "ascii"},
                                cwd=Path(__file__).resolve().parents[1])
        self.assertEqual(result.returncode, 0, result.stderr)
        responses = [json.loads(line) for line in result.stdout.splitlines()]
        self.assertEqual(responses[0]["id"], "설정")
        self.assertEqual(responses[0]["data"]["settings"]["force_percent"]["label"], "파지력 명령")
        self.assertTrue(responses[1]["ok"])


if __name__ == "__main__":
    unittest.main()
