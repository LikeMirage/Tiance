"""Public application routes, gateway management and desktop/browser authentication."""
import asyncio
import hmac
import ipaddress
import json
import os
import time

from starlette.middleware.cors import CORSMiddleware
from starlette.requests import Request, HTTPConnection
from starlette.responses import JSONResponse, Response
from cryptography.exceptions import UnsupportedAlgorithm

from proxy import valid_path
from relay import hex_value
from settings_file import denies_visitor, visitor_ip
from state import Session, Sessions, hash_password, matches, protect, tls_context

COOKIE = "tiance_access_session"
PUBLIC_SECURITY = {"status", "login", "logout", "session", "session/leave"}
TLS_KEYS = ("httpsEnabled", "httpsPort", "certificatePath", "certificatePassword")


def error(status, code, message):
    return JSONResponse({"error": {"code": code, "message": message}}, status_code=status)


def required():
    return error(401, "AUTHENTICATION_REQUIRED", "登录已失效，请输入访问密码。")


def address(host):
    try:
        return ipaddress.ip_address(host)
    except ValueError:
        return None


def below(path, root):
    return path == root or path.startswith(root + "/")


def login_source(request, ingress):
    if not ingress:
        return ("direct", request.client.host)
    values = request.headers.getlist("x-tiance-client-ip")
    try:
        ip = visitor_ip(values[0]) if len(values) == 1 else "unknown"
    except ValueError:
        ip = "unknown"
    return ("relay", ip)


def desktop_required():
    return error(403, "DESKTOP_REQUIRED", "请在天策桌面端修改访问设置。")


def browser_slot_allowed(headers, limit, needs_slot):
    if limit == 0:
        return False
    ranks = headers.getlist("x-tiance-browser-rank")
    if not ranks:
        return not needs_slot
    rank = ranks[0]
    if len(ranks) != 1 or not 1 <= len(rank) <= 10 or not rank.isascii() or not rank.isdigit():
        return False
    return int(needs_slot) <= int(rank) <= limit


async def json_object(request):
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 32768:
            raise ValueError("请求过大。")
        data.extend(chunk)
    result = json.loads(data)
    if not isinstance(result, dict):
        raise ValueError("请求格式错误。")
    return result


