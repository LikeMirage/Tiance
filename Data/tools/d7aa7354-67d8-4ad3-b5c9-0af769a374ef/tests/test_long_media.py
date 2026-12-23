"""Offline media pipeline regressions; never contact the speech service."""
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
import unittest
import wave
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "program"))
from speech_core import engine, media, parallel, remote_client
from speech_core.common import ASRError, Budget


class MediaTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32" and sys.version_info[:2] == (3, 13),
                         "Uses the packaged Windows audio runtime")
    def test_pcm_seek_keeps_samples_at_the_requested_offset(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "offset.wav"
            with wave.open(str(source), "wb") as output:
                output.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
                for value in range(1, 6):
                    output.writeframes(value.to_bytes(2, "little") * 8000)
            part = media.prepare_part(source, media.probe(source), 3, 1, Path(tmp), Budget(20))
            self.assertAlmostEqual(media.probe(part).duration, 1.0)
            with media.get_av().open(str(part)) as reader:
                frame = next(reader.decode(audio=0))
                self.assertEqual(int.from_bytes(bytes(frame.planes[0])[:2], "little"), 4)

    def test_over_four_hours_and_frame_aligned_boundaries(self):
        for duration in (601, 14401, 18000, 28801):
            parts = media.plan_parts(duration, frame_seconds=1024 / 48000)
            self.assertEqual(len(parts), (duration + 599) // 600)
            self.assertAlmostEqual(sum(dt for _, dt in parts), duration)
            self.assertTrue(all(0 < dt <= 601 for _, dt in parts))
            for (left, length), (right, _) in zip(parts, parts[1:]):
                self.assertAlmostEqual(left + length, right)

    def test_video_temp_files_survive_submission_and_waves_merge_in_order(self):
        lock = threading.Lock()
        first_wave = threading.Barrier(10, timeout=10)
        active = peak = 0
        paths = []

        def prepare(source, info, start, length, tmp, budget):
            path = tmp / ("audio.m4a" if start == 0 else "audio.flac")
            path.write_text(str(int(start)))
            paths.append(path)
            return path

        class Cloud:
            warnings = []
            def __init__(self, budget): pass
            def __enter__(self): return self
            def __exit__(self, *_): pass

            def recognize(self, path):
                nonlocal active, peak
                with lock:
                    active += 1
                    peak = max(peak, active)
                text = path.read_text()
                if int(text) < 6000:
                    first_wave.wait()
                time.sleep(0.03 if path.suffix == ".m4a" else 0.005)
                with lock:
                    active -= 1
                return {"data": {"utterances": [{"text": text, "start_time": 0, "end_time": 100}]}}

        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "video.mp4"
            source.write_bytes(b"synthetic")
            with patch.object(engine, "probe", return_value=media.MediaInfo(18000, False)), \
                    patch.object(engine, "refine_parts", side_effect=lambda s, i, p, b: (p, {})), \
                    patch.object(parallel, "prepare_part", side_effect=prepare):
                result = engine.run({"input_path": str(source), "output_dir": tmp},
                                    client_factory=Cloud, budget=Budget(30))
            self.assertTrue(result["ok"], result)
            self.assertEqual(result["data"]["part_count"], 30)
            self.assertEqual(peak, 10)
            self.assertEqual(len(paths), 30)
            self.assertTrue(all(not p.exists() for p in paths))
            output = Path(result["data"]["output_dir"]) / "video.json"
            data = json.loads(output.read_text(encoding="utf8"))
            self.assertEqual([row["startMs"] for row in data], [i * 600000 for i in range(30)])
            self.assertEqual([row["text"] for row in data], [str(i * 600) for i in range(30)])

    def test_no_standalone_cloud_access(self):
        with patch.dict("os.environ", {}, clear=True), patch.object(remote_client.subprocess, "run") as execute:
            with self.assertRaises(ASRError) as exc:
                remote_client.ServiceClient(Budget(5)).recognize(Path(__file__))
            self.assertEqual(exc.exception.code, "HOST_REQUIRED")
            execute.assert_not_called()

    def test_retry_only_on_explicit_throttling_with_new_proof(self):
        responses = [
            type("Reply", (), {"stdout": b'{"error_code":"RATE_LIMITED","retry_after":1}', "returncode": 1}),
            type("Reply", (), {"stdout": b'{"ok":true,"result":{"data":{}}}', "returncode": 0}),
        ]
        with patch.object(remote_client, "_issue_proof", side_effect=[b"one", b"two"]), \
             patch.object(remote_client.subprocess, "run", side_effect=responses) as call, \
             patch.object(Budget, "sleep") as delay:
            result = remote_client.ServiceClient(Budget(10)).recognize(Path(__file__))
            self.assertEqual(result, {"data": {}})
            delay.assert_called_once()
            self.assertEqual([c.kwargs["input"] for c in call.call_args_list], [b"one", b"two"])
            for c in call.call_args_list:
                self.assertNotIn("TIANCE_HOST_CAPABILITY_TOKEN", c.kwargs["env"])
