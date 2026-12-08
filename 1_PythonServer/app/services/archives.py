"""Local archive operations shared by editor routes and independently running tools."""
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
from functools import lru_cache
from io import BytesIO
import binascii
import ntpath
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import threading
import zipfile

from app.services.file_preview.policy import version as file_version

ENGINE = Path(__file__).resolve().parents[1] / "resources" / "7zip" / "7z.exe"
FORMATS = {".zip", ".7z", ".rar"}
MIB = 1024 * 1024
MAX_LIST = 16 * MIB
MAX_ENTRIES = 50_000
MAX_EXTRACT = 4 * 1024 * MIB


class ArchiveError(ValueError):
    pass


def checked_name(name: str) -> str:
    name = name.replace("\\", "/")
    parts = name.split("/")
    if len(name) > 32760 or len(parts) > 256:
        raise ArchiveError("包内路径过长。")
    if any(not part or part in {".", ".."} or part.endswith((" ", ".")) or
           any(ord(c) < 32 or c in '<>:"|?*' for c in part) or
           ntpath.isreserved(part) for part in parts):
        raise ArchiveError("压缩包包含无法安全使用的路径。")
    return name


def _check(path: Path, expected: str | None = None) -> str:
    if path.suffix.lower() not in FORMATS:
        raise ArchiveError("支持 ZIP、7z 和 RAR 压缩包。")
    current = file_version(path)
    if expected and current != expected:
        raise ArchiveError("压缩包已变化，请刷新目录。")
    return current


