"""Editable work files, optional IMAP copies, and revision-bound SMTP delivery."""

import base64
import mimetypes
import os
import re
import smtplib
from email import policy
from email.message import EmailMessage
from email.utils import formataddr, formatdate, getaddresses, make_msgid
from html import escape
from pathlib import Path

import mail_store as st
from mail_store import MailError, require
from mailboxes import checked, mailbox, name_arg, quoted, require_ledger
from reader import Visible, files, header, pagination, parse, text_body
from transport import connect


def store_dir(a):
    path = Path(os.environ["LOCALAPPDATA"]) / "Tiance" / "MailDrafts" / a["id"]
    path.mkdir(parents=True, exist_ok=True)
    return path


def record_path(a, did):
    require(re.fullmatch("draft_[a-f0-9]{32}", did), "DRAFT_ID", "请使用本账户的草稿编号。")
    return store_dir(a) / (did + ".json")


def persist(a, d):
    st.atomic(record_path(a, d["draft_id"]), st.seal(d).encode())


def load(a, did):
    path = record_path(a, did)
    require(path.exists(), "NO_DRAFT", "草稿不存在或不属于此账户。")
    return st.unseal(path.read_text(encoding="ascii"))


def summary(d):
    return {
        k: d[k]
        for k in ("draft_id", "subject", "to", "mode", "status", "save_to", "body_file", "remote_id")
        if k in d
    }


def recipients(values, exclude=()):
    used = {v.casefold() for v in exclude}
    result = []
    for value in values:
        require(not re.search(r"[\r\n\x00]", value), "ADDRESS", "地址包含非法字符。")
    for _, addr in getaddresses(values):
        require(re.fullmatch(r"[^@\s<>,;]+@[^@\s<>,;]+", addr), "ADDRESS", "请核对完整的邮件地址。")
        if addr.casefold() not in used:
            result.append(addr)
            used.add(addr.casefold())
    return result


def source_defaults(a, source, mode, p):
    sub = header(source, "subject")
    forward = mode == "forward"
    d = {
        "subject": sub
        if re.match(r"^(fw|fwd):" if forward else r"^(re|回复):", sub, re.IGNORECASE)
        else ("Fwd: " if forward else "Re: ") + sub
    }
    if not forward:
        sender = header(source, "reply-to") or header(source, "from")
        d["to"] = recipients([sender], [a["email"]])
        if mode == "reply_all":
            d["to"] += recipients(source.get_all("to", []), [a["email"], *d["to"]])
            d["cc"] = recipients(source.get_all("cc", []), [a["email"], *d["to"]])
        parent = header(source, "message-id")
        if parent:
            d["in_reply_to"] = parent
            d["references"] = (header(source, "references") + " " + parent).strip()
    if p.get("quote_original", True):
        lead = header(source, "from") + " · " + header(source, "date")
        d["quote"] = lead + "\n" + "\n".join("> " + line for line in text_body(source).splitlines())
    if p.get("include_original_attachments", False):
        d["original_files"] = [(f["name"], base64.b64encode(raw).decode()) for f, raw in files(source)]
    return d


def body_text(d):
    if not d.get("body_file"):
        return d.get("body", "")
    path = st.local(d["body_file"])
    require(
        path.is_file() and path.stat().st_size <= 4 * 1024 * 1024,
        "BODY_FILE",
        "正文文件不可读或超过 4 MiB。",
    )
    return path.read_text(encoding="utf-8-sig")


def edit(d, p):
    for k in ("to", "cc", "bcc"):
        if k in p:
            d[k] = recipients(p[k])
    for k in ("include_signature", "subject", "body_format"):
        if k in p:
            d[k] = p[k]
    if "attachments" in p:
        d["attachments"] = [str(st.local(name, external=True)) for name in p["attachments"]]
    if "body_file" in p:
        d["body_file"] = str(st.local(p["body_file"]))
        d.pop("body", None)
        body_text(d)
    elif "body" in p or "draft_id" not in p:
        text = p.get("body", "")
        if not d.get("body_file") and d["save_to"] != "mailbox":
            folder = st.local(p.get("output_dir", "邮件/草稿"))
            ext = {"text": "txt", "html": "html", "markdown": "md"}[d["body_format"]]
            name = st.safe_name(d["subject"] or "草稿")[:60] + "-" + d["draft_id"][-8:] + "." + ext
            d["body_file"] = str(st.export_file(folder, name, text.encode()))
            d["own_file"] = d["body_file"]
        elif d.get("body_file"):
            require(
                d.get("own_file") == d["body_file"],
                "SOURCE_FILE",
                "这是引用文件，请编辑原文或指定另一个 body_file。",
            )
            # Write a new version, preserving manual changes to the previous body.
            path = st.local(d["body_file"])
            d["body_file"] = str(st.export_file(path.parent, path.name, text.encode()))
            d["own_file"] = d["body_file"]
        else:
            d["body"] = text
    d.pop("revision", None)


