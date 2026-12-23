"""Run in the tool root: python -m unittest discover -s tests -v."""
import json
from pathlib import Path
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = json.loads((ROOT / ".tool/tool.json").read_text(encoding="utf-8"))


class ContractTests(unittest.TestCase):
    def assert_invalid_arguments(self, payload):
        # Exercise the same stdin/stdout contract used by the desktop runner.
        process = subprocess.run(
            [sys.executable, "-B", MANIFEST["runtime"]["entry"]],
            cwd=ROOT,
            input=json.dumps(payload),
            capture_output=True,
            encoding="utf-8",
            timeout=15,
        )
        self.assertEqual(process.returncode, 1, process.stderr)
        result = json.loads(process.stdout)
        self.assertIs(result["ok"], False)
        self.assertEqual(result["error_code"], "INVALID_ARGUMENTS")
        return result["error"]

    def test_missing_input_path(self):
        self.assertIn("input_path", self.assert_invalid_arguments({}))

    def test_unknown_parameter(self):
        self.assert_invalid_arguments({"input_path": "missing.wav", "unexpected": True})

    def test_manifest_exists(self):
        self.assertEqual(MANIFEST["name"], "speech_transcribe")
        self.assertTrue((ROOT / MANIFEST["runtime"]["entry"]).is_file())
        self.assertNotIn("permissions", MANIFEST["files"])


if __name__ == "__main__":
    unittest.main()
