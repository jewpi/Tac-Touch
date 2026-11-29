"""CSV 파서를 -48 시험 자료(tests/fixtures/sensor-csv)의 기대값과 대조한다."""

import json
import unittest
from pathlib import Path

from core.sensor.csv_parser import CsvParser

FIXTURES = Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "sensor-csv"


def channel_view(ch: dict) -> dict:
    """파서 결과를 시험 자료의 이름(camelCase)으로 맞춘다."""
    return {"dx": ch["dx"], "dy": ch["dy"], "frameAvg": ch["frame_avg"], "shutter": ch["shutter"],
            "iqa": ch["iqa"], "read_ok": ch["read_ok"], "suspect_fail": ch["suspect_fail"]}


def parse_file(name: str) -> tuple[CsvParser, list]:
    parser = CsvParser()
    lines = (FIXTURES / name).read_text(encoding="utf-8").split("\n")
    if lines[-1] == "":
        lines.pop()  # 파일 끝 줄바꿈
    return parser, [parser.feed(line) for line in lines]


class ErrorFixtureTest(unittest.TestCase):
    def test_error_csv_rows_match_expected(self):
        for n in (1, 4, 8):
            expected = json.loads((FIXTURES / f"errors-{n}ch.expected.json").read_text(encoding="utf-8"))
            parser, results = parse_file(f"errors-{n}ch.csv")
            self.assertEqual(len(results), expected["summary"]["lineCount"])
            for row in expected["rows"]:
                # 보류 행은 PC 제안(proposedExpected)으로 대조한다.
                want = row["expected"] or row["proposedExpected"]
                got = results[row["lineNumber"] - 1]
                with self.subTest(channels=n, row=row["id"]):
                    if want["type"] == "ignored":
                        self.assertIsNone(got)
                    elif want["type"] == "info":
                        self.assertEqual(got, ("info", want["text"]))
                    else:
                        kind, payload = got
                        self.assertEqual(kind, "frame")
                        self.assertEqual(payload["time_ms"], want["frame"]["timeMs"])
                        self.assertEqual([channel_view(c) for c in payload["channels"]],
                                         [{k: c[k] for k in ("dx", "dy", "frameAvg", "shutter", "iqa",
                                                             "read_ok", "suspect_fail")}
                                          for c in want["frame"]["channels"]])
            invalid = sum(1 for r in expected["rows"] if r["category"] in ("invalid", "pending"))
            self.assertEqual(parser.invalid_lines, invalid)


class NormalFixtureTest(unittest.TestCase):
    def test_normal_csv_frames_match_expected(self):
        for n in (1, 4, 8):
            expected = json.loads((FIXTURES / f"normal-{n}ch.expected.json").read_text(encoding="utf-8"))
            _, results = parse_file(f"normal-{n}ch.csv")
            frames = [payload for kind, payload in filter(None, results) if kind == "frame"]
            with self.subTest(channels=n):
                self.assertEqual([f["time_ms"] for f in frames], [f["timeMs"] for f in expected["frames"]])
                for got, want in zip(frames, expected["frames"]):
                    self.assertEqual([c["suspect_fail"] for c in got["channels"]],
                                     [not c["ok"] for c in want["channels"]])


