import asyncio
import errno

import pytest

from mirage.commands.builtin.generic.tee import (
    PipeErrors,
    TeeFlags,
    parse_flags,
    tee_generic,
)
from mirage.io.types import materialize
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM


def _spec(path: str) -> PathSpec:
    return PathSpec.from_str_path(path)


class _SdkError(Exception):
    """What a remote backend actually raises on a failed write.

    ``core/s3/fs/write.py`` forwards botocore's ``ClientError`` and
    ``core/gridfs/fs/write.py`` pymongo's ``PyMongoError`` straight out of
    ``put_object`` / ``upload_from_stream``; neither is an ``OSError``.
    The TypeScript sink rejects with a plain ``Error`` for the same
    reason, so both suites drive the loop with a non-filesystem failure.
    """


def _sink(fail: frozenset[str] = frozenset()):
    written: dict[str, bytes] = {}

    async def _write(p, d):
        if p.mount_path in fail:
            raise _SdkError("disk full")
        written[p.mount_path] = await materialize(d)

    return written, _write


async def _empty(_p):
    if False:
        yield b""


@pytest.mark.parametrize(
    ("flags", "stop", "pipe_errors"),
    [
        ({}, False, PipeErrors.SIGNAL),
        ({"p": True}, False, PipeErrors.IGNORE),
        ({"output_error": True}, False, PipeErrors.IGNORE),
        ({"output_error": "warn"}, False, PipeErrors.REPORT),
        ({"output_error": "warn-nopipe"}, False, PipeErrors.IGNORE),
        ({"output_error": "exit"}, True, PipeErrors.REPORT),
        ({"output_error": "exit-nopipe"}, True, PipeErrors.IGNORE),
    ],
)
def test_parse_flags_reads_both_axes(flags, stop, pipe_errors):
    # -p and a bare --output-error are warn-nopipe. The -nopipe half
    # leaves a pipe whose reader has gone unreported, and with neither
    # option a write into one is SIGPIPE.
    assert parse_flags(flags) == TeeFlags(
        stop_on_error=stop, pipe_errors=pipe_errors
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error",
    [OSError("disk full"), _SdkError("An error occurred (AccessDenied)")],
)
async def test_a_write_error_is_diagnosed_and_stdout_still_copied(error):
    async def _write(_p, _d):
        raise error

    source, io = await tee_generic(
        [_spec("/a.txt"), _spec("/b.txt")],
        (),
        read_stream=_empty,
        write_bytes=_write,
        stdin=b"hello",
        flags={},
    )
    assert await materialize(source) == b"hello"
    assert io.exit_code == 1
    assert await materialize(io.stderr) == (
        f"tee: /a.txt: {error}\ntee: /b.txt: {error}\n".encode()
    )


@pytest.mark.asyncio
async def test_every_operand_is_written_and_reported():
    # GNU 9.7: `printf x | tee a b c` puts x in all three. Both generics
    # used to write paths[0] and silently drop the rest, while the spec
    # declared a variadic rest operand.
    written, write = _sink()
    source, io = await tee_generic(
        [_spec("/a"), _spec("/b"), _spec("/c")],
        (),
        read_stream=_empty,
        write_bytes=write,
        stdin=b"hi",
        flags={},
    )
    assert written == {"/a": b"hi", "/b": b"hi", "/c": b"hi"}
    assert await materialize(source) == b"hi"
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_one_bad_operand_does_not_stop_the_others():
    # GNU pins: `tee p bad q` writes p and q, diagnoses bad, exits 1.
    written, write = _sink(frozenset({"/bad"}))
    source, io = await tee_generic(
        [_spec("/p"), _spec("/bad"), _spec("/q")],
        (),
        read_stream=_empty,
        write_bytes=write,
        stdin=b"x",
        flags={},
    )
    assert written == {"/p": b"x", "/q": b"x"}
    assert io.exit_code == 1
    assert await materialize(io.stderr) == b"tee: /bad: disk full\n"
    assert await materialize(source) == b"x"


