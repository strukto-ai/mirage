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

import errno
import logging
from collections.abc import Callable
from typing import Any, cast

import pytest

import mirage.workspace.executor.builtins.condition.condition as condition_module
from mirage.errors.fs import eacces, efbig, fs_error
from mirage.errors.types import FsCondition
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.policy import PolicyDenied
from mirage.types import ContentType, FileStat, FileType, MountMode, PathSpec
from mirage.utils.clock import Clock, ManualClock
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.builtins.condition import CondContext, eval_flat
from mirage.workspace.files import Files
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.session import SessionState
from tests.fixtures.fault_ram import FaultRAM


class _StubNamespace:
    """Namespace stand-in with no symlinks."""

    def symlink_targets(self) -> dict[str, str]:
        return {}

    def is_link(self, path: str) -> bool:
        return False

    def follow(self, path: str) -> str:
        return path

    def follow_parent(self, path: str) -> str:
        return path

    def session_links(
        self, session: SessionState | None = None
    ) -> "_StubNamespace":
        return self


class _StubSession:
    """Session stand-in exposing only what the evaluator touches."""

    cwd = "/data"
    env: dict[str, str] = {}
    arrays: dict[str, list[str]] = {}


class _PrefixStoreDispatch:
    """Mimics a prefix store (s3/gridfs/hf/nextcloud): stat never sees
    directories and readdir answers a missing path with a listing
    instead of raising.

    Args:
        listing (list[str]): what readdir returns for every path.
    """

    def __init__(self, listing: list[str]) -> None:
        self.listing = listing

    async def __call__(
        self, op: str, scope: PathSpec, **kwargs: Any
    ) -> tuple[Any, IOResult]:
        if op == "stat":
            raise FileNotFoundError(scope.virtual)
        if op == "readdir":
            return self.listing, IOResult()
        raise AssertionError(op)


class _UnknownSizeDispatch:
    """Mimics an API backend (dropbox/gdrive/box) whose stat reports
    size-unknown for a regular file.

    Args:
        content (ByteSource | OSError): what read returns, or raises.
    """

    def __init__(self, content: ByteSource | OSError) -> None:
        self.content = content

    async def __call__(
        self, op: str, scope: PathSpec, **kwargs: Any
    ) -> tuple[Any, IOResult]:
        if op == "stat":
            stat = FileStat(
                name="x",
                size=None,
                type=FileType.FILE,
                content=ContentType.TEXT,
            )
            return stat, IOResult()
        if op == "read":
            if isinstance(self.content, OSError):
                raise self.content
            return self.content, IOResult()
        raise AssertionError(op)


class _FailingStatDispatch:
    """Fails every stat with one condition, as a store refusing a key does.

    Args:
        fail (Callable): builds the error for the path stat was asked.
    """

    def __init__(self, fail: Callable[[PathSpec], Exception]) -> None:
        self.fail = fail

    async def __call__(
        self, op: str, scope: PathSpec, **kwargs: Any
    ) -> tuple[Any, IOResult]:
        if op == "stat":
            raise self.fail(scope)
        raise AssertionError(op)


def _stub_ctx(dispatch: Any) -> CondContext:
    """Build a CondContext around a stub dispatch.

    Args:
        dispatch (Any): fake op dispatcher.
    """
    return CondContext(
        dispatch=dispatch,
        namespace=cast(Namespace, _StubNamespace()),
        session=cast(SessionState, _StubSession()),
        name="test",
    )


async def _workspace() -> Workspace:
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /data/sub")
    await ws.shell("tee /data/plain.txt > /dev/null", stdin=b"y\n")
    await ws.shell("cd /data")
    return ws


async def _rc(ws: Workspace, cmd: str) -> int:
    io = await ws.shell(cmd)
    return io.exit_code


@pytest.mark.asyncio
async def test_f_relative_resolves_against_cwd():
    ws = await _workspace()
    assert await _rc(ws, "test -f plain.txt") == 0


