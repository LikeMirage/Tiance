"""Loopback-only wire tests. cryptography is used solely for the disposable test certificate."""

import contextlib
import ipaddress
import os
import socketserver
import ssl
import sys
import tempfile
import threading
import unittest
from datetime import UTC, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / "program"), str(ROOT.parents[2] / "1_PythonServer")]

import accounts
import mail_store as st
import mailboxes
import main
import reader
import test_mail
from mail_store import MailError

try:
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
except ImportError:
    x509 = None


class LocalProtocol(socketserver.StreamRequestHandler):
    def line(self, content):
        self.wfile.write(content + b"\r\n")
        self.wfile.flush()

    def handle(self):
        fn = getattr(self, self.server.protocol)
        fn()

    def smtp(self):
        self.line(b"220 local SMTP test")
        for line in self.rfile:
            cmd = line.split()[0].upper()
            if cmd == b"EHLO":
                self.line(b"250-test")
                if not isinstance(self.connection, ssl.SSLSocket):
                    self.line(b"250-STARTTLS")
                self.line(b"250-AUTH PLAIN XOAUTH2")
                self.line(b"250 SIZE 1234567")
            elif cmd == b"STARTTLS":
                self.line(b"220 ready")
                self.connection = self.server.ctx.wrap_socket(self.connection, server_side=True)
                self.rfile = self.connection.makefile("rb")
                self.wfile = self.connection.makefile("wb")
                try:
                    return self.smtp_secure()
                finally:
                    self.connection.close()
            elif cmd == b"AUTH":
                self.line(b"235 ok")
            elif cmd in (b"MAIL", b"RCPT"):
                self.line(b"250 accepted")
            elif cmd == b"DATA":
                self.line(b"354 go ahead")
                body = []
                for data in self.rfile:
                    if data == b".\r\n":
                        break
                    body.append(data[1:] if data.startswith(b"..") else data)
                self.server.received.append(b"".join(body))
                self.line(b"250 queued")
            elif cmd == b"QUIT":
                self.line(b"221 ok")
                return
            else:
                self.line(b"500 unexpected")

    def smtp_secure(self):
        for line in self.rfile:
            cmd = line.split()[0].upper()
            if cmd == b"EHLO":
                self.line(b"250-test")
                self.line(b"250-AUTH PLAIN XOAUTH2")
                self.line(b"250 SIZE 1234567")
            elif cmd == b"AUTH":
                self.line(b"235 ok")
            elif cmd == b"QUIT":
                self.line(b"221 bye")
                return
            else:
                self.line(b"500 unexpected")

    def imap(self):
        self.line(b"* OK test")
        for line in self.rfile:
            tag, cmd, *args = line.strip().split()
            if cmd == b"CAPABILITY":
                self.line(b"* CAPABILITY IMAP4rev1 UIDPLUS AUTH=XOAUTH2 MOVE")
            elif cmd == b"AUTHENTICATE":
                self.line(b"+ ")
                self.rfile.readline()
            elif cmd == b"LOGIN":
                pass
            elif cmd == b"LOGOUT":
                self.line(b"* BYE closing")
                return
            elif cmd == b"LIST":
                self.line(b'* LIST (\\HasNoChildren) "/" "INBOX"')
            elif cmd in (b"EXAMINE", b"SELECT"):
                self.line(b"* 1 EXISTS")
                self.line(b"* OK [UIDVALIDITY 192] uid")
            elif cmd == b"UID":
                if args[0] == b"SEARCH":
                    self.line(b"* SEARCH 12")
                elif b"RFC822.SIZE" in line:
                    self.line(b"* 1 FETCH (UID 12 RFC822.SIZE 1234)")
                else:
                    raw = test_mail.sample(1)
                    self.line(b"* 1 FETCH (UID 12 FLAGS () BODY[] {" + str(len(raw)).encode() + b"}")
                    self.line(raw + b")")
            else:
                self.line(tag + b" BAD unrecognized")
                continue
            self.line(tag + b" OK done")

    def pop3(self):
        self.line(b"+OK ready")
        for line in self.rfile:
            cmd = line.split()[0]
            if cmd in (b"USER", b"PASS", b"AUTH"):
                self.line(b"+OK ok")
            elif cmd == b"UIDL":
                self.line(b"+OK ids")
                self.line(b"1 stable-id")
                self.line(b".")
            elif cmd == b"LIST":
                self.line(b"+OK 1 555")
            elif cmd in (b"TOP", b"RETR"):
                self.line(b"+OK content")
                self.line(test_mail.sample(1))
                self.line(b".")
            elif cmd == b"QUIT":
                self.line(b"+OK bye")
                return
            else:
                self.line(b"-ERR not implemented")


