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
import json
import os
import subprocess
from types import SimpleNamespace

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.commands.config import Context
from mirage.execution.machine.types import FindingState
from mirage.machine.constants import (
    CGROUP_LINE,
    CHECK_MARK,
    ENV_PRELUDE,
    EXEC_PRELUDE,
    env_input,
    run_argv,
    run_done_mark,
    run_exit_mark,
)
from mirage.machine.microsandbox import MicrosandboxMachine
from mirage.machine.microsandbox.constants import EMPTY_INPUT, own_session
from mirage.machine.registry import build_machine
from mirage.runtime.types import RunResult
from mirage.types import PathSpec
from tests.fixtures.machine import machine_answer


# A run's program leads a session of its own, and still gets its words
# unchanged and says how it ended.
def test_a_program_in_a_session_of_its_own_runs_as_given():
    program = ("sh", "-c", 'printf "%s|" "$@"; exit 4', "sh", "a b", "")
    done = subprocess.run(
        own_session(run_argv("t", "n1", program)),
        capture_output=True,
        check=False,
    )
    assert (done.returncode, done.stdout) == (
        4,
        b"a b||" + run_done_mark("n1") + b"4\n",
    )
    assert done.stderr.endswith(run_exit_mark("n1") + b"4\n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "message"),
    [
        (b'{"status":"Stopped"}', "not running"),
        (b'{"status":"Crashed"}', "not running"),
        (b'{"status":"Draining"}', "not running"),
        (b'{"status":"Starting"}', "not running"),
        (b'{"status":"Created"}', "not running"),
        (b'{"status":"unknown"}', "not running"),
        (b"{}", "unreadable json"),
        (b"null", "unreadable json"),
        (b"[]", "unreadable json"),
        (b"not json", "unreadable json"),
    ],
)
async def test_refuses_unusable_status_before_exec(
    monkeypatch, status, message
):
    # A guest that is not running, or whose status cannot be read, ran
    # nothing: the run ends 126 and says so, as any machine not reached.
    calls = []

    async def invoke(executable, hint, args, stdin, output, errors, **_):
        calls.append(args)
        await output(status)
        return RunResult(exit_code=0)

    monkeypatch.setattr("mirage.machine.transport.run_program", invoke)
    runtime = build_machine(
        "box", {"provider": "microsandbox", **{"sandbox": "box"}}
    )
    answer = await machine_answer(
        runtime,
        [],
        Context(
            flags={"c": "touch /must-not-exist"},
            cwd=PathSpec.from_str_path("/"),
        ),
        kind="line",
    )
    said = answer.stderr.decode()
    assert answer.exit_code == 126
    assert "could not reach microsandbox:box, so it did not run" in said
    assert message in said
    # The cgroup probe asks first, and is refused as the run is.
    assert calls == [["status", "box", "--format", "json"]] * 2


async def _missing_sandbox(executable, hint, args, stdin, output, errors, **_):
    await errors(b"sandbox not found")
    return RunResult(exit_code=1)


@pytest.mark.asyncio
async def test_status_failure_preserves_cli_error(monkeypatch):
    monkeypatch.setattr(
        "mirage.machine.transport.run_program",
        _missing_sandbox,
    )
    with pytest.raises(RuntimeError, match="sandbox not found"):
        await MicrosandboxMachine(
            "box", config={"sandbox": "missing"}
        ).connect()


# The doctor asks the guest's state, which asking never changes: a
# paused guest is left paused, one not running says how to start it, and
# a running one gets the doctor's line.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "state", "execs"),
    [
        (b'{"status":"Paused"}', FindingState.NOT_CHECKED, 0),
        (b'{"status":"Stopped"}', FindingState.FAILED, 0),
        (b'{"status":"Running"}', FindingState.OK, 1),
    ],
)
async def test_the_doctor_reads_the_guest_state_and_resumes_none(
    monkeypatch, status, state, execs
):
    calls = []

    async def invoke(executable, hint, args, stdin, output, errors, **_):
        calls.append(args)
        await output(status if args[0] == "status" else b"D cgroup ro\n")
        return RunResult(exit_code=0)

    monkeypatch.setattr("mirage.machine.transport.run_program", invoke)
    found = await MicrosandboxMachine(
        "box", config={"sandbox": "box"}
    ).doctor()
    assert (found[0].check, found[0].state) == ("reachable", state)
    assert not any(args[0] == "resume" for args in calls)
    assert sum(args[0] == "exec" for args in calls) == execs


