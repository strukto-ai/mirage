# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import json
import os
import subprocess
import sys
import time
import uuid
from collections.abc import Callable
from pathlib import Path

import pytest

CGROUP_ROOT = Path("/sys/fs/cgroup")
GUEST = (
    Path(__file__).resolve().parents[4]
    / "python/mirage/machine/sync/guest.py.txt"
)

pytestmark = pytest.mark.skipif(
    sys.platform != "linux", reason="requires a Linux cgroup v2 kernel"
)


def wait_for(predicate: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 5
    while not predicate():
        assert time.monotonic() < deadline, "condition did not become true"
        time.sleep(0.01)


def test_linux_pre_exec_join_descendants_and_freezer(tmp_path: Path) -> None:
    tag = "sync-linux-template"
    nonce = "test-run"
    cgroup_home = CGROUP_ROOT / f"mirage-sync-{uuid.uuid4().hex}"
    group = cgroup_home / tag / nonce
    if not (CGROUP_ROOT / "cgroup.controllers").is_file():
        pytest.skip("requires a cgroup v2 mount")
    try:
        cgroup_home.mkdir()
    except OSError as error:
        pytest.skip(f"requires a writable cgroup v2 tree: {error}")

    home = tmp_path / "sync"
    admission = home / "state/admission"
    ready = tmp_path / "ready"
    heartbeat = tmp_path / "heartbeat"
    helper = [
        sys.executable,
        "-I",
        str(GUEST),
        "once",
        "--home",
        str(home),
        "--cgroup-home",
        str(cgroup_home),
    ]

    def ask(op: str, **fields) -> dict:
        request = (
            json.dumps(dict(v=1, id="test", op=op, **fields)).encode() + b"\n"
        )
        done = subprocess.run(
            helper, input=request, capture_output=True, check=True, timeout=10
        )
        return json.loads(done.stdout)

    program = [
        sys.executable,
        "-c",
        r"""
import os
import sys
import time
from pathlib import Path

if os.fork():
    os._exit(0)
os.setsid()
if os.fork():
    os._exit(0)
for fd in (0, 1, 2):
    os.close(fd)
ready, heartbeat = map(Path, sys.argv[1:])
with heartbeat.open("ab", buffering=0) as writer:
    temporary = ready.with_suffix(".new")
    temporary.write_text(f"{os.getpid()}\n" + Path("/proc/self/cgroup").read_text())
    temporary.replace(ready)
    while True:
        writer.write(b".")
        time.sleep(0.01)
""",
        str(ready),
        str(heartbeat),
    ]
    template = os.environ.get("MIRAGE_SYNC_TEST_ARGV")
    if template is None:
        from mirage.machine.constants import strict_run_argv

        argv = list(strict_run_argv(tag, nonce, program, str(admission), 1))
    else:
        argv = [
            arg.replace("/unused-sync-admission", str(admission))
            for arg in json.loads(template)
        ] + program
    argv[5] = str(group)

    try:
        probe = ask("probe")
        assert probe["ok"] and probe["cgroup"]["freezer"], probe
        assert ask("state")["group"] == dict(
            populated=False, frozen=False, blocking=[]
        )
        assert ask("open_admission", generation=1)["ok"]
        assert ask("close_admission", generation=1)["ok"]
        assert ask("open_admission", generation=2)["ok"]
        stale = subprocess.run(
            argv, capture_output=True, timeout=10, check=False
        )
        assert stale.returncode == 125
        assert b"\x1emirage-fenced test-run\n" in stale.stderr
        assert not ready.exists() and not heartbeat.exists()

        argv[-len(program) - 1] = "2"
        landed = subprocess.run(
            argv, capture_output=True, timeout=10, check=False
        )
        assert landed.returncode == 0, landed
        assert b"\x1emirage-pid " in landed.stderr
        wait_for(ready.exists)
        pid, membership = ready.read_text().splitlines()
        assert membership == f"0::/{group.relative_to(CGROUP_ROOT)}"
        assert (group / "cgroup.procs").read_text().split() == [pid]
        assert ask("close_admission", generation=2)["ok"]
        working = ask("state")["group"]
        assert working == dict(
            populated=True,
            frozen=False,
            blocking=[dict(tag=tag, run=nonce, pids=[int(pid)])],
        )
        frozen = ask("freeze", timeout_ms=5000)
        assert frozen["ok"] and frozen["group"]["frozen"] is True, frozen
        size = heartbeat.stat().st_size
        assert ask("state")["group"]["frozen"] is True
        assert heartbeat.stat().st_size == size
        thawed = ask("thaw")
        assert thawed["ok"] and thawed["group"]["frozen"] is False, thawed
        wait_for(lambda: heartbeat.stat().st_size > size)
        (group / "cgroup.kill").write_text("1")
        wait_for(
            lambda: (
                "populated 0" in (cgroup_home / "cgroup.events").read_text()
            )
        )
        assert ask("state")["group"]["populated"] is False
    finally:
        if group.exists():
            (group / "cgroup.kill").write_text("1")
            wait_for(
                lambda: "populated 0" in (group / "cgroup.events").read_text()
            )
            group.rmdir()
        if group.parent.exists():
            group.parent.rmdir()
        cgroup_home.rmdir()
