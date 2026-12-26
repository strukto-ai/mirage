import asyncio

import pytest

from mirage.context import get_current_evaluation
from mirage.execution.process.table import ProcessTable
from mirage.io import IOResult
from mirage.io.types import materialize
from mirage.shell.console import Channel, JobConsole
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.builtins.timeout.constants import FORK_FAILED
from mirage.workspace.executor.builtins.timeout.timeout import (
    duration_seconds,
    handle_timeout,
    parse_signal,
    signal_name,
)
from mirage.workspace.session.session import SessionState
from mirage.workspace.types import ExecutionNode


class FakeShell:
    def __init__(
        self,
        delay: float = 0.0,
        exit_code: int = 0,
        early: bytes = b"",
        killed: int | None = None,
    ):
        self.lines: list[str] = []
        self.stdins: list[bytes | None] = []
        self.delay = delay
        self.exit_code = exit_code
        self.early = early
        # The signal a native program the line runs dies of once it slept.
        self.killed = killed

    async def __call__(
        self,
        line: str,
        session_id: str,
        stdin: bytes | None = None,
        sink: JobConsole | None = None,
    ) -> IOResult:
        self.lines.append(line)
        self.stdins.append(stdin)
        if sink is not None and self.early:
            await sink.emit(Channel.STDOUT, self.early)
        if self.delay:
            # The line's program, which a signal its shell ignores stops.
            shell = get_current_evaluation().frame.shell
            assert shell is not None
            _, signal = await shell.program(lambda: asyncio.sleep(self.delay))
            if signal is not None:
                return IOResult(exit_code=128 + signal)
            if self.killed is not None:
                shell.program_signaled(self.killed)
                return IOResult(exit_code=128 + self.killed)
        return IOResult(stdout=b"done\n", exit_code=self.exit_code)


TRY = b"Try 'timeout --help' for more information.\n"


def make_context() -> EvaluationContext:
    return EvaluationContext(SessionState(session_id="s1"))


async def timed(*args, **kwargs) -> tuple[bytes, IOResult, ExecutionNode]:
    # timeout streams its command's stdout, and its status settles once
    # that stream is drained, as the shell's barriers drain it.
    stdout, io, node = await handle_timeout(*args, **kwargs)
    return await materialize(stdout), io, node


def test_duration_seconds_units():
    assert duration_seconds("1") == 1.0
    assert duration_seconds("0.5") == 0.5
    assert duration_seconds("2s") == 2.0
    assert duration_seconds("2m") == 120.0
    assert duration_seconds("1h") == 3600.0
    assert duration_seconds("1d") == 86400.0
    assert duration_seconds(".5") == 0.5


def test_duration_seconds_reads_c_floats():
    assert duration_seconds("1e-1") == 0.1
    assert duration_seconds(".1s") == 0.1
    assert duration_seconds(" 0.1") == 0.1
    assert duration_seconds("0x1p-3") == 0.125
    assert duration_seconds("inf") == float("inf")
    assert duration_seconds("infinitys") == float("inf")
    assert duration_seconds("-0") == 0


def test_duration_seconds_rejects_garbage():
    assert duration_seconds("xx") is None
    assert duration_seconds("-1") is None
    assert duration_seconds("1x") is None
    assert duration_seconds("") is None
    assert duration_seconds("1ss") is None
    assert duration_seconds("1,5") is None
    assert duration_seconds("1e") is None
    assert duration_seconds("nan") is None