@pytest.mark.asyncio
@pytest.mark.parametrize("state", ["Running", "Paused", "Stopped"])
async def test_machine_listing_checks_only_a_running_guest(monkeypatch, state):
    calls = []

    async def invoke(executable, hint, args, stdin, output, errors, **_):
        calls.append(args[0])
        if args[0] == "status":
            await output(json.dumps({"status": state}).encode())
        elif args[0] == "exec":
            await output(CHECK_MARK.encode() + b"\n")
        return RunResult(exit_code=0)

    monkeypatch.setattr("mirage.machine.transport.run_program", invoke)
    machine = MicrosandboxMachine("box", config={"sandbox": "box"})
    ws = Workspace({"/": RAMVFS()}, machines={"box": machine})
    try:
        result = (await ws.machines(machine.machine))[0]
        assert result.state.value == (
            "managed" if state == "Running" else "unreachable"
        )
        assert calls == (
            ["status", "exec"] if state == "Running" else ["status"]
        )
    finally:
        await ws.close()


# A guest paused after the doctor read it running stays paused: the
# doctor's line refuses to resume it, and a run after still does.
@pytest.mark.asyncio
async def test_the_doctor_leaves_a_guest_paused_meanwhile_paused(monkeypatch):
    calls = []
    states = [b'{"status":"Running"}']

    async def invoke(executable, hint, args, stdin, output, errors, **_):
        calls.append(args[0])
        if args[0] == "status":
            await output(states.pop(0) if states else b'{"status":"Paused"}')
        return RunResult(exit_code=0)

    monkeypatch.setattr("mirage.machine.transport.run_program", invoke)
    machine = MicrosandboxMachine("box", config={"sandbox": "box"})
    found = await machine.doctor()
    assert (found[0].check, found[0].state) == (
        "reachable",
        FindingState.FAILED,
    )
    assert "sandbox box is paused; reaching it would resume it" in (
        found[0].detail
    )
    assert calls == ["status", "status"]
    await machine.connect()
    assert calls == ["status", "status", "status", "resume"]


SANDBOX = os.environ.get("MIRAGE_INTEG_MICROSANDBOX_SANDBOX")


async def _piped():
    yield b"input"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("stdin", "stream"),
    [
        (b"input", []),
        (b"", []),
        (_piped(), []),
        (None, ["--stream", "--no-stdin"]),
    ],
)
async def test_process_maps_the_msb_cli_contract(monkeypatch, stdin, stream):
    monkeypatch.setattr(
        "mirage.machine.handle.uuid.uuid4",
        lambda: SimpleNamespace(hex="run"),
    )
    calls = []
    connections = []

    async def invoke(executable, hint, args, stdin, output, errors, **options):
        if args[-1] == CGROUP_LINE:
            # Asked once before the first program: runs here join no
            # cgroup, and the calls recorded stay the ones a test makes.
            return RunResult(exit_code=0)
        calls.append((executable, args, stdin))
        connections.append(options.get("connection"))
        if args[0] == "status":
            await output(b'{"status":"Running"}')
            return RunResult(exit_code=0)
        await output(b"output")
        await errors(b"diagnostic")
        return RunResult(exit_code=7)

    monkeypatch.setattr("mirage.machine.transport.run_program", invoke)
    runtime = build_machine(
        "box",
        {
            "provider": "microsandbox",
            **{"sandbox": "box"},
        },
    )
    words = ("python3", "a b", "$(literal)", "", "--flag")
    result = await machine_answer(
        runtime,
        list(words),
        Context(cwd=PathSpec.from_str_path("/work"), stdin=stdin),
        kind="process",
    )
    assert [call for call in calls if call[1][:2] == ["exec", "box"]] == [
        (
            "msb",
            [
                "exec",
                "box",
                "--quiet",
                *stream,
                "-w",
                "/",
                "--",
                "/bin/sh",
                "-c",
                EXEC_PRELUDE,
                "sh",
                "/work",
                *own_session(
                    run_argv(
                        "run",
                        "run",
                        words,
                        (f"bash: {words[0]}: ", "command not found", "bash: "),
                    )
                ),
            ],
            stdin,
        ),
    ]
    assert (result.stdout, result.stderr, result.exit_code) == (
        b"output",
        b"diagnostic",
        7,
    )
    # The msb client is the connection, so its death on a signal is one lost.
    assert set(connections) == {True}


