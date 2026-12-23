"""Lossless storage codecs. A block is exactly one standard frame, never a provider object."""
from gzip import decompress as gzip_decompress
from hashlib import sha256
from zlib import error as ZlibError

import zstandard as zstd


PREVIEW_CODEC = "zstd-v1"
GZIP_HEADER = b"\x1f\x8b"


def zstd_encoder() -> zstd.ZstdCompressor:
    # Compressors are stateful. Never share a context between concurrent writes.
    return zstd.ZstdCompressor(level=3, write_checksum=True)


def _decode_zstd(data: bytes, size: int) -> bytes:
    try:
        frame = zstd.get_frame_parameters(data)
        if not frame.has_checksum or size <= 0 or frame.content_size not in (size, zstd.CONTENTSIZE_UNKNOWN):
            raise RuntimeError("Invalid Zstandard frame metadata.")
        # Streamed responses do not declare the decompressed size in the frame.
        raw = zstd.ZstdDecompressor().decompress(data, max_output_size=size, allow_extra_data=False)
    except (zstd.ZstdError, OverflowError) as exc:
        raise RuntimeError("Invalid or incomplete Zstandard frame.") from exc
    if len(raw) != size:
        raise RuntimeError("Decompressed size does not match the stored size.")
    return raw


def decode_block(data: bytes, size: int) -> bytes:
    # The block digest covers the uncompressed content. Identical blocks may
    # already exist in the other format, independently of the outer manifest.
    if data.startswith(zstd.FRAME_HEADER):
        return _decode_zstd(data, size)
    if data.startswith(GZIP_HEADER):
        try:
            return gzip_decompress(data)
        except (OSError, EOFError, ZlibError) as exc:
            raise RuntimeError("Invalid gzip block.") from exc
    raise RuntimeError("Unsupported audit block compression.")


def encode_preview(raw: bytes) -> tuple[str, int, str, bytes]:
    return PREVIEW_CODEC, len(raw), sha256(raw).hexdigest(), zstd_encoder().compress(raw)


def decode_preview(codec: str, size: int, digest: str, data: bytes) -> bytes:
    if codec != PREVIEW_CODEC:
        raise RuntimeError(f"Unsupported injection preview compression: {codec}.")
    raw = _decode_zstd(data, size)
    if sha256(raw).hexdigest() != digest:
        raise RuntimeError("Injection preview failed integrity validation.")
    return raw
