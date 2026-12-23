"""Local tool storage. No Tiance global settings or credentials."""

from __future__ import annotations

import base64
import contextlib
import ctypes as ct
import hashlib
import json
import os
import re
import stat
import tempfile
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "program" / "config.json"
TEMP = Path(tempfile.gettempdir()) / "TianceMail" / hashlib.sha256(str(ROOT).encode()).hexdigest()[:16]
MAX_BYTES = 64 * 1024 * 1024


class MailError(Exception):
    def __init__(self, code, message, **data):
        super().__init__(message)
        self.code = code
        self.data = data


def require(ok, code, message, **info):
    if not ok:
        raise MailError(code, message, **info)


def token():
    return uuid.uuid4().hex


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pack(*parts):
    return (
        base64.urlsafe_b64encode(json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode())
        .decode()
        .rstrip("=")
    )


def unpack(value, owner, kind, size):
    try:
        require(isinstance(value, str) and len(value) < 8192, "BAD_ID", "标识格式无效。")
        data = json.loads(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)))
        if isinstance(data, list) and len(data) == size + 2 and data[:2] == [owner, kind]:
            return data[2:]
    except (ValueError, TypeError, UnicodeError):
        pass
    raise MailError("BAD_ID", "标识无效或不属于当前账户，请重新查询。")


def plain_file(p):
    s = p.lstat()
    return stat.S_ISREG(s.st_mode) and s.st_nlink == 1 and not getattr(s, "st_file_attributes", 0) & 0x400


def private_dir():
    TEMP.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(TEMP.resolve() == TEMP.absolute(), "UNSAFE_PATH", "临时目录不能是链接。")
    return TEMP


@contextlib.contextmanager
def locked(name):
    require(re.fullmatch(r"[a-z0-9_]+", name), "BAD_ID", "账户标识无效。")
    path = private_dir() / (name + ".lock")
    with path.open("a+b") as f:
        if not f.tell():
            f.write(b"0")
            f.flush()
        f.seek(0)
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(f.fileno(), msvcrt.LK_LOCK, 1)
            else:
                import fcntl

                fcntl.flock(f, fcntl.LOCK_EX)
        except OSError:
            raise MailError("BUSY", "账户正在执行其他任务，稍后重试。")
        try:
            yield
        finally:
            if os.name == "nt":
                msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(f, fcntl.LOCK_UN)


def atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(".config-" + token())
    try:
        with tmp.open("xb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def encoded(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()


def accounts():
    if not CONFIG.exists():
        return {}
    try:
        cfg = json.loads(CONFIG.read_text(encoding="utf-8-sig"))
        require(
            cfg.get("version") == 1 and isinstance(cfg["accounts"], dict),
            "CONFIG_INVALID",
            "账户配置版本或结构不受支持。",
        )
        return cfg["accounts"]
    except (OSError, ValueError, AttributeError, KeyError):
        raise MailError(
            "CONFIG_INVALID", "本地账户配置无法读取，请检查 program/config.json。不会覆盖原配置。"
        )


def account(aid):
    a = accounts().get(aid)
    require(a, "UNKNOWN_ACCOUNT", "找不到账户，请先列出账户。")
    return a


def save(a, *, remove=False):
    with locked("config"):
        data = accounts()
        if remove:
            data.pop(a["id"], None)
        else:
            data[a["id"]] = a
        try:
            atomic(CONFIG, encoded({"version": 1, "accounts": data}))
        except OSError:
            raise MailError("SAVE_FAILED", "配置保存失败，检查目录写权限与磁盘空间。")


class _Blob(ct.Structure):
    _fields_ = [("length", ct.c_uint32), ("data", ct.c_void_p)]


def _dpapi(raw, protect):
    require(os.name == "nt", "LOCAL_STORAGE", "凭证存储需要 Windows 用户级 DPAPI。")
    buf = ct.create_string_buffer(raw)
    src, dst = _Blob(len(raw), ct.addressof(buf)), _Blob()
    call = ct.windll.crypt32.CryptProtectData if protect else ct.windll.crypt32.CryptUnprotectData
    if not call(ct.byref(src), None, None, None, None, 1, ct.byref(dst)):
        raise MailError("LOCAL_STORAGE", "本机凭证加解密失败，请在原 Windows 用户下重新授权。")
    try:
        return ct.string_at(dst.data, dst.length)
    finally:
        ct.windll.kernel32.LocalFree(ct.c_void_p(dst.data))


def seal(data):
    return "dpapi:" + base64.b64encode(_dpapi(encoded(data), True)).decode()


def unseal(value):
    require(value and value.startswith("dpapi:"), "LOGIN_REQUIRED", "请完成登录。")
    return json.loads(_dpapi(base64.b64decode(value[6:]), False))


def workspace():
    raw = os.environ.get("TIANCE_WORKSPACE_ROOT")
    require(raw, "NO_WORKSPACE", "请在有工作区的项目中使用文件操作。")
    root = Path(raw).resolve()
    require(root.is_dir() and not root.is_relative_to(ROOT), "NO_WORKSPACE", "工作区不可用。")
    return root


def local(path, *, external=False):
    root = workspace()
    path = Path(path)
    require(not path.drive.startswith("\\\\"), "UNSAFE_PATH", "仅允许本地磁盘上的文件。")
    target = (root / path).resolve()
    require(
        (target.is_relative_to(root) or (external and path.is_absolute()))
        and not target.drive.startswith("\\\\")
        and not target.is_relative_to(ROOT)
        and not target.is_relative_to(TEMP)
        and not any(s.lower() in (".tiance", ".git", ".tool") for s in target.parts)
        and all(":" not in s for s in target.parts[1:]),
        "UNSAFE_PATH",
        "请使用工作区内的普通文件或明确指定的附件，避免凭证、内部目录和越界路径。",
    )
    return target


def safe_name(name):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(name))[:90].strip(" .")
    if not s or re.fullmatch(r"(?i:CON|PRN|AUX|NUL|COM\d|LPT\d)(\..*)?", s):
        s = "_" + s
    return s


def export_file(directory, name, data, overwrite=False):
    directory = local(directory)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / safe_name(name)
    for i in range(10000):
        dest = path if not i else path.with_name(f"{path.stem} ({i}){path.suffix}")
        if overwrite:
            require(not dest.is_symlink(), "UNSAFE_PATH", "不能覆盖符号链接。")
            atomic(dest, data)
            return dest
        try:
            with dest.open("xb") as out:
                out.write(data)
            return dest
        except FileExistsError:
            continue
    raise MailError("SAVE_FAILED", "同名文件过多，请另选输出目录。")
