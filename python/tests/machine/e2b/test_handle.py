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

import asyncio
import base64
import codecs
import contextlib
import io
import shlex
import sys
from dataclasses import dataclass
from types import SimpleNamespace

import e2b
import httpx
import pytest
from e2b import (
    CommandExitException,
    NotFoundException,
    RateLimitException,
    SandboxException,
    SandboxNotFoundException,
    SandboxNotRunningException,
    TimeoutException,
)

from mirage import RAMVFS, MountMode, Workspace
from mirage.commands.config import Context
from mirage.config import load_config
from mirage.context.session_context import run_as_process
from mirage.execution.process.table import ProcessTable
from mirage.io.types import materialize
from mirage.machine.constants import (
    CGROUP_LINE,
    MOUNT_GUARD,
    PIPE_UNSENT_BYTES,
    PROCESS,
    RUN_PROGRAM_AT,
    encode_output,
    is_run,
    run_argv,
    stop_line,
    wrap_line,
)
from mirage.machine.e2b import E2BConfig, E2BMachine
from mirage.machine.e2b import handle as e2b_handle
from mirage.machine.e2b import timeout as e2b_timeout
from mirage.machine.e2b.constants import (
    BUSY_TIMEOUT_SECONDS,
    IDLE_TIMEOUT_SECONDS,
    PTY_MARK,
    PTY_RAW,
)
from mirage.machine.errors import MachineUnreachableError
from mirage.machine.mounts import kill_line, unmount_line
from mirage.machine.types import MachineOwner, MachinePipe, MachineStart
from mirage.runtime.types import RunAnswer, RunResult
from mirage.types import PathSpec
from tests.fixtures.machine import machine_answer, on


def _line(box: E2BMachine, line: str, stdin: bytes | None, env=None):
    cwd = PathSpec.from_str_path("/workspace")
    ctx = Context(flags={"c": line}, stdin=stdin, env=env, cwd=cwd)
    return machine_answer(box, [], ctx, "line")


async def _dropped(data: bytes) -> None:
    pass


def b64(text: str) -> str:
    """``text`` as the machine's encoder sends it."""
    return base64.b64encode(text.encode()).decode() + "\n"


@dataclass
class FakeResult:
    stdout: str
    stderr: str
    exit_code: int


class FakeHandle:
    def __init__(self, command: str, stdin: bool):
        self.command = command
        self.input = bytearray()
        self.eof = not stdin
        self.disconnected = False
        self.killed = False
        self.waiting = asyncio.Event()
        self.received = asyncio.Event()
        self.closed = asyncio.Event()
        self.input_error = None
        self.wait_error = None
        self.on_stdout = None
        self.on_stderr = None

    async def send_stdin(self, data):
        if self.input_error is not None:
            raise self.input_error
        self.input.extend(data)
        self.received.set()

    async def close_stdin(self):
        self.eof = True
        self.closed.set()

    async def _say(self, stdout: str, stderr: str) -> None:
        """Hand the callbacks what the command printed, as E2B streams it
        ahead of the result that carries it again.

        Args:
            stdout (str): the encoded stdout.
            stderr (str): the encoded stderr.
        """
        if stdout and self.on_stdout is not None:
            await self.on_stdout(stdout)
        if stderr and self.on_stderr is not None:
            await self.on_stderr(stderr)

    async def wait(self):
        self.waiting.set()
        if self.wait_error is not None:
            raise self.wait_error
        if self.command == "sleep":
            await asyncio.Event().wait()
        if self.command == "exit 0":
            await self._say(b64("partial"), b64("boom-err"))
            return FakeResult(b64("partial"), b64("boom-err"), 0)
        if self.command == "exit 3":
            await self._say(b64("partial"), b64("boom-err"))
            raise CommandExitException(
                stderr=b64("boom-err"),
                stdout=b64("partial"),
                exit_code=3,
                error=None,
            )
        if self.command == "head":
            await self.received.wait()
            await self._say(b64(self.input.hex()), "")
            return FakeResult(b64(self.input.hex()), "", 0)
        if not self.eof:
            await self.closed.wait()
        await self._say(b64(self.input.hex()), b64("warn"))
        return FakeResult(b64(self.input.hex()), b64("warn"), 0)

    async def kill(self):
        self.killed = True

    async def disconnect(self):
        self.disconnected = True


class FakeCommands:
    def __init__(self):
        self.calls = []
        self.handles = []
        self.input_error = None
        self.run_error = None
        self.wait_error = None

    async def run(
        self, command, *, background, stdin, on_stdout, on_stderr, timeout
    ):
        assert (background, timeout) == (True, 0)
        word = shlex.split(command)[-1]
        if word == CGROUP_LINE:
            # Asked once before the first program: runs here join no
            # cgroup, and the calls recorded stay the ones a test makes.
            handle = FakeHandle(word, stdin)
            handle.on_stdout = on_stdout
            handle.on_stderr = on_stderr
            return handle
        self.calls.append((command, stdin))
        if self.run_error is not None:
            raise self.run_error
        handle = FakeHandle(word, stdin)
        handle.input_error = self.input_error
        handle.wait_error = self.wait_error
        handle.on_stdout = on_stdout
        handle.on_stderr = on_stderr
        self.handles.append(handle)
        return handle


class FakePtyHandle:
    def __init__(self, pid: int) -> None:
        self.pid = pid
        self.ended = asyncio.Event()
        self.error = None

    async def disconnect(self):
        return None

    async def wait(self):
        await self.ended.wait()
        if self.error is not None:
            raise self.error
        raise CommandExitException(
            stderr="", stdout="", exit_code=-1, error="killed"
        )


class FakePty:
    """E2B's pty API: the shell echoes its line, then the command speaks.
    A send returns once ``room`` is set, as a slow sandbox answers."""

    def __init__(self):
        self.sent: list[bytes] = []
        self.handle = FakePtyHandle(7)
        self.on_data = None
        self.created = None
        self.refuse = False
        # A PTY whose connection went: it answers neither a kill nor its
        # wait.
        self.deaf = False
        self.room = asyncio.Event()
        self.room.set()
        # The sandbox paused: the PTY's connection ended and nothing reaches
        # it. ``joined`` is the pid a connection joined after the pause, and
        # ``gone`` makes the program it looks for missing.
        self.asleep = False
        self.joined = None
        self.gone = False
        # What an input on its way waits for before the pause fails it.
        self.late = None
        # The connection that dropped under an input, which may have landed.
        self.dropped = None

    async def create(self, size, *, on_data, timeout):
        self.created = (size.rows, size.cols, timeout)
        self.on_data = on_data
        return self.handle

    def pause(self):
        self.asleep = True
        self.handle.error = SandboxNotRunningException("paused")
        self.handle.ended.set()

    async def connect(self, pid, *, on_data, timeout):
        if self.gone:
            raise NotFoundException("process not found")
        self.joined = pid
        self.on_data = on_data
        return self.handle

    async def send_stdin(self, pid, data):
        assert pid == self.handle.pid
        if self.late is not None:
            await self.late.wait()
        if self.asleep:
            raise SandboxNotRunningException("paused") from self.dropped
        if self.refuse:
            raise RuntimeError("the machine went away")
        self.sent.append(data)
        if len(self.sent) == 1 and self.joined is None:
            self.on_data(b"$ stty raw -echo\r\n" + PTY_MARK[:3])
            self.on_data(PTY_MARK[3:] + b"\x00sftp")
        await self.room.wait()

    async def kill(self, pid):
        assert pid == self.handle.pid
        if self.deaf:
            await asyncio.Event().wait()
        self.handle.ended.set()
        return True


class FakeListing:
    def __init__(self, found):
        self.found = found

    async def next_items(self):
        await asyncio.sleep(0)
        return self.found


