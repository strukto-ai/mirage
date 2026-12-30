import asyncio
import gc
import tracemalloc
from typing import Any

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.context import reset_caller
from mirage.io import IOResult
from mirage.io.constants import PIPE_CAPACITY
from mirage.io.errors import PipeClosed
from mirage.io.types import materialize
from mirage.rs.stream import OpenStream
from mirage.shell.console.job_console import JobConsole
from mirage.shell.console.types import Channel
from mirage.shell.constants import SIGPIPE
from mirage.shell.join import shell_join
from mirage.types import FileStat, FileType, PathSpec
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.builtins.xargs import (
    handle_xargs as stream_xargs,
)
from mirage.workspace.executor.builtins.xargs import xargs as xargs_module
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.session import (
    get_current_session,
    set_current_session,
)
from mirage.workspace.session.session import SessionState, vars_from_env
from mirage.workspace.session.state import env_snapshot, seed_var, session_view
from tests.fixtures.machine import ScriptedMachine, ok


async def handle_xargs(*args, **kwargs):
    out, io, node = await stream_xargs(*args, **kwargs)
    return await materialize(out), io, node


class FakeShell:
    def __init__(self, exit_codes: list[int] | None = None):
        self.lines: list[str] = []
        self.exit_codes = exit_codes or []

    async def __call__(
        self, line: str, session_id: str, stdin: bytes, sink=None
    ) -> IOResult:
        assert stdin == b""
        self.lines.append(line)
        code = (
            self.exit_codes[len(self.lines) - 1]
            if len(self.lines) <= len(self.exit_codes)
            else 0
        )
        return IOResult(stdout=f"ran:{line}\n".encode(), exit_code=code)


class SlowShell:
    def __init__(
        self,
        delays: dict[str, float] | None = None,
        exit_codes: dict[str, int] | None = None,
        gate: int = 1,
    ):
        """A shell whose lines sleep, counting how many run at once.

        Args:
            delays (dict[str, float] | None): seconds a line sleeps, by line.
            exit_codes (dict[str, int] | None): a line's status, by line.
            gate (int): lines that must be running at once before any of
                them sleeps, so a peak never depends on the runner's speed.
        """
        self.lines: list[str] = []
        self.active = 0
        self.peak = 0
        self.delays = delays or {}
        self.exit_codes = exit_codes or {}
        self.gate = gate
        self.opened = asyncio.Event()

    async def __call__(
        self, line: str, session_id: str, stdin: bytes | None = None, sink=None
    ) -> IOResult:
        self.lines.append(line)
        self.active += 1
        self.peak = max(self.peak, self.active)
        if self.peak >= self.gate:
            self.opened.set()
        await self.opened.wait()
        await asyncio.sleep(self.delays.get(line, 0.01))
        self.active -= 1
        return IOResult(
            stdout=f"ran:{line}\n".encode(),
            exit_code=self.exit_codes.get(line, 0),
        )


TRY = b"Try 'xargs --help' for more information.\n"


def make_session() -> SessionState:
    return SessionState(session_id="s1")


def warned(option: str, offending: str) -> bytes:
    return (
        f"xargs: warning: options {offending} and {option} are mutually "
        f"exclusive, ignoring previous {offending} value\n"
    ).encode()


@pytest.mark.asyncio
async def test_batches_one_arg_per_run_with_n1():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["-n1", "echo"], EvaluationContext(make_session()), b"a b c"
    )
    assert shell.lines == ["echo a", "echo b", "echo c"]
    assert io.exit_code == 0


# The commands run as xargs's output is read, so its result settles only
# once that output is done, stopped or never read: until then the command's
# prefix assignments (`PATH=/opt/bin xargs tool`) hold for each run.
@pytest.mark.asyncio
async def test_the_result_settles_once_the_output_is_done():
    shell = FakeShell()
    out, io, _ = await stream_xargs(
        shell, ["echo"], EvaluationContext(make_session()), b"a"
    )
    assert io.output is not None and not io.output.settled
    assert await materialize(out) == b"ran:echo a\n"
    assert io.output.settled
    unread, held, _ = await stream_xargs(
        shell, ["echo"], EvaluationContext(make_session()), b"b"
    )
    await unread.aclose()
    assert held.output is not None and held.output.settled
    assert shell.lines == ["echo a"]


# The reader leaves on the first command's output and the rest runs on: an
# input that then fails still leaves the stderr that settled, its failure
# going on after it.
@pytest.mark.asyncio
async def test_what_settled_is_said_when_the_input_the_reader_left_fails():
    out, io, _ = await stream_xargs(
        _out_and_err,
        ["-n1", "echo"],
        EvaluationContext(make_session()),
        _fails_after_a(),
    )
    assert await anext(out) == b"out echo a\n"
    with pytest.raises(RuntimeError, match="input gone"):
        await out.aclose()
    assert await materialize(io.stderr) == b"err echo a\n"


# A run that fails after the reader left is both a result that settled and
# one teardown tore down: its stderr is said once, its failure goes on.
@pytest.mark.asyncio
async def test_a_run_that_fails_after_the_reader_left_is_said_once():
    out, io, _ = await stream_xargs(
        _out_then_fails,
        ["echo"],
        EvaluationContext(make_session()),
        b"a",
    )
    assert await anext(out) == b"x\n"
    with pytest.raises(RuntimeError, match="run gone"):
        await out.aclose()
    assert await materialize(io.stderr) == b"e\n"


@pytest.mark.asyncio
async def test_a_command_that_raises_while_xargs_waits_for_input_ends_it():
    # The input stays open after `a`; the command for `a` raises, and its
    # error goes on at once rather than once more input comes.
    async def input_stream():
        yield b"a\n"
        await asyncio.Event().wait()

    out, _, _ = await stream_xargs(
        _out_then_fails,
        ["-P2", "-n1", "echo"],
        EvaluationContext(make_session()),
        input_stream(),
    )
    with pytest.raises(RuntimeError, match="run gone"):
        await asyncio.wait_for(materialize(out), 10)


@pytest.mark.asyncio
async def test_a_command_that_raised_between_waits_for_input_ends_xargs():
    # The command for `a` raises while xargs starts the one for `b`, between
    # its waits for input: its error still goes on at once, though the input
    # stays open.
    released = asyncio.Event()

    async def input_stream():
        yield b"a\n"
        asyncio.get_running_loop().call_soon(released.set)
        yield b"b\n"
        await asyncio.Event().wait()

    async def raises_for_a(
        line, session_id, stdin=None, sink=None
    ) -> IOResult:
        if line != "echo a":
            return IOResult()
        await released.wait()
        raise RuntimeError("run gone")

    out, _, _ = await stream_xargs(
        raises_for_a,
        ["-P2", "-n1", "echo"],
        EvaluationContext(make_session()),
        input_stream(),
    )
    with pytest.raises(RuntimeError, match="run gone"):
        await asyncio.wait_for(materialize(out), 10)


@pytest.mark.asyncio
@pytest.mark.parametrize("ended", [None, 0, 1])
async def test_a_run_stopped_while_xargs_waits_for_input_closes_the_input(
    ended,
):
    # Stopped while it waits for more input, xargs ends that read first, so
    # the input is closed as the stop goes on. Input that ended just before,
    # or a turn of the loop ago, leaves no error for the host's log.
    waiting = asyncio.Event()
    more = asyncio.Event()
    closed = asyncio.Event()
    logged: list[dict[str, Any]] = []
    asyncio.get_running_loop().set_exception_handler(
        lambda _, context: logged.append(context)
    )

    async def input_stream():
        try:
            yield b"a\n"
            waiting.set()
            await more.wait()
        finally:
            closed.set()

    out, _, _ = await stream_xargs(
        _out_and_err,
        ["-P2", "-n1", "echo"],
        EvaluationContext(make_session()),
        input_stream(),
    )
    reading = asyncio.ensure_future(materialize(out))
    await waiting.wait()
    if ended is not None:
        more.set()
        for _ in range(ended):
            await asyncio.sleep(0)
    reading.cancel()
    await asyncio.wait({reading})
    assert reading.cancelled() and closed.is_set()
    del out, reading
    gc.collect()
    assert not logged


async def _out_then_fails(line, session_id, stdin=None, sink=None) -> IOResult:
    await sink.emit(Channel.STDOUT, b"x\n")
    await sink.emit(Channel.STDERR, b"e\n")
    raise RuntimeError("run gone")


async def _out_and_err(line, session_id, stdin=None, sink=None) -> IOResult:
    return IOResult(
        stdout=f"out {line}\n".encode(), stderr=f"err {line}\n".encode()
    )


async def _fails_after_a():
    yield b"a\n"
    raise RuntimeError("input gone")


@pytest.mark.asyncio
async def test_single_run_without_n():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["echo"], EvaluationContext(make_session()), b"a b c"
    )
    assert shell.lines == ["echo a b c"]
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_failing_invocation_exits_123_but_continues():
    shell = FakeShell(exit_codes=[1, 0])
    _, io, _ = await handle_xargs(
        shell, ["-n1", "wc"], EvaluationContext(make_session()), b"a b"
    )
    assert shell.lines == ["wc a", "wc b"]
    assert io.exit_code == 123


