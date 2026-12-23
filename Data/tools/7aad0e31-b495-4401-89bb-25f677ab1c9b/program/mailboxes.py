"""IMAP uses folder + UIDVALIDITY + UID. POP3 references use UIDL, never sequence numbers."""

import base64
import contextlib
import imaplib
import poplib
import re

from mail_store import MAX_BYTES, MailError, pack, require, unpack
from transport import connect

SPECIAL = {
    "drafts": ("Drafts", "草稿箱", "草稿"),
    "archive": ("Archive", "归档", "存档"),
    "trash": ("Trash", "Deleted Items", "已删除", "废纸篓", "垃圾箱"),
    "sent": ("Sent", "Sent Messages", "Sent Items", "已发送", "已发送邮件"),
    "junk": ("Junk", "Spam", "垃圾邮件"),
}
FLAGS = {"read": r"\Seen", "flagged": r"\Flagged"}


def quoted(value):
    require(
        isinstance(value, str) and value and not re.search(r"[\x00\r\n]", value),
        "INVALID_TEXT",
        "文件夹名或搜索条件无效。",
    )
    return '"' + value.replace("\\", "\\\\").replace('"', r"\"") + '"'


def encode_folder(s):
    def enc(m):
        raw = base64.b64encode(m[0].encode("utf-16-be")).decode().rstrip("=").replace("/", ",")
        return "&" + raw + "-"

    return re.sub("[^ -~]+", enc, s.replace("&", "&-"))


def decode_folder(s):
    def dec(m):
        return base64.b64decode(m[1].replace(",", "/") + "===").decode("utf-16-be") if m[1] else "&"

    return re.sub(r"&([A-Za-z0-9+,]*)-", dec, s)


def name_arg(name):
    return quoted(encode_folder(name))


def checked(result, reason="服务器未完成邮件操作。"):
    require(result[0] == "OK", "IMAP_REJECTED", reason)
    return result[1]


def require_ledger(scope):
    require(scope, "UNSUPPORTED", "该功能需要 IMAP。POP3 只提供收件箱读取和附件下载。")