class FakeMachine:
    connected = []
    refusal = None
    last = None
    paused = []
    pause_refusal = None
    created = []
    killed = []
    timeouts = []
    timeout_refusal = None
    kill_refusal = None
    # Raised by create: before it made a sandbox (create_refusal), or
    # after, as an answer lost on its way back (create_lost).
    create_refusal = None
    create_lost = None
    # Every sandbox create made, with its metadata, as E2B lists them.
    made = []
    # How many more times each call ("create", "kill", "pause") fails
    # before it reaches E2B, as a refused connection does.
    unreached = {}

    def __init__(self):
        self.commands = FakeCommands()
        self.pty = FakePty()
        self.sandbox_id = "sb-live"
        self.metadata = {}

    @classmethod
    def _reach(cls, call):
        left = cls.unreached.get(call, 0)
        if left > 0:
            cls.unreached[call] = left - 1
            raise httpx.ConnectError("connection refused")

    @classmethod
    async def create(cls, template, **opts):
        cls._reach("create")
        cls.created.append((template, opts))
        await asyncio.sleep(0)
        if cls.create_refusal is not None:
            raise cls.create_refusal
        made = cls()
        made.sandbox_id = f"sb-new-{len(cls.created)}"
        made.metadata = dict(opts.get("metadata") or {})
        cls.made.append(made)
        if cls.create_lost is not None:
            raise cls.create_lost
        cls.last = made
        return made

    @classmethod
    def list(cls, query=None, **params):
        wanted = (query.metadata or {}) if query is not None else {}
        gone = [sandbox_id for sandbox_id, _ in cls.killed]
        return FakeListing(
            [
                SimpleNamespace(sandbox_id=box.sandbox_id)
                for box in cls.made
                if all(box.metadata.get(k) == v for k, v in wanted.items())
                and box.sandbox_id not in gone
            ]
        )

    @classmethod
    async def kill(cls, sandbox_id, **params):
        cls._reach("kill")
        cls.killed.append((sandbox_id, params))
        await asyncio.sleep(0)
        if cls.kill_refusal is not None:
            raise cls.kill_refusal
        return True

    @classmethod
    async def set_timeout(cls, sandbox_id, timeout, **params):
        cls.timeouts.append((sandbox_id, timeout))
        await asyncio.sleep(0)
        if cls.timeout_refusal is not None:
            raise cls.timeout_refusal

    @classmethod
    async def connect(cls, sandbox_id, **params):
        cls.connected.append((sandbox_id, params))
        await asyncio.sleep(0)
        if cls.refusal is not None:
            raise cls.refusal
        cls.last = cls()
        return cls.last

    @classmethod
    async def pause(cls, sandbox_id, **params):
        cls._reach("pause")
        cls.paused.append((sandbox_id, params))
        await asyncio.sleep(0)
        if cls.pause_refusal is not None:
            raise cls.pause_refusal
        return True


@pytest.fixture(autouse=True)
def fake_sdk(monkeypatch):
    FakeMachine.connected = []
    FakeMachine.refusal = None
    FakeMachine.last = None
    FakeMachine.paused = []
    FakeMachine.pause_refusal = None
    FakeMachine.created = []
    FakeMachine.killed = []
    FakeMachine.timeouts = []
    FakeMachine.timeout_refusal = None
    FakeMachine.kill_refusal = None
    FakeMachine.create_refusal = None
    FakeMachine.create_lost = None
    FakeMachine.made = []
    FakeMachine.unreached = {}
    monkeypatch.setattr(e2b, "AsyncSandbox", FakeMachine)


@pytest.mark.asyncio
async def test_connect_attaches_by_id_with_api_key():
    runtime = E2BMachine(
        "box", config={"sandbox_id": "sb-live", "api_key": "k-123"}
    )
    await runtime.connect()
    assert FakeMachine.connected == [("sb-live", {"api_key": "k-123"})]


class MapMemory:
    """A workspace's memory of the machines Mirage started, and of the
    starts under way, in dicts; ``runs`` answers whether a start's owner
    still runs (None: this process cannot tell, as for a start no process
    owns)."""

    def __init__(self, kept=None, workspace_id="w1", starts=None, runs=None):
        self.kept = dict(kept or {})
        self.starts = dict(starts or {})
        self.workspace_id = workspace_id
        self.runs = runs
        self.me = MachineOwner("host:boot", 4242, 1000.0)

    async def recall(self, name):
        return self.kept.get(name)

    async def remember(self, name, instance):
        self.kept[name] = instance
        self.starts.pop(name, None)

    async def forget(self, name):
        self.kept.pop(name, None)
        self.starts.pop(name, None)

    async def remembered(self):
        return dict(self.kept)

    async def machine_starts(self):
        return dict(self.starts)

    async def start_of(self, name):
        return self.starts.get(name)

    async def begin_start(self, name, start):
        if name in self.kept:
            return None
        return self.starts.setdefault(name, start)

    async def adopt(self, name, tag, instance):
        if name not in self.starts or self.starts[name].tag != tag:
            return self.kept.get(name) == instance
        self.kept[name] = instance
        del self.starts[name]
        return True

    async def release_start(self, name, tag):
        start = self.starts.get(name)
        if start is not None and start.tag == tag:
            self.starts[name] = MachineStart(
                tag, MachineOwner("", 0, 0.0), start.at
            )

    async def end_start(self, name, tag):
        if name in self.starts and self.starts[name].tag == tag:
            del self.starts[name]

    async def owner(self):
        return self.me

    async def owner_runs(self, owner):
        return self.runs if owner.host else None


def _startable(memory, **config):
    machine = E2BMachine("box", config={"api_key": "k", **config})
    machine.bind_memory(memory)
    return machine


def _started(tag):
    return {
        "timeout": BUSY_TIMEOUT_SECONDS,
        "lifecycle": {"on_timeout": "pause", "auto_resume": False},
        "metadata": {
            "mirage_machine": "box",
            "mirage_start": tag,
            "mirage_workspace": "w1",
        },
        "idempotency_key": tag,
        "api_key": "k",
    }


def _tag_of(created):
    return created[1]["metadata"]["mirage_start"]


@pytest.mark.asyncio
async def test_a_sandbox_is_started_from_its_template_and_remembered():
    memory = MapMemory()
    machine = _startable(memory, template="tpl")
    assert (machine.instance, machine.started_by_mirage) == ("box", False)
    await machine.connect()
    tag = _tag_of(FakeMachine.created[0])
    assert FakeMachine.created == [("tpl", _started(tag))]
    assert (machine.instance, machine.started_by_mirage) == ("sb-new-1", True)
    assert (memory.kept, memory.starts) == ({"box": "sb-new-1"}, {})


@pytest.mark.asyncio
async def test_a_start_whose_answer_was_lost_is_found_by_its_tag_next_time():
    # The sandbox was made, but the answer naming it never came back: its
    # start stays kept, and the next build adopts that sandbox by the tag
    # it carries instead of starting a second one.
    memory = MapMemory()
    FakeMachine.create_lost = TimeoutException("answer lost")
    with pytest.raises(TimeoutException):
        await _startable(memory).connect()
    assert (memory.kept, list(memory.starts)) == ({}, ["box"])
    FakeMachine.create_lost = None
    machine = _startable(memory)
    await machine.connect()
    assert len(FakeMachine.created) == 1
    assert (machine.instance, memory.kept) == ("sb-new-1", {"box": "sb-new-1"})
    assert memory.starts == {}


@pytest.mark.asyncio
async def test_a_start_e2b_refused_is_dropped_and_the_next_build_starts_one():
    memory = MapMemory()
    FakeMachine.create_refusal = RateLimitException("slow down")
    with pytest.raises(RateLimitException):
        await _startable(memory).connect()
    assert memory.starts == {}
    FakeMachine.create_refusal = None
    await _startable(memory).connect()
    assert memory.kept == {"box": "sb-new-2"}


@pytest.mark.asyncio
async def test_a_start_a_gateway_failed_is_kept_but_owned_by_no_process(
    monkeypatch,
):
    # A 502 may come after E2B made the sandbox, so the tag stays for the
    # next build to find it by; but this attempt is over, so the start no
    # longer names this live process, and a build after the hold starts
    # its own rather than waiting on it for good.
    memory = MapMemory(runs=True)
    failed = SandboxException("502: bad gateway")
    failed.status_code = 502
    FakeMachine.create_refusal = failed
    with pytest.raises(SandboxException):
        await _startable(memory).connect()
    assert memory.starts["box"].owner == MachineOwner("", 0, 0.0)
    FakeMachine.create_refusal = None
    monkeypatch.setattr(e2b_handle, "MACHINE_START_HOLD_SECONDS", 0)
    await _startable(memory).connect()
    assert (memory.kept, memory.starts) == ({"box": "sb-new-2"}, {})


@pytest.mark.asyncio
async def test_a_start_whose_sandbox_was_killed_unkept_is_ended():
    # The workspace could not keep the sandbox, so it was killed: that
    # start made nothing that lasts, and the same live process starts
    # again at once instead of waiting on itself.
    memory = MapMemory(runs=True)
    remember = memory.remember
    failures = [OSError("record unwritable")]

    async def flaky(name, instance):
        if failures:
            raise failures.pop()
        await remember(name, instance)

    memory.remember = flaky
    with pytest.raises(OSError, match="record unwritable"):
        await _startable(memory).connect()
    assert FakeMachine.killed == [("sb-new-1", {"api_key": "k"})]
    assert memory.starts == {}
    await _startable(memory).connect()
    assert memory.kept == {"box": "sb-new-2"}


