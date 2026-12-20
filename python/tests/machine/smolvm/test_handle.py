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
from types import SimpleNamespace

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.commands.config import Context
from mirage.io.types import materialize
from mirage.machine.constants import (
    CGROUP_LINE,
    ENV_PRELUDE,
    EXEC_PRELUDE,
    env_input,
    run_argv,
)
from mirage.machine.smolvm import SmolvmMachine
from mirage.runtime.mixin import LineExecutorMixin, ProcessExecutorMixin
from mirage.runtime.types import RunResult
from mirage.types import PathSpec
from tests.fixtures.machine import machine_answer, machine_runtime, on


class FakeSmolvmMachine(SmolvmMachine):
    def __init__(
        self,
        state: str = "running",
        status_code: int = 0,
        status_stdout: bytes | None = None,
        captures=None,
        name="box",
        **options,
    ):
        super().__init__(name, **options)
        self.captures = captures
        self.state = state
        self.status_code = status_code
        self.status_stdout = status_stdout
        self.refusal: bytes | None = None
        self.calls: list[tuple[list[str], bytes | None]] = []

    async def _exec_program(self, args, stdin, output, errors):
        if args[-1] == CGROUP_LINE:
            # Asked once before the first program: runs here join no
            # cgroup, and the calls recorded stay the ones a test makes.
            return RunResult(exit_code=0)
        stdin = await materialize(stdin) if stdin is not None else None
        self.calls.append((list(args), stdin))
        if args[1] == "status":
            if self.status_stdout is not None:
                await output(self.status_stdout)
                return RunResult(exit_code=self.status_code)
            if self.status_code != 0:
                await errors(b"machine 'vm' not found")
                return RunResult(exit_code=self.status_code)
            await output(
                json.dumps({"name": "vm", "state": self.state}).encode()
            )
            return RunResult(exit_code=0)
        if args[1] in ("pause", "resume"):
            if self.refusal is not None:
                await errors(self.refusal)
                return RunResult(exit_code=1)
            return RunResult(exit_code=0)
        script = args[-1]
        await output(f"out:{script}".encode())
        await errors(b"warn")
        return RunResult(exit_code=0)


@pytest.mark.asyncio
async def test_connect_probes_the_users_machine_state():
    runtime = FakeSmolvmMachine(config={"machine": "vm"})
    await runtime.connect()
    args, _ = runtime.calls[0]
    assert args == ["machine", "status", "--name", "vm", "--json"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("fake", "refusal"),
    [
        ({"state": "stopped"}, "not running"),
        ({"state": "unreachable"}, "guest agent is not answering"),
        ({"state": "frozen"}, "frozen fork base"),
        ({"state": "created"}, "never been started"),
        ({"state": "quiesced"}, r"state: quiesced"),
        ({"status_code": 1}, "machine 'vm' not found"),
        ({"status_stdout": b"not json"}, "unreadable json"),
    ],
)
async def test_connect_names_why_the_machine_cannot_take_a_line(fake, refusal):
    runtime = FakeSmolvmMachine(**fake, config={"machine": "vm"})
    with pytest.raises(RuntimeError, match=refusal):
        await runtime.connect()


@pytest.mark.asyncio
async def test_connect_resumes_a_paused_machine():
    machine = FakeSmolvmMachine(state="paused", config={"machine": "vm"})
    await machine.connect()
    assert machine.calls[-1] == (["machine", "resume", "--name", "vm"], None)


@pytest.mark.asyncio
async def test_connect_fails_loud_when_the_resume_fails():
    machine = FakeSmolvmMachine(state="paused", config={"machine": "vm"})
    machine.refusal = b"Error: checkpoint footer mismatch"
    with pytest.raises(RuntimeError, match="resume --name vm failed"):
        await machine.connect()


async def _reached(**config) -> FakeSmolvmMachine:
    machine = FakeSmolvmMachine(config={"machine": "vm", **config})
    await machine.connect()
    await machine.close()
    return machine


@pytest.mark.asyncio
async def test_pause_pauses_the_machine_it_reached():
    machine = await _reached()
    await machine.pause()
    assert machine.calls[-1] == (["machine", "pause", "--name", "vm"], None)


@pytest.mark.asyncio
async def test_pause_leaves_alone_a_machine_it_never_reached():
    machine = FakeSmolvmMachine(config={"machine": "vm"})
    await machine.pause()
    assert machine.calls == []


@pytest.mark.asyncio
async def test_a_machine_already_gone_counts_as_paused():
    machine = await _reached()
    machine.refusal = b"Error: vm not found: vm"
    await machine.pause()


@pytest.mark.asyncio
async def test_any_other_pause_failure_is_raised():
    machine = await _reached()
    machine.refusal = b"Error: machine does not support portable checkpoints"
    with pytest.raises(RuntimeError, match="portable checkpoints"):
        await machine.pause()


def _asks(**config) -> bool:
    return SmolvmMachine(
        "box", config={"machine": "vm", **config}
    ).config_asks_to_pause()


