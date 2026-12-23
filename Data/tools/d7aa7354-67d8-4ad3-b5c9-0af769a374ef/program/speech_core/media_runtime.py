"""Load this host's audio-only build on its supported Python and platform."""
from __future__ import annotations

import importlib
import sys
import sysconfig
from functools import lru_cache
from pathlib import Path

from .common import ASRError


def stream_start(reader, stream):
    # WAV's PCM timestamps use a zero-based sample index even when FFmpeg
    # omits start_time. Seek directly instead of decoding every earlier part.
    if (stream.start_time is None and reader.format.name == "wav"
            and stream.codec_context.name.startswith("pcm_")):
        return 0
    return stream.start_time


@lru_cache(maxsize=1)
def get_av():
    tag = f"cp{sys.version_info.major}{sys.version_info.minor}-{sysconfig.get_platform().replace('-', '_')}"
    bundled = Path(__file__).resolve().parents[1] / "vendor" / tag
    use_bundled = sys.implementation.name == "cpython" and tag == "cp313-win_amd64"
    if use_bundled:
        if not (bundled / "av/__init__.py").is_file():
            raise ASRError("MEDIA_RUNTIME_UNAVAILABLE", "随附的音频解码库缺失，请检查安装文件。")
        sys.path.insert(0, str(bundled))
    try:
        module = importlib.import_module("av")
    except ImportError as exc:
        if use_bundled:
            message = "随附的音频解码库加载失败，请检查安装文件。"
        else:
            message = "当前 Python 环境没有匹配的自带媒体模块；请为此环境安装 av==16.0.1。"
        raise ASRError("MEDIA_RUNTIME_UNAVAILABLE", message) from exc
    if use_bundled and not Path(module.__file__).resolve().is_relative_to(bundled):
        raise ASRError("MEDIA_RUNTIME_CONFLICT", "当前进程已经加载其他 PyAV，请在独立进程中处理音频。")
    return module