def _held(at):
    return MachineStart("other-tag", MachineOwner("elsewhere", 7, 1.0), at)


@pytest.mark.asyncio
async def test_a_start_another_build_has_under_way_is_waited_out(monkeypatch):
    # The other build's sandbox lands while this one waits, and this one
    # connects to it rather than starting its own.
    monkeypatch.setattr(e2b_handle, "MACHINE_START_POLL_SECONDS", 0)
    memory = MapMemory(
        starts={"box": _held(e2b_handle.time.time())}, runs=True
    )
    looks = 0
    start_of = memory.start_of

    async def landing(name):
        nonlocal looks
        looks += 1
        if looks == 3:
            await memory.remember(name, "sb-theirs")
        return await start_of(name)

    memory.start_of = landing
    machine = _startable(memory)
    await machine.connect()
    assert FakeMachine.created == []
    assert (machine.instance, looks) == ("sb-theirs", 3)


@pytest.mark.asyncio
async def test_a_start_whose_owner_went_without_a_sandbox_is_dropped():
    memory = MapMemory(starts={"box": _held(0.0)}, runs=False)
    await _startable(memory).connect()
    assert len(FakeMachine.created) == 1
    assert memory.kept == {"box": "sb-new-1"}


@pytest.mark.asyncio
async def test_a_start_no_build_can_vouch_for_is_dropped_once_its_hold_lapses():
    # Its owner ran on another host, and it was kept longer ago than the
    # hold: this build starts its own.
    memory = MapMemory(starts={"box": _held(0.0)}, runs=None)
    await _startable(memory).connect()
    assert memory.kept == {"box": "sb-new-1"}


@pytest.mark.asyncio
async def test_a_start_whose_owner_runs_too_long_is_refused_not_doubled():
    memory = MapMemory(starts={"box": _held(0.0)}, runs=True)
    with pytest.raises(RuntimeError, match="another build has been starting"):
        await _startable(memory).connect()
    assert FakeMachine.created == []


@pytest.mark.asyncio
async def test_delete_kills_the_sandbox_a_start_under_way_made():
    memory = MapMemory()
    FakeMachine.create_lost = TimeoutException("answer lost")
    with pytest.raises(TimeoutException):
        await _startable(memory).connect()
    await _startable(memory).destroy()
    assert FakeMachine.killed == [("sb-new-1", {"api_key": "k"})]
    assert (memory.kept, memory.starts) == ({}, {})


@pytest.mark.asyncio
async def test_a_config_naming_no_template_starts_from_e2b_base():
    await _startable(MapMemory()).connect()
    assert [template for template, _ in FakeMachine.created] == ["base"]


@pytest.mark.asyncio
async def test_the_remembered_sandbox_is_connected_again_and_resumed():
    machine = _startable(MapMemory({"box": "sb-old"}))
    await machine.connect()
    assert FakeMachine.connected == [
        ("sb-old", {"timeout": BUSY_TIMEOUT_SECONDS, "api_key": "k"})
    ]
    assert (FakeMachine.created, machine.instance) == ([], "sb-old")
    assert machine.started_by_mirage


@pytest.mark.asyncio
async def test_a_remembered_sandbox_that_is_gone_is_started_anew():
    memory = MapMemory({"box": "sb-old"})
    FakeMachine.refusal = SandboxNotFoundException("gone")
    await _startable(memory).connect()
    assert len(FakeMachine.created) == 1
    assert memory.kept == {"box": "sb-new-1"}


@pytest.mark.asyncio
async def test_the_started_sandbox_is_killed_and_forgotten_on_delete():
    memory = MapMemory()
    machine = _startable(memory)
    await machine.connect()
    await machine.destroy()
    assert FakeMachine.killed == [("sb-new-1", {"api_key": "k"})]
    assert (memory.kept, machine.started_by_mirage) == ({}, False)


@pytest.mark.asyncio
async def test_the_remembered_sandbox_is_killed_without_connecting():
    memory = MapMemory({"box": "sb-old"})
    await _startable(memory).destroy()
    assert FakeMachine.killed == [("sb-old", {"api_key": "k"})]
    assert memory.kept == {}


@pytest.mark.asyncio
async def test_a_sandbox_the_config_names_is_never_killed():
    machine = _startable(MapMemory(), sandbox_id="sb-live")
    await machine.connect()
    await machine.destroy()
    assert (FakeMachine.killed, FakeMachine.created) == ([], [])
    assert not machine.started_by_mirage


@pytest.mark.asyncio
async def test_destroying_a_sandbox_the_config_names_releases_its_mounts():
    machine = MountingE2BMachine(
        config={"sandbox_id": "sb-live", "api_key": "k", "mount_type": "ssh"}
    )
    machine.table["/data"] = ("mirage-w1.box-0123abcd-1:/data", "fuse.sshfs")
    machine.bind_memory(MapMemory())
    await machine.destroy()
    assert kill_line("mirage-w1.box-0123abcd-1:/data") in machine.lines
    assert (
        unmount_line("/data", "mirage-w1.box-0123abcd-1:/data")
        in machine.lines
    )
    assert FakeMachine.killed == []


@pytest.mark.asyncio
async def test_the_started_sandbox_is_paused():
    machine = _startable(MapMemory())
    await machine.connect()
    await machine.close()
    await machine.pause()
    assert FakeMachine.paused == [("sb-new-1", {"api_key": "k"})]


@pytest.mark.asyncio
async def test_a_start_that_never_reached_e2b_is_sent_once_more():
    memory = MapMemory()
    FakeMachine.unreached = {"create": 1}
    machine = _startable(memory)
    await machine.connect()
    assert len(FakeMachine.created) == 1
    assert (machine.instance, memory.kept) == ("sb-new-1", {"box": "sb-new-1"})


@pytest.mark.asyncio
async def test_a_kill_that_never_reached_e2b_is_sent_once_more():
    memory = MapMemory({"box": "sb-old"})
    FakeMachine.unreached = {"kill": 1}
    await _startable(memory).destroy()
    assert FakeMachine.killed == [("sb-old", {"api_key": "k"})]
    assert memory.kept == {}


@pytest.mark.asyncio
async def test_a_pause_that_never_reached_e2b_is_sent_once_more():
    machine = _startable(MapMemory())
    await machine.connect()
    await machine.close()
    FakeMachine.unreached = {"pause": 1}
    await machine.pause()
    assert FakeMachine.paused == [("sb-new-1", {"api_key": "k"})]


@pytest.mark.asyncio
async def test_a_kill_that_twice_never_reached_e2b_is_not_sent_a_third_time():
    # Sent once more, never again: the second refusal propagates and the
    # workspace still keeps the sandbox, so a later delete finds it.
    memory = MapMemory({"box": "sb-old"})
    FakeMachine.unreached = {"kill": 2}
    with pytest.raises(httpx.ConnectError):
        await _startable(memory).destroy()
    assert (FakeMachine.unreached, FakeMachine.killed) == ({"kill": 0}, [])
    assert memory.kept == {"box": "sb-old"}


@pytest.mark.asyncio
async def test_a_kill_whose_answer_was_lost_is_not_sent_again():
    # E2B got the kill and may have done it: sending it again could only
    # repeat it, so the lost answer propagates as it came.
    memory = MapMemory({"box": "sb-old"})
    FakeMachine.kill_refusal = TimeoutException("answer lost")
    with pytest.raises(TimeoutException):
        await _startable(memory).destroy()
    assert FakeMachine.killed == [("sb-old", {"api_key": "k"})]


async def _settled():
    for _ in range(5):
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_work_on_a_started_sandbox_sets_its_busy_then_idle_timeout():
    machine = _startable(MapMemory())
    await machine.connect()
    async with machine._idle.at_work():
        await _settled()
        assert FakeMachine.timeouts == [("sb-new-1", BUSY_TIMEOUT_SECONDS)]
    await _settled()
    assert FakeMachine.timeouts == [
        ("sb-new-1", BUSY_TIMEOUT_SECONDS),
        ("sb-new-1", IDLE_TIMEOUT_SECONDS),
    ]