class Gateway:
    def __init__(self, settings, relay, proxy, desktop_token):
        self.settings, self.relay, self.proxy = settings, relay, proxy
        self.desktop_token = desktop_token
        self.initial = settings.values.copy()
        self.sessions = Sessions()
        self.dev_origin = os.getenv("TIANCE_FRONTEND_DEV_URL", "").rstrip("/")
        self.allowed_origins = {x.strip().lower() for x in os.getenv("TIANCE_GATEWAY_ALLOWED_ORIGINS", "").split(",") if x.strip()}
        self.allowed_hosts = {x.strip().lower() for x in os.getenv("TIANCE_GATEWAY_ALLOWED_HOSTS", "").split(",") if x.strip()}
        self.login_windows = {}
        self.hashing = 0
        self.settings_lock = asyncio.Lock()
        self.visitor_tasks = {}

    def application(self, ingress=False):
        async def app(scope, receive, send):
            if not ingress:
                return await self.dispatch(scope, receive, send, ingress)
            ip = login_source(HTTPConnection(scope), True)[1]
            tasks = self.visitor_tasks.setdefault(ip, set())
            task = asyncio.current_task()
            tasks.add(task)
            try:
                await self.dispatch(scope, receive, send, ingress)
            finally:
                tasks.discard(task)
                if not tasks:
                    self.visitor_tasks.pop(ip, None)
        if self.dev_origin and not ingress:
            return CORSMiddleware(app, allow_origins=[self.dev_origin], allow_methods=["*"], allow_headers=["*"], allow_credentials=True)
        return app

    async def dispatch(self, scope, receive, send, ingress):
        websocket = scope["type"] == "websocket"
        req = HTTPConnection(scope)
        path = scope["path"]
        headers = req.headers
        host = headers.get("host", "").lower()
        scheme = "https" if ingress or scope["scheme"] in ("https", "wss") else "http"
        origin = headers.get("origin", "").lower()
        peer = address(scope["client"][0]) if scope.get("client") else None
        desktop = False
        try:
            hostname = req.url.hostname or ""
            host_ip = address(hostname)
        except ValueError:
            hostname, host_ip = "", None
        is_asset = below(path, "/app") and scope.get("method") in ("GET", "HEAD")
        security_path = path.removeprefix("/gateway/security/") if path.startswith("/gateway/security/") else None
        blocked = None
        if not valid_path(path):
            blocked = 400
        elif ingress:
            if (not self.relay.host or host != self.relay.host or not peer or not peer.is_loopback
                    or tuple(scope["client"]) not in self.relay.ingress_clients
                    or not (below(path, "/app") or below(path, "/api") or security_path in PUBLIC_SECURITY)
                    or (origin and origin != "https://" + host)
                    or (not origin and headers.get("sec-fetch-site") == "cross-site")):
                blocked = 403
            elif denies_visitor(self.settings.values, login_source(req, True)[1]):
                blocked = 403
            else:
                limit = self.settings.values["maxWebBrowsers"]
                # The private relay supplies the browser's newest-first login position.
                # Status probes and login pages can precede admission.
                if not browser_slot_allowed(headers, limit, getattr(self.relay, "sends_browser_rank", False) and below(path, "/api")):
                    blocked = 403
        elif hostname != "localhost" and not host_ip and hostname not in self.allowed_hosts:
            blocked = 400
        elif not is_asset and ((origin and origin not in {scheme + "://" + host, self.dev_origin.lower()} | self.allowed_origins)
                              or (not origin and headers.get("sec-fetch-site") == "cross-site")):
            blocked = 403
        elif peer and peer.is_loopback and (hostname == "localhost" or (host_ip and host_ip.is_loopback)):
            token = req.cookies.get("tiance_desktop_session")
            desktop = hex_value(token, 64) and hmac.compare_digest(token, self.desktop_token)
        cookie = req.cookies.get(COOKIE)
        session = self.sessions.desktop if desktop and self.settings.values["localBypassEnabled"] else self.sessions.lookup(cookie)
        authorized = not self.settings.values["passwordHash"] or session is not None
        if blocked:
            response = Response(status_code=blocked)
        elif below(path, "/gateway"):
            if websocket:
                response = Response(status_code=403)
            else:
                try:
                    response = await self.management(Request(scope, receive), path, security_path, session, desktop, authorized, scheme, ingress)
                except (ValueError, KeyError, TypeError, OSError, OverflowError, UnsupportedAlgorithm):
                    response = error(400, "INVALID_SETTINGS", "请求参数、证书或凭据无效。")
                response.headers["Cache-Control"] = "no-store"
        elif not is_asset and not authorized:
            response = required()
        elif below(path, "/api/terminals") and (
                not desktop or (origin and origin not in {scheme + "://" + host, self.dev_origin.lower()})):
            response = error(403, "DESKTOP_REQUIRED", "终端仅限天策本机桌面端使用。")
        elif below(path, "/api/llm/client-tools/desktop-events") and not desktop:
            response = desktop_required()
        elif (below(path, "/api/network") and not desktop
              and scope.get("method") not in {"GET", "HEAD", "OPTIONS"}
              and (scope.get("method"), path.rstrip("/")) != ("POST", "/api/network/diagnostics/github")):
            response = desktop_required()
        else:
            owner = session or self.sessions.anonymous
            if desktop and below(path, "/api/terminals"):
                scope = dict(scope, tiance_desktop_terminal=True)
            if (desktop and path in {"/api/llm/chat/completions/socket", "/api/llm/chat/completions/stream"}
                    and (not origin or origin in {scheme + "://" + host, self.dev_origin.lower()})):
                scope = dict(scope, tiance_desktop_origin=True)
            task = asyncio.current_task()
            owner.tasks.add(task)
            try:
                if websocket:
                    await self.proxy.websocket(scope, receive, send)
                else:
                    await self.proxy.http(scope, receive, send, ingress=ingress)
            finally:
                owner.tasks.discard(task)
            return
        if websocket:
            await send({"type": "websocket.close", "code": 1008})
        else:
            await response(scope, receive, send)

    def restart_required(self):
        return any(self.initial[k] != self.settings.values[k] for k in TLS_KEYS)

    def cut_denied_visitors(self):
        for ip, tasks in self.visitor_tasks.items():
            if denies_visitor(self.settings.values, ip):
                for task in tasks:
                    task.cancel()

    def with_cookie(self, payload, secure):
        response = JSONResponse(payload)
        response.set_cookie(COOKIE, self.sessions.create(), httponly=True, secure=secure, samesite="strict")
        return response

    async def management(self, r, path, action, session, desktop, authorized, scheme, ingress):
        method = r.method
        cfg = self.settings.values
        # The request body may arrive after logout, revocation or a password change.
        def authorized_now():
            return (not self.settings.values["passwordHash"] or
                    (desktop and self.settings.values["localBypassEnabled"]) or
                    self.sessions.lookup(r.cookies.get(COOKIE)) is not None)

        if path == "/gateway/health" and method == "GET":
            return JSONResponse(dict(ok=True, security_protocol=2))
        if below(path, "/gateway/web"):
            if not desktop or not authorized:
                return Response(status_code=403)
            if path == "/gateway/web/client-name" and method == "PUT":
                name = (await json_object(r)).get("name")
                if not isinstance(name, str) or len(name) > 128 or (name and not name.isprintable()):
                    raise ValueError
                if not authorized_now():
                    return required()
                if not self.settings.values["invite"]:
                    return Response(status_code=409)
                self.settings.update(webClientName=name.strip())
                self.relay.policy_changed.set()
                return JSONResponse(self.relay.status())
            if path == "/gateway/web/ip-list" and method == "PUT":
                data = await json_object(r)
                if set(data) == {"mode"} and data["mode"] in ("black", "white"):
                    changes = {"webListMode": data["mode"]}
                elif set(data) == {"enabled"} and type(data["enabled"]) is bool:
                    changes = {"webListEnabled": data["enabled"]}
                else:
                    raise ValueError
                if not authorized_now():
                    return required()
                self.settings.update(**changes)
                self.cut_denied_visitors()
                self.relay.policy_changed.set()
                return JSONResponse(self.relay.status())
            if path == "/gateway/web/browser-limit" and method == "PUT":
                limit = (await json_object(r)).get("max_browsers")
                if type(limit) is not int or not 0 <= limit <= 2**31 - 1:
                    raise ValueError
                if not authorized_now():
                    return required()
                self.settings.update(maxWebBrowsers=limit)
                if limit == 0:
                    for tasks in self.visitor_tasks.values():
                        for task in tasks:
                            task.cancel()
                self.relay.policy_changed.set()
                return JSONResponse(self.relay.status())
            if path == "/gateway/web":
                if method == "PUT":
                    data = await json_object(r)
                    if type(data["enabled"]) is not bool or type(data.get("rotate", False)) is not bool:
                        raise ValueError
                    if not authorized_now():
                        return required()
                    await self.relay.configure(data["enabled"], data.get("rotate", False))
                elif method != "GET":
                    return Response(status_code=405)
                return JSONResponse(self.relay.status())
            if path.startswith("/gateway/web/visitors/"):
                action = path.rsplit("/", 1)[1]
                if action in {"ban", "unban", "allow", "unallow"} and method == "POST":
                    ips = r.query_params.getlist("ip")
                    if len(ips) != 1:
                        raise ValueError
                    ip = visitor_ip(ips[0])
                    details = await json_object(r) if r.headers.get("content-type", "").startswith("application/json") and r.headers.get("content-length") != "0" else {}
                    if not authorized_now():
                        return required()
                    kind = "black" if action in {"ban", "unban"} else "white"
                    self.relay.set_list_entry(kind, ip, action in {"ban", "allow"}, details)
                    self.cut_denied_visitors()
                    return Response(status_code=204)
                return await self.relay.visitors(r, action)
        if action == "status" and method == "GET":
            bypass = session is self.sessions.desktop
            kind = ("desktop" if bypass else "browser") if session and cfg["passwordHash"] else "none"
            return JSONResponse(dict(password_configured=bool(cfg["passwordHash"]), local_bypass_enabled=cfg["localBypassEnabled"],
                                     local_bypass_active=bypass, authenticated=authorized, session_kind=kind,
                                     https_enabled=cfg["httpsEnabled"], https_port=cfg["httpsPort"],
                                     can_manage_security=desktop and authorized,
                                     lan_tls_unavailable=self.proxy.lan_tls_unavailable,
                                     certificate_path=cfg["certificatePath"] if desktop and authorized else "", restart_required=self.restart_required(),
                                     **({"max_browsers": cfg["maxWebBrowsers"], "client_name": self.relay.client_name()}
                                        if ingress and authorized else {})))
        secure = scheme == "https"
        if action == "login" and method == "POST":
            response = await self.login(r, secure, login_source(r, ingress))
            if ingress and response.status_code == 200:
                response.headers["X-Tiance-Browser-Limit"] = str(self.settings.values["maxWebBrowsers"])
            return response
        if action == "logout" and method == "POST":
            self.sessions.lookup(r.cookies.get(COOKIE), remove=True)
            response = JSONResponse(dict(authenticated=False))
            response.delete_cookie(COOKIE, secure=secure, httponly=True, samesite="strict")
            return response
        if action in {"password", "settings", "sessions/revoke"} and not desktop:
            return desktop_required()
        if action == "password" and method in ("PUT", "DELETE"):
            data = await json_object(r)
            async with self.settings_lock:
                cfg = self.settings.values
                if not authorized_now():
                    return required()
                if cfg["passwordHash"] and not await asyncio.to_thread(matches, data.get("currentPassword"), cfg):
                    return error(400, "INVALID_CURRENT_PASSWORD", "当前密码错误。")
                if method == "DELETE":
                    if not authorized_now():
                        return required()
                    self.settings.update(passwordHash=None, passwordSalt=None)
                    self.sessions.clear()
                    response = JSONResponse(dict(password_configured=False))
                    response.delete_cookie(COOKIE, secure=secure, httponly=True, samesite="strict")
                    return response
                password = data["newPassword"]
                if not isinstance(password, str) or not password:
                    return error(400, "INVALID_PASSWORD", "请输入新密码。")
                password_fields = await asyncio.to_thread(hash_password, password)
                if not authorized_now():
                    return required()
                self.settings.update(**password_fields)
                self.sessions.clear()
                return self.with_cookie(dict(password_configured=True), secure)
        if action == "settings" and method == "PUT":
            data = await json_object(r)
            async with self.settings_lock:
                cfg = self.settings.values
                if not authorized_now():
                    return required()
                # The two settings panels save independently. Each changes only its own fields.
                if not data or data.keys() - {"localBypassEnabled", *TLS_KEYS}:
                    raise ValueError
                changes = {k: data[k] for k in ("localBypassEnabled", *TLS_KEYS[:-1]) if k in data}
                candidate = cfg | changes
                port = candidate["httpsPort"]
                if type(port) is not int or not 1 <= port <= 65535:
                    return error(400, "INVALID_HTTPS_PORT", "HTTPS 端口必须在 1 到 65535 之间。")
                if not all(type(candidate[k]) is bool for k in ("httpsEnabled", "localBypassEnabled")) or not isinstance(candidate["certificatePath"], str):
                    raise ValueError
                password = data.get("certificatePassword")
                if password is not None:
                    if not isinstance(password, str):
                        raise ValueError
                    changes["certificatePassword"] = protect(password)
                if candidate["httpsEnabled"] and any(k in data for k in TLS_KEYS):
                    if port == int(os.environ["TIANCE_GATEWAY_PORT"]):
                        return error(400, "HTTPS_PORT_CONFLICT", "HTTPS 端口与本机访问端口不能相同。")
                    await asyncio.to_thread(tls_context, cfg | changes)
                if not authorized_now():
                    return required()
                self.settings.update(**changes)
                if cfg["localBypassEnabled"] != candidate["localBypassEnabled"]:
                    self.sessions.desktop.revoke()
                    self.sessions.desktop = Session()
                return JSONResponse(dict(restart_required=self.restart_required()))
        if action == "sessions/revoke" and method == "POST":
            if not authorized:
                return required()
            self.sessions.clear()
            return JSONResponse(dict(revoked=True))
        if action in {"session", "session/leave"} and method == "POST":
            data = await json_object(r)
            leave = action == "session/leave"
            if session and session is not self.sessions.desktop:
                valid = session.presence(data.get("pageId"), data.get("activity") is True, leave)
            else:
                valid = authorized
            if leave:
                return Response(status_code=204)
            return JSONResponse(dict(authenticated=True)) if valid else required()
        return Response(status_code=404)

    async def login(self, r, secure, ip):
        now = time.monotonic()
        # Windows are inserted in expiry order. Never evict an active quota to admit a new address.
        while self.login_windows:
            oldest = next(iter(self.login_windows))
            if self.login_windows[oldest][0] > now:
                break
            del self.login_windows[oldest]
        until, count = self.login_windows.get(ip, (0, 0))
        if until <= now:
            until, count = now + 60, 0
        if count >= 5 or self.hashing >= 2 or (not count and len(self.login_windows) >= 4096):
            limited = count >= 5
            result = error(429, "LOGIN_RATE_LIMITED" if limited else "LOGIN_BUSY", "请稍后再试。")
            result.headers["Retry-After"] = str(max(1, int(until - now) + 1) if limited else 1)
            return result
        self.login_windows[ip] = (until, count + 1)
        data = await json_object(r)
        if self.hashing >= 2:
            result = error(429, "LOGIN_BUSY", "请稍后再试。")
            result.headers["Retry-After"] = "1"
            return result
        cfg = self.settings.values
        self.hashing += 1
        def finished(_):
            self.hashing -= 1
        work = asyncio.create_task(asyncio.to_thread(matches, data.get("password"), cfg))
        work.add_done_callback(finished)
        if not await asyncio.shield(work) or self.settings.values["passwordHash"] != cfg["passwordHash"]:
            return error(401, "INVALID_PASSWORD", "密码错误。")
        return self.with_cookie(dict(authenticated=True), secure)
