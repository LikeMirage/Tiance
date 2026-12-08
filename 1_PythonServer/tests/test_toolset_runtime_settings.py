from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.core.errors import BadRequestError
from app.infra.tools.tool_project_config_constants import TOOL_FOLDER_MANIFEST_FILE
from app.services.tools.toolsets import ToolsetService
from tests.tool_project_test_support import ToolProjectFixture


class _RegistrySpy:
    def __init__(self) -> None:
        self.rebuild_count = 0

    def rebuild_registry(self) -> None:
        self.rebuild_count += 1


def test_folder_list_includes_disabled_tools_and_distinguishes_unconfigured_folders(tmp_path, monkeypatch):
    from app.api.routes.tools import toolsets as routes
    from app.services.tools.tool_registry import ToolRegistryService

    projects = ToolProjectFixture(tmp_path)
    category = projects.create_toolset(name="测试")
    configured = projects.create_tool_folder(category.category_id, name="已配置")
    blank = projects.create_tool_folder(category.category_id, name="空目录")
    (Path(blank.root_path) / TOOL_FOLDER_MANIFEST_FILE).unlink()
    registry = ToolRegistryService(projects)
    service = ToolsetService(projects, registry)
    service.set_tool_folder_runtime_settings(
        category.category_id, configured.project_id, enabled=False, dynamic=True, parallel=False,
    )
    monkeypatch.setattr(routes, "get_toolset_service", lambda: service)
    monkeypatch.setattr(routes, "get_tool_registry_service", lambda: registry)

    items = {item.project_id: item.runtime_settings for item in routes.list_tool_projects(category.category_id).items}
    assert items[configured.project_id].model_dump() == {"enabled": False, "dynamic": True, "parallel": False}
    assert items[blank.project_id] is None


def test_runtime_settings_patch_updates_all_card_switches(tmp_path: Path) -> None:
    projects = ToolProjectFixture(tmp_path)
    toolset = projects.create_toolset(name="基础工具")
    folder = projects.create_tool_folder(toolset.category_id, name="测试工具")
    registry = _RegistrySpy()
    service = ToolsetService(projects, registry)  # type: ignore[arg-type]

    result = service.set_tool_folder_runtime_settings(
        toolset.category_id,
        folder.project_id,
        enabled=False,
        dynamic=False,
        parallel=False,
    )

    manifest = json.loads(
        (Path(folder.root_path) / TOOL_FOLDER_MANIFEST_FILE).read_text(encoding="utf-8")
    )
    assert manifest["state"]["enabled"] is False
    assert manifest["loading"]["dynamic"] is False
    assert manifest["execution"]["parallel"] is False
    assert result.enabled is False
    assert result.dynamic is False
    assert result.parallel is False
    assert registry.rebuild_count == 1


@pytest.mark.parametrize("encoding", ["utf-8", "utf-8-sig"])
def test_runtime_settings_patch_preserves_unspecified_switches(tmp_path: Path, encoding: str) -> None:
    projects = ToolProjectFixture(tmp_path)
    toolset = projects.create_toolset(name="基础工具")
    folder = projects.create_tool_folder(toolset.category_id, name="测试工具")
    service = ToolsetService(projects)

    manifest = Path(folder.root_path) / TOOL_FOLDER_MANIFEST_FILE
    manifest.write_text(manifest.read_text(encoding="utf-8"), encoding=encoding)
    result = service.set_tool_folder_runtime_settings(
        toolset.category_id,
        folder.project_id,
        enabled=False,
        dynamic=None,
        parallel=None,
    )

    assert result.enabled is False
    assert result.dynamic is True
    assert result.parallel is True


def test_runtime_settings_patch_rejects_empty_update(tmp_path: Path) -> None:
    projects = ToolProjectFixture(tmp_path)
    toolset = projects.create_toolset(name="基础工具")
    folder = projects.create_tool_folder(toolset.category_id, name="测试工具")
    service = ToolsetService(projects)

    with pytest.raises(BadRequestError, match="至少需要修改一项"):
        service.set_tool_folder_runtime_settings(
            toolset.category_id,
            folder.project_id,
            enabled=None,
            dynamic=None,
            parallel=None,
        )
