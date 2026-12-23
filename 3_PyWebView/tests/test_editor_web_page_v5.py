"""Frame-aware DOM engine v5 integration tests (optional Edge runtime)."""
from hashlib import sha256
from pathlib import Path

import pytest

playwright = pytest.importorskip("playwright.sync_api")
from app.editor_web_operations import flatten_frame_tree

PAGE_FUNCTION = (Path(__file__).resolve().parents[1] / "assets/editor/page-operation.js").read_text("utf-8")


@pytest.fixture(scope="module")
def edge():
    with playwright.sync_playwright() as driver:
        try:
            browser = driver.chromium.launch(channel="msedge", headless=True)
        except Exception as exc:
            pytest.skip(f"Edge headless runtime is unavailable in this execution environment: {exc}")
        try:
            yield browser
        finally:
            browser.close()


def open_page(browser, html, pages=None):
    page = browser.new_page(viewport={"width": 900, "height": 700})
    route_map = dict(pages or {})
    route_map.setdefault("https://page.test/", html)

    def route(request):
        body = route_map.get(request.request.url)
        if body is None:
            request.abort()
        else:
            request.fulfill(content_type="text/html; charset=utf-8", body=body)

    page.route("https://page.test/**", route)
    page.goto("https://page.test/")
    page.wait_for_timeout(150)
    cdp = page.context.new_cdp_session(page)
    return page, cdp


def frame_rows(cdp):
    return flatten_frame_tree(cdp.send("Page.getFrameTree")["frameTree"])


def page_step(cdp, frame, op, **params):
    worlds = getattr(cdp, "_tiance_test_worlds", None)
    if worlds is None:
        worlds = {}
        setattr(cdp, "_tiance_test_worlds", worlds)
    world = worlds.get(frame["id"])
    if world is None:
        world = cdp.send("Page.createIsolatedWorld", {
            "frameId": frame["id"], "worldName": "Tiance.Editor.Page.v5.Test",
        })["executionContextId"]
        worlds[frame["id"]] = world
    url_key = "url:sha256:" + sha256(frame["url"].encode("utf-8")).hexdigest()
    info = {
        "id": frame["id"], "parentId": frame["parent_id"], "depth": frame["depth"],
        "name": frame["name"], "url": frame["url"], "loaderId": frame["loader_id"],
        "securityOrigin": frame["security_origin"],
    }
    result = cdp.send("Runtime.callFunctionOn", {
        "executionContextId": world,
        "functionDeclaration": PAGE_FUNCTION,
        "arguments": [
            {"value": {"op": op, **params}}, {"value": frame["url"]},
            {"value": "1"}, {"value": url_key}, {"value": info},
        ],
        "returnByValue": True,
    })
    assert "exceptionDetails" not in result, result
    return result["result"]["value"]


def test_nested_iframe_can_be_observed_and_filled(edge):
    nested = '<main><label>数量<input id="qty" value="1"></label><button id="save">保存</button></main>'
    child = '<main>子框架</main><iframe src="/nested.html"></iframe>'
    main = '<main>顶层菜单</main><iframe src="/child.html"></iframe>'
    page, cdp = open_page(edge, main, {
        "https://page.test/child.html": child,
        "https://page.test/nested.html": nested,
    })
    try:
        page.wait_for_timeout(300)
        frames = frame_rows(cdp)
        target = next(frame for frame in frames if frame["url"].endswith("/nested.html"))
        observed = page_step(cdp, target, "inspect", kind="input")
        assert observed["elements"][0]["frame_id"] == target["id"]
        ref = observed["elements"][0]["ref"]
        assert ref.startswith(target["id"] + ":")
        filled = page_step(cdp, target, "fill", ref=ref, text="25")
        assert filled["value_matches"] is True
        assert page.frame_locator("iframe").frame_locator("iframe").locator("#qty").input_value() == "25"
    finally:
        page.close()


