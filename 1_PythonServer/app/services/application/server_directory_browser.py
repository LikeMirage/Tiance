import os
from pathlib import Path

from app.core.errors import BadRequestError, NotFoundError


class ServerDirectoryBrowserService:
    def list_location(self, path: str, *, root: str | None = None) -> dict[str, object]:
        target = Path(path)
        if root is None:
            if not target.is_absolute():
                raise BadRequestError("文件位置必须是绝对路径。")
        else:
            base = Path(root).resolve()
            if target.anchor:
                raise BadRequestError("请输入项目内的相对路径。")
            target = (base / target).resolve()
            if not target.is_relative_to(base):
                raise BadRequestError("路径超出项目目录。")
        if target.is_dir():
            return self.list_directories(str(target), include_files=True)
        if not target.is_file():
            raise NotFoundError("找不到文件或文件夹。")
        listing = self.list_directories(str(target.parent), include_files=True)
        # Use the spelling returned by the directory (Windows requests may use a different case).
        listing["selected_path"] = next((item["path"] for item in listing["files"]
                                         if Path(item["name"]) == Path(target.name)), None)
        if listing["selected_path"] is None:
            raise NotFoundError("文件已移动或删除。")
        return listing

    def list_directories(self, path: str | None = None, *, include_files: bool = False) -> dict[str, object]:
        directory = self._resolve_directory(path)
        directories = []
        files = []
        try:
            with os.scandir(directory) as entries:
                for entry in entries:
                    try:
                        if entry.is_dir():
                            target = directories
                        elif include_files and entry.is_file():
                            target = files
                        else:
                            continue
                    except OSError:
                        continue
                    target.append({"name": entry.name, "path": os.path.abspath(entry.path)})
        except OSError as error:
            raise BadRequestError(f"无法读取目录：{directory}") from error

        parent = directory.parent
        return {
            "path": str(directory),
            "parent_path": None if parent == directory else str(parent),
            "roots": self._roots(),
            "directories": sorted(directories, key=lambda item: item["name"].casefold()),
            "files": sorted(files, key=lambda item: item["name"].casefold()),
        }

    @staticmethod
    def _resolve_directory(path: str | None) -> Path:
        candidate = Path(path.strip()).expanduser() if path and path.strip() else Path.home()
        if path and path.strip() and not candidate.is_absolute():
            raise BadRequestError("请输入服务器文件夹的绝对路径。")
        try:
            resolved = candidate.resolve(strict=True)
        except (OSError, RuntimeError) as error:
            raise NotFoundError(f"目录不存在：{candidate}") from error
        if not resolved.is_dir():
            raise BadRequestError(f"路径不是文件夹：{resolved}")
        return resolved

    @staticmethod
    def _roots() -> list[dict[str, str]]:
        if os.name != "nt":
            return [{"name": "/", "path": "/"}]

        roots: list[dict[str, str]] = []
        for letter in "ABCDEFGHIJKLMNOPQRSTUVWXYZ":
            root = Path(f"{letter}:\\")
            if root.exists():
                roots.append({"name": f"{letter}:", "path": str(root)})
        return roots


_server_directory_browser_service = ServerDirectoryBrowserService()


def get_server_directory_browser_service() -> ServerDirectoryBrowserService:
    return _server_directory_browser_service