@pytest.mark.asyncio
@pytest.mark.parametrize("given", [b"input", None])
async def test_a_runs_variables_ride_its_input_never_its_arguments(
    monkeypatch, given
):
    monkeypatch.setattr(
        "mirage.machine.handle.uuid.uuid4",
        lambda: SimpleNamespace(hex="run"),
    )
    calls = []

    async def invoke(executable, hint, args, stdin, output, errors, **options):
        if args[-1] == CGROUP_LINE:
            return RunResult(exit_code=0)
        if args[0] == "status":
            await output(b'{"status":"Running"}')
            return RunResult(exit_code=0)
        calls.append((args, stdin))
        return RunResult(exit_code=0)

    monkeypatch.setattr("mirage.machine.transport.run_program", invoke)
    runtime = build_machine(
        "box",
        {"provider": "microsandbox", "sandbox": "box", "env": {"MARK": "c"}},
    )
    words = ("python3", "-V")
    await machine_answer(
        runtime,
        list(words),
        Context(
            cwd=PathSpec.from_str_path("/work"),
            env={"MARK": "secret"},
            stdin=given,
        ),
        kind="process",
    )
    [(args, stdin)] = calls
    command = (
        "/bin/sh",
        "-c",
        EXEC_PRELUDE,
        "sh",
        "/work",
        *own_session(
            run_argv(
                "run",
                "run",
                words,
                (f"bash: {words[0]}: ", "command not found", "bash: "),
            )
        ),
    )
    if given is None:
        command = ("/bin/sh", "-c", EMPTY_INPUT, "sh", *command)
    assert args == [
        "exec",
        "box",
        "--quiet",
        *(["--stream"] if given is None else []),
        "-w",
        "/",
        "--",
        "/bin/sh",
        "-c",
        ENV_PRELUDE,
        "sh",
        *command,
    ]
    assert not any("secret" in arg for arg in args)
    chunks = aiter(stdin)
    assert await anext(chunks) == env_input({"MARK": "secret"})
    rest = asyncio.ensure_future(anext(chunks))
    await asyncio.sleep(0)
    if given is not None:
        assert await rest == b"input"
        return
    # With no input of its own, msb's input stays open until the run ends.
    assert not rest.done()
    rest.cancel()
    await asyncio.gather(rest, return_exceptions=True)


@pytest.mark.asyncio
@pytest.mark.skipif(
    not SANDBOX,
    reason="set MIRAGE_INTEG_MICROSANDBOX_SANDBOX to a guest with Python and /data",
)
async def test_real_guest_process_shell_and_fuse():
    runtime = build_machine(
        "box",
        {
            "provider": "microsandbox",
            **{"sandbox": SANDBOX, "env": {"MARK": "config"}},
        },
    )
    assert isinstance(runtime, MicrosandboxMachine)
    cwd = PathSpec.from_str_path("/data")
    payload = b"input\x00\xff\r\n"
    words = ("a b", "$(echo literal)", "", "--flag")
    result = await machine_answer(
        runtime,
        list(
            (
                "python3",
                "-c",
                "import json,os,sys; "
                "sys.stdout.buffer.write(sys.stdin.buffer.read()); "
                "sys.stderr.write(json.dumps("
                "[os.getcwd(),os.environ['MARK'],sys.argv[1:]])); "
                "sys.exit(7)",
                *words,
            )
        ),
        Context(cwd=cwd, env={"MARK": "request"}, stdin=payload),
        kind="process",
    )
    assert result.stdout == payload
    assert json.loads(result.stderr) == ["/data", "request", list(words)]
    assert result.exit_code == 7
    shell = await machine_answer(
        runtime,
        [],
        Context(flags={"c": 'printf "%s" "$MARK"; pwd'}, cwd=cwd),
        "line",
    )
    assert shell.stdout == b"config/data\n"
    assert shell.stderr == b""
    assert shell.exit_code == 0
    files = await machine_answer(
        runtime,
        list(
            (
                "python3",
                "-c",
                "from pathlib import Path; "
                "assert any(' /data fuse ' in line for line in "
                "Path('/proc/mounts').read_text().splitlines()); "
                "assert Path('hello.txt').read_text() == 'hello from Mirage FUSE\\n'; "
                "Path('python.txt').write_text('python adapter\\n'); "
                "assert Path('python.txt').read_text() == 'python adapter\\n'; "
                "print('Mirage FUSE read/write passed')",
            )
        ),
        Context(cwd=cwd),
        kind="process",
    )
    assert files.stdout == b"Mirage FUSE read/write passed\n"
    assert files.stderr == b""
    assert files.exit_code == 0
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        machines={
            "box": MicrosandboxMachine(
                "box",
                {"sandbox": SANDBOX, "captures": ["python3", "@external"]},
            )
        },
    )
    try:
        routed = await ws.shell(
            "python3 -c 'from pathlib import Path; "
            'print(Path("/data/python.txt").read_text(), end="")\''
        )
        assert routed.stdout == b"python adapter\n"
        assert not routed.stderr
        assert routed.exit_code == 0
    finally:
        await ws.close()
    await runtime.close()
    await build_machine(
        "box", {"provider": "microsandbox", **{"sandbox": SANDBOX}}
    ).connect()