def build(a, d):
    body = body_text(d)
    html = d["body_format"] == "html"
    for suffix in [
        a.get("signature", "") if d.get("include_signature", True) else "",
        d.get("quote", ""),
    ]:
        if suffix:
            body += ("\n<pre>" + escape(suffix) + "</pre>") if html else "\n\n" + suffix
    msg = EmailMessage(policy=policy.SMTP)
    msg["From"] = formataddr((a.get("display_name", ""), a["email"]))
    for k in ("to", "cc", "bcc"):
        if d[k]:
            msg[k.title()] = ", ".join(d[k])
    msg["Subject"] = d["subject"]
    msg["Message-ID"] = d["mail_id"]
    msg["Date"] = formatdate(localtime=True)
    for field, key in [("In-Reply-To", "in_reply_to"), ("References", "references")]:
        if d.get(key):
            msg[field] = d[key]
    if html:
        visible = Visible()
        visible.feed(body)
        msg.set_content("".join(visible.items))
        msg.add_alternative(body, subtype="html")
    else:
        msg.set_content(body)
    view = {
        **summary(d),
        "from": str(msg["From"]),
        "cc": d["cc"],
        "bcc": d["bcc"],
        "body": body,
        "body_format": d["body_format"],
        "attachments": [],
    }
    total = 0

    def attach(name, raw, source):
        nonlocal total
        total += len(raw)
        require(total <= st.MAX_BYTES, "SIZE", "附件总大小超过工具 64 MiB 限制。")
        major, minor = (mimetypes.guess_type(name)[0] or "application/octet-stream").split("/", 1)
        msg.add_attachment(raw, maintype=major, subtype=minor, filename=name)
        view["attachments"].append(
            {"name": name, "size": len(raw), "sha256": st.digest(raw), "source": source}
        )

    for item in d.get("attachments", []):
        path = st.local(item, external=True)
        require(
            path.is_file() and path.stat().st_size <= st.MAX_BYTES,
            "ATTACHMENT",
            "附件不存在、不可读或超过 64 MiB，请重新核对。",
        )
        attach(path.name, path.read_bytes(), str(path))
    for name, content in d.get("original_files", []):
        attach(name, base64.b64decode(content), "原信")
    view["revision"] = st.digest(st.encoded([a["id"], d["mail_id"], view]))
    return msg, view


def check_remote(box, d):
    uid = box.locate(d["remote_id"], True)
    require(box.folder == box.special("drafts"), "BAD_FOLDER", "原草稿已移动。")
    require("UIDPLUS" in box.c.capabilities, "UNSUPPORTED", "服务器无法安全更新单份草稿。")
    raw = box.fetch(d["remote_id"])
    require(st.digest(raw) == d["remote_hash"], "DRAFT_CHANGED", "服务器草稿已修改，请重新核对。")
    return uid


def save_remote(a, secret, d, msg):
    with mailbox(a, secret) as box:
        require_ledger(not box.pop)
        folder = box.special("drafts")
        previous = check_remote(box, d) if "remote_id" in d else None
        box.select(folder, True)
        checked(box.c.append(name_arg(folder), r"(\Draft)", None, msg.as_bytes()), "服务器草稿保存失败。")
        receipt = box.c.response("APPENDUID")[1]
        if receipt and receipt[-1]:
            uid = receipt[-1].decode().split()[-1]
        else:
            ids = box.ids(folder, ("HEADER", "Message-ID", quoted(d["mail_id"])))
            require(ids, "DRAFT_UNKNOWN", "已提交草稿，未取得远端编号，请先检查邮箱。")
            uid = ids[-1]
        d["remote_id"] = box.msg_id(uid)
        d["remote_hash"] = st.digest(box.fetch(d["remote_id"]))
        if previous and previous != uid:
            box.remove_uid(previous)