@pytest.mark.asyncio
async def test_f_relative_missing():
    ws = await _workspace()
    assert await _rc(ws, "test -f missing.txt") == 1


@pytest.mark.asyncio
async def test_f_relative_with_dotdot():
    ws = await _workspace()
    await ws.shell("cd /data/sub")
    assert await _rc(ws, "test -f ../plain.txt") == 0


@pytest.mark.asyncio
async def test_d_relative_resolves_against_cwd():
    ws = await _workspace()
    assert await _rc(ws, "test -d sub") == 0


@pytest.mark.asyncio
async def test_d_relative_missing():
    ws = await _workspace()
    assert await _rc(ws, "test -d nosuch") == 1


@pytest.mark.asyncio
async def test_f_absolute_unchanged():
    ws = await _workspace()
    assert await _rc(ws, "test -f /data/plain.txt") == 0


@pytest.mark.asyncio
async def test_f_empty_operand_false():
    ws = await _workspace()
    assert await _rc(ws, 'test -f ""') == 1


@pytest.mark.asyncio
async def test_bracket_form_relative():
    ws = await _workspace()
    assert await _rc(ws, "[ -f plain.txt ]") == 0


@pytest.mark.asyncio
async def test_negation_relative():
    ws = await _workspace()
    assert await _rc(ws, "test ! -f missing.txt") == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cmd,rc",
    [
        ("[ -e /data/plain.txt ]", 0),
        ("[ -e /data/sub ]", 0),
        ("[ -e /data/nope ]", 1),
        ("[ -s /data/plain.txt ]", 0),
        ("[ -s /data/nope ]", 1),
        ("[ -f /data/sub ]", 1),
        ("[ -d /data/plain.txt ]", 1),
        ("[ -r /data/plain.txt ]", 0),
        ("[ -w /data/plain.txt ]", 0),
        ("[ -x /data/plain.txt ]", 1),
        ("[ -x /data/sub ]", 0),
        ("[ -r /data/nope ]", 1),
    ],
)
async def test_file_unary_operators(cmd: str, rc: int):
    ws = await _workspace()
    assert await _rc(ws, cmd) == rc


@pytest.mark.asyncio
async def test_s_empty_file_false():
    ws = await _workspace()
    await ws.shell("printf '' > /data/zero.txt")
    assert await _rc(ws, "[ -s /data/zero.txt ]") == 1


@pytest.mark.asyncio
async def test_e_missing_on_prefix_store_false():
    ctx = _stub_ctx(_PrefixStoreDispatch([]))
    assert await eval_flat(ctx, ["-e", "/data/znope"]) is False
    assert await eval_flat(ctx, ["-d", "/data/znope"]) is False
    assert await eval_flat(ctx, ["-s", "/data/znope"]) is False


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "expr, expected",
    [
        (["-e", "/data/b"], False),
        (["-f", "/data/b"], False),
        (["-r", "/data/b"], False),
        (["-s", "/data/b"], False),
        (["!", "-e", "/data/b"], True),
        (["/data/a", "-nt", "/data/b"], False),
    ],
)
async def test_a_refused_stat_reads_as_absent(expr, expected):
    # GNU bash 5.2: a file test whose stat fails EACCES is false, silently.
    ctx = _stub_ctx(_FailingStatDispatch(eacces))
    assert await eval_flat(ctx, expr) is expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "op, told", [("-e", "no stat for"), ("-h", "no link at")]
)
async def test_a_refused_stat_is_told_at_debug(caplog, op, told):
    ctx = _stub_ctx(
        _FailingStatDispatch(lambda path: fs_error(path, FsCondition.EBUSY))
    )
    with caplog.at_level(logging.DEBUG):
        assert await eval_flat(ctx, [op, "/data/b"]) is False
    (record,) = caplog.records
    assert record.levelno == logging.DEBUG
    assert record.getMessage().startswith(f"file test: {told} /data/b: ")


