"""Public Python tool API for the archiver shipped with Tiance."""
from pathlib import Path
import os
from app.services import archives


def run_archive_operation(arguments):
    workspace = os.environ.get("TIANCE_WORKSPACE_ROOT")
    if not workspace:
        raise ValueError("当前工具调用没有工作区。")
    root = Path(workspace).resolve(strict=True)

    def workspace_path(value):
        path = (root / archives.checked_name(value)).resolve()
        if not path.is_relative_to(root):
            raise ValueError("文件路径超出当前工作区。")
        return path

    action = arguments["action"]
    if action == "create":
        return archives.create_archive(root, arguments["sources"], workspace_path(arguments["destination"]))
    path = workspace_path(arguments["archive"])
    if action == "list":
        return archives.directory_page(path, folder=arguments.get("folder", ""), query=arguments.get("search", ""),
                                       offset=arguments.get("offset", 0), limit=arguments.get("limit", 100))
    if action == "extract":
        return archives.extract_archive(path, workspace_path(arguments["destination"]), members=arguments.get("members"))
    if action == "test":
        return archives.test_archive(path)
    raise ValueError("未知压缩包操作。")
