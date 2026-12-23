"""Per-Windows-user device identity. Only sign the fixed ASR v2 request format."""
from __future__ import annotations

import os
import secrets
import threading
import time
from pathlib import Path
from tempfile import NamedTemporaryFile

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from app.infra.secrets.secret_codec import decrypt_secret, encrypt_secret

_lock = threading.Lock()


def _device_key(path: Path) -> Ed25519PrivateKey:
    # Keep the identity outside portable application files and tool directories.
    # Atomic no-overwrite rename on Windows also handles two app instances.
    with _lock:
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            protected = encrypt_secret(Ed25519PrivateKey.generate().private_bytes_raw().hex())
            if not protected:
                raise RuntimeError("Windows device protection is unavailable")
            with NamedTemporaryFile(dir=path.parent, delete=False) as f:
                temp = Path(f.name)
                f.write(protected.encode("ascii"))
            try:
                temp.rename(path)
            except FileExistsError:
                pass
            finally:
                temp.unlink(missing_ok=True)
        raw = decrypt_secret(path.read_text(encoding="ascii"))
        return Ed25519PrivateKey.from_private_bytes(bytes.fromhex(raw))


def sign_audio(digest: str, size: int) -> str:
    local = os.environ.get("LOCALAPPDATA")
    if not local or os.name != "nt":
        raise RuntimeError("Windows user profile required")
    key = _device_key(Path(local) / "Tiance" / "Identity" / "speech-v2.dpapi")
    public = key.public_key().public_bytes_raw().hex()
    proof = f"v2.{public}.{int(time.time())}.{secrets.token_hex(16)}.{digest}"
    message = f"tiance-asr\nPOST\n/v2/recognize\n{size}\n{proof}".encode("ascii")
    return f"{proof}.{key.sign(message).hex()}"