STOPPED_SANDBOX = os.environ.get("MIRAGE_INTEG_MICROSANDBOX_STOPPED_SANDBOX")

MOUNT_SANDBOX = os.environ.get("MIRAGE_INTEG_MICROSANDBOX_MOUNT_SANDBOX")


@pytest.mark.asyncio
@pytest.mark.skipif(
    not MOUNT_SANDBOX, reason="set a guest with sshfs for mounts"
)
@pytest.mark.parametrize("mount_type", ["ssh", "both"])
async def test_real_ssh_mount_serves_the_host_session_and_unmounts(mount_type):
    prefix = f"/mirage-python-{mount_type}"
    runtime = MicrosandboxMachine(
        "box",
        {
            "sandbox": MOUNT_SANDBOX,
            "mount_type": mount_type,
            "captures": ["python3"],
        },
    )
    ws = Workspace(
        {prefix: RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"agent": {"paths": {"hide": [f"{prefix}/secret.txt"]}}},
        machines={"box": runtime},
    )
    try:
        assert (
            await ws.shell(f"echo host > {prefix}/hello.txt")
        ).exit_code == 0
        assert (
            await ws.shell(f"echo hidden > {prefix}/secret.txt")
        ).exit_code == 0
        agent = await ws.session("agent", profile="agent")
        result = await agent.shell(
            "python3 -c 'from pathlib import Path; "
            f'assert Path("{prefix}/hello.txt").read_text() == "host\\n"; '
            f'assert not Path("{prefix}/secret.txt").exists(); '
            f'Path("{prefix}/new.txt").write_text("guest\\n"); '
            'print("host workspace served")\''
        )
        assert result.exit_code == 0, result.stderr
        assert result.stdout == b"host workspace served\n"
        written = await ws.shell(f"cat {prefix}/new.txt")
        assert written.stdout == b"guest\n"
        other = await ws.session("other")
        refused = await other.shell("python3 -c 'print(1)'")
        assert refused.exit_code == 1
        assert b"session agent's view" in refused.stderr
    finally:
        await ws.close()
    check = await MicrosandboxMachine(
        "box", config={"sandbox": MOUNT_SANDBOX}
    ).exec_line(f"mountpoint -q {prefix}", None, {}, "/")
    assert check.exit_code != 0


class FakeMsb:
    """`msb` answering status with ``state`` and failing ``refusal`` verbs."""

    def __init__(self, state: str = "Running") -> None:
        self.state = state
        self.refusals: dict[str, bytes] = {}
        self.calls: list[list[str]] = []
        self.resuming = asyncio.Event()
        self.resumed: asyncio.Event | None = None

    async def __call__(
        self, executable, hint, args, stdin, output, errors, **_
    ):
        self.calls.append(list(args))
        if args[0] == "status":
            await output(json.dumps({"status": self.state}).encode())
            return RunResult(exit_code=0)
        if args[0] == "resume" and self.resumed is not None:
            self.resuming.set()
            await self.resumed.wait()
        if (said := self.refusals.get(args[0])) is not None:
            await errors(said)
            return RunResult(exit_code=1)
        return RunResult(exit_code=0)


def _msb(monkeypatch, state: str = "Running") -> FakeMsb:
    msb = FakeMsb(state)
    monkeypatch.setattr("mirage.machine.transport.run_program", msb)
    return msb


@pytest.mark.asyncio
async def test_connect_resumes_a_paused_sandbox_after_its_status(monkeypatch):
    msb = _msb(monkeypatch, "Paused")
    await MicrosandboxMachine("box", config={"sandbox": "sb"}).connect()
    assert msb.calls == [
        ["status", "sb", "--format", "json"],
        ["resume", "sb", "--quiet"],
    ]


@pytest.mark.asyncio
async def test_connect_fails_loud_when_the_resume_fails(monkeypatch):
    msb = _msb(monkeypatch, "Paused")
    msb.refusals["resume"] = b"error: snapshot unreadable"
    with pytest.raises(RuntimeError, match="msb resume sb --quiet failed"):
        await MicrosandboxMachine("box", config={"sandbox": "sb"}).connect()


