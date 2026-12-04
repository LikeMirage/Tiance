import os
from pathlib import Path
import subprocess
import sys
import time

from app.single_instance import acquire_single_instance_lock


def test_relaunch_waits_for_exiting_process_but_not_running_instance(tmp_path):
    lock = acquire_single_instance_lock(tmp_path)
    assert lock is not None
    assert acquire_single_instance_lock(tmp_path) is None
    code = """
from pathlib import Path
import sys
from app.single_instance import acquire_single_instance_lock
root = Path(sys.argv[1])
(root / 'attempt').touch()
lock = acquire_single_instance_lock(root)
assert lock is not None and not lock.exiting_file.exists()
lock.close()
"""
    lock.mark_exiting()
    env = dict(os.environ, PYTHONPATH=str(Path(__file__).resolve().parents[1]))
    with subprocess.Popen([sys.executable, "-c", code, str(tmp_path)], env=env) as child:
        try:
            deadline = time.monotonic() + 5
            while not (tmp_path / "attempt").exists() and time.monotonic() < deadline:
                time.sleep(.02)
            assert (tmp_path / "attempt").exists()
            time.sleep(.2)
            assert child.poll() is None
        finally:
            lock.close()
        assert child.wait(timeout=5) == 0
