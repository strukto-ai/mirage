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

import hashlib
import json
import os
import runpy
import stat
import subprocess
import sys
import tempfile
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
ARGV_TEMPLATE = os.environ.get("MIRAGE_SYNC_TEST_ARGV")
if ARGV_TEMPLATE is None:
    from mirage.machine.constants import strict_run_argv

pytestmark = pytest.mark.skipif(
    sys.platform != "linux", reason="requires a Linux cgroup v2 kernel"
)


def wait_for(predicate: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 5
    while not predicate():
        assert time.monotonic() < deadline, "condition did not become true"
        time.sleep(0.01)


def ask_guest(
    argv: list[str], op: str, *, uid: int | None = None, **fields
) -> dict:
    request = (
        json.dumps(dict(v=1, id="test", op=op, **fields)).encode() + b"\n"
    )
    done = subprocess.run(
        argv,
        input=request,
        capture_output=True,
        check=True,
        timeout=10,
        user=uid,
        group=uid,
        extra_groups=[] if uid is not None else None,
    )
    return json.loads(done.stdout)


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
        return ask_guest(helper, op, **fields)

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
    if ARGV_TEMPLATE is None:
        argv = list(strict_run_argv(tag, nonce, program, str(admission), 1))
    else:
        argv = [
            arg.replace("/unused-sync-admission", str(admission))
            for arg in json.loads(ARGV_TEMPLATE)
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


@pytest.mark.parametrize("kind", ["file", "directory"])
def test_linux_capture_refuses_durable_mode_zero_as_managed_uid(
    kind: str,
) -> None:
    uid = 65534 if os.geteuid() == 0 else None
    managed_uid = os.geteuid() if uid is None else uid
    assert managed_uid != 0
    codec = runpy.run_path(str(GUEST))
    incarnation = "a" * 32
    with tempfile.TemporaryDirectory() as name:
        work = Path(name)
        home = work / "sync"
        replica = work / "replica"
        transfer = home / "transfers" / "hydrate"
        transfer.mkdir(parents=True)
        group = work / "cgroup"
        group.mkdir()
        (group / "cgroup.events").write_text("populated 0\nfrozen 0\n")
        argv = [
            sys.executable,
            "-I",
            str(GUEST),
            "once",
            "--home",
            str(home),
            "--cgroup-home",
            str(group),
        ]
        entry = dict(type=kind, path="durable", mode=0, mtimeNs="1000000000")
        if kind == "file":
            body = b"durable data"
            (work / "0").write_bytes(body)
            entry.update(
                size=len(body), sha256=hashlib.sha256(body).hexdigest()
            )
        part = transfer / "0"
        with part.open("wb") as out:
            codec["encode"](
                out,
                codec["control"]("hydrate", "main", incarnation, target=1),
                [entry],
                work,
            )
        archive = dict(
            id=transfer.name,
            parts=1,
            size=part.stat().st_size,
            sha256=hashlib.sha256(part.read_bytes()).hexdigest(),
        )
        if uid is not None:
            os.chown(work, uid, uid)
            os.chown(home, uid, uid)

        def ask(op: str, **fields) -> dict:
            return ask_guest(argv, op, uid=uid, root="main", **fields)

        hydrated = ask(
            "hydrate",
            path=str(replica),
            incarnation=incarnation,
            revision=1,
            archive=archive,
        )
        assert hydrated["ok"], hydrated
        durable = replica / "durable"
        before = durable.stat()
        assert before.st_uid == managed_uid
        assert stat.S_IMODE(before.st_mode) == 0
        try:
            refused = ask(
                "capture",
                incarnation=incarnation,
                epoch=1,
                attempt="unreadable",
                base=1,
                scratch=dict(ignore=[], include=[]),
            )
            assert refused["ok"] is False, refused
            assert refused["error"] == dict(
                code="io", message="Cannot read replica entries during capture"
            )
            after = durable.stat()
            assert (after.st_ino, after.st_mode, after.st_mtime_ns) == (
                before.st_ino,
                before.st_mode,
                before.st_mtime_ns,
            )
            assert ask("state")["roots"][0]["sealed"] is None
            assert list((home / "transfers").iterdir()) == [transfer]
        finally:
            durable.chmod(0o700)