@pytest.mark.asyncio
async def test_nested_and_concurrent_work_sets_the_timeouts_once():
    machine = _startable(MapMemory())
    await machine.connect()

    async def piece():
        async with machine._idle.at_work():
            await asyncio.sleep(0.01)

    async with machine._idle.at_work():
        await asyncio.gather(piece(), piece())
    await _settled()
    assert [t for _, t in FakeMachine.timeouts] == [
        BUSY_TIMEOUT_SECONDS,
        IDLE_TIMEOUT_SECONDS,
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(("configured", "seconds"), [(30, 30), (0.5, 1)])
async def test_the_idle_timeout_comes_from_the_config(configured, seconds):
    machine = _startable(MapMemory(), idle_timeout=configured)
    await machine.connect()
    async with machine._idle.at_work():
        pass
    await _settled()
    assert FakeMachine.timeouts[-1] == ("sb-new-1", seconds)


@pytest.mark.asyncio
async def test_timeouts_asked_while_one_is_sent_collapse_to_the_newest():
    machine = _startable(MapMemory())
    await machine.connect()
    machine._timeout.push(600)
    machine._timeout.push(20)
    machine._timeout.push(30)
    await _settled()
    sent = [seconds for _, seconds in FakeMachine.timeouts]
    assert 20 not in sent
    assert sent[-1] == 30


@pytest.mark.asyncio
async def test_a_sandbox_the_config_names_keeps_its_own_timeout():
    machine = _startable(MapMemory(), sandbox_id="sb-live")
    await machine.connect()
    async with machine._idle.at_work():
        pass
    await _settled()
    assert FakeMachine.timeouts == []


@pytest.mark.asyncio
async def test_long_work_pushes_the_busy_timeout_out_again(monkeypatch):
    monkeypatch.setattr(e2b_timeout, "BUSY_REFRESH_SECONDS", 0.001)
    machine = _startable(MapMemory())
    await machine.connect()

    def busy():
        return [
            t for _, t in FakeMachine.timeouts if t == BUSY_TIMEOUT_SECONDS
        ]

    async with machine._idle.at_work():
        for _ in range(1000):
            if len(busy()) >= 3:
                break
            await asyncio.sleep(0.001)
    sent = len(busy())
    await asyncio.sleep(0.02)
    assert sent >= 3
    assert len(busy()) <= sent + 1
    assert FakeMachine.timeouts[-1] == ("sb-new-1", IDLE_TIMEOUT_SECONDS)


@pytest.mark.asyncio
async def test_work_after_the_idle_timeout_connects_again(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    machine = _startable(MapMemory())
    await machine.ensure_connected()
    async with machine._idle.at_work():
        pass
    await _settled()
    clock[0] += IDLE_TIMEOUT_SECONDS
    before = len(FakeMachine.timeouts)
    async with machine._idle.at_work():
        await machine.ensure_connected()
    await _settled()
    assert FakeMachine.connected == [
        ("sb-new-1", {"timeout": BUSY_TIMEOUT_SECONDS, "api_key": "k"})
    ]
    assert FakeMachine.timeouts[before:] == [
        ("sb-new-1", IDLE_TIMEOUT_SECONDS)
    ]


@pytest.mark.asyncio
async def test_disposable_workspace_runs_without_mount_pipes_after_idle_pause(
    monkeypatch,
):
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    config = load_config(
        {
            "mode": "exec",
            "mounts": {"/": "@e2b", "/workspace": "@e2b"},
            "machines": {
                "e2b": {
                    "provider": "e2b",
                    "template": "tpl",
                    "api_key": "k",
                    "captures": ["native-probe"],
                }
            },
        }
    )
    workspace = Workspace(**config.to_workspace_kwargs())
    try:
        initial_mounts = {mount.prefix for mount in workspace.mounts()}
        assert initial_mounts >= {"/", "/workspace/"}
        first = await workspace.shell(
            "native-probe", cwd="/workspace", machine="e2b"
        )
        assert (first.exit_code, first.stderr) == (0, b"warn")
        started = FakeMachine.last
        await _settled()
        [(template, params)] = FakeMachine.created
        assert template == "tpl"
        assert params["lifecycle"] == {
            "on_timeout": "pause",
            "auto_resume": False,
        }
        assert FakeMachine.timeouts[-1] == ("sb-new-1", IDLE_TIMEOUT_SECONDS)
        assert FakeMachine.connected == []

        clock[0] += IDLE_TIMEOUT_SECONDS
        second = await workspace.shell(
            "native-probe", cwd="/workspace", machine="e2b"
        )
        assert (second.exit_code, second.stderr) == (0, b"warn")
        assert FakeMachine.connected == [
            ("sb-new-1", {"timeout": BUSY_TIMEOUT_SECONDS, "api_key": "k"})
        ]
        assert {mount.prefix for mount in workspace.mounts()} == initial_mounts
        for sandbox in (started, FakeMachine.last):
            assert [handle.command for handle in sandbox.commands.handles] == [
                "native-probe"
            ]
            assert sandbox.pty.created is None
    finally:
        await workspace.close()


@pytest.mark.asyncio
async def test_a_connect_after_the_idle_timeout_resumes_with_no_work(
    monkeypatch,
):
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    machine = _startable(MapMemory())
    await machine.ensure_connected()
    async with machine._idle.at_work():
        pass
    clock[0] += IDLE_TIMEOUT_SECONDS
    await machine.ensure_connected()
    await machine.ensure_connected()
    assert [sid for sid, _ in FakeMachine.connected] == ["sb-new-1"]


@pytest.mark.asyncio
async def test_a_connect_after_the_idle_timeout_waits_for_a_timeout_on_its_way(
    monkeypatch,
):
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    machine = _startable(MapMemory())
    await machine.ensure_connected()
    hold = asyncio.Event()
    sent = FakeMachine.set_timeout

    async def held(sandbox_id, timeout, **params):
        await hold.wait()
        await sent(sandbox_id, timeout, **params)

    async with machine._idle.at_work():
        await _settled()
        monkeypatch.setattr(FakeMachine, "set_timeout", held)
    await _settled()
    clock[0] += IDLE_TIMEOUT_SECONDS
    connecting = asyncio.create_task(machine.ensure_connected())
    await _settled()
    assert FakeMachine.connected == []
    hold.set()
    await connecting
    assert FakeMachine.timeouts[-1] == ("sb-new-1", IDLE_TIMEOUT_SECONDS)
    assert [sid for sid, _ in FakeMachine.connected] == ["sb-new-1"]


async def _idle_pipe(monkeypatch, late=None):
    """A started sandbox that paused with a pipe open, and an input on its
    way there under ``late``."""
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    machine = _startable(MapMemory())
    await machine.ensure_connected()
    pty = FakeMachine.last.pty
    pipe = await machine.open_pipe("exec mirage-fuse")
    async with machine._idle.at_work():
        pass
    await _settled()
    if late is not None:
        pty.late = late
        pipe.writer.write(b"changed a.txt")
        await _settled()
    clock[0] += IDLE_TIMEOUT_SECONDS
    pty.pause()
    return machine, pty, pipe


@pytest.mark.asyncio
@pytest.mark.parametrize("transient_failure", [False, True])
async def test_a_pipe_outlives_a_pause_and_sends_what_it_was_written(
    monkeypatch, transient_failure
):
    machine, pty, pipe = await _idle_pipe(monkeypatch)
    pipe.writer.write(b"changed a.txt")
    await _settled()
    assert len(pty.sent) == 1
    if transient_failure:
        lost = []
        monkeypatch.setattr(machine, "_pipes_lost", lambda: lost.append(True))
        FakeMachine.refusal = httpx.ConnectError("try again")
        with pytest.raises(MachineUnreachableError, match="try again"):
            await machine.ensure_connected()
        assert lost == []
        FakeMachine.refusal = None
    await machine.ensure_connected()
    await _settled()
    woken = FakeMachine.last.pty
    assert woken is not pty
    assert (woken.joined, woken.sent) == (7, [b"changed a.txt"])
    woken.on_data(b"reply")
    assert await pipe.reader.readexactly(10) == b"\x00sftpreply"


@pytest.mark.asyncio
async def test_an_input_that_fails_once_its_pipe_is_joined_again_is_sent_there(
    monkeypatch,
):
    late = asyncio.Event()
    machine, _, _ = await _idle_pipe(monkeypatch, late)
    await machine.ensure_connected()
    late.set()
    await _settled()
    assert FakeMachine.last.pty.sent == [b"changed a.txt"]


@pytest.mark.asyncio
async def test_an_input_that_may_have_landed_ends_its_pipe_instead(
    monkeypatch,
):
    late = asyncio.Event()
    machine, pty, pipe = await _idle_pipe(monkeypatch, late)
    pty.dropped = ConnectionError("dropped")
    await machine.ensure_connected()
    late.set()
    await _settled()
    assert FakeMachine.last.pty.sent == []
    with pytest.raises(SandboxNotRunningException):
        await pipe.reader.read()


@pytest.mark.asyncio
async def test_a_pipe_stopped_while_it_is_joined_again_ends_its_program(
    monkeypatch,
):
    machine, _, pipe = await _idle_pipe(monkeypatch)
    connect = FakePty.connect

    async def stopped_first(self, pid, **kwargs):
        await pipe.stop()
        return await connect(self, pid, **kwargs)

    monkeypatch.setattr(FakePty, "connect", stopped_first)
    await machine.ensure_connected()
    woken = FakeMachine.last.pty
    assert (woken.joined, woken.handle.ended.is_set()) == (7, True)


@pytest.mark.asyncio
async def test_a_pipe_outlives_a_pause_that_beats_the_busy_timeout(
    monkeypatch,
):
    machine = _startable(MapMemory())
    await machine.ensure_connected()
    pty = FakeMachine.last.pty
    pipe = await machine.open_pipe("exec mirage-fuse")
    async with machine._idle.at_work():
        pass
    await _settled()

    async def paused_first(*args, **kwargs):
        pty.pause()
        await _settled()
        raise SandboxNotFoundException("paused")

    monkeypatch.setattr(FakeMachine, "set_timeout", paused_first)
    async with machine._idle.at_work():
        await machine.ensure_connected()
        pipe.writer.write(b"changed a.txt")
        await _settled()
    assert FakeMachine.last.pty.sent == [b"changed a.txt"]


@pytest.mark.asyncio
async def test_a_pipe_whose_program_is_gone_after_a_pause_ends(monkeypatch):
    machine, _, pipe = await _idle_pipe(monkeypatch)
    connect = FakeMachine.connect

    async def reached(*args, **kwargs):
        sandbox = await connect(*args, **kwargs)
        sandbox.pty.gone = True
        return sandbox

    monkeypatch.setattr(FakeMachine, "connect", reached)
    await machine.ensure_connected()
    assert await pipe.reader.read() == b"\x00sftp"


@pytest.mark.asyncio
async def test_work_within_the_idle_timeout_keeps_the_connection(monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(e2b_timeout, "monotonic", lambda: clock[0])
    machine = _startable(MapMemory())
    await machine.ensure_connected()
    async with machine._idle.at_work():
        pass
    clock[0] += IDLE_TIMEOUT_SECONDS / 2
    async with machine._idle.at_work():
        await machine.ensure_connected()
    assert FakeMachine.connected == []


@pytest.mark.parametrize(
    "idle", [0, -1, "10", True, float("inf"), float("nan")]
)
def test_an_idle_timeout_that_is_no_positive_number_is_rejected(idle):
    with pytest.raises((TypeError, ValueError), match="idle_timeout"):
        E2BMachine("box", config={"idle_timeout": idle})


@pytest.mark.parametrize("template", ["", " ", 0])
def test_a_blank_or_non_string_template_is_rejected(template):
    with pytest.raises((TypeError, ValueError), match="template"):
        E2BMachine("box", config={"template": template})


@pytest.mark.asyncio
@pytest.mark.parametrize("data", [None, b"", b"a\nb\n", bytes(range(256))])
async def test_native_stdin_eof_and_command_are_preserved(data, monkeypatch):
    monkeypatch.setattr(
        "mirage.machine.handle.uuid.uuid4",
        lambda: SimpleNamespace(hex="run"),
    )
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    result = await _line(runtime, "wc -l | cat", data, {"E": "1"})
    assert result.exit_code == 0
    assert result.stdout == (data or b"").hex().encode()
    assert result.stderr == b"warn"
    sandbox = FakeMachine.last
    assert sandbox.commands.calls == [
        (
            encode_output(
                wrap_line(
                    run_argv(
                        "run",
                        "run",
                        ("/bin/sh", "-c", "wc -l | cat"),
                        ("bash: /bin/sh: ", "command not found", "bash: "),
                    ),
                    {"E": "1"},
                    "/workspace",
                )
            ),
            data is not None,
        )
    ]
    handle = sandbox.commands.handles[0]
    assert handle.eof and handle.disconnected and not handle.killed


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "input_error",
    [
        None,
        NotFoundException("process exited"),
        SandboxException(
            "Code.INTERNAL: error writing to stdin of process '2815': "
            "write |1: broken pipe"
        ),
        SandboxException(
            "Code.INTERNAL: error writing to stdin: error writing to stdin "
            "of process '2822': write |1: file already closed"
        ),
    ],
)
@pytest.mark.parametrize("exit_code", [0, 3])
async def test_exit_preserves_output_even_when_stdin_loses_exit_race(
    input_error,
    exit_code,
):
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    FakeMachine.last.commands.input_error = input_error
    result = await runtime.exec_line(
        f"exit {exit_code}", b"input", {}, "/workspace"
    )
    assert (result.exit_code, result.stdout, result.stderr) == (
        exit_code,
        b"partial",
        b"boom-err",
    )
    handle = FakeMachine.last.commands.handles[0]
    assert handle.disconnected and not handle.killed


@pytest.mark.asyncio
async def test_a_command_that_exits_ends_the_line_while_its_input_stays_open():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()

    async def open_input():
        yield b"one\n"
        await asyncio.Event().wait()

    result = await asyncio.wait_for(
        runtime.exec_line("head", open_input(), {}, "/workspace"), 5
    )
    assert (result.exit_code, result.stdout) == (0, b"one\n".hex().encode())
    handle = FakeMachine.last.commands.handles[0]
    assert handle.disconnected and not handle.killed


@pytest.mark.asyncio
async def test_parallel_calls_connect_once_and_keep_input_separate():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    payloads = [bytes([i]) * 100 for i in range(6)]
    results = await asyncio.gather(
        *(_line(runtime, "cat", data) for data in payloads)
    )
    assert len(FakeMachine.connected) == 1
    assert [r.stdout for r in results] == [
        data.hex().encode() for data in payloads
    ]
    assert all(h.disconnected for h in FakeMachine.last.commands.handles)


# An untagged run (the stop's own line) that fails is killed and starts
# nothing more.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "input_error",
    [
        RuntimeError("stdin transport failed"),
        SandboxException("Code.INTERNAL: stdin transport failed"),
    ],
)
async def test_input_transport_failure_kills_only_its_command_and_disconnects(
    input_error,
):
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    FakeMachine.last.commands.input_error = input_error
    with pytest.raises(type(input_error), match="stdin transport failed"):
        await runtime._exec_argv(
            ("/bin/sh", "-c", "cat"),
            b"input",
            {},
            "/workspace",
            _dropped,
            _dropped,
        )
    handle = FakeMachine.last.commands.handles[0]
    assert handle.killed and handle.disconnected
    assert len(FakeMachine.last.commands.calls) == 1


# A kill reaches only the shell that encodes the output, so a tagged run
# that fails for a reason other than a cancel is also stopped by its tag.
@pytest.mark.asyncio
async def test_a_tagged_run_that_fails_is_stopped_by_its_tag():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.ensure_connected()
    commands = FakeMachine.last.commands
    commands.input_error = RuntimeError("stdin transport failed")
    with pytest.raises(RuntimeError, match="stdin transport failed"):
        await runtime.exec_line("cat", b"input", {PROCESS: "run"}, "/")
    assert [shlex.split(command)[-1] for command, _ in commands.calls] == [
        "cat",
        stop_line("run", 15),
    ]


# A command's stderr goes to its errors callback as it arrives, once,
# though the result carries it again.
@pytest.mark.asyncio
async def test_streamed_stderr_goes_to_the_errors_callback():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    said: list[bytes] = []

    async def errors(chunk: bytes) -> None:
        said.append(chunk)

    result = await runtime._exec_argv(
        ("/bin/sh", "-c", "cat"), b"in", {}, "/workspace", _dropped, errors
    )
    assert (said, result.exit_code) == ([b"warn"], 0)


# A kill reaches only the encoding shell, so a line run with no tag of its
# caller's gets its own and a cancelled one is stopped by it.
@pytest.mark.asyncio
async def test_a_cancelled_line_is_killed_and_stopped_by_its_own_tag(
    monkeypatch,
):
    monkeypatch.setattr(
        "mirage.machine.e2b.handle.uuid.uuid4",
        lambda: SimpleNamespace(hex="line"),
    )
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.ensure_connected()
    commands = FakeMachine.last.commands
    task = asyncio.create_task(
        runtime.exec_line("sleep", None, {}, "/workspace")
    )
    await asyncio.sleep(0)
    handle = commands.handles[0]
    await handle.waiting.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert handle.killed and handle.disconnected
    assert [shlex.split(command)[-1] for command, _ in commands.calls] == [
        "sleep",
        stop_line("line", 15),
    ]


async def _hang(_handle: FakeHandle) -> None:
    await asyncio.Event().wait()


@pytest.mark.asyncio
async def test_a_stop_that_times_out_starts_no_other_stop(monkeypatch):
    monkeypatch.setattr(FakeHandle, "wait", _hang)
    monkeypatch.setattr(
        "mirage.machine.handle.MACHINE_STOP_WAIT_SECONDS", 0.01
    )
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.ensure_connected()
    async with asyncio.timeout(2):
        assert await runtime.stop("t", 15) is False
    assert [
        shlex.split(command)[-1]
        for command, _ in FakeMachine.last.commands.calls
    ] == [stop_line("t", 15)]


# A kill that names a gentler signal leaves a run's tagged command to the
# stop, which sends it that signal first; an untagged one (mount setup, a
# direct exec) has no stop behind it and is killed. Either way the runtime
# runs nothing more: a cancelled run is the caller's to stop.
@pytest.mark.asyncio
@pytest.mark.parametrize("env,killed", [({PROCESS: "run"}, False), ({}, True)])
async def test_a_term_kill_leaves_only_a_tagged_command_to_the_stop(
    env, killed
):
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()

    async def run() -> int:
        result = await runtime._exec_argv(
            ("/bin/sh", "-c", "sleep"),
            None,
            env,
            "/workspace",
            _dropped,
            _dropped,
        )
        return result.exit_code

    runner = ProcessTable(bind=run_as_process).start(
        session_id="s",
        command="sleep",
        cwd=PathSpec.from_str_path("/"),
        run=run,
    )
    await asyncio.sleep(0)
    handle = FakeMachine.last.commands.handles[0]
    await handle.waiting.wait()
    assert runner.terminate(15)
    await runner.join()
    assert (handle.killed, handle.disconnected) == (killed, True)
    assert len(FakeMachine.last.commands.calls) == 1


@pytest.mark.asyncio
async def test_missing_sdk_fails_with_install_hint(monkeypatch):
    monkeypatch.setitem(sys.modules, "e2b", None)
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    with pytest.raises(ImportError, match=r"mirage-ai\[e2b\]"):
        await runtime.connect()


@pytest.mark.parametrize("value", ["", " \t\n", 0, 1, False, [], {}])
def test_invalid_sandbox_id_is_rejected_before_connecting(value):
    with pytest.raises(ValueError, match="nonblank sandbox_id"):
        E2BConfig(sandbox_id=value)
    with pytest.raises(ValueError, match="nonblank sandbox_id"):
        E2BMachine("box", config={"sandbox_id": value})
    assert FakeMachine.connected == []


FIX = "create a new sandbox and set the machine's sandbox_id to it"
DELETED = (
    "sandbox sb-live is not running: it was killed, reached its timeout or "
    f"never existed; {FIX}"
)
ENDED = (
    "sandbox sb-live is not running: it was killed or reached its timeout; "
    f"{FIX}"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "refusal, said",
    [
        (SandboxNotFoundException("Sandbox sb-live not found"), DELETED),
        (SandboxNotRunningException("was not found"), ENDED),
    ],
)
async def test_a_sandbox_gone_at_connect_says_how_to_replace_it(refusal, said):
    FakeMachine.refusal = refusal
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    with pytest.raises(RuntimeError) as raised:
        await runtime.connect()
    assert str(raised.value) == said
    FakeMachine.refusal = None
    assert (await _line(runtime, "cat", None)).exit_code == 0
    assert len(FakeMachine.connected) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "where, error, said",
    [
        ("run_error", SandboxNotRunningException("was not found"), ENDED),
        ("wait_error", SandboxNotRunningException("was not found"), ENDED),
        (
            "input_error",
            SandboxNotFoundException("Sandbox sb-live not found"),
            DELETED,
        ),
    ],
)
async def test_a_sandbox_gone_mid_run_loses_the_connection_and_connects_again(
    where, error, said
):
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.ensure_connected()
    gone = FakeMachine.last.commands
    setattr(gone, where, error)
    result = await asyncio.wait_for(_line(runtime, "cat", b"\x01"), 5)
    assert (result.exit_code, result.stderr) == (
        129,
        (
            f"e2b: {said}\nbash: lost the connection to e2b:box; it may "
            "still be running there\n"
        ).encode(),
    )
    assert len(gone.calls) == 1
    assert not any(h.killed for h in gone.handles)
    after = await _line(runtime, "cat", b"\x01")
    assert (after.exit_code, after.stdout) == (0, b"01")
    assert len(FakeMachine.connected) == 2