@pytest.mark.asyncio
async def test_exit_255_stops_with_124():
    shell = FakeShell(exit_codes=[255, 0])
    _, io, _ = await handle_xargs(
        shell, ["-n1", "sh"], EvaluationContext(make_session()), b"a b"
    )
    assert shell.lines == ["sh a"]
    assert io.exit_code == 124
    assert (
        await materialize(io.stderr)
        == b"xargs: sh: exited with status 255; aborting\n"
    )


@pytest.mark.asyncio
async def test_command_exit_127_is_an_ordinary_failure():
    shell = FakeShell(exit_codes=[127, 0])
    _, io, _ = await handle_xargs(
        shell, ["-n1", "sh"], EvaluationContext(make_session()), b"a b"
    )
    assert shell.lines == ["sh a", "sh b"]
    assert io.exit_code == 123


@pytest.mark.asyncio
async def test_no_run_if_empty():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["-r", "echo", "hi"], EvaluationContext(make_session()), b""
    )
    assert shell.lines == []
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_empty_input_without_r_runs_once():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["echo", "hi"], EvaluationContext(make_session()), b""
    )
    assert shell.lines == ["echo hi"]
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_null_delimited_input():
    shell = FakeShell()
    await handle_xargs(
        shell, ["-0", "echo"], EvaluationContext(make_session()), b"a b\0c\0"
    )
    assert shell.lines == ["echo 'a b' c"]


@pytest.mark.asyncio
async def test_a_raw_byte_reaches_the_command_as_itself():
    shell = FakeShell()
    await handle_xargs(
        shell, ["printf", "%s"], EvaluationContext(make_session()), b"a\xffb\n"
    )
    assert shell.lines == ["printf %s 'a'$'\\xff''b'"]


@pytest.mark.asyncio
async def test_custom_delimiter():
    shell = FakeShell()
    await handle_xargs(
        shell, ["-d,", "echo"], EvaluationContext(make_session()), b"a,b,c"
    )
    assert shell.lines == ["echo a b c"]


@pytest.mark.asyncio
async def test_invalid_option_exits_1():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["-q", "echo"], EvaluationContext(make_session()), b"x"
    )
    assert io.exit_code == 1
    assert await materialize(io.stderr) == (
        b"xargs: invalid option -- 'q'\n" + TRY
    )
    assert shell.lines == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, message",
    [
        (["--bogus", "echo"], b"xargs: unrecognized option '--bogus'\n"),
        (["-n"], b"xargs: option requires an argument -- 'n'\n"),
        (["--max-args"], b"xargs: option '--max-args' requires an argument\n"),
        (["-I"], b"xargs: option requires an argument -- 'I'\n"),
    ],
)
async def test_option_refusals_carry_the_help_hint(args, message):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), b"x"
    )
    assert io.exit_code == 1
    assert await materialize(io.stderr) == message + TRY
    assert shell.lines == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, message",
    [
        (
            ["--max", "1", "echo"],
            b"xargs: option '--max' is ambiguous; possibilities: '--max-lines' "
            b"'--max-args' '--max-chars' '--max-procs'\n",
        ),
        (
            ["--ver"],
            b"xargs: option '--ver' is ambiguous; possibilities: "
            b"'--verbose' '--version'\n",
        ),
        (
            ["--nu=x", "echo"],
            b"xargs: option '--null' doesn't allow an argument\n",
        ),
        (["--help=x"], b"xargs: option '--help' doesn't allow an argument\n"),
        (["--max-p"], b"xargs: option '--max-procs' requires an argument\n"),
    ],
)
async def test_long_option_refusals_as_getopt_long_words_them(args, message):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), b"x"
    )
    assert io.exit_code == 1
    assert await materialize(io.stderr) == message + TRY
    assert shell.lines == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, lines",
    [
        (["--max-a=1", "echo"], ["echo a", "echo b"]),
        (["--max-a", "1", "echo"], ["echo a", "echo b"]),
        (["--rep", "echo", "[{}]"], ["echo '[a b]'"]),
        (["--rep=Z", "echo", "[Z]"], ["echo '[a b]'"]),
        (["--max-l", "echo"], ["echo a b"]),
        (["--max-p=2", "-n1", "echo"], ["echo a", "echo b"]),
    ],
)
async def test_abbreviated_long_options_resolve(args, lines):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), b"a b\n"
    )
    assert shell.lines == lines
    assert io.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, data, lines, stderr",
    [
        (["-t", "echo", "x"], b"a b\n", ["echo x a b"], b"echo x a b\n"),
        (
            ["--verb", "-I{}", "echo", "[{}]"],
            b"a b\n",
            ["echo '[a b]'"],
            b"echo '[a b]'\n",
        ),
        (
            ["-0", "-t", "echo"],
            b"it's\n",
            ["echo 'it'\"'\"'s\n'"],
            b"echo 'it'\\''s'$'\\n'\n",
        ),
        (["-E", "STOP", "echo"], b"a b STOP c\nd\n", ["echo a b"], b""),
        (["-eSTOP", "echo"], b"STOP a\n", ["echo"], b""),
        (["-e", "echo"], b"a _ b\n", ["echo a _ b"], b""),
        (
            ["-s", "12", "echo"],
            b"a b c d e f\n",
            ["echo a b c", "echo d e f"],
            b"",
        ),
        (
            ["-s", "0", "echo"],
            b"a\n",
            [],
            b"xargs: value 0 for -s option should be >= 1\n"
            b"xargs: cannot fit single argument within argument list size limit\n",
        ),
        (
            ["-s", "9", "-x", "-n", "3", "echo"],
            b"a b c\n",
            [],
            b"xargs: argument list too long\n",
        ),
        (
            ["-s", "7", "-L", "1", "echo"],
            b"a b\n",
            [],
            b"xargs: argument list too long\n",
        ),
        (
            ["-s", "10", "echo"],
            b"abcdefgh\n",
            [],
            b"xargs: argument line too long\n",
        ),
        (
            ["-s", "12", "-I{}", "echo", "x{}"],
            b"abcdef\n",
            [],
            b"xargs: argument list too long\n",
        ),
        (
            ["-0", "-E", "S", "echo"],
            b"a\0S\0",
            ["echo a S"],
            b"xargs: warning: the -E option has no effect if -0 or -d is used.\n\n",
        ),
        (
            ["echo"],
            b"ab\0cd ef\n",
            ["echo ab ef"],
            b"xargs: WARNING: a NUL character occurred in the input.  It cannot be "
            b"passed through in the argument list.  Did you mean to use the --null "
            b"option?\n",
        ),
        (
            ["-p", "echo"],
            b"a\n",
            [],
            b"echo axargs: failed to open /dev/tty for reading: No such device or "
            b"address\n",
        ),
        (["-d", "\\x2c", "echo"], b"a,b", ["echo a b"], b""),
        (
            ["-d", "ab", "echo"],
            b"a",
            [],
            b"xargs: Invalid input delimiter specification ab: the delimiter must be "
            b"either a single character or an escape sequence starting with \\.\n",
        ),
        (
            ["--process-slot-var=A=B", "echo"],
            b"a\n",
            [],
            b"xargs: option --process-slot-var may not be set to a value which "
            b"includes `='\n",
        ),
    ],
)
async def test_gnu_options(args, data, lines, stderr):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), data
    )
    assert shell.lines == lines
    assert await materialize(io.stderr) == stderr


@pytest.mark.asyncio
async def test_open_tty_fails_without_a_terminal():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["-o", "echo"], EvaluationContext(make_session()), b"a\n"
    )
    assert shell.lines == []
    assert io.exit_code == 125
    assert (await materialize(io.stderr)).endswith(
        b"xargs: echo: terminated by signal 6\n"
    )


@pytest.mark.asyncio
async def test_show_limits_counts_the_environment():
    session = make_session()
    session.vars = {**session.vars, **vars_from_env({"A": "bb"})}
    size = sum(
        len(f"{name}={value}") + 1
        for name, value in env_snapshot(session).items()
    )
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell,
        ["--show-limits", "-s", "100", "echo"],
        EvaluationContext(session),
        b"a\n",
    )
    upper = 2097152 - 2048 - size
    assert (await materialize(io.stderr)).decode() == (
        f"Your environment variables take up {size} bytes\n"
        f"POSIX upper limit on argument length (this system): {upper}\n"
        "POSIX smallest allowable upper limit on argument length "
        "(all systems): 4096\n"
        "Maximum length of command we could actually use: "
        f"{upper - size}\n"
        "Size of command buffer we are actually using: 100\n"
        "Maximum parallelism (--max-procs must be no greater): 2147483647\n"
    )
    assert shell.lines == ["echo a"]


@pytest.mark.asyncio
async def test_process_slot_var_numbers_each_command():
    seen: list[str] = []

    async def execute(line, session_id, stdin=None, sink=None):
        current = get_current_session()
        assert current is not None
        seen.append(f"{line}:{current.env.get('SLOT')}")
        return IOResult()

    session = make_session()
    await handle_xargs(
        execute,
        ["--process-slot-var=SLOT", "-n1", "sh"],
        EvaluationContext(session),
        b"a b\n",
    )
    assert seen == ["sh a:0", "sh b:0"]
    assert "SLOT" not in session.env


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args",
    [
        ["--help"],
        ["--help", "-q"],
        ["-r", "--help", "echo"],
        ["--hel"],
        ["--h"],
    ],
)
async def test_help_prints_the_page_where_it_stands(args):
    shell = FakeShell()
    out, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), b"x"
    )
    page = (await materialize(out)).decode()
    assert page.startswith(
        "xargs: Build and run command lines from standard input.\n\n"
        "Usage: xargs [OPTION]... COMMAND [INITIAL-ARGS]...\n"
    )
    assert "  -P, --max-procs <text>" in page
    assert io.exit_code == 0
    assert shell.lines == []


