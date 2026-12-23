from __future__ import annotations

import base64
from contextlib import closing
import json
import os
from pathlib import Path
import tempfile

from tiance_runtime import call_host_capability, run_tool

from audio_chunks import RATE, chunks
from audio_media.common import ASRError, Budget, error_details, write_json


def transcribe(wav: bytes, budget: Budget) -> dict:
    request = {"endpoint": "transcribe", "body": {
        "filename": "audio.wav", "content_base64": base64.b64encode(wav).decode("ascii"),
    }}
    for attempt in range(3):
        try:
            result = call_host_capability("provider_auth", request, timeout_seconds=min(165, budget.remaining()))
        except RuntimeError as exc:
            raise ASRError("PROVIDER_REQUEST_FAILED", f"DeepSeek 鉴权请求失败：{exc}") from exc
        status, data = result.get("status"), result.get("data")
        if status in (429, 503) and attempt < 2:
            budget.sleep(2 ** (attempt + 1))
            continue
        if status != 200:
            error = data.get("error") if isinstance(data, dict) else None
            message = error.get("message") if isinstance(error, dict) else error
            raise ASRError("DEEPSEEK_HTTP_ERROR", f"DeepSeek 返回 HTTP {status}：{message or '识别失败'}")
        if (not isinstance(data, dict) or not isinstance(data.get("text"), str)
                or type(data.get("duration_ms")) is not int or data["duration_ms"] < 0
                or not isinstance(data.get("request_id"), str) or not data["request_id"]):
            raise ASRError("INVALID_RESPONSE", "DeepSeek 的响应缺少有效的文本、音频时长或请求编号。")
        return {key: data[key] for key in ("text", "duration_ms", "request_id")}


def paths(payload: dict) -> tuple[Path, Path]:
    if not isinstance(payload, dict) or set(payload) - {"input_path", "output_dir", "call_summary"}:
        raise ASRError("INVALID_ARGUMENTS", "请提供 input_path 和可选的 output_dir。")
    for name in ("input_path", "output_dir"):
        if name == "input_path" or name in payload:
            value = payload.get(name)
            if not isinstance(value, str) or not value.strip():
                raise ASRError("INVALID_ARGUMENTS", f"{name} 必须是非空路径。")
    workspace = os.environ.get("TIANCE_WORKSPACE_ROOT")
    source = Path(payload["input_path"]).expanduser()
    output = Path(payload.get("output_dir", ".")).expanduser()
    if not workspace and os.environ.get("TIANCE_TOOLS_ROOT") and not (source.is_absolute() and output.is_absolute()):
        raise ASRError("WORKSPACE_REQUIRED", "当前会话没有工作区，请使用绝对输入和输出路径。")
    root = Path(workspace or Path.cwd())
    source, output = (root / source).resolve(), (root / output).resolve()
    if not source.is_file():
        raise ASRError("INPUT_NOT_FOUND", f"找不到输入文件：{source}")
    return source, output


def run(payload: dict) -> dict:
    json_path = None
    segments = []
    saved_parts = 0
    try:
        source, output = paths(payload)
        manifest = Path(__file__).resolve().parents[1] / ".tool/tool.json"
        settings = json.loads(manifest.read_text(encoding="utf-8"))
        budget = Budget(settings["runtime"]["timeout_seconds"])
        position = 0
        with closing(chunks(source, budget)) as parts:
            for wav, count in parts:
                if json_path is None:
                    output.mkdir(parents=True, exist_ok=True)
                    folder = Path(tempfile.mkdtemp(prefix=source.stem[:64] + "_deepseek_", dir=output))
                    json_path = folder / "transcript.json"
                    record = {"source": str(source), "status": "partial", "segments": segments}
                    write_json(json_path, record)
                reply = transcribe(wav, budget)
                segments.append({"part": len(segments) + 1, "start_ms": round(position * 1000 / RATE),
                                 "end_ms": round((position + count) * 1000 / RATE), **reply})
                position += count
                write_json(json_path, record)
                saved_parts = len(segments)
        text = "\n".join(part["text"].strip() for part in segments if part["text"].strip())
        text_path = json_path.with_suffix(".txt")
        text_path.write_text(text + ("\n" if text else ""), encoding="utf-8")
        record.update(status="complete", duration_seconds=position / RATE)
        write_json(json_path, record)
        data = {"text_path": str(text_path), "json_path": str(json_path),
                "duration_seconds": position / RATE, "completed_parts": len(segments)}
        if len(text) <= 4000:
            data["text"] = text
        return {"ok": True, "summary": f"已转写 {position / RATE:.1f} 秒音频，共 {len(segments)} 段。", "data": data}
    except Exception as exc:
        code, message = error_details(exc)
        result = {"ok": False, "error_code": code, "error": message}
        if json_path is not None and json_path.is_file():
            result["data"] = {"json_path": str(json_path), "completed_parts": saved_parts}
        return result


if __name__ == "__main__":
    run_tool(run)