@unittest.skipUnless(x509, "Requires cryptography for test certificates")
class TLSCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        td = tempfile.TemporaryDirectory()
        cls.addClassCleanup(td.cleanup)
        folder = Path(td.name)
        cert, key = folder / "cert.pem", folder / "key.pem"
        private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        who = x509.Name([x509.NameAttribute(x509.oid.NameOID.COMMON_NAME, "localhost")])
        now = datetime.now(UTC)
        signed = (
            x509.CertificateBuilder()
            .subject_name(who)
            .issuer_name(who)
            .public_key(private.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=1))
            .add_extension(
                x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address("127.0.0.1"))]), False
            )
            .sign(private, hashes.SHA256())
        )
        key.write_bytes(
            private.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
        )
        cert.write_bytes(signed.public_bytes(serialization.Encoding.PEM))
        cls.serverctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        cls.serverctx.load_cert_chain(str(cert), str(key))
        cls.clientctx = ssl.create_default_context(cafile=str(cert))

    @contextlib.contextmanager
    def local(self, protocol, security="tls"):
        with socketserver.ThreadingTCPServer(("127.0.0.1", 0), LocalProtocol) as srv:
            srv.protocol = protocol
            srv.ctx = self.serverctx
            if protocol == "smtp":
                self.received = srv.received = []
            if security == "tls":
                srv.socket = srv.ctx.wrap_socket(srv.socket, server_side=True)
            thread = threading.Thread(target=srv.serve_forever, args=(0.02,), daemon=True)
            thread.start()
            try:
                yield {"host": "127.0.0.1", "port": srv.server_address[1], "security": security}
            finally:
                srv.shutdown()
                thread.join()

    def check_wire(self, proto, security):
        with (
            self.local(proto) as incoming,
            self.local("smtp", security) as out,
            patch.object(ssl, "create_default_context", return_value=self.clientctx),
        ):
            a = {
                "id": "mail_0",
                "protocol": proto,
                "provider": "custom",
                "email": "user@example.org",
                "incoming": incoming,
                "smtp": out,
            }
            for secret in [{"password": "demo only"}, {"access": "mock token"}]:
                self.assertEqual(accounts.verify(a, secret, "both"), {proto: "ok", "smtp": "ok"})
                with mailboxes.mailbox(a, secret) as box:
                    self.assertEqual(box.folders()[0]["folder"], "INBOX")
                    r = reader.search(box, {"subject": "报价"})
                    info = reader.read_one(box, {}, r["messages"][0]["message_id"])
                    self.assertIn("订单确认", info["body"])
                    self.assertEqual(len(info["attachments"]), 1)
                    if proto == "pop3":
                        with self.assertRaises(MailError):
                            box.select("Other")

    def test_imap_smtp_tls(self):
        self.check_wire("imap", "tls")

    def test_pop_smtp_starttls(self):
        self.check_wire("pop3", "starttls")

    def test_local_roundtrip(self):
        with (
            tempfile.TemporaryDirectory() as tmp,
            patch.dict(os.environ, LOCALAPPDATA=tmp, TIANCE_WORKSPACE_ROOT=tmp),
            patch.object(st, "CONFIG", Path(tmp) / "config.json"),
            patch.object(st, "TEMP", Path(tmp) / "forms"),
            self.local("imap") as incoming,
            self.local("smtp") as smtp,
            patch.object(ssl, "create_default_context", return_value=self.clientctx),
        ):

            def call(action, **p):
                data = main.run({"action": action, "account_id": account, "parameters": p})
                self.assertTrue(data["ok"], data)
                return data["data"]

            a = accounts.new(
                {"name": "本机", "provider": "custom", "imap": incoming, "smtp": smtp, "open_file": False}
            )
            account = a["account_id"]
            template = Path(a["credentials_file"])
            template.write_text(
                "邮箱地址：user@example.org\n授权码：demo\n登录用户名：\n", encoding="utf-8"
            )
            call("login", credentials_file=str(template))
            self.assertFalse(template.exists())
            self.assertFalse(self.received)
            mid = call("search")["messages"][0]["message_id"]
            exported = call("read", message_id=mid, output_mode="save", save_attachments="all")
            draft = call(
                "create_draft",
                mode="reply",
                source_message_id=mid,
                body="已收到文件",
                attachments=[exported["attachments"][0]["path"]],
                bcc=["bcc@example.org"],
            )
            did = draft["draft_id"]
            version = call("preview_draft", draft_id=did)["revision"]
            self.assertFalse(self.received)
            call("send", draft_id=did, revision=version)
            call("send", draft_id=did, revision=version)
            self.assertEqual(len(self.received), 1)
            msg = reader.parse(self.received[0])
            self.assertIn("已收到文件", reader.text_body(msg))
            self.assertNotIn("Bcc", msg)
            self.assertEqual(next(reader.files(msg))[1], b"a,b\n1,2")
