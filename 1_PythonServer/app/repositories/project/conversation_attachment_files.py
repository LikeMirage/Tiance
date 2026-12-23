"""Immutable attachment files. Each session always owns its own directory entry."""
from __future__ import annotations

import hashlib
import os
import re
import stat
from pathlib import Path
from shutil import copyfileobj
from threading import Event


def managed_attachment_name(attachment_id: str, name: str) -> bool:
    return bool(
        re.fullmatch(r"att_[a-f0-9]{32}", attachment_id)
        and re.fullmatch(attachment_id + r"(?:\.[a-z0-9]{1,10})?", name)
    )


def plain_stat(path: Path, *, directory: bool = False) -> os.stat_result:
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if (not expected(info.st_mode)
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError("Unexpected attachment path type")
    return info


def attachment_snapshot(path: Path) -> os.stat_result:
    # Reject symlinks and Windows junctions, including in imported projects.
    for directory in reversed(path.parents[:6]):  # project root through attachments
        plain_stat(directory, directory=True)
    info = plain_stat(path)
    if not info.st_ino:
        raise ValueError("No stable file identity")
    return info


def unchanged(before: os.stat_result, after: os.stat_result) -> bool:
    return (os.path.samestat(before, after) and before.st_size == after.st_size
            and before.st_mtime_ns == after.st_mtime_ns)


def matches_digest(path: Path, info: os.stat_result, digest: str, stop: Event) -> bool:
    checksum = hashlib.sha256()
    with path.open("rb") as stream:
        if not unchanged(info, os.fstat(stream.fileno())):
            raise OSError("Attachment changed before hashing")
        while block := stream.read(1024 * 1024):
            if stop.is_set():
                return False
            checksum.update(block)
        if not unchanged(info, os.fstat(stream.fileno())):
            raise OSError("Attachment changed during hashing")
        return checksum.hexdigest() == digest


def inherit_attachment(source: Path, target: Path) -> None:
    # Only link app-owned snapshots, never the external file originally uploaded.
    plain_stat(source)
    try:
        os.link(source, target)
    except FileExistsError:
        raise
    except (OSError, NotImplementedError):
        # Cross-volume, unsupported filesystem, link-count limit or permissions.
        # Exclusive creation also prevents an accidental overwrite of a shared file.
        created = None
        try:
            with source.open("rb") as original, target.open("xb") as copy:
                created = os.fstat(copy.fileno())
                copyfileobj(original, copy)
        except BaseException:
            # A failed fallback must not block the next run with a partial file.
            if created is not None:
                try:
                    if os.path.samestat(created, plain_stat(target)):
                        target.unlink()
                except (OSError, ValueError):
                    pass
            raise
