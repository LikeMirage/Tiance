"""Move previews out of the JSON query path and repack only HTTP body blocks."""
from gzip import GzipFile
from hashlib import sha256
from json import loads
from shutil import copyfileobj
import sqlite3
from tempfile import SpooledTemporaryFile
from typing import BinaryIO
from zlib import error as ZlibError

import zstandard as zstd

from app.repositories.project.conversation_audit_snapshots import http_response_block_digests
from app.repositories.project.conversation_compression import (
    GZIP_HEADER, decode_preview, encode_preview, zstd_encoder,
)


_PREVIEWS = """CREATE TABLE IF NOT EXISTS conversation_injection_previews (
    session_id TEXT PRIMARY KEY REFERENCES conversation_sessions(session_id) ON DELETE CASCADE,
    codec TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK(size_bytes > 0),
    sha256 TEXT NOT NULL,
    payload_blob BLOB NOT NULL
)"""
_CHUNK = 64 * 1024


def upgrade(db: sqlite3.Connection) -> None:
    _move_previews(db)
    for digest in http_response_block_digests(db):
        _repack_response(db, digest)
    db.execute("UPDATE conversation_schema SET version=11 WHERE version=10")


def _move_previews(db: sqlite3.Connection) -> None:
    db.execute(_PREVIEWS)
    for session, text in db.execute(
        "SELECT session_id, payload_json FROM conversation_session_documents WHERE kind='injection_preview'"
    ):
        if not isinstance(text, str) or not isinstance(loads(text), dict):
            raise RuntimeError(f"Invalid injection preview for session {session}.")
        raw = text.encode("utf-8")
        packed = encode_preview(raw)
        if decode_preview(*packed) != raw:
            raise RuntimeError(f"Injection preview changed for session {session}.")
        db.execute(
            "INSERT INTO conversation_injection_previews(session_id,codec,size_bytes,sha256,payload_blob) "
            "VALUES (?,?,?,?,?)", (session, *packed),
        )
    db.execute("DELETE FROM conversation_session_documents WHERE kind='injection_preview'")


def _repack_response(db: sqlite3.Connection, digest: str) -> None:
    row = db.execute(
        "SELECT rowid, size_bytes FROM conversation_audit_blocks WHERE digest=? AND kind='text'",
        (digest,),
    ).fetchone()
    if row is None:
        raise RuntimeError(f"Missing HTTP response block {digest}.")
    rowid, size = row
    with SpooledTemporaryFile(max_size=1024 * 1024) as packed:
        with db.blobopen("conversation_audit_blocks", "payload_blob", rowid, readonly=True) as src:
            if src.read(len(GZIP_HEADER)) != GZIP_HEADER:
                raise RuntimeError(f"Unsupported compression for HTTP response block {digest}.")
            src.seek(0)
            old_size = len(src)
            try:
                with GzipFile(fileobj=src, mode="rb") as reader:
                    with zstd_encoder().stream_writer(packed, closefd=False) as writer:
                        _verify_text(reader, size, digest, writer)
            except (OSError, EOFError, ZlibError) as exc:
                raise RuntimeError(f"Cannot recompress HTTP response block {digest}.") from exc
        length = packed.tell()
        if length >= old_size:
            return
        db.execute("UPDATE conversation_audit_blocks SET payload_blob=zeroblob(?) WHERE rowid=?", (length, rowid))
        packed.seek(0)
        with db.blobopen("conversation_audit_blocks", "payload_blob", rowid) as dest:
            copyfileobj(packed, dest, _CHUNK)
            dest.seek(0)
            with zstd.ZstdDecompressor().stream_reader(dest, closefd=False) as reader:
                _verify_text(reader, size, digest)


def _verify_text(reader: BinaryIO, size: int, digest: str, writer: BinaryIO | None = None) -> None:
    checksum = sha256(b"text\0")
    count = 0
    while chunk := reader.read(_CHUNK):
        count += len(chunk)
        checksum.update(chunk)
        if count > size:
            raise RuntimeError(f"HTTP response block {digest} exceeds its declared size.")
        if writer is not None:
            writer.write(chunk)
    if count != size or checksum.hexdigest() != digest:
        raise RuntimeError(f"HTTP response block {digest} failed integrity validation.")
