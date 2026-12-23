"""Offline integration tests. All account files, drafts and exports use a temporary profile."""

import contextlib
import json
import os
import sys
import tempfile
import unittest
from email import policy
from email.message import EmailMessage
from email.utils import formatdate
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "program"), str(ROOT.parents[2] / "1_PythonServer")]
import accounts
import drafts
import mail_auth
import mail_store as st
import mailboxes
import main
from app.services.tools.tool_execution_arguments import validate_tool_arguments

SCHEMA = json.loads((ROOT / ".tool/input.schema.json").read_text(encoding="utf-8"))


def sample(idx):
    m = EmailMessage(policy=policy.SMTP)
    m["From"] = "客户 <sales@example.org>"
    m["To"] = "user@example.org, co@example.org"
    m["Cc"] = "team@example.org"
    m["Subject"] = "设备报价 " + str(idx)
    m["Date"] = formatdate(localtime=True)
    m["Message-ID"] = f"<m{idx}@example.org>"
    if idx == 2:
        m["References"] = "<m1@example.org>"
    m.set_content("订单确认，谢谢。")
    m.add_attachment(b"a,b\n1,2", maintype="text", subtype="csv", filename="../工单.csv")
    return m.as_bytes()


class Imap:
    capabilities = ("IMAP4REV1", "MOVE", "UIDPLUS")

    def __init__(self):
        self.data = {"INBOX": {"1": sample(1), "2": sample(2)}, "Trash": {}, "Archive": {}, "Drafts": {}}
        self.calls = []
        self.responses = {}

    def select(self, folder, readonly):
        self.current = mailboxes.decode_folder(folder.strip('"'))
        self.readonly = readonly
        return "OK", [str(len(self.data[self.current])).encode()]

    def list(self):
        return "OK", [b'() "/" "' + mailboxes.encode_folder(n).encode() + b'"' for n in self.data]

    def response(self, name):
        if name == "UIDVALIDITY":
            return name, [b"12"]
        return name, [self.responses.pop(name, None)]

    def create(self, name):
        self.data[mailboxes.decode_folder(name.strip('"'))] = {}
        return "OK", []

    def rename(self, old, new):
        self.data[mailboxes.decode_folder(new.strip('"'))] = self.data.pop(
            mailboxes.decode_folder(old.strip('"'))
        )
        return "OK", []

    def delete(self, name):
        self.data.pop(mailboxes.decode_folder(name.strip('"')))
        return "OK", []

    def status(self, name, *args):
        size = len(self.data[mailboxes.decode_folder(name.strip('"'))])
        return "OK", [f"{name} (MESSAGES {size})".encode()]

    def append(self, name, flags, date, raw):
        d = self.data[name.strip('"')]
        uid = str(max([0, *map(int, d)]) + 1)
        d[uid] = raw
        self.responses["APPENDUID"] = ("12 " + uid).encode()
        return "OK", []

    def uid(self, cmd, u, *args):
        self.calls.append([cmd, u, *args])
        data = self.data[self.current]
        if cmd == "SEARCH":
            return "OK", [" ".join(data).encode()]
        if cmd == "FETCH":
            results = []
            for n in u.split(","):
                if n not in data:
                    continue
                raw = data[n]
                if args[0] == "(RFC822.SIZE)":
                    results.append(f"1 (UID {n} RFC822.SIZE {len(raw)})".encode())
                elif args[0] == "(UID)":
                    results.append(f"1 (UID {n})".encode())
                else:
                    results.extend([(f"1 (UID {n} FLAGS (\\Seen) BODY[]".encode(), raw), b")"])
            return "OK", results
        assert not self.readonly
        if cmd in ("MOVE", "COPY"):
            self.data[args[0].strip('"')][u] = data[u]
            self.responses["COPYUID"] = f"12 {u} {u}".encode()
        if cmd in ("EXPUNGE", "MOVE"):
            del data[u]
        return "OK", []


class FakeSMTP:
    def __init__(self):
        self.esmtp_features = {"size": "1000000"}
        self.sent = []

    def send_message(self, msg, **kw):
        self.sent.append((msg, kw))
        return {}