@pytest.mark.asyncio
async def test_version_and_an_earlier_refusal():
    shell = FakeShell()
    out, io, _ = await handle_xargs(
        shell, ["--version"], EvaluationContext(make_session()), b"x"
    )
    assert (await materialize(out)).startswith(b"xargs (Mirage) ")
    assert io.exit_code == 0
    _, io, _ = await handle_xargs(
        shell, ["-n0", "--help"], EvaluationContext(make_session()), b"x"
    )
    assert io.exit_code == 1
    assert await materialize(io.stderr) == (
        b"xargs: value 0 for -n option should be >= 1\n" + TRY
    )
    assert shell.lines == []


@pytest.mark.asyncio
async def test_n_zero_rejected():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["-n0", "echo"], EvaluationContext(make_session()), b"x"
    )
    assert io.exit_code == 1
    assert (await materialize(io.stderr)) == (
        b"xargs: value 0 for -n option should be >= 1\n" + TRY
    )


@pytest.mark.asyncio
async def test_input_words_stay_single_tokens():
    shell = FakeShell()
    await handle_xargs(
        shell,
        ["echo"],
        EvaluationContext(make_session()),
        b"don\\'t $(reboot)",
    )
    assert shell.lines == ["echo 'don'\"'\"'t' '$(reboot)'"]


@pytest.mark.asyncio
async def test_quotes_and_backslashes_are_removed():
    shell = FakeShell()
    await handle_xargs(
        shell,
        ["-n1", "echo"],
        EvaluationContext(make_session()),
        b'"a b" \'c  d\' e\\ f ""\n',
    )
    assert shell.lines == [
        "echo 'a b'",
        "echo 'c  d'",
        "echo 'e f'",
        "echo ''",
    ]


@pytest.mark.asyncio
async def test_unmatched_quote_runs_the_words_read_then_exits_1():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["echo"], EvaluationContext(make_session()), b"a b\nc 'd\n"
    )
    assert shell.lines == ["echo a b c"]
    assert io.exit_code == 1
    assert await materialize(io.stderr) == (
        b"xargs: unmatched single quote; by default quotes are special to "
        b"xargs unless you use the -0 option\n"
    )


@pytest.mark.asyncio
async def test_null_input_keeps_empty_items():
    shell = FakeShell()
    await handle_xargs(
        shell, ["-0", "echo"], EvaluationContext(make_session()), b"a\0\0b\0"
    )
    assert shell.lines == ["echo a '' b"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args", [["-I{}", "echo", "x{}y"], ["-I", "{}", "echo", "x{}y"]]
)
async def test_replace_runs_once_per_line(args):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), b"a\nb\n"
    )
    assert shell.lines == ["echo xay", "echo xby"]
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_replace_takes_the_whole_line():
    shell = FakeShell()
    await handle_xargs(
        shell,
        ["-I{}", "echo", "[{}]"],
        EvaluationContext(make_session()),
        b'one two\n  three  \n\n   \n"a b" c\n',
    )
    assert shell.lines == [
        "echo '[one two]'",
        "echo '[three  ]'",
        "echo '[a b c]'",
    ]


@pytest.mark.asyncio
async def test_replace_substitutes_every_occurrence_but_not_the_name():
    shell = FakeShell()
    await handle_xargs(
        shell,
        ["-I%", "%", "%", "%-%", "x%%y"],
        EvaluationContext(make_session()),
        b"a\n",
    )
    assert shell.lines == ["% a a-a xaay"]


@pytest.mark.asyncio
async def test_replace_inserts_the_line_verbatim():
    shell = FakeShell()
    await handle_xargs(
        shell,
        ["-I{}", "echo", "<{}>"],
        EvaluationContext(make_session()),
        b"$&\\'x\n",
    )
    assert shell.lines == ["echo '<$&'\"'\"'x>'"]


@pytest.mark.asyncio
async def test_replace_on_empty_input_runs_nothing():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["-I{}", "echo", "{}"], EvaluationContext(make_session()), b""
    )
    assert shell.lines == []
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_replace_with_null_and_delimiter_items():
    shell = FakeShell()
    await handle_xargs(
        shell,
        ["-0", "-I{}", "echo", "[{}]"],
        EvaluationContext(make_session()),
        b"a b\0\0c\0",
    )
    await handle_xargs(
        shell,
        ["-d,", "-I{}", "echo", "[{}]"],
        EvaluationContext(make_session()),
        b"a,b",
    )
    assert shell.lines == [
        "echo '[a b]'",
        "echo '[]'",
        "echo '[c]'",
        "echo '[a]'",
        "echo '[b]'",
    ]


@pytest.mark.asyncio
async def test_replace_failure_exits_123_and_missing_command_stops():
    shell = FakeShell(exit_codes=[1, 0])
    _, io, _ = await handle_xargs(
        shell,
        ["-I{}", "test", "{}"],
        EvaluationContext(make_session()),
        b"a\nb\n",
    )
    assert shell.lines == ["test a", "test b"]
    assert io.exit_code == 123
    shell = FakeShell(exit_codes=[255, 0])
    _, io, _ = await handle_xargs(
        shell,
        ["-I{}", "sh", "{}"],
        EvaluationContext(make_session()),
        b"a\nb\n",
    )
    assert shell.lines == ["sh a"]
    assert io.exit_code == 124


@pytest.mark.asyncio
async def test_replace_unmatched_quote_after_earlier_lines():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell,
        ["-I{}", "echo", "{}"],
        EvaluationContext(make_session()),
        b"a\nb 'c\n",
    )
    assert shell.lines == ["echo a"]
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_empty_replace_string_is_command_too_long():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell,
        ["-I", "", "echo", "x"],
        EvaluationContext(make_session()),
        b"a\n",
    )
    assert shell.lines == []
    assert io.exit_code == 1
    assert await materialize(io.stderr) == b"xargs: command too long\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, data, lines",
    [
        (["-L", "2", "echo"], b"a\nb\nc\n", ["echo a b", "echo c"]),
        (["-L2", "echo"], b"a b\nc d\ne\n", ["echo a b c d", "echo e"]),
        (["-L1", "echo"], b"a b \nc d\ne\n", ["echo a b c d", "echo e"]),
        (["-L1", "echo"], b"a\\ \nb\n", ["echo 'a ' b"]),
        (["-L1", "echo"], b"a\n\n\nb\n", ["echo a", "echo b"]),
        (["-L1", "echo", "x"], b"\n\n", ["echo x"]),
        (["-L1", "-r", "echo", "x"], b"\n\n", []),
        (["-0", "-L1", "echo"], b"a b\0c\0", ["echo 'a b'", "echo c"]),
    ],
)
async def test_max_lines_batches_input_lines(args, data, lines):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), data
    )
    assert shell.lines == lines
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_max_lines_unmatched_quote_drops_the_partial_line():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell,
        ["-L1", "echo"],
        EvaluationContext(make_session()),
        b"a b\nc 'd\n",
    )
    assert shell.lines == ["echo a b"]
    assert io.exit_code == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, message",
    [
        (["-L", "0"], b"xargs: value 0 for -L option should be >= 1\n"),
        (["-L", "-1"], b"xargs: value -1 for -L option should be >= 1\n"),
        (["-L", "x"], b'xargs: invalid number "x" for -L option\n'),
        (["-L", "2 "], b'xargs: invalid number "2 " for -L option\n'),
        (["-l0"], b"xargs: value 0 for -l option should be >= 1\n"),
        (["--max-lines=x"], b'xargs: invalid number "x" for -l option\n'),
        (["-l1r"], b'xargs: invalid number "1r" for -l option\n'),
        (["-P", "x"], b'xargs: invalid number "x" for -P option\n'),
        (["-P", "-1"], b"xargs: value -1 for -P option should be >= 0\n"),
        (
            ["-P", "99999999999"],
            b"xargs: value 99999999999 for -P option should be <= 2147483647\n",
        ),
    ],
)
async def test_counts_are_refused_with_the_help_hint(args, message):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, [*args, "echo"], EvaluationContext(make_session()), b"a\n"
    )
    assert io.exit_code == 1
    assert await materialize(io.stderr) == message + TRY
    assert shell.lines == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, lines",
    [
        (["-i", "echo", "x{}y"], ["echo xay", "echo xby"]),
        (["-iZ", "echo", "xZy"], ["echo xay", "echo xby"]),
        (["--replace", "echo", "x{}y"], ["echo xay", "echo xby"]),
        (["--replace=Z", "echo", "xZy"], ["echo xay", "echo xby"]),
        (["-i", "Z", "x{}"], ["Z xa", "Z xb"]),
        (["-ri", "echo", "{}"], ["echo a", "echo b"]),
        (["-il", "echo", "{}"], ["echo '{}'", "echo '{}'"]),
        (["-l", "echo"], ["echo a", "echo b"]),
        (["-l2", "echo"], ["echo a b"]),
        (["--max-lines", "echo"], ["echo a", "echo b"]),
        (["--max-lines=2", "echo"], ["echo a b"]),
        (["-l", "2"], ["2 a", "2 b"]),
    ],
)
async def test_optional_value_replace_and_max_lines(args, lines):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), b"a\nb\n"
    )
    assert shell.lines == lines
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_max_procs_runs_side_by_side():
    shell = SlowShell(delays={"echo a": 0.05}, gate=2)
    async with asyncio.timeout(10):
        _, io, _ = await handle_xargs(
            shell,
            ["-P2", "-n1", "echo"],
            EvaluationContext(make_session()),
            b"a b c d",
        )
        assert shell.lines == ["echo a", "echo b", "echo c", "echo d"]
        assert shell.peak == 2
    assert io.exit_code == 0
    shell = SlowShell(gate=4)
    async with asyncio.timeout(10):
        await handle_xargs(
            shell,
            ["-P0", "-n1", "echo"],
            EvaluationContext(make_session()),
            b"a b c d",
        )
    assert shell.peak == 4
    shell = SlowShell()
    await handle_xargs(
        shell, ["-n1", "echo"], EvaluationContext(make_session()), b"a b c d"
    )
    assert shell.peak == 1


