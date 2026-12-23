from io import BytesIO
from pathlib import Path
import zipfile

import pytest
from fastapi import APIRouter, FastAPI
from fastapi.testclient import TestClient

from app.api.routes.archive_preview import add_archive_preview
from app.core.errors import AppError
from app.services import archives


@pytest.mark.parametrize("suffix", [".zip", ".7z"])
def test_archive_round_trip_and_selection(tmp_path, suffix):
    root = tmp_path
    folder = root / "会议 记录"
    folder.mkdir()
    (folder / "空").mkdir()
    for i in range(8):
        (folder / f"@-{i}.txt").write_bytes(("文字" * i).encode())
    (root / "报告.md").write_text("正文", encoding="utf8")
    archive = root / ("交付" + suffix)
    archives.create_archive(root, ["会议 记录", "报告.md"], archive)
    page = archives.directory_page(archive)
    assert [e["path"] for e in page["items"]] == ["会议 记录", "报告.md"]
    assert archives.directory_page(archive, query=".txt", limit=2, offset=3)["items"][0]["path"].endswith("3.txt")
    sorted_page = archives.directory_page(archive, query=".txt", limit=1, sort="size", descending=True)
    assert sorted_page["items"][0]["path"].endswith("7.txt")
    out = BytesIO()
    archives.read_member(archive, "会议 记录/@-5.txt", out, limit=100, version=page["version"])
    assert out.getvalue() == (folder / "@-5.txt").read_bytes()
    with pytest.raises(archives.ArchiveError):
        archives.read_member(archive, "会议 记录/@-5.txt", BytesIO(), limit=1)
    selected = root / "选择"
    archives.extract_archive(archive, selected, members=["会议 记录"], version=page["version"])
    assert not (selected / "报告.md").exists()
    assert (selected / "会议 记录/空").is_dir()
    for f in folder.glob("*.txt"):
        assert (selected / "会议 记录" / f.name).read_bytes() == f.read_bytes()
    with pytest.raises(archives.ArchiveError):
        archives.extract_archive(archive, selected)
    assert archives.test_archive(archive)["verified"]
    copy = root / "所选.zip"
    archives.repack_archive(archive, copy, members=["报告.md"])
    with zipfile.ZipFile(copy) as packed:
        assert packed.namelist() == ["报告.md"]
        assert packed.read("报告.md").decode() == "正文"
    with pytest.raises(archives.ArchiveError, match="变化"):
        archives.extract_archive(archive, root / "失效", version="stale")


@pytest.mark.parametrize("name", ["../escape", "CON.txt", "C:/outside.txt"])
def test_invalid_member_never_publishes_output(tmp_path, name):
    source = tmp_path / "bad.zip"
    with zipfile.ZipFile(source, "w") as archive:
        archive.writestr("safe.txt", "ok")
        archive.writestr(name, "bad")
    with pytest.raises(archives.ArchiveError):
        archives.extract_archive(source, tmp_path / "output")
    assert not (tmp_path / "output").exists()


def test_routes_for_list_download_test_and_extract(tmp_path):
    path = tmp_path / "材料.zip"
    with zipfile.ZipFile(path, "w") as z:
        z.writestr("draft.txt", "正文")
    app = FastAPI()
    router = APIRouter()
    def source():
        return path
    add_archive_preview(router, "/preview", source)
    app.include_router(router)
    client = TestClient(app)
    data = client.get("/preview/archive").json()
    params = {"version": data["version"]}
    member = client.get("/preview/archive/member", params={**params, "name": "draft.txt", "download": True})
    assert member.text == "正文" and member.headers["content-disposition"].startswith("attachment;")
    assert client.post("/preview/archive/test", params=params).json()["verified"]
    assert client.post("/preview/archive/extract", params=params, json={"folder_name": "提取"}).json()["files"] == 1
    with pytest.raises(AppError, match="同级"):
        client.post("/preview/archive/extract", params=params, json={"folder_name": "a/b"})
    assert (tmp_path / "提取/draft.txt").read_text(encoding="utf8") == "正文"


def test_archive_tool_accepts_external_destination(tmp_path, monkeypatch):
    from app.services.tools.tool_metadata import load_tool
    from tiance_archive import run_archive_operation
    project = Path(__file__).resolve().parents[2]
    root = project / "Data/tools/d95bf7e8-9168-5394-9a0e-2fc463eb6a66"
    tool = load_tool(str(root))
    assert tool.name == "archive_files"
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    monkeypatch.setenv("TIANCE_WORKSPACE_ROOT", str(workspace))
    (workspace / "example.txt").write_text("test", encoding="utf8")
    archive = str(tmp_path / "test.7z")
    run_archive_operation({"action": "create", "sources": ["example.txt"], "destination": archive})
    assert run_archive_operation({"action": "list", "archive": archive})["items"][0]["path"] == "example.txt"
    run_archive_operation({"action": "extract", "archive": archive, "destination": "../other"})
    assert (tmp_path / "other/example.txt").read_text(encoding="utf8") == "test"
