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

import pytest

from mirage.io.types import materialize
from mirage.machine import program
from mirage.machine.constants import (
    ENV_PRELUDE,
    env_input,
    pipe_line,
    wrap_line,
)
from mirage.machine.errors import ConnectionLostError
from mirage.machine.kubernetes import KubernetesMachine
from mirage.machine.kubernetes.handle import ExitLineFilter, exit_report_start
from mirage.machine.registry import build_machine
from mirage.machine.types import MachinePipe
from mirage.runtime.types import OutputFn, RunResult
from mirage.utils.quote import single_quote

PREFIX = b"command terminated with exit code "
REPORT = PREFIX + b"3\n"


class FakeKubernetesMachine(KubernetesMachine):
    def __init__(
        self, phase="Running", stderr=b"", exit_code=0, name="box", **options
    ):
        super().__init__(name, **options)
        self.phase = phase
        self.stderr = stderr
        self.exit_code = exit_code
        self.calls: list[tuple[list[str], bytes | None]] = []

    async def _exec_program(self, args, stdin, output, errors):
        stdin = await materialize(stdin) if stdin is not None else None
        self.calls.append((list(args), stdin))
        if args[0] == "get":
            pod = {"status": {"phase": self.phase}}
            await output(json.dumps(pod).encode())
            return RunResult(exit_code=0)
        if self.stderr:
            await errors(self.stderr)
        await output(b"out")
        return RunResult(exit_code=self.exit_code)


def collector() -> tuple[list[bytes], OutputFn]:
    chunks: list[bytes] = []

    async def collect(data: bytes) -> None:
        chunks.append(data)

    return chunks, collect


@pytest.mark.asyncio
async def test_connect_checks_the_pod_is_running():
    machine = FakeKubernetesMachine(
        config={"pod": "p", "namespace": "agents", "context": "prod"}
    )
    await machine.connect()
    assert machine.calls[0][0] == [
        "get",
        "pod",
        "--context",
        "prod",
        "--namespace",
        "agents",
        "p",
        "--output",
        "json",
    ]


@pytest.mark.asyncio
async def test_connect_fails_loud_on_a_pod_not_running():
    machine = FakeKubernetesMachine(phase="Pending", config={"pod": "p"})
    with pytest.raises(RuntimeError, match=r"pod p is not running"):
        await machine.connect()


def test_pod_is_required():
    with pytest.raises(TypeError, match="pod"):
        KubernetesMachine("box", config={})


def test_a_config_entry_builds_the_machine():
    machine = build_machine("box", {"provider": "kubernetes", "pod": "p"})
    assert isinstance(machine, KubernetesMachine)


def test_mount_type_is_one_of_ssh_fuse_both():
    with pytest.raises(
        ValueError, match="kubernetes mount_type must be one of"
    ):
        KubernetesMachine("box", config={"pod": "p", "mount_type": "nfs"})
    KubernetesMachine("box", config={"pod": "p", "mount_type": "ssh"})


@pytest.mark.asyncio
async def test_exec_line_carries_cwd_on_the_command_and_env_on_its_input():
    machine = FakeKubernetesMachine(
        config={
            "pod": "p",
            "namespace": "agents",
            "container": "main",
            "context": "prod",
        }
    )
    result = await machine.exec_line("wc -l", b"a\n", {"E": "1"}, "/work")
    assert (result.stdout, result.stderr, result.exit_code) == (
        b"out",
        b"",
        0,
    )
    args, stdin = machine.calls[-1]
    assert args == [
        "exec",
        "--stdin",
        "--quiet",
        "--context",
        "prod",
        "--namespace",
        "agents",
        "--container",
        "main",
        "p",
        "--",
        "/bin/sh",
        "-c",
        ENV_PRELUDE,
        "sh",
        "/bin/sh",
        "-c",
        wrap_line(("/bin/sh", "-c", "wc -l"), {}, "/work"),
    ]
    assert stdin == env_input({"E": "1", "PWD": "/work"}) + b"a\n"