class Mailbox:
    def __init__(self, a, client):
        self.a = a
        self.c = client
        self.pop = a["protocol"] == "pop3"
        self.folder = None
        self.uidls = None
        self._folders = None

    def folders(self):
        if self._folders is not None:
            return self._folders
        if self.pop:
            return [{"folder": "INBOX", "role": "inbox", "selectable": True}]
        rows = []
        for item in checked(self.c.list()):
            if not item:
                continue
            head = item[0] if isinstance(item, tuple) else item
            match = re.match(rb'^\((.*?)\)\s+(?:"(?:\\.|[^"])*"|NIL)\s+(.*)$', head)
            if not match:
                continue
            flags = {v.lower().lstrip("\\") for v in match[1].decode().split()}
            raw = item[1] if isinstance(item, tuple) else match[2]
            if raw.startswith(b'"'):
                raw = re.sub(rb"\\(.)", rb"\1", raw[1:-1])
            name = decode_folder(raw.decode("ascii"))
            role = "inbox" if name.upper() == "INBOX" else next((k for k in SPECIAL if k in flags), None)
            if not role:
                role = next((k for k, l in SPECIAL.items() if name in l), None)
            rows.append({"folder": name, "role": role, "selectable": "noselect" not in flags})
        self._folders = rows
        return rows

    def special(self, role):
        folder = next(
            (x["folder"] for x in self.folders() if x["role"] == role and x["selectable"]), None
        )
        require(folder, "NO_FOLDER", "未识别对应的系统文件夹，请先列出邮箱文件夹。", role=role)
        return folder

    def folder_action(self, act, p):
        if act == "list_folders":
            return {"folders": self.folders()}
        require_ledger(not self.pop)
        name = p["folder"]
        arg = name_arg(name)
        if act == "create_folder":
            checked(self.c.create(arg))
        else:
            row = next((x for x in self.folders() if x["folder"] == name), None)
            require(row and not row["role"], "PROTECTED_FOLDER", "文件夹不存在或属于系统文件夹。")
            if act == "rename_folder":
                checked(self.c.rename(arg, name_arg(p["new_name"])))
            elif act == "delete_folder":
                require(p.get("confirm") is True, "CONFIRM", "请先确认删除空文件夹。")
                status = checked(self.c.status(arg, "(MESSAGES)"))
                require(
                    status and re.search(rb"\(MESSAGES 0\)\s*$", status[0] or b"", re.IGNORECASE),
                    "NOT_EMPTY",
                    "只能删除空文件夹。",
                )
                checked(self.c.delete(arg))
        return {"folder": p.get("new_name", name)}

    def select(self, folder, write=False):
        if self.folder == folder and (self.writable or not write):
            return
        if self.pop:
            require_ledger(folder == "INBOX" and not write)
            if self.uidls is None:
                self.uidls = {}
                for row in self.c.uidl()[1]:
                    n, u = row.split()
                    self.uidls[u.decode("ascii")] = int(n)
            valid = "pop3"
        else:
            self.folder = None
            checked(self.c.select(name_arg(folder), readonly=not write), "无法打开文件夹或无写入权限。")
            values = self.c.response("UIDVALIDITY")[1]
            require(values and values[0], "NO_UIDVALIDITY", "服务器未提供稳定的邮箱标识。")
            valid = values[0].decode()
        self.valid = valid
        self.folder = folder
        self.writable = write

    def msg_id(self, uid):
        return pack(self.a["id"], "msg", self.folder, self.valid, str(uid))

    def locate(self, mid, write=False):
        folder, valid, uid = unpack(mid, self.a["id"], "msg", 3)
        self.select(folder, write)
        require(
            self.valid == valid and (uid in self.uidls if self.pop else re.fullmatch("[1-9][0-9]*", uid)),
            "STALE_ID",
            "邮件标识已变更，请重新查询。",
        )
        return uid

    def ids(self, folder, criteria=("ALL",)):
        self.select(folder)
        if self.pop:
            return list(self.uidls)
        values = checked(self.c.uid("SEARCH", None, *criteria))
        return [v.decode() for v in (values[0] or b"").split()]

    def headers(self, uids):
        if self.pop:
            for uid in uids:
                try:
                    lines = self.c.top(self.uidls[uid], 0)[1]
                    yield uid, b"\r\n".join(lines), set()
                except poplib.error_proto:
                    yield uid, self.fetch(self.msg_id(uid)).split(b"\r\n\r\n", 1)[0], set()
            return
        data = checked(
            self.c.uid(
                "FETCH",
                ",".join(uids),
                "(UID FLAGS BODY.PEEK[HEADER.FIELDS (DATE SUBJECT FROM TO CC MESSAGE-ID IN-REPLY-TO REFERENCES REPLY-TO)])",
            )
        )
        results = {}
        for i, row in enumerate(data):
            if not isinstance(row, tuple):
                continue
            head = row[0]
            if i + 1 < len(data) and isinstance(data[i + 1], bytes):
                head += b" " + data[i + 1]
            uid = re.search(rb"\bUID (\d+)", head)
            if uid:
                results[uid[1].decode()] = (
                    row[1],
                    {v.decode("ascii", "replace").lower() for v in imaplib.ParseFlags(head)},
                )
        for uid in uids:
            if uid in results:
                yield uid, *results[uid]

    def fetch(self, mid, mark=False):
        uid = self.locate(mid, mark)
        if self.pop:
            n = self.uidls[uid]
            require(int(self.c.list(n).split()[-1]) <= MAX_BYTES, "SIZE", "单封邮件超过 64 MiB。")
            raw = b"\r\n".join(self.c.retr(n)[1]) + b"\r\n"
        else:
            data = checked(self.c.uid("FETCH", uid, "(RFC822.SIZE)"))
            size = next(
                (
                    re.search(rb"RFC822.SIZE (\d+)", v)
                    for v in data
                    if isinstance(v, bytes) and b"RFC822.SIZE" in v
                ),
                None,
            )
            require(size, "MISSING_MESSAGE", "邮件已移动或删除，请重新搜索。")
            require(int(size[1]) <= MAX_BYTES, "SIZE", "单封邮件超过 64 MiB。")
            rows = checked(self.c.uid("FETCH", uid, "(BODY[])" if mark else "(BODY.PEEK[])"))
            raw = next((r[1] for r in rows if isinstance(r, tuple)), None)
        require(raw, "MISSING_MESSAGE", "邮件已移动或删除，请重新搜索。")
        return raw

    def ensure_exists(self, uid):
        data = checked(self.c.uid("FETCH", uid, "(UID)"))
        require(
            any(isinstance(x, bytes) and re.search(rb"\bUID " + uid.encode() + rb"\b", x) for x in data),
            "MISSING_MESSAGE",
            "邮件已移动或删除，请重新搜索。",
        )

    def remove_uid(self, uid):
        require("UIDPLUS" in self.c.capabilities, "UNSUPPORTED", "服务器不支持单封安全清除，操作未执行。")
        checked(self.c.uid("STORE", uid, "+FLAGS.SILENT", r"(\Deleted)"))
        checked(self.c.uid("EXPUNGE", uid))

    def file_one(self, act, p, mid):
        require_ledger(not self.pop)
        uid = self.locate(mid, True)
        self.ensure_exists(uid)
        if act == "mark":
            for key, flag in FLAGS.items():
                if key in p:
                    checked(
                        self.c.uid(
                            "STORE", uid, ("+" if p[key] else "-") + "FLAGS.SILENT", "(" + flag + ")"
                        )
                    )
            return {}
        target = p.get("target_folder")
        if act in ("archive", "trash"):
            target = self.special(act)
        if act == "restore":
            require(self.folder == self.special("trash"), "NOT_TRASH", "只能恢复废纸篓中的邮件。")
            target = target or self.a.get("restore_to", {}).get(mid)
            require(target, "TARGET_REQUIRED", "原始文件夹未知，请指定 target_folder。")
        require(target and self.folder != target, "BAD_TARGET", "目标文件夹必须与原文件夹不同。")
        arg = name_arg(target)
        if act == "copy":
            checked(self.c.uid("COPY", uid, arg))
        elif "MOVE" in self.c.capabilities:
            checked(self.c.uid("MOVE", uid, arg))
        else:
            require("UIDPLUS" in self.c.capabilities, "UNSUPPORTED", "服务器不支持安全移动。")
            checked(self.c.uid("COPY", uid, arg))
            try:
                self.remove_uid(uid)
            except (MailError, imaplib.IMAP4.error, OSError):
                raise MailError("MOVE_PARTIAL", "已复制，源邮件清理未确认。请核对两处，避免重复。")
        result = {"folder": target}
        receipt = self.c.response("COPYUID")[1]
        if receipt and receipt[-1]:
            parts = receipt[-1].decode().split()
            if len(parts) == 3 and parts[1] == uid and parts[2].isdigit():
                new = pack(self.a["id"], "msg", target, parts[0], parts[2])
                result["message_id"] = new
                if act == "trash":
                    self.a.setdefault("restore_to", {})[new] = self.folder
        return result

    def organize(self, act, p):
        import mail_store

        rows = []
        for mid in p["message_ids"]:
            try:
                result = self.file_one(act, p, mid)
                rows.append(dict(source_id=mid, ok=True, **result))
            except MailError as exc:
                rows.append({"source_id": mid, "ok": False, "error": str(exc), "code": exc.code})
            except (imaplib.IMAP4.error, OSError):
                rows.append({"source_id": mid, "ok": False, "error": "服务器未确认，重试前请核对结果。"})
        if act == "trash" and "restore_to" in self.a:
            mail_store.save(self.a)
        if not all(r["ok"] for r in rows):
            raise MailError("BATCH_FAILED", "部分或全部操作失败，请逐项核对。", results=rows)
        return {"results": rows}


@contextlib.contextmanager
def mailbox(a, secret):
    with connect(a, secret, a["protocol"]) as raw:
        yield Mailbox(a, raw)
