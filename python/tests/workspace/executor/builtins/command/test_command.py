import pytest

from mirage.io import IOResult
from mirage.io.stream import materialize
from mirage.io.types import ByteSource
from mirage.shell.call_stack import CallStack
from mirage.shell.console import JobConsole
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.builtins.command import handle_command_builtin
from mirage.workspace.session.session import SessionState
from mirage.workspace.tools.registry import ToolRegistry


class FakeRegistry:
    def __init__(self, commands: set[str]):
        self._commands = commands
        self.runtime_bindings = {}
        self.tools = ToolRegistry()

    def mount_for_command(self, name: str) -> object | None:
        return object() if name in self._commands else None


class FakeShell:
    def __init__(self, exit_code: int = 0, stdout: bytes = b""):
        self.lines: list[str] = []
        self.stdins: list[ByteSource | None] = []
        self.stacks: list[CallStack | None] = []
        self.sinks: list[JobConsole | None] = []
        self.exit_code = exit_code
        self.stdout = stdout

    async def __call__(
        self,
        line: str,
        session_id: str,
        stdin: ByteSource | None = None,
        call_stack: CallStack | None = None,
        sink: JobConsole | None = None,
    ) -> IOResult:
        self.lines.append(line)
        self.stdins.append(stdin)
        self.stacks.append(call_stack)
        self.sinks.append(sink)
        return IOResult(stdout=self.stdout, exit_code=self.exit_code)


def make_session() -> SessionState:
    return SessionState(session_id="s1")


def make_registry() -> FakeRegistry:
    return FakeRegistry({"cat", "grep", "ls", "jq"})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args,expected",
    [
        (["-vV", "cd"], b"cd is a shell builtin\n"),
        (["-Vv", "cd"], b"cd\n"),
        (["-pv", "cd"], b"cd\n"),
    ],
)
async def test_last_of_v_or_V_wins_and_p_is_inert(
    args: list[str], expected: bytes
):
    out, _io, _ = await handle_command_builtin(
        FakeShell(), args, make_session(), make_registry()
    )
    assert await materialize(out) == expected


@pytest.mark.asyncio
async def test_a_flag_after_the_target_belongs_to_the_target():
    shell = FakeShell()
    await handle_command_builtin(
        shell, ["ls", "-l"], make_session(), make_registry()
    )
    assert shell.lines == ["ls -l"]


@pytest.mark.asyncio
async def test_v_prints_a_programs_file_and_a_builtin_bare():
    # bash 5.2: the file PATH finds, and the bare name for one of bash's
    # builtins, echo included though it has a file too.
    out, io, _ = await handle_command_builtin(
        FakeShell(),
        ["-v", "cat", "cd", "echo"],
        make_session(),
        make_registry(),
    )
    assert await materialize(out) == b"/usr/bin/cat\ncd\necho\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_v_not_found_is_silent_rc1():
    out, io, _ = await handle_command_builtin(
        FakeShell(), ["-v", "nope_xyz"], make_session(), make_registry()
    )
    assert out is None
    assert io.exit_code == 1
    assert await materialize(io.stderr) == b""


@pytest.mark.asyncio
async def test_v_multi_name_any_found_rc0():
    out, io, _ = await handle_command_builtin(
        FakeShell(),
        ["-v", "ls", "nope_xyz", "cat"],
        make_session(),
        make_registry(),
    )
    assert await materialize(out) == b"/usr/bin/ls\n/usr/bin/cat\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_V_warns_for_a_missing_name_while_exiting_0():
    # bash prints the diagnostic and still exits 0 when another name
    # resolved: the status and the stderr are independent.
    out, io, _ = await handle_command_builtin(
        FakeShell(), ["-V", "cd", "nope_xyz"], make_session(), make_registry()
    )
    assert await materialize(out) == b"cd is a shell builtin\n"
    assert (
        await materialize(io.stderr) == b"bash: command: nope_xyz: not found\n"
    )
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_v_multi_name_none_found_rc1():
    out, io, _ = await handle_command_builtin(
        FakeShell(), ["-v", "nope1", "nope2"], make_session(), make_registry()
    )
    assert out is None
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_V_verbose_lines():
    out, io, _ = await handle_command_builtin(
        FakeShell(), ["-V", "cd"], make_session(), make_registry()
    )
    assert await materialize(out) == b"cd is a shell builtin\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_V_not_found_warns_on_stderr_rc1():
    out, io, _ = await handle_command_builtin(
        FakeShell(), ["-V", "nope_xyz"], make_session(), make_registry()
    )
    assert out is None
    assert (
        await materialize(io.stderr) == b"bash: command: nope_xyz: not found\n"
    )
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_invalid_option_rc2_with_usage():
    _, io, _ = await handle_command_builtin(
        FakeShell(), ["-x", "ls"], make_session(), make_registry()
    )
    assert io.exit_code == 2
    err = await materialize(io.stderr)
    assert err == (
        b"bash: command: -x: invalid option\n"
        b"command: usage: command [-pVv] command [arg ...]\n"
    )