@pytest.mark.asyncio
async def test_a_run_with_no_input_reads_an_empty_pipe_of_the_pods():
    machine = FakeKubernetesMachine(config={"pod": "p"})
    await machine.exec_line("wc -c", b"", {}, "/")
    args, stdin = machine.calls[-1]
    assert args == [
        "exec",
        "--stdin",
        "--quiet",
        "p",
        "--",
        "/bin/sh",
        "-c",
        ENV_PRELUDE,
        "sh",
        "/bin/sh",
        "-c",
        ": | {\n" + wrap_line(("/bin/sh", "-c", "wc -c"), {}, "/") + "\n}",
    ]
    assert stdin == env_input({"PWD": "/"})
    await machine._exec_argv(("wc", "-c"), b"", {}, "/", _drop, _drop)
    args, stdin = machine.calls[-1]
    assert (args[:2], stdin) == (["exec", "--quiet"], None)


async def _drop(chunk: bytes) -> None:
    return None


class CutOffMachine(KubernetesMachine):
    cut_off: type[BaseException] = OSError

    async def _exec_program(self, args, stdin, output, errors):
        await errors(b"command")
        raise self.cut_off


@pytest.mark.asyncio
async def test_a_failed_kubectl_keeps_what_was_held():
    chunks, collect = collector()
    _, output = collector()
    machine = CutOffMachine("box", config={"pod": "p"})
    with pytest.raises(OSError):
        await machine._exec_argv(("x",), None, {}, "/", output, collect)
    assert chunks == [b"command"]


@pytest.mark.asyncio
async def test_a_cancel_does_not_wait_on_the_receiver():
    chunks, collect = collector()
    _, output = collector()
    machine = CutOffMachine("box", config={"pod": "p"})
    machine.cut_off = asyncio.CancelledError
    with pytest.raises(asyncio.CancelledError):
        await machine._exec_argv(("x",), None, {}, "/", output, collect)
    assert chunks == []


@pytest.mark.asyncio
async def test_a_failing_program_says_only_what_it_said():
    machine = FakeKubernetesMachine(
        stderr=b"boom\n" + REPORT, exit_code=3, config={"pod": "p"}
    )
    result = await machine.exec_line("false", None, {}, "/")
    assert (result.stderr, result.exit_code) == (b"boom\n", 3)


@pytest.mark.asyncio
async def test_a_failure_with_no_final_newline_keeps_what_it_wrote():
    machine = FakeKubernetesMachine(
        stderr=b"boom" + REPORT, exit_code=3, config={"pod": "p"}
    )
    result = await machine.exec_line("false", None, {}, "/")
    assert (result.stderr, result.exit_code) == (b"boom", 3)


@pytest.mark.asyncio
async def test_a_silent_failing_program_has_no_stderr():
    machine = FakeKubernetesMachine(
        stderr=REPORT, exit_code=3, config={"pod": "p"}
    )
    result = await machine.exec_line("false", None, {}, "/")
    assert (result.stderr, result.exit_code) == (b"", 3)


@pytest.mark.asyncio
async def test_a_program_that_prints_the_report_keeps_it():
    machine = FakeKubernetesMachine(stderr=REPORT, config={"pod": "p"})
    result = await machine.exec_line("true", None, {}, "/")
    assert (result.stderr, result.exit_code) == (REPORT, 0)


@pytest.mark.asyncio
async def test_kubectl_failing_by_itself_is_a_lost_connection():
    said = b"error: lost connection to pod\n"
    machine = FakeKubernetesMachine(
        stderr=said, exit_code=1, config={"pod": "p"}
    )
    out, output = collector()
    err, errors = collector()
    with pytest.raises(ConnectionLostError):
        await machine._exec_argv(("sleep 9",), None, {}, "/", output, errors)
    assert (b"".join(out), b"".join(err)) == (b"out", said)


@pytest.mark.asyncio
async def test_a_report_for_another_status_is_kubectls_own_failure():
    machine = FakeKubernetesMachine(
        stderr=REPORT, exit_code=1, config={"pod": "p"}
    )
    with pytest.raises(ConnectionLostError):
        await machine.exec_line("x", None, {}, "/")