@pytest.mark.asyncio
async def test_max_procs_writes_each_command_as_it_runs():
    # The commands write to xargs's own stdout as they run, as GNU's
    # forked children do, so under -P one that ends first is read first:
    # `echo a` holds its slot until `echo d` has run.
    d_ran = asyncio.Event()

    async def execute(line, session_id, stdin=None, sink=None):
        if line == "echo a":
            await d_ran.wait()
            for _ in range(20):
                await asyncio.sleep(0)
        if line == "echo d":
            d_ran.set()
        return IOResult(stdout=f"ran:{line}\n".encode())

    async with asyncio.timeout(10):
        out, io, _ = await handle_xargs(
            execute,
            ["-P2", "-n1", "echo"],
            EvaluationContext(make_session()),
            b"a b c d",
        )
    assert out == b"ran:echo b\nran:echo c\nran:echo d\nran:echo a\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_a_command_that_ended_is_seen_after_the_next_trace():
    # GNU sees a command end as it reaps it, just before it starts the
    # next, after tracing that one: `a` exits 255 while xargs waits for
    # input, so `b` is traced and does not run. The input comes some turns
    # after `a` returns, once its process has ended.
    a_ended = asyncio.Event()

    async def input_stream():
        yield b"a\n"
        await a_ended.wait()
        for _ in range(100):
            await asyncio.sleep(0)
        yield b"b\n"

    lines: list[str] = []

    async def execute(line, session_id, stdin=None, sink=None):
        lines.append(line)
        a_ended.set()
        return IOResult(exit_code=255)

    _, io, _ = await asyncio.wait_for(
        handle_xargs(
            execute,
            ["-t", "-P2", "-n1", "echo"],
            EvaluationContext(make_session()),
            input_stream(),
        ),
        10,
    )
    assert lines == ["echo a"]
    assert await materialize(io.stderr) == (
        b"echo a\necho b\nxargs: echo: exited with status 255; aborting\n"
    )
    assert io.exit_code == 124


@pytest.mark.asyncio
async def test_a_command_starts_once_the_reader_took_what_came_before():
    # A reader waiting on the pipe takes what a command wrote before the
    # next one gets to write, as GNU's forked commands find it: once head
    # has its line, each later echo meets the closed pipe.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "(trap '' PIPE; seq 5 | xargs -n1 echo | head -n1 >/dev/null;"
            ' echo "${PIPESTATUS[*]}") 2>&1'
        )
        assert await io.stdout_str() == (
            "echo: write error: Broken pipe\n" * 4 + "0 123 0\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_reader_goes_on_while_a_command_runs():
    # GNU reads its input on while a command runs, so what the reader says
    # about the next command goes out before the running one's output.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell("printf 'a\\nb\\0c\\n' | xargs -n1 echo 2>&1")
        assert await io.stdout_str() == (
            "xargs: WARNING: a NUL character occurred in the input.  It "
            "cannot be passed through in the argument list.  Did you mean "
            "to use the --null option?\na\nb\n"
        )
    finally:
        await ws.close()


WAITS_FOR_THE_READER = (
    "i=0; until [ -e /seen ] || [ $i -ge 60 ]; do sleep 0.05; i=$((i+1)); "
    "done; echo waited=$((i>=60))"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        (
            "{ echo a; " + WAITS_FOR_THE_READER + "; } | xargs -t -n1 true",
            "true a\ntrue 'waited=0'\n",
        ),
        (
            "echo a | xargs -n1 sh -c 'echo err >&2; "
            + WAITS_FOR_THE_READER
            + "'",
            "err\nwaited=0\n",
        ),
    ],
)
async def test_what_xargs_says_reaches_its_reader_as_it_says_it(
    line, expected
):
    # xargs's stderr is its own fd 2, as its commands' is: a reader on the
    # pipe under 2>&1 has each line as it is said, with no output after it
    # to carry it, so a writer waiting for the reader to see it goes on.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            line + ' 2>&1 | while IFS= read -r line; do echo "$line"; '
            "touch /seen; done"
        )
        assert await io.stdout_str() == expected
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        (
            'seq 5 | xargs -t -n1 echo 2>&1 | head -1; echo "${PIPESTATUS[*]}"',
            "echo 1\n0 141 0\n",
        ),
        (
            "seq 5 | xargs -n1 sh -c 'echo $0; exit 255' 2>&1 | head -1; "
            'echo "${PIPESTATUS[*]}"',
            "1\n0 141 0\n",
        ),
        (
            "(trap '' PIPE; seq 5 | xargs -t -n1 echo 2>&1 | head -1; "
            'echo "${PIPESTATUS[*]}")',
            "echo 1\n0 123 0\n",
        ),
    ],
)
async def test_xargs_dies_of_its_own_write_to_a_pipe_its_reader_left(
    line, expected
):
    # Under 2>&1 xargs's own next line (a trace, or what it says once head
    # has had its line about a command that exited 255) meets the closed
    # pipe, and SIGPIPE ends it, as it ends GNU's; a shell that ignores the
    # signal has that write fail, and xargs goes on.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(line)
        assert await io.stdout_str() == expected
    finally:
        await ws.close()


class ClosedStderr(JobConsole):
    """A statement whose stderr is a pipe its reader left (`2>&1`)."""

    async def emit(self, channel: Channel, data: bytes) -> None:
        if channel == Channel.STDERR:
            raise PipeClosed()
        await super().emit(channel, data)


@pytest.mark.asyncio
async def test_a_commands_word_on_its_failed_write_fails_too_on_a_closed_stderr():
    # Where the shell ignores SIGPIPE a command whose write meets the pipe
    # its reader left fails it and says so on its stderr; when that is the
    # closed pipe too, that write fails as well, and the command still ends
    # with its write error's status.
    session = make_session()
    session.signal_traps = {SIGPIPE: ""}
    out, io, _ = await stream_xargs(
        FakeShell(),
        ["-n1", "seq"],
        EvaluationContext(session),
        b"1 2 3",
        statement=ClosedStderr(),
    )
    assert await anext(out) == b"ran:seq 1\n"
    await out.aclose()
    assert io.exit_code == 123


async def _hands_back_both(
    line, session_id, stdin=None, sink=None
) -> IOResult:
    return IOResult(stdout=b"o\n", stderr=b"e\n")


async def _dies_on_its_stderr(
    line, session_id, stdin=None, sink=None
) -> IOResult:
    # A shell whose write to its stderr meets the closed pipe ends there
    # with 141, as its own process.
    try:
        await sink.emit(Channel.STDERR, b"e\n")
    except PipeClosed:
        return IOResult(exit_code=141)
    return IOResult(stdout=b"o\n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fn,stdout",
    [(_hands_back_both, b"o\n"), (_dies_on_its_stderr, b"")],
)
async def test_a_command_whose_stderr_a_closed_pipe_refuses_dies_of_sigpipe(
    fn, stdout
):
    # A write to its stderr that the closed pipe refuses kills the command
    # with SIGPIPE, as it kills GNU's: what it wrote to stdout still goes
    # on, and xargs's own word on the signal meets the same pipe, which
    # ends xargs with 141.
    out, io, _ = await stream_xargs(
        fn,
        ["-n1", "sh"],
        EvaluationContext(make_session()),
        b"a b",
        statement=ClosedStderr(),
    )
    assert await materialize(out) == stdout
    assert io.exit_code == 141


