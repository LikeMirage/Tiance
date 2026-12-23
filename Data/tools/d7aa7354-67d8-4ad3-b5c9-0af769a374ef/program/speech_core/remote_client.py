"""Upload one prepared audio part with an expiring proof from the Tiance host."""
from __future__ import annotations

import hashlib
import json
import os
import random
import subprocess
import sys
from pathlib import Path

from .common import ASRError
from .media import MAX_UPLOAD_BYTES

_CLIENT_EXE = Path(__file__).resolve().parent.parent / "asr" / "tiance-asr.exe"
NETWORK_DELAYS = (2, 5, 12)


def _issue_proof(size: int, digest: str, budget) -> bytes:
    if not os.environ.get("TIANCE_HOST_CAPABILITY_TOKEN"):
        raise ASRError("HOST_REQUIRED", "请通过已更新的天策调用语音转写。")
    try:
        from tiance_runtime import call_host_capability
        result = call_host_capability(
            "speech_transcription", {"size": size, "sha256": digest},
            timeout_seconds=min(10.0, budget.remaining()),
        )
        proof = result["proof"]
        if not isinstance(proof, str) or not proof.startswith("v2.") or len(proof) != 305:
            raise ValueError
        return (proof + "\n").encode("ascii")
    except (ImportError, RuntimeError, ValueError, TypeError, KeyError):
        raise ASRError("HOST_REQUIRED", "未取得天策的转写授权，请检查版本并重启天策。") from None


class ServiceClient:
    def __init__(self, budget):
        self.budget = budget
        self.warnings: list[str] = []
        self.network_retries = 0

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def recognize(self, audio: Path) -> dict:
        if not _CLIENT_EXE.is_file():
            raise ASRError("DEPENDENCY_MISSING", "缺少语音转写客户端。")
        size = audio.stat().st_size
        if not 0 < size <= MAX_UPLOAD_BYTES:
            raise ASRError("SIZE", "音频为空或超过 90 MiB。")
        with audio.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        # The relay joins requests for the same authenticated device and audio
        # digest. Never replay the proof: each attempt requires a fresh nonce.
        throttles = 0
        while True:
            try:
                payload = self._request(audio, size, digest)
            except ASRError as exc:
                if exc.code not in ("TIMEOUT", "NETWORK", "GATEWAY") or self.network_retries >= len(NETWORK_DELAYS):
                    raise
                delay = NETWORK_DELAYS[self.network_retries] + random.random()
                if self.budget.remaining() <= delay + 1:
                    raise
                self.network_retries += 1
                print(f"分段网络异常，{delay:.1f} 秒后第 {self.network_retries} 次重试。", file=sys.stderr)
                self.budget.sleep(delay)
                continue
            code = payload.get("error_code")
            if code == "RATE_LIMITED":
                wait = payload.get("retry_after")
                wait = wait if type(wait) is int and wait > 0 else 5
                if throttles >= 4 or wait > 65 or wait + 1 >= self.budget.remaining():
                    raise ASRError("RATE_LIMITED", f"请求过于频繁，请在 {wait} 秒后重试。")
                throttles += 1
                self.budget.sleep(wait + random.random())
                continue
            if code == "UNAUTHORIZED":
                raise ASRError(code, "设备授权已失效，请检查系统时间并通过天策重试。")
            if payload.get("ok") is not True:
                raise ASRError(code or "SERVICE_ERROR", f"转写失败：{payload.get('error', '服务暂不可用')}")
            if not isinstance(payload.get("result"), dict):
                raise ASRError("INVALID_RESPONSE", "转写服务返回结果格式错误。")
            warnings = payload.get("warnings")
            if isinstance(warnings, list):
                self.warnings.extend(item for item in warnings if isinstance(item, str))
            return payload["result"]

    def _request(self, audio, size, digest):
        proof = _issue_proof(size, digest, self.budget)
        try:
            proc = subprocess.run(
                [str(_CLIENT_EXE), str(audio)], input=proof, capture_output=True,
                env={k: v for k, v in os.environ.items() if not k.upper().startswith("TIANCE_")},
                timeout=min(self.budget.remaining(), 360.0),
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        except subprocess.TimeoutExpired:
            raise ASRError("TIMEOUT", "等待转写服务超时。") from None
        except OSError as exc:
            raise ASRError("LOCAL_ERROR", f"无法启动转写客户端（{type(exc).__name__}）。") from exc
        try:
            payload = json.loads(proc.stdout)
        except ValueError:
            # WinHTTP may stop after a partial response body on disconnect.
            if proc.returncode == 1:
                raise ASRError("NETWORK", "转写服务响应中断。") from None
            raise ASRError("INVALID_RESPONSE", "转写服务未返回有效结果。") from None
        if not isinstance(payload, dict) or (proc.returncode and payload.get("ok") is True):
            raise ASRError("INVALID_RESPONSE", "转写服务返回结果格式错误。")
        if payload.get("error_code") in ("NETWORK", "TIMEOUT"):
            raise ASRError(payload["error_code"], "转写服务网络连接超时或中断。")
        if proc.returncode and payload.get("error_code") == "SERVICE_ERROR":
            raise ASRError("GATEWAY", "转写服务暂时不可用。")
        return payload