async def _reached(**config) -> MicrosandboxMachine:
    machine = MicrosandboxMachine("box", config={"sandbox": "sb", **config})
    await machine.connect()
    await machine.close()
    return machine


@pytest.mark.asyncio
async def test_pause_pauses_the_sandbox_it_reached(monkeypatch):
    msb = _msb(monkeypatch)
    await (await _reached()).pause()
    assert msb.calls[-1] == ["pause", "sb", "--quiet"]


@pytest.mark.asyncio
async def test_pause_leaves_alone_a_sandbox_it_never_reached(monkeypatch):
    msb = _msb(monkeypatch)
    await MicrosandboxMachine("box", config={"sandbox": "sb"}).pause()
    assert msb.calls == []


@pytest.mark.asyncio
async def test_a_sandbox_already_gone_counts_as_paused(monkeypatch):
    msb = _msb(monkeypatch)
    machine = await _reached()
    msb.refusals["pause"] = b"error: sandbox not found: sb"
    await machine.pause()


@pytest.mark.asyncio
async def test_any_other_pause_failure_is_raised(monkeypatch):
    msb = _msb(monkeypatch)
    machine = await _reached()
    msb.refusals["pause"] = b'error: sandbox "sb" has no live runtime'
    with pytest.raises(RuntimeError, match="no live runtime"):
        await machine.pause()


@pytest.mark.asyncio
async def test_a_later_workspace_that_never_ran_leaves_the_sandbox_alone(
    monkeypatch,
):
    msb = _msb(monkeypatch)
    machine = MicrosandboxMachine("box", config={"sandbox": "sb"})
    await machine.connect()
    await machine.close()
    await machine.close()
    await machine.pause()
    assert ["pause", "sb", "--quiet"] not in msb.calls


@pytest.mark.asyncio
async def test_pause_pauses_a_sandbox_a_resume_under_way_at_close_reached(
    monkeypatch,
):
    msb = _msb(monkeypatch, "Paused")
    msb.resumed = asyncio.Event()
    machine = MicrosandboxMachine("box", config={"sandbox": "sb"})
    connecting = asyncio.ensure_future(machine.connect())
    await msb.resuming.wait()
    closing = asyncio.ensure_future(machine.close())
    await asyncio.sleep(0)
    msb.resumed.set()
    await connecting
    await closing
    await machine.pause()
    assert msb.calls[-1] == ["pause", "sb", "--quiet"]


@pytest.mark.asyncio
async def test_a_probe_close_on_another_loop_skipped_marks_nothing(
    monkeypatch,
):
    msb = _msb(monkeypatch, "Paused")
    msb.resumed = asyncio.Event()
    machine = MicrosandboxMachine("box", config={"sandbox": "sb"})
    connecting = asyncio.ensure_future(machine.connect())
    await msb.resuming.wait()
    await asyncio.to_thread(asyncio.run, machine.close())
    msb.resumed.set()
    await connecting
    await machine.close()
    await machine.pause()
    assert ["pause", "sb", "--quiet"] not in msb.calls


def _asks(**config) -> bool:
    return MicrosandboxMachine(
        "box", config={"sandbox": "sb", **config}
    ).config_asks_to_pause()


def test_only_on_pause_pause_asks_the_workspace_to_pause_it():
    assert (_asks(on_pause="pause"), _asks()) == (True, False)
    with pytest.raises(ValueError, match="microsandbox on_pause must be one"):
        MicrosandboxMachine("box", config={"sandbox": "s", "on_pause": "x"})


def test_mount_type_rejects_an_unknown_value():
    with pytest.raises(ValueError, match="mount_type must be one of"):
        MicrosandboxMachine(
            "box", config={"sandbox": "box", "mount_type": "unknown"}
        )


@pytest.mark.asyncio
@pytest.mark.skipif(
    not STOPPED_SANDBOX, reason="set a stopped guest to check refusal"
)
async def test_real_stopped_guest_is_not_started():
    runtime = MicrosandboxMachine("box", config={"sandbox": STOPPED_SANDBOX})
    with pytest.raises(RuntimeError, match="state: Stopped"):
        await machine_answer(
            runtime,
            [],
            Context(
                flags={"c": "echo must-not-run"},
                cwd=PathSpec.from_str_path("/"),
            ),
            kind="line",
        )
    with pytest.raises(RuntimeError, match="state: Stopped"):
        await MicrosandboxMachine(
            "box", config={"sandbox": STOPPED_SANDBOX}
        ).connect()
