"""ASGI-loop-owned registry. Dropping a subscriber never closes a session."""
import asyncio
import os
from functools import lru_cache

from app.core.errors import BadRequestError, ConflictError, NotFoundError
from app.core.shutdown_tasks import shutdown_tasks
from .session import Session


def windows_console():
    from app.infra.terminal.windows_conpty import WindowsConsole
    return WindowsConsole()


class TerminalManager:
    def __init__(self, factory=windows_console):
        self._factory = factory
        self._sessions: dict[str, Session] = {}
        self._retired: set[str] = set()

    def list(self, project_id):
        return [s.snapshot() for s in self._sessions.values() if s.plan.project_id == project_id]

    def get(self, project_id, session_id, *, owner_session_id=None):
        item = self._sessions.get(session_id)
        if (item is None or item.plan.project_id != project_id
                or (owner_session_id is not None and item.owner_session_id != owner_session_id)):
            raise NotFoundError("该项目没有这个终端，可能已经关闭。")
        return item

    def create(self, request_id, plan, dimensions, *, owner_session_id=None):
        try:
            shutdown_tasks.require_accepting()
            if os.name != "nt" and self._factory is windows_console:
                raise BadRequestError("集成终端目前仅支持 Windows 桌面端。")
            if request_id in self._sessions or request_id in self._retired:
                raise ConflictError("这次启动已经处理，请刷新终端列表。")
            session = Session(request_id, plan, dimensions, self._factory, owner_session_id=owner_session_id)
            session.start()
        except Exception:
            if plan.cleanup:
                plan.cleanup()
            raise
        self._sessions[request_id] = session
        return session

    async def remove(self, item):
        if not item.done.is_set():
            await asyncio.to_thread(item.stop)
            await item.done.wait()
        if self._sessions.pop(item.id, None) is item:
            self._retired.add(item.id)
            item.changed.set()
            await asyncio.to_thread(item.output.close)

    async def close(self):
        await asyncio.gather(*(self.remove(item) for item in tuple(self._sessions.values())))


@lru_cache
def get_terminal_manager():
    return TerminalManager()
