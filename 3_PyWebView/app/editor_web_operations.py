"""Structured operations on one addressed editor guest. Called on a pywebview worker."""

import json
import logging
from functools import cache
from hashlib import sha256
from pathlib import Path
from time import monotonic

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


def operate_page(browser, invoke, tab_id, step, reserved_urls):
    """Dispatch only fixed protocol calls on the STA. Wait on the calling worker."""
    if not isinstance(step, dict) or step.get("op") not in ("snapshot", "inspect", "read", "find_text", "check", "options", "click", "fill", "scroll"):
        return {"ok": False, "code": "INVALID_OPERATION", "error": "未知网页动作。"}
    if len(json.dumps(step, ensure_ascii=False)) > 24000:
        return {"ok": False, "code": "INVALID_ARGUMENT", "error": "网页动作参数过长。"}
    deadline = monotonic() + 6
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

        def protocol(method, parameters):
            def start():
                nonlocal dispatched
                if current() != initial:
                    raise PageOperationError("PAGE_CHANGED", "网页已经切换，请重新观察。")
                if monotonic() >= deadline:
                    raise PageOperationError("TIMEOUT", "网页操作超时。")
                task = initial[0].core.CallDevToolsProtocolMethodAsync(method, json.dumps(parameters))
                if method == "Runtime.callFunctionOn":
                    dispatched = True
                return task

            task = invoke(start)
            if not task.Wait(max(1, int((deadline - monotonic()) * 1000))):
                raise PageOperationError("TIMEOUT", "网页操作超时。")
            return json.loads(str(task.GetAwaiter().GetResult()))

        frame = protocol("Page.getFrameTree", {})["frameTree"]["frame"]
        world = protocol("Page.createIsolatedWorld", {"frameId": frame["id"], "worldName": "Tiance.Editor.Page.v1"})
        url_key = "url:sha256:" + sha256(initial[2].encode("utf-8")).hexdigest()
        result = protocol("Runtime.callFunctionOn", {
            "executionContextId": world["executionContextId"], "functionDeclaration": _page_function(),
            "arguments": [{"value": step}, {"value": initial[2]}, {"value": str(initial[1])}, {"value": url_key}],
            "returnByValue": True,
        })
        value = result.get("result", {}).get("value")
        if not isinstance(value, dict) or "exceptionDetails" in result:
            raise PageOperationError("PAGE_INTERRUPTED", "网页未返回操作结果。")
        return value
    except Exception as exc:
        if not isinstance(exc, PageOperationError):
            logging.getLogger(__name__).debug("Editor page operation interrupted", exc_info=True)
        unknown = dispatched and step["op"] in ("click", "fill", "scroll")
        return {"ok": False, "code": "OUTCOME_UNKNOWN" if unknown else getattr(exc, "code", "PAGE_INTERRUPTED"),
                "error": "动作已发出，结果未知，请先观察网页。" if unknown else
                         str(exc) if isinstance(exc, PageOperationError) else "网页组件中断了操作，请重新观察。"}