def _run(args, *, limit, output=None, consume=None, cwd=None, timeout=180):
    """Bound actual output even for dishonest size headers, and always reap the child."""
    if not ENGINE.is_file():
        raise ArchiveError("缺少天策自带的 7-Zip 组件。")
    sink = output if output is not None else BytesIO()
    with subprocess.Popen([str(ENGINE), *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, cwd=cwd, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as child:
        timer = threading.Timer(timeout, child.kill)
        timer.daemon = True
        timer.start()
        count = 0
        try:
            if consume:
                consume(child.stdout)
            else:
                while chunk := child.stdout.read(128 * 1024):
                    count += len(chunk)
                    if count > limit:
                        raise ArchiveError("输出超过本次操作允许的大小。")
                    sink.write(chunk)
            if child.wait():
                raise ArchiveError("7-Zip 未能完成操作。请检查压缩包是否损坏、加密或缺少分卷。")
        finally:
            timer.cancel()
            if child.poll() is None:
                child.kill()
    return count if output is not None else sink.getvalue()


@dataclass(frozen=True)
class Entry:
    path: str
    directory: bool
    size: int
    modified: str
    encrypted: bool = False
    link: bool = False
    crc: str = ""

    def row(self):
        return {"path": self.path, "directory": self.directory, "size": self.size,
                "modified": self.modified, "encrypted": self.encrypted, "link": self.link}


@lru_cache(maxsize=4)
def _index(path: Path, version: str) -> dict[str, Entry]:
    data = _run(["l", "-slt", "-ba", "-bd", "-sccUTF-8", "--", str(path)], limit=MAX_LIST, timeout=45)
    entries = {}
    aliases = {}
    def register(item):
        prior = aliases.setdefault(item.path.casefold(), item.path)
        if prior != item.path:
            raise ArchiveError("包内文件名在 Windows 上存在重名。")
        entries[item.path] = item
        if len(entries) > MAX_ENTRIES:
            raise ArchiveError("目录条目过多，无法在天策中浏览。")
    explicit = set()
    for record in data.decode("utf-8").replace("\r\n", "\n").strip("\n").split("\n\n"):
        if not record:
            continue
        fields = {}
        for line in record.split("\n"):
            key, sep, value = line.partition(" = ")
            if not sep or key in fields:
                raise ArchiveError("包内条目信息有歧义，无法安全读取。")
            fields[key] = value
        name = checked_name(fields.get("Path", "").rstrip("/\\"))
        attrs = fields.get("Attributes", "")
        directory = fields.get("Folder") == "+" or attrs.startswith("D")
        size = int(fields.get("Size") or 0)
        if size < 0 or name in explicit or (name in entries and not directory):
            raise ArchiveError("压缩包包含重名条目或无效大小。")
        explicit.add(name)
        parts = name.split("/")
        for i in range(1, len(parts)):
            parent = "/".join(parts[:i])
            if parent not in entries:
                register(Entry(parent, True, 0, ""))
            elif not entries[parent].directory:
                raise ArchiveError("压缩包中的文件与目录同名。")
        link = bool(fields.get("Symbolic Link") or fields.get("Hard Link") or fields.get("Reparse") or
                    fields.get("Alternate Stream") == "+" or any(a.startswith("l") for a in attrs.split()))
        register(Entry(name, directory, size, fields.get("Modified", "")[:19], fields.get("Encrypted") == "+", link,
                       fields.get("CRC", "").upper()))
    _check(path, version)
    return entries


def directory_page(path: Path, *, folder="", query="", offset=0, limit=200, version=None, sort="name", descending=False):
    current = _check(path, version)
    entries = _index(path, current)
    if folder and (folder not in entries or not entries[folder].directory):
        raise ArchiveError("包内目录不存在。")
    prefix = folder + "/" if folder else ""
    needle = query.strip().casefold()
    result = [item for name, item in entries.items() if name.startswith(prefix) and
              (needle in name[len(prefix):].casefold() if needle else "/" not in name[len(prefix):])]
    keys = {"name": lambda e: e.path.casefold(), "size": lambda e: (e.size, e.path.casefold()),
            "modified": lambda e: (e.modified, e.path.casefold())}
    result.sort(key=keys[sort], reverse=descending)
    result.sort(key=lambda e: not e.directory)
    if offset < 0 or not 1 <= limit <= 500:
        raise ArchiveError("分页范围无效。")
    return {"version": current, "total": len(result), "entry_count": len(entries),
            "items": [e.row() for e in result[offset:offset + limit]]}


def _copy_entry(path, entry, output, limit, zipped=None):
    if entry.directory or entry.encrypted or entry.link:
        raise ArchiveError("仅支持读取普通、未加密的文件。")
    if entry.size > limit:
        raise ArchiveError("条目超出本次读取大小限制。")
    if zipped is not None:
        try:
            source = zipped.open(entry.path)
        except (NotImplementedError, KeyError):
            source = None
        if source is not None:
            with source:
                count = 0
                while chunk := source.read(128 * 1024):
                    count += len(chunk)
                    if count > entry.size:
                        raise ArchiveError("条目的实际大小与目录不符。")
                    output.write(chunk)
                if count != entry.size:
                    raise ArchiveError("条目不完整。")
            return
    count = _run(["x", "-so", "-spd", "-ssc", "-bd", "-y", "-i!" + entry.path.replace("/", os.sep),
                  "--", str(path)], output=output, limit=entry.size)
    if count != entry.size:
        raise ArchiveError("条目的实际大小与目录不符。")


def read_member(path: Path, name: str, output, *, limit: int, version=None):
    current = _check(path, version)
    entry = _index(path, current).get(name)
    if not entry:
        raise ArchiveError("包内条目不存在。")
    _copy_entry(path, entry, output, limit)
    _check(path, current)
    return entry


def test_archive(path: Path, *, version=None):
    current = _check(path, version)
    _run(["t", "-bd", "-y", "--", str(path)], limit=MAX_LIST)
    _check(path, current)
    return {"verified": True}


@contextmanager
def _staging(parent: Path):
    if not parent.is_dir():
        raise ArchiveError("目标的上级目录不存在。")
    with tempfile.TemporaryDirectory(prefix=".tiance-archive-", dir=parent) as directory:
        yield Path(directory)


def _new_target(path):
    if path.exists() or path.is_symlink():
        raise ArchiveError("目标已存在，请使用新的名称。")


class _MemberOrderMismatch(Exception):
    pass


def _extract_files(path, files, result, stage):
    if not files:
        return
    if path.suffix.lower() != ".zip" and len(files) > 1 and all(len(e.crc) == 8 for e in files):
        # Solid archives share a compression stream. Decode it once and verify
        # each file boundary against the archive index before publishing anything.
        names = stage / "members.txt"
        names.write_text("\n".join(e.path.replace("/", os.sep) for e in files), encoding="utf-8")

        def consume(stream):
            for entry in files:
                remaining, crc = entry.size, 0
                with (result / entry.path).open("wb") as output:
                    while remaining:
                        chunk = stream.read(min(remaining, 128 * 1024))
                        if not chunk:
                            raise ArchiveError("压缩包中的文件不完整。")
                        remaining -= len(chunk)
                        crc = binascii.crc32(chunk, crc)
                        output.write(chunk)
                if f"{crc:08X}" != entry.crc:
                    raise _MemberOrderMismatch()
            if stream.read(1):
                raise ArchiveError("解压数据超过目录声明的大小。")

        try:
            _run(["x", "-so", "-bd", "-y", "-spd", "-ssc", "-scsUTF-8", "-i@" + str(names), "--", str(path)],
                 consume=consume, limit=MAX_EXTRACT)
            return
        except _MemberOrderMismatch:
            # Some formats enumerate files in a different order. Select those by name.
            pass
    zipped = zipfile.ZipFile(path) if path.suffix.lower() == ".zip" else None
    try:
        for entry in files:
            with (result / entry.path).open("wb") as output:
                _copy_entry(path, entry, output, entry.size, zipped)
    finally:
        if zipped:
            zipped.close()


def extract_archive(path: Path, destination: Path, *, members=None, version=None):
    current = _check(path, version)
    entries = _index(path, current)
    if members is not None and (not members or any(name not in entries for name in members)):
        raise ArchiveError("请选择有效的包内条目。")
    chosen = set(members) if members is not None else None
    def selected(name):
        if chosen is None or name in chosen:
            return True
        parts = name.split("/")
        return any("/".join(parts[:i]) in chosen for i in range(1, len(parts)))
    items = [entry for name, entry in entries.items() if selected(name)]
    if any(e.link or e.encrypted for e in items):
        raise ArchiveError("所选内容含有链接或加密条目。")
    total = sum(e.size for e in items)
    if total > MAX_EXTRACT:
        raise ArchiveError("一次解压最多支持 4 GiB，请分批选择文件。")
    _new_target(destination)
    with _staging(destination.parent) as stage:
        result = stage / "output"
        result.mkdir()
        for entry in items:
            target = result / entry.path
            (target if entry.directory else target.parent).mkdir(parents=True, exist_ok=True)
        _extract_files(path, [entry for entry in items if not entry.directory], result, stage)
        for entry in reversed(items):
            if entry.modified:
                try:
                    stamp = datetime.fromisoformat(entry.modified).timestamp()
                    os.utime(result / entry.path, (stamp, stamp))
                except (ValueError, OverflowError, OSError):
                    # Some archive timestamps are outside the destination filesystem's range.
                    pass
        _check(path, current)
        _new_target(destination)
        result.rename(destination)
    return {"destination": destination.name, "files": sum(not e.directory for e in items), "bytes": total}


def create_archive(root: Path, sources: list[str], destination: Path):
    fmt = destination.suffix.lower()
    if fmt not in {".zip", ".7z"} or not sources:
        raise ArchiveError("请提供源文件或目录，输出格式可选 ZIP 或 7z。")
    root = root.resolve(strict=True)
    paths = []
    for name in sources:
        name = checked_name(name)
        item = root / name
        if not item.exists() or item.resolve() != item or not item.is_relative_to(root):
            raise ArchiveError("输入必须是工作区内的普通文件或目录。")
        if item.is_dir() and destination.is_relative_to(item):
            raise ArchiveError("不能把输出包放在要压缩的目录里面。")
        paths.append(name)
        # Reject filesystem links before invoking the archiver on a source tree.
        if item.is_dir():
            def walk_error(error):
                raise error
            for parent, dirs, files in os.walk(item, onerror=walk_error):
                if any(_is_link(Path(parent) / child) for child in (*dirs, *files)):
                    raise ArchiveError("源目录含有文件系统链接。")
        if _is_link(item):
            raise ArchiveError("源文件不能是链接。")
    _new_target(destination)
    with _staging(destination.parent) as stage:
        output = stage / ("archive" + fmt)
        inputs = stage / "sources.txt"
        inputs.write_text("\n".join(paths), encoding="utf-8")
        _run(["a", "-t" + fmt[1:], "-spd", "-scsUTF-8", "-bd", "-y", str(output), "@" + str(inputs)],
             cwd=root, limit=MAX_LIST)
        _new_target(destination)
        output.rename(destination)
    return {"destination": destination.name, "bytes": destination.stat().st_size}


def repack_archive(path: Path, destination: Path, *, members=None, version=None):
    if destination.suffix.lower() not in {".zip", ".7z"}:
        raise ArchiveError("新压缩包可使用 .zip 或 .7z。")
    _new_target(destination)
    with _staging(destination.parent) as stage:
        contents = stage / "contents"
        extract_archive(path, contents, members=members, version=version)
        return create_archive(contents, [item.name for item in contents.iterdir()], destination)


def _is_link(path: Path):
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)
