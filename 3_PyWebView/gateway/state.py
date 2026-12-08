"""Gateway-owned credentials, TLS configuration and revocable browser sessions."""
import asyncio
import base64
from collections import OrderedDict
from dataclasses import dataclass, field
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import ssl
import tempfile
import time

from app.infra.secrets.secret_codec import decrypt_secret, encrypt_secret
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.kdf.argon2 import Argon2id
from cryptography.hazmat.primitives.serialization.pkcs12 import load_key_and_certificates
from settings_file import read_settings, settings_path


def protect(value):
    # The shared codec trims input. Encode first so PFX passwords retain whitespace.
    if not value:
        return None
    encrypted = encrypt_secret(base64.b64encode(value.encode()).decode())
    if not encrypted:
        raise ValueError("无法保存加密凭据。")
    return encrypted


def reveal(value):
    if not value:
        return ""
    return base64.b64decode(decrypt_secret(value), validate=True).decode()


class Settings:
    def __init__(self, data_root):
        self.path = settings_path(data_root)
        self.values = dict(localBypassEnabled=True, httpsEnabled=False, httpsPort=18443,
                           certificatePath="", certificatePassword=None, passwordHash=None,
                           passwordSalt=None, deviceId=None, deviceKey=None, invite=None, revision=0, maxWebBrowsers=1,
                           webIpBans={}, webIpAllows={}, webListEnabled=None, webListMode="black",
                           webBanOwner=None, webClientName="")
        self.values.update(read_settings(self.path))

    def update(self, **changes):
        values = self.values | changes
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=self.path.parent)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump(dict(version=2, settings=values), f)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
        finally:
            Path(tmp).unlink(missing_ok=True)
        self.values = values


def tls_context(settings):
    data = Path(settings["certificatePath"]).read_bytes()
    key, cert, chain = load_key_and_certificates(data, reveal(settings["certificatePassword"]).encode() or None)
    if key is None or cert is None:
        raise ValueError("PFX 缺少证书或私钥。")
    password = secrets.token_bytes(32).hex().encode()
    key_bytes = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                  serialization.BestAvailableEncryption(password))
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    with tempfile.TemporaryDirectory() as temp:
        pem = Path(temp) / "chain.pem"
        pem.write_bytes(key_bytes + b"".join(c.public_bytes(serialization.Encoding.PEM) for c in (cert, *chain)))
        ctx.load_cert_chain(str(pem), password=password)
    return ctx


def derive(password, salt):
    return Argon2id(salt=salt, length=32, iterations=3, lanes=2, memory_cost=65536).derive(password.encode())


def hash_password(password):
    salt = secrets.token_bytes(16)
    return dict(passwordHash=derive(password, salt).hex(), passwordSalt=salt.hex())


def matches(password, settings):
    return bool(isinstance(password, str) and password and settings["passwordHash"]
                and hmac.compare_digest(derive(password, bytes.fromhex(settings["passwordSalt"])).hex(),
                                        settings["passwordHash"]))


@dataclass
class Session:
    created: float = field(default_factory=time.monotonic)
    active: float = field(default_factory=time.monotonic)
    deadline: float = field(default_factory=lambda: time.monotonic() + 90)
    pages: dict = field(default_factory=dict)
    left: dict = field(default_factory=dict)
    tasks: set = field(default_factory=set)

    def valid(self, now):
        return now < min(self.created + 86400, self.active + 3600, self.deadline)

    def presence(self, page, activity=False, leave=False):
        if not isinstance(page, str) or not page.strip() or len(page) > 80:
            return False
        now = time.monotonic()
        self.pages = {p: t for p, t in self.pages.items() if t > now}
        self.left = {p: t for p, t in self.left.items() if t > now}
        if leave:
            if len(self.left) < 256:
                self.left[page] = now + 90
            if self.pages.pop(page, None):
                self.deadline = max(self.pages.values(), default=now + 15)
            return True
        if page in self.left or (page not in self.pages and len(self.pages) >= 128):
            return False
        self.pages[page] = self.deadline = now + 90
        if activity:
            self.active = now
        return True

    def revoke(self):
        for task in tuple(self.tasks):
            task.cancel()


class Sessions:
    def __init__(self):
        self.browsers = OrderedDict()
        self.desktop = Session()
        self.anonymous = Session()

    def create(self):
        if len(self.browsers) >= 256:
            self.browsers.popitem(last=False)[1].revoke()
        key = secrets.token_hex(32)
        self.browsers[hashlib.sha256(key.encode()).digest()] = Session()
        return key

    def lookup(self, token, remove=False):
        if not isinstance(token, str) or len(token) != 64:
            return None
        key = hashlib.sha256(token.encode()).digest()
        session = self.browsers.get(key)
        if session and (remove or not session.valid(time.monotonic())):
            self.browsers.pop(key).revoke()
            return None
        if session:
            self.browsers.move_to_end(key)
        return session

    def clear(self):
        for session in (*self.browsers.values(), self.desktop, self.anonymous):
            session.revoke()
        self.__init__()

    async def sweep(self):
        while True:
            await asyncio.sleep(15)
            for key, session in list(self.browsers.items()):
                if not session.valid(time.monotonic()):
                    self.browsers.pop(key).revoke()
