from app.editor_web_operations import _frame_id_from_ref, _key_spec, _map_frame_point, flatten_frame_tree


def test_flatten_frame_tree_preserves_nested_frame_identity():
    tree = {
        "frame": {"id": "root-frame-0001", "url": "https://example.test/", "loaderId": "root-loader", "name": "root"},
        "childFrames": [{
            "frame": {"id": "child-frame-0002", "parentId": "root-frame-0001", "url": "https://example.test/child", "loaderId": "child-loader"},
            "childFrames": [{
                "frame": {"id": "nested-frame-0003", "parentId": "child-frame-0002", "url": "https://other.test/nested", "loaderId": "nested-loader"}
            }]
        }]
    }

    frames = flatten_frame_tree(tree)

    assert [frame["id"] for frame in frames] == [
        "root-frame-0001", "child-frame-0002", "nested-frame-0003"
    ]
    assert [frame["depth"] for frame in frames] == [0, 1, 2]
    assert frames[1]["parent_id"] == "root-frame-0001"
    assert frames[2]["parent_id"] == "child-frame-0002"
    assert frames[2]["security_origin"] == ""


def test_frame_id_is_embedded_in_element_references():
    assert _frame_id_from_ref("A1b2C3d4E5f6G7h8:random:1") == "A1b2C3d4E5f6G7h8"
    assert _frame_id_from_ref("not-a-frame-ref") is None
    assert _frame_id_from_ref(None) is None


def test_press_key_mapping_is_explicit_and_bounded():
    assert _key_spec("Enter") == ("Enter", "Enter", 13, "")
    assert _key_spec("Tab") == ("Tab", "Tab", 9, "")
    assert _key_spec("Space") == (" ", "Space", 32, " ")
    assert _key_spec("a") == ("a", "KeyA", 65, "a")
    assert _key_spec("F1") == ("F1", "F1", 0x70, "")
    assert _key_spec("F24") == ("F24", "F24", 0x87, "")
    assert _key_spec("Esc") == ("Escape", "Escape", 27, "")


def test_nested_frame_hover_point_maps_through_owner_quad():
    frames = [
        {"id": "root-frame-0001", "parent_id": None},
        {"id": "child-frame-0002", "parent_id": "root-frame-0001"},
    ]

    def protocol(method, params):
        if method == "DOM.getFrameOwner":
            assert params["frameId"] == "child-frame-0002"
            return {"backendNodeId": 41}
        if method == "DOM.scrollIntoViewIfNeeded":
            assert params == {"backendNodeId": 41}
            return {}
        if method == "DOM.getBoxModel":
            assert params["backendNodeId"] == 41
            return {"model": {"content": [100, 50, 500, 50, 500, 350, 100, 350]}}
        if method == "Page.createIsolatedWorld":
            assert params["frameId"] == "root-frame-0001"
            return {"executionContextId": 9}
        if method == "Runtime.callFunctionOn":
            return {"result": {"value": {"width": 800, "height": 600}}}
        raise AssertionError(method)

    x, y = _map_frame_point(protocol, frames, "child-frame-0002", 100, 150, 400, 300)

    assert round(x, 2) == 200
    assert round(y, 2) == 200


def test_frame_tree_is_bounded_for_hostile_or_pathological_pages():
    tree = {"frame": {"id": "frame-0", "url": "https://example.test/"}}
    cursor = tree
    for index in range(1, 30):
        child = {"frame": {"id": f"frame-{index}", "parentId": f"frame-{index-1}", "url": "about:blank"}}
        cursor["childFrames"] = [child]
        cursor = child
    deep = flatten_frame_tree(tree)
    assert len(deep) == 17 and deep[-1]["children_truncated"]

    wide = {"frame": {"id": "root", "url": "https://example.test/"},
            "childFrames": [{"frame": {"id": f"child-{i}", "url": "about:blank"}} for i in range(300)]}
    broad = flatten_frame_tree(wide)
    assert len(broad) == 256 and broad[0]["children_truncated"]
