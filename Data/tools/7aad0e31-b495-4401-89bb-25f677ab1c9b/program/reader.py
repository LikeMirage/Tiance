"""MIME reading, client-side filtering, export. No remote content is fetched."""

import json
import re
from datetime import datetime
from email import policy
from email.parser import BytesParser
from email.utils import parsedate_to_datetime
from html import escape
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import quote

import mail_store as st
from mail_store import MailError, require


class Visible(HTMLParser):
    def __init__(self):
        super().__init__()
        self.items = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style", "head", "iframe", "object"):
            self.hidden += 1
        elif tag in ("p", "br", "li", "div", "tr", "h1", "h2", "h3", "hr"):
            self.items.append("\n")

    def handle_endtag(self, tag):
        if self.hidden and tag in ("script", "style", "head", "iframe", "object"):
            self.hidden -= 1

    def handle_data(self, data):
        if not self.hidden:
            self.items.append(data)


def parse(raw):
    return BytesParser(policy=policy.default).parsebytes(raw)


def text_body(msg):
    part = msg.get_body(preferencelist=("plain", "html"))
    if not part:
        return ""
    data = part.get_payload(decode=True) or b""
    try:
        s = data.decode(part.get_content_charset() or "utf-8", errors="replace")
    except LookupError:
        s = data.decode("utf-8", errors="replace")
    if part.get_content_type() == "text/html":
        parser = Visible()
        parser.feed(s)
        s = "".join(parser.items)
    return s.strip()


def md_safe(s):
    # Preserve text while preventing mail-authored active HTML, images and links.
    return re.sub(r"([\\\[\]*_#~" + chr(96) + r"|])", r"\\\1", escape(s, quote=False))


def header(msg, key):
    return " ".join(str(v) for v in msg.get_all(key, [])).replace("\r", " ").replace("\n", " ")


def meta(msg, mid):
    return {
        "message_id": mid,
        **{key: header(msg, key) for key in ("from", "to", "cc", "date", "subject", "reply-to")},
    }


def files(msg):
    def visit(m):
        if m.get_filename() or m.is_attachment() or m.get_content_maintype() not in ("multipart", "text"):
            yield m
        elif m.is_multipart():
            for child in m.iter_parts():
                yield from visit(child)

    for index, part in enumerate(visit(msg), 1):
        data = part.get_payload(decode=True)
        if data is None:
            sub = part.get_payload()
            data = sub[0].as_bytes() if isinstance(sub, list) and sub else part.as_bytes()
        label = part.get_filename() or (
            "邮件.eml" if part.get_content_type() == "message/rfc822" else f"附件-{index}"
        )
        yield (
            {
                "attachment_id": str(index),
                "name": st.safe_name(label),
                "size": len(data),
                "mime": part.get_content_type(),
            },
            data,
        )


def pagination(p, a, scope):
    key = st.digest(
        json.dumps(
            [scope, {k: v for k, v in p.items() if k not in ("cursor", "limit")}], sort_keys=True
        ).encode()
    )
    offset = 0
    if p.get("cursor"):
        prior, offset = st.unpack(p["cursor"], a["id"], "page", 2)
        require(
            prior == key and type(offset) is int and offset >= 0,
            "PAGE_EXPIRED",
            "查询条件或列表已改变，请重新查询。",
        )
    return offset, lambda n: st.pack(a["id"], "page", key, n)


def instant(s):
    try:
        t = datetime.fromisoformat(s)
        if t.tzinfo:
            return t.timestamp()
    except (ValueError, OverflowError):
        pass
    raise MailError("BAD_DATE", "请输入带时区的 ISO 8601 时间。")


def output_folder(a, p):
    return st.local(p.get("output_dir") or ("邮件/" + st.safe_name(a["name"]) + "-" + a["id"][-8:]))


def search(box, p):
    a = box.a
    folder = p.get("folder", "INBOX")
    criteria = []
    for key, flag in [("unread", "UNSEEN"), ("flagged", "FLAGGED")]:
        if key in p:
            require(not box.pop, "UNSUPPORTED", "POP3 不提供未读和星标筛选。")
            criteria.append(flag if p[key] else ("SEEN" if key == "unread" else "UNFLAGGED"))
    ids = box.ids(folder, tuple(criteria or ["ALL"]))
    if p.get("order", "newest") == "newest":
        ids.reverse()
    start, cursor = pagination(p, a, ("search", box.valid, st.digest(json.dumps(ids).encode())))
    limit = p.get("limit", 20)
    since = instant(p["since"]) if "since" in p else float("-inf")
    before = instant(p["before"]) if "before" in p else float("inf")
    require(before > since, "BAD_DATE", "截止时间须晚于起始时间。")
    query = p.get("query", "").casefold()
    rows = []
    end = min(len(ids), start + (40 if query or "has_attachments" in p else 800))
    idx = start
    for offset in range(start, end, 50):
        batch = ids[offset : min(end, offset + 50)]
        for uid, raw, flags in box.headers(batch):
            idx = offset + batch.index(uid) + 1
            mid = box.msg_id(uid)
            row = meta(parse(raw), mid)
            if not box.pop:
                row.update(unread=r"\seen" not in flags, flagged=r"\flagged" in flags)
            if any(
                p[k].casefold() not in row[k].casefold()
                for k in ("from", "to", "cc", "subject")
                if k in p
            ):
                continue
            if "since" in p or "before" in p:
                try:
                    if not since <= parsedate_to_datetime(row["date"]).timestamp() < before:
                        continue
                except (ValueError, TypeError, OverflowError, OSError):
                    continue
            matched = not query or any(
                query in row[k].casefold() for k in ("from", "to", "cc", "subject")
            )
            if not matched or "has_attachments" in p:
                msg = parse(box.fetch(mid))
                if not matched and query not in text_body(msg).casefold():
                    continue
                if "has_attachments" in p and bool(next(files(msg), None)) != p["has_attachments"]:
                    continue
            rows.append(row)
            if len(rows) >= limit:
                break
        if len(rows) >= limit:
            break
        idx = offset + len(batch)
    mode = p.get("output_mode", "result")
    data = {"folder": folder, "count": len(rows), "next_cursor": cursor(idx) if idx < len(ids) else None}
    if mode != "save":
        data["messages"] = rows
    if mode != "result":
        lines = ["# 邮件索引", md_safe(a["email"]) + " · " + md_safe(folder), ""]
        for row in rows:
            lines += [
                "## " + md_safe(row["subject"]),
                md_safe(row["from"]) + " · " + md_safe(row["date"]),
                "",
                row["message_id"],
                "",
            ]
        data["path"] = str(
            st.export_file(
                output_folder(a, p), "邮件索引.md", "\n".join(lines).encode(), p.get("overwrite")
            )
        )
    return data