@pytest.mark.parametrize(
    "operand, number",
    [
        ("TERM", 15),
        ("sigint", 2),
        ("Sigterm", 15),
        ("SIG9", 9),
        ("IOT", 6),
        ("EXIT", 0),
        ("0", 0),
        ("143", 15),
        ("256", 0),
        ("265", 9),
        ("319", 63),
        ("32", 32),
        ("RTMIN", 34),
        ("rtmin+1", 35),
        ("RTMIN 2", 36),
        ("RTMIN+30", 64),
        ("SIGRTMAX", 64),
        ("RTMAX-30", 34),
        ("FOO", None),
        ("", None),
        ("65", None),
        ("193", None),
        ("255", None),
        ("0x9", None),
        ("9x", None),
        ("sig65", None),
        ("RTMIN+31", None),
        ("RTMIN+ 2", None),
        ("RTMAX+1", None),
        ("2147483648", None),
        ("CLD", 17),
        ("io", 29),
        ("SIGPOLL", 29),
        ("09", 9),
        ("128", 0),
        ("192", 64),
        ("384", None),
        ("576", 64),
        ("2147483392", 0),
        ("SIG128", None),
        ("+9", None),
        (" 9", None),
        ("TERM ", None),
        ("EMT", None),
        ("SIGSIGTERM", None),
        ("RTMIN\t2", 36),
        ("RTMIN2", 36),
        ("RTMAX2", None),
        ("RTMIN-1", None),
        ("RTMAX-030", 34),
        ("RTMIN+1 ", None),
    ],
)
def test_parse_signal(operand, number):
    assert parse_signal(operand) == number


def test_parse_signal_reads_numbers_past_the_int_digit_limit():
    # GNU 9.7 reads 5,000 leading zeros as nothing, and 5,000 digits as
    # no signal.
    zeros, nines = "0" * 5000, "9" * 5000
    assert parse_signal(f"{zeros}9") == 9
    assert parse_signal(f"SIG{zeros}9") == 9
    assert parse_signal(f"{zeros}265") == 9
    assert parse_signal(f"RTMIN+{zeros}2") == 36
    assert parse_signal(nines) is None
    assert parse_signal(f"RTMIN+{nines}") is None


@pytest.mark.parametrize(
    "number, name",
    [
        (15, "TERM"),
        (6, "ABRT"),
        (17, "CHLD"),
        (29, "POLL"),
        (0, "EXIT"),
        (32, "32"),
        (34, "RTMIN"),
        (40, "RTMIN+6"),
        (49, "RTMIN+15"),
        (50, "RTMAX-14"),
        (64, "RTMAX"),
        (16, "STKFLT"),
        (31, "SYS"),
        (33, "33"),
    ],
)
def test_signal_name(number, name):
    assert signal_name(number) == name


@pytest.mark.asyncio
async def test_command_finishing_in_time_passes_through():
    shell = FakeShell(exit_code=3)
    stdout, io, _ = await timed(shell, ["5", "wc", "-l"], make_context())
    assert shell.lines == ["wc -l"]
    assert io.exit_code == 3
    assert stdout == b"done\n"


# The line writes as it runs, so an overrun keeps what it had printed, as
# GNU's leaves it on the terminal.
@pytest.mark.asyncio
async def test_overrun_keeps_what_the_line_wrote():
    shell = FakeShell(delay=1.0, early=b"early\n")
    stdout, io, _ = await timed(shell, ["0.05", "sleep", "1"], make_context())
    assert (stdout, io.exit_code) == (b"early\n", 124)


@pytest.mark.asyncio
async def test_overrun_exits_124():
    shell = FakeShell(delay=1.0)
    _, io, node = await timed(shell, ["0.05", "sleep", "1"], make_context())
    assert io.exit_code == 124
    assert node.exit_code == 124


@pytest.mark.asyncio
async def test_invalid_duration_exits_125():
    shell = FakeShell()
    _, io, _ = await timed(shell, ["xx", "sleep", "1"], make_context())
    assert io.exit_code == 125
    assert (
        await materialize(io.stderr)
    ) == b"timeout: invalid time interval 'xx'\n" + TRY
    assert shell.lines == []