@pytest.mark.asyncio
async def test_a_stat_refused_eperm_reads_as_absent():
    ctx = _stub_ctx(
        _FailingStatDispatch(lambda path: fs_error(path, FsCondition.EPERM))
    )
    assert await eval_flat(ctx, ["-e", "/data/b"]) is False


@pytest.mark.asyncio
async def test_a_policy_refusal_stays_loud():
    # A store's refusal reads as false; a policy's keeps its own line.
    ctx = _stub_ctx(
        _FailingStatDispatch(
            lambda path: PolicyDenied(
                errno.EACCES, "Permission denied", path.virtual
            )
        )
    )
    with pytest.raises(PolicyDenied):
        await eval_flat(ctx, ["-e", "/data/b"])


@pytest.mark.asyncio
async def test_a_failing_stat_other_than_a_refusal_still_raises():
    ctx = _stub_ctx(
        _FailingStatDispatch(lambda path: fs_error(path, FsCondition.EIO))
    )
    with pytest.raises(OSError):
        await eval_flat(ctx, ["-e", "/data/b"])


@pytest.mark.asyncio
async def test_e_and_d_answer_from_the_stat_alone():
    # A stat's miss is final, as a lookup's ENOENT is: a store's stat
    # describes a directory deeper keys imply, so a listing never stands
    # in for it.
    ctx = _stub_ctx(_PrefixStoreDispatch(["a.txt"]))
    assert await eval_flat(ctx, ["-e", "/data/sub"]) is False
    assert await eval_flat(ctx, ["-d", "/data/sub"]) is False


@pytest.mark.asyncio
async def test_s_unknown_size_reads_content():
    empty = _stub_ctx(_UnknownSizeDispatch(b""))
    assert await eval_flat(empty, ["-s", "/data/zte.txt"]) is False
    full = _stub_ctx(_UnknownSizeDispatch(b"x"))
    assert await eval_flat(full, ["-s", "/data/zt.txt"]) is True


@pytest.mark.asyncio
async def test_s_unknown_size_reads_one_chunk_and_closes_the_read():
    pulled: list[bytes] = []
    closed: list[bool] = []

    async def body():
        try:
            for part in (b"x" * 10, b"y" * 10):
                pulled.append(part)
                yield part
        finally:
            closed.append(True)

    ctx = _stub_ctx(_UnknownSizeDispatch(body()))
    assert await eval_flat(ctx, ["-s", "/data/zt.txt"]) is True
    assert (pulled, closed) == ([b"x" * 10], [True])


@pytest.mark.asyncio
async def test_s_a_file_too_large_to_render_is_nonempty():
    ctx = _stub_ctx(_UnknownSizeDispatch(efbig("/data/zbig.jsonl")))
    assert await eval_flat(ctx, ["-s", "/data/zbig.jsonl"]) is True


@pytest.mark.asyncio
async def test_e_unknown_size_no_read():
    # -e/-f must answer from stat alone; only -s may hydrate.
    ctx = _stub_ctx(_UnknownSizeDispatch(b""))
    assert await eval_flat(ctx, ["-e", "/data/zte.txt"]) is True
    assert await eval_flat(ctx, ["-f", "/data/zte.txt"]) is True


@pytest.mark.asyncio
async def test_x_true_after_chmod():
    ws = await _workspace()
    await ws.shell("chmod +x /data/plain.txt")
    assert await _rc(ws, "[ -x /data/plain.txt ]") == 0


