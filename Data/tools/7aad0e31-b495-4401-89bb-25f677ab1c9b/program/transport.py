"""TLS only. Do not include server responses or credentials in tool errors."""

import base64
import contextlib
import imaplib
import poplib
import smtplib
import ssl

from mail_store import MailError

TIMEOUT = 28


def xoauth(user, access):
    return f"user={user}\x01auth=Bearer {access}\x01\x01"


def auth_pop(client, value):
    cmd = "AUTH XOAUTH2 " + base64.b64encode(value.encode()).decode("ascii")
    client._putcmd(cmd)
    line = client._getresp()
    if not line.startswith(b"+OK"):
        client._shortcmd("")


def open_connection(a, secret, protocol):
    cfg = a["smtp"] if protocol == "smtp" else a["incoming"]
    tls = cfg["security"] == "tls"
    ctx = ssl.create_default_context()
    host, port = cfg["host"], cfg["port"]
    user = secret.get("username") or a["email"]
    auth = xoauth(user, secret["access"]) if secret.get("access") else None
    client = None
    try:
        if protocol == "smtp":
            client = (
                smtplib.SMTP_SSL(host, port, context=ctx, timeout=TIMEOUT)
                if tls
                else smtplib.SMTP(host, port, timeout=TIMEOUT)
            )
            client.ehlo()
            if not tls:
                client.starttls(context=ctx)
                client.ehlo()
            if auth:
                client.auth("XOAUTH2", lambda challenge=None: auth if challenge is None else "")
            else:
                client.login(user, secret["password"])
        elif protocol == "imap":
            client = (
                imaplib.IMAP4_SSL(host, port, ssl_context=ctx, timeout=TIMEOUT)
                if tls
                else imaplib.IMAP4(host, port, timeout=TIMEOUT)
            )
            if not tls:
                client.starttls(ctx)
            if auth:
                responses = iter([auth.encode()])
                client.authenticate("XOAUTH2", lambda challenge: next(responses, b""))
            else:
                client.login(client._quote(user), secret["password"])
            if a["provider"] in ("163", "126", "yeah") and "ID" in client.capabilities:
                imaplib.Commands.setdefault("ID", ("AUTH", "SELECTED"))
                client._simple_command("ID", '("name" "TianceMail" "version" "1.0" "vendor" "Tiance")')
        elif protocol == "pop3":
            client = (
                poplib.POP3_SSL(host, port, context=ctx, timeout=TIMEOUT)
                if tls
                else poplib.POP3(host, port, timeout=TIMEOUT)
            )
            if not tls:
                client.stls(context=ctx)
            if auth:
                auth_pop(client, auth)
            else:
                client.user(user)
                client.pass_(secret["password"])
        else:
            raise MailError("PROTOCOL", "未知邮件协议。")
        return client
    except BaseException:
        if client:
            with contextlib.suppress(Exception):
                client.shutdown() if protocol == "imap" else client.close()
        raise


@contextlib.contextmanager
def connect(a, secret, protocol):
    try:
        client = open_connection(a, secret, protocol)
    except ssl.SSLError:
        raise MailError("TLS_FAILED", "TLS 握手或证书验证失败，请检查主机、端口和加密方式。")
    except (TimeoutError, imaplib.IMAP4.abort, smtplib.SMTPServerDisconnected):
        raise MailError("TIMEOUT", "服务器超时或中断连接，请检查网络和服务器配置。")
    except (smtplib.SMTPAuthenticationError, imaplib.IMAP4.error, poplib.error_proto):
        raise MailError("AUTH_REJECTED", "服务器拒绝登录，请检查账号、授权码、协议开关及授权范围。")
    except (smtplib.SMTPException, UnicodeError):
        raise MailError("SMTP_AUTH", "服务器不支持当前认证方式，检查 SMTP AUTH 及客户端授权。")
    except OSError:
        raise MailError("CONNECTION", "连接失败，请检查网络、域名、端口或服务器设置。")
    try:
        yield client
    except (imaplib.IMAP4.error, poplib.error_proto, smtplib.SMTPException, OSError):
        raise MailError("MAIL_SERVER", "邮件服务器未完成操作，请检查连接和邮箱权限，重试前确认实际结果。")
    finally:
        with contextlib.suppress(Exception):
            if protocol == "imap":
                client.logout()
            else:
                client.quit()
