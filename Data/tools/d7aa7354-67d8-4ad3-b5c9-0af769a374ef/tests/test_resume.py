"""Offline, per-part network and checkpoint regressions. Never send an audio file."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "program"))
from speech_core import checkpoints, engine, media, parallel, remote_client
from speech_core.common import ASRError, Budget


def reply(payload, code=0):
    return SimpleNamespace(stdout=json.dumps(payload).encode(), returncode=code)


class ResumeTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.source = self.root / "会议[1].mp4"
        self.source.write_bytes(b"synthetic")
        self.args = {"input_path": str(self.source), "output_dir": str(self.root),
                     "formats": ["json", "txt", "srt", "ass"]}
        self.attempts = []
        self.prepared = []
        self.failures = 0
        self.enterContext(patch.object(engine, "probe", return_value=media.MediaInfo(2391.68, False)))
        self.refine = self.enterContext(patch.object(engine, "refine_parts", return_value=(
            [(0, 599.3), (599.3, 594.6), (1193.9, 599.4), (1793.3, 598.38)], {})))
        self.enterContext(patch.object(parallel, "prepare_part", side_effect=self.prepare))
        self.enterContext(patch.object(remote_client, "_issue_proof", side_effect=lambda *a: uuid4().bytes))
        self.enterContext(patch.object(remote_client.subprocess, "run", side_effect=self.request))
        self.sleep = self.enterContext(patch.object(Budget, "sleep"))

    def prepare(self, source, info, start, length, directory, budget):
        number = 1 + round(start / 600)
        self.prepared.append(number)
        path = directory / "audio.m4a"
        path.write_text(str(number))
        return path

    def request(self, cmd, **kwargs):
        path = Path(cmd[1])
        number = int(path.read_text())
        self.attempts.append((number, kwargs["input"], path))
        if number == 4 and self.failures:
            self.failures -= 1
            raise subprocess.TimeoutExpired(cmd, 360)
        row = {"text": str(number), "start_time": 5, "end_time": 100}
        return reply({"ok": True, "result": {"data": {"utterances": [row]}}})

    def run_job(self, args=None):
        return engine.run(args or self.args, budget=Budget(60))

    def fail_last(self):
        self.failures = 4
        answer = self.run_job()
        self.assertEqual(answer["error_code"], "TIMEOUT", answer)
        self.assertEqual(answer["data"]["completed_parts"], 3)
        self.assertEqual(answer["data"]["network_retries"], 3)
        self.assertEqual([x["part_number"] for x in answer["data"]["failed_parts"]], [4])
        self.assertEqual(Counter(n for n, _, _ in self.attempts), {1: 1, 2: 1, 3: 1, 4: 4})
        self.attempts.clear()
        self.prepared.clear()
        return Path(answer["data"]["job_file"])

    def test_retries_only_part_four_with_new_proof_and_live_cut(self):
        self.failures = 2
        r = self.run_job()
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["data"]["network_retries"], 2)
        self.assertEqual(Counter(n for n, _, _ in self.attempts), {1: 1, 2: 1, 3: 1, 4: 3})
        self.assertEqual(len({proof for _, proof, path in self.attempts}), 6)
        self.assertTrue(all(not p.exists() for _, _, p in self.attempts))
        self.assertEqual(len(self.prepared), 4)

    def test_auto_resume_fourth_only_and_preserve_real_offsets(self):
        f = self.fail_last()
        first = f.parent / "parts/0001.raw.json"
        first_time = first.stat().st_mtime_ns
        r = self.run_job()
        self.assertTrue(r["ok"], r)
        self.assertEqual(Path(r["data"]["job_file"]), f)
        self.assertEqual(r["data"]["reused_parts"], 3)
        self.assertEqual(self.prepared, [4])
        self.assertEqual([x[0] for x in self.attempts], [4])
        self.assertEqual(self.refine.call_count, 1)
        self.assertEqual(first.stat().st_mtime_ns, first_time)
        rows = json.loads((f.parent / "会议[1].json").read_text(encoding="utf8"))
        self.assertEqual([row["text"] for row in rows], ["1", "2", "3", "4"])
        self.assertEqual([row["startMs"] for row in rows], [5, 599305, 1193905, 1793305])

    def test_explicit_resume_recovers_missing_or_corrupt_results_and_running_state(self):
        f = self.fail_last()
        job = json.loads(f.read_bytes())
        job["status"] = "running"
        f.write_text(json.dumps(job))
        (f.parent / "parts/0001.raw.json").unlink()
        (f.parent / "parts/0003.raw.json").write_bytes((f.parent / "parts/0002.raw.json").read_bytes())
        r = self.run_job({"input_path": str(self.source), "resume_job": str(f)})
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["data"]["reused_parts"], 1)
        self.assertCountEqual(self.prepared, [1, 3, 4])
        self.assertEqual(len(r["data"]["files"]), 4)

    def test_invalid_plan_or_changed_input_cannot_rewrite_checkpoint(self):
        f = self.fail_last()
        job = json.loads(f.read_bytes())
        job["parts"][1]["offset_ms"] = 0
        f.write_text(json.dumps(job))
        saved = f.read_bytes()
        args = {**self.args, "resume_job": str(f)}
        self.assertEqual(self.run_job(args)["error_code"], "INVALID_JOB")
        stamp = self.source.stat().st_mtime_ns
        self.source.write_bytes(b"SYNTHETIC")
        os.utime(self.source, ns=(stamp, stamp))
        self.assertEqual(self.run_job(args)["error_code"], "INPUT_CHANGED")
        self.assertFalse(self.attempts)
        self.assertEqual(f.read_bytes(), saved)

    def test_corrupt_result_is_not_reused_after_second_failure(self):
        f = self.fail_last()
        job = json.loads(f.read_bytes())
        # The fourth part produced a file, but it belongs to a different cut.
        part = job["parts"][3]
        part.update(raw_result="parts/0004.raw.json", raw_sha256="0" * 64, status="completed")
        (f.parent / part["raw_result"]).write_bytes((f.parent / "parts/0001.raw.json").read_bytes())
        f.write_text(json.dumps(job))
        self.failures = 4
        args = {**self.args, "output_dir": str(f.parent)}
        self.assertFalse(self.run_job(args)["ok"])
        self.prepared.clear()
        self.assertTrue(self.run_job(args)["ok"])
        self.assertEqual(self.prepared, [4])

    def test_recover_after_export_failure_without_any_network_or_prepare(self):
        with patch.object(engine, "write_outputs", side_effect=OSError()):
            first = self.run_job()
        self.assertFalse(first["ok"])
        self.attempts.clear()
        self.prepared.clear()
        r = self.run_job()
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["data"]["reused_parts"], 4)
        self.assertFalse(self.attempts or self.prepared)

    def test_legacy_and_concurrent_resumes(self):
        f = self.fail_last()
        job = json.loads(f.read_bytes())
        job["schema_version"] = 4
        del job["source_sha256"]
        for p in job["parts"]:
            p.pop("raw_sha256", None)
        f.write_text(json.dumps(job))
        with checkpoints.locked(f.parent):
            self.assertEqual(self.run_job()["error_code"], "JOB_BUSY")
        r = self.run_job()
        self.assertTrue(r["ok"], r)
        self.assertEqual(self.prepared, [4])

    def test_native_transport_and_non_retryable_errors(self):
        for code in ("UNAUTHORIZED", "INPUT", "SIZE", "HOST_REQUIRED"):
            with patch.object(remote_client.subprocess, "run",
                              return_value=reply({"error_code": code}, 1)) as proc:
                with self.assertRaises(ASRError) as err:
                    remote_client.ServiceClient(Budget(30)).recognize(self.source)
                self.assertEqual(err.exception.code, code)
                self.assertEqual(proc.call_count, 1)
        responses = [reply({"error_code": "NETWORK"}, 1), SimpleNamespace(stdout=b"{", returncode=1),
                     reply({"error_code": "SERVICE_ERROR"}, 1),
                     reply({"ok": True, "result": {"data": {"utterances": []}}})]
        with patch.object(remote_client.subprocess, "run", side_effect=responses) as proc:
            client = remote_client.ServiceClient(Budget(60))
            client.recognize(self.source)
            self.assertEqual(proc.call_count, 4)
            self.assertEqual(client.network_retries, 3)