class HeaderTest(unittest.TestCase):
    def test_rows_before_header_are_dropped(self):
        parser = CsvParser()
        self.assertIsNone(parser.feed("1000,0,0,140,36,120"))
        self.assertIsNone(parser.channels)
        self.assertEqual(parser.invalid_lines, 1)

    def test_unknown_header_keeps_profile_unknown(self):
        parser = CsvParser()
        parser.feed("time_ms,a,b,c,d,e")
        self.assertIsNone(parser.channels)

    def test_unknown_columns_are_ignored_by_name(self):
        parser = CsvParser()
        parser.feed("time_ms,ch0_dx,ch0_dy,ch0_slip,ch0_frame_avg,ch0_shutter,ch0_iqa,"
                    "ch1_dx,ch1_dy,ch1_frame_avg,ch1_shutter,ch1_iqa,status")
        self.assertEqual(parser.channels, 2)
        _, payload = parser.feed("1000,3,-2,x,142,37,91,0,0,0,0,255,ok")
        self.assertEqual([c["dx"] for c in payload["channels"]], [3, 0])
        self.assertEqual([c["suspect_fail"] for c in payload["channels"]], [False, True])

    def test_channel_missing_a_field_keeps_profile_unknown(self):
        parser = CsvParser()
        parser.feed("time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter")
        self.assertIsNone(parser.channels)

    def test_channel_id_comes_from_header_name(self):
        parser = CsvParser()
        parser.feed("time_ms,ch2_dx,ch2_dy,ch2_frame_avg,ch2_shutter,ch2_iqa,"
                    "ch5_dx,ch5_dy,ch5_frame_avg,ch5_shutter,ch5_iqa")
        self.assertEqual(parser.channels, 2)
        _, payload = parser.feed("1000,1,2,140,36,120,3,4,140,36,120")
        self.assertEqual([(c["channel_id"], c["dx"]) for c in payload["channels"]], [(2, 1), (5, 3)])

    def test_time_ms_found_by_name_and_new_header_replaces_old(self):
        parser = CsvParser()
        parser.feed("time_ms,dx,dy,frame_avg,shutter,iqa")
        parser.feed("dx,dy,frame_avg,shutter,iqa,time_ms")  # 순서만 바뀐 헤더로 다시 연결
        _, payload = parser.feed("3,-2,142,37,91,1000")
        self.assertEqual((payload["time_ms"], payload["channels"][0]["dx"]), (1000, 3))
        parser.feed("ch0_dx,ch0_dy,time_ms,ch0_frame_avg,ch0_shutter,ch0_iqa")
        _, payload = parser.feed("5,6,2000,140,36,120")
        self.assertEqual((payload["time_ms"], payload["channels"][0]["dy"]), (2000, 6))

    def test_crlf_and_loose_integers(self):
        parser = CsvParser()
        parser.feed("time_ms,dx,dy,frame_avg,shutter,iqa\r\n")
        self.assertEqual(parser.feed("1000,3,-2,142,37,91\r\n")[1]["channels"][0]["dy"], -2)
        self.assertIsNone(parser.feed("1010, 3,-2,142,37,91"))  # 공백·+·_ 섞인 숫자는 무효
        self.assertIsNone(parser.feed("1010,1_0,-2,142,37,91"))

    def test_duplicate_column_names_make_header_unknown(self):
        parser = CsvParser()
        parser.feed("time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,ch0_dx")
        self.assertIsNone(parser.channels)
        self.assertEqual(parser.channel_ids, [])

    def test_channel_ids_for_layout_check(self):
        parser = CsvParser()
        parser.feed("time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,"
                    "ch3_dx,ch3_dy,ch3_frame_avg,ch3_shutter,ch3_iqa")
        self.assertEqual(parser.channel_ids, [0, 3])


class RangeTest(unittest.TestCase):
    """센서 출력 규격 2절 범위: dx,dy -2048~2047, 품질값 0~255, time_ms uint32."""

    def setUp(self):
        self.parser = CsvParser()
        self.parser.feed("time_ms,dx,dy,frame_avg,shutter,iqa")

    def test_boundary_values_pass(self):
        _, payload = self.parser.feed("4294967295,-2048,2047,0,255,255")
        self.assertEqual((payload["time_ms"], payload["channels"][0]["dx"]), (4294967295, -2048))

    def test_out_of_range_rows_are_invalid(self):
        for row in ("1000,2048,0,0,0,0", "1000,0,-2049,0,0,0", "1000,0,0,256,0,0",
                    "1000,0,0,0,-1,0", "1000,0,0,0,0,999", "4294967296,0,0,0,0,0"):
            self.assertIsNone(self.parser.feed(row), row)
        self.assertEqual(self.parser.invalid_lines, 6)
        self.assertEqual(self.parser.last_invalid_raw, "4294967296,0,0,0,0,0")