@pytest.mark.asyncio
async def test_a_streamed_failure_reaches_the_receiver_without_the_report():
    machine = FakeKubernetesMachine(
        stderr=b"boom\n" + REPORT, exit_code=3, config={"pod": "p"}
    )
    chunks, collect = collector()
    out, output = collector()
    result = await machine._exec_argv(
        ("false",), None, {}, "/", output, collect
    )
    assert (b"".join(chunks), result.exit_code) == (b"boom\n", 3)
    assert out == [b"out"]


@pytest.mark.parametrize(
    "stderr, start",
    [
        (b"", 0),
        (b"boom\n", 5),
        (b"c", 0),
        (b"abc", 2),
        (b"boomcommand", 4),
        (b"boom" + REPORT, 4),
        (REPORT + REPORT, len(REPORT)),
        (PREFIX, 0),
        (PREFIX + b"255", 0),
        (PREFIX + b"255\n", 0),
        (PREFIX + b"1234", len(PREFIX) + 4),
        (PREFIX + b"\n", len(PREFIX) + 1),
        (PREFIX + b"1x", len(PREFIX) + 2),
    ],
)
def test_only_what_can_become_the_report_is_held(stderr, start):
    assert exit_report_start(stderr) == start


@pytest.mark.asyncio
async def test_a_report_of_endless_digits_is_not_held():
    chunks, collect = collector()
    said = ExitLineFilter(collect)
    await said.write(PREFIX)
    await said.write(b"1" * 100_000)
    assert b"".join(chunks) == PREFIX + b"1" * 100_000
    assert await said.finish(0) is True


@pytest.mark.asyncio
async def test_other_stderr_passes_as_it_arrives():
    chunks, collect = collector()
    said = ExitLineFilter(collect)
    await said.write(b"prompt> ")
    assert chunks == [b"prompt> "]
    await said.write(b"a\nb\n")
    assert b"".join(chunks) == b"prompt> a\nb\n"


@pytest.mark.asyncio
async def test_a_report_split_across_reads_is_still_removed():
    chunks, collect = collector()
    said = ExitLineFilter(collect)
    await said.write(b"boom\ncommand term")
    await said.write(b"inated with exit code")
    await said.write(b" 3\n")
    assert await said.finish(3) is True
    assert chunks == [b"boom\n"]


@pytest.mark.asyncio
async def test_a_line_that_only_began_like_the_report_is_released():
    chunks, collect = collector()
    said = ExitLineFilter(collect)
    await said.write(b"command")
    assert chunks == []
    await said.write(b"s failed\n")
    assert b"".join(chunks) == b"commands failed\n"
    assert await said.finish(0) is True


@pytest.mark.asyncio
async def test_a_held_line_is_released_when_kubectl_exits_zero():
    chunks, collect = collector()
    said = ExitLineFilter(collect)
    await said.write(b"command")
    assert await said.finish(0) is True
    assert chunks == [b"command"]


@pytest.mark.asyncio
async def test_a_pipe_holds_kubectl_exec_open_byte_for_byte(monkeypatch):
    spawned: list[tuple[str, ...]] = []
    spawn = program._spawn

    async def as_cat(executable, args, **kwargs):
        spawned.append((executable, *args))
        return await spawn("cat", [], **kwargs)

    monkeypatch.setattr(program, "_spawn", as_cat)
    machine = KubernetesMachine("box", config={"pod": "p"})
    pipe = await machine.open_pipe("exec sshfs x y")
    assert isinstance(pipe, MachinePipe)
    assert spawned == [
        (
            "kubectl",
            "exec",
            "--stdin",
            "--quiet",
            "p",
            "--",
            "/bin/sh",
            "-c",
            'cat 2>/dev/null | { (exec sshfs x y); kill "$$"; }',
        )
    ]
    payload = bytes(range(256))
    pipe.writer.write(payload)
    assert await pipe.reader.readexactly(len(payload)) == payload
    await pipe.stop()


