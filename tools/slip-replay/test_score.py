"""합성 Motion v1 기록으로 재생·채점이 기대값과 맞는지 확인한다 (S15P31C105-360)."""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import score  # noqa: E402

IDENTITY = "#MOTION v=1 layout=mot6010_mux layout_rev=1 algo=none algo_rev=0 status_v=1 channels=0,1,2,3,4,5,6,7"
HEADER = "time_ms,frame_seq," + ",".join(f"ch{c}_raw_dx,ch{c}_raw_dy,ch{c}_iqa,ch{c}_status" for c in range(8))


def recording(path: Path, dx_at, end_ms: int = 3000, extra=None, skip=()) -> Path:
    """Only ch4 (right tip) is admitted and valid; dx_at(t) gives its dx per 10 ms row.

    extra maps a time to lines inserted before that row; rows at times in skip are left out (frame_seq still counts).
    """
    lines = [IDENTITY, HEADER]
    for seq, t in enumerate(range(0, end_ms + 1, 10), start=1):
        lines += (extra or {}).get(t, [])
        if t in skip:
            continue
        cells = [str(t), str(seq)]
        for ch in range(8):
            cells += [str(dx_at(t)), "0", "90", "7"] if ch == 4 else ["", "", "", "0"]
        lines.append(",".join(cells))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


def right_rows(binary, path):
    return {int(r["time_ms"]): r for r in score.scores(binary, path)}


class ReplayScoringTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dir = tempfile.TemporaryDirectory()
        cls.binary = score.build(Path(cls.dir.name))

    @classmethod
    def tearDownClass(cls):
        cls.dir.cleanup()

    def replay(self, name, dx_at, threshold=0.1, hold=1, release=5):
        path = recording(Path(self.dir.name) / name, dx_at)
        return path, score.slip_starts(score.scores(self.binary, path), "right", threshold, hold, release)

    def test_firmware_window_sets_the_first_detection_frame(self):
        # 10 counts per 10 ms = 1000 counts/s from 1000 ms. Score 0.1 needs a 0.3 s average of 480: the 15th
        # moving row (1140 ms), since 14 of 30 rows average 467 and 15 average 500.
        path, starts = self.replay("onset.csv", lambda t: 10 if 1000 <= t < 2000 else 0)
        self.assertEqual(starts[0], 1140)
        label = score.Label(path.name, "right", True, 1000, 2000, 300)
        result = score.grade(label, starts)
        self.assertEqual((result.true_positive, result.missed, result.false_positive, result.latency_ms), (1, 0, 0, 140))

    def test_hold_adds_one_row_per_extra_frame(self):
        _, starts = self.replay("hold.csv", lambda t: 10 if 1000 <= t < 2000 else 0, hold=3)
        self.assertEqual(starts[0], 1160)

    def test_slow_motion_below_the_floor_is_missed(self):
        path, starts = self.replay("slow.csv", lambda t: 1 if 1000 <= t < 2000 else 0)  # 100 counts/s
        self.assertEqual(starts, [])
        result = score.grade(score.Label(path.name, "right", True, 1000, 2000, 300), starts)
        self.assertEqual((result.true_positive, result.missed, result.latency_ms), (0, 1, None))

    def test_slip_in_a_no_slip_recording_and_late_restart_are_false_positives(self):
        path, starts = self.replay("late.csv", lambda t: 10 if 1000 <= t < 1500 or 2600 <= t < 2900 else 0)
        self.assertEqual(len(starts), 2)
        occurred = score.grade(score.Label(path.name, "right", True, 1000, 1500, 300), starts)
        self.assertEqual((occurred.true_positive, occurred.false_positive), (1, 1))
        quiet = score.grade(score.Label(path.name, "right", False), starts)
        self.assertEqual((quiet.false_positive, quiet.missed), (2, 0))

    def test_auto_label_uses_raw_motion_only(self):
        path = recording(Path(self.dir.name) / "auto.csv", lambda t: 5 if 1200 <= t < 1800 else 0)
        label = score.auto_label(path, "right")
        self.assertEqual((label.occurred, label.start_ms, label.end_ms), (True, 1200, 1790))
        quiet = score.auto_label(recording(Path(self.dir.name) / "quiet.csv", lambda t: 0), "right")
        self.assertFalse(quiet.occurred)

    def test_capture_prefix_column_is_accepted(self):
        path = recording(Path(self.dir.name) / "prefixed.csv", lambda t: 10 if 1000 <= t < 2000 else 0)
        lines = path.read_text(encoding="utf-8").splitlines()
        prefixed = lines[:2] + [f"0.{i:03d},{line}" for i, line in enumerate(lines[2:])]
        path.write_text("\n".join(prefixed) + "\n", encoding="utf-8")
        starts = score.slip_starts(score.scores(self.binary, path), "right", 0.1, 1, 5)
        self.assertEqual(starts[0], 1140)

    def test_committed_full_end_resets_like_the_firmware(self):
        end = "#FULL event=END id=0123456789abcdef0123456789abcdef result=complete committed=1 incomplete=0 pass=8 fail=0 not_tested=0"
        path = recording(Path(self.dir.name) / "full.csv", lambda t: 10, extra={1500: [end]})
        rows = right_rows(self.binary, path)
        self.assertEqual(rows[1490]["right_cps"], "1000")
        self.assertEqual((rows[1500]["right_cps"], rows[1500]["right_channels"]), ("", "0"))  # discarded scan
        self.assertEqual((rows[1510]["right_cps"], rows[1510]["right_channels"]), ("", "0"))  # first pair only
        self.assertEqual(rows[1520]["right_cps"], "1000")

    def test_header_sent_again_does_not_reset(self):
        path = recording(Path(self.dir.name) / "header.csv", lambda t: 10, extra={1500: [IDENTITY, HEADER]})
        rows = right_rows(self.binary, path)
        self.assertEqual((rows[1500]["right_cps"], rows[1500]["right_channels"]), ("1000", "1"))

    def test_frame_seq_gap_breaks_pairs_instead_of_halving_the_speed(self):
        path = recording(Path(self.dir.name) / "gap.csv", lambda t: 10, skip={1500})
        with path.open("rb") as stream:
            done = score.subprocess.run([str(self.binary)], stdin=stream, capture_output=True, check=True)
        self.assertIn("missing rows: 1", done.stderr.decode())
        rows = right_rows(self.binary, path)
        self.assertEqual(rows[1510]["right_channels"], "0")  # the row after the gap is not paired
        self.assertEqual(rows[1520]["right_cps"], "1000")  # the window never sees a half-speed entry

    def test_labels_reject_unknown_kind_or_tip_and_skip_unclear(self):
        labels = Path(self.dir.name) / "labels.csv"
        labels.write_text("file,tip,kind,S_ms,E_ms\na.csv,right,판단 어려움,,\nb.csv,right,미발생,,\n", encoding="utf-8")
        self.assertEqual([(l.file, l.occurred) for l in score.read_labels(labels)], [("b.csv", False)])
        labels.write_text("file,tip,kind,S_ms,E_ms\na.csv,right,occured,,\n", encoding="utf-8")
        with self.assertRaises(ValueError):
            score.read_labels(labels)
        labels.write_text("file,tip,kind,S_ms,E_ms\na.csv,middle,미발생,,\n", encoding="utf-8")
        with self.assertRaises(ValueError):
            score.read_labels(labels)

    def test_t0_drops_slip_starts_before_scoring_begins(self):
        label = score.Label("x.csv", "right", False, t0_ms=1000)
        self.assertEqual(score.grade(label, [500, 1200]).false_positive, 1)

    def test_same_file_name_in_two_folders_is_refused(self):
        a = Path(self.dir.name) / "a"; b = Path(self.dir.name) / "b"
        a.mkdir(exist_ok=True); b.mkdir(exist_ok=True)
        recording(a / "rec.csv", lambda t: 0); recording(b / "rec.csv", lambda t: 10)
        self.assertEqual(score.main(["--auto-label", str(a / "rec.csv"), str(b / "rec.csv")]), 2)


if __name__ == "__main__":
    unittest.main()