V2_HEADER = "time_ms," + ",".join(f"ch{k}_{f}" for k in range(8)
                                  for f in ("dx", "dy", "frame_avg", "shutter", "iqa", "status"))


class V2Test(unittest.TestCase):
    """센서 출력 규격 2.6절 csv_v2: 49열, status 비트로 유효성을 정한다."""

    def setUp(self):
        self.parser = CsvParser()
        self.parser.feed(V2_HEADER)

    def row(self, *channels, time_ms=1000):
        return ",".join(map(str, (time_ms, *(v for ch in channels for v in ch))))

    def test_header_is_v2_with_8_channels(self):
        self.assertEqual((self.parser.profile, self.parser.channels, len(V2_HEADER.split(","))), ("csv_v2", 8, 49))

    def test_status_bits_set_read_ok_per_channel(self):
        ok = (3, -2, 140, 36, 90, 1031)           # 1+2+4+1024: 모션·새 품질 유효
        excluded = (-32768, -32768, -1, -1, -1, 256)  # 초기 선별 제외
        recovering = (5, 1, -1, -1, -1, 17)       # 1+16: 모션은 유효, 품질 무효
        saturated = (0, 0, 140, 36, 90, 130)      # 2+128: 구형 포화 비트, 모션 무효
        kind, payload = self.parser.feed(self.row(ok, excluded, recovering, saturated, ok, ok, ok, ok))
        self.assertEqual((kind, payload["source_profile"]), ("frame", "csv_v2"))
        chs = payload["channels"]
        self.assertEqual([c["read_ok"] for c in chs[:4]], [True, False, True, False])
        self.assertEqual((chs[1]["status"], chs[1]["dx"], chs[2]["iqa"]), (256, -32768, -1))
        self.assertFalse(any(c["suspect_fail"] for c in chs))

    def test_invalid_marker_with_motion_bit_is_not_used(self):
        bad = (-32768, -32768, 140, 36, 90, 3)
        _, payload = self.parser.feed(self.row(*[bad] * 8))
        self.assertFalse(payload["channels"][0]["read_ok"])

    def test_zero_fill_uses_independent_validity_bits_without_proto_log(self):
        channels = (
            (0, 0, 0, 0, 0, 3),       # 정상 정지/품질 0도 측정값
            (0, 0, 0, 0, 0, 256),     # 제외
            (0, 0, 0, 0, 0, 768),     # 제외 + 버스 차단
            (-2048, 2047, 0, 0, 0, 1),  # 모션만 유효
            (0, 0, 0, 255, 0, 2),     # 품질만 유효
            (0, 0, 0, 0, 0, 512),     # 버스 차단, 미획득
            (1, -1, 0, 0, 0, 513),    # 완료 모션 + 이후 버스 차단
            (0, 0, 0, 0, 0, 10),      # 오래된 품질 캐시도 품질 유효
        )
        _, payload = self.parser.feed(self.row(*channels))
        self.assertEqual([c["read_ok"] for c in payload["channels"]],
                         [True, False, False, True, False, False, True, False])
        self.assertEqual([c["quality_valid"] for c in payload["channels"]],
                         [True, False, False, False, True, False, False, True])
        self.assertEqual([tuple(c[f] for f in ("dx", "dy", "frame_avg", "shutter", "iqa", "status"))
                          for c in payload["channels"]], list(channels))

    def test_old_sentinel_and_new_zero_fill_can_share_input(self):
        old = (-32768, -32768, -1, -1, -1, 256)
        new = (0, 0, 0, 0, 0, 256)
        for invalid in (old, new):
            _, payload = self.parser.feed(self.row(*[invalid] * 8))
            self.assertTrue(all(not c["read_ok"] and not c["quality_valid"] for c in payload["channels"]))
        # 숫자로 알 수 없는 구형 품질 표시도 잘못된 bit2만으로 유효해지지 않는다.
        _, payload = self.parser.feed(self.row(*[(0, 0, -1, -1, -1, 3)] * 8))
        self.assertTrue(payload["channels"][0]["read_ok"])
        self.assertFalse(payload["channels"][0]["quality_valid"])

    def test_out_of_range_v2_rows_are_invalid(self):
        ok = (0, 0, 0, 0, 0, 3)
        for bad in ((-32767, 0, 0, 0, 0, 3), (0, 0, -2, 0, 0, 3), (0, 0, 0, 0, 0, 65536), (0, 0, 0, 0, 0, -1)):
            self.assertIsNone(self.parser.feed(self.row(bad, *[ok] * 7)), bad)
        self.assertEqual(self.parser.invalid_lines, 4)

    def test_v2_boundary_motion_is_raw_value(self):
        """2.6절: v2도 signed12 전체(-2048~2047)가 유효 원시값이다. 경계값 한 채널로 행을 버리지 않는다."""
        ok = (0, 0, 0, 0, 0, 3)
        for axis in (0, 1):
            for v in (-2048, -2047, 2047):
                ch = list(ok)
                ch[axis] = v
                kind, payload = self.parser.feed(self.row(tuple(ch), *[ok] * 7))
                self.assertEqual(kind, "frame", (axis, v))
                self.assertTrue(payload["channels"][0]["read_ok"], (axis, v))
            for v in (-2049, 2048):
                ch = list(ok)
                ch[axis] = v
                self.assertIsNone(self.parser.feed(self.row(tuple(ch), *[ok] * 7)), (axis, v))
        self.assertEqual(self.parser.invalid_lines, 4)

    def test_csv_profile_still_rejects_v2_markers(self):
        parser = CsvParser()
        parser.feed("time_ms,dx,dy,frame_avg,shutter,iqa")
        self.assertIsNone(parser.feed("1000,-32768,-32768,-1,-1,-1"))

    def test_status_on_some_channels_only_is_unknown_header(self):
        parser = CsvParser()
        parser.feed("time_ms,ch0_dx,ch0_dy,ch0_frame_avg,ch0_shutter,ch0_iqa,ch0_status,"
                    "ch1_dx,ch1_dy,ch1_frame_avg,ch1_shutter,ch1_iqa")
        self.assertIsNone(parser.channels)

    def test_detector_skips_channels_without_motion(self):
        """read_ok=false 채널은 감지 입력에서 빠진다 (-32768이 큰 이동량으로 읽히지 않음)."""
        from core.detection.model import SensorFrame
        from core.detection.validity import split_valid
        excluded = (-32768, -32768, -1, -1, -1, 256)
        _, payload = self.parser.feed(self.row(excluded, *[(1, 1, 140, 36, 90, 3)] * 7))
        for ch in payload["channels"]:
            ch["tip_dx"], ch["tip_dy"] = ch["dx"], ch["dy"]
        frame = SensorFrame.from_message({"source": "sensor:mcu0", "seq": 0, "t_host_us": 0, "payload": payload})
        valid, _ = split_valid(frame.channels)
        self.assertEqual(sorted(s.channel_id for s in valid), list(range(1, 8)))

    def test_detector_keeps_real_zero_and_skips_zero_padding(self):
        from core.detection.model import SensorFrame
        from core.detection.validity import split_valid
        _, payload = self.parser.feed(self.row((0, 0, 0, 0, 0, 768), *[(0, 0, 0, 0, 0, 3)] * 7))
        for ch in payload["channels"]:
            ch["tip_dx"], ch["tip_dy"] = ch["dx"], ch["dy"]
        frame = SensorFrame.from_message({"source": "sensor:mcu0", "seq": 0, "t_host_us": 0, "payload": payload})
        valid, invalid = split_valid(frame.channels)
        self.assertEqual([s.channel_id for s in valid], list(range(1, 8)))
        self.assertEqual([(s.channel_id, reason) for s, reason in invalid], [(0, "read_fail")])


if __name__ == "__main__":
    unittest.main()
