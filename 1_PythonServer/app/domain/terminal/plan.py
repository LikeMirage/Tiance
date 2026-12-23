from dataclasses import dataclass
from pathlib import Path
from typing import Callable


@dataclass(frozen=True)
class Step:
    phase: str
    argv: tuple[str, ...]


@dataclass(frozen=True)
class Plan:
    project_id: str
    title: str
    cwd: Path
    steps: tuple[Step, ...]
    source: str | None = None
    verify: Callable[[], None] | None = None
    cleanup: Callable[[], None] | None = None