def test_mount_type_is_one_of_ssh_fuse_both():
    with pytest.raises(ValueError, match="e2b mount_type must be one of"):
        E2BMachine("box", config={"sandbox_id": "sb", "mount_type": "nfs"})
    E2BMachine("box", config={"sandbox_id": "sb", "mount_type": "both"})


@pytest.mark.asyncio
async def test_a_pipe_is_a_raw_pty_past_the_shells_own_output():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    pty = FakeMachine.last.pty
    pipe = await runtime.open_pipe("exec sshfs x y")
    assert pty.created == (24, 80, 0)
    assert pty.sent == [f"{PTY_RAW}exec sshfs x y\n".encode()]
    assert await pipe.reader.readexactly(5) == b"\x00sftp"
    for part in (b"a", b"\x00", b"c"):
        pipe.writer.write(part)
    for _ in range(3):
        await asyncio.sleep(0)
    assert pty.sent[1:] == [b"a\x00c"]
    await pipe.stop()
    assert pty.handle.ended.is_set()
    assert pipe.reader.at_eof()


@pytest.mark.asyncio
async def test_a_stop_the_pty_never_answers_still_ends_the_reader():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    pty = FakeMachine.last.pty
    pipe = await runtime.open_pipe("exec sshfs x y")
    assert await pipe.reader.readexactly(5) == b"\x00sftp"
    pty.deaf = True
    stopping = asyncio.create_task(pipe.stop())
    assert await pipe.reader.read() == b""
    stopping.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await stopping


