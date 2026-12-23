import hashlib
import os
from pathlib import Path

from app.core.errors import BadRequestError, ConflictError
from app.domain.terminal.plan import Plan, Step
from .languages import build_steps


def shell_plan(project_id, root):
    shell = Path(os.environ["SystemRoot"]) / "System32/WindowsPowerShell/v1.0/powershell.exe"
    if not shell.is_file():
        raise BadRequestError("找不到 Windows PowerShell。")
    return Plan(project_id, "PowerShell", root,
                (Step("running", (str(shell), "-NoLogo", "-NoProfile")),))


def file_plan(files, project_id, relative, digest, executable, args=()):
    target = Path(relative)
    if not relative or target.anchor or ".." in target.parts or ":" in relative:
        raise BadRequestError("请选择项目内的文件。")
    if any("\0" in arg for arg in args):
        raise BadRequestError("运行参数不能包含空字符。")
    source = files.get_file_path(project_id, relative)

    def verify():
        if files.get_file_path(project_id, relative) != source:
            raise ConflictError("文件位置已发生变化，请重新打开。")
        text, _ = files.read_editor_text_file(project_id, relative)
        if hashlib.sha256(text.encode("utf-8")).hexdigest() != digest:
            raise ConflictError("磁盘文件与点击运行时的内容不同，已取消本次运行。")

    verify()
    steps, cleanup = build_steps(source, executable, args)
    return Plan(project_id, source.name, source.parent, steps, relative, verify, cleanup)
