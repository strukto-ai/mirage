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
import select
import shutil
import subprocess
import threading
import time
from collections.abc import Callable
from pathlib import Path

import pytest

from mirage.machine.constants import SYNC_ADMISSION
from tests.fixtures.sync_guest import (
    CODEC,
    INCARNATION,
    Helper,
    read_frame,
)
from tests.fixtures.sync_guest import (
    helper as helper,
)


def test_admission_and_freezer_proof(helper: Helper) -> None:
    helper.hydrate()
    assert (
        helper.call("open_admission", generation=1)["admission"]["state"]
        == "open"
    )
    helper.capture(error="admission_open")
    helper.call("close_admission", generation=1)
    helper.call("open_admission", generation=1, error="fence")
    helper.call("open_admission", generation=2)
    helper.call("open_admission", generation=2)
    helper.call("close_admission", generation=2)
    helper.call("close_admission", generation=1, error="fence")
    run = helper.cgroup / "tag/run"
    run.mkdir(parents=True)
    (run.parent / "cgroup.freeze").write_text("0")
    (run.parent / "cgroup.procs").touch()
    helper.events(True, False, run.parent)
    (run / "cgroup.procs").write_text("25\n17\n")
    helper.events(True, False, run)
    helper.events(True, False)
    blocking = [dict(tag="tag", run="run", pids=[17, 25])]
    assert helper.capture(error="busy")["blocking"] == blocking
    assert (
        helper.call("freeze", timeout_ms=10, error="freeze_timeout")[
            "blocking"
        ]
        == blocking
    )
    freezer = helper.cgroup / "cgroup.freeze"
    assert freezer.read_text() == "0"
    assert helper.call("state")["group"] == {
        "populated": True,
        "frozen": False,
        "blocking": blocking,
    }

    def flip_on_write() -> None:
        for written in ("1", "0"):
            end = time.monotonic() + 5
            while freezer.read_text() != written and time.monotonic() < end:
                time.sleep(0.001)
            if freezer.read_text() != written:
                return
            helper.events(True, written == "1")

    thread = threading.Thread(target=flip_on_write)
    thread.start()
    try:
        assert (
            helper.call("freeze", timeout_ms=5000)["group"]["frozen"] is True
        )
        assert helper.capture()["noop"] is True
        assert helper.call("thaw")["group"]["frozen"] is False
    finally:
        thread.join(timeout=10)
    (helper.cgroup / "cgroup.events").unlink()
    assert helper.call("state")["group"]["populated"] is None
    helper.capture(error="group_unknown")
    helper.call("freeze", error="group_unknown")
    helper.call("thaw", error="thaw_uncertain")


def test_tag_freezer_fallback_allows_capture_but_blocks_apply(
    helper: Helper,
) -> None:
    helper.hydrate()
    (helper.cgroup / "cgroup.freeze").unlink()
    helper.events(True, False)
    tag = helper.cgroup / "tag"
    tag.mkdir()
    freezer = tag / "cgroup.freeze"
    freezer.write_text("0")
    helper.events(True, False, tag)
    run = tag / "run"
    run.mkdir()
    (run / "cgroup.procs").write_text("25\n")
    helper.events(True, False, run)

    def kernel_events() -> None:
        for expected in ("1", "0"):
            limit = time.monotonic() + 5
            while freezer.read_text() != expected and time.monotonic() < limit:
                time.sleep(0.001)
            if freezer.read_text() == expected:
                helper.events(True, expected == "1", tag)

    thread = threading.Thread(target=kernel_events)
    thread.start()
    try:
        assert helper.call("freeze")["group"]["frozen"] is True
        archive = helper.archive("apply", [], base=1)
        helper.call(
            "apply",
            root="main",
            incarnation=INCARNATION,
            base=1,
            revision=2,
            archive=archive,
            error="busy",
        )
        assert helper.capture()["noop"] is True
        assert helper.call("thaw")["group"]["frozen"] is False
    finally:
        thread.join(timeout=10)