@pytest.mark.asyncio
async def test_a_pipe_holding_more_unsent_than_it_lets_wait_drains_as_it_sends():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    pty = FakeMachine.last.pty
    pipe = await runtime.open_pipe("exec sshfs x y")
    assert await pipe.reader.readexactly(5) == b"\x00sftp"
    pty.room.clear()
    pipe.writer.write(b"a")
    await asyncio.wait_for(pipe.writer.drain(), 1)
    while len(pty.sent) < 2:
        await asyncio.sleep(0)
    pipe.writer.write(bytes(PIPE_UNSENT_BYTES))
    draining = asyncio.create_task(pipe.writer.drain())
    for _ in range(5):
        await asyncio.sleep(0)
    assert not draining.done()
    assert pty.sent[1:] == [b"a"]
    pty.room.set()
    await asyncio.wait_for(draining, 1)
    await pipe.stop()


@pytest.mark.asyncio
async def test_a_pty_the_sandbox_took_with_it_ends_the_pipe_quietly():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    pty = FakeMachine.last.pty
    pipe = await runtime.open_pipe("exec sshfs x y")
    pty.handle.error = SandboxNotRunningException("was not found")
    pty.handle.ended.set()
    await pipe.stop()
    assert await pipe.reader.read() == b"\x00sftp"


@pytest.mark.asyncio
async def test_a_reply_that_cannot_be_sent_ends_the_pipe_with_its_error():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    pty = FakeMachine.last.pty
    pipe = await runtime.open_pipe("exec sshfs x y")
    assert await pipe.reader.readexactly(5) == b"\x00sftp"
    pty.refuse = True
    pipe.writer.write(b"reply")
    with pytest.raises(RuntimeError, match="the machine went away"):
        await asyncio.wait_for(pipe.reader.read(1), 1)
    assert pty.handle.ended.is_set()


