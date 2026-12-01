"""Address checks for editor guests and the privileged desktop document."""

from ipaddress import ip_address
from posixpath import normpath
from urllib.parse import unquote, urlsplit


def http_origin(value):
    if not isinstance(value, str) or not value or any(
        ch.isspace() or ch == "\\" or ord(ch) < 32 or ord(ch) == 127 for ch in value
    ):
        return None
    try:
        url = urlsplit(value)
        if url.scheme not in ("http", "https") or not url.hostname or url.username is not None:
            return None
        port = url.port  # Reading the property also validates the port.
        return url.scheme, url.hostname, port if port is not None else (443 if url.scheme == "https" else 80)
    except ValueError:
        return None


def is_loopback_host(host):
    host = host.rstrip(".")
    if host == "localhost":
        return True
    try:
        address = ip_address(host)
        return address.is_loopback or bool(getattr(address, "ipv4_mapped", None) and address.ipv4_mapped.is_loopback)
    except ValueError:
        return False


def is_frontend_document(value, settings, *, allow_remote=False, allow_file=False):
    """Match a configured frontend origin and route. The inline startup page has its own lifetime."""
    if not value:
        return False
    try:
        current = urlsplit(value)
        if allow_file and current.scheme == "file":
            configured = urlsplit(settings.app_url)
            return configured.scheme == "file" and (current.netloc, current.path) == (configured.netloc, configured.path)
        origin = http_origin(value)
        if origin is None or (not allow_remote and not is_loopback_host(origin[1])):
            return False
        path = normpath(unquote(current.path or "/").replace("\\", "/"))
        for entry in (settings.app_url, settings.dev_url):
            if http_origin(entry) == origin:
                base = normpath(unquote(urlsplit(entry).path or "/").replace("\\", "/"))
                if path == base or path.startswith(base.rstrip("/") + "/"):
                    return True
    except ValueError:
        pass
    return False