@pytest.mark.asyncio
async def test_missing_operand_exits_125():
    shell = FakeShell()
    _, io, _ = await timed(shell, ["5"], make_context())
    assert io.exit_code == 125
    assert await materialize(io.stderr) == TRY


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, message",
    [
        (["-s"], b"timeout: option requires an argument -- 's'\n"),
        (["--signal"], b"timeout: option '--signal' requires an argument\n"),
        (["--si"], b"timeout: option '--signal' requires an argument\n"),
        (
            ["--=x", "1", "true"],
            b"timeout: option '--=x' is ambiguous; possibilities: "
            b"'--foreground' '--kill-after' '--preserve-status' '--signal' "
            b"'--verbose' '--help' '--version'\n",
        ),
        (
            ["--v", "1", "true"],
            b"timeout: option '--v' is ambiguous; "
            b"possibilities: '--verbose' '--version'\n",
        ),
        (
            ["--preserve-status=x", "1", "true"],
            b"timeout: option '--preserve-status' doesn't allow an argument\n",
        ),
        (["-x", "1", "true"], b"timeout: invalid option -- 'x'\n"),
        (["-s", "FOO", "1", "true"], b"timeout: 'FOO': invalid signal\n"),
        (["-k", "x", "1", "true"], b"timeout: invalid time interval 'x'\n"),
    ],
)
async def test_option_refusals_exit_125(args, message):
    shell = FakeShell()
    _, io, _ = await timed(shell, args, make_context())
    assert io.exit_code == 125
    assert await materialize(io.stderr) == message + TRY
    assert shell.lines == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, code, said",
    [
        (["0.05"], 124, b""),
        (
            ["-v", "0.05"],
            124,
            b"timeout: sending signal TERM to command 'sleep'\n",
        ),
        (["-p", "0.05"], 143, b""),
        (["-p", "-s", "INT", "0.05"], 130, b""),
        (["-s", "KILL", "0.05"], 137, b""),
        (["-p", "-s", "QUIT", "0.05"], 131, b""),
        (["-s", "32", "0.05"], 160, b""),
        (["-f", "-s", "32", "0.05"], 124, b""),
        (["-f", "-p", "-s", "33", "0.05"], 161, b""),
        (
            ["-v", "-s", "CONT", "-k", "0.05", "0.05"],
            137,
            b"timeout: sending signal CONT to command 'sleep'\n"
            b"timeout: sending signal KILL to command 'sleep'\n",
        ),
        (
            ["-v", "-f", "-s", "STOP", "-k", "0.05", "0.05"],
            137,
            b"timeout: sending signal STOP to command 'sleep'\n"
            b"timeout: sending signal KILL to command 'sleep'\n",
        ),
        (
            ["-v", "-s", "CHLD", "-k", "0.05", "0.05"],
            137,
            b"timeout: sending signal CHLD to command 'sleep'\n"
            b"timeout: sending signal KILL to command 'sleep'\n",
        ),
    ],
)
async def test_signal_outcomes(args, code, said):
    shell = FakeShell(delay=1.0)
    _, io, node = await timed(shell, [*args, "sleep", "1"], make_context())
    assert io.exit_code == code
    assert node.exit_code == code
    assert (await materialize(io.stderr) or b"") == said


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, code",
    [
        (["-s", "CONT"], 124),
        (["-s", "0"], 124),
        (["-s", "TSTP"], 124),
        (["-f", "-s", "CHLD"], 124),
        (["-p", "-s", "CONT"], 3),
    ],
)
async def test_ignored_signals_let_the_command_finish(args, code):
    shell = FakeShell(delay=0.2, exit_code=3)
    stdout, io, _ = await timed(
        shell, [*args, "0.05", "sleep"], make_context()
    )
    assert io.exit_code == code
    assert stdout == b"done\n"


# A program that outlives the deadline's signal and then dies of another
# ends timeout with KILL's status, as GNU's does, and with the signal under
# --preserve-status; any other signal is the deadline's 124.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "args, killed, code",
    [
        (["-s", "CONT"], 9, 137),
        (["-p", "-s", "CONT"], 9, 137),
        (["-s", "CONT"], 10, 124),
        (["-p", "-s", "CONT"], 10, 138),
    ],
)
async def test_a_program_signalled_after_the_deadline(args, killed, code):
    shell = FakeShell(delay=0.2, killed=killed)
    _, io, _ = await timed(shell, [*args, "0.05", "sleep"], make_context())
    assert io.exit_code == code


@pytest.mark.asyncio
async def test_stopped_timeout_never_returns():
    shell = FakeShell(delay=0.05)
    with pytest.raises(asyncio.TimeoutError):
        await asyncio.wait_for(
            timed(shell, ["-s", "STOP", "0.01", "sleep"], make_context()),
            timeout=0.3,
        )