@pytest.mark.asyncio
async def test_a_pipe_runs_its_command_in_its_cwd_with_its_env(monkeypatch):
    spawned: list[tuple[str, ...]] = []
    spawn = program._spawn

    async def as_cat(executable, args, **kwargs):
        spawned.append((executable, *args))
        return await spawn("cat", [], **kwargs)

    monkeypatch.setattr(program, "_spawn", as_cat)
    machine = KubernetesMachine("box", config={"pod": "p"})
    pipe = await machine.open_pipe("exec server", {"TOKEN": "t"}, "/srv")
    started = " ".join(
        single_quote(word)
        for word in (
            "/bin/sh",
            "-c",
            ENV_PRELUDE,
            "sh",
            "/bin/sh",
            "-c",
            pipe_line("exec server", None, "/srv"),
        )
    )
    assert spawned[0][-3:] == (
        "/bin/sh",
        "-c",
        f'cat 2>/dev/null | {{ (exec {started}); kill "$$"; }}',
    )
    sent = env_input({"TOKEN": "t"})
    assert await pipe.reader.readexactly(len(sent)) == sent
    await pipe.stop()


KEYED = {
    "pod": "p",
    "namespace": "ns1",
    "server": "https://k8s.example:6443",
    "token": "the-token",
    "certificate_authority_data": "Q0EtREFUQQ==",
}
ECHO_KUBECTL = """#!/bin/sh
for arg in "$@"; do
  case "$arg" in --kubeconfig=*) cat "${arg#--kubeconfig=}" ;; esac
done
printf '\\nARGS %s\\n' "$*"
"""


@pytest.mark.parametrize(
    "extra,refusal",
    [
        ({"server": "https://k"}, "server and token"),
        ({"token": "t"}, "server and token"),
        ({"server": "https://k", "token": ""}, "server and token"),
        ({"server": "http://k", "token": "t"}, "https"),
        ({"server": "https://k", "token": "t", "context": "c"}, "context"),
    ],
)
def test_a_server_login_is_checked_whole(extra, refusal):
    with pytest.raises(ValueError, match=refusal):
        KubernetesMachine("box", config={"pod": "p", **extra})


def test_a_pod_kubectl_would_read_as_an_option_is_refused():
    with pytest.raises(ValueError, match="start with '-'"):
        KubernetesMachine("box", config={"pod": "--kubeconfig=/elsewhere"})


def test_the_token_stays_out_of_the_printed_config():
    assert "the-token" not in repr(
        KubernetesMachine("box", config=KEYED).config
    )


@pytest.fixture
def echo_kubectl(tmp_path, monkeypatch):
    kubectl = tmp_path / "kubectl"
    kubectl.write_text(ECHO_KUBECTL)
    kubectl.chmod(0o755)
    monkeypatch.setenv("PATH", f"{tmp_path}{os.pathsep}{os.environ['PATH']}")


@pytest.mark.asyncio
async def test_a_server_login_reaches_kubectl_through_a_pipe(echo_kubectl):
    machine = KubernetesMachine("box", config=KEYED)
    said = (
        await machine._program_answer(["get", "pod", *machine._scope(), "p"])
    ).stdout
    config, args = said.decode().split("\nARGS ")
    login = json.loads(config)
    assert login["users"][0]["user"]["token"] == "the-token"
    assert login["clusters"][0]["cluster"] == {
        "server": "https://k8s.example:6443",
        "certificate-authority-data": "Q0EtREFUQQ==",
    }
    assert args.startswith("--kubeconfig=/dev/fd/")
    assert "--namespace ns1" in args
    assert "the-token" not in args


@pytest.mark.asyncio
async def test_a_server_login_reaches_the_pipes_kubectl(echo_kubectl):
    pipe = await KubernetesMachine("box", config=KEYED).open_pipe("true")
    try:
        said = b""
        while b"ARGS" not in said:
            chunk = await pipe.reader.read(65536)
            assert chunk
            said += chunk
    finally:
        await pipe.stop()
    assert b'"token": "the-token"' in said.split(b"\nARGS ")[0]
