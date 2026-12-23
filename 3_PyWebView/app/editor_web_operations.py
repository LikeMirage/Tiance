"""Structured, frame-aware operations on one addressed editor guest."""

import json
import logging
import re
from functools import cache
from hashlib import sha256
from pathlib import Path
from time import monotonic, sleep

from app.web_addresses import http_origin, is_loopback_host


class PageOperationError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


@cache
def _page_function():
    return (Path(__file__).resolve().parents[1] / "assets/editor/page-operation.js").read_text(encoding="utf-8")


def _origin(url):
    origin = http_origin(url)
    if origin is None:
        return None
    scheme, host, port = origin
    return scheme, "localhost" if is_loopback_host(host) else host.rstrip("."), port


_MAX_FRAME_DEPTH = 16
_MAX_FRAME_COUNT = 256


def flatten_frame_tree(tree, depth=0, parent_id=None, *, budget=_MAX_FRAME_COUNT):
    """Return a stable, bounded, preorder view of a CDP frame tree."""
    frame = tree.get("frame") or {}
    frame_id = str(frame.get("id") or "")
    if not frame_id:
        return []
    item = {
        "id": frame_id,
        "parent_id": str(frame.get("parentId") or parent_id or "") or None,
        "depth": depth,
        "name": str(frame.get("name") or "")[:160],
        "url": str(frame.get("url") or "")[:1000],
        "loader_id": str(frame.get("loaderId") or ""),
        "security_origin": str(frame.get("securityOrigin") or "")[:300],
    }
    rows = [item]
    for child in tree.get("childFrames") or []:
        remaining = budget - len(rows)
        if depth >= _MAX_FRAME_DEPTH or remaining <= 0:
            item["children_truncated"] = True
            break
        rows.extend(flatten_frame_tree(child, depth + 1, frame_id, budget=remaining))
    return rows


def _frame_id_from_ref(value):
    if not isinstance(value, str):
        return None
    match = re.match(r"^([A-Za-z0-9_-]{8,128}):", value)
    return match.group(1) if match else None


def _key_spec(key):
    if not isinstance(key, str):
        raise PageOperationError("INVALID_ARGUMENT", "press 需要按键名称。")
    if key == "Esc":
        key = "Escape"
    if re.fullmatch(r"F([1-9]|1[0-9]|2[0-4])", key):
        return key, key, 0x70 + int(key[1:]) - 1, ""
    named = {
        "Enter": ("Enter", 13), "Tab": ("Tab", 9), "Escape": ("Escape", 27),
        "Backspace": ("Backspace", 8), "Delete": ("Delete", 46), "Space": (" ", 32),
        "ArrowUp": ("ArrowUp", 38), "ArrowDown": ("ArrowDown", 40),
        "ArrowLeft": ("ArrowLeft", 37), "ArrowRight": ("ArrowRight", 39),
        "Home": ("Home", 36), "End": ("End", 35),
        "PageUp": ("PageUp", 33), "PageDown": ("PageDown", 34),
    }
    if key in named:
        value, virtual_key = named[key]
        code = "Space" if key == "Space" else key
        return value, code, virtual_key, " " if key == "Space" else ""
    if len(key) == 1 and len(key.upper()) == 1:
        char = key
        upper = char.upper()
        code = "Key" + upper if upper.isalpha() else ("Digit" + char if char.isdigit() else "")
        virtual_key = ord(upper)
        return char, code, virtual_key, char
    raise PageOperationError("INVALID_ARGUMENT", "press 只支持常用控制键或单个字符。")