def test_only_on_pause_pause_asks_the_workspace_to_pause_it():
    assert (_asks(on_pause="pause"), _asks()) == (True, False)
    with pytest.raises(ValueError, match="smolvm on_pause must be one of"):
        SmolvmMachine("box", config={"machine": "vm", "on_pause": "stop"})


def test_machine_is_required():
    with pytest.raises(TypeError, match="machine"):
        SmolvmMachine("box", config={})


@pytest.mark.asyncio
async def test_exec_line_threads_cwd_env_stdin_and_real_stderr():
    runtime = FakeSmolvmMachine(config={"machine": "vm"})
    result = await runtime.exec_line(
        "wc -l", b"a\nb\n", {"E": "1"}, "/root/workspace"
    )
    assert result.exit_code == 0
    assert result.stdout == b"out:wc -l"
    assert result.stderr == b"warn"
    args, stdin = runtime.calls[-1]
    assert args == [
        "machine",
        "exec",
        "--name",
        "vm",
        "-i",
        "-w",
        "/",
        "--",
        "/bin/sh",
        "-c",
        ENV_PRELUDE,
        "sh",
        "/bin/sh",
        "-c",
        EXEC_PRELUDE,
        "sh",
        "/root/workspace",
        "/bin/sh",
        "-c",
        "wc -l",
    ]
    assert stdin == env_input({"E": "1", "PWD": "/root/workspace"}) + b"a\nb\n"


@pytest.mark.asyncio
async def test_exec_line_ends_flags_so_a_dashed_line_is_not_parsed():
    runtime = FakeSmolvmMachine(config={"machine": "vm"})
    await runtime.exec_line("--version", None, {}, "/")
    args, _ = runtime.calls[-1]
    assert args[args.index("--") + 1 :] == [
        "/bin/sh",
        "-c",
        ENV_PRELUDE,
        "sh",
        "/bin/sh",
        "-c",
        EXEC_PRELUDE,
        "sh",
        "/",
        "/bin/sh",
        "-c",
        "--version",
    ]


@pytest.mark.asyncio
async def test_process_preserves_argv_and_shares_the_shell_connection(
    monkeypatch,
):
    monkeypatch.setattr(
        "mirage.machine.handle.uuid.uuid4",
        lambda: SimpleNamespace(hex="run"),
    )
    runtime = FakeSmolvmMachine(
        config={"machine": "vm", "env": {"E": "config"}}
    )
    argv = ("node", "a b", "$(echo literal)", "", "--flag")
    work = PathSpec.from_str_path("/work")
    ctx = Context(cwd=work, env={"E": "request"}, stdin=b"input")
    result = await machine_answer(runtime, list(argv), ctx)
    assert result.stdout == b"out:--flag"
    assert result.stderr == b"warn"
    assert runtime.calls[-1] == (
        [
            "machine",
            "exec",
            "--name",
            "vm",
            "-i",
            "-w",
            "/",
            "--",
            "/bin/sh",
            "-c",
            ENV_PRELUDE,
            "sh",
            "/bin/sh",
            "-c",
            EXEC_PRELUDE,
            "sh",
            "/work",
            *run_argv(
                "run",
                "run",
                argv,
                (f"bash: {argv[0]}: ", "command not found", "bash: "),
            ),
        ],
        env_input({"E": "request"}) + b"input",
    )
    line = Context(flags={"c": "pwd"}, cwd=work)
    await machine_answer(runtime, [], line, "line")
    assert sum(args[1] == "status" for args, _ in runtime.calls) == 1
    assert isinstance(machine_runtime(runtime), ProcessExecutorMixin)
    assert isinstance(machine_runtime(runtime), LineExecutorMixin)
    assert machine_runtime(runtime).filesystem == ()


@pytest.mark.asyncio
async def test_process_refuses_a_stopped_vm_and_empty_argv():
    runtime = FakeSmolvmMachine(state="stopped", config={"machine": "vm"})
    with pytest.raises(ValueError, match="argv must not be empty"):
        await machine_answer(runtime, [], Context())
    assert not runtime.calls
    answer = await machine_answer(runtime, ["node"], Context())
    assert answer.exit_code == 126
    assert b"so it did not run" in answer.stderr
    assert b"not running" in answer.stderr
    assert len(runtime.calls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "profile",
    [
        {"paths": {"hide": ["/data/secret"]}},
        {"mounts": {"/data": "r"}},
    ],
)
async def test_a_session_restriction_refuses_a_line_with_no_mount_type(
    profile,
):
    runtime = FakeSmolvmMachine(config={"machine": "vm"})
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        profiles={"agent": profile},
        **on(runtime),
    )
    agent = await ws.session("agent", profile="agent")
    result = await agent.shell("tool run")
    assert (result.exit_code, result.stdout, result.stderr) == (
        126,
        b"",
        b"smolvm: Permission denied\n",
    )
    assert runtime.calls == []
    assert (await (await ws.session("other")).shell("tool run")).exit_code == 0
    await ws.close()
