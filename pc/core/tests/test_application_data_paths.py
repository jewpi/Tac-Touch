"""Default demo state is separate and test inputs never use personal app data."""
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from core.application.__main__ import compose, default_data_dir


class ApplicationDataPathsTest(unittest.TestCase):
    def test_demo_default_directory_is_separate_from_live(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            with patch.dict(os.environ, {"XDG_DATA_HOME": str(root), "LOCALAPPDATA": str(root)}):
                self.assertEqual(default_data_dir(), root / "tactile-app")
                self.assertEqual(default_data_dir(demo=True), root / "tactile-app-demo")
                runtime, _, source = compose(demo=True)
                try:
                    source.tick()
                    self.assertEqual(runtime.data_dir, root / "tactile-app-demo")
                    self.assertFalse((root / "tactile-app").exists())
                finally:
                    runtime.close()

    def test_explicit_demo_directory_is_honored(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary) / "explicit"
            runtime, _, _ = compose(demo=True, data_dir=directory)
            try:
                self.assertEqual(runtime.data_dir, directory)
                self.assertEqual(len(runtime.profiles.list()), 1)
            finally:
                runtime.close()


if __name__ == "__main__":
    unittest.main()
