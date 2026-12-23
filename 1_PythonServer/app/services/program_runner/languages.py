"""Language-specific discovery and argument construction; never interpolate shell text."""
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from app.core.errors import BadRequestError
from app.domain.terminal.plan import Step


def _installed(name):
    # Explicit PATH search: no implicit current-directory executable lookup.
    for folder in os.get_exec_path():
        parent = Path(folder.strip('"'))
        if parent.is_absolute() and parent.name.lower() != "windowsapps":
            yield parent / name


def _python(root):
    yield root / ".venv" / "Scripts" / "python.exe"
    yield from _installed("python.exe")


def _c(root):
    for name in ("gcc.exe", "clang.exe", "zig.exe"):
        yield from _installed(name)
    if local := os.environ.get("LOCALAPPDATA"):
        yield Path(local) / "Tiance" / "Toolchains" / "zig-x86_64-windows-0.14.1" / "zig.exe"


def _python_steps(tool, source, args):
    return (Step("running", (str(tool), "-u", str(source), *args)),), None


def _c_steps(tool, source, args):
    build = TemporaryDirectory(prefix="tiance-c-")
    exe = str(Path(build.name) / "program.exe")
    front = (str(tool), "cc") if tool.name.lower() == "zig.exe" else (str(tool),)
    # Some tools otherwise interpret an uppercase .C as C++.
    return (Step("compiling", (*front, "-x", "c", str(source), "-o", exe)),
            Step("running", (exe, *args))), build.cleanup


LANGUAGES = {".py": (_python, _python_steps), ".c": (_c, _c_steps)}


def tools_for(root: Path):
    return {
        suffix: list(dict.fromkeys(str(p) for p in discover(root) if p.is_file()))
        for suffix, (discover, _) in LANGUAGES.items()
    }


def build_steps(path: Path, selected: str, args=()):
    language = LANGUAGES.get(path.suffix.lower())
    if not language:
        raise BadRequestError("此文件类型没有运行配置。")
    tool = Path(selected)
    if not tool.is_absolute() or tool.suffix.lower() != ".exe" or not tool.is_file():
        raise BadRequestError("解释器或编译器不存在，请选择可用的 .exe 文件。")
    return language[1](tool, path, args)
