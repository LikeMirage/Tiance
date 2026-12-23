"""One immutable plan per session. Only the worker settles its exit status."""
import asyncio
import os
from threading import Lock, Thread
from uuid import uuid4

from app.core.errors import ConflictError
from app.domain.terminal.plan import Plan
from .output import Transcript

FINAL = {"exited", "failed", "stopped"}


def child_environment():
    # Start with the user's shell environment, not Tiance's internal credentials.
    return {k: v for k, v in os.environ.items()
            if not k.upper().startswith(("TIANCE_", "PYTHONHOME", "PYTHONPATH", "PYTHONNOUSERSITE"))}


class Session:
    def __init__(self, session_id, plan: Plan, dimensions, factory, *, owner_session_id=None):
        self.id, self.plan = session_id, plan
        self.owner_session_id = owner_session_id
        self._input_requests: set[str] = set()
        self.run_id = uuid4().hex
        self.output = Transcript(index_plain=owner_session_id is not None)
        self._dimensions = dimensions
        self._loop = asyncio.get_running_loop()
        self.changed = asyncio.Event()
        self._readers: set[asyncio.Event] = set()
        self.done = asyncio.Event()
        self._lock = Lock()
        self._factory = factory
        self._current = None
        self._stop = False
        self._pending = False
        self._state = dict(phase="starting", step=0, pid=None, exit_code=None, error=None)

    def snapshot(self):
        with self._lock:
            return dict(id=self.id, run_id=self.run_id, project_id=self.plan.project_id,
                        owner_session_id=self.owner_session_id,
                        title=self.plan.title, source=self.plan.source, cwd=str(self.plan.cwd),
                        commands=[s.argv for s in self.plan.steps], size=self.output.size, **self._state)

    def _wake(self):
        with self._lock:
            self._pending = False
        self._signal_change()

    def _signal_change(self):
        self.changed.set()
        for reader in self._readers:
            reader.set()

    def _notify(self):
        with self._lock:
            if self._pending:
                return
            self._pending = True
        self._loop.call_soon_threadsafe(self._wake)

    def _output(self, data):
        self.output.append(data)
        self._notify()

    def _transition(self, phase, **changes):
        with self._lock:
            if self._stop and phase not in FINAL:
                phase = "stopping"
            self._state.update(phase=phase, **changes)
        self._notify()

    def start(self):
        # Long-running waits must not occupy FastAPI's shared executor.
        Thread(target=self._run, name="terminal-owner", daemon=True).start()

    def _run(self):
        code, error = None, None
        try:
            for index, step in enumerate(self.plan.steps):
                if self.plan.verify:
                    self.plan.verify()
                with self._lock:
                    if self._stop:
                        break
                    console = self._current = self._factory()
                    dimensions = self._dimensions
                    self._state.update(phase="starting", step=index, pid=None)
                    code = None
                self._notify()

                def ready(pid):
                    self._transition(step.phase, pid=pid)
                    with self._lock:
                        size = self._dimensions
                    if size != dimensions:
                        console.resize(*size)

                code = console.run(step.argv, str(self.plan.cwd), child_environment(),
                                   dimensions, self._output, ready,
                                   lambda: self._transition("draining", pid=None))
                if code != 0:
                    break
        except Exception as exc:
            error = str(exc) or type(exc).__name__
        finally:
            try:
                if self.plan.cleanup:
                    self.plan.cleanup()
            except OSError as exc:
                error = f"{error or ''} 临时产物清理失败：{exc}"
            with self._lock:
                self._current = None
                phase = "failed" if error else "stopped" if self._stop else "exited"
                # TerminateJobObject's forced exit code is not a program result.
                self._state.update(phase=phase, pid=None, exit_code=None if self._stop else code, error=error)
            self._loop.call_soon_threadsafe(self._finish)

    def _finish(self):
        self.done.set()
        self._signal_change()

    async def _wait_for_page(self, end: int, wait_ms: int) -> str:
        if not wait_ms:
            return "snapshot"
        # A reader must not clear the live viewport's change notification.
        reader = asyncio.Event()
        self._readers.add(reader)
        try:
            async with asyncio.timeout(wait_ms / 1000):
                while not self.done.is_set() and self.output.size < end:
                    reader.clear()
                    await reader.wait()
            return "finished" if self.done.is_set() else "page_full"
        except TimeoutError:
            return "wait_elapsed"
        finally:
            self._readers.discard(reader)

    async def read_page(self, offset: int, limit: int, wait_ms: int, output_format="utf8-vt") -> dict:
        if not 0 <= offset <= self.output.size:
            raise ValueError("输出位置不在可读取范围内。")
        reason = await self._wait_for_page(offset + limit, wait_ms)
        state = self.snapshot()
        page = await asyncio.to_thread(self.output.page, offset, limit, finished=state["phase"] in FINAL,
                                       output_format=output_format)
        return dict(page, wait_ms=wait_ms, wait_reason=reason, phase=state["phase"],
                    step=state["step"], pid=state["pid"], exit_code=state["exit_code"], error=state["error"])

    async def wait_for_input_ready(self, timeout=3.0):
        """An ack can race console creation. Never queue input across a compiler step."""
        reader = asyncio.Event()
        self._readers.add(reader)
        try:
            async with asyncio.timeout(timeout):
                while True:
                    reader.clear()
                    with self._lock:
                        if self._state["phase"] != "starting":
                            return
                        if self.plan.steps[self._state["step"]].phase != "running":
                            raise ConflictError("程序尚在准备编译，本次输入没有发送。")
                    await reader.wait()
        except TimeoutError as exc:
            raise ConflictError("等待终端启动超时，本次输入没有发送。请先用 status 确认状态。") from exc
        finally:
            self._readers.discard(reader)

    def write(self, data, *, request_id=None):
        with self._lock:
            console = self._current if self._state["phase"] == "running" else None
            if request_id is not None:
                if request_id in self._input_requests:
                    raise ConflictError("这次输入已受理，请读取输出确认结果，不能重复发送。")
                if not console:
                    raise ConflictError("终端未处于运行状态，本次输入没有发送。")
                # Reserve before the first byte. A partial write is not safe to replay.
                self._input_requests.add(request_id)
        if not console:
            raise ValueError("程序未处于可输入状态。")
        offset = self.output.input_offset() if request_id is not None else None
        console.write(data)
        return offset

    def resize(self, cols, rows):
        with self._lock:
            self._dimensions = (cols, rows)
            console = self._current
        if console:
            console.resize(cols, rows)

    def stop(self):
        with self._lock:
            if self._state["phase"] in FINAL:
                return
            self._stop = True
            self._state["phase"] = "stopping"
            console = self._current
        self._notify()
        if console:
            console.stop()