@pytest.mark.asyncio
async def test_no_args_rc0():
    _, io, _ = await handle_command_builtin(
        FakeShell(), [], make_session(), make_registry()
    )
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_v_no_name_rc0():
    _, io, _ = await handle_command_builtin(
        FakeShell(), ["-v"], make_session(), make_registry()
    )
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_run_mode_joins_and_runs():
    shell = FakeShell(exit_code=0, stdout=b"hello\n")
    out, io, _ = await handle_command_builtin(
        shell, ["echo", "hello"], make_session(), make_registry()
    )
    assert shell.lines == ["echo hello"]
    assert io.exit_code == 0
    assert out == b"hello\n"


@pytest.mark.asyncio
async def test_run_mode_quotes_a_head_an_alias_would_expand():
    shell = FakeShell()
    session = make_session()
    session.aliases["echo"] = "echo E"
    await handle_command_builtin(
        shell, ["echo", "x"], session, make_registry()
    )
    session.shopts["expand_aliases"] = True
    await handle_command_builtin(
        shell, ["echo", "x"], session, make_registry()
    )
    assert shell.lines == ["echo x", "'echo' x"]
    assert session.aliases == {"echo": "echo E"}


@pytest.mark.asyncio
async def test_run_mode_runs_in_the_callers_frames():
    shell = FakeShell()
    frames = CallStack()
    await handle_command_builtin(
        shell,
        ["eval", "exit 7"],
        make_session(),
        make_registry(),
        None,
        frames,
    )
    assert shell.stacks == [frames]


@pytest.mark.asyncio
async def test_run_mode_shlex_quotes_operands():
    shell = FakeShell()
    await handle_command_builtin(
        shell, ["echo", "a b", "$x"], make_session(), make_registry()
    )
    assert shell.lines == ["echo 'a b' '$x'"]


@pytest.mark.asyncio
async def test_run_mode_passes_stdin():
    shell = FakeShell()
    await handle_command_builtin(
        shell, ["cat"], make_session(), make_registry(), stdin=b"piped\n"
    )
    assert shell.stdins == [b"piped\n"]


@pytest.mark.asyncio
async def test_run_mode_writes_where_the_statement_writes():
    # The target writes into the statement's sink as it runs, as eval's
    # line does, so `command yes | head -n1` ends once head has its line.
    shell = FakeShell()
    sink = JobConsole()
    await handle_command_builtin(
        shell, ["cat"], make_session(), make_registry(), sink=sink
    )
    assert shell.sinks == [sink]


@pytest.mark.asyncio
async def test_run_mode_masks_function_then_restores():
    session = make_session()
    body = ["<fn-body>"]
    session.functions["cat"] = body
    seen: dict[str, bool] = {}

    async def shell(
        line: str,
        session_id: str,
        stdin: ByteSource | None = None,
        call_stack: CallStack | None = None,
        sink: JobConsole | None = None,
    ) -> IOResult:
        seen["masked"] = "cat" not in session.functions
        return IOResult(exit_code=0)

    await handle_command_builtin(shell, ["cat"], session, make_registry())
    assert seen["masked"] is True
    assert session.functions["cat"] is body


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name, masked",
    [("echo", True), ("timeout", True), ("cd", False), ("unset", False)],
)
async def test_run_mode_masks_a_function_the_builtin_is_shadowed_by(
    name, masked
):
    session = make_session()
    body = ["<fn-body>"]
    session.functions[name] = body
    seen: dict[str, bool] = {}

    async def shell(
        line: str,
        session_id: str,
        stdin: ByteSource | None = None,
        call_stack: CallStack | None = None,
        sink: JobConsole | None = None,
    ) -> IOResult:
        seen["masked"] = name not in session.functions
        return IOResult(exit_code=0)

    await handle_command_builtin(shell, [name], session, make_registry())
    assert seen["masked"] is masked
    assert session.functions[name] is body


class Seen(RAMVFS):
    """A store that records each path it is asked to stat."""

    def __init__(self) -> None:
        super().__init__()
        self.statted: list[str] = []

    async def stat(self, path):
        self.statted.append(path.virtual)
        return await super().stat(path)


# `command -p name args` searches the standard PATH for the name alone:
# its arguments are not commands.
@pytest.mark.asyncio
async def test_command_p_searches_the_standard_path_for_the_name_only():
    bin_ = Seen()
    ws = Workspace({"/bin": bin_, "/data": RAMVFS()}, mode=MountMode.EXEC)
    await ws.shell("echo hi > /data/setup.py")
    bin_.statted.clear()
    io = await ws.shell("cd /data && command -p cat setup.py")
    assert (await io.stdout_str(), io.exit_code) == ("hi\n", 0)
    assert "/bin/setup.py" not in bin_.statted
    assert "/bin/cat" in bin_.statted
    await ws.close()