async def _goes_on_past_its_stderr(
    line, session_id, stdin=None, sink=None
) -> IOResult:
    # A write it answers itself (a stage of its own pipeline that died of
    # it), so it goes on.
    try:
        await sink.emit(Channel.STDERR, b"e\n")
    except PipeClosed:
        return IOResult(stdout=b"o\n")
    return IOResult(stdout=b"o\n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fn,ignored",
    [(_goes_on_past_its_stderr, False), (_hands_back_both, True)],
)
async def test_a_command_that_outlives_a_refused_stderr_write_did_not_die(
    fn, ignored
):
    # One that goes on past the refused write, or whose shell ignores
    # SIGPIPE, ends with its own status, and its output goes on.
    session = make_session()
    if ignored:
        session.signal_traps = {SIGPIPE: ""}
    out, io, _ = await stream_xargs(
        fn,
        ["-n1", "sh"],
        EvaluationContext(session),
        b"a b",
        statement=ClosedStderr(),
    )
    assert await materialize(out) == b"o\no\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_xargs_says_its_notes_before_what_it_runs():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "printf 'a\\0b\\0' | xargs -0 -E x -t -n1 true 2>&1"
        )
        assert await io.stdout_str() == (
            "xargs: warning: the -E option has no effect if -0 or -d is "
            "used.\n\ntrue a\ntrue b\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_commands_that_end_at_once_end_in_the_order_they_started():
    # A command xargs starts gets its turn before xargs starts the next, as
    # GNU's children run while it forks: one that takes a turn before it
    # writes still ends before the one started after it.
    async def execute(line, session_id, stdin=None, sink=None):
        if line == "echo c":
            await asyncio.sleep(0)
        return IOResult(stdout=f"{line[-1]}\n".encode())

    out, io, _ = await handle_xargs(
        execute,
        ["-P4", "-n1", "echo"],
        EvaluationContext(make_session()),
        b"a b c d",
    )
    assert out == b"a\nb\nc\nd\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_max_procs_starts_nothing_after_a_command_aborts():
    shell = SlowShell(delays={"nope b": 0.05}, exit_codes={"nope a": 255})
    _, io, _ = await handle_xargs(
        shell,
        ["-P2", "-n1", "nope"],
        EvaluationContext(make_session()),
        b"a b c d",
    )
    assert shell.lines == ["nope a", "nope b"]
    assert io.exit_code == 124
    shell = SlowShell(exit_codes={"nope c": 1})
    _, io, _ = await handle_xargs(
        shell,
        ["-P3", "-n1", "nope"],
        EvaluationContext(make_session()),
        b"a b c d",
    )
    assert io.exit_code == 123


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, lines, warnings",
    [
        (["-I{}", "-n1", "echo", "[{}]"], ["echo '[a b]'", "echo '[c]'"], []),
        (
            ["-n1", "-I{}", "echo", "[{}]"],
            ["echo '[a b]'", "echo '[c]'"],
            [("--replace/-I/-i", "--max-args")],
        ),
        (
            ["-L2", "-I{}", "echo", "[{}]"],
            ["echo '[a b]'", "echo '[c]'"],
            [("--replace/-I/-i", "--max-lines")],
        ),
        (
            ["-I{}", "-L2", "echo", "[{}]"],
            ["echo '[{}]' a b c"],
            [("-L", "--replace")],
        ),
        (
            ["-I{}", "-n2", "echo", "[{}]"],
            ["echo '[{}]' a b", "echo '[{}]' c"],
            [("--max-args/-n", "--replace")],
        ),
        (
            ["-L1", "-n2", "echo"],
            ["echo a b", "echo c"],
            [("--max-args/-n", "--max-lines")],
        ),
        (
            ["-n2", "-L1", "echo"],
            ["echo a b", "echo c"],
            [("-L", "--max-args")],
        ),
        (
            ["-n2", "-l", "echo"],
            ["echo a b", "echo c"],
            [("--max-lines/-l", "--max-args")],
        ),
        (
            ["-i", "-l", "echo", "{}"],
            ["echo '{}' a b", "echo '{}' c"],
            [("--max-lines/-l", "--replace")],
        ),
        (
            ["-L1", "-n2", "-L1", "echo"],
            ["echo a b", "echo c"],
            [("--max-args/-n", "--max-lines"), ("-L", "--max-args")],
        ),
        (
            ["-n1", "-I{}", "-n1", "echo", "[{}]"],
            ["echo '[a b]'", "echo '[c]'"],
            [("--replace/-I/-i", "--max-args")],
        ),
    ],
)
async def test_replace_max_lines_and_max_args_cancel_in_order(
    args, lines, warnings
):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), b"a b\nc\n"
    )
    assert shell.lines == lines
    stderr = await materialize(io.stderr) or b""
    assert stderr == b"".join(warned(o, off) for o, off in warnings)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args", [["-L0", "-L2"], ["-n0", "--max-args=2"], ["-d", "", "-0"]]
)
async def test_invalid_occurrence_rejected_before_reading_input(args):
    shell = FakeShell()
    reads = []

    async def source():
        reads.append(True)
        yield b"a\n"

    _, io, _ = await handle_xargs(
        shell, [*args, "echo"], EvaluationContext(make_session()), source()
    )
    assert io.exit_code == 1
    assert reads == []
    assert shell.lines == []


@pytest.mark.asyncio
@pytest.mark.parametrize("procs", [0, 2])
@pytest.mark.parametrize("data", [b"a", b"a b"])
async def test_parallel_mode_forks_even_a_single_invocation(procs, data):
    parent = make_session()
    seed_var(parent, "X", "outer")
    seen = []

    async def execute(line, session_id, stdin=None, sink=None):
        current = get_current_session()
        assert current is not None
        assert current is not parent
        seen.append(current.env["X"])
        await session_view(current).set("X", line)

        async def stream(kind):
            await asyncio.sleep(0)
            assert get_current_session() is current
            yield f"{kind}:{current.env['X']}\n".encode()

        return IOResult(stdout=stream("out"), stderr=stream("err"))

    token = set_current_session(parent)
    try:
        out, io, _ = await handle_xargs(
            execute,
            [f"-P{procs}", "-n1", "echo"],
            EvaluationContext(parent),
            data,
        )
        assert get_current_session() is parent
        words = data.decode().split()
        assert (
            await materialize(out)
            == "".join(f"out:echo {w}\n" for w in words).encode()
        )
        assert (
            await materialize(io.stderr)
            == "".join(f"err:echo {w}\n" for w in words).encode()
        )
        assert seen == ["outer"] * len(words)
        assert parent.env["X"] == "outer"
    finally:
        reset_caller(token)


@pytest.mark.asyncio
async def test_parallel_mode_restores_parent_after_single_invocation_raises():
    parent = make_session()
    seed_var(parent, "X", "outer")

    async def execute(line, session_id, stdin=None, sink=None):
        current = get_current_session()
        assert current is not None
        await session_view(current).set("X", "inner")
        raise RuntimeError(f"command failed: {line}")

    token = set_current_session(parent)
    try:
        with pytest.raises(RuntimeError, match="command failed"):
            await handle_xargs(
                execute, ["-P2", "echo"], EvaluationContext(parent), b"a"
            )
        assert get_current_session() is parent
        assert parent.env["X"] == "outer"
    finally:
        reset_caller(token)


@pytest.mark.asyncio
async def test_parallel_abort_waits_for_the_input_and_joins_started_commands():
    # GNU sees a command end only when it reaps it, which it does not do
    # while it waits for input: `echo a` exits 255 while the input is
    # open, and xargs stops once the next command line comes, before it
    # runs, and waits for `echo b` (findutils 4.10).
    closed = asyncio.Event()
    a_ended = asyncio.Event()
    resumed = asyncio.Event()

    async def input_stream():
        try:
            yield b"a b "
            await a_ended.wait()
            resumed.set()
            yield b"c "
        finally:
            closed.set()

    lines: list[str] = []
    joined: list[str] = []

    async def execute(line, session_id, stdin=None, sink=None):
        lines.append(line)
        if line == "echo a":
            a_ended.set()
            return IOResult(exit_code=255)
        await resumed.wait()
        joined.append(line)
        return IOResult()

    _, io, _ = await asyncio.wait_for(
        handle_xargs(
            execute,
            ["-P2", "-n1", "echo"],
            EvaluationContext(make_session()),
            input_stream(),
        ),
        10,
    )
    assert io.exit_code == 124
    assert lines == ["echo a", "echo b"]
    assert joined == ["echo b"]
    assert closed.is_set()
    assert await materialize(io.stderr) == (
        b"xargs: echo: exited with status 255; aborting\n"
    )


async def _fails_past_the_pipe(line, **kwargs):
    return IOResult(
        stdout=b"x" * PIPE_CAPACITY * 2, stderr=b"oops\n", exit_code=1
    )


@pytest.mark.asyncio
async def test_early_close_kills_a_childs_next_write():
    # The reader leaves after the first chunk: the child's next write
    # meets the closed pipe and kills it, as SIGPIPE kills GNU's child, so
    # xargs says so and exits 125; what the child said stays.
    out, io, _ = await stream_xargs(
        _fails_past_the_pipe,
        ["echo"],
        EvaluationContext(make_session()),
        b"a",
    )
    await anext(out)
    await out.aclose()
    assert io.exit_code == 125
    assert await io.materialize_stderr() == (
        b"oops\nxargs: echo: terminated by signal 13\n"
    )