def test_open_shadow_dom_and_react_style_native_setter(edge):
    html = """
      <main>
        <label>普通输入<input id="normal" value="before"></label>
        <div id="rich" contenteditable="true" aria-label="富文本">旧内容</div>
        <x-editor></x-editor>
      </main>
      <script>
        const input = document.querySelector('#normal');
        const native = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
        let tracker = input.value;
        Object.defineProperty(input, 'value', {
          configurable: true,
          get() { return native.get.call(this); },
          set(value) { tracker = value; native.set.call(this, value); }
        });
        window.reactLikeObserved = 0;
        input.addEventListener('input', () => {
          if (native.get.call(input) !== tracker) {
            window.reactLikeObserved++;
            tracker = native.get.call(input);
          }
        });
        const root = document.querySelector('x-editor').attachShadow({mode:'open'});
        root.innerHTML = '<label>影子输入<input id="shadow" value="old"></label>';
      </script>
    """
    page, cdp = open_page(edge, html)
    try:
        frame = frame_rows(cdp)[0]
        observed = page_step(cdp, frame, "inspect", kind="input")
        assert {item["name"] for item in observed["elements"]} == {"普通输入", "影子输入", "富文本"}
        rich = next(item for item in observed["elements"] if item["name"] == "富文本")
        assert page_step(cdp, frame, "fill", ref=rich["ref"], text="已修改")["value_matches"]
        assert page.locator("#rich").inner_text() == "已修改"
        normal = next(item for item in observed["elements"] if item["name"] == "普通输入")
        shadow = next(item for item in observed["elements"] if item["name"] == "影子输入")
        result = page_step(cdp, frame, "fill", ref=normal["ref"], text="after")
        assert result["value_matches"] is True
        assert page.locator("#normal").input_value() == "after"
        assert page.evaluate("window.reactLikeObserved") == 1
        shadow_result = page_step(cdp, frame, "fill", ref=shadow["ref"], text="shadow-after")
        assert shadow_result["value_matches"] is True
        assert page.locator("x-editor").evaluate("(el) => el.shadowRoot.querySelector('#shadow').value") == "shadow-after"
    finally:
        page.close()


def test_stable_business_identity_and_wait_conditions(edge):
    html = """
      <main>
        <table><tbody>
          <tr data-record-id="A"><th scope="row">项目 A</th><td><input id="price" value="10"></td></tr>
        </tbody></table>
        <button id="status" data-state="ready">状态</button>
        <input type="checkbox" id="accepted">
        <input type="file" id="attachment">
      </main>
    """
    page, cdp = open_page(edge, html)
    try:
        frame = frame_rows(cdp)[0]
        observed = page_step(cdp, frame, "inspect", kind="input")
        price = next(item for item in observed["elements"] if item["name"] == "")
        pending = page_step(cdp, frame, "check", condition="value_changed", ref=price["ref"], baseline_value="10")
        assert pending["code"] == "CONDITION_PENDING"
        page_step(cdp, frame, "fill", ref=price["ref"], text="12")
        changed = page_step(cdp, frame, "check", condition="value_changed", ref=price["ref"], baseline_value="10")
        assert changed["matched"] is True
        attribute = page_step(cdp, frame, "inspect", kind="button")["elements"][0]
        assert page_step(cdp, frame, "check", condition="attribute_equals", ref=attribute["ref"],
                         attribute="data-state", expected_value="ready")["matched"] is True
        page.locator("tr").evaluate("(el) => { el.dataset.recordId='B'; el.querySelector('th').textContent='项目 B'; }")
        stale = page_step(cdp, frame, "fill", ref=price["ref"], text="99")
        assert stale["code"] == "STALE_REFERENCE"
        checkbox = page_step(cdp, frame, "inspect", kind="checkbox")["elements"][0]
        checked = page_step(cdp, frame, "set_checked", ref=checkbox["ref"], checked=True)
        assert checked["changed"] is True
        file_input = page_step(cdp, frame, "inspect", kind="file")["elements"][0]
        assert page_step(cdp, frame, "upload", ref=file_input["ref"])["upload_ready"] is True
    finally:
        page.close()


def test_hover_press_and_dom_stability_probes(edge):
    page, cdp = open_page(edge, '<main><button id="go">继续</button></main>')
    try:
        frame = frame_rows(cdp)[0]
        button = page_step(cdp, frame, "inspect", kind="button")["elements"][0]
        hover = page_step(cdp, frame, "hover", ref=button["ref"])
        assert hover["hovered_target"] is True
        assert hover["point"]["x"] > 0
        press = page_step(cdp, frame, "press", ref=button["ref"])
        assert press["focused"] is True
        first = page_step(cdp, frame, "check", condition="dom_stable", stable_ms=100)
        assert first["code"] == "CONDITION_PENDING"
        page.wait_for_timeout(150)
        second = page_step(cdp, frame, "check", condition="dom_stable", stable_ms=100)
        assert second["matched"] is True
    finally:
        page.close()