def export_parts(parts, directory, overwrite):
    receipts = []
    used = set()
    for info, data in parts:
        filename = info["name"]
        if filename.casefold() in used:
            filename = info["attachment_id"] + "-" + filename
        used.add(filename.casefold())
        try:
            path = st.export_file(directory, filename, data, overwrite)
            receipts.append(dict(info, path=str(path)))
        except OSError:
            receipts.append(dict(info, error="附件写入失败"))
    return receipts


def read_one(box, p, mid):
    mode = p.get("output_mode", "result")
    raw = box.fetch(mid, p.get("mark_read", False))
    msg = parse(raw)
    data = meta(msg, mid)
    body = text_body(msg)
    parts = list(files(msg))
    data["attachments"] = [info for info, _ in parts]
    fmt = p.get("body_format", "markdown")
    if mode != "save":
        data["body"] = {
            "html": "<pre>" + escape(body) + "</pre>",
            "text": body,
            "markdown": md_safe(body),
        }[fmt]
    if mode != "result":
        folder = output_folder(box.a, p) / (
            st.safe_name(data["subject"]) + "-" + st.digest(mid.encode())[:10]
        )
        overwrite = p.get("overwrite", False)
        if p.get("save_attachments") == "all":
            data["attachments"] = export_parts(parts, folder / "附件", overwrite)
        if p.get("save_eml"):
            data["eml_path"] = str(st.export_file(folder, "原信.eml", raw, overwrite))
        lines = ["# " + md_safe(data["subject"]), "", "账户 " + md_safe(box.a["email"])]
        for key, label in [("from", "发件人"), ("to", "收件人"), ("cc", "抄送"), ("date", "时间")]:
            if data[key]:
                lines.append("- " + label + " " + md_safe(data[key]))
        lines += ["", "## 正文", "", md_safe(body), ""]
        if parts:
            lines += ["## 附件", ""]
        for item in data["attachments"]:
            name = md_safe(item["name"])
            if item.get("path"):
                link = quote(Path(item["path"]).relative_to(folder).as_posix())
                lines.append(f"- [{name}]({link})")
            else:
                lines.append("- " + name + " · " + item.get("error", "未下载"))
        data["path"] = str(st.export_file(folder, "邮件.md", "\n".join(lines).encode(), overwrite))
    return data


def related(box, mid):
    base = parse(box.fetch(mid))
    folder = box.folder

    def keys(m):
        return set(
            re.findall(
                r"<[^<>\s]+>", " ".join(header(m, k) for k in ("message-id", "references", "in-reply-to"))
            )
        )

    known = keys(base)
    if not known:
        return [mid], False
    ids = box.ids(folder)
    scope = ids[-2000:]
    graph = {}
    for offset in range(0, len(scope), 80):
        for uid, raw, _ in box.headers(scope[offset : offset + 80]):
            graph[box.msg_id(uid)] = keys(parse(raw))
    selected = {mid}
    while True:
        new = {k for k, refs in graph.items() if refs & known} - selected
        if not new:
            break
        selected.update(new)
        for k in new:
            known.update(graph[k])
    return ([mid] if mid not in graph else []) + [k for k in graph if k in selected], len(ids) > len(
        scope
    )


def read_action(box, action, p):
    if action == "search":
        return search(box, p)
    mid = p["message_id"]
    if action == "download_attachments":
        parts = list(files(parse(box.fetch(mid))))
        ids = set(p.get("attachment_ids", []))
        require(
            ids <= {info["attachment_id"] for info, _ in parts},
            "NO_ATTACHMENT",
            "找不到指定附件，请核对邮件及附件编号。",
        )
        selected = [part for part in parts if not ids or part[0]["attachment_id"] in ids]
        return {"attachments": export_parts(selected, output_folder(box.a, p), p.get("overwrite", False))}
    if action == "read":
        return read_one(box, p, mid)
    mids, truncated = related(box, mid)
    start, cursor = pagination(p, box.a, ("thread", mids))
    end = start + p.get("limit", 20)
    return {
        "messages": [read_one(box, p, m) for m in mids[start:end]],
        "scope": "当前文件夹，按原信和引用头关联",
        "recent_2000_only": truncated,
        "next_cursor": cursor(end) if end < len(mids) else None,
    }