UNMATCHED_SINGLE = (
    b"xargs: unmatched single quote; by default quotes are special to "
    b"xargs unless you use the -0 option\n"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, data, codes, lines, stderr, exit_code",
    [
        # A line with no word on it does not end a line a blank carried on.
        (["-L1", "echo"], b"a \n\nb\n", [], ["echo a b"], b"", 0),
        # The -E word cut off by the end of input ends it only as the
        # first word of its line.
        (["-E", "STOP", "echo"], b"a\nSTOP", [], ["echo a"], b"", 0),
        (["-E", "STOP", "echo"], b"a STOP", [], ["echo a STOP"], b"", 0),
        (["-E", "STOP", "echo"], b"a \nSTOP", [], ["echo a STOP"], b"", 0),
        # An open quote at the end of input is an error once its word
        # holds a byte.
        (["echo"], b"x '", [], ["echo x"], b"", 0),
        (["-I{}", "echo", "{}"], b"x '", [], [], UNMATCHED_SINGLE, 1),
        (
            ["-I{}", "-s", "8", "echo", "x{}"],
            b"abcdef\n",
            [],
            [],
            b"xargs: command too long\n",
            1,
        ),
        (
            ["-I{}", "-s", "5", "echo"],
            b"abc\nb\n",
            [],
            ["echo"],
            b"xargs: argument line too long\n",
            1,
        ),
        (
            ["-I{}", "-s", "4", "echo", "{}"],
            b"a\n",
            [],
            [],
            b"xargs: cannot fit single argument within argument list "
            b"size limit\n",
            1,
        ),
        # -x drops the words gathered so far when xargs has to stop.
        (
            ["-x", "-n2", "echo"],
            b"a b c 'd\n",
            [],
            ["echo a b"],
            UNMATCHED_SINGLE,
            1,
        ),
        (
            ["-x", "-s", "11", "echo"],
            b"a bbbbbbbbbbbbbbbb\n",
            [],
            [],
            b"xargs: argument line too long\n",
            1,
        ),
        (
            ["-L3", "-s", "10", "echo"],
            b"a\nb\nc\n",
            [],
            [],
            b"xargs: argument list too long\n",
            1,
        ),
        # Every byte of a word cut at a NUL counts against -s.
        (
            ["-s", "20", "echo"],
            b"a\0bbbbbbbbbbbb c\n",
            [],
            ["echo a", "echo c"],
            b"xargs: WARNING: a NUL character occurred in the input.  It "
            b"cannot be passed through in the argument list.  Did you mean "
            b"to use the --null option?\n",
            0,
        ),
        (["-d", "\\x00ff", "echo"], b"ab\xffc", [], ["echo ab c"], b"", 0),
        # A command that failed outranks xargs's own error.
        (["echo"], b"a b 'c", [1], ["echo a b"], UNMATCHED_SINGLE, 123),
        (
            ["-L1", "echo"],
            b"a\nb 'c\n",
            [1],
            ["echo a"],
            UNMATCHED_SINGLE,
            123,
        ),
    ],
)
async def test_probed_gnu_behaviour(
    args, data, codes, lines, stderr, exit_code
):
    shell = FakeShell(exit_codes=codes)
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), data
    )
    assert shell.lines == lines
    assert (await materialize(io.stderr) or b"") == stderr
    assert io.exit_code == exit_code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "spec, message",
    [
        ("\\x411z", "character values must not exceed ff."),
        ("\\400z", "character values must not exceed 377."),
        ("\\0x41", "trailing characters x41 not recognised."),
        ("\\xg", "trailing characters g not recognised."),
    ],
)
async def test_delimiter_numeric_escapes_are_refused(spec, message):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["-d", spec, "echo"], EvaluationContext(make_session()), b"a"
    )
    assert io.exit_code == 1
    assert (
        await materialize(io.stderr)
        == (
            f"xargs: Invalid escape sequence {spec} in input delimiter "
            f"specification; {message}\n"
        ).encode()
    )
    assert shell.lines == []


@pytest.mark.asyncio
async def test_open_tty_shows_the_trace_first():
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["-o", "-t", "echo"], EvaluationContext(make_session()), b"a\n"
    )
    assert io.exit_code == 125
    assert (await materialize(io.stderr)).startswith(
        b"echo a\nxargs: '/dev/tty': No such device or address\n"
    )


LINE_TOO_LONG = b"xargs: argument line too long\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, lead",
    [
        (["echo"], b""),
        (["echo"], b"'"),
        (["-0", "echo"], b""),
        (["-d,", "echo"], b""),
        (["-I{}", "echo", "{}"], b""),
        (["-L1", "echo"], b""),
    ],
    ids=["word", "quoted", "null", "delimiter", "replace", "lines"],
)
async def test_an_endless_word_stops_at_the_size_limit(args, lead):
    # GNU 4.10 reports at the first byte past the limit and reads no
    # further: 131072 bytes, eight 16 KiB chunks, not the 16 MiB on offer.
    pulls = 0

    async def endless():
        nonlocal pulls
        yield lead
        for _ in range(1024):
            pulls += 1
            yield b"a" * 16384

    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), endless()
    )
    assert io.exit_code == 1
    assert await materialize(io.stderr) == LINE_TOO_LONG
    assert shell.lines == []
    assert pulls <= 9


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, data",
    [
        # The word is too long before the quote opens, or the NUL or the
        # -E word arrives.
        (["echo"], b"a" * 200000 + b"'b"),
        (["echo"], b"'" + b"a" * 200000 + b"\nb\n"),
        (["echo"], b"a" * 200000 + b"\0b\n"),
        (["-s", "100", "-E", "x" * 150, "echo"], b"x" * 150 + b" b\n"),
    ],
    ids=["quote-after", "newline-in-quote", "nul-after", "end-word"],
)
async def test_a_word_past_the_limit_ends_the_input_there(args, data):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), data
    )
    assert io.exit_code == 1
    assert await materialize(io.stderr) == LINE_TOO_LONG
    assert shell.lines == []


@pytest.mark.asyncio
async def test_replacement_size_is_counted_before_it_is_built():
    # 500 copies of a 100 KB line would be 50 MB before `command too long`.
    shell = FakeShell()
    tracemalloc.start()
    try:
        _, io, _ = await handle_xargs(
            shell,
            ["-I{}", "echo", "{}" * 500],
            EvaluationContext(make_session()),
            b"a" * 100000 + b"\n",
        )
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert io.exit_code == 1
    assert await materialize(io.stderr) == b"xargs: command too long\n"
    assert peak < 5 * 2**20


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, data, runs",
    [
        (["-I{}", "echo", "x{}"], b"a\n" * 1000, 1000),
        (["-n1", "echo"], b"a " * 1000, 1000),
        (["-L1", "echo"], b"a\n" * 1000, 1000),
        (["-0", "-n1", "echo"], b"a\0" * 1000, 1000),
        # Both commands come from the end of input: the word that does not
        # fit, then the rest.
        (["-s", "10", "echo"], b"aaaa bbbb", 2),
    ],
    ids=["replace", "args", "lines", "null", "end-of-input"],
)
async def test_one_command_is_built_ahead_of_the_one_running(
    monkeypatch, args, data, runs
):
    # GNU builds the next command while one runs and waits for a slot
    # with it, so one built command is held ahead of the one running,
    # however many one chunk of input makes.
    built = 0
    real_decode = xargs_module._decode_frame

    def counting_decode(raw, prefix):
        nonlocal built
        flags, items = real_decode(raw, prefix)
        built += sum(1 for item in items if isinstance(item, list))
        return flags, items

    monkeypatch.setattr(xargs_module, "_decode_frame", counting_decode)
    seen: list[int] = []

    async def execute(line, session_id, stdin=None, sink=None):
        seen.append(built)
        return IOResult()

    _, io, _ = await handle_xargs(
        execute, args, EvaluationContext(make_session()), data
    )
    assert io.exit_code == 0
    assert seen == [min(run + 1, runs) for run in range(1, runs + 1)]


NO_ROOM = (
    b"xargs: cannot fit single argument within argument list size limit\n"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, data, words",
    [
        # GNU 4.10 skips \v, \f and \r before a word and keeps them in one.
        (["echo"], b"\rfile\n", [["echo", "file"]]),
        (["echo"], b"\v\fa \r b\rc\n", [["echo", "a", "b\rc"]]),
        (["echo"], b"'\ra' b\n", [["echo", "\ra", "b"]]),
        (["echo"], b"a\\\rb\n", [["echo", "a\rb"]]),
        # Skipping one leaves the line's last blank in place for -L.
        (["-L1", "echo"], b"a \v\nb\n", [["echo", "a", "b"]]),
        (["-I{}", "echo", "<{}>"], b"\r\vfile\n", [["echo", "<file>"]]),
        (["-E", "STOP", "echo"], b"a \vSTOP b\n", [["echo", "a"]]),
        # 0x85 and 0xa0 are bytes like any other.
        (["echo"], b"\xa0a \x85\n", [["echo", "\udca0a", "\udc85"]]),
    ],
)
async def test_vt_ff_and_cr_are_skipped_only_before_a_word(args, data, words):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), data
    )
    assert shell.lines == [shell_join(line) for line in words]
    assert io.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, data, lines, stderr, code",
    [
        # With no room after the command, a word with bytes is too long
        # and an empty one cannot fit at all.
        (["-0", "-s", "5", "echo"], b"abc", [], LINE_TOO_LONG, 1),
        (["-d,", "-s", "5", "echo"], b"abc", [], LINE_TOO_LONG, 1),
        (["-s", "5", "echo"], b"abc", [], LINE_TOO_LONG, 1),
        (["-0", "-s", "5", "echo"], b"\0", [], NO_ROOM, 1),
        (["-d,", "-s", "5", "echo"], b",", [], NO_ROOM, 1),
        (["-s", "5", "echo"], b"''\n", [], NO_ROOM, 1),
        (["-0", "-s", "5", "echo"], b"", ["echo"], b"", 0),
        # -I measures a line as its bytes arrive, so a later empty line
        # passes where one byte would not.
        (["-I{}", "-s", "5", "echo"], b"a\n''\n", ["echo", "echo"], b"", 0),
        (["-I{}", "-s", "5", "echo"], b"a\nb\n", ["echo"], LINE_TOO_LONG, 1),
    ],
)
async def test_no_room_after_the_command(args, data, lines, stderr, code):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), data
    )
    assert shell.lines == lines
    assert (await materialize(io.stderr) or b"") == stderr
    assert io.exit_code == code


