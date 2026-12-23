"""Decode once, mix to mono and yield adjacent, bounded WAV files."""
from __future__ import annotations

import io
import wave
from contextlib import closing
from pathlib import Path

from audio_media.common import ASRError, Budget
from audio_media.media_runtime import get_av
from audio_media.silk import prepare_source


RATE = 16_000
LIMIT = 120 * RATE
WINDOW = RATE // 50  # 20 ms


def _nearby_pause(pcm: bytearray, target: int, lower: int, upper: int) -> int:
    samples = memoryview(pcm).cast("h")
    start = max(lower, target - 5 * RATE)
    end = min(upper, target + 5 * RATE)
    quiet_start = None
    candidates = []
    for i in range(start, end - WINDOW + 1, WINDOW):
        quiet = all(-500 < value < 500 for value in samples[i:i + WINDOW])
        if quiet and quiet_start is None:
            quiet_start = i
        if quiet_start is not None and (not quiet or i + 2 * WINDOW > end):
            stop = i + WINDOW if quiet else i
            if stop - quiet_start >= RATE * 0.35:
                candidates.append(max(quiet_start + WINDOW, min(target, stop - WINDOW)))
            quiet_start = None
    return min(candidates, key=lambda cut: abs(cut - target), default=target)


def _wav(pcm: bytearray, count: int) -> bytes:
    stream = io.BytesIO()
    with wave.open(stream, "wb") as writer:
        writer.setparams((1, 2, RATE, count, "NONE", "not compressed"))
        writer.writeframes(memoryview(pcm)[:count * 2])
    del pcm[:count * 2]
    return stream.getvalue()


def _samples(source: Path, budget: Budget):
    av = get_av()
    with av.open(str(source), options={"protocol_whitelist": "file"}) as media:
        if not media.streams.audio:
            raise ASRError("NO_AUDIO", "文件中没有音轨。")
        stream = media.streams.audio[0]
        resampler = av.AudioResampler(format="s16", layout="mono", rate=RATE)
        for frame in media.decode(stream):
            budget.remaining()
            # Concatenate decoded samples, including the resampler's final delayed output.
            frame.pts = None
            for part in resampler.resample(frame):
                yield bytes(part.planes[0])[:part.samples * 2]
        for part in resampler.resample(None):
            yield bytes(part.planes[0])[:part.samples * 2]


def chunks(path: Path, budget: Budget):
    pcm = bytearray()
    av = get_av()
    try:
        with prepare_source(path, budget) as source, closing(_samples(source, budget)) as frames:
            for frame in frames:
                pcm.extend(frame)
                while len(pcm) > 4 * LIMIT:
                    # Keep one part of lookahead so the final two can be balanced.
                    cut = _nearby_pause(pcm, LIMIT - 3 * RATE, LIMIT - 8 * RATE, LIMIT)
                    yield _wav(pcm, cut), cut
    except av.error.FFmpegError as exc:
        raise ASRError("INVALID_MEDIA", f"音轨读取失败，请检查文件完整性和编码（{type(exc).__name__}）。") from exc
    remaining = len(pcm) // 2
    if not remaining:
        raise ASRError("EMPTY_AUDIO", "没有读到可识别的音频采样。")
    if remaining > LIMIT:
        cut = _nearby_pause(pcm, remaining // 2, remaining - LIMIT, LIMIT)
        yield _wav(pcm, cut), cut
        remaining -= cut
    yield _wav(pcm, remaining), remaining
