from pathlib import Path

import pytest

from app.core.errors import BadRequestError, NotFoundError
from app.services.application.server_directory_browser import ServerDirectoryBrowserService


def test_list_directories_returns_only_immediate_folders(tmp_path: Path) -> None:
    (tmp_path / "beta").mkdir()
    (tmp_path / "Alpha").mkdir()
    (tmp_path / "note.txt").write_text("not a directory", encoding="utf-8")

    listing = ServerDirectoryBrowserService().list_directories(str(tmp_path))

    assert listing["path"] == str(tmp_path.resolve())
    assert listing["parent_path"] == str(tmp_path.resolve().parent)
    assert [item["name"] for item in listing["directories"]] == ["Alpha", "beta"]
    assert listing["files"] == []


def test_file_picker_lists_immediate_files_without_reading_contents(tmp_path: Path) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from app.api.routes.workspace import router

    nested = tmp_path / "子目录"
    nested.mkdir()
    (nested / "inside.txt").touch()
    (tmp_path / "B.bin").write_bytes(b"\xff\xfe")
    (tmp_path / "a 文件.md").touch()
    app = FastAPI()
    app.include_router(router, prefix="/api")
    with TestClient(app) as client:
        response = client.get("/api/workspace/directories", params={"include_files": "true", "path": str(tmp_path)})
    assert response.status_code == 200
    listing = response.json()
    assert [item["name"] for item in listing["directories"]] == ["子目录"]
    assert listing["files"] == [
        {"name": name, "path": str(tmp_path / name)} for name in ("a 文件.md", "B.bin")
    ]


def test_list_directories_rejects_missing_path(tmp_path: Path) -> None:
    with pytest.raises(NotFoundError):
        ServerDirectoryBrowserService().list_directories(str(tmp_path / "missing"))


def test_list_directories_rejects_relative_path() -> None:
    with pytest.raises(BadRequestError):
        ServerDirectoryBrowserService().list_directories("relative/folder")


def test_explorer_locates_files_folders_and_catalog_entries(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from types import SimpleNamespace
    from app.api.routes import workspace
    from app.core.errors import register_exception_handlers

    root = tmp_path / "项目"
    folder = root / "docs"
    folder.mkdir(parents=True)
    file = folder / "方案 #1.txt"
    file.touch()
    monkeypatch.setattr(workspace, "get_project_file_service", lambda: SimpleNamespace(get_project_root=lambda _: str(root)))
    def tool(category, project):
        assert (category, project) == ("t", "f")
        return SimpleNamespace(root_path=str(root))
    monkeypatch.setattr(workspace, "get_tool_project_service", lambda: SimpleNamespace(require_tool_project=tool))
    monkeypatch.setattr(workspace, "get_provider_storage_actions_service",
                        lambda: SimpleNamespace(get_provider_directory=lambda _: folder))
    app = FastAPI()
    register_exception_handlers(app)
    app.include_router(workspace.router, prefix="/api")
    with TestClient(app) as client:
        def locate(payload):
            return client.post("/api/workspace/explorer/location", json=payload)
        for target in [
            {"kind": "local", "path": str(file)},
            {"kind": "project", "project_id": "p", "path": "docs/" + file.name},
            {"kind": "tool", "category_id": "t", "project_id": "f", "path": "docs/" + file.name},
        ]:
            result = locate(target)
            assert result.status_code == 200
            assert result.json()["path"] == str(folder)
            assert result.json()["selected_path"] == result.json()["files"][0]["path"] == str(file)
        for target, expected in [
            ({"kind": "local", "path": str(folder)}, folder),
            ({"kind": "provider", "provider_id": "provider"}, folder),
            ({"kind": "project", "project_id": "p", "path": ""}, root),
            ({"kind": "tool", "category_id": "t", "project_id": "f", "path": ""}, root),
        ]:
            result = locate(target)
            assert result.status_code == 200
            assert result.json()["path"] == str(expected) and result.json()["selected_path"] is None
        assert locate({"kind": "local", "path": str(root / "missing")}).status_code == 404
        assert locate({"kind": "project", "project_id": "p", "path": "../"}).status_code == 400