XARGS_KILLED = "xargs: bash: terminated by signal 13\n"


def _second_child(run: str) -> str:
    """An xargs line whose second child runs with its reader gone: the
    first is cut short as the reader leaves, exiting 141 of the pipe it
    runs.

    Args:
        run (str): what the second child runs.
    """
    return (
        "b='" + run + "'; printf 'a\\nb\\nc\\n' | xargs -n1 bash -c"
        ' "case \\$0 in a) yes | head -c 1000000;; b) $b;;'
        ' c) echo reached-c >&2;; esac" | head -n1; echo "${PIPESTATUS[*]}"'
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr"),
    [
        (
            _second_child('trap "" PIPE; echo second; exit 141'),
            "y\n0 123 0\n",
            "b: line 1: echo: write error: Broken pipe\nreached-c\n",
        ),
        (
            _second_child("echo second; echo after-b >&2"),
            "y\n0 125 0\n",
            XARGS_KILLED,
        ),
        (
            _second_child("yes | head -c 1000000"),
            "y\n0 123 0\n",
            "reached-c\n",
        ),
        (_second_child("seq 100000"), "y\n0 123 0\n", "reached-c\n"),
        (
            _second_child('seq 100000 | cat; echo "b=$?" >&2'),
            "y\n0 123 0\n",
            "b=141\nreached-c\n",
        ),
        (_second_child("exec seq 100000"), "y\n0 125 0\n", XARGS_KILLED),
        (
            _second_child('trap "echo x" EXIT; exit 0'),
            "y\n0 125 0\n",
            XARGS_KILLED,
        ),
        (
            _second_child('trap "sleep 0" EXIT; echo second'),
            "y\n0 125 0\n",
            XARGS_KILLED,
        ),
        (
            "printf '1\\n100000\\n3\\n' | xargs -n1 bash -c 'seq $0'"
            ' | head -n1; echo "${PIPESTATUS[*]}"',
            "1\n0 125 0\n",
            XARGS_KILLED,
        ),
    ],
)
async def test_a_signal_is_reported_only_for_a_child_that_died_of_it(
    line, stdout, stderr
):
    # A child dies of SIGPIPE when its own write meets the closed pipe,
    # or the program it execs does (`exec`, bash's lone command), and
    # xargs stops with 125; one that handled the write, or exits 141
    # because a program it ran died, failed with that status, and xargs
    # goes on to exit 123 (bash 5.2.37 and findutils 4.10 on
    # debian:stable-slim).
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await asyncio.wait_for(ws.shell(line), 30)
        assert (await io.stdout_str(), await io.stderr_str()) == (
            stdout,
            stderr,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_program_on_a_machine_dies_of_the_signal_as_the_child():
    # A machine's program takes the child's process, so its death is the
    # child's: once a run's write meets the closed pipe, xargs names the
    # signal and stops with 125 (findutils 4.10 on debian:stable-slim).
    dev = ScriptedMachine("dev", lambda line, data: ok(b"y\n" * 100000))
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.WRITE, machines={"dev": dev}
    )
    try:
        io = await asyncio.wait_for(
            ws.shell(
                "printf 'a\\nb\\n' | xargs -n1 tool | head -n1;"
                ' echo "${PIPESTATUS[*]}"'
            ),
            30,
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "y\n0 125 0\n",
            "xargs: tool: terminated by signal 13\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_path_exec_refuses_stops_with_126_as_spelled():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("echo x > /data/a.txt")
        result = await ws.shell("cd /data; echo a | xargs ./a.txt/child")
        assert await result.stderr_str() == (
            "xargs: ./a.txt/child: Not a directory\n"
        )
        assert result.exit_code == 126
        result = await ws.shell(
            "printf 'a\\nb\\nc\\n' | xargs -P2 -n1 /data/a.txt"
        )
        assert await result.stderr_str() == (
            "xargs: /data/a.txt: Permission denied\n"
        )
        assert result.exit_code == 126
    finally:
        await ws.close()


class LateStatRAM(RAMVFS):
    """Answers its next stat of ``/data/a.txt`` once ``late`` is set some
    loop turns after the call, as a backend's round trip can, so a run
    checked after it would finish its own check first."""

    late = False

    async def stat(self, path: PathSpec) -> FileStat:
        if self.late and path.virtual == "/data/a.txt":
            self.late = False
            for _ in range(100):
                await asyncio.sleep(0)
        return await super().stat(path)


@pytest.mark.asyncio
async def test_commands_are_tried_in_turn_so_the_first_refusal_stops():
    # GNU tries each command before it starts the next, so under -P the
    # first it cannot run stops it, and a later one is neither tried nor
    # traced, however long the first one's check takes.
    ram = LateStatRAM()
    ws = Workspace({"/data": ram}, mode=MountMode.WRITE)
    try:
        await ws.shell("echo x > /data/a.txt")
        ram.late = True
        result = await ws.shell(
            "printf 'a\\nb\\nc\\n' | xargs -t -P2 -n1 /data/a.txt"
        )
        assert await result.stderr_str() == (
            "/data/a.txt a\nxargs: /data/a.txt: Permission denied\n"
        )
        assert result.exit_code == 126
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["tool", "工具"])
async def test_a_program_its_machine_has_no_file_for_stops_with_127(name):
    # A machine reports a program it has no file for in the words xargs
    # handed the run (`xargs: NAME: No such file or directory`) and 127,
    # which stops xargs with GNU's 127 as an exec failure does, whatever
    # bytes the name takes.
    lines: list[str] = []
    said = f"xargs: {name}: No such file or directory\n".encode()

    async def execute(line, session_id, stdin=None, sink=None):
        lines.append(line)
        await sink.emit(Channel.STDERR, said)
        return IOResult(exit_code=127)

    _, io, _ = await handle_xargs(
        execute, ["-n1", name], EvaluationContext(make_session()), b"a b"
    )
    assert lines == [shell_join([name, "a"])]
    assert await materialize(io.stderr) == said
    assert io.exit_code == 127


EXITED = "xargs: sh: exited with status 255; aborting\n"
KILLED = "xargs: sh: terminated by signal 15\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("script", "stderr", "code"),
    [
        (
            '[ "$0" = b ] && touch /b; until [ -e /b ]; do sleep 0.01; done;'
            " exit 255",
            EXITED * 2,
            124,
        ),
        (
            'if [ "$0" = a ]; then until [ -e /b ]; do sleep 0.01; done;'
            " touch /a; exit 255; fi; touch /b;"
            " until [ -e /a ]; do sleep 0.01; done; sleep 0.2; kill -TERM $$",
            EXITED + KILLED,
            125,
        ),
        (
            'if [ "$0" = a ]; then until [ -e /b ]; do sleep 0.01; done;'
            " touch /a; kill -TERM $$; fi; touch /b;"
            " until [ -e /a ]; do sleep 0.01; done; sleep 0.2; exit 255",
            KILLED + EXITED,
            125,
        ),
    ],
)
async def test_each_command_that_stops_xargs_is_said(script, stderr, code):
    # Both commands run at once and each that exits 255 or dies of a
    # signal is said as it ends, so the second waits a moment past the
    # first's end; a signal's 125 outranks 255's 124 in either order
    # (findutils 4.10 on debian:stable-slim).
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await asyncio.wait_for(
            ws.shell(f"printf 'a\\nb\\n' | xargs -P2 -n1 sh -c '{script}'"),
            30,
        )
        assert (await io.stderr_str(), io.exit_code) == (stderr, code)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_refusal_found_after_another_command_ended_keeps_124():
    # The first command exits 255 while the second's check is still out
    # and finds the execute bit gone. GNU tried the second before it saw
    # the first end, so the refusal is said first and the 255 once xargs
    # waits for the first, and xargs ends with 124.
    checking = asyncio.Event()
    ended = asyncio.Event()
    modes = [0o755, 0o644]

    async def dispatch(op, path, *args, **kwargs):
        mode = modes.pop(0)
        if not modes:
            checking.set()
            await ended.wait()
            for _ in range(20):
                await asyncio.sleep(0)
        return FileStat(name="m", type=FileType.FILE, mode=mode), None

    async def execute(line, session_id, stdin=None, sink=None):
        await checking.wait()
        ended.set()
        return IOResult(exit_code=255)

    out, io, _ = await handle_xargs(
        execute,
        ["-P2", "-n1", "/m"],
        EvaluationContext(make_session()),
        b"a\nb\n",
        dispatch=dispatch,
        registry=MountRegistry(),
    )
    assert await materialize(io.stderr) == (
        b"xargs: /m: Permission denied\n"
        b"xargs: /m: exited with status 255; aborting\n"
    )
    assert io.exit_code == 124


