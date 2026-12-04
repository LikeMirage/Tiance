"""Exercise the shipped page function in an actual Chromium isolated world (optional Edge QA)."""
from hashlib import sha256
from pathlib import Path

import pytest

playwright = pytest.importorskip("playwright.sync_api")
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


@pytest.fixture
def guest(edge):
    page = edge.new_page(viewport={"width": 800, "height": 600})
    cdp = page.context.new_cdp_session(page)

    def load(html, path="/"):
        page.route("https://page.test/**", lambda route: route.fulfill(content_type="text/html; charset=utf-8", body=html))
        page.goto("https://page.test" + path)
        frame = cdp.send("Page.getFrameTree")["frameTree"]["frame"]["id"]
        world = cdp.send("Page.createIsolatedWorld", {"frameId": frame, "worldName": "test"})["executionContextId"]

        def step(op, **params):
            key = "url:sha256:" + sha256(page.url.encode()).hexdigest()
            result = cdp.send("Runtime.callFunctionOn", {
                "executionContextId": world, "functionDeclaration": PAGE_FUNCTION,
                "arguments": [{"value": {"op": op, **params}}, {"value": page.url}, {"value": "1"}, {"value": key}],
                "returnByValue": True,
            })
            assert "exceptionDetails" not in result, result
            return result["result"]["value"]

        return step

    try:
        yield page, cdp, load
    finally:
        page.close()


def test_filtered_observation_and_actions_in_edge(guest):
    page, cdp, load = guest
    links = "".join(f'<a href="/news/{i}">Article {i}</a><br>' for i in range(65))
    html = ('<nav>' + 'Navigation only. ' * 450 + '</nav>'
            '<main><p>Price [a+b]. Price [a+b].</p><label>Search<input></label>'
            '<button onclick="setTimeout(()=>statusBox.textContent=\'Saved\', 200)">Apply</button>'
            '<output id="statusBox"></output><input type="password"><input type="file">'
            '<div aria-label="Results" style="height:75px;overflow:auto">' + links + '</div></main>')
    step = load(html)
    read = step("read", limit=600)
    assert len(read["text"]) <= 600 and "Navigation only" not in read["text"]
    assert "Navigation only" in step("read", scope="page")["text"]
    first = step("find_text", query="[a+b]", limit=1)
    second = step("find_text", query="[a+b]", limit=1, offset=first["next_offset"])
    assert len(first["matches"]) == 1 and second["next_offset"] is None
    assert second["matches"][0]["offset"] > first["matches"][0]["offset"]
    initial = step("inspect", kind="input")["elements"]
    assert len(initial) == 1 and initial[0]["name"] == "Search"
    link_page = step("inspect", kind="link")
    assert len(link_page["elements"]) == 12 and link_page["elements"][0]["href"].endswith("/news/0")
    assert step("inspect", kind="link", offset=link_page["next_offset"])["elements"][0]["name"] == "Article 12"
    cdp.send("HeapProfiler.collectGarbage")
    assert step("fill", ref=initial[0]["ref"], text="test")["filled"]
    assert page.locator("input").first.input_value() == "test"
    no_move = step("scroll", pixels=10000)
    assert no_move["at_bottom"] and step("scroll", pixels=100)["moved"] == 0
    region = step("inspect", kind="scroll_region", query="Results")["elements"][0]["ref"]
    assert step("scroll", ref=region, pixels=60)["moved"] == 60
    button = step("inspect", kind="button", query="apply")["elements"][0]["ref"]
    assert step("check", condition="control_present", kind="button", query="Apply")["matched"]
    assert step("check", condition="control_absent", query="absent")["matched"]
    assert step("check", condition="text_present", query="Saved")["code"] == "CONDITION_PENDING"
    assert step("click", ref=button)["clicked"]
    page.wait_for_function("statusBox.textContent === 'Saved'")
    assert step("check", condition="text_present", query="Saved")["matched"]
    page.locator("button").evaluate("el => el.replaceWith(el.cloneNode(true))")
    assert step("click", ref=button)["code"] == "STALE_REFERENCE"
    assert step("check", condition="url_contains", query="page.test")["matched"]
    previous = page.url
    page.evaluate("history.pushState(null,'','/done')")
    assert step("check", condition="url_changed", query=previous)["matched"]
    assert step("fill", ref=initial[0]["ref"], text="after navigation")["code"] == "STALE_REFERENCE"


