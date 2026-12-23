"""Select an unfinished local job, validate its cut plan and reuse only intact results."""
from __future__ import annotations

import hashlib
import json
import math
import os
import tempfile
from contextlib import contextmanager
from pathlib import Path

from .common import ASRError
from .export import segments


def source_digest(source, budget):
    digest = hashlib.sha256()
    with source.open("rb") as stream:
        while block := stream.read(4 * 1024 * 1024):
            budget.remaining()
            digest.update(block)
    return digest.hexdigest()


def _matches(job, source, fingerprint, digest, duration):
    if (not isinstance(job, dict) or job.get("schema_version") not in (4, 5, 6)
            or job.get("error_code") == "INPUT_CHANGED"):
        return False
    if not isinstance(job.get("input_path"), str) or Path(job["input_path"]) != source:
        return False
    if job.get("source_bytes") != fingerprint[0] or job.get("duration_seconds") != duration:
        return False
    # Older tools recorded only path, size, modification time and duration.
    if job["schema_version"] < 6:
        return job.get("source_mtime_ns") == fingerprint[1]
    return job.get("source_sha256") == digest


def _read(root):
    path = root / "job.json"
    if root.resolve() != root or path.is_symlink() or (root / "parts").resolve() != root / "parts":
        raise ASRError("INVALID_JOB", "续转目录或记录不能是链接。")
    if not (root / "parts").is_dir() or path.stat().st_size > 32 * 1024 * 1024:
        raise ASRError("INVALID_JOB", "任务目录不完整或记录过大。")
    return json.loads(path.read_text(encoding="utf-8-sig"))


def select_root(source, output, requested, match):
    prefix = source.stem + "_asr_"
    if requested:
        if requested.name != "job.json" or output not in (requested.parent.parent, requested.parent):
            raise ASRError("INVALID_JOB", "请提供当前输出目录中对应的 job.json。")
        if not requested.parent.name.startswith(prefix) or not requested.is_file() or requested.is_symlink():
            raise ASRError("INVALID_JOB", "续转记录不存在或不属于此文件。")
        return requested.parent, True
    candidates = []
    if output.name.startswith(prefix) and (output / "job.json").is_file():
        # A caller can pass the exact result directory from the failed response.
        job = _read(output)
        if not match(job):
            raise ASRError("INPUT_CHANGED", "目标任务与当前源文件不匹配。")
        return output, True
    # Do not glob the input filename: brackets in a video name are literal.
    for root in output.iterdir():
        if not root.name.startswith(prefix) or not root.is_dir():
            continue
        try:
            candidates.append(((root / "job.json").stat().st_mtime_ns, root))
        except OSError:
            continue
    for _, root in sorted(candidates, reverse=True):
        try:
            job = _read(root)
        except (ASRError, ValueError, OSError):
            continue
        if not match(job):
            continue
        if job.get("status") == "completed":
            break
        if job.get("status") in ("failed", "running") and job.get("parts"):
            return root, True
    root = Path(tempfile.mkdtemp(prefix=prefix, dir=output))
    (root / "parts").mkdir()
    return root, False


@contextmanager
def locked(root):
    lockfile = root / ".resume.lock"
    if lockfile.is_symlink():
        raise ASRError("INVALID_JOB", "非法任务锁。")
    with lockfile.open("a+b") as f:
        try:
            if os.name == "nt":
                import msvcrt
                f.seek(0)
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            raise ASRError("JOB_BUSY", "任务正在转写，请勿并发续转同一份任务。") from exc
        yield  # Closing the file also releases the lock, including on process exit.


def open_job(source, output, requested, fingerprint, digest, duration, stack):
    def matches(job):
        return _matches(job, source, fingerprint, digest, duration)
    root, existing = select_root(source, output, requested, matches)
    stack.enter_context(locked(root))
    if not existing:
        return root, None
    try:
        job = _read(root)
    except (OSError, ValueError) as exc:
        raise ASRError("INVALID_JOB", "无法解析指定的任务记录。") from exc
    if not matches(job):
        raise ASRError("INPUT_CHANGED", "源文件与任务记录不一致，请核对输入和续转路径。")
    if job.get("status") == "completed":
        raise ASRError("JOB_COMPLETED", "该任务已完成，请直接使用原目录内的输出文件。")
    if job.get("status") not in ("failed", "running"):
        raise ASRError("INVALID_JOB", "任务状态无效。")
    return root, job


def restore(root, job, duration, expected_count, budget):
    saved = job.get("parts")
    if not isinstance(saved, list) or len(saved) != expected_count:
        raise ASRError("INVALID_JOB", "分段数与音频时长不匹配。")
    previous = 0.0
    parts = []
    for index, old in enumerate(saved, 1):
        budget.remaining()
        if not isinstance(old, dict) or old.get("part_number") != index:
            raise ASRError("INVALID_JOB", "分段编号异常。")
        start, length = old.get("start_seconds"), old.get("duration_seconds")
        if (not all(type(x) in (int, float) and math.isfinite(x) for x in (start, length))
                or not 0 < length <= 720 or abs(start - previous) > 1e-6
                or old.get("offset_ms") != round(start * 1000)):
            raise ASRError("INVALID_JOB", "分段边界或时间戳无效。")
        previous = start + length
        part = dict(part_number=index, start_seconds=start, offset_ms=round(start * 1000),
                    duration_seconds=length, status="pending")
        parts.append(part)
        # Never use a path supplied by job.json. A crash can also leave a
        # complete atomic raw file just before its 'completed' checkpoint.
        relative = f"parts/{index:04d}.raw.json"
        raw = root / relative
        if raw.is_symlink():
            raise ASRError("INVALID_JOB", "分段文件不能是链接。")
        if not raw.is_file():
            continue
        part["invalid_raw"] = True
        if old.get("raw_result") != relative:
            # Recover only a newly saved file whose completion record was
            # interrupted. A previously rejected raw file must stay rejected.
            if (old.get("status") != "uploading" or old.get("raw_result")
                    or old.get("invalid_raw") or old.get("raw_sha256")):
                continue
        try:
            if raw.stat().st_size > 128 * 1024 * 1024:
                continue
            data = raw.read_bytes()
            checksum = hashlib.sha256(data).hexdigest()
            if old.get("raw_sha256", checksum) != checksum:
                continue
            count = sum(1 for _ in segments(json.loads(data), part["offset_ms"]))
            if old.get("segments", count) != count:
                continue
        except (ASRError, ValueError, TypeError, AttributeError, OverflowError, RecursionError):
            continue
        part.pop("invalid_raw")
        for key in ("audio_processing", "upload_bytes", "retries"):
            if key in old:
                part[key] = old[key]
        part.update(status="completed", raw_result=relative, raw_sha256=checksum, segments=count)
    if abs(previous - duration) > 1e-6:
        raise ASRError("INVALID_JOB", "分段没有覆盖完整音轨。")
    return parts
