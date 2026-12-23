import base64
import importlib.util
import io
import json
from pathlib import Path
import struct
import wave

import pytest

from tests.formal_tool_paths import resolve_formal_tool_root


@pytest.fixture
def tool(tmp_path, monkeypatch):
    program = resolve_formal_tool_root("deepseek_official_asr") / "program"
    monkeypatch.syspath_prepend(str(program))
    monkeypatch.setenv("TIANCE_WORKSPACE_ROOT", str(tmp_path))
    spec = importlib.util.spec_from_file_location("deepseek_asr_entry", program / "main.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write_wave(path, seconds, channels=1):
    with wave.open(str(path), "wb") as writer:
        writer.setparams((channels, 2, 16000, 0, "NONE", ""))
        one_second = (struct.pack("<hh", 0, 4000) if channels == 2 else struct.pack("<h", 700)) * 16000
        for _ in range(seconds):
            writer.writeframesraw(one_second)
        writer.writeframesraw(one_second[:2 * channels])


def test_long_stereo_covers_tail_and_preserves_right_channel(tool, tmp_path, monkeypatch):
    write_wave(tmp_path / "录音.wav", 260, 2)
    sizes = []

    def recognize(capability, payload, *, timeout_seconds):
        assert capability == "provider_auth" and payload["endpoint"] == "transcribe"
        wav = base64.b64decode(payload["body"]["content_base64"], validate=True)
        assert len(wav) < 8 * 1024 * 1024
        with wave.open(io.BytesIO(wav), "rb") as audio:
            assert (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) == (1, 2, 16000)
            samples = audio.getnframes()
            assert 0 < samples <= 120 * 16000
            assert max(memoryview(audio.readframes(samples)).cast("h")) > 0
            sizes.append(samples)
        return {"status": 200, "data": {"text": str(len(sizes)), "duration_ms": round(samples / 16),
                                         "request_id": str(len(sizes))}}

    monkeypatch.setattr(tool, "call_host_capability", recognize)
    result = tool.run({"input_path": "录音.wav"})
    assert result["ok"], result
    assert sum(sizes) == 260 * 16000 + 1
    assert result["data"]["text"].splitlines() == ["1", "2", "3"]
    record = json.loads(Path(result["data"]["json_path"]).read_text(encoding="utf-8"))
    assert record["status"] == "complete"
    assert all(a["end_ms"] == b["start_ms"] for a,b in zip(record["segments"], record["segments"][1:]))


def test_failed_second_part_leaves_first_result(tool, tmp_path, monkeypatch):
    write_wave(tmp_path / "speech.wav", 120)
    replies = iter([{"status": 200, "data": {"request_id": "one", "text": "第一段", "duration_ms": 60000}},
                    {"status": 402, "data": {"error": {"message": "余额不足"}}}])
    monkeypatch.setattr(tool, "call_host_capability", lambda *args, **kwargs: next(replies))
    result = tool.run({"input_path": "speech.wav"})
    assert not result["ok"] and "402" in result["error"]
    record = json.loads(Path(result["data"]["json_path"]).read_text(encoding="utf-8"))
    assert record["status"] == "partial" and record["segments"][0]["text"] == "第一段"


@pytest.mark.parametrize("fixture", ["video-audio.mkv", "tone.silk"])
def test_existing_media_fixtures_convert_to_wav(tool, fixture):
    media = resolve_formal_tool_root("speech_transcribe") / "tests/fixtures" / fixture
    parts = list(tool.chunks(media, tool.Budget(30)))
    assert len(parts) == 1 and parts[0][0].startswith(b"RIFF") and parts[0][1] > 0
