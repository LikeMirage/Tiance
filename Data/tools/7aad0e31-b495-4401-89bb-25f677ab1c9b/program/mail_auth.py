"""Interactive desktop OAuth with PKCE. Only fixed provider endpoints receive tokens."""

import base64
import hashlib
import json
import os
import secrets
import time
import urllib.parse as url
import urllib.request as http
from http.server import BaseHTTPRequestHandler, HTTPServer

from mail_store import MailError, require, save, seal

GOOGLE = ("https://accounts.google.com/o/oauth2/v2/auth", "https://oauth2.googleapis.com/token")
MS = (
    "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
    "https://login.microsoftonline.com/common/oauth2/v2.0/token",
)


class NoRedirect(http.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def exchange(a, secret, **params):
    google = a["provider"] == "gmail"
    endpoint = (GOOGLE if google else MS)[1]
    params["client_id"] = secret["client_id"]
    if google and secret.get("client_secret"):
        params["client_secret"] = secret["client_secret"]
    try:
        opener = http.build_opener(NoRedirect())
        with opener.open(endpoint, url.urlencode(params).encode(), timeout=25) as r:
            data = json.load(r)
        secret["access"] = data["access_token"]
        secret["expires"] = time.time() + int(data.get("expires_in", 3600))
        if data.get("refresh_token"):
            secret["refresh"] = data["refresh_token"]
    except (OSError, ValueError, KeyError, TypeError):
        raise MailError(
            "OAUTH_TOKEN", "无法获取或续期 OAuth 令牌。检查网络、桌面客户端配置与授权，必要时重新登录。"
        )
    require(secret.get("refresh"), "OAUTH_OFFLINE", "没有取得离线授权，请重新同意授权。")


def authorize(a, secret):
    google = a["provider"] == "gmail"
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(56)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    result = {}

    class Callback(BaseHTTPRequestHandler):
        timeout = 5

        def log_message(self, *args):
            pass

        def do_GET(self):
            query = url.parse_qs(url.urlsplit(self.path).query)
            if url.urlsplit(self.path).path != "/" or query.get("state") != [state]:
                self.send_response(400)
            else:
                result.update(query)
                self.send_response(200)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.end_headers()
            self.wfile.write("请关闭此页，回到天策查看认证结果。".encode())

    class LocalServer(HTTPServer):
        def handle_error(self, request, client_address):
            # Never log authorization callback URLs or codes.
            pass

    with LocalServer(("127.0.0.1", 0), Callback) as server:
        server.timeout = 1
        host = "127.0.0.1" if google else "localhost"
        redirect_uri = f"http://{host}:{server.server_port}/"
        scope = (
            "https://mail.google.com/"
            if google
            else (
                "offline_access https://outlook.office.com/SMTP.Send https://outlook.office.com/"
                + ("POP.AccessAsUser.All" if a["protocol"] == "pop3" else "IMAP.AccessAsUser.All")
            )
        )
        query = {
            "client_id": secret["client_id"],
            "response_type": "code",
            "redirect_uri": redirect_uri,
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
            "login_hint": a["email"],
            "scope": scope,
            "prompt": "consent",
        }
        if google:
            query["access_type"] = "offline"
        os.startfile((GOOGLE if google else MS)[0] + "?" + url.urlencode(query))
        until = time.monotonic() + 180
        while not result and time.monotonic() < until:
            server.handle_request()
    require(
        result.get("code"), "OAUTH_CANCELLED", "授权取消、被拒或超时，请检查桌面应用回调地址与邮件权限。"
    )
    exchange(
        a,
        secret,
        code=result["code"][0],
        redirect_uri=redirect_uri,
        code_verifier=verifier,
        grant_type="authorization_code",
    )


def refresh(a, secret):
    if secret.get("refresh") and secret.get("expires", 0) < time.time() + 90:
        exchange(a, secret, refresh_token=secret["refresh"], grant_type="refresh_token")
        a["credential"] = seal(secret)
        save(a)
    return secret