@pytest.mark.asyncio
async def test_symlink_L_and_dangling():
    ws = await _workspace()
    await ws.shell(
        "ln -s /data/plain.txt /data/zl && ln -s /data/nope /data/zd"
    )
    assert await _rc(ws, "[ -L /data/zl ]") == 0
    assert await _rc(ws, "[ -h /data/zl ]") == 0
    assert await _rc(ws, "[ -L /data/plain.txt ]") == 1
    assert await _rc(ws, "[ -L /data/zd ]") == 0
    assert await _rc(ws, "[ -e /data/zd ]") == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cmd,rc",
    [
        ("[ a = a ]", 0),
        ("[ a = b ]", 1),
        ("[ a == a ]", 0),
        ("[ a != b ]", 0),
        ("[ abc = a* ]", 1),
        ("[ 1 -eq 1 ]", 0),
        ("[ 010 -eq 10 ]", 0),
        ("[ -1 -lt 0 ]", 0),
        ("[ -n x -a -n y ]", 0),
        ("[ -n x -a -z x ]", 1),
        ("[ -z x -o -n y ]", 0),
        ("[ -z x -o -z y ]", 1),
        ("[ -z x -o -n x -a -z y ]", 1),
        ("[ a = a -a b = b ]", 0),
        ("[ a = a -a b = c ]", 1),
        ("[ ! -e /data/nope ]", 0),
        ("[ ! a = a ]", 1),
        ("[ ! '' ]", 0),
        ("[ hello ]", 0),
        ("[ '' ]", 1),
        ("[ ]", 1),
        ("[ -e ]", 0),
        ("test hello", 0),
        ("test", 1),
    ],
)
async def test_flat_arity_and_combinators(cmd: str, rc: int):
    ws = await _workspace()
    assert await _rc(ws, cmd) == rc


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cmd,message",
    [
        ("[ x -bogus y ]", "[: -bogus: binary operator expected"),
        ("[ -bogus x ]", "[: -bogus: unary operator expected"),
        ("[ a = b c ]", "[: too many arguments"),
        ("[ x -eq 1 ]", "[: x: integer expression expected"),
        ("[ 1 -eq x ]", "[: x: integer expression expected"),
        ("test x -eq 1", "test: x: integer expression expected"),
    ],
)
async def test_flat_errors_exit_two(cmd: str, message: str):
    ws = await _workspace()
    io = await ws.shell(cmd)
    assert io.exit_code == 2
    assert message in await io.stderr_str()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cmd,rc",
    [
        ("[[ abc == a* ]]", 0),
        ("[[ abc == b* ]]", 1),
        ("[[ abc == 'a*' ]]", 1),
        ("[[ 'a*' == 'a*' ]]", 0),
        ("[[ ab == a? ]]", 0),
        ("[[ abc == a? ]]", 1),
        ("[[ abc == [ab]* ]]", 0),
        ("[[ abc != a* ]]", 1),
        ("[[ abc != b* ]]", 0),
        ("[[ abc =~ ^a.c$ ]]", 0),
        ("[[ abc =~ b ]]", 0),
        ("[[ abc =~ ^b ]]", 1),
        ("[[ 'ab cd' =~ 'b c' ]]", 0),
        ("[[ axc =~ 'a.c' ]]", 1),
        ("[[ -n x && -n y ]]", 0),
        ("[[ -n x && -z x ]]", 1),
        ("[[ -z x || -n y ]]", 0),
        ("[[ ! -n x ]]", 1),
        ("[[ ( -z x || -n y ) && -n z ]]", 0),
        ("[[ a < b ]]", 0),
        ("[[ b < a ]]", 1),
        ("[[ b > a ]]", 0),
        ("[[ 1 -lt 2 ]]", 0),
        ("[[ 1+1 -eq 2 ]]", 0),
        ("[[ zqx9 -eq 0 ]]", 0),
        ("[[ -e /data/plain.txt ]]", 0),
        ("[[ -f /data/sub ]]", 1),
    ],
)
async def test_double_bracket_semantics(cmd: str, rc: int):
    ws = await _workspace()
    assert await _rc(ws, cmd) == rc


@pytest.mark.asyncio
async def test_double_bracket_arith_variable():
    ws = await _workspace()
    io = await ws.shell("n=3; [[ n -eq 3 ]]; echo $?")
    assert await io.stdout_str() == "0\n"