@pytest.mark.asyncio
async def test_a_pty_whose_command_cannot_be_sent_is_killed():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    pty = FakeMachine.last.pty
    pty.refuse = True
    with pytest.raises(RuntimeError, match="the machine went away"):
        await runtime.open_pipe("exec sshfs x y")
    assert pty.handle.ended.is_set()


class MountingE2BMachine(E2BMachine):
    """A sandbox that answers its mount table, takes sshfs pipes and
    records the lines it runs."""

    def __init__(self, captures=None, name="box", **options):
        super().__init__(name, **options)
        self.captures = captures
        self.table: dict[str, tuple[str, str]] = {}
        self.lines: list[str] = []
        self.pipes: list[str] = []

    async def _exec_argv(self, argv, stdin, env, cwd, output, errors):
        if is_run(argv):
            argv = argv[RUN_PROGRAM_AT:]
        if argv[2:3] == (MOUNT_GUARD,):
            argv = argv[argv.index("--", 5) + 1 :]
        line = argv[2] if argv[:2] == ("/bin/sh", "-c") else shlex.join(argv)
        data = await materialize(stdin) if stdin is not None else None
        done = await self.exec_line(line, data, env, cwd)
        if done.stdout:
            await output(done.stdout)
        return RunResult(exit_code=done.exit_code)

    async def exec_line(self, line, stdin, env, cwd) -> RunAnswer:
        self.lines.append(line)
        rows = "".join(
            f"{source} {p} {t} rw 0 0\n"
            for p, (source, t) in self.table.items()
        )
        stdout = (
            rows
            if line == "cat /proc/mounts"
            else "/home/user/.mirage"
            if line.startswith("d=$(PATH=")
            else ""
        )
        return RunAnswer(0, stdout.encode())

    async def open_pipe(self, command):
        words = shlex.split(command)
        at = words.index("exec")
        source, prefix = words[at + 5 : at + 7]
        self.table[prefix] = (source, "fuse.sshfs")
        self.pipes.append(prefix)
        requests = asyncio.StreamReader()

        async def stop() -> None:
            requests.feed_eof()

        return MachinePipe(requests, io.BytesIO(), stop)


RESTRICTIONS = [
    {"paths": {"hide": ["/data/secret"]}},
    {"mounts": {"/data": "r"}},
]


def restricted(runtime, profile):
    return Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"agent": profile},
        **on(runtime),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("profile", RESTRICTIONS)
async def test_a_session_restriction_refuses_a_line_with_no_mount_type(
    profile,
):
    runtime = MountingE2BMachine(config={"sandbox_id": "sb-live"})
    ws = restricted(runtime, profile)
    agent = await ws.session("agent", profile="agent")
    result = await agent.shell("tool run")
    assert (result.exit_code, result.stderr) == (
        126,
        b"e2b: Permission denied\n",
    )
    assert FakeMachine.connected == []
    assert (await (await ws.session("other")).shell("tool run")).exit_code == 0
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("profile", RESTRICTIONS)
async def test_a_session_restriction_refuses_a_line_on_own_mounts(profile):
    runtime = MountingE2BMachine(
        config={"sandbox_id": "sb-live", "mount_type": "own"}
    )
    ws = restricted(runtime, profile)
    agent = await ws.session("agent", profile="agent")
    result = await agent.shell("tool run")
    assert (result.exit_code, result.stderr) == (
        126,
        b"e2b: Permission denied\n",
    )
    assert "tool run" not in runtime.lines
    await ws.close()


@pytest.mark.asyncio
async def test_a_lost_sandbox_has_its_mounts_read_again():
    runtime = MountingE2BMachine(
        config={"sandbox_id": "sb-live", "mount_type": "ssh"}
    )
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC, **on(runtime))
    assert (await ws.shell("tool run")).exit_code == 0
    assert runtime._lost(SandboxNotRunningException("was not found"))
    runtime.table.clear()
    assert (await ws.shell("tool run")).exit_code == 0
    assert runtime.pipes == ["/data", "/data"]
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("profile", RESTRICTIONS)
async def test_ssh_mounts_serve_a_restricted_session_its_files(profile):
    runtime = MountingE2BMachine(
        config={"sandbox_id": "sb-live", "mount_type": "ssh"}
    )
    ws = restricted(runtime, profile)
    agent = await ws.session("agent", profile="agent")
    result = await agent.shell("tool run")
    assert result.exit_code == 0
    assert [kind for _, kind in runtime.table.values()] == ["fuse.sshfs"]
    assert list(runtime.table) == ["/data"]
    assert "tool run" in runtime.lines
    await ws.close()


class ShellHandle:
    """E2B's command handle over a local sh, its output decoded as the
    SDK decodes it (UTF-8, errors replaced) and read in small slices."""

    def __init__(self, process, on_stdout, on_stderr):
        self.process = process
        self.chunks = {"out": [], "err": []}
        self.pumps = asyncio.gather(
            self._pump(process.stdout, on_stdout, self.chunks["out"]),
            self._pump(process.stderr, on_stderr, self.chunks["err"]),
        )

    async def _pump(self, stream, callback, chunks):
        decoder = codecs.getincrementaldecoder("utf-8")(errors="replace")
        while True:
            data = await stream.read(7)
            text = decoder.decode(data, final=not data)
            if text:
                chunks.append(text)
                if callback is not None:
                    await callback(text)
            if not data:
                return

    async def send_stdin(self, data):
        self.process.stdin.write(data)
        await self.process.stdin.drain()

    async def close_stdin(self):
        self.process.stdin.close()

    async def wait(self):
        await self.pumps
        code = await self.process.wait()
        stdout = "".join(self.chunks["out"])
        stderr = "".join(self.chunks["err"])
        if code:
            raise CommandExitException(
                stdout=stdout, stderr=stderr, exit_code=code, error=None
            )
        return FakeResult(stdout, stderr, code)

    async def kill(self):
        self.process.kill()

    async def disconnect(self):
        pass