@pytest.mark.asyncio
async def test_a_command_tried_before_another_ended_still_runs():
    # The first command exits 255 while the second's check is still out:
    # GNU had tried the second before it saw the first end, so it runs,
    # and xargs sees the first end before it tries the third, which it
    # does not run.
    checking = asyncio.Event()
    ended = asyncio.Event()
    stats = 0

    async def dispatch(op, path, *args, **kwargs):
        nonlocal stats
        stats += 1
        if stats == 2:
            checking.set()
            await ended.wait()
            for _ in range(20):
                await asyncio.sleep(0)
        return FileStat(name="m", type=FileType.FILE, mode=0o755), None

    async def execute(line, session_id, stdin=None, sink=None):
        if line != "/m a":
            return IOResult(stdout=f"{line[-1]}\n".encode())
        await checking.wait()
        for _ in range(20):
            await asyncio.sleep(0)
        ended.set()
        return IOResult(exit_code=255)

    out, io, _ = await handle_xargs(
        execute,
        ["-P3", "-n1", "/m"],
        EvaluationContext(make_session()),
        b"a\nb\nc\n",
        dispatch=dispatch,
        registry=MountRegistry(),
    )
    assert out == b"b\n"
    assert await materialize(io.stderr) == (
        b"xargs: /m: exited with status 255; aborting\n"
    )
    assert io.exit_code == 124


async def _chunked(data: bytes, sizes: list[int]):
    at = 0
    for size in sizes:
        if at >= len(data):
            break
        yield data[at : at + size]
        at += size
    if at < len(data):
        yield data[at:]


@pytest.mark.asyncio
async def test_n2_chunk_splits_quotes_escapes_multibyte_invalid_and_unterminated():
    sample = b"'a b' c d"
    expected = ["echo 'a b' c", "echo d"]
    for sizes in (
        [len(sample)],
        [1] * len(sample),
        [2, 3, 2, 2],
        [4, 5],
    ):
        shell = FakeShell()
        _, io, _ = await handle_xargs(
            shell,
            ["-n", "2", "echo"],
            EvaluationContext(make_session()),
            _chunked(sample, sizes),
        )
        assert shell.lines == expected
        assert io.exit_code == 0

    rich = b'"a\\b" \'\' "" e\\ f \xc3\xa9 \xf0\x9f\x98\x80 \xff\x85'
    expected_rich = [
        shell_join(["echo", "a\\b", ""]),
        shell_join(["echo", "", "e f"]),
        shell_join(["echo", "é", "😀"]),
        shell_join(["echo", "\udcff\udc85"]),
    ]
    for sizes in ([len(rich)], [1] * len(rich), [3, 1, 5, 2, 4, 2, 3, 2]):
        shell = FakeShell()
        _, io, _ = await handle_xargs(
            shell,
            ["-n", "2", "echo"],
            EvaluationContext(make_session()),
            _chunked(rich, sizes),
        )
        assert shell.lines == expected_rich
        assert io.exit_code == 0

    broken = b"'a b' c 'unterminated\n"
    for sizes in ([len(broken)], [1] * len(broken), [8, 4, 10]):
        shell = FakeShell()
        _, io, _ = await handle_xargs(
            shell,
            ["-n", "2", "echo"],
            EvaluationContext(make_session()),
            _chunked(broken, sizes),
        )
        assert shell.lines == ["echo 'a b' c"]
        assert io.exit_code == 1
        assert await materialize(io.stderr) == UNMATCHED_SINGLE


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, data, lines, stderr, code",
    [
        (["-n1", "-E", "STOP", "echo"], b"a\nSTOP", ["echo a"], b"", 0),
        (
            ["-I{}", "-E", "STOP", "echo", "{}"],
            b"a\nSTOP",
            ["echo a"],
            b"",
            0,
        ),
        (["-I", "", "echo"], b"a\n", ["echo"], b"", 0),
        (
            ["-I{}", "-s", "10", "e", "aaaa", "bbbb", "{}{}{}"],
            b"ccc\n",
            [],
            b"xargs: argument list too long\n",
            1,
        ),
        (
            ["-n", "99999999999999999999", "echo"],
            b"a b\n",
            ["echo a b"],
            b"",
            0,
        ),
    ],
)
async def test_mid_chunk_end_word_filler_order_and_huge_count(
    args, data, lines, stderr, code
):
    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, args, EvaluationContext(make_session()), data
    )
    assert shell.lines == lines
    assert (await materialize(io.stderr) or b"") == stderr
    assert io.exit_code == code


@pytest.mark.asyncio
async def test_no_room_refuses_before_reading_input():
    pulls = 0

    async def source():
        nonlocal pulls
        pulls += 1
        yield b"a\n"

    shell = FakeShell()
    _, io, _ = await handle_xargs(
        shell, ["-s", "3", "echo"], EvaluationContext(make_session()), source()
    )
    assert pulls == 0
    assert shell.lines == []
    assert io.exit_code == 1
    assert await materialize(io.stderr) == NO_ROOM


@pytest.mark.asyncio
@pytest.mark.parametrize("procs, max_pulled", [(1, 2), (2, 3)])
async def test_gated_slow_child_bounds_read_ahead(procs, max_pulled):
    pulled = 0
    started = asyncio.Event()
    release = asyncio.Event()
    seen_pulled: list[int] = []

    async def source():
        nonlocal pulled
        for index in range(10):
            pulled += 1
            yield f"item{index}\n".encode()

    async def execute(line, session_id, stdin=None, sink=None):
        seen_pulled.append(pulled)
        if len(seen_pulled) <= procs:
            if len(seen_pulled) == procs:
                started.set()
            await release.wait()
        return IOResult(stdout=f"{line}\n".encode())

    out, io, _ = await stream_xargs(
        execute,
        [f"-P{procs}", "-n1", "echo"],
        EvaluationContext(make_session()),
        source(),
    )
    reader = asyncio.ensure_future(materialize(out))
    await asyncio.wait_for(started.wait(), 5)
    for _ in range(10):
        await asyncio.sleep(0)
    assert pulled <= max_pulled
    release.set()
    result = await asyncio.wait_for(reader, 5)
    assert io.exit_code == 0
    assert len(result.splitlines()) == 10


async def _failing_close_source():
    try:
        yield b"a\nb\nc\n"
        yield b"d\n"
    finally:
        raise RuntimeError("source close failed")


async def _failing_read():
    yield b"a\n"
    raise IsADirectoryError(21, "Is a directory")


@pytest.mark.asyncio
async def test_stream_closes_before_rejecting_source_and_next_run_succeeds(
    monkeypatch,
):
    opened: list[OpenStream] = []
    real_open = xargs_module.open_stream

    def tracking_open(kind, config):
        stream = real_open(kind, config)
        opened.append(stream)
        return stream

    monkeypatch.setattr(xargs_module, "open_stream", tracking_open)

    shell = FakeShell(exit_codes=[255, 0])
    with pytest.raises(RuntimeError, match="source close failed"):
        await handle_xargs(
            shell,
            ["-n1", "sh"],
            EvaluationContext(make_session()),
            _failing_close_source(),
        )
    assert shell.lines == ["sh a"]
    assert len(opened) == 1
    assert not opened[0].live

    next_shell = FakeShell()
    _, io, _ = await handle_xargs(
        next_shell, ["-n1", "echo"], EvaluationContext(make_session()), b"ok\n"
    )
    assert next_shell.lines == ["echo ok"]
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_failure_modes_preserve_effects_and_subsequent_runs():
    # Read failure (IsADirectoryError) ends input, runs earlier batches,
    # exits 1 with `error closing file`, and leaves the next invocation clean.
    effects: list[str] = []

    async def record(line, session_id, stdin=None, sink=None):
        effects.append(line)
        return IOResult()

    _, io, _ = await handle_xargs(
        record,
        ["-n1", "touch"],
        EvaluationContext(make_session()),
        _failing_read(),
    )
    assert effects == ["touch a"]
    assert io.exit_code == 1
    assert await materialize(io.stderr) == b"xargs: error closing file\n"

    # Cancellation during slow child cleans up and leaves the next invocation clean.
    started = asyncio.Event()

    async def slow(line, session_id, stdin=None, sink=None):
        effects.append(f"start:{line}")
        started.set()
        await asyncio.Event().wait()
        return IOResult()

    out, _, _ = await stream_xargs(
        slow, ["-n1", "sleep"], EvaluationContext(make_session()), b"1 2\n"
    )
    task = asyncio.ensure_future(materialize(out))
    await asyncio.wait_for(started.wait(), 5)
    task.cancel()
    await asyncio.wait({task})
    assert task.cancelled()
    assert effects == ["touch a", "start:sleep 1"]

    next_shell = FakeShell()
    _, io, _ = await handle_xargs(
        next_shell,
        ["-n2", "echo"],
        EvaluationContext(make_session()),
        b"'a b' c d",
    )
    assert next_shell.lines == ["echo 'a b' c", "echo d"]
    assert io.exit_code == 0
