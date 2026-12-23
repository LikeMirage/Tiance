"""Minimal Win32 bindings for a private ConPTY and its owned process tree."""
import ctypes as ct
from ctypes import wintypes as w

kernel = ct.WinDLL("kernel32", use_last_error=True)
ptr, size = ct.c_void_p, ct.c_size_t
handle = w.HANDLE
CREATE_SUSPENDED = 0x4
CREATE_UNICODE_ENVIRONMENT = 0x400
EXTENDED_STARTUPINFO_PRESENT = 0x80000
PSEUDOCONSOLE = 0x20016
KILL_ON_CLOSE = 0x2000
JOB_EXTENDED_LIMIT_INFORMATION = 9
INFINITE = 0xFFFFFFFF


class StartupInfoEx(ct.Structure):
    _fields_ = [
        ("cb", w.DWORD), ("reserved", ptr), ("desktop", ptr), ("title", ptr),
        ("x", w.DWORD), ("y", w.DWORD), ("width", w.DWORD), ("height", w.DWORD),
        ("columns", w.DWORD), ("rows", w.DWORD), ("fill", w.DWORD), ("flags", w.DWORD),
        ("show", w.WORD), ("reserved_len", w.WORD), ("reserved_bytes", ptr),
        ("stdin", handle), ("stdout", handle), ("stderr", handle), ("attributes", ptr),
    ]


class ProcessInfo(ct.Structure):
    _fields_ = [("process", handle), ("thread", handle), ("pid", w.DWORD), ("tid", w.DWORD)]


class BasicLimits(ct.Structure):
    _fields_ = [
        ("process_time", ct.c_longlong), ("job_time", ct.c_longlong),
        ("flags", w.DWORD), ("min_set", size), ("max_set", size),
        ("count", w.DWORD), ("affinity", size), ("priority", w.DWORD), ("schedule", w.DWORD),
    ]


class JobLimits(ct.Structure):
    _fields_ = [("basic", BasicLimits), ("io", ct.c_ulonglong * 6), ("memory", size * 4)]


def _bind(name, result, *args):
    fn = getattr(kernel, name)
    fn.restype, fn.argtypes = result, args
    return fn


def check(ok):
    if not ok:
        raise ct.WinError(ct.get_last_error())
    return ok


def check_hr(hr):
    if hr < 0:
        raise OSError(f"Windows ConPTY 错误 0x{hr & 0xffffffff:08x}")


def coord(cols, rows):
    # COORD is two signed SHORTs passed by value.
    return cols | (rows << 16)


close = _bind("CloseHandle", w.BOOL, handle)
pipe = _bind("CreatePipe", w.BOOL, ptr, ptr, ptr, w.DWORD)
create_console = _bind("CreatePseudoConsole", w.LONG, w.DWORD, handle, handle, w.DWORD, ptr)
resize = _bind("ResizePseudoConsole", w.LONG, ptr, w.DWORD)
close_console = _bind("ClosePseudoConsole", None, ptr)
init = _bind("InitializeProcThreadAttributeList", w.BOOL, ptr, w.DWORD, w.DWORD, ptr)
update = _bind("UpdateProcThreadAttribute", w.BOOL, ptr, w.DWORD, size, ptr, size, ptr, ptr)
delete = _bind("DeleteProcThreadAttributeList", None, ptr)
create_job = _bind("CreateJobObjectW", handle, ptr, w.LPCWSTR)
set_job = _bind("SetInformationJobObject", w.BOOL, handle, w.DWORD, ptr, w.DWORD)
assign = _bind("AssignProcessToJobObject", w.BOOL, handle, handle)
kill_job = _bind("TerminateJobObject", w.BOOL, handle, w.UINT)
create_process = _bind("CreateProcessW", w.BOOL, w.LPCWSTR, w.LPWSTR, ptr, ptr,
                       w.BOOL, w.DWORD, ptr, w.LPCWSTR, ptr, ptr)
resume = _bind("ResumeThread", w.DWORD, handle)
terminate = _bind("TerminateProcess", w.BOOL, handle, w.UINT)
wait = _bind("WaitForSingleObject", w.DWORD, handle, w.DWORD)
exit_code = _bind("GetExitCodeProcess", w.BOOL, handle, ptr)
read = _bind("ReadFile", w.BOOL, handle, ptr, w.DWORD, ptr, ptr)
write = _bind("WriteFile", w.BOOL, handle, ptr, w.DWORD, ptr, ptr)