def deliver(a, secret, d, p):
    msg, view = build(a, d)
    require(
        p["revision"] == d.get("revision") == view["revision"],
        "STALE_PREVIEW",
        "草稿、正文或附件变动，请重新预览。",
    )
    targets = recipients(d["to"] + d["cc"] + d["bcc"])
    require(targets, "RECIPIENT", "没有收件人。")
    if d.get("remote_id"):
        with mailbox(a, secret) as box:
            check_remote(box, d)
    del msg["Bcc"]
    size = len(msg.as_bytes())
    with connect(a, secret, "smtp") as client:
        limit = client.esmtp_features.get("size", "")
        require(
            not limit.isdigit() or int(limit) == 0 or size <= int(limit),
            "SMTP_SIZE",
            "邮件超过发信服务器大小上限。",
        )
        d["status"] = "sending"
        persist(a, d)
        try:
            refused = client.send_message(msg, from_addr=a["email"], to_addrs=targets)
        except (
            smtplib.SMTPRecipientsRefused,
            smtplib.SMTPSenderRefused,
            smtplib.SMTPDataError,
            smtplib.SMTPNotSupportedError,
        ):
            d["status"] = "draft"
            persist(a, d)
            raise MailError("SEND_REJECTED", "发件服务器拒绝邮件，请检查地址、大小和授权后再试。")
        except (OSError, smtplib.SMTPException, ValueError):
            raise MailError("SEND_UNCERTAIN", "发送结果不明，请核对已发送邮件，禁止盲目重试。")
        d["status"] = "partial" if refused else "sent"
        d["refused"] = list(refused)
        persist(a, d)
    warning = None
    if d.get("remote_id") and not refused:
        try:
            with mailbox(a, secret) as box:
                box.remove_uid(check_remote(box, d))
        except Exception:  # noqa: BLE001 - cleanup must never turn accepted mail into a send failure
            warning = "发件服务器已接受邮件，远端草稿未能清理，请手工核对。"
    if refused:
        raise MailError(
            "PARTIAL_SEND", "部分地址被拒绝，已接受的地址不应再次发送。", refused=list(refused)
        )
    return {"status": "sent", "mail_id": d["mail_id"], "warning": warning}


def run(a, secret, action, p):
    if action == "list_drafts":
        location = p.get("location", "both")
        records = []
        for file in store_dir(a).glob("draft_*.json"):
            d = load(a, file.stem)
            if d["status"] != "sent" and (location == "both" or d["save_to"] in (location, "both")):
                records.append(summary(d))
        start, cursor = pagination(p, a, ("drafts", len(records)))
        end = start + p.get("limit", 20)
        return {
            "drafts": records[start:end],
            "next_cursor": cursor(end) if end < len(records) else None,
            "scope": "当前工具创建的草稿，其他邮件客户端的草稿可用 search 按文件夹查询。",
        }
    if action == "create_draft":
        mode = p.get("mode", "new")
        d = {
            "draft_id": "draft_" + st.token(),
            "mail_id": make_msgid(),
            "mode": mode,
            "subject": "",
            "to": [],
            "cc": [],
            "bcc": [],
            "body_format": "markdown",
            "save_to": p.get("save_to", "workspace"),
            "status": "draft",
        }
        if mode != "new":
            with mailbox(a, secret) as box:
                original = parse(box.fetch(p["source_message_id"]))
            d.update(source_defaults(a, original, mode, p))
    else:
        d = load(a, p["draft_id"])
        if action == "get_draft":
            return {
                **summary(d),
                "cc": d["cc"],
                "bcc": d["bcc"],
                "body": body_text(d),
                "attachments": d.get("attachments", []),
                "refused": d.get("refused", []),
            }
        if action == "send" and d["status"] == "sent" and d.get("revision") == p["revision"]:
            return {"status": "sent", "already_sent": True, "mail_id": d["mail_id"]}
        require(d["status"] == "draft", "DRAFT_LOCKED", "草稿已发出或发送结果待核实，不能再次发送。")
        if action == "delete_draft":
            require(p.get("confirm") is True, "CONFIRM", "需确认删除草稿。")
            if d.get("remote_id"):
                with mailbox(a, secret) as box:
                    box.remove_uid(check_remote(box, d))
            record_path(a, d["draft_id"]).unlink()
            return {"removed": True, "retained_body_file": d.get("body_file")}
        if action == "send":
            return deliver(a, secret, d, p)
        if action == "preview_draft":
            msg, view = build(a, d)
            d["revision"] = view["revision"]
            persist(a, d)
            return view
    edit(d, p)
    msg, _ = build(a, d)
    if d["save_to"] != "workspace":
        save_remote(a, secret, d, msg)
    persist(a, d)
    return summary(d)
