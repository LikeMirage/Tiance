"""TianceWeb desktop connector. Each ticket terminates on the private ingress listener."""
import asyncio
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import hashlib
import json
import random
import re
import secrets
import socket
import sys
import time

import httpx
from starlette.responses import JSONResponse, Response
from websockets.asyncio.client import connect
from websockets.exceptions import InvalidStatus, WebSocketException

from state import protect, reveal
from settings_file import IP_LIST_KEYS, ip_list_enabled, visitor_ip

MAX_RELAY_CHANNELS = 128


class DirectSocket(connect):
    def process_redirect(self, exc):
        return exc  # Authenticated handshakes are scoped to the configured endpoint.


class InvalidRegistration(ValueError):
    pass


def hex_value(value, size):
    return isinstance(value, str) and len(value) == size and re.fullmatch("[0-9a-fA-F]+", value) is not None


async def cancel_all(tasks):
    tasks = tuple(tasks)
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


def retry_after(headers):
    value = headers.get("Retry-After", "")
    if value.isdecimal():
        return int(value)
    try:
        return max(0, (parsedate_to_datetime(value) - datetime.now(timezone.utc)).total_seconds())
    except (ValueError, TypeError, OverflowError):
        return 0


class Relay:
    def __init__(self, settings, port, *, base="https://web.tiance.app", domain="tiance.app", frontend_build=None):
        self.settings, self.port = settings, port
        self._http_task = None
        self.base, self.domain = base, domain
        self.ws_base = base.replace("http", "ws", 1)
        self.task = self.host = self.url = None
        self.ingress_clients = set()
        self.sends_browser_rank = False
        self.phase = "disabled"
        self.change_lock = asyncio.Lock()
        self.policy_changed = asyncio.Event()
        self.frontend_build = frontend_build

    def status(self):
        cfg = self.settings.values
        enabled = bool(cfg["invite"])
        return dict(enabled=enabled, registered=bool(cfg["deviceId"]), phase=self.phase, url=self.url,
                    max_browsers=cfg.get("maxWebBrowsers", 1), client_name=self.client_name() if enabled else None,
                    list_enabled=ip_list_enabled(cfg), list_mode=cfg["webListMode"])

    def client_name(self):
        return self.settings.values["webClientName"] or socket.gethostname()[:128] or "Tiance"

    async def http_client(self):
        # Remote TLS setup can take seconds on Windows. The
        # local listener must be able to start and serve while this runs.
        if self._http_task is None:
            self._http_task = asyncio.create_task(asyncio.to_thread(httpx.AsyncClient, timeout=12, trust_env=False))
        task = self._http_task
        try:
            return await asyncio.shield(task)
        except Exception:
            if self._http_task is task:
                self._http_task = None
            raise

    async def close(self):
        await self.stop()
        if self._http_task:
            client = await self._http_task
            await client.aclose()

    def start(self):
        if not self.settings.values["invite"]:
            return
        try:
            invite = reveal(self.settings.values["invite"])
            if not hex_value(invite, 64):
                raise ValueError("invalid invite")
        except (OSError, ValueError):
            self.phase = "restore_failed"
            return
        self.phase = "connecting"
        self.task = asyncio.create_task(self.maintain(invite, self.settings.values["revision"]))
        self.task.add_done_callback(self.control_finished)

    def control_finished(self, task):
        problem = None if task.cancelled() else task.exception()
        if problem:
            print("TianceWeb control stopped:", type(problem).__name__, file=sys.stderr)
        if self.task is task:
            self.task = self.host = self.url = None
            if self.phase not in {"restore_failed", "access_denied"}:
                self.phase = "connection_failed"

    async def stop(self):
        if self.task:
            await cancel_all([self.task])
        self.task = self.host = self.url = None
        self.phase = "disabled"

    async def configure(self, enabled, rotate):
        async with self.change_lock:
            if enabled != bool(self.settings.values["invite"]) or (enabled and rotate):
                invite = protect(secrets.token_hex(32)) if enabled else None
                self.settings.update(invite=invite, revision=self.settings.values["revision"] + 1)
            elif not enabled or (self.task and not self.task.done()):
                return
            await self.stop()
            self.start()

    def identity_headers(self):
        return {"X-Tiance-Device": self.settings.values["deviceId"],
                "Authorization": "Bearer " + reveal(self.settings.values["deviceKey"])}

    async def register(self, *, replace_missing=False):
        if not replace_missing and self.settings.values["deviceId"] and self.settings.values["deviceKey"]:
            return
        client = await self.http_client()
        response = await client.post(self.base + "/_tiance/register", json={"name": self.client_name()}, timeout=12)
        response.raise_for_status()
        try:
            data = response.json()
        except ValueError as exc:
            raise InvalidRegistration("Invalid registration response") from exc
        if not isinstance(data, dict) or not hex_value(data.get("device_id"), 32) or not hex_value(data.get("device_key"), 64):
            raise InvalidRegistration("Invalid registration response")
        self.settings.update(deviceId=data["device_id"], deviceKey=protect(data["device_key"]))

    async def visitors(self, request, action):
        read = request.method == "GET"
        if not (read and action in {"groups", "visits", "blocked", "allowed", "registration"} or
                request.method == "POST" and action == "disconnect"):
            return Response(status_code=404)
        params = {}
        for field in ("ip", "id", "offset"):
            values = request.query_params.getlist(field)
            if values:
                if len(values) != 1 or len(values[0]) > 64:
                    return Response(status_code=400)
                params[field] = values[0]
        if read and action in {"blocked", "allowed"}:
            offset = params.get("offset", "0")
            if not re.fullmatch("[0-9]{1,10}", offset):
                return Response(status_code=400)
            entries = self.settings.values["webIpBans" if action == "blocked" else "webIpAllows"]
            items = sorted((row | {"ip":ip} for ip,row in entries.items()),
                           key=lambda row: (-row["added"], row["ip"]))
            start = int(offset)
            return JSONResponse(dict(items=items[start:start+40], more=start+40<len(items), size=40))
        if not self.settings.values["deviceId"]:
            if action == "registration":
                return Response(status_code=404)
            return JSONResponse(dict(items=[], more=False, size=40)) if read else Response(status_code=409)
        try:
            client = await self.http_client()
            res = await client.request(request.method, self.base + "/_tiance/visitors/" + action,
                                       headers=self.identity_headers(), params=params, timeout=12)
            if not res.is_success:
                return Response(status_code=res.status_code)
            if not read:
                return Response(status_code=204)
            page = res.json()
            if action == "registration":
                return JSONResponse({k: page.get(k) for k in ("name", "registered_ip", "registered_at", "last_ip", "last_seen")})
            if action == "groups":
                for row in page["items"]:
                    row["blocked"] = row["ip"] in self.settings.values["webIpBans"]
            return JSONResponse(page)
        except (httpx.HTTPError, ValueError, OSError):
            return Response(status_code=502)

    def socket(self, path, headers):
        return DirectSocket(self.ws_base + "/_tiance/" + path, additional_headers=headers,
                            open_timeout=10, close_timeout=1, proxy=None, compression=None)

    def set_list_entry(self, kind, ip, add, details):
        cfg = self.settings.values
        key = IP_LIST_KEYS[kind]
        entries = cfg[key].copy()
        if add == (ip in entries):
            return
        if add:
            if len(entries) >= 8192:
                raise ValueError("IP 名单已满。")
            client = details.get("client", "")
            location = details.get("location", {})
            if not isinstance(client, str) or not isinstance(location, dict):
                raise ValueError
            entries[ip] = {"added":int(time.time()), "client":client[:128], "location":{
                key:value[:256] for key,value in location.items() if key in {"zh-CN","en","ru"} and isinstance(value,str)}}
        else:
            del entries[ip]
        self.settings.update(**{key: entries}, webListEnabled=ip_list_enabled(cfg))
        self.policy_changed.set()

    def import_legacy_bans(self, raw):
        legacy = json.loads(raw)
        if not isinstance(legacy, list) or len(legacy) > 8192:
            raise ValueError("中转返回的旧版黑名单无效。")
        device = self.settings.values["deviceId"]
        if self.settings.values["webBanOwner"] != device:
            bans = self.settings.values["webIpBans"].copy()
            for value in legacy:
                bans.setdefault(visitor_ip(value), {"added":int(time.time()), "client":""})
            if len(bans) > 8192:
                raise ValueError("黑名单已满。")
            self.settings.update(webBanOwner=device, webIpBans=bans)
    async def send_policy(self, ws, version=2):
        self.policy_changed.clear()
        cfg = self.settings.values
        mode = cfg["webListMode"] if ip_list_enabled(cfg) else "off"
        ips = list(cfg[IP_LIST_KEYS[mode]]) if mode != "off" else []
        policy = {"mode":mode, "ips":ips, "name":self.client_name()}
        if version == 3:
            policy["max_browsers"] = cfg["maxWebBrowsers"]
        await asyncio.wait_for(ws.send(f"policy{version} " + json.dumps(policy)), 10)

    async def watch_policy(self, ws, version):
        try:
            while True:
                await self.policy_changed.wait()
                await self.send_policy(ws, version)
        except (OSError, WebSocketException, TimeoutError):
            await ws.close()

    async def watch_frontend(self, ws, previous):
        try:
            while True:
                await asyncio.sleep(30)
                current = await self.frontend_build()
                if current != previous:
                    await asyncio.wait_for(ws.send("frontend " + current), 10)
                    previous = current
        except (OSError, WebSocketException, TimeoutError):
            await ws.close()

    async def maintain(self, invite, revision):
        delay = 1
        replace_missing = False
        replaced = False
        invalid_replies = 0
        while True:
            streams = set()
            policy_task = None
            policy_sent = False
            frontend_task = None
            minimum = 0
            try:
                await self.register(replace_missing=replace_missing)
                invalid_replies = 0
                if replace_missing:
                    replaced, replace_missing = True, False
                try:
                    identity = self.identity_headers()
                except (ValueError, OSError):
                    self.phase = "connection_failed"
                    return
                headers = identity | {"X-Tiance-Invite": hashlib.sha256(invite.encode()).hexdigest(),
                                      "X-Tiance-Recovery": "missing-device-v1",
                                      "X-Tiance-Visitor-Policy": "1",
                                      "X-Tiance-Ip-Lists": "2",
                                      "X-Tiance-Browser-Policy": "1",
                                      "X-Tiance-Max-Channels": str(MAX_RELAY_CHANNELS),
                                      "X-Tiance-Revision": str(revision)}
                if self.frontend_build:
                    headers["X-Tiance-Frontend-Sync"] = "1"
                async with self.socket("connect", headers) as ws:
                    async for text in ws:
                        if not isinstance(text, str):
                            break
                        if text.startswith(("policy2 ", "policy3 ")) and not policy_sent:
                            version = int(text[6])
                            self.import_legacy_bans(text[8:])
                            await self.send_policy(ws, version)
                            policy_sent = True
                        elif text == "frontend?" and self.frontend_build and frontend_task is None:
                            build = await self.frontend_build()
                            await asyncio.wait_for(ws.send("frontend " + build), 10)
                            frontend_task = asyncio.create_task(self.watch_frontend(ws, build))
                        elif text.startswith("ready ") and hex_value(text[6:], 32) and policy_sent and policy_task is None:
                            self.sends_browser_rank = version == 3
                            policy_task = asyncio.create_task(self.watch_policy(ws, version))
                            self.host = f"w-{text[6:]}.{self.domain}"
                            self.url = f"https://{self.host}/#{invite}"
                            self.phase, delay = "online", 1
                        elif text.startswith("stale ") and re.fullmatch(r"[0-9]{1,18}", text[6:]) and int(text[6:]) >= revision:
                            self.settings.update(revision=int(text[6:]))
                            self.host = self.url = None
                            self.phase = "restore_failed"
                            return
                        elif hex_value(text, 32):
                            if len(streams) < MAX_RELAY_CHANNELS:
                                task = asyncio.create_task(self.channel(text, identity))
                                streams.add(task)
                                task.add_done_callback(streams.discard)
                        else:
                            break
            except (InvalidStatus, httpx.HTTPStatusError) as exc:
                code = exc.response.status_code
                if (isinstance(exc, InvalidStatus) and code == 410 and not replaced
                        and exc.response.headers.get("X-Tiance-Registration") == "missing"):
                    self.host = self.url = None
                    replace_missing = True
                elif code in (401, 403, 404, 410):
                    self.phase = "access_denied"
                    return
                elif code == 429:
                    minimum = retry_after(exc.response.headers)
            except InvalidRegistration:
                invalid_replies += 1
                if invalid_replies >= 2:
                    self.phase = "connection_failed"
                    return
            except (httpx.HTTPError, OSError, WebSocketException, ValueError, TimeoutError) as exc:
                if delay == 1:
                    print("TianceWeb connection interrupted:", type(exc).__name__, file=sys.stderr)
            finally:
                self.sends_browser_rank = False
                if policy_task is not None:
                    await cancel_all([policy_task])
                if frontend_task is not None:
                    await cancel_all([frontend_task])
                await cancel_all(streams)
            self.phase = "reconnecting"
            await asyncio.sleep(max(minimum, delay + random.random()))
            delay = min(30, delay * 2)

    async def channel(self, ticket, headers):
        try:
            async with self.socket("channel/" + ticket, headers) as ws:
                reader, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", self.port), 10)
                # The ingress server sees this socket's local endpoint as its client.
                # Only these ticket-owned connections may supply the relay's headers.
                endpoint = writer.get_extra_info("sockname")
                self.ingress_clients.add(endpoint)

                async def downstream():
                    async for part in ws:
                        if isinstance(part, str):
                            break
                        writer.write(part)
                        await writer.drain()

                async def upstream():
                    # The relay accepts 32 KiB chunks in both directions.
                    while data := await reader.read(32 * 1024):
                        await ws.send(data)
                    await ws.send("eof")

                tasks = [asyncio.create_task(fn()) for fn in (downstream, upstream)]
                try:
                    done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                    for task in done:
                        task.result()
                    if tasks[1] in done and not tasks[0].done():
                        await asyncio.wait_for(tasks[0], 60)
                finally:
                    self.ingress_clients.discard(endpoint)
                    writer.close()
                    await cancel_all(tasks)
                    await writer.wait_closed()
        except (OSError, WebSocketException, TimeoutError):
            return