def test_overview_folds_rows_but_a_named_row_remains_addressable(guest):
    page, _, load = guest
    rows = "".join(f"<tr><th scope='row'>工单 {n:03}</th><td><button>查看</button></td></tr>" for n in range(1, 121))
    step = load("<nav>" + "<a href='/n'>导航</a> " * 80 + "</nav><main><h1>维修工单</h1><table>" +
                rows + "</table><button>导出报表</button></main>")
    overview = step("snapshot", limit=6, text_limit=600)
    assert overview["scope_used"] == "main" and overview["next_text_offset"] == 600
    assert [item["name"] for item in overview["elements"]] == ["查看", "导出报表"]
    sample = overview["elements"][0]
    assert sample["row"] == "工单 001" and sample["more_rows"]
    assert overview["next_control_offset"] == 0
    assert len(step("inspect", scope="main", offset=overview["next_control_offset"])["elements"]) == 12
    target, = step("inspect", query="工单 108", kind="button")["elements"]
    assert target["row"] == "工单 108" and target["ref"] != sample["ref"]
    page.get_by_role("rowheader", name="工单 108").evaluate("el => el.textContent = '另一工单'")
    assert step("click", ref=target["ref"])["code"] == "STALE_REFERENCE"


def test_multiple_articles_stay_visible_in_overview_and_navigation_can_be_recovered(guest):
    _, _, load = guest
    step = load("<nav>" + "<a href='/menu'>导航栏目</a> " * 180 + "</nav>" +
                "<article><h2>第一份报告</h2>金额 165 元<button>下载报告</button></article>" +
                "<article><h2>第二份报告</h2>验收完成</article>")
    summary = step("snapshot", limit=6, text_limit=600)
    assert summary["scope_used"] == "regions" and summary["region_count"] == 2
    assert "金额 165 元" in summary["text"] and "验收完成" in summary["text"] and "导航栏目" not in summary["text"]
    assert [el["name"] for el in summary["elements"]] == ["下载报告"]
    assert summary["next_text_offset"] == 0 and summary["next_control_offset"] == 0
    assert "导航栏目" in step("read", scope="main", offset=summary["next_text_offset"])["text"]
    assert step("inspect", scope="main", offset=summary["next_control_offset"])["elements"][0]["name"] == "导航栏目"
    assert step("snapshot", scope="page", limit=6, text_limit=600)["scope_used"] == "page"


def test_modal_owns_actions_while_disabled_controls_are_still_present(guest):
    page, _, load = guest
    step = load("<main><button>保存草稿</button></main><dialog><h2>确认修改</h2><button>返回修改</button></dialog>")
    background, = step("inspect", kind="button")["elements"]
    page.locator("dialog").evaluate("el => el.showModal()")
    overview = step("snapshot", limit=6, text_limit=600)
    assert overview["scope_used"] == "dialog" and "确认修改" in overview["text"] and "保存草稿" not in overview["text"]
    assert [item["name"] for item in overview["elements"]] == ["返回修改"]
    assert step("click", ref=background["ref"])["code"] == "MODAL_ACTIVE"
    assert "保存草稿" in step("read", scope="page")["text"]
    page.locator("dialog button").evaluate("el => el.disabled = true")
    assert step("check", condition="control_present", query="返回修改")["matched"]
    assert step("check", condition="control_absent", query="返回修改")["code"] == "CONDITION_PENDING"
    assert not step("inspect", query="返回修改")["elements"]


def test_form_labels_and_long_url_comparison(guest):
    page, _, load = guest
    step = load("<main><label>城市<select>" + "<option>候选项</option>" * 100 +
                "</select></label><button><img alt='搜索设备'></button></main>", "/orders?ref=" + "a" * 525)
    observed = step("inspect")
    assert [(item["name"], item["kind"]) for item in observed["elements"]] == [("城市", "select"), ("搜索设备", "button")]
    assert observed["elements"][0]["option_count"] == 100 and observed["elements"][0]["selected_label"] == "候选项"
    assert observed["url_truncated"]
    assert step("check", condition="url_changed", query=observed["url_key"])["code"] == "CONDITION_PENDING"
    assert step("check", condition="url_changed", query=observed["url"])["code"] == "INVALID_ARGUMENT"
    page.evaluate("history.pushState(null, '', location.href + 'b')")
    assert step("check", condition="url_changed", query=observed["url_key"])["matched"]