@pytest.mark.asyncio
async def test_output_error_exit_stops_at_the_first_failure():
    written, write = _sink(frozenset({"/bad"}))
    _source, io = await tee_generic(
        [_spec("/p"), _spec("/bad"), _spec("/q")],
        (),
        read_stream=_empty,
        write_bytes=write,
        stdin=b"x",
        flags={"output_error": "exit"},
    )
    assert written == {"/p": b"x"}
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_an_output_that_fails_to_empty_is_the_one_reported():
    written, write = _sink(frozenset({"/denied"}))

    async def _stat(p: PathSpec) -> FileStat:
        kind = FileType.DIRECTORY if p.virtual == "/dir" else FileType.FILE
        return FileStat(name=p.virtual[1:], type=kind)

    source, io = await tee_generic(
        [_spec("/good"), _spec("/denied"), _spec("/dir")],
        (),
        read_stream=_empty,
        write_bytes=write,
        stdin=b"x",
        flags={"output_error": "exit"},
        stat=_stat,
    )
    assert source is None
    assert written == {"/good": b""}
    assert io.exit_code == 1
    assert await materialize(io.stderr) == b"tee: /denied: disk full\n"


@pytest.mark.asyncio
async def test_a_refused_probe_leaves_the_open_to_the_write():
    written, write = _sink()

    async def _stat(p: PathSpec) -> FileStat:
        if p.virtual == "/locked":
            raise PermissionError(errno.EACCES, "Permission denied")
        return FileStat(name=p.virtual[1:], type=FileType.FILE)

    source, io = await tee_generic(
        [_spec("/good"), _spec("/locked")],
        (),
        read_stream=_empty,
        write_bytes=write,
        stdin=b"x",
        flags={"output_error": "exit"},
        stat=_stat,
    )
    assert await materialize(source) == b"x"
    assert written == {"/good": b"x", "/locked": b"x"}
    assert io.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "outputs,append,refused,written,stderr",
    [
        (
            ["/good", "/locked"],
            False,
            {"/locked"},
            {"/good": b""},
            b"tee: /locked: disk full\n",
        ),
        (
            ["/locked", "/gone/x"],
            True,
            set(),
            {"/locked": b""},
            b"tee: /gone/x: No such file or directory\n",
        ),
        (["/bad", "/locked"], False, {"/bad"}, {}, b"tee: /bad: disk full\n"),
    ],
)
async def test_an_unprobed_output_is_opened_in_order_before_any_data(
    outputs, append, refused, written, stderr
):
    sunk, write = _sink(frozenset(refused))

    async def _stat(p: PathSpec) -> FileStat:
        if p.virtual == "/locked":
            raise PermissionError(errno.EACCES, "Permission denied")
        if p.virtual.startswith("/gone"):
            raise FileNotFoundError(errno.ENOENT, "No such file or directory")
        return FileStat(name=p.virtual[1:], type=FileType.FILE)

    source, io = await tee_generic(
        [_spec(o) for o in outputs],
        (),
        read_stream=_empty,
        write_bytes=write,
        stdin=b"x",
        flags={"output_error": "exit", "append": append},
        stat=_stat,
    )
    assert source is None
    assert sunk == written
    assert io.exit_code == 1
    assert await materialize(io.stderr) == stderr


class _QuietInput:
    def __init__(self) -> None:
        self.closed = False

    def __aiter__(self) -> "_QuietInput":
        return self

    async def __anext__(self) -> bytes:
        await asyncio.Event().wait()
        raise StopAsyncIteration

    async def aclose(self) -> None:
        self.closed = True