class MailTest(unittest.TestCase):
    def setUp(self):
        original = (st.CONFIG, st.TEMP)
        self.addCleanup(lambda: setattr(st, "CONFIG", original[0]))
        self.addCleanup(lambda: setattr(st, "TEMP", original[1]))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        st.CONFIG = self.root / "config.json"
        st.TEMP = self.root / "tmp"
        self.enterContext(patch.dict(os.environ, LOCALAPPDATA=tmp.name, TIANCE_WORKSPACE_ROOT=tmp.name))
        self.inbox = Imap()
        self.smtp = FakeSMTP()
        for mod in [mailboxes, drafts, accounts]:
            self.enterContext(patch.object(mod, "connect", self.connect))
        self.reject = False
        self.aid = None

    @contextlib.contextmanager
    def connect(self, a, secret, proto):
        if proto == "smtp" and self.reject:
            raise st.MailError("AUTH_REJECTED", "拒绝登录")
        yield self.smtp if proto == "smtp" else self.inbox

    def call(self, act, expect=None, **p):
        payload = {"action": act, "parameters": p}
        if act not in ("list_accounts", "add_account"):
            payload["account_id"] = self.aid
        self.assertFalse(validate_tool_arguments(payload, SCHEMA))
        res = main.run(payload)
        self.assertEqual(res.get("code"), expect, res)
        return res.get("data", {})

    def register(self, name="测试", split=False):
        d = self.call(
            "add_account",
            name=name,
            provider="qq",
            open_file=False,
            file_layout="split" if split else "single",
        )
        self.aid = d["account_id"]
        if split:
            Path(d["email_file"]).write_text("user@example.org")
            Path(d["auth_code_file"]).write_text("DEMO_NOT_A_REAL_CREDENTIAL")
            p = {"email_file": d["email_file"], "auth_code_file": d["auth_code_file"]}
        else:
            file = Path(d["credentials_file"])
            self.form(file)
            p = {"credentials_file": str(file)}
        info = self.call("login", **p)
        self.assertTrue(info["logged_in"])
        for path in p.values():
            self.assertFalse(Path(path).exists())
        self.assertNotIn("DEMO_NOT_A_REAL_CREDENTIAL", st.CONFIG.read_text(encoding="utf8"))
        return d

    def form(self, path):
        path.write_text(
            "邮箱地址：user@example.org\n授权码：DEMO_NOT_A_REAL_CREDENTIAL\n", encoding="utf-8"
        )

    def test_login_retry(self):
        self.register()
        initial = st.account(self.aid)["credential"]
        f = self.call("prepare_login", open_file=False)["credentials_file"]
        self.form(Path(f))
        self.reject = True
        failure = self.call("login", "LOGIN_FAILED", credentials_file=f)
        self.assertEqual(failure["checks"]["imap"], "ok")
        self.assertTrue(Path(f).exists())
        self.assertEqual(st.account(self.aid)["credential"], initial)
        self.call("login", "FILE_MISMATCH", credentials_file=str(self.root / "another.txt"))
        self.reject = False
        self.call("login", credentials_file=f)
        self.assertFalse(Path(f).exists())
        self.assertNotIn("credential", self.call("get_account"))
        self.call("test_account", service="both")
        self.call("update_account", enabled=False, name="新的名字")
        self.call("test_account", "DISABLED")
        self.call("remove_account", confirm=True)
        self.assertEqual([], self.call("list_accounts")["accounts"])

    def test_cleanup_warning(self):
        self.register()
        p = self.call("prepare_login", open_file=False)["credentials_file"]
        self.form(Path(p))
        with patch.object(accounts, "verify", side_effect=lambda *_: Path(p).write_text("changed")):
            result = self.call("login", credentials_file=p)
        self.assertEqual(result["cleanup_pending"], [p])
        self.assertEqual(Path(p).read_text(), "changed")

    def test_read_and_export(self):
        self.register(split=True)
        r = self.call("search", query="确认", limit=1)
        self.assertEqual(r["count"], 1)
        nxt = self.call("search", query="确认", limit=1, cursor=r["next_cursor"])
        self.assertIsNone(nxt["next_cursor"])
        m = r["messages"][0]["message_id"]
        exported = self.call(
            "read", message_id=m, output_mode="save", save_eml=True, save_attachments="all"
        )
        self.assertNotIn("body", exported)
        self.assertTrue(Path(exported["eml_path"]).is_file())
        self.assertIn("订单确认", Path(exported["path"]).read_text(encoding="utf8"))
        self.assertEqual(Path(exported["attachments"][0]["path"]).read_bytes(), b"a,b\n1,2")
        self.assertIn("BODY.PEEK[]", str(self.inbox.calls))
        self.assertEqual(len(self.call("read_thread", message_id=m)["messages"]), 2)
        self.call("download_attachments", message_id=m, attachment_ids=["1"])
        self.call("read", "UNSAFE_PATH", message_id=m, output_mode="save", output_dir="../outside")
        self.register("另一个邮箱")
        self.call("read", "BAD_ID", message_id=m)
        self.assertEqual(len(self.call("list_accounts")["accounts"]), 2)

    def test_folders(self):
        self.register()
        self.call("create_folder", folder="报价&订单")
        self.assertIn("报价&订单", [r["folder"] for r in self.call("list_folders")["folders"]])
        self.call("rename_folder", folder="报价&订单", new_name="客户")
        self.call("delete_folder", folder="客户", confirm=True)
        self.call("delete_folder", "PROTECTED_FOLDER", folder="INBOX", confirm=True)
        ids = [r["message_id"] for r in self.call("search")["messages"]]
        self.call("mark", message_ids=ids, flagged=True)
        result = self.call("trash", message_ids=ids)
        self.call("restore", message_ids=[r["message_id"] for r in result["results"]])
        self.call("create_folder", folder="work")
        self.call("copy", message_ids=ids, target_folder="work")
        self.call("delete_folder", "NOT_EMPTY", folder="work", confirm=True)
        self.call("archive", message_ids=ids)
        self.call(
            "move",
            message_ids=[r["message_id"] for r in self.call("search", folder="work")["messages"]],
            target_folder="INBOX",
        )
        self.assertEqual(len(self.inbox.data["INBOX"]), 2)

    def test_draft_delivery(self):
        self.register()
        file = self.root / "示例.csv"
        file.write_bytes(b"a,b")
        mid = self.call("search")["messages"][0]["message_id"]
        d = self.call(
            "create_draft",
            mode="reply_all",
            source_message_id=mid,
            body="您好",
            bcc=["bcc@example.org"],
            attachments=[file.name],
            include_original_attachments=True,
        )
        k = d["draft_id"]
        self.assertEqual(self.call("get_draft", draft_id=k)["cc"], ["team@example.org"])
        self.assertEqual(len(self.call("list_drafts")["drafts"]), 1)
        prev = self.call("preview_draft", draft_id=k)
        self.assertEqual(len(prev["attachments"]), 2)
        file.write_bytes(b"new")
        self.call("send", "STALE_PREVIEW", draft_id=k, revision=prev["revision"])
        self.assertEqual(len(self.smtp.sent), 0)
        prev = self.call("preview_draft", draft_id=k)
        for _ in range(2):
            self.call("send", draft_id=k, revision=prev["revision"])
        self.assertEqual(len(self.smtp.sent), 1)
        sent, targets = self.smtp.sent[0]
        self.assertIn("bcc@example.org", targets["to_addrs"])
        self.assertNotIn("Bcc", sent)
        self.assertEqual(sent["In-Reply-To"], "<m2@example.org>")

    def test_remote_drafts(self):
        self.register()
        d = self.call("create_draft", mode="new", body="正文", save_to="both")
        self.call("update_draft", draft_id=d["draft_id"], subject="标题")
        self.assertEqual(len(self.inbox.data["Drafts"]), 1)
        self.call("delete_draft", draft_id=d["draft_id"], confirm=True)
        self.assertEqual(len(self.inbox.data["Drafts"]), 0)

    def test_send_timeout_blocks_repeat(self):
        self.register()
        k = self.call("create_draft", to=["test@example.org"], body="test")["draft_id"]
        version = self.call("preview_draft", draft_id=k)["revision"]
        with patch.object(self.smtp, "send_message", side_effect=TimeoutError):
            self.call("send", "SEND_UNCERTAIN", draft_id=k, revision=version)
        self.call("send", "DRAFT_LOCKED", draft_id=k, revision=version)

    def test_partial_send_and_forward(self):
        self.register()
        m = self.call("search")["messages"][0]["message_id"]
        d = self.call(
            "create_draft",
            mode="forward",
            source_message_id=m,
            to=["ok@example.org", "refused@example.org"],
            body="转发",
        )
        k = d["draft_id"]
        prev = self.call("preview_draft", draft_id=k)
        self.assertTrue(prev["subject"].startswith("Fwd:"))
        self.assertEqual(prev["attachments"], [])
        with patch.object(
            self.smtp, "send_message", return_value={"refused@example.org": (550, b"refused")}
        ) as send:
            failure = self.call("send", "PARTIAL_SEND", draft_id=k, revision=prev["revision"])
            self.assertEqual(failure["refused"], ["refused@example.org"])
            self.call("send", "DRAFT_LOCKED", draft_id=k, revision=prev["revision"])
            send.assert_called_once()

    def test_export_modes_and_custom_profile(self):
        info = self.call(
            "add_account",
            name="自建",
            provider="custom",
            protocol="pop3",
            auth="password",
            pop3={"host": "pop.example.org", "port": 995, "security": "tls"},
            smtp={"host": "smtp.example.org", "port": 587, "security": "starttls"},
            open_file=False,
        )
        self.aid = info["account_id"]
        f = Path(info["credentials_file"])
        f.write_text("邮箱地址：user@example.org\n密码：test-only\n登录用户名：user", encoding="utf8")
        self.call("login", credentials_file=str(f))
        a = st.account(self.aid)
        self.assertEqual(st.unseal(a["credential"])["username"], "user")
        self.assertEqual(a["incoming"]["port"], 995)
        self.register()
        page = self.call("search", output_mode="both", limit=1)
        self.assertTrue(Path(page["path"]).is_file())
        mid = page["messages"][0]["message_id"]
        r = self.call("read", message_id=mid, output_mode="both", body_format="text")
        self.assertIn("订单确认", r["body"])
        self.assertTrue(Path(r["path"]).is_file())
        d = self.call("read", message_id=mid, output_mode="save")
        self.assertNotEqual(d["path"], r["path"])

    def test_examples_and_schema(self):
        examples = json.loads((ROOT / ".tool/examples.json").read_text(encoding="utf8"))
        for example in examples:
            for line in example["content"].splitlines():
                if line.startswith("{"):
                    self.assertFalse(validate_tool_arguments(json.loads(line), SCHEMA), line)
        for bad in [
            {"action": "read", "parameters": {"message_id": "x"}},
            {"action": "login", "account_id": "mail_1", "parameters": {"password": "fake"}},
            {"action": "add_account", "parameters": {"name": "x", "provider": "custom"}},
        ]:
            self.assertTrue(validate_tool_arguments(bad, SCHEMA))

    def test_oauth_callback_and_refresh(self):
        import base64
        import hashlib
        import http.client
        import io
        import threading
        from urllib.parse import parse_qs, urlencode, urlsplit

        for provider in ("gmail", "microsoft365"):
            auth_url = {}
            replies = []
            sent = []

            def browser(url, auth_url=auth_url, replies=replies, sent=sent):
                auth_url.update(parse_qs(urlsplit(url).query))
                callback = urlsplit(auth_url["redirect_uri"][0])

                def local():
                    for state in ["wrong-state", auth_url["state"][0]]:
                        conn = http.client.HTTPConnection("127.0.0.1", callback.port, timeout=4)
                        conn.request("GET", "/?" + urlencode({"state": state, "code": "dummy"}))
                        response = conn.getresponse()
                        replies.append(response.status)
                        response.read()
                        conn.close()

                thread = threading.Thread(target=local)
                thread.start()
                sent.append(thread)

            def endpoint(endpoint, data, timeout, auth_url=auth_url):
                params = parse_qs(data.decode())
                if "code" in params:
                    hashed = hashlib.sha256(params["code_verifier"][0].encode()).digest()
                    self.assertEqual(
                        base64.urlsafe_b64encode(hashed).rstrip(b"=").decode(),
                        auth_url["code_challenge"][0],
                    )
                    return io.BytesIO(b'{"access_token":"first","refresh_token":"ref1","expires_in":12}')
                self.assertEqual(params["refresh_token"], ["ref1"])
                return io.BytesIO(b'{"access_token":"second","refresh_token":"ref2","expires_in":3600}')

            with (
                patch.object(os, "startfile", browser),
                patch.object(mail_auth.http, "build_opener") as opener,
            ):
                opener.return_value.open.side_effect = endpoint
                info = self.call(
                    "add_account", name="OAuth", provider=provider, auth="oauth2", open_file=False
                )
                self.aid = info["account_id"]
                file = Path(info["credentials_file"])
                data = "邮箱地址：user@example.org\n客户端ID：demo-client\n"
                if provider == "gmail":
                    data += "客户端密钥：demo-secret\n"
                file.write_text(data, encoding="utf8")
                self.call("login", credentials_file=str(file))
                sent[0].join(5)
                self.assertEqual(replies, [400, 200])
                self.call("test_account")
                self.assertEqual(st.unseal(st.account(self.aid)["credential"])["refresh"], "ref2")
                self.assertFalse(file.exists())

    def test_config_failure_and_update(self):
        self.register()
        original = st.CONFIG.read_bytes()
        template = Path(self.call("prepare_login", open_file=False)["credentials_file"])
        template.unlink()
        newpath = Path(self.call("prepare_login", open_file=False)["credentials_file"])
        self.assertTrue(newpath.exists())
        self.form(newpath)
        with patch.object(st, "atomic", side_effect=OSError):
            self.call("login", "SAVE_FAILED", credentials_file=str(newpath))
        self.assertTrue(newpath.exists())
        self.assertEqual(
            st.account(self.aid)["credential"], json.loads(original)["accounts"][self.aid]["credential"]
        )

    def test_draft_changes_and_account_isolation(self):
        self.register()
        a = self.aid
        r = self.call("create_draft", body="draft", to=["to@example.org"])
        k = r["draft_id"]
        prev = self.call("preview_draft", draft_id=k)
        Path(r["body_file"]).write_text("changed", encoding="utf8")
        self.call("send", "STALE_PREVIEW", draft_id=k, revision=prev["revision"])
        self.register("second")
        self.call("get_draft", "NO_DRAFT", draft_id=k)
        self.aid = a
        self.assertEqual(self.call("get_draft", draft_id=k)["body"], "changed")
        self.assertFalse(self.smtp.sent)
