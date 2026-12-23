"""One invocation, one console. Called by a worker, never on the ASGI loop."""
import ctypes as ct
import subprocess
import threading
from contextlib import ExitStack

from . import win32 as win


def _pipe():
    rd, wr = win.handle(), win.handle()
    win.check(win.pipe(ct.byref(rd), ct.byref(wr), None, 0))
    return rd, wr


def _start(resources, console, job, command, cwd, env):
    info, process, size = win.StartupInfoEx(), win.ProcessInfo(), win.size()
    info.cb = ct.sizeof(info)
    # Do not inherit the backend's redirected log handles (Windows 10).
    info.flags = 0x100  # STARTF_USESTDHANDLES, NULL streams bind to the new console
    win.init(None, 1, 0, ct.byref(size))
    attributes = ct.create_string_buffer(size.value)
    info.attributes = ct.addressof(attributes)
    win.check(win.init(attributes, 1, 0, ct.byref(size)))
    try:
        win.check(win.update(attributes, 0, win.PSEUDOCONSOLE, console,
                             ct.sizeof(console), None, None))
        flags = win.CREATE_SUSPENDED | win.CREATE_UNICODE_ENVIRONMENT | win.EXTENDED_STARTUPINFO_PRESENT
        env_block = "\0".join(f"{k}={v}" for k, v in sorted(env.items())) + "\0"
        line = ct.create_unicode_buffer(subprocess.list2cmdline(command))
        win.check(win.create_process(command[0], line, None, None, False, flags,
                                     ct.create_unicode_buffer(env_block), cwd,
                                     ct.byref(info), ct.byref(process)))
    finally:
        win.delete(attributes)
    resources.callback(win.close, process.process)
    resources.callback(win.close, process.thread)
    try:
        # Never let a user program spawn an unowned child before assignment.
        win.check(win.assign(job, process.process))
        win.check(win.resume(process.thread) != win.INFINITE)
    except BaseException:
        win.terminate(process.process, 1)
        raise
    return process


class WindowsConsole:
    def __init__(self):
        self._lock = threading.Lock()
        self._writer = threading.Lock()
        self._job = self._console = self._stdin = None
        self._stopped = False

    def stop(self):
        with self._lock:
            self._stopped = True
            if self._job:
                win.check(win.kill_job(self._job, 1))

    def resize(self, cols, rows):
        with self._lock:
            if self._console:
                win.check_hr(win.resize(self._console, win.coord(cols, rows)))

    def write(self, data: bytes):
        with self._writer:
            with self._lock:
                stdin = self._stdin
            if not stdin:
                raise OSError("进程已停止或尚未就绪")
            remaining = data
            while remaining:
                n = win.w.DWORD()
                win.check(win.write(stdin, remaining, len(remaining), ct.byref(n), None))
                if not n.value:
                    raise OSError("终端未接受输入")
                remaining = remaining[n.value:]

    def run(self, command, cwd, env, dimensions, output, ready, draining):
        """Drain on a dedicated thread even after the process has signalled exit."""
        with ExitStack() as resources:
            input_read, input_write = _pipe()
            resources.callback(win.close, input_write)
            with ExitStack() as ends:
                ends.callback(win.close, input_read)
                output_read, output_write = _pipe()
                ends.callback(win.close, output_write)
                resources.callback(win.close, output_read)
                console = win.handle()
                win.check_hr(win.create_console(win.coord(*dimensions), input_read,
                                                output_write, 0, ct.byref(console)))
            errors = []

            def pump():
                buf, n = ct.create_string_buffer(64 * 1024), win.w.DWORD()
                try:
                    while win.read(output_read, buf, len(buf), ct.byref(n), None):
                        if not n.value:
                            return
                        if not errors:
                            try:
                                output(buf[:n.value])
                            except Exception as error:
                                errors.append(error)
                                self.stop()
                    if ct.get_last_error() not in (109, 232):  # pipe EOF
                        raise ct.WinError(ct.get_last_error())
                except Exception as error:
                    errors.append(error)
                    self.stop()

            reader = threading.Thread(target=pump, name="terminal-output", daemon=True)
            reader.start()
            job = None
            try:
                job = win.check(win.create_job(None, None))
                limits = win.JobLimits()
                limits.basic.flags = win.KILL_ON_CLOSE
                win.check(win.set_job(job, win.JOB_EXTENDED_LIMIT_INFORMATION,
                                      ct.byref(limits), ct.sizeof(limits)))
                with self._lock:
                    if self._stopped:
                        return None
                    process = _start(resources, console, job, command, cwd, env)
                    self._console, self._job, self._stdin = console, job, input_write
                ready(process.pid)
                win.check(win.wait(process.process, win.INFINITE) == 0)
                code = win.w.DWORD()
                win.check(win.exit_code(process.process, ct.byref(code)))
                draining()
            finally:
                with self._lock:
                    self._console = self._job = self._stdin = None
                if job:
                    win.close(job)
                # ClosePseudoConsole can block while writing the last frame on Win10.
                win.close_console(console)
                reader.join()
                with self._writer:
                    pass  # pending synchronous writes have now returned
            if errors:
                raise errors[0]
            return code.value