@pytest.mark.asyncio
async def test_command_reads_timeouts_stdin():
    shell = FakeShell()
    await timed(shell, ["1", "cat"], make_context(), b"hi\n")
    assert shell.stdins == [b"hi\n"]


@pytest.mark.asyncio
async def test_quoting_survives_rejoin():
    shell = FakeShell()
    await timed(shell, ["1", "grep", "a b", "f.txt"], make_context())
    assert shell.lines == ["grep 'a b' f.txt"]


class StreamingShell:
    """A shell whose command prints a line, then never finishes."""

    async def __call__(
        self,
        line: str,
        session_id: str,
        stdin: bytes | None = None,
        sink: JobConsole | None = None,
    ) -> IOResult:
        async def forever():
            yield b"first\n"
            await asyncio.sleep(10)
            yield b"never\n"

        return IOResult(stdout=forever())


class ComplainingShell:
    """A shell whose command reports an operand on stderr, then never
    finishes, as ``tail -F missing`` does."""

    async def __call__(
        self,
        line: str,
        session_id: str,
        stdin: bytes | None = None,
        sink: JobConsole | None = None,
    ) -> IOResult:
        async def forever():
            await asyncio.sleep(10)
            yield b"never\n"

        return IOResult(
            stdout=forever(), stderr=b"tail: nope: No such file or directory\n"
        )


@pytest.mark.asyncio
async def test_overrun_keeps_the_stderr_the_command_had_produced():
    stdout, io, _ = await timed(
        ComplainingShell(), ["0.1", "tail", "-F", "nope"], make_context()
    )
    assert io.exit_code == 124
    assert stdout == b""
    assert io.stderr == b"tail: nope: No such file or directory\n"


@pytest.mark.asyncio
async def test_overrun_keeps_what_the_command_had_printed():
    stdout, io, _ = await timed(
        StreamingShell(), ["0.1", "tail", "-f"], make_context()
    )
    assert io.exit_code == 124
    assert stdout == b"first\n"


async def _warns_then_finishes(
    line: str,
    session_id: str,
    stdin: bytes | None = None,
    sink: JobConsole | None = None,
) -> IOResult:
    assert sink is not None
    await sink.emit(Channel.STDERR, b"warn\n")
    await asyncio.sleep(0.2)
    return IOResult()


# A run that finishes after a deadline whose signal it ignores (CONT)
# reports what it wrote on stderr once.
@pytest.mark.asyncio
async def test_a_run_finishing_past_an_ignored_deadline_reports_stderr_once():
    _, io, _ = await timed(
        _warns_then_finishes,
        ["-s", "CONT", "0.05", "sleep", "1"],
        make_context(),
    )
    assert (io.exit_code, await materialize(io.stderr)) == (124, b"warn\n")


# The command's stdout is timeout's own, so its reader sees each write as
# it happens, and a reader that leaves early ends the run, as a write to a
# closed pipe ends GNU's command.
@pytest.mark.asyncio
async def test_output_goes_out_as_the_command_writes_it():
    stdout, io, _ = await handle_timeout(
        StreamingShell(), ["5", "tail", "-f"], make_context()
    )
    assert not isinstance(stdout, bytes) and stdout is not None
    chunks = aiter(stdout)
    assert await asyncio.wait_for(anext(chunks), 1) == b"first\n"
    await asyncio.wait_for(chunks.aclose(), 1)


# A reader that leaves with the command's first bytes, before the loop has
# turned, ends the command as well.
@pytest.mark.asyncio
async def test_a_reader_gone_at_the_first_write_ends_the_command():
    processes = ProcessTable()
    stdout, io, _ = await handle_timeout(
        FakeShell(delay=60, early=b"a\n"),
        ["9", "x"],
        make_context(),
        processes=processes,
    )
    assert not isinstance(stdout, bytes) and stdout is not None
    assert await anext(stdout) == b"a\n"
    await stdout.aclose()
    assert (processes.live(), io.exit_code) == ((), 141)


# The command's stderr goes where the statement writes as it writes it,
# once the stdout before it has been handed on, so the two keep the order
# GNU's command wrote them in where they meet.
@pytest.mark.asyncio
async def test_the_commands_stderr_keeps_its_place_among_its_output():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "timeout 5 sh -c 'echo err >&2; echo out; echo err2 >&2' 2>&1"
        )
        assert await io.stdout_str() == "err\nout\nerr2\n"
    finally:
        await ws.close()


