"""Stop the desktop-owned services before destroying the last visible window."""
from collections.abc import Callable
import threading


class DesktopShutdown:
    def __init__(self, gateway, backend, mark_exiting: Callable[[], None] | None = None):
        self._backend = backend
        self._steps = (("gateway", gateway.stop), ("backend", backend.stop))
        self._mark_exiting = mark_exiting
        self._lock = threading.Lock()
        self._next = 0
        self.stage: str | None = None

    def stop(self) -> None:
        # The normal exit, a native retry and main's finalizer share this sequence.
        with self._lock:
            if self.stage is None:
                self.stage = self._steps[0][0]
                if self._mark_exiting:
                    self._mark_exiting()
            while self._next < len(self._steps):
                self.stage, stop = self._steps[self._next]
                stop()
                self._next += 1
            self.stage = "window"

    def finalize(self) -> None:
        try:
            self.stop()
        finally:
            # If the window is already gone there can be no interactive retry.
            if self.stage == "gateway":
                self._backend.stop()