class ShellCommands:
    async def run(
        self, command, *, background, stdin, on_stdout, on_stderr, timeout
    ):
        process = await asyncio.create_subprocess_exec(
            "/bin/sh",
            "-c",
            command,
            stdin=asyncio.subprocess.PIPE
            if stdin
            else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        return ShellHandle(process, on_stdout, on_stderr)


BYTES_LINE = (
    "printf 'a\\377\\000b\\r\\n\\303'; printf 'e\\376\\000\\r\\n' >&2; exit 5"
)


# Program output is bytes: invalid UTF-8, NUL and CRLF reach the host
# unchanged on stdout and stderr, streamed or kept whole for one of
# Mirage's own lines, with the program's status.
@pytest.mark.asyncio
@pytest.mark.parametrize("streamed", [False, True])
async def test_arbitrary_output_bytes_and_the_exit_code_come_back_exactly(
    streamed,
):
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    FakeMachine.last.commands = ShellCommands()
    said = {"out": bytearray(), "err": bytearray()}

    async def output(chunk: bytes) -> None:
        said["out"] += chunk

    async def errors(chunk: bytes) -> None:
        said["err"] += chunk

    if streamed:
        result = await runtime._exec_argv(
            ("/bin/sh", "-c", BYTES_LINE), None, {}, "/", output, errors
        )
        answer = RunAnswer(
            result.exit_code, bytes(said["out"]), bytes(said["err"])
        )
    else:
        answer = await runtime.exec_line(BYTES_LINE, None, {}, "/")
    assert answer == RunAnswer(5, b"a\xff\x00b\r\n\xc3", b"e\xfe\x00\r\n")


# A program's output reaches the host while it still runs: here it waits
# for input that is only sent once its first line has arrived.
@pytest.mark.asyncio
async def test_output_streams_while_the_program_runs():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    FakeMachine.last.commands = ShellCommands()
    said = bytearray()
    first = asyncio.Event()

    async def output(chunk: bytes) -> None:
        said.extend(chunk)
        if b"one\n" in said:
            first.set()

    async def reply():
        await first.wait()
        yield b"two\n"

    result = await asyncio.wait_for(
        runtime._exec_argv(
            ("/bin/sh", "-c", "echo one; head -n 1"),
            reply(),
            {},
            "/",
            output,
            _dropped,
        ),
        10,
    )
    assert (result.exit_code, bytes(said)) == (0, b"one\ntwo\n")


class TailCommands:
    """A command that streams a line, then a tail with no newline, on
    stdout and on stderr."""

    async def run(
        self, command, *, background, stdin, on_stdout, on_stderr, timeout
    ):
        handle = FakeHandle(command, stdin)
        await on_stdout(b64("a")[:3])
        await on_stdout(b64("a")[3:] + "mirage: tail")
        await on_stderr(b64("b")[:3])
        await on_stderr(b64("b")[3:] + "mirage: etail")
        return handle


# Streamed text decodes a whole line at a time; what is left when the
# stream ends without a newline still comes out, once.
@pytest.mark.asyncio
async def test_a_streamed_tail_without_a_newline_still_comes_out():
    runtime = E2BMachine("box", config={"sandbox_id": "sb-live"})
    await runtime.connect()
    FakeMachine.last.commands = TailCommands()
    said: dict[str, list[bytes]] = {"out": [], "err": []}

    async def output(chunk: bytes) -> None:
        said["out"].append(chunk)

    async def errors(chunk: bytes) -> None:
        said["err"].append(chunk)

    result = await runtime._exec_argv(
        ("/bin/sh", "-c", "x"), None, {}, "/", output, errors
    )
    assert (result.exit_code, said) == (
        0,
        {"out": [b"a", b"mirage: tail\n"], "err": [b"b", b"mirage: etail\n"]},
    )


async def _reached(**config) -> E2BMachine:
    machine = E2BMachine(
        "box", config={"sandbox_id": "sb-live", "api_key": "k-123", **config}
    )
    await machine.connect()
    await machine.close()
    return machine


@pytest.mark.asyncio
async def test_pause_pauses_the_sandbox_it_reached_whatever_on_pause_says():
    await (await _reached()).pause()
    assert FakeMachine.paused == [("sb-live", {"api_key": "k-123"})]


def _asks(**config) -> bool:
    return E2BMachine(
        "box", config={"sandbox_id": "sb", **config}
    ).config_asks_to_pause()


def test_only_on_pause_pause_asks_the_workspace_to_pause_it():
    assert (_asks(on_pause="pause"), _asks()) == (True, False)


@pytest.mark.asyncio
async def test_pause_leaves_alone_a_sandbox_it_never_reached():
    machine = E2BMachine(
        "box", config={"sandbox_id": "sb-live", "on_pause": "pause"}
    )
    await machine.pause()
    assert FakeMachine.paused == []


@pytest.mark.asyncio
async def test_pause_leaves_alone_a_sandbox_its_connect_never_reached():
    machine = E2BMachine(
        "box", config={"sandbox_id": "sb-live", "on_pause": "pause"}
    )
    FakeMachine.refusal = RuntimeError("refused")
    with pytest.raises(RuntimeError, match="refused"):
        await machine.connect()
    await machine.pause()
    assert FakeMachine.paused == []


@pytest.mark.asyncio
async def test_pause_leaves_alone_a_sandbox_only_an_earlier_workspace_reached():
    machine = await _reached(on_pause="pause")
    await machine.close()
    await machine.pause()
    assert FakeMachine.paused == []


@pytest.mark.asyncio
async def test_pause_pauses_a_sandbox_a_connect_under_way_at_close_reached():
    machine = E2BMachine(
        "box", config={"sandbox_id": "sb-live", "on_pause": "pause"}
    )
    connecting = asyncio.ensure_future(machine.ensure_connected())
    await asyncio.sleep(0)
    await machine.close()
    await connecting
    await machine.pause()
    assert FakeMachine.paused == [("sb-live", {})]


def test_on_pause_takes_only_pause():
    with pytest.raises(ValueError, match="e2b on_pause must be one of pause"):
        E2BMachine("box", config={"sandbox_id": "sb", "on_pause": "stop"})


@pytest.mark.asyncio
async def test_a_sandbox_already_gone_counts_as_paused():
    machine = await _reached(on_pause="pause")
    FakeMachine.pause_refusal = SandboxNotFoundException("gone")
    await machine.pause()


@pytest.mark.asyncio
async def test_any_other_pause_failure_is_raised():
    machine = await _reached(on_pause="pause")
    FakeMachine.pause_refusal = RuntimeError("node busy")
    with pytest.raises(RuntimeError, match="node busy"):
        await machine.pause()


@pytest.mark.asyncio
async def test_a_started_sandbox_the_workspace_cannot_keep_is_killed():
    memory = MapMemory()

    async def refuse(name, instance):
        raise RuntimeError("store down")

    memory.remember = refuse
    machine = _startable(memory)
    with pytest.raises(RuntimeError, match="store down"):
        await machine.connect()
    assert FakeMachine.killed == [("sb-new-1", {"api_key": "k"})]
    assert (machine.instance, machine.started_by_mirage) == ("box", False)


@pytest.mark.asyncio
async def test_a_sandbox_started_inside_work_is_timed_from_that_work_on():
    machine = _startable(MapMemory())
    async with machine._idle.at_work():
        await machine.ensure_connected()
    await _settled()
    async with machine._idle.at_work():
        pass
    await _settled()
    assert [seconds for _, seconds in FakeMachine.timeouts] == [
        IDLE_TIMEOUT_SECONDS,
        BUSY_TIMEOUT_SECONDS,
        IDLE_TIMEOUT_SECONDS,
    ]


@pytest.mark.asyncio
async def test_a_fresh_build_times_the_remembered_sandbox_its_first_program_reaches():
    machine = _startable(MapMemory({"box": "sb-old"}))
    async with machine._idle.at_work():
        await machine.ensure_connected()
    await _settled()
    assert FakeMachine.timeouts == [("sb-old", IDLE_TIMEOUT_SECONDS)]


@pytest.mark.asyncio
async def test_work_out_of_idle_waits_for_its_busy_timeout():
    machine = _startable(MapMemory())
    await machine.ensure_connected()
    async with machine._idle.at_work():
        pass
    await _settled()
    sent = len(FakeMachine.timeouts)
    async with machine._idle.at_work():
        assert FakeMachine.timeouts[sent:] == [
            ("sb-new-1", BUSY_TIMEOUT_SECONDS)
        ]
        await machine.ensure_connected()
    assert FakeMachine.connected == []


@pytest.mark.asyncio
async def test_every_piece_of_work_out_of_idle_waits_for_the_busy_timeout():
    machine = _startable(MapMemory())
    await machine.ensure_connected()
    async with machine._idle.at_work():
        pass
    await _settled()
    sent = len(FakeMachine.timeouts)
    seen = []

    async def piece():
        async with machine._idle.at_work():
            seen.append(len(FakeMachine.timeouts) - sent)

    await asyncio.gather(piece(), piece())
    assert seen == [1, 1]


@pytest.mark.asyncio
async def test_work_out_of_idle_connects_again_when_its_busy_timeout_misses():
    machine = _startable(MapMemory())
    await machine.ensure_connected()
    async with machine._idle.at_work():
        pass
    await _settled()
    FakeMachine.timeout_refusal = SandboxNotFoundException("paused")
    async with machine._idle.at_work():
        await machine.ensure_connected()
    assert FakeMachine.connected == [
        ("sb-new-1", {"timeout": BUSY_TIMEOUT_SECONDS, "api_key": "k"})
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("then", ["connect", "close"])
async def test_a_sandbox_started_before_the_workspace_had_memory_is_kept(then):
    # A config's discovery connects the machine before the workspace
    # exists; the workspace's memory keeps that sandbox once it has it.
    machine = E2BMachine("box", config={"api_key": "k"})
    await machine.connect()
    memory = MapMemory()
    machine.bind_memory(memory)
    assert memory.kept == {}
    await (machine.connect() if then == "connect" else machine.close())
    assert memory.kept == {"box": "sb-new-1"}
    again = _startable(memory)
    await again.connect()
    assert (len(FakeMachine.created), again.instance) == (1, "sb-new-1")


@pytest.mark.asyncio
async def test_a_sandbox_neither_kept_nor_killed_is_saved_at_the_next_connect():
    memory = MapMemory()

    async def refuse(name, instance):
        raise RuntimeError("store down")

    remember = memory.remember
    memory.remember = refuse
    FakeMachine.kill_refusal = RuntimeError("kill refused")
    machine = _startable(memory)
    with pytest.raises(RuntimeError, match="store down"):
        await machine.connect()
    assert (machine.instance, machine.started_by_mirage) == ("sb-new-1", True)
    memory.remember = remember
    FakeMachine.kill_refusal = None
    await machine.connect()
    assert (len(FakeMachine.created), memory.kept) == (1, {"box": "sb-new-1"})
    await machine.destroy()
    assert [sid for sid, _ in FakeMachine.killed] == ["sb-new-1", "sb-new-1"]