def test_control_frames_once_and_partial_eof(helper: Helper) -> None:
    assert helper.child.stdin is not None
    helper.child.stdin.write(
        b'{"v":1,"id":"partial","op":"open_admission","generation":5}'
    )
    helper.child.stdin.flush()
    stdout, _ = helper.child.communicate(timeout=10)
    assert stdout == b""
    assert not (helper.home / SYNC_ADMISSION).exists()
    helper.start()
    assert helper.child.stdin is not None
    helper.child.stdin.write(b"{" * 66000 + b"\n\xff\n")
    helper.child.stdin.flush()
    assert helper.reply()["error"]["code"] == "bad_request"
    assert helper.reply()["error"]["code"] == "bad_request"
    assert helper.call("state")["admission"]["state"] == "closed"
    done = subprocess.run(
        helper.argv("once"),
        input=b'{"v":2,"id":"r","op":"state"}\n{"v":1,"id":"s","op":"state"}\n',
        capture_output=True,
        check=True,
        timeout=10,
    )
    assert json.loads(done.stdout)["error"]["code"] == "version"
    done = subprocess.run(
        helper.argv("once"),
        input=b'{"v":1,"id":"s","op":"state"}\n',
        capture_output=True,
        check=True,
        timeout=10,
    )
    assert json.loads(done.stdout)["ok"] is True


@pytest.mark.parametrize(
    "request_fragment",
    [b"", b'{"v":1,"id":"partial","op":"open_admission","generation":2}'],
    ids=["no-input", "partial-frame"],
)
def test_serve_exits_when_input_is_idle(
    helper: Helper, request_fragment: bytes
) -> None:
    helper.stop()
    helper.start("--idle-seconds", "1")
    assert helper.child.stdin is not None
    helper.child.stdin.write(request_fragment)
    helper.child.stdin.flush()
    assert helper.child.wait(timeout=5) == 0
    stdout, _ = helper.child.communicate(timeout=5)
    assert stdout == b""
    assert not (helper.home / SYNC_ADMISSION).exists()


@pytest.mark.skipif(
    os.geteuid() == 0, reason="requires ordinary directory permissions"
)
def test_thaw_requires_cgroup_enumeration(helper: Helper) -> None:
    tag = helper.cgroup / "tag"
    tag.mkdir()
    (tag / "cgroup.freeze").write_text("1")
    helper.events(True, True, tag)
    helper.events(True, False)
    helper.cgroup.chmod(0o111)
    try:
        helper.call("thaw", error="thaw_uncertain")
        assert (tag / "cgroup.freeze").read_text() == "1"
    finally:
        helper.cgroup.chmod(0o700)


@pytest.mark.parametrize("vanishes", [True, False])
def test_freeze_handles_tag_cleanup_race(
    helper: Helper, monkeypatch: pytest.MonkeyPatch, vanishes: bool
) -> None:
    (helper.cgroup / "cgroup.freeze").unlink()
    helper.events(True, False)
    tag = helper.cgroup / "first"
    tag.mkdir()
    intent = helper.home / "state/freeze.json"
    intent.parent.mkdir(parents=True)
    groups = CODEC["Cgroups"](helper.cgroup, helper.cgroup_root, intent)
    write_freezer = CODEC["write_freezer"]
    observed = []

    def race(path: Path, frozen: bool) -> None:
        observed.append(path.name)
        if path == tag:
            assert json.loads(intent.read_bytes()) == ["first", "peer"]
            shutil.rmtree(tag)
            later = helper.cgroup / "later"
            later.mkdir()
            (later / "cgroup.freeze").write_text("0")
            helper.events(True, False, later)
        write_freezer(path, frozen)
        helper.events(True, frozen, path)

    if vanishes:
        peer = helper.cgroup / "peer"
        peer.mkdir()
        for path in (tag, peer):
            (path / "cgroup.freeze").write_text("0")
            helper.events(True, False, path)
        monkeypatch.setitem(
            groups.hold.__func__.__globals__, "write_freezer", race
        )
        assert groups.freeze(0.1)["frozen"] is True
        assert observed == ["first", "peer", "later"]
        assert json.loads(intent.read_bytes()) == ["later", "peer"]
    else:
        with pytest.raises(CODEC["Failure"]) as error:
            groups.freeze(0.1)
        assert error.value.error["code"] == "freezer_unavailable"


def test_error_reply_respects_frame_limit(helper: Helper) -> None:
    archive = helper.archive("hydrate", [])
    helper.send(
        "hydrate",
        root="main",
        incarnation=INCARNATION,
        revision=1,
        archive=archive,
        path=str(helper.work / ("\\" * 30_000)),
    )
    line = helper.frame()
    assert len(line) <= 65_536
    assert json.loads(line)["error"]["code"] == "limit"
    assert helper.call("state")["roots"] == []


