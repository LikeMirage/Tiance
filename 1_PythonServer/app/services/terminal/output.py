"""Append-only, delete-on-close session transcript. Offsets always refer to raw bytes."""
import codecs
from tempfile import TemporaryFile
from threading import Lock

from .plain import PlainIndex

FRAME_SIZE = 64 * 1024  # transport chunk, never a retention limit


class Transcript:
    def __init__(self, *, index_plain=True):
        self._file = TemporaryFile(mode="w+b", buffering=0)
        self._lock = Lock()
        self._plain = PlainIndex() if index_plain else None
        self.size = 0

    def append(self, data):
        with self._lock:
            self._file.seek(self.size)
            n = self._file.write(data)
            if self._plain is not None:
                self._plain.append(data[:n])
            self.size += n
            if n != len(data):
                raise OSError("终端输出临时文件写入不完整，请检查磁盘空间。")

    def read(self, offset, length=FRAME_SIZE):
        with self._lock:
            if not 0 <= offset <= self.size:
                raise ValueError("输出位置不在可读取范围内。")
            self._file.seek(offset)
            return self._file.read(min(length, self.size - offset))

    def close(self):
        with self._lock:
            self._file.close()

    def input_offset(self) -> int:
        """Start at the last complete character even if a pipe frame split a UTF-8 sequence."""
        with self._lock:
            end = self.size
            self._file.seek(max(0, end - 3))
            # The short sample may start on a continuation byte. Only look for a
            # pending suffix here. Actual page reads always decode strictly.
            decoder = codecs.getincrementaldecoder("utf-8")(errors="ignore")
            decoder.decode(self._file.read(3), final=False)
            tail, _ = decoder.getstate()
            return end - len(tail)

    def page(self, offset: int, limit: int, *, finished: bool, output_format="utf8-vt") -> dict:
        """Offsets count original VT bytes. Never split a UTF-8 codepoint across pages."""
        size = self.size
        if not 0 <= offset <= size or not 4 <= limit <= FRAME_SIZE:
            raise ValueError("终端记录位置或读取长度无效。")
        chunk = self.read(offset, min(limit, size - offset))
        decoder = codecs.getincrementaldecoder("utf-8")()
        try:
            text = decoder.decode(chunk, final=finished and offset + len(chunk) == size)
        except UnicodeDecodeError as exc:
            raise ValueError("读取位置没有对齐 UTF-8 字符，或终端输出编码异常。请使用上次的 next_offset。") from exc
        tail, _ = decoder.getstate()
        end = offset + len(chunk) - len(tail)
        if output_format == "plain" and self._plain is not None:
            text = self._plain.render(offset, text, self.read)
        elif output_format != "utf8-vt":
            raise ValueError("终端不支持请求的输出格式。")
        return dict(output=text, offset=offset, next_offset=end, total_bytes=size, limit_bytes=limit,
                    has_more=end < size, complete=finished and end == size, format=output_format)