def operate_page(browser, invoke, tab_id, step, reserved_urls, capability_version=4):
    """Run fixed CDP operations in the target WebView2; no arbitrary script crosses the bridge."""
    legacy_ops = {"snapshot", "inspect", "read", "find_text", "check", "options", "click", "fill", "scroll"}
    extended_ops = legacy_ops | {"frames", "hover", "press", "set_checked", "upload"}
    allowed_ops = extended_ops if capability_version >= 5 else legacy_ops
    if not isinstance(step, dict) or step.get("op") not in allowed_ops:
        return {"ok": False, "code": "INVALID_OPERATION", "error": "未知网页动作或当前桌面能力版本不支持。"}
    if len(json.dumps(step, ensure_ascii=False)) > 32000:
        return {"ok": False, "code": "INVALID_ARGUMENT", "error": "网页动作参数过长。"}

    op = step["op"]
    timeout_ms = step.get("timeout_ms", 6000 if op != "download" else 30000)
    if not isinstance(timeout_ms, int) or timeout_ms < 250 or timeout_ms > 120000:
        return {"ok": False, "code": "INVALID_ARGUMENT", "error": "timeout_ms 必须在 250 至 120000 之间。"}
    deadline = monotonic() + timeout_ms / 1000
    dispatched = False

    def current():
        page = browser.pages.get(tab_id)
        if page is None or page.view.IsDisposed:
            raise PageOperationError("TAB_CLOSED", "目标网页已经关闭。")
        if page.view.Visible and (not page.view.Enabled or page.cover_request):
            raise PageOperationError("TAB_COVERED", "目标网页正被窗口弹层遮盖。")
        if page.error and not page.loading:
            raise PageOperationError("PAGE_LOAD_FAILED", "目标网页加载失败，请检查地址或刷新网页。")
        if page.core is None or page.loading:
            raise PageOperationError("PAGE_NOT_READY", "网页正在加载。")
        url = str(page.core.Source or "")
        if url in ("", "about:blank") and page.navigation_id is None:
            raise PageOperationError("PAGE_NOT_READY", "网页正在初始化。")
        origin = _origin(url)
        if origin is None or any(origin == _origin(item) for item in reserved_urls):
            raise PageOperationError("UNSUPPORTED_PAGE", "请选择普通 HTTP 或 HTTPS 网页。")
        return page, page.navigation_id, url

    try:
        initial = invoke(current)

        def protocol(method, parameters, allow_navigation=False):
            def start():
                nonlocal dispatched
                if allow_navigation:
                    latest_page = browser.pages.get(tab_id)
                    if latest_page is not initial[0] or latest_page is None or latest_page.view.IsDisposed or latest_page.core is not initial[0].core:
                        raise PageOperationError("PAGE_CHANGED", "目标网页标签已经替换，请重新观察。")
                else:
                    latest = current()
                    if latest[0] is not initial[0] or latest[0].core is not initial[0].core:
                        raise PageOperationError("PAGE_CHANGED", "目标网页标签已经替换，请重新观察。")
                    if latest != initial:
                        raise PageOperationError("PAGE_CHANGED", "网页已经切换，请重新观察。")
                if monotonic() >= deadline:
                    raise PageOperationError("TIMEOUT", "网页操作超时。")
                task = initial[0].core.CallDevToolsProtocolMethodAsync(method, json.dumps(parameters))
                return task

            task = invoke(start)
            remaining = max(1, int((deadline - monotonic()) * 1000))
            if not task.Wait(remaining):
                raise PageOperationError("TIMEOUT", "网页操作超时。")
            return json.loads(str(task.GetAwaiter().GetResult()))

        def frame_tree(allow_navigation=False):
            response = protocol("Page.getFrameTree", {}, allow_navigation=allow_navigation)
            return flatten_frame_tree(response.get("frameTree") or {})

        def frame_map(rows):
            return {row["id"]: row for row in rows}

        before_frames = frame_tree()
        tree_truncated = any(row.get("children_truncated") for row in before_frames)
        frames_by_id = frame_map(before_frames)
        root_frame = before_frames[0] if before_frames else None
        if root_frame is None:
            raise PageOperationError("PAGE_NOT_READY", "网页没有可用的主框架。")

        if op == "frames":
            return {"ok": True, "url": initial[2][:512], "title": str(initial[0].core.DocumentTitle or "")[:120],
                    "frames": before_frames[:64], "frame_count": len(before_frames),
                    "frames_truncated": tree_truncated or len(before_frames) > 64}

        ref = step.get("ref") or step.get("region_ref")
        selected_frame_id = _frame_id_from_ref(ref) or step.get("frame_id")
        if selected_frame_id:
            selected_frame_id = str(selected_frame_id)
            target_frame = frames_by_id.get(selected_frame_id)
            if target_frame is None:
                if tree_truncated:
                    raise PageOperationError("FRAME_PARTIAL", "框架树超过遍历上限，无法确认目标框架。")
                raise PageOperationError("FRAME_NOT_FOUND", "目标框架已经关闭或重新加载，请重新观察。")
            selected_frames = [target_frame]
        else:
            frame_scope = step.get("frame_scope")
            if frame_scope not in (None, "top", "all"):
                raise PageOperationError("INVALID_ARGUMENT", "frame_scope 只支持 top 或 all。")
            default_all = op in ("snapshot", "find_text") or (op == "inspect" and bool(step.get("query")))
            use_all = frame_scope == "all" or (frame_scope is None and default_all)
            candidates = before_frames[:16]
            if use_all and op in ("inspect", "find_text") and step.get("query"):
                candidates = sorted(candidates, key=lambda item: item["depth"], reverse=True)
            selected_frames = candidates if use_all and capability_version >= 5 else [root_frame]
            frames_truncated = tree_truncated or len(before_frames) > len(selected_frames)

        def create_world(frame, allow_navigation=False):
            try:
                world = protocol("Page.createIsolatedWorld", {
                    "frameId": frame["id"], "worldName": "Tiance.Editor.Page.v5" if capability_version >= 5 else "Tiance.Editor.Page.v1",
                }, allow_navigation=allow_navigation)
                return world["executionContextId"]
            except PageOperationError:
                raise
            except Exception as exc:
                if frame["depth"] > 0:
                    raise PageOperationError("FRAME_UNAVAILABLE",
                        "当前 WebView2 CDP 会话无法在此子框架创建执行环境；可改用 GUI 操作。") from exc
                raise

        def call_page(frame, page_step, allow_navigation=False):
            nonlocal dispatched
            execution_context = create_world(frame, allow_navigation)
            frame_url = frame["url"]
            url_key = "url:sha256:" + sha256(frame_url.encode("utf-8")).hexdigest()
            frame_info = {
                "id": frame["id"], "parentId": frame["parent_id"], "depth": frame["depth"],
                "name": frame["name"], "url": frame_url, "loaderId": frame["loader_id"],
                "securityOrigin": frame["security_origin"],
            }
            if page_step.get("op") in ("click", "fill", "set_checked"):
                dispatched = True
            result = protocol("Runtime.callFunctionOn", {
                "executionContextId": execution_context,
                "functionDeclaration": _page_function(),
                "arguments": [
                    {"value": page_step}, {"value": frame_url}, {"value": str(initial[1])},
                    {"value": url_key}, {"value": frame_info},
                ],
                "returnByValue": True,
            }, allow_navigation=allow_navigation)
            value = result.get("result", {}).get("value")
            if not isinstance(value, dict) or "exceptionDetails" in result:
                raise PageOperationError("PAGE_INTERRUPTED", "网页未返回操作结果。")
            value.setdefault("frame_id", frame["id"])
            value.setdefault("frame_url", frame_url[:512])
            value.setdefault("frame_title", "")
            value.setdefault("frame_depth", frame["depth"])
            return value, execution_context

        if op in ("snapshot", "inspect", "find_text", "read", "check", "options") and len(selected_frames) > 1:
            remaining = step.get("limit", 12)
            per_frame = []
            all_elements = []
            all_matches = []
            all_frames = []
            next_offsets = {}
            matched_frames = []
            unavailable_frames = []
            root_result = None
            for frame_index, frame in enumerate(selected_frames):
                local_step = dict(step)
                if op in ("inspect", "find_text"):
                    local_step["offset"] = step.get("offset", 0)
                    local_step["limit"] = max(1, min(40, remaining))
                try:
                    value, _ = call_page(frame, local_step)
                except PageOperationError as exc:
                    unavailable = {"frame_id": frame["id"], "url": frame["url"][:512],
                                   "depth": frame["depth"], "status": "unavailable",
                                   "code": exc.code, "error": str(exc)}
                    unavailable_frames.append(unavailable)
                    if op == "snapshot":
                        all_frames.append(unavailable)
                    elif op not in ("inspect", "find_text", "check"):
                        per_frame.append(unavailable)
                    continue
                if root_result is None:
                    root_result = value
                if op == "snapshot":
                    all_frames.append({
                        "frame_id": frame["id"], "parent_id": frame["parent_id"], "depth": frame["depth"],
                        "name": frame["name"], "url": frame["url"][:512], "title": value.get("title", ""),
                        "text": value.get("text", ""), "length": value.get("length", 0),
                        "elements": value.get("elements", []),
                        "next_text_offset": value.get("next_text_offset"),
                        "next_control_offset": value.get("next_control_offset"),
                    })
                elif op == "inspect":
                    rows = value.get("elements") or []
                    all_elements.extend(rows[:remaining])
                    remaining -= min(remaining, len(rows))
                    if value.get("next_offset") is not None:
                        next_offsets[frame["id"]] = value["next_offset"]
                elif op == "find_text":
                    rows = value.get("matches") or []
                    for item in rows[:remaining]:
                        all_matches.append({**item, "frame_id": frame["id"], "frame_url": frame["url"][:512],
                                            "frame_title": value.get("title", "")})
                    remaining -= min(remaining, len(rows))
                    if value.get("next_offset") is not None:
                        next_offsets[frame["id"]] = value["next_offset"]
                elif op == "check" and value.get("matched"):
                    matched_frames.append(frame["id"])
                else:
                    per_frame.append({**frame, **value})
                if remaining <= 0 and op in ("inspect", "find_text"):
                    frames_truncated |= frame_index + 1 < len(selected_frames)
                    break
            coverage = {"frame_count": len(before_frames), "frames_truncated": frames_truncated}
            if op == "snapshot":
                base = root_result or {"ok": True}
                base["frames"] = all_frames
                base["unavailable_frames"] = unavailable_frames
                base.update(coverage)
                return base
            if op == "inspect":
                base = root_result or {"ok": True}
                base["elements"] = all_elements
                base["next_offset_by_frame"] = next_offsets
                base["unavailable_frames"] = unavailable_frames
                base.update(coverage)
                return base
            if op == "find_text":
                base = root_result or {"ok": True}
                base["matches"] = all_matches
                base["next_offset_by_frame"] = next_offsets
                base["unavailable_frames"] = unavailable_frames
                base.update(coverage)
                return base
            if op == "check":
                if matched_frames:
                    return {"ok": True, "matched": True, "matched_frames": matched_frames,
                            "unavailable_frames": unavailable_frames, **coverage}
                if unavailable_frames or frames_truncated:
                    return {"ok": False, "code": "FRAME_PARTIAL", "error": "部分框架无法检查，尚不能确认等待条件。",
                            "unavailable_frames": unavailable_frames, **coverage}
                return {"ok": False, "code": "CONDITION_PENDING", "error": "尚未在任何框架观察到指定条件。",
                        "frame_count": len(before_frames)}
            return {"ok": True, "frames": per_frame, **coverage}

        target_frame = selected_frames[0]
        page_step = dict(step)
        page_step["frame_id"] = target_frame["id"]

        if op == "upload":
            file_paths = step.get("file_paths")
            if not isinstance(file_paths, list) or not 1 <= len(file_paths) <= 20 or any(not isinstance(p, str) for p in file_paths):
                raise PageOperationError("INVALID_ARGUMENT", "upload 需要 1 至 20 个本机文件路径。")
            resolved_paths = []
            for raw_path in file_paths:
                supplied_path = Path(raw_path).expanduser()
                if not supplied_path.is_absolute():
                    raise PageOperationError("INVALID_ARGUMENT", "上传路径必须是绝对路径。")
                try:
                    path = supplied_path.resolve(strict=True)
                except OSError as exc:
                    raise PageOperationError("INVALID_ARGUMENT", "上传文件不存在或无法访问。") from exc
                if not path.is_file():
                    raise PageOperationError("INVALID_ARGUMENT", "上传目标必须是现有文件。")
                if path.stat().st_size > 500 * 1024 * 1024:
                    raise PageOperationError("INVALID_ARGUMENT", "单个上传文件不能超过 500 MB。")
                resolved_paths.append(str(path))
            if not ref:
                raise PageOperationError("INVALID_ARGUMENT", "upload 需要文件输入框引用。")

        if op == "download":
            page = initial[0]
            baseline = invoke(lambda: getattr(page, "download_sequence", 0))
            dispatched = True
            value, _ = call_page(target_frame, page_step)
            if not value.get("clicked"):
                return value
            while monotonic() < deadline:
                events = invoke(lambda: [dict(item) for item in getattr(page, "download_events", [])
                                         if item.get("sequence", 0) > baseline])
                if events:
                    latest = events[-1]
                    if latest.get("state") in ("Completed", "Interrupted"):
                        after = {"url": str(page.core.Source or "")[:512],
                                 "title": str(page.core.DocumentTitle or "")[:120]}
                        return {"ok": latest.get("state") == "Completed",
                                "code": None if latest.get("state") == "Completed" else "DOWNLOAD_INTERRUPTED",
                                "download": latest, "before": {"url": initial[2]},
                                "after": after, "action_dispatched": True}
                sleep(0.15)
            return {"ok": False, "code": "OUTCOME_UNKNOWN",
                    "error": "点击已发送，但未能在等待期限内确认下载结果；请先查看下载记录，不要重复点击。",
                    "action_dispatched": True}

        mutating = op in ("click", "fill", "set_checked", "press", "upload")
        value, execution_context = call_page(target_frame, page_step)
        if not value.get("ok", False):
            return value
        if op == "fill" and not value.get("value_matches", False):
            return {"ok": False, "code": "FILL_VERIFY_FAILED", "error": "输入事件已发送，但回读值与目标值不一致。",
                    "action_dispatched": True, "value_length": value.get("value_length")}
        if op == "set_checked" and not value.get("changed", False):
            return {"ok": False, "code": "CHECK_VERIFY_FAILED", "error": "复选框状态回读与目标状态不一致。",
                    "action_dispatched": True, "checked": value.get("checked")}

        if op == "hover":
            point = value.get("point") or {}
            x, y = float(point.get("x", 0)), float(point.get("y", 0))
            viewport = value.get("viewport") or {"width": 0, "height": 0}
            if target_frame["depth"] > 0:
                protocol("DOM.enable", {})
                x, y = _map_frame_point(protocol, before_frames, target_frame["id"], x, y,
                                        float(viewport.get("width", 0)), float(viewport.get("height", 0)))
            dispatched = True
            protocol("Input.dispatchMouseEvent", {
                "type": "mouseMoved", "x": x, "y": y, "button": "none", "buttons": 0, "pointerType": "mouse",
            }, allow_navigation=True)
            value["hover_point"] = {"x": round(x, 2), "y": round(y, 2)}
        elif op == "press":
            if not value.get("focused"):
                raise PageOperationError("FOCUS_FAILED", "目标控件没有获得键盘焦点。")
            dispatched = True
            key, code, virtual_key, text_value = _key_spec(step.get("key"))
            modifiers = step.get("modifiers") or []
            if not isinstance(modifiers, list) or any(item not in ("alt", "ctrl", "meta", "shift") for item in modifiers):
                raise PageOperationError("INVALID_ARGUMENT", "modifiers 只支持 alt、ctrl、meta、shift。")
            modifier_bits = sum({"alt": 1, "ctrl": 2, "meta": 4, "shift": 8}[item] for item in set(modifiers))
            base = {"key": key, "code": code, "windowsVirtualKeyCode": virtual_key,
                    "nativeVirtualKeyCode": virtual_key, "modifiers": modifier_bits}
            if text_value:
                base["text"] = text_value
                base["unmodifiedText"] = text_value
            protocol("Input.dispatchKeyEvent", {"type": "keyDown", **base}, allow_navigation=True)
            protocol("Input.dispatchKeyEvent", {"type": "keyUp", **base}, allow_navigation=True)
        elif op == "upload":
            if len(resolved_paths) > 1 and not value.get("multiple"):
                raise PageOperationError("INVALID_ARGUMENT", "目标文件输入框不支持一次上传多个文件。")
            object_group = "Tiance.Editor.Upload." + str(monotonic()).replace(".", "")
            object_id = None
            try:
                object_result = protocol("Runtime.callFunctionOn", {
                    "executionContextId": execution_context,
                    "functionDeclaration": "function(ref){const s=globalThis.tiancePageSnapshot;const r=s?.refs.get(ref);const e=r?.el.deref();return e&&e.isConnected?e:null;}",
                    "arguments": [{"value": ref}],
                    "returnByValue": False,
                    "objectGroup": object_group,
                })
                object_id = (object_result.get("result") or {}).get("objectId")
                if not object_id:
                    raise PageOperationError("STALE_REFERENCE", "文件输入框引用已失效，请重新查找。")
                protocol("DOM.enable", {})
                node = protocol("DOM.requestNode", {"objectId": object_id})
                if not isinstance(node.get("nodeId"), int) or node["nodeId"] <= 0:
                    raise PageOperationError("UPLOAD_UNSUPPORTED", "无法取得文件输入框的 DOM 节点。")
                dispatched = True
                protocol("DOM.setFileInputFiles", {"files": resolved_paths, "nodeId": node["nodeId"]}, allow_navigation=True)
                status_step = {"op": "upload_status", "ref": ref, "frame_id": target_frame["id"]}
                status, _ = call_page(target_frame, status_step, allow_navigation=True)
                value.update({"uploaded": True, "file_count": status.get("file_count", 0),
                              "file_names": status.get("file_names", []),
                              "verified": status.get("file_count") == len(resolved_paths)})
            finally:
                if object_id:
                    try:
                        protocol("Runtime.releaseObjectGroup", {"objectGroup": object_group}, allow_navigation=True)
                    except Exception:
                        pass
        else:
            dispatched = mutating

        after_frames = frame_tree(allow_navigation=True)
        after_map = frame_map(after_frames)
        after_frame = after_map.get(target_frame["id"])
        after = {
            "url": str(initial[0].core.Source or "")[:512],
            "title": str(initial[0].core.DocumentTitle or "")[:120],
            "frame_id": target_frame["id"],
            "frame_exists": after_frame is not None,
            "frame_url": (after_frame or {}).get("url", "")[:512],
            "frame_title": "",
            "loader_id": (after_frame or {}).get("loader_id", ""),
            "navigation_changed": bool(after_frame and after_frame.get("loader_id") != target_frame.get("loader_id")),
        }
        if after_frame:
            try:
                after_context = protocol("Page.createIsolatedWorld", {
                    "frameId": target_frame["id"], "worldName": "Tiance.Editor.Page.v5",
                }, allow_navigation=True)["executionContextId"]
                after_result = protocol("Runtime.callFunctionOn", {
                    "executionContextId": after_context,
                    "functionDeclaration": "function(){return {url:location.href,title:document.title};}",
                    "returnByValue": True,
                }, allow_navigation=True)
                state = (after_result.get("result") or {}).get("value") or {}
                after["frame_url"] = str(state.get("url") or after["frame_url"])[:512]
                after["frame_title"] = str(state.get("title") or "")[:120]
            except Exception:
                pass
        value["before"] = {"url": target_frame["url"][:512], "title": value.get("title", ""),
                           "loader_id": target_frame.get("loader_id", "")}
        value["after"] = after
        value["target_changed"] = bool(value.get("target_changed", False))
        return value

    except Exception as exc:
        if not isinstance(exc, PageOperationError):
            logging.getLogger(__name__).debug("Editor page operation interrupted", exc_info=True)
        unknown = dispatched and op in ("click", "fill", "set_checked", "press", "upload", "download")
        return {"ok": False, "code": "OUTCOME_UNKNOWN" if unknown else getattr(exc, "code", "PAGE_INTERRUPTED"),
                "error": "动作已发出，结果未知，请先观察网页，不要重复执行。" if unknown else
                         str(exc) if isinstance(exc, PageOperationError) else "网页组件中断了操作，请重新观察。"}