def wait_until(condition: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 5
    while not condition():
        assert time.monotonic() < deadline, (
            "helper did not reach the expected state"
        )
        time.sleep(0.001)


@pytest.mark.parametrize(
    ("at_home", "failure"),
    [
        (True, "freeze_timeout"),
        (False, "freeze_timeout"),
        (False, "freezer_unavailable"),
    ],
)
def test_freeze_rollback_survives_helper_kill(
    helper: Helper, at_home: bool, failure: str
) -> None:
    helper.events(True, False)
    frozen = [helper.cgroup]
    if not at_home:
        (helper.cgroup / "cgroup.freeze").unlink()
        frozen = [helper.cgroup / name for name in ("one", "two")]
        for tag in frozen:
            tag.mkdir()
            (tag / "cgroup.freeze").write_text("0")
            helper.events(True, False, tag)

    helper.send("freeze", timeout_ms=5000)
    wait_until(
        lambda: all(
            (group / "cgroup.freeze").read_text() == "1" for group in frozen
        )
    )
    helper.stop()
    assert helper.child.returncode == -9
    helper.start()

    if failure == "freezer_unavailable":
        unavailable = helper.cgroup / "unavailable"
        unavailable.mkdir()
        helper.events(False, False, unavailable)
    helper.call("freeze", timeout_ms=10, error=failure)
    assert [(group / "cgroup.freeze").read_text() for group in frozen] == [
        "0"
    ] * len(frozen)
    assert helper.call("state")["group"]["frozen"] is False
    assert not (helper.home / "state/freeze.json").exists()


@pytest.mark.parametrize("enumerated", [True, False])
def test_state_and_thaw_preserve_uncertain_freeze_intent(
    helper: Helper, enumerated: bool
) -> None:
    helper.events(True, False)
    (helper.cgroup / "cgroup.freeze").unlink()
    tag = helper.cgroup / "tag"
    tag.mkdir()
    freezer = tag / "cgroup.freeze"
    freezer.write_text("0")
    helper.events(True, False, tag)

    helper.send("freeze", timeout_ms=5000)
    wait_until(lambda: freezer.read_text() == "1")
    helper.events(True, True, tag)
    assert helper.reply()["group"]["frozen"] is True
    journal = helper.home / "state/freeze.json"
    (tag / "cgroup.events").unlink()
    if not enumerated:
        freezer.unlink()
        tag.rmdir()
    assert helper.call("state")["group"]["frozen"] is None
    helper.call("thaw", error="thaw_uncertain")
    if enumerated:
        assert freezer.read_text() == "0"
    else:
        tag.mkdir()
        freezer.write_text("0")
    assert journal.is_file()

    helper.events(True, False, tag)
    assert helper.call("thaw")["group"]["frozen"] is False
    assert not journal.exists()


def test_eof_finishes_freeze_before_queued_serve_reads_state(
    helper: Helper,
) -> None:
    helper.events(True, False)
    freezer = helper.cgroup / "cgroup.freeze"
    helper.send("freeze", timeout_ms=5000)
    wait_until(lambda: freezer.read_text() == "1")
    first = helper.child
    assert first.stdin is not None
    first.stdin.close()
    first.stdin = None

    waiting = helper.work / "waiting-for-lock"
    argv = helper.argv("serve")
    observe_lock = """
import fcntl
import runpy
import sys
from pathlib import Path

waiting = Path(sys.argv.pop(1))
sys.argv = sys.argv[1:]
flock = fcntl.flock

def notify(fd, operation):
    waiting.touch()
    flock(fd, operation)

fcntl.flock = notify
runpy.run_path(sys.argv[0], run_name="__main__")
"""
    command = [*argv[:2], "-c", observe_lock, str(waiting), *argv[2:]]
    with subprocess.Popen(
        command, stdin=subprocess.PIPE, stdout=subprocess.PIPE
    ) as queued:
        try:
            assert queued.stdin is not None and queued.stdout is not None
            queued.stdin.write(b'{"v":1,"op":"state","id":"queued"}\n')
            queued.stdin.flush()
            wait_until(waiting.exists)
            assert not select.select([queued.stdout], [], [], 0.05)[0]

            helper.events(True, True)
            assert helper.reply()["group"]["frozen"] is True
            assert first.wait(timeout=5) == 0
            reply = json.loads(read_frame(queued, bytearray()))
            assert reply["id"] == "queued" and reply["group"]["frozen"] is True
            assert (helper.home / "state/freeze.json").is_file()
        finally:
            queued.communicate(timeout=10)
