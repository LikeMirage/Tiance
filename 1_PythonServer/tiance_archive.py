"""Public Python tool API for the archiver shipped with Tiance."""
from pathlib import Path
import os
from app.services import archives


def run_archive_operation(arguments):
    workspace = os.environ.get("TIANCE_WORKSPACE_ROOT")
    if not workspace:
        raise ValueError("当前工具调用没有工作区。")
    root = Path(workspace).resolve(strict=True)

    def local_path(value):
        if not isinstance(value, str) or not value.strip():
            raise ValueError("文件路径不能为空。")
        return (root / Path(value).expanduser()).resolve()

    action = arguments["action"]
    if action == "create":
        return archives.create_archive(root, arguments["sources"], local_path(arguments["destination"]))
    path = local_path(arguments["archive"])
    if action == "list":
        return archives.directory_page(path, folder=arguments.get("folder", ""), query=arguments.get("search", ""),
                                       offset=arguments.get("offset", 0), limit=arguments.get("limit", 100))
    if action == "extract":
        return archives.extract_archive(path, local_path(arguments["destination"]), members=arguments.get("members"))
    if action == "test":
        return archives.test_archive(path)
    raise ValueError("未知压缩包操作。")