# timeout signals its command's whole process group, so the jobs the
# command started end at the deadline too; --foreground signals the
# command alone, and a job ignores INT. The two deadlines a job outlives
# give its shell a second to reach its `&`: a shell signalled before it
# has forked leaves no job, and at 0.05 a loaded runner got there first.
@pytest.mark.asyncio
async def test_the_deadline_stops_the_jobs_its_command_started():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "timeout 0.05 sh -c 'sleep 30 & sleep 30'; echo $?; "
            "timeout --foreground 1 sh -c 'sleep 31 & sleep 30'; "
            "echo $?; timeout -s INT 1 sh -c 'sleep 32 & sleep 30'; "
            "echo $?; ps -o args"
        )
        out = (await io.stdout_str()).splitlines()
    finally:
        await ws.close()
    assert out[:3] == ["124", "124", "124"]
    assert "sleep 30" not in out
    assert "sleep 31" in out and "sleep 32" in out


# The signal ends find and xargs with the command they run, so neither
# says how that ended.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "timeout 0.2 find / -exec sh -c 'sleep 30' \\;",
        "echo a | timeout 0.2 xargs sh -c 'sleep 30'",
    ],
)
async def test_the_deadline_ends_a_program_with_the_command_it_runs(line):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(line)
        assert (io.exit_code, await io.stderr_str()) == (124, "")
    finally:
        await ws.close()


# A job's shell ignores INT, but what it forks right now takes it, so the
# job goes on past it with 130: a program, a subshell whole, and each
# stage of a pipeline still running, one that ended keeping its status. A
# function or a builtin the job's shell runs (`f &`) ends with it. The
# deadline gives the jobs two seconds to reach their programs, and the
# line then waits for the files they write, not a fixed time, so a loaded
# runner changes neither side of the INT.
@pytest.mark.asyncio
async def test_an_int_ends_the_program_a_job_runs_and_the_job_goes_on():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "timeout -s INT 2 sh -c '{ sleep 30; echo $? > /a; } & "
            "{ sleep 30 | cat; echo ${PIPESTATUS[@]} > /b; } & "
            "sleep 30 && : || echo $? > /c & "
            "{ true | sleep 30 | true; echo ${PIPESTATUS[@]} > /e; } & "
            "{ (sleep 30; echo in > /f); echo $? > /g; } & "
            "f() { sleep 30; echo > /d; }; f & sleep 30'; "
            "for i in $(seq 200); do test -s /a && test -s /b && "
            "test -s /c && test -s /e && test -s /g && break; sleep 0.05; "
            "done; cat /a /b /c /e /g; test -e /d || test -e /f; echo $?"
        )
        out = (await io.stdout_str()).splitlines()
        err = await io.stderr_str()
    finally:
        await ws.close()
    assert (out, err) == (["130", "130 130", "130", "0 130 0", "130", "1"], "")


# Every bash shell ignores QUIT, a job's and a function job's alike, so
# timeout's QUIT ends only the program each job runs right now. The line
# waits for the jobs' files as the INT case does.
@pytest.mark.asyncio
async def test_a_quit_ends_the_program_a_job_runs_and_every_job_goes_on():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "timeout -s QUIT 2 sh -c '{ sleep 30; echo $? > /a; } & "
            "f() { sleep 30; echo $? > /d; }; f & sleep 30'; "
            "for i in $(seq 200); do test -s /a && test -s /d && break; "
            "sleep 0.05; done; cat /a /d"
        )
        out = (await io.stdout_str()).splitlines()
        err = await io.stderr_str()
    finally:
        await ws.close()
    assert (out, err) == (["131", "131"], "")


@pytest.mark.asyncio
async def test_a_session_at_its_process_cap_cannot_start_the_command():
    ws = Workspace({"/": RAMVFS()}, processes={"max": 1})
    try:
        io = await ws.shell("timeout 1 true")
        assert io.exit_code == 125
        assert await materialize(io.stderr) == FORK_FAILED
    finally:
        await ws.close()