def _map_frame_point(protocol, frames, frame_id, x, y, viewport_width, viewport_height):
    """Map a point in a nested frame viewport to the top-level viewport using frame-owner quads."""
    by_id = {item["id"]: item for item in frames}
    current = by_id.get(frame_id)
    if current is None:
        raise PageOperationError("FRAME_NOT_FOUND", "hover 目标框架已经关闭。")
    while current.get("parent_id"):
        parent_id = current["parent_id"]
        owner = protocol("DOM.getFrameOwner", {"frameId": current["id"]})
        backend_id = owner.get("backendNodeId")
        if not backend_id:
            raise PageOperationError("FRAME_COORDINATES_UNAVAILABLE", "无法定位嵌套框架的宿主元素。")
        protocol("DOM.scrollIntoViewIfNeeded", {"backendNodeId": backend_id})
        box = protocol("DOM.getBoxModel", {"backendNodeId": backend_id}).get("model") or {}
        quad = box.get("content") or []
        if len(quad) != 8 or viewport_width <= 0 or viewport_height <= 0:
            raise PageOperationError("FRAME_COORDINATES_UNAVAILABLE", "无法计算嵌套框架的屏幕坐标。")
        parent_world = protocol("Page.createIsolatedWorld", {
            "frameId": parent_id, "worldName": "Tiance.Editor.Page.v5",
        })["executionContextId"]
        parent_viewport = protocol("Runtime.callFunctionOn", {
            "executionContextId": parent_world,
            "functionDeclaration": "function(){return {width:innerWidth,height:innerHeight};}",
            "returnByValue": True,
        }).get("result", {}).get("value") or {}
        u = max(0.0, min(1.0, x / viewport_width))
        v = max(0.0, min(1.0, y / viewport_height))
        p0 = (float(quad[0]), float(quad[1]))
        p1 = (float(quad[2]), float(quad[3]))
        p2 = (float(quad[4]), float(quad[5]))
        p3 = (float(quad[6]), float(quad[7]))
        top = (p0[0] + (p1[0] - p0[0]) * u, p0[1] + (p1[1] - p0[1]) * u)
        bottom = (p3[0] + (p2[0] - p3[0]) * u, p3[1] + (p2[1] - p3[1]) * u)
        x = top[0] + (bottom[0] - top[0]) * v
        y = top[1] + (bottom[1] - top[1]) * v
        current = by_id.get(parent_id)
        if current is None:
            raise PageOperationError("FRAME_NOT_FOUND", "嵌套框架的父框架已经关闭。")
        viewport_width = float(parent_viewport.get("width") or 0)
        viewport_height = float(parent_viewport.get("height") or 0)
    return x, y