@pytest.mark.asyncio
async def test_a_refused_open_ends_exit_mode_while_the_input_is_quiet():
    async def _refuse(_p, _data):
        raise PermissionError(errno.EACCES, "Permission denied")

    async def _stat(p: PathSpec) -> FileStat:
        return FileStat(name=p.virtual[1:], type=FileType.FILE)

    stdin = _QuietInput()
    source, io = await tee_generic(
        [_spec("/locked")],
        (),
        read_stream=_empty,
        write_bytes=_refuse,
        stdin=stdin,
        flags={"output_error": "exit"},
        stat=_stat,
    )
    assert await asyncio.wait_for(materialize(source), 5) == b""
    assert io.exit_code == 1
    assert await materialize(io.stderr) == b"tee: /locked: Permission denied\n"
    assert stdin.closed


@pytest.mark.asyncio
async def test_a_native_append_skips_the_read_modify_write():
    appended: dict[str, bytes] = {}
    written, write = _sink()

    async def _append(p, d):
        appended[p.mount_path] = d

    _source, io = await tee_generic(
        [_spec("/n")],
        (),
        read_stream=_empty,
        write_bytes=write,
        append_bytes=_append,
        stdin=b"add",
        flags={"append": True},
    )
    assert appended == {"/n": b"add"}
    assert written == {}


@pytest.mark.asyncio
async def test_without_a_native_append_it_reads_and_rewrites():
    written, write = _sink()

    async def _old(_p):
        yield b"old"

    _source, io = await tee_generic(
        [_spec("/n")],
        (),
        read_stream=_old,
        write_bytes=write,
        stdin=b"add",
        flags={"append": True},
    )
    assert written == {"/n": b"oldadd"}


async def _missing(p):
    raise FileNotFoundError(p.mount_path)
    yield b""


@pytest.mark.asyncio
async def test_appending_to_a_missing_file_writes_only_the_input():
    written, write = _sink()

    _source, io = await tee_generic(
        [_spec("/n")],
        (),
        read_stream=_missing,
        write_bytes=write,
        stdin=b"add",
        flags={"append": True},
    )
    assert written == {"/n": b"add"}
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_a_streamed_append_to_a_missing_file_writes_only_the_input():
    written: dict[str, bytes] = {}

    async def _write(p, d):
        written[p.mount_path] = await materialize(d)

    async def _stdin():
        yield b"add"

    source, io = await tee_generic(
        [_spec("/n")],
        (),
        read_stream=_missing,
        write_bytes=_write,
        stdin=_stdin(),
        flags={"append": True},
    )
    assert await materialize(source) == b"add"
    assert written == {"/n": b"add"}
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_a_read_only_mount_runs_tee_and_refuses_its_file_operand():
    # With no operand tee only copies stdin to stdout, so a read-only cwd
    # runs it like any reader. With one, the copy still reaches stdout and
    # the file is refused at its write, as GNU tee reports it.
    vfs = RAMVFS()
    ws = Workspace({"/ro/": (vfs, MountMode.READ)})
    bare = await ws.shell("cd /ro && tee", stdin=b"x\n")
    assert (bare.exit_code, await bare.materialize_stdout(), bare.stderr) == (
        0,
        b"x\n",
        None,
    )
    named = await ws.shell("tee /ro/out.txt", stdin=b"x\n")
    assert (
        named.exit_code,
        await named.materialize_stdout(),
        named.stderr,
    ) == (1, b"x\n", b"tee: /ro/out.txt: Read-only file system\n")
    assert vfs._store.files == {}


def test_tee_a(env):
    env.create_file("f.txt", b"first\n")
    env.run("tee -a /data/f.txt", stdin=b"second\n")
    result = env.run("cat /data/f.txt")
    assert "first" in result and "second" in result