@pytest.mark.asyncio
async def test_single_bracket_word_splits_expansion():
    ws = await _workspace()
    io = await ws.shell("v='a b'; [ $v = 'a b' ]; echo $?")
    assert io.exit_code == 0
    assert await io.stdout_str() == "2\n"
    assert "too many arguments" in await io.stderr_str()


@pytest.mark.asyncio
async def test_no_entry_is_a_socket():
    ws = await _workspace()
    io = await ws.shell("[ -S /data/plain.txt ]")
    assert io.exit_code == 1
    assert await io.stderr_str() == ""


@pytest.mark.asyncio
async def test_if_integration():
    ws = await _workspace()
    io = await ws.shell(
        "if [ -e /data/plain.txt ]; then echo yes; else echo no; fi"
    )
    assert await io.stdout_str() == "yes\n"
    io = await ws.shell("if [[ plain.txt == *.txt ]]; then echo yes; fi")
    assert await io.stdout_str() == "yes\n"


@pytest.mark.parametrize(
    "test,exit_code",
    [
        ("[[ $x == *zzz* ]]", 1),
        ("[[ $x == *ZZZ ]]", 1),
        ("[[ $x != *zzz* ]]", 0),
        ("[[ $x == a*+(b) ]]", 0),
        ("[[ $x =~ a{0,3000}b$ ]]", 0),
        ("shopt -s nocasematch; [[ $x == A*B ]]", 0),
        ("case $x in *zzz*) false;; a*b) true;; *) false;; esac", 0),
    ],
)
@pytest.mark.asyncio
async def test_a_long_value_is_matched_whole(test, exit_code):
    ws = await _workspace()
    line = f"printf -v x '%0100000d' 0; x=${{x//0/a}}b; {test}"
    assert (await ws.shell(line)).exit_code == exit_code


class _ClockSeen(Files):
    seen: list[Clock | None] = []

    def __init__(self, *args: Any, clock: Clock | None = None, **kwargs: Any):
        _ClockSeen.seen.append(clock)
        super().__init__(*args, clock=clock, **kwargs)


@pytest.mark.asyncio
async def test_a_test_reads_links_on_the_workspace_clock(monkeypatch):
    monkeypatch.setattr(condition_module, "Files", _ClockSeen)
    _ClockSeen.seen = []
    clock = ManualClock()
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE, clock=clock)
    try:
        await ws.shell("[ -e /data ]")
    finally:
        await ws.close()
    assert _ClockSeen.seen and all(c is clock for c in _ClockSeen.seen)


GNU_TEST_REFUSALS = [
    (
        [
            ("stat", "/d/e", "EACCES"),
            ("readdir", "/d", "EACCES"),
            ("read_tree", "/d", "EACCES"),
            ("arm", "/.arm", "ENOENT"),
        ],
        "mkdir d d/e; test -e .arm; test -d d/e; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_TEST_REFUSALS
)
async def test_test_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU bash 5.2 (debian:stable-slim) run as an unprivileged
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


GNU_STDIN_LINKS = [
    (
        "test -L /dev/stdin; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "test -L /dev/fd/0 < /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "test -L /dev/fd/0 <&-; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "test -h /dev/stdin <&-; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "test -L /missing/../dev/stdin; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "test -L /dev/stdin/.; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "ln -s x lnk; test -L missing/../lnk; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "ln -s x lnk; test -L ./lnk; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; ln -s x lnk; test -L d/../lnk; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "ln -s . lnk; test -L lnk/.; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf a > f; ln -s x lnk; test -L f/../lnk; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf a > f; test -f /missing/../dev/stdin < f; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf a > f; test -e /dev/stdin/. < f; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir d; test -d /dev/stdin/. < d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; test -L /dev/stdin/. < d; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir d; ln -s d l; test -L l/../l; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_STDIN_LINKS
)
async def test_test_sees_the_stdin_names_as_linux_links(
    line, stdout, stderr, status
):
    # Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
    # fresh directory: /dev/stdin is root's link to /proc/self/fd/0, and
    # /dev/fd/0 the owner's link to what the descriptor has open, gone
    # with none open.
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
