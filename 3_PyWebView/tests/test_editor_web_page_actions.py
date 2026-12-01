"""Exercise the shipped page function in an actual Chromium isolated world (optional Edge QA)."""
from pathlib import Path

import pytest

playwright = pytest.importorskip("playwright.sync_api")
PAGE_FUNCTION = (Path(__file__).resolve().parents[1] / "assets/editor/page-operation.js").read_text("utf-8")


def test_filtered_observation_and_actions_in_edge():
    with playwright.sync_playwright() as driver:
        browser = driver.chromium.launch(channel="msedge", headless=True)
        try:
            page = browser.new_page(viewport={"width": 800, "height": 600})
            links = "".join(f'<a href="/news/{i}">Article {i}</a><br>' for i in range(65))
            html = ('<nav>' + 'Navigation only. ' * 450 + '</nav>'
                    '<main><p>Price [a+b]. Price [a+b].</p><label>Search<input></label>'
                    '<button onclick="setTimeout(()=>statusBox.textContent=\'Saved\', 200)">Apply</button>'
                    '<output id="statusBox"></output><input type="password"><input type="file">'
                    '<div aria-label="Results" style="height:75px;overflow:auto">' + links + '</div></main>')
            page.route("https://page.test/**", lambda route: route.fulfill(content_type="text/html", body=html))
            page.goto("https://page.test/")
            cdp = page.context.new_cdp_session(page)
            frame = cdp.send("Page.getFrameTree")["frameTree"]["frame"]["id"]
            world = cdp.send("Page.createIsolatedWorld", {"frameId": frame, "worldName": "test"})["executionContextId"]

            def step(op, **params):
                result = cdp.send("Runtime.callFunctionOn", {
                    "executionContextId": world, "functionDeclaration": PAGE_FUNCTION,
                    "arguments": [{"value": {"op": op, **params}}, {"value": page.url}, {"value": "1"}],
                    "returnByValue": True,
                })
                assert "exceptionDetails" not in result, result
                return result["result"]["value"]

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
        finally:
            browser.close()