GNU_TEE = [
    (
        "printf a | tee f; cat f",
        "aa",
        "",
        0,
    ),
    (
        "printf a > f; printf b | tee -a f; cat f",
        "bab",
        "",
        0,
    ),
    (
        "printf a | tee f g; cat f g",
        "aaa",
        "",
        0,
    ),
    (
        "printf a | tee nope/x f; echo rc=$?; cat f",
        "arc=1\na",
        "tee: nope/x: No such file or directory\n",
        0,
    ),
    (
        "printf 'x\\n' | tee f f; cat f",
        "x\nx\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee -a f f; cat f",
        "x\nx\nx\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee f g h > /dev/null; cat f g h",
        "x\nx\nx\n",
        "",
        0,
    ),
    (
        "mkdir d; printf 'x\\n' | tee d; echo rc=$?",
        "x\nrc=1\n",
        "tee: d: Is a directory\n",
        0,
    ),
    (
        "printf 'x\\n' | tee nope/f; echo rc=$?",
        "x\nrc=1\n",
        "tee: nope/f: No such file or directory\n",
        0,
    ),
    (
        "printf 'x\\n' | tee -p f; cat f",
        "x\nx\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee --output-error=warn f; cat f",
        "x\nx\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee --output-error=exit f",
        "x\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee --output-error=exit-nopipe f",
        "x\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee --output-error=warn-nopipe f",
        "x\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee --output-error=bogus f; echo rc=$?",
        "rc=1\n",
        "tee: invalid argument 'bogus' for '--output-error'\n"
        "Valid arguments are:\n"
        "  - 'warn'\n"
        "  - 'warn-nopipe'\n"
        "  - 'exit'\n"
        "  - 'exit-nopipe'\n"
        "Try 'tee --help' for more information.\n",
        0,
    ),
    (
        "printf 'x\\n' | tee --output-error f",
        "x\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee -i f; cat f",
        "x\nx\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee --append f; "
        "printf 'y\\n' | tee --append f; "
        "cat f",
        "x\ny\nx\ny\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee",
        "x\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee -",
        "x\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | tee - f; cat f",
        "x\nx\n",
        "",
        0,
    ),
    (
        "mkdir d; printf 'x\\n' | tee f d g; echo rc=$?; cat f g",
        "x\nrc=1\nx\nx\n",
        "tee: d: Is a directory\n",
        0,
    ),
    (
        "printf 'x\\n' | tee f/g; echo rc=$?",
        "x\nrc=1\n",
        "tee: f/g: No such file or directory\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_TEE)
async def test_tee_answers_as_gnu_coreutils_does(line, stdout, stderr, status):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


GNU_TEE_REFUSALS = [
    (
        [
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
        ],
        "mkdir d; echo a | tee d/g; echo rc=$?",
        "a\nrc=1\n",
        "tee: d/g: Permission denied\n",
        0,
    ),
    (
        [
            ("write", "/d/o", "EACCES"),
            ("create", "/d/o", "EACCES"),
            ("append", "/d/o", "EACCES"),
        ],
        "mkdir d; echo a | tee -a d/o; echo rc=$?",
        "a\nrc=1\n",
        "tee: d/o: Permission denied\n",
        0,
    ),
    (
        [
            ("append", "/g", "EACCES"),
            ("write", "/g", "EACCES"),
        ],
        "printf a > h; mv h g; echo b | tee -a g; echo rc=$?; cat g",
        "b\nrc=1\na",
        "tee: g: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_TEE_REFUSALS
)
async def test_tee_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
    # user, each line in a fresh directory after a chmod that makes its
    # refusals; here the mount refuses the same calls instead.
    ws = Workspace({"/data": FaultRAM(faults)}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, stderr, status)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "code", "out", "err"),
    [
        (
            "tee $'no\\xff'/x < f",
            1,
            b"b\na\n",
            b"tee: no\xff/x: No such file or directory\n",
        ),
        (
            "cat f | tee $'no\\xff'/x",
            1,
            b"b\na\n",
            b"tee: no\xff/x: No such file or directory\n",
        ),
    ],
)
async def test_a_name_that_is_not_utf8_is_said_as_typed(
    line: str, code: int, out: bytes, err: bytes
):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC)
    try:
        await ws.shell(
            "cd /data; printf 'b\\na\\n' > f; printf 'a\\nb\\n' > $'g\\xff'"
        )
        io = await ws.shell(line)
        assert (
            io.exit_code,
            await io.materialize_stdout(),
            await io.materialize_stderr(),
        ) == (code, out, err)
    finally:
        await ws.close()
