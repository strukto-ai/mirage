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
from collections.abc import AsyncIterator

import pytest

from mirage.commands.builtin.generic import diff as diff_mod
from mirage.commands.builtin.generic.diff import (
    DiffFlags,
    diff,
    parse_flags,
    quote_header_name,
    read_flags,
    switch_words,
)
from mirage.commands.spec import SPECS
from mirage.core.api.errors import ApiError
from mirage.errors.types import CommandTimeoutError
from mirage.io.errors import MemoryExhausted, PipeClosed
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.stream import OutputStream
from mirage.io.types import IOResult, materialize
from mirage.policy.constants import ALL_COMMANDS
from mirage.rs.diff_types import DiffOptions, PairResult
from mirage.types import FileStat, FileType, Limit, MountMode, PathSpec
from mirage.utils.errors import MirageAbortError
from mirage.utils.timezone import resolve_tz
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.command.flags import (
    parse_flags as parse_line_flags,
)
from tests.fixtures.fault_ram import FaultRAM


def _operand(raw: str, virtual: str) -> PathSpec:
    return PathSpec(
        virtual=virtual,
        directory=virtual,
        vfs_path=virtual.removeprefix("/d/"),
        raw_path=raw,
    )


DASH = _operand("-", "/d/-")
DEV_STDIN = PathSpec.from_str_path("/dev/stdin", "")
DIRS = {"/d/sub": ["x"], "/d/sub2": ["x", "y"]}


@pytest.mark.asyncio
async def test_brief_comparison_reads_inputs_larger_than_the_default_budget():
    read_bytes = 0

    async def read(path):
        nonlocal read_bytes
        chunk = b"x" * 16384
        for _ in range(2176):
            read_bytes += len(chunk)
            yield chunk

    async def run():
        out, io = await diff(
            [_operand("a", "/d/a"), _operand("b", "/d/b")],
            stream=read,
            readdir_fn=_readdir,
            stat_fn=_stat,
            flags=DiffFlags(DiffOptions(brief=True)),
        )
        assert await materialize(out) == b""
        assert io.exit_code == 0

    await run_with_memory(MemoryBudget(32 << 20, lambda: 0), run())
    assert read_bytes == 68 << 20


@pytest.mark.asyncio
async def test_brief_answers_from_sizes_and_stops_at_the_first_difference():
    read_bytes = 0
    files = {"/d/a": b"x" * 5000, "/d/b": b"x" * 5001, "/d/c": b"y" * 5000}

    async def read(path: PathSpec) -> AsyncIterator[bytes]:
        nonlocal read_bytes
        data = files[path.virtual]
        for at in range(0, len(data), 1000):
            read_bytes += 1000
            yield data[at : at + 1000]

    async def size_of(path: PathSpec) -> int | None:
        return len(files[path.virtual])

    for other, read_total, sizes in (("b", 0, size_of), ("c", 2000, None)):
        read_bytes = 0
        out, io = await diff(
            [_operand("a", "/d/a"), _operand(other, f"/d/{other}")],
            stream=read,
            readdir_fn=_readdir,
            stat_fn=_stat,
            flags=DiffFlags(DiffOptions(brief=True)),
            size_of=sizes,
        )
        assert (
            await materialize(out) == f"Files a and {other} differ\n".encode()
        )
        assert (io.exit_code, read_bytes) == (1, read_total)


async def _readdir(path: PathSpec) -> list[str]:
    return DIRS[path.virtual]


async def _stat(path: PathSpec) -> FileStat:
    kind = FileType.DIRECTORY if path.virtual in DIRS else FileType.FILE
    return FileStat(name=path.virtual.rsplit("/", 1)[-1], type=kind)


@pytest.mark.asyncio
async def test_two_stdin_operands_are_one_file():
    async def unread(path: PathSpec) -> bytes:
        raise AssertionError(f"read {path.virtual}")

    out, io = await diff(
        [DASH, DEV_STDIN],
        stream=unread,
        readdir_fn=_readdir,
        stat_fn=_stat,
        flags=DiffFlags(),
        stdin=b"abc",
    )
    assert (out, io.exit_code) == (None, 0)


@pytest.mark.asyncio
async def test_a_missing_operand_is_named_before_either_is_read():
    async def unread(path: PathSpec) -> bytes:
        raise AssertionError(f"read {path.virtual}")

    async def stat(path: PathSpec) -> FileStat:
        if path.virtual == "/d/gone":
            raise FileNotFoundError(
                2, "No such file or directory", path.virtual
            )
        return FileStat(name=path.virtual, type=FileType.FILE)

    out, io = await diff(
        [_operand("slow", "/d/slow"), _operand("gone", "/d/gone")],
        stream=unread,
        readdir_fn=_readdir,
        stat_fn=stat,
        flags=DiffFlags(),
    )
    assert (out, io.exit_code, io.stderr) == (
        None,
        2,
        b"diff: gone: No such file or directory\n",
    )


@pytest.mark.asyncio
async def test_each_operand_that_fails_its_stat_is_named():
    async def unread(path: PathSpec) -> bytes:
        raise AssertionError(f"read {path.virtual}")

    async def stat(path: PathSpec) -> FileStat:
        if path.virtual == "/d/gone":
            raise FileNotFoundError(
                2, "No such file or directory", path.virtual
            )
        raise NotADirectoryError(20, "Not a directory", path.virtual)

    out, io = await diff(
        [_operand("gone", "/d/gone"), _operand("f/child", "/d/f/child")],
        stream=unread,
        readdir_fn=_readdir,
        stat_fn=stat,
        flags=DiffFlags(new_file=True, new_first=True),
    )
    assert (out, io.exit_code, io.stderr) == (
        None,
        2,
        b"diff: gone: No such file or directory\n"
        b"diff: f/child: Not a directory\n",
    )


@pytest.mark.asyncio
async def test_a_read_failing_mid_stream_is_trouble_and_closes_its_input():
    closed: list[str] = []

    async def read(path: PathSpec) -> AsyncIterator[bytes]:
        try:
            yield b"x\n"
            if path.virtual == "/d/a":
                raise PermissionError(13, "Permission denied", path.virtual)
            yield b"y\n"
        finally:
            closed.append(path.virtual)

    failed = [_operand("a", "/d/a"), _operand("b", "/d/b")]
    out, io = await diff(
        failed,
        stream=read,
        readdir_fn=_readdir,
        stat_fn=_stat,
        flags=DiffFlags(),
    )
    assert (out, io.exit_code) == (None, 2)
    assert await materialize(io.stderr) == b"diff: a: Permission denied\n"
    assert closed == ["/d/a"]
    same = [_operand("b", "/d/b"), _operand("c", "/d/c")]
    out, io = await diff(
        same,
        stream=read,
        readdir_fn=_readdir,
        stat_fn=_stat,
        flags=DiffFlags(),
    )
    assert io.exit_code == 0
    assert closed == ["/d/a", "/d/b", "/d/c"]


def test_switch_words_keep_the_option_words_as_typed():
    assert switch_words(["-ru", "--exclude", ".git", "a", "b", "-x*.log"]) == [
        "-ru",
        "--exclude",
        ".git",
        "-x*.log",
    ]
    assert switch_words(["--exclude=.git", "-r", "a", "--", "-b"]) == [
        "--exclude=.git",
        "-r",
        "--",
    ]
    assert switch_words(["-rx", "pat", "-U", "1", "a", "b"]) == [
        "-rx",
        "pat",
        "-U",
        "1",
    ]


def test_quote_header_name_quotes_a_name_the_way_gnu_diff_does():
    assert quote_header_name("plain/é\x7f") == "plain/é\x7f"
    assert quote_header_name("sp ace") == '"sp ace"'
    assert quote_header_name('t\tq"b\\') == '"t\\tq\\"b\\\\"'
    assert quote_header_name("c\x01") == '"c\\001"'


@pytest.mark.asyncio
async def test_unified_headers_carry_each_side_mtime():
    files = {"/d/a b": b"x\ny\n", "/d/c": b"x\nz\n"}

    async def read(path: PathSpec) -> bytes:
        return files[path.virtual]

    async def stat(path: PathSpec) -> FileStat:
        if path.virtual not in files:
            raise FileNotFoundError(path.virtual)
        return FileStat(
            name=path.virtual,
            type=FileType.FILE,
            modified="2026-01-02T03:04:05Z",
        )

    pair = [_operand("a b", "/d/a b"), _operand("c", "/d/c")]
    out, io = await diff(
        pair,
        stream=read,
        readdir_fn=_readdir,
        stat_fn=stat,
        flags=DiffFlags(DiffOptions(mode="unified")),
    )
    assert io.exit_code == 1
    out = await materialize(out)
    assert out.splitlines()[:2] == [
        b'--- "a b"\t2026-01-02 03:04:05.000000000 +0000',
        b"+++ c\t2026-01-02 03:04:05.000000000 +0000",
    ]
    out, _ = await diff(
        [pair[1], _operand("gone", "/d/gone")],
        stream=read,
        readdir_fn=_readdir,
        stat_fn=stat,
        flags=DiffFlags(
            DiffOptions(mode="unified"), new_file=True, new_first=True
        ),
    )
    out = await materialize(out)
    assert out.splitlines()[1] == (
        b"+++ gone\t1970-01-01 00:00:00.000000000 +0000"
    )


@pytest.mark.asyncio
async def test_unified_headers_read_the_time_the_namespace_keeps():
    async def read(path: PathSpec) -> bytes:
        return b"x\n" if path.virtual == "/d/a" else b"y\n"

    async def stat(path: PathSpec) -> FileStat:
        return FileStat(
            name=path.virtual,
            type=FileType.FILE,
            modified="2026-10-05T00:00:00Z",
        )

    async def stat_path(path: str | PathSpec) -> FileStat | None:
        virtual = path.virtual if isinstance(path, PathSpec) else path
        return FileStat(
            name=virtual, type=FileType.FILE, modified="2021-06-15T12:00:00Z"
        )

    out, _ = await diff(
        [_operand("a", "/d/a"), _operand("b", "/d/b")],
        stream=read,
        readdir_fn=_readdir,
        stat_fn=stat,
        flags=DiffFlags(DiffOptions(mode="unified")),
        stat_path=stat_path,
    )
    out = await materialize(out)
    assert out.splitlines()[0] == b"--- a\t2021-06-15 12:00:00.000000000 +0000"


@pytest.mark.asyncio
async def test_a_stat_asked_ahead_fails_when_its_entry_is_compared():
    async def readdir(path: PathSpec) -> list[str]:
        return ["one", "two"]

    async def stat(path: PathSpec) -> FileStat:
        if path.virtual == "/d/sub2/two":
            raise RuntimeError("no stat of two")
        return await _stat(path)

    async def stat_path(path: str | PathSpec) -> FileStat | None:
        raise RuntimeError("no time of one")

    _, io = await diff(
        [_operand("sub", "/d/sub"), _operand("sub2", "/d/sub2")],
        stream=_unread,
        readdir_fn=readdir,
        stat_fn=stat,
        flags=DiffFlags(DiffOptions(mode="unified"), recursive=True),
        stat_path=stat_path,
        reads=lambda files: None,
    )
    assert (await io.stderr_str(), io.exit_code) == (
        "diff: no time of one\n",
        2,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure",
    [
        CommandTimeoutError("diff", 1),
        MemoryExhausted(),
        MirageAbortError(),
        PipeClosed(),
    ],
)
async def test_a_stat_asked_ahead_ends_the_command_at_once(
    failure: Exception,
):
    async def readdir(path: PathSpec) -> list[str]:
        return ["one", "two"]

    async def stat(path: PathSpec) -> FileStat:
        if path.virtual == "/d/sub2/two":
            raise failure
        return await _stat(path)

    async def stat_path(path: str | PathSpec) -> FileStat | None:
        raise RuntimeError("no time of one")

    with pytest.raises(type(failure)):
        await diff(
            [_operand("sub", "/d/sub"), _operand("sub2", "/d/sub2")],
            stream=_unread,
            readdir_fn=readdir,
            stat_fn=stat,
            flags=DiffFlags(DiffOptions(mode="unified"), recursive=True),
            stat_path=stat_path,
            reads=lambda files: None,
        )


@pytest.mark.asyncio
async def test_unified_headers_read_in_the_tz_zone_with_every_digit():
    async def read(path: PathSpec) -> bytes:
        return b"x\n"

    async def stat_path(path: str | PathSpec) -> FileStat | None:
        virtual = path.virtual if isinstance(path, PathSpec) else path
        return FileStat(
            name=virtual,
            type=FileType.FILE,
            modified="2026-03-04T05:06:07.123456789Z",
        )

    async def missing(path: PathSpec) -> FileStat:
        if path.virtual == "/d/gone":
            raise FileNotFoundError(path.virtual)
        return FileStat(name=path.virtual, type=FileType.FILE)

    out, _ = await diff(
        [_operand("a", "/d/a"), _operand("gone", "/d/gone")],
        stream=read,
        readdir_fn=_readdir,
        stat_fn=missing,
        flags=DiffFlags(
            DiffOptions(mode="unified"), new_file=True, new_first=True
        ),
        stat_path=stat_path,
        zone=resolve_tz("Asia/Hong_Kong"),
    )
    out = await materialize(out)
    assert out.splitlines()[:2] == [
        b"--- a\t2026-03-04 13:06:07.123456789 +0800",
        b"+++ gone\t1970-01-01 08:00:00.000000000 +0800",
    ]


async def _unreachable(path: PathSpec) -> FileStat:
    raise ApiError("HTTP 503 Service Unavailable", 503)


@pytest.mark.asyncio
async def test_a_service_failure_is_trouble_not_a_difference():
    out, io = await diff(
        [_operand("a", "/d/a"), _operand("b", "/d/b")],
        stream=_readdir,
        readdir_fn=_readdir,
        stat_fn=_unreachable,
        flags=DiffFlags(recursive=True),
    )
    assert (out, io.exit_code) == (None, 2)
    assert (
        await materialize(io.stderr) == b"diff: HTTP 503 Service Unavailable\n"
    )


_HINT = b"diff: Try 'diff --help' for more information.\n"


def _line_flags(argv: list[str]) -> DiffFlags | IOResult:
    parsed = parse_line_flags(argv, SPECS["diff"], "diff", "/")
    return parse_flags(parsed.flag_kwargs)


@pytest.mark.parametrize(
    "argv,stderr",
    [
        (["-c", "-u"], b"diff: conflicting output style options\n" + _HINT),
        (["-y", "-e"], b"diff: conflicting output style options\n" + _HINT),
        (
            ["--label=a", "--label=b", "--label=c"],
            b"diff: too many file label options\n",
        ),
        (["--color=bogus"], b"diff: invalid color 'bogus'\n" + _HINT),
        (["-W", "0"], b"diff: invalid width '0'\n" + _HINT),
        (["-W", "40", "-W", "20"], b"diff: conflicting width options\n"),
        (["-C", "x"], b"diff: invalid context length 'x'\n" + _HINT),
        (["-I", "\\("], b"diff: \\(: Unmatched ( or \\(\n"),
        (
            ["--from-file=x", "--to-file=y"],
            b"diff: --from-file and --to-file both specified\n",
        ),
        (
            ["--from-file=x", "--from-file=y"],
            b"diff: conflicting --from-file option value 'y'\n" + _HINT,
        ),
    ],
)
def test_parse_flags_refuses_what_diffutils_refuses(
    argv: list[str], stderr: bytes
):
    parsed = _line_flags(argv)
    assert isinstance(parsed, IOResult)
    assert (parsed.exit_code, parsed.stderr) == (2, stderr)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        ("diff --from-file=x y z", "2c2\n< b\n---\n> c\n", "", 1),
        ("diff --to-file=x y z", "2c2\n< c\n---\n> b\n", "", 1),
        ("diff --from-file x y", "2c2\n< b\n---\n> c\n", "", 1),
        ("diff --from=x y", "2c2\n< b\n---\n> c\n", "", 1),
        ("diff --from-file=x", "", "", 0),
        ("diff --from-file=x x z", "", "", 0),
        ("diff -q --from-file=x y z", "Files x and y differ\n", "", 1),
        (
            "diff --from-file=x nope y",
            "2c2\n< b\n---\n> c\n",
            "diff: nope: No such file or directory\n",
            2,
        ),
        (
            "diff --from-file=x y nope",
            "2c2\n< b\n---\n> c\n",
            "diff: nope: No such file or directory\n",
            2,
        ),
        (
            "diff --from-file=nope y",
            "",
            "diff: nope: No such file or directory\n",
            2,
        ),
        ("diff --from-file=x --from-file=x y", "2c2\n< b\n---\n> c\n", "", 1),
        (
            "printf 'a\\nz\\n' | diff --from-file=- x y",
            "2c2\n< z\n---\n> b\n",
            "diff: -: Bad file descriptor\n",
            2,
        ),
        (
            "printf 'a\\nz\\n' | diff --from-file=x - -",
            "2c2\n< b\n---\n> z\n",
            "diff: -: Bad file descriptor\n",
            2,
        ),
        ("printf 'a\\nb\\n' | diff --from-file=- - x", "", "", 0),
        (
            "printf 'z\\n' | diff --to-file=- x -",
            "1,2c1\n< a\n< b\n---\n> z\n",
            "diff: -: Bad file descriptor\ndiff: -: Bad file descriptor\n",
            2,
        ),
        ("printf 'skip\\n' | diff -r -X - --from-file=d e f", "", "", 0),
        (
            "printf 'a\\n' | diff -X - --from-file=- x",
            "0a1,2\n> a\n> b\n",
            "",
            1,
        ),
        (
            "diff -X nope --from-file=x y z",
            "",
            "diff: nope: No such file or directory\n",
            2,
        ),
        (
            "printf 'a\\nb\\n' | diff --from-file=- -y - x",
            "a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t\tb\n",
            "diff: -: Bad file descriptor\n",
            2,
        ),
        (
            "printf 'a\\nb\\n' | diff --from-file=- -y --suppress-common-lines - x",
            "",
            "",
            0,
        ),
        (
            "printf 'a\\nb\\n' | diff --to-file=- -y - y",
            "a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t\tb\n",
            "diff: -: Bad file descriptor\n",
            2,
        ),
        (
            "printf 'a\\nb\\n' | diff --from-file=- --unchanged-line-format=%L - x",
            "a\nb\n",
            "diff: -: Bad file descriptor\n",
            2,
        ),
    ],
)
async def test_from_file_and_to_file_compare_one_file_with_each_operand(
    line, stdout, stderr, code
):
    # Pinned against GNU diffutils 3.10: one comparison per operand, in
    # order, with no separator, and the worst status of them.
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell(
            "cd /data && printf 'a\\nb\\n' > x && printf 'a\\nc\\n' > y"
            " && printf 'a\\nb\\n' > z && mkdir d e f && printf 1 > d/skip"
            " && printf 2 > e/skip && printf 3 > f/skip"
        )
        r = await ws.shell(f"cd /data && {line}")
        assert (
            await r.stdout_str(),
            await r.stderr_str(),
            r.exit_code,
        ) == (stdout, stderr, code)
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "argv,mode,context",
    [
        ([], "normal", 3),
        (["-p"], "context", 3),
        (["-F", "^a"], "normal", 3),
        (["-C", "1"], "context", 1),
        (["-n"], "rcs", 3),
        (["-y", "--color=always"], "sides", 3),
        (["--color=always", "--color"], "normal", 3),
        (["-U", "5", "--unified=2"], "unified", 5),
    ],
)
def test_parse_flags_picks_one_style_and_its_context(
    argv: list[str], mode: str, context: int
):
    parsed = _line_flags(argv)
    assert isinstance(parsed, DiffFlags)
    assert (parsed.options.mode, parsed.options.context) == (mode, context)


@pytest.mark.asyncio
async def test_recursive_side_by_side_heads_every_pair_it_shows():
    files = {
        "/d/x/f": b"x\n",
        "/d/y/f": b"y\n",
        "/d/x/g": b"same\n",
        "/d/y/g": b"same\n",
    }
    dirs = {"/d/x": ["f", "g"], "/d/y": ["f", "g"]}

    async def read(path: PathSpec) -> bytes:
        return files[path.virtual]

    async def readdir(path: PathSpec) -> list[str]:
        return dirs[path.virtual]

    async def stat(path: PathSpec) -> FileStat:
        kind = FileType.DIRECTORY if path.virtual in dirs else FileType.FILE
        return FileStat(name=path.virtual, type=kind)

    pair = [_operand("x", "/d/x"), _operand("y", "/d/y")]
    for flags, expected in (
        (
            DiffFlags(
                DiffOptions(mode="sides", widths=("20",)), recursive=True
            ),
            b"diff x/f y/f\nx     |\ty\ndiff x/g y/g\nsame\tsame\n",
        ),
        (
            DiffFlags(
                DiffOptions(
                    mode="sides", widths=("20",), suppress_common=True
                ),
                recursive=True,
            ),
            b"diff x/f y/f\nx     |\ty\n",
        ),
        (
            DiffFlags(
                DiffOptions(mode="unified"),
                recursive=True,
                labels=("A", "B"),
                identical=True,
            ),
            b"diff A B\n--- A\n+++ B\n@@ -1 +1 @@\n-x\n+y\n"
            b"Files A and B are identical\n",
        ),
    ):
        out, io = await diff(
            pair, stream=read, readdir_fn=readdir, stat_fn=stat, flags=flags
        )
        assert (await materialize(out), io.exit_code) == (expected, 1)


async def _one_empty_chunk():
    yield b""


async def _file_stat(path: PathSpec) -> FileStat:
    return FileStat(name=path.virtual, type=FileType.FILE)


async def _a_and_b(path: PathSpec):
    yield b"a\nb\n"


@pytest.mark.asyncio
async def test_exclusions_and_comparisons_share_one_stdin_cursor():
    # Stdin handed in as bytes is read once: -X drains it, so the
    # comparison reads `-` as empty (diffutils 3.10: `0a1,2`, exit 1).
    out, io = await diff(
        [_operand("x", "/d/x")],
        stream=_a_and_b,
        readdir_fn=_readdir,
        stat_fn=_file_stat,
        flags=DiffFlags(
            from_file=_operand("-", "/d/-"),
            exclude_from=((_operand("-", "/d/-"), False),),
        ),
        stdin=b"a\n",
    )
    assert (await materialize(out), io.exit_code) == (b"0a1,2\n> a\n> b\n", 1)


@pytest.mark.asyncio
async def test_a_from_file_comparison_that_fails_closes_the_ones_before(
    monkeypatch,
):
    closed: list[bool] = []
    calls: list[bool] = []

    async def close() -> None:
        closed.append(True)

    async def compare(options, old, new) -> PairResult:
        calls.append(True)
        if len(calls) > 1:
            raise ValueError("engine broke")
        kept = OutputStream(_one_empty_chunk(), close)
        return PairResult("different", (kept,), 1, ())

    monkeypatch.setattr(diff_mod, "compare_pair", compare)
    with pytest.raises(ValueError):
        await diff(
            [_operand("y", "/d/y"), _operand("z", "/d/z")],
            stream=_readdir,
            readdir_fn=_readdir,
            stat_fn=_file_stat,
            flags=DiffFlags(from_file=_operand("x", "/d/x")),
        )
    assert closed == [True]


@pytest.mark.asyncio
async def test_a_walk_that_fails_closes_the_output_it_kept(
    monkeypatch,
):
    closed: list[bool] = []
    calls: list[bool] = []

    async def close() -> None:
        closed.append(True)

    async def compare(options, old, new) -> PairResult:
        calls.append(True)
        if len(calls) > 1:
            raise FileNotFoundError("gone")
        kept = OutputStream(_one_empty_chunk(), close)
        return PairResult("different", (kept,), 1, ())

    async def readdir(path: PathSpec) -> list[str]:
        return [f"{path.virtual}/1", f"{path.virtual}/2"]

    async def stat(path: PathSpec) -> FileStat:
        kind = (
            FileType.DIRECTORY
            if path.virtual in ("/d/a", "/d/b")
            else FileType.FILE
        )
        return FileStat(name=path.virtual, type=kind)

    monkeypatch.setattr(diff_mod, "compare_pair", compare)
    out, io = await diff(
        [_operand("a", "/d/a"), _operand("b", "/d/b")],
        stream=_readdir,
        readdir_fn=readdir,
        stat_fn=stat,
        flags=DiffFlags(recursive=True),
    )
    assert (out, io.exit_code) == (None, 2)
    assert closed == [True]


def test_diff_u(env):
    env.create_file("a.txt", b"hello\n")
    env.create_file("b.txt", b"world\n")
    result = env.run("diff -u /data/a.txt /data/b.txt")
    assert "@@" in result
    assert "-hello" in result
    assert "+world" in result


def test_diff_q_differ(env):
    if env.resource_type == "redis":
        return
    env.create_file("a.txt", b"hello\n")
    env.create_file("b.txt", b"world\n")
    result = env.run("diff -q /data/a.txt /data/b.txt")
    assert "differ" in result


def test_diff_q_same(env):
    env.create_file("a.txt", b"hello\n")
    env.create_file("b.txt", b"hello\n")
    result = env.run("diff -q /data/a.txt /data/b.txt")
    assert result.strip() == ""


def test_diff_w(env):
    env.create_file("a.txt", b"hello  world\n")
    env.create_file("b.txt", b"helloworld\n")
    result = env.run("diff -w /data/a.txt /data/b.txt")
    assert result.strip() == ""


def test_diff_b(env):
    env.create_file("a.txt", b"hello  world\n")
    env.create_file("b.txt", b"hello world\n")
    result = env.run("diff -b /data/a.txt /data/b.txt")
    assert result.strip() == ""


def test_diff_e(env):
    if env.resource_type == "redis":
        return
    env.create_file("a.txt", b"hello\n")
    env.create_file("b.txt", b"world\n")
    result = env.run("diff -e /data/a.txt /data/b.txt")
    assert result == "1c\nworld\n.\n"


def test_diff_r(env):
    env.create_file("dir1/a.txt", b"hello\n")
    env.create_file("dir2/a.txt", b"world\n")
    result = env.run("diff -r /data/dir1 /data/dir2")
    assert "differ" in result or "hello" in result or "world" in result


def test_diff_r_recurses_subdirs(env):
    env.create_file("d1/top.txt", b"same\n")
    env.create_file("d2/top.txt", b"same\n")
    env.create_file("d1/sub/x.txt", b"alpha\n")
    env.create_file("d2/sub/x.txt", b"beta\n")
    result = env.run("diff -r /data/d1 /data/d2")
    assert "alpha" in result and "beta" in result
    assert "/data/d1/sub/x.txt" in result


def test_diff_r_only_in(env):
    env.create_file("o1/shared.txt", b"s\n")
    env.create_file("o2/shared.txt", b"s\n")
    env.create_file("o1/leftonly.txt", b"l\n")
    env.create_file("o2/rightonly.txt", b"r\n")
    result = env.run("diff -r /data/o1 /data/o2")
    assert "Only in /data/o1: leftonly.txt" in result
    assert "Only in /data/o2: rightonly.txt" in result


def test_diff_r_on_files(env):
    env.create_file("f1.txt", b"hello\n")
    env.create_file("f2.txt", b"world\n")
    result = env.run("diff -r /data/f1.txt /data/f2.txt")
    assert "hello" in result and "world" in result
    assert "Not a directory" not in result


def test_diff_r_identical_tree(env):
    env.create_file("s1/a.txt", b"x\n")
    env.create_file("s1/sub/b.txt", b"y\n")
    env.create_file("s2/a.txt", b"x\n")
    env.create_file("s2/sub/b.txt", b"y\n")
    assert env.run("diff -r /data/s1 /data/s2") == ""


GNU_DIFF = [
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff f g; "
        "echo rc=$?",
        "2c2\n< b\n---\n> x\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -u f g | tail -n +3",
        "@@ -1,3 +1,3 @@\n a\n-b\n+x\n c\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; "
        "printf 'a\\nx\\nc\\n' > g; "
        "diff -c f g | tail -n +3",
        "***************\n"
        "*** 1,3 ****\n"
        "  a\n"
        "! b\n"
        "  c\n"
        "--- 1,3 ----\n"
        "  a\n"
        "! x\n"
        "  c\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nb\\n' > g; diff f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'A\\nb\\n' > g; "
        "diff -i f g; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a b\\n' > f; printf 'a  b\\n' > g; diff -b f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a b\\n' > f; printf 'ab\\n' > g; diff -w f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n\\nb\\n' > f; "
        "printf 'a\\nb\\n' > g; "
        "diff -B f g; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff -q f g; "
        "echo rc=$?",
        "Files f and g differ\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nb\\n' > g; diff -s f g",
        "Files f and g are identical\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -y -W 20 f g",
        "a\ta\nb     |\tc\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -e f g",
        "2c\nc\n.\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -n f g",
        "d2 1\na2 1\nc\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --normal f g",
        "2c2\n< b\n---\n> c\n",
        "",
        1,
    ),
    (
        "printf 'a\\n' > f; printf 'a' > g; diff f g; echo rc=$?",
        "1c1\n< a\n---\n> a\n\\ No newline at end of file\nrc=1\n",
        "",
        0,
    ),
    (
        "diff nope f; echo rc=$?",
        "rc=2\n",
        "diff: nope: No such file or directory\n"
        "diff: f: No such file or directory\n",
        0,
    ),
    (
        "mkdir d e; printf 1 > d/x; printf 2 > e/x; diff -r d e | head -5",
        "diff -r d/x e/x\n1c1\n< 1\n\\ No newline at end of file\n---\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s e; printf 1 > d/s/x; diff -rq d e; echo rc=$?",
        "Only in d: s\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff -U0 f g | tail -n +3",
        "@@ -2 +2 @@\n-b\n+c\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --label L1 --label L2 -u f g",
        "--- L1\n+++ L2\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n",
        "",
        1,
    ),
    (
        "printf 'a\\0b\\n' > f; printf 'a\\0c\\n' > g; diff f g; echo rc=$?",
        "Binary files f and g differ\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\0b\\n' > f; "
        "printf 'a\\0c\\n' > g; "
        "diff -a f g; "
        "echo rc=$?",
        "1c1\n< a\u0000b\n---\n> a\u0000c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; diff f -; echo rc=$?",
        "1,2d0\n< a\n< b\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --suppress-common-lines -y -W 20 f g",
        "b     |\tc\n",
        "",
        1,
    ),
    (
        "printf 'x\\n' > f; diff -I x f /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --strip-trailing-cr f g | head -2",
        "2c2\n< b\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -t -T f g",
        "2c2\n<\tb\n---\n>\tc\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --bogus f g; "
        "echo rc=$?",
        "rc=2\n",
        "diff: unrecognized option '--bogus'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "printf 'b\\n' > g; "
        "printf 'a\\n' > h; "
        "diff --from-file=f g h; "
        "echo rc=$?",
        "1c1\n< a\n---\n> b\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "printf 'b\\n' > g; "
        "printf 'a\\n' > h; "
        "diff --to-file=f g h; "
        "echo rc=$?",
        "1c1\n< b\n---\n> a\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; diff -N f nope; echo rc=$?",
        "1d0\n< a\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; diff -N nope f; echo rc=$?",
        "0a1\n> a\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; diff --unidirectional-new-file nope f; echo rc=$?",
        "0a1\n> a\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; diff --unidirectional-new-file f nope; echo rc=$?",
        "rc=2\n",
        "diff: nope: No such file or directory\n",
        0,
    ),
    (
        "mkdir d e; printf 'a\\n' > d/x; diff -rN d e; echo rc=$?",
        "diff -rN d/x e/x\n1d0\n< a\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d e; "
        "printf 'a\\n' > e/x; "
        "diff -r --unidirectional-new-file d e; "
        "echo rc=$?",
        "diff -r --unidirectional-new-file d/x e/x\n0a1\n> a\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "ln -s f l1; "
        "ln -s g l2; "
        "diff --no-dereference l1 l2; "
        "echo rc=$?",
        "Symbolic links l1 and l2 differ\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "ln -s f l1; "
        "ln -s f l2; "
        "diff --no-dereference l1 l2; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "ln -s f l1; "
        "ln -s f l2; "
        "diff -s --no-dereference l1 l2; "
        "echo rc=$?",
        "Files l1 and l2 are identical\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; "
        "ln -s f l1; "
        "diff --no-dereference l1 f; "
        "echo rc=$?",
        "File l1 is a symbolic link while file f is a regular file\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d e; "
        "printf 'a\\n' > f; "
        "ln -s ../f d/l; "
        "ln -s ../g e/l; "
        "diff -r --no-dereference d e; "
        "echo rc=$?",
        "Symbolic links d/l and e/l differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d e; "
        "printf 'a\\n' > f; "
        "ln -s ../f d/l; "
        "printf 'a\\n' > e/l; "
        "diff -r --no-dereference d e; "
        "echo rc=$?",
        "File d/l is a symbolic link while file e/l is a regular file\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d e; ln -s ../f d/l; diff -r --no-dereference d e; echo rc=$?",
        "Only in d: l\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p d/x e; printf 'a\\n' > e/x; diff -r d e; echo rc=$?",
        "File d/x is a directory while file e/x is a regular file\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p d e/x; printf 'a\\n' > d/x; diff -r d e; echo rc=$?",
        "File d/x is a regular file while file e/x is a directory\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'a\\n' > d/f; "
        "printf 'b\\n' > f; "
        "diff d f; "
        "echo rc=$?",
        "1c1\n< a\n---\n> b\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'a\\n' > d/f; "
        "printf 'b\\n' > f; "
        "diff f d; "
        "echo rc=$?",
        "1c1\n< b\n---\n> a\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d; printf 'a\\n' > f; diff f d; echo rc=$?",
        "rc=2\n",
        "diff: d/f: No such file or directory\n",
        0,
    ),
    (
        "mkdir -p d/f; printf 'a\\n' > f; diff f d; echo rc=$?",
        "File f is a regular file while file d/f is a directory\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d; printf 'a\\n' > d/f; diff - d < /dev/null; echo rc=$?",
        "rc=2\n",
        "diff: cannot compare '-' to a directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; diff f; echo rc=$?",
        "rc=2\n",
        "diff: missing operand after 'f'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\n' > f; diff f f f; echo rc=$?",
        "rc=2\n",
        "diff: extra operand 'f'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\n' > f; diff; echo rc=$?",
        "rc=2\n",
        "diff: missing operand after 'diff'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff -U x f g; "
        "echo rc=$?",
        "rc=2\n",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff -C 1 f g | tail -n +3",
        "***************\n*** 1,2 ****\n  a\n! b\n--- 1,2 ----\n  a\n! c\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff -y f g",
        "a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t      |\tc\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --left-column -y -W 20 f g",
        "a     (\nb     |\tc\n",
        "",
        1,
    ),
    (
        "printf 'a\\tb\\n' > f; "
        "printf 'a\\tc\\n' > g; "
        "diff -E f g; "
        "echo rc=$?",
        "1c1\n< a\tb\n---\n> a\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a \\n' > f; printf 'a\\n' > g; diff -Z f g; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\r\\n' > f; "
        "printf 'a\\n' > g; "
        "diff --strip-trailing-cr f g; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --speed-large-files f g",
        "2c2\n< b\n---\n> c\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --horizon-lines=1 f g",
        "2c2\n< b\n---\n> c\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --color=never f g",
        "2c2\n< b\n---\n> c\n",
        "",
        1,
    ),
    (
        "printf 'int f()\\n{\\na\\n}\\n' > f; "
        "printf 'int f()\\n{\\nb\\n}\\n' > g; "
        "diff -p -u f g | tail -n +3",
        "@@ -1,4 +1,4 @@\n int f()\n {\n-a\n+b\n }\n",
        "",
        0,
    ),
    (
        "printf 'int f()\\n{\\na\\n}\\n' > f; "
        "printf 'int f()\\n{\\nb\\n}\\n' > g; "
        "diff -F '^int' -u f g | tail -n +3",
        "@@ -1,4 +1,4 @@\n int f()\n {\n-a\n+b\n }\n",
        "",
        0,
    ),
    (
        "mkdir d e; "
        "printf 'a\\n' > d/x; "
        "printf 'b\\n' > e/x; "
        "printf 'a\\n' > d/y; "
        "printf 'b\\n' > e/y; "
        "diff -r -x y d e; "
        "echo rc=$?",
        "diff -r -x y d/x e/x\n1c1\n< a\n---\n> b\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d e; "
        "printf 'a\\n' > d/x; "
        "printf 'b\\n' > e/x; "
        "printf 'a\\n' > d/y; "
        "printf 'b\\n' > e/y; "
        "printf 'y\\n' > ex; "
        "diff -r -X ex d e; "
        "echo rc=$?",
        "diff -r -X ex d/x e/x\n1c1\n< a\n---\n> b\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d e; "
        "printf 'a\\n' > d/x; "
        "printf 'a\\n' > e/x; "
        "diff -rs d e; "
        "echo rc=$?",
        "Files d/x and e/x are identical\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s e/s; "
        "printf 'a\\n' > d/s/x; "
        "printf 'b\\n' > e/s/x; "
        "diff -ru d e | sed -n '1p;4,$p'",
        "diff -ru d/s/x e/s/x\n@@ -1 +1 @@\n-a\n+b\n",
        "",
        0,
    ),
    (
        "mkdir d e; ln -s .. d/up; mkdir e/up; diff -r d e; echo rc=$?",
        "Only in d/up: d\nOnly in d/up: e\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "ln -s . d/self; "
        "mkdir e; "
        "ln -s . e/self; "
        "diff -r d e; "
        "echo rc=$?",
        "rc=2\n",
        "diff: d/self: recursive directory loop\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff -q --brief f g; "
        "echo rc=$?",
        "Files f and g differ\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --report-identical-files f f; "
        "echo rc=$?",
        "Files f and f are identical\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --initial-tab f g",
        "2c2\n<\tb\n---\n>\tc\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --expand-tabs f g",
        "2c2\n< b\n---\n> c\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\nc\\nd\\ne\\nf\\ng\\n' > f; "
        "printf 'a\\nb\\nc\\nX\\ne\\nf\\ng\\n' > g; "
        "diff -U1 f g | tail -n +3",
        "@@ -3,3 +3,3 @@\n c\n-d\n+X\n e\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; diff -u f /dev/null | tail -n +3; echo rc=$?",
        "@@ -1,2 +0,0 @@\n-a\n-b\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; diff -u /dev/null f | tail -n +3",
        "@@ -0,0 +1 @@\n+a\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --text f g",
        "2c2\n< b\n---\n> c\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --ignore-tab-expansion f g; "
        "echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --ignore-matching-lines=b --ignore-matching-lines=c f g; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --side-by-side --width=30 f g",
        "a\t\ta\nb\t      |\tc\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --context=0 f g | tail -n +3",
        "***************\n*** 2 ****\n! b\n--- 2 ----\n! c\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff --unified=1 f g | tail -n +3",
        "@@ -1,2 +1,2 @@\n a\n-b\n+c\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --ed f g",
        "2c\nc\n.\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\nc\\n' > g; diff --rcs f g",
        "d2 1\na2 1\nc\n",
        "",
        1,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\nc\\n' > g; "
        "diff -W x -y f g; "
        "echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir d; diff - d < d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; diff /dev/stdin d < d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; ln -s d l; diff - l < d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; ln -s d l; diff - d < l; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; exec < d; diff - d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; ln -s d l; exec < l; diff - d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; exec 3< d; diff - d <&3; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d e; diff - e < d; echo rc=$?",
        "rc=2\n",
        "diff: -: No such file or directory\n",
        0,
    ),
    (
        "mkdir a b; printf 'y\\n' > a/f; printf 'x\\n' > b/f; touch b/g; "
        "diff /dev/stdin b < a; "
        "echo rc=$?",
        "diff /dev/stdin/f b/f\n1c1\n< y\n---\n> x\nOnly in b: g\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir d; printf 'x\\n' > d.f; diff /dev/stdin d.f < d; echo rc=$?",
        "rc=2\n",
        "diff: /dev/stdin/d.f: No such file or directory\n",
        0,
    ),
    (
        "mkdir -p a/s b/s; printf 'x\\n' > a/f; printf 'y\\n' > b/f; touch b/o; "
        "diff a b; "
        "echo rc=$?",
        "diff a/f b/f\n1c1\n< x\n---\n> y\n"
        "Only in b: o\n"
        "Common subdirectories: a/s and b/s\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p a/s b; touch a/s/f; diff -N a b; echo rc=$?",
        "Common subdirectories: a/s and b/s\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p a b/s; diff --unidirectional-new-file a b; echo rc=$?",
        "Common subdirectories: a/s and b/s\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p a/s b; diff --unidirectional-new-file a b; echo rc=$?",
        "Only in a: s\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p a/s b; touch b/s; diff a b; echo rc=$?",
        "File a/s is a directory while file b/s is a regular empty file\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p a/s b/s; diff -q a b; echo rc=$?",
        "Common subdirectories: a/s and b/s\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --i"
        "fdef=FOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nb\\nc\\n' > y; diff "
        "-D FOO x y; echo rc=$?",
        "a\nb\n#ifdef FOO\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nc\\n' > y; diff "
        "-D FOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#endif /* ! FOO */\nc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf 'a\\n' > y; diff -D FOO x y; echo rc=$?",
        "a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nc' > y; diff -D FOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -DF"
        "OO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "x y; echo rc=$?",
        "rc=2\n",
        "diff: missing operand after 'y'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -u x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -D BAR x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -D option value '#ifndef BAR\n"
        "%<#endif /* ! BAR */\n"
        "'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "'A B' x y; echo rc=$?",
        "a\n#ifndef A B\nb\n#else /* A B */\nc\n#endif /* A B */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%L' x y; echo rc=$?",
        "a\nb\nc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='[%l]%%\\n' x y; echo rc=$?",
        "[a]%\\n[b]%\\n[c]%\\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-line-format='-%L' --new-line-format='+%L' --unc"
        "hanged-line-format=' %L' x y; echo rc=$?",
        " a\n-b\n+c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-line-format='%dn:%L' --new-line-format='%dn>%L' x y; echo rc=$?",
        "a\n2:b\n2>c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --u"
        "nchanged-line-format='' --old-line-format='%3dn %L"
        "' --new-line-format='%-3dn|%L' x y; echo rc=$?",
        "  2 b\n2  |c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%xn %on %Xn %L' x y; echo rc=$?",
        "1 1 1 a\n2 2 2 b\n2 2 2 c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%c'\"'\"'x'\"'\"'%L' x y; echo rc=$?",
        "xa\nxb\nxc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%c'\"'\"'\\101'\"'\"'%l\\n' x y; echo rc=$?",
        "Aa\\nAb\\nAc\\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%q' x y; echo rc=$?",
        "%q%q%qrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%' x y; echo rc=$?",
        "%%%rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nc' > y; diff --line-"
        "format='<%l>\\n' x y; echo rc=$?",
        "<a>\\n<b>\\n<c>\\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nc' > y; diff --line-"
        "format='<%L>' x y; echo rc=$?",
        "<a\n><b><c>rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-group-format='<%<' --new-group-format='>%>' --u"
        "nchanged-group-format='' x y; echo rc=$?",
        "<b\n>c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "hanged-group-format='CHG %< TO %>' --unchanged-gro"
        "up-format='=%=' x y; echo rc=$?",
        "=a\nCHG b\n TO c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nc\\nd\\n' > y; di"
        "ff --old-group-format='OLD %<' --new-group-format="
        "'NEW %>' --unchanged-group-format='SAME %=' --chan"
        "ged-group-format='CH %<%>' x y; echo rc=$?",
        "SAME a\nOLD b\nSAME c\nNEW d\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format='%de-%dl,%df-%dm %dn %dN"
        ":%<%>' --unchanged-group-format='' x y; echo rc=$?",
        "1-2,2-3 1 1:b\nX\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nY\\nc\\n' > y; diff --changed-grou"
        "p-format='%dE-%dL,%dF-%dM %dN:' --unchanged-group-format='' x y; rc=$?; echo;"
        " echo rc=$rc",
        "1-3,2-4 2:\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format='%(f=l?one:many) %(N=M?e"
        "q:ne)\\n' --unchanged-group-format='' x y; echo rc=$?",
        "one ne\\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format='%(f=2?two:not)\\n' --unc"
        "hanged-group-format='' x y; echo rc=$?",
        "two\\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-group-format='%q' x y; echo rc=$?",
        "a\n%qc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "hanged-group-format='%<' -u x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%L' -c x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO --line-format='%L' x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%L' --old-line-format='-%L' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --old-line-format option value '-%L'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "hanged-group-format='%<%>' --line-format='(%l)\\n' x y; echo rc=$?",
        "(a)\\n(b)\\n(c)\\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --u"
        "nchanged-group-format='U:%=' x y; echo rc=$?",
        "U:a\nb\nc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --n"
        "ew-line-format='N:%L' x y; echo rc=$?",
        "a\nb\nN:c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-line-format='O:%L' x y; echo rc=$?",
        "a\nO:b\nc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --u"
        "nchanged-line-format='U:%L' x y; echo rc=$?",
        "U:a\nb\nc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -d "
        "x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --m"
        "inimal x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -du"
        " x y | tail -n +3; echo rc=$?",
        "@@ -1,2 +1,2 @@\n a\n-b\n+c\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4 -t x y; echo rc=$?",
        "1c1\n< a   b\n---\n> a   c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4 x y; echo rc=$?",
        "1c1\n< a\tb\n---\n> a\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=0 -t x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize '0'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=x -t x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize -t x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize '-t'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=3 -y -W 30 x y; echo rc=$?",
        "a\tb\t\t\t  |\ta\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=2 -T x y; echo rc=$?",
        "1c1\n<\ta\tb\n---\n>\ta\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a   b\\n' > y; diff --"
        "tabsize=4 -E x y; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a       b\\n' > y; dif"
        "f --tabsize=4 -E x y; echo rc=$?",
        "1c1\n< a\tb\n---\n> a       b\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4 -tu x y | tail -n +3; echo rc=$?",
        "@@ -1 +1 @@\n-a   b\n+a   c\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --igno"
        "re-file-name-case p q; echo rc=$?",
        "diff --ignore-file-name-case p/A q/a\n1c1\n< 1\n---\n> 2\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/a; diff p q; echo rc=$?",
        "Only in p: A\nOnly in q: a\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 1 > q/a; diff --igno"
        "re-file-name-case p q; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --igno"
        "re-file-name-case --no-ignore-file-name-case p q; echo rc=$?",
        "Only in p: A\nOnly in q: a\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/a; echo 3 > q/"
        "A; diff --ignore-file-name-case p q; echo rc=$?",
        "diff --ignore-file-name-case p/A q/A\n"
        "1c1\n"
        "< 1\n"
        "---\n"
        "> 3\n"
        "Only in q: a\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 1 > p/b; echo 2 > q/"
        "a; echo 2 > q/B; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/A and q/a differ\nFiles p/b and q/B differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --igno"
        "re-file-name-case -r -u p q | grep -v '^[-+][-+][-+]'; echo rc=$?",
        "diff --ignore-file-name-case -r -u p/A q/a\n"
        "@@ -1 +1 @@\n"
        "-1\n"
        "+2\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p; echo 1 > p/A; echo 2 > a; diff --ignore-f"
        "ile-name-case p a; echo rc=$?",
        "1c1\n< 1\n---\n> 2\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > p/b; echo 2 > q/"
        "b; diff -S b p q; echo rc=$?",
        "diff -S b p/b q/b\n1c1\n< 1\n---\n> 2\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > p/b; echo 2 > q/"
        "a; echo 2 > q/b; diff -S b p q; echo rc=$?",
        "diff -S b p/b q/b\n1c1\n< 1\n---\n> 2\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > p/b; echo 2 > q/"
        "a; echo 2 > q/b; diff --starting-file=b p q; echo rc=$?",
        "diff '--starting-file=b' p/b q/b\n1c1\n< 1\n---\n> 2\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > p/c; echo 2 > q/"
        "a; echo 2 > q/c; diff -S b p q; echo rc=$?",
        "diff -S b p/c q/c\n1c1\n< 1\n---\n> 2\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 2 > q/a; diff -S z p q; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 2 > q/a; diff -S p q; echo rc=$?",
        "rc=2\n",
        "diff: missing operand after 'q'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir -p p/d q/d; echo 1 > p/a; echo 2 > q/a; echo"
        " 1 > p/d/a; echo 2 > q/d/a; echo 1 > p/d/z; echo 2"
        " > q/d/z; diff -r -S c p q; echo rc=$?",
        "diff -r -S c p/d/a q/d/a\n"
        "1c1\n"
        "< 1\n"
        "---\n"
        "> 2\n"
        "diff -r -S c p/d/z q/d/z\n"
        "1c1\n"
        "< 1\n"
        "---\n"
        "> 2\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/"
        "a; echo 2 > q/a; diff -S b --ignore-file-name-case p q; echo rc=$?",
        "diff -S b --ignore-file-name-case p/B q/B\n"
        "1c1\n"
        "< 1\n"
        "---\n"
        "> 2\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf 'b\\n' > y; diff -S b x y; echo rc=$?",
        "1c1\n< a\n---\n> b\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --i"
        "fdef=FOO --ifdef=BAR x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -D option value '#ifndef BAR\n"
        "%<#endif /* ! BAR */\n"
        "'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -D FOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO --old-group-format='X' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --old-group-format option value 'X'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-group-format='X' -D FOO x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -D option value '#ifndef FOO\n"
        "%<#endif /* ! FOO */\n"
        "'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO --new-group-format='X' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --new-group-format option value 'X'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO --changed-group-format='X' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --changed-group-format option value 'X'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO --unchanged-group-format='X' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --unchanged-group-format option value 'X'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO --unchanged-group-format='%=' x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --n"
        "ew-group-format='X' -D FOO x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -D option value '#ifdef FOO\n"
        "%>#endif /* FOO */\n"
        "'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-line-format='X' --old-line-format='X' x y; echo rc=$?",
        "a\nXc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-line-format='X' --old-line-format='Y' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --old-line-format option value 'Y'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --n"
        "ew-line-format='X' --new-line-format='Y' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --new-line-format option value 'Y'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --u"
        "nchanged-line-format='X' --unchanged-line-format='Y' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --unchanged-line-format option value 'Y'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='A' --line-format='B' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --line-format option value 'B'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-line-format='-%L' --line-format='%L' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --line-format option value '%L'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --new-line-format='%L' --l"
        "ine-format='%L' x y; rc=$?; echo; echo rc=$rc",
        "a\nb\nc\n\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --u"
        "nchanged-line-format='U' --line-format='%L' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --line-format option value '%L'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-group-format='A' --old-group-format='B' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --old-group-format option value 'B'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --n"
        "ew-group-format='A' --new-group-format='B' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --new-group-format option value 'B'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "hanged-group-format='A' --changed-group-format='B' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --changed-group-format option value 'B'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --u"
        "nchanged-group-format='A' --unchanged-group-format"
        "='B' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --unchanged-group-format option value 'B'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-line-format='X' --old-line-format='Y' -u x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --old-line-format option value 'Y'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "x --old-line-format='X' --old-line-format='Y' x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-line-format='X' --old-line-format='Y' -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --old-line-format option value 'Y'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -q x y; echo rc=$?",
        "Files x and y differ\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -y x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -e x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -n "
        "--line-format=%L x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --n"
        "ormal --line-format=%L x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -p x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -F a x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -U x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nb\\n' > y; diff -D "
        "FOO -s x y; echo rc=$?",
        "a\nb\nFiles x and y are identical\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nb\\n' > y; diff --line-format='[%l]' x y; "
        "rc=$?; echo; echo rc=$rc",
        "[a][b]\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff --line-format='[%l]' x x; rc=$?; echo; echo rc=$r"
        "c",
        "[a][b]\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '' > x; printf '' > y; diff -D FOO x y; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf '' > x; printf 'a\\n' > y; diff -D FOO x y; echo rc=$?",
        "#ifdef FOO\na\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf '' > y; diff -D FOO x y; echo rc=$?",
        "#ifndef FOO\na\n#endif /* ! FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > q/a; echo 1 > p/"
        "b; echo 2 > q/b; echo 3 > p/c; diff -D FOO p q; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > q/a; echo 1 > p/"
        "b; echo 2 > q/b; diff -r --line-format='%L' p q; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > q/a; diff -s -D "
        "FOO p q; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 2 > q/b; diff -N -D "
        "FOO p q; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "printf 'a\\n\\nb\\n' > x; printf 'a\\nb\\n' > y; diff -"
        "B -D FOO x y; echo rc=$?",
        "a\n\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n\\nb\\n' > x; printf 'a\\nb\\n' > y; diff -"
        "B --old-group-format='OLD %<' --unchanged-group-fo"
        "rmat='SAME %=' x y; echo rc=$?",
        "SAME a\n\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nzz\\nb\\n' > x; printf 'a\\nb\\nc\\n' > y; d"
        "iff -I zz --old-group-format='OLD %<' --new-group-"
        "format='NEW %>' --unchanged-group-format='SAME %=' x y; echo rc=$?",
        "SAME a\nzz\nb\nNEW c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nzz\\nb\\n' > x; printf 'a\\nb\\n' > y; diff"
        " -I zz --line-format='%dn %L' x y; echo rc=$?",
        "1 a\n2 zz\n3 b\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nzz\\nb\\n' > x; printf 'a\\nzy\\nb\\n' > y; "
        "diff -I 'z.' --changed-group-format='CH %<%>' --un"
        "changed-group-format='SAME %=' x y; echo rc=$?",
        "SAME a\nzz\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'A\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -i "
        "--line-format='%L' x y; echo rc=$?",
        "A\nb\nc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'A\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -i "
        "--unchanged-group-format='%<|%>|%=' --changed-grou"
        "p-format='' x y; echo rc=$?",
        "A\n|a\n|A\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'A\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -i "
        "--old-line-format='O%L' --new-line-format='N%L' --"
        "unchanged-line-format='U%L' --unchanged-group-form"
        "at='%<|%>|%=' --changed-group-format='%=|%<|%>' x y; echo rc=$?",
        "OA\n|Na\n|UA\nUb\n|Ob\n|Nc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nb\\nc\\n' > y; diff "
        "--old-line-format='O%L' --new-line-format='N%L' --"
        "unchanged-line-format='U%L' --new-group-format='[%"
        "<|%>|%=]' x y; echo rc=$?",
        "Ua\nUb\n[|Nc\n|]rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nb\\n' > y; diff "
        "--old-line-format='O%L' --new-line-format='N%L' --"
        "unchanged-line-format='U%L' --old-group-format='[%"
        "<|%>|%=]' x y; echo rc=$?",
        "Ua\nUb\n[Oc\n||Uc\n]rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t "
        "--line-format='%L' x y; echo rc=$?",
        "a       b\na       c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t --tabsize=3 --line-form"
        "at='<%l>' x y; rc=$?; echo; echo rc=$rc",
        "<a  b><a  c>\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -T "
        "--line-format='%L' x y; echo rc=$?",
        "a\tb\na\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t "
        "-D FOO x y; echo rc=$?",
        "#ifndef FOO\n"
        "a       b\n"
        "#else /* FOO */\n"
        "a       c\n"
        "#endif /* FOO */\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\r\\nb\\r\\n' > x; printf 'a\\nc\\n' > y; diff"
        " --strip-trailing-cr --line-format='<%l>' x y | od"
        " -c | head -5; echo rc=$?",
        "0000000   <   a   >   <   b   >   <   c   >\n0000011\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'x\\na\\n' > x; printf 'a\\ny\\n' > y; diff --l"
        "ine-format='%dn %L' x y; echo rc=$?",
        "1 x\n2 a\n2 y\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'x\\na\\n' > x; printf 'a\\ny\\n' > y; diff --u"
        "nchanged-line-format='%dn %L' --old-line-format='%"
        "dn< %L' --new-line-format='%dn> %L' x y; echo rc=$?",
        "1< x\n2 a\n2> y\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%5.3dn|%-5dn|%05dn|%.0dn|%L' x y; echo rc=$?",
        "  001|1    |00001|1|a\n"
        "  002|2    |00002|2|b\n"
        "  002|2    |00002|2|c\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format=\"%'dn|%-'5dn|%0-5dn|%-05dn|%L\" x y; echo rc=$?",
        "1|1    |1    |1    |a\n"
        "2|2    |2    |2    |b\n"
        "2|2    |2    |2    |c\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%+dn|% dn|%#xn|%5n|%dq|%L' x y; echo rc=$?",
        "%+dn|% dn|%#xn|%5n|%dq|a\n"
        "%+dn|% dn|%#xn|%5n|%dq|b\n"
        "%+dn|% dn|%#xn|%5n|%dq|c\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%5.dn|%.dn|%.5xn|%10.5Xn|%5on|%L' x y; echo rc=$?",
        "    1|1|00001|     00001|    1|a\n"
        "    2|2|00002|     00002|    2|b\n"
        "    2|2|00002|     00002|    2|c\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%d|%dN|%in|%un|%5|%L' x y; echo rc=$?",
        "%d|%dN|%in|%un|%5|a\n"
        "%d|%dN|%in|%un|%5|b\n"
        "%d|%dN|%in|%un|%5|c\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%--5dn|%00dn|%1234567dn' x y | wc -c; echo rc=$?",
        "3703725\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 1 300 > x; seq 1 300 > y; echo z >> y; diff --"
        "unchanged-line-format='' --new-line-format='%xn %X"
        "n %on %dn%L' x y; echo rc=$?",
        "12d 12D 455 301z\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format=\"%c'ab'|%c''|%c'\\\\'|%c'''|%c'\\\\8'|%L\" x"
        " y; echo rc=$?",
        "%c'ab'|%c''|%c'\\'|%c'''|%c'\\8'|a\n"
        "%c'ab'|%c''|%c'\\'|%c'''|%c'\\8'|b\n"
        "%c'ab'|%c''|%c'\\'|%c'''|%c'\\8'|c\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format=\"%c'\\\\1234'|%c'\\\\400'|%c'\\\\0'|%c'\\\\12'|"
        "%c'\\\\7'|%L\" x y | od -c | head; echo rc=$?",
        "0000000   %   c   '   \\   1   2   3   4   '   |  \\"
        "0   |  \\0   |  \\n   |\n"
        "0000020  \\a   |   a  \\n   %   c   '   \\   1   2   "
        "3   4   '   |  \\0   |\n"
        "0000040  \\0   |  \\n   |  \\a   |   b  \\n   %   c   "
        "'   \\   1   2   3   4\n"
        "0000060   '   |  \\0   |  \\0   |  \\n   |  \\a   |   c  \\n\n"
        "0000074\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format=\"%c'\\\\377'|%c'x|%c|%cx|%L\" x y | od -c "
        "| head; echo rc=$?",
        "0000000 377   |   %   c   '   x   |   %   c   |   "
        "%   c   x   |   a  \\n\n"
        "0000020 377   |   %   c   '   x   |   %   c   |   "
        "%   c   x   |   b  \\n\n"
        "0000040 377   |   %   c   '   x   |   %   c   |   "
        "%   c   x   |   c  \\n\n"
        "0000060\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format=\"%c':'%c'?'%c')'%L\" x y; echo rc=$?",
        ":?)a\n:?)b\n:?)c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%<%>%=%L' x y; echo rc=$?",
        "%<%>%=a\n%<%>%=b\n%<%>%=c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format='%(n=1?y:n)%L' x y; echo rc=$?",
        "%(n=1?y:n)a\n%(n=1?y:n)b\n%(n=1?y:n)c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "hanged-group-format='%l|%L|%dn|%%|%<' --unchanged-"
        "group-format='' x y; echo rc=$?",
        "%l|%L|1|%|b\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nc\\n' > y; diff "
        "--old-group-format=$'%de %df %dl %dm %dn | %dE %dF"
        " %dL %dM %dN\\n' --unchanged-group-format='' x y; echo rc=$?",
        "1 2 2 3 1 | 1 2 1 2 0\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nc\\n' > x; printf 'a\\nb\\nc\\n' > y; diff "
        "--new-group-format=$'%de %df %dl %dm %dn | %dE %dF"
        " %dL %dM %dN\\n' --unchanged-group-format='' x y; echo rc=$?",
        "1 2 1 2 0 | 1 2 2 3 1\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\nd\\n' > x; printf 'a\\nX\\nY\\nZ\\nd\\n"
        "' > y; diff --changed-group-format=$'%de %df %dl %"
        "dm %dn | %dE %dF %dL %dM %dN\\n' --unchanged-group-"
        "format=$'= %de %df %dl %dm %dn | %dE %dF %dL %dM %"
        "dN\\n' x y; echo rc=$?",
        "= 0 1 1 2 1 | 0 1 1 2 1\n"
        "1 2 3 4 2 | 1 2 4 5 3\n"
        "= 3 4 4 5 1 | 4 5 5 6 1\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'b\\n' > x; printf 'c\\n' > y; diff --changed"
        "-group-format=$'%de %df %dl %dm %dn | %dE %dF %dL "
        "%dM %dN\\n' x y; echo rc=$?",
        "0 1 1 2 1 | 0 1 1 2 1\nrc=1\n",
        "",
        0,
    ),
    (
        "printf '' > x; printf 'c\\n' > y; diff --new-group-"
        "format=$'%de %df %dl %dm %dn | %dE %dF %dL %dM %dN"
        "\\n' x y; echo rc=$?",
        "0 1 0 1 0 | 0 1 1 2 1\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'c\\n' > x; printf '' > y; diff --old-group-"
        "format=$'%de %df %dl %dm %dn | %dE %dF %dL %dM %dN"
        "\\n' x y; echo rc=$?",
        "0 1 1 2 1 | 0 1 0 1 0\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format=$'%(e=1?first:)%(n=1?one"
        ":many)%(1=1?y:n)%(1=2?y:n)%(N=n?same:diff)\\n' --un"
        "changed-group-format='' x y; echo rc=$?",
        "firstoneynsame\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format=$'%(e=1?%(n=1?in:out):no"
        ")|%(e=2?a:%(n=1?nested:b))\\n' --unchanged-group-fo"
        "rmat='' x y; echo rc=$?",
        "in|nested\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format=$'%(e=1?%<:%>)|%(e=2?%<:"
        "%>)|%(n=1?%dn%%%c\\'!\\':)\\n' --unchanged-group-form"
        "at='' x y; echo rc=$?",
        "b\n|X\n|1%!\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format=$'%(a=b?x:y)|%(n=1?T|%(n"
        "=1?T:E|%(n=1)|%(n?a:b)|%(=1?a:b)\\n' --unchanged-gr"
        "oup-format='' x y; echo rc=$?",
        "%(a=b?x:y)|T|T|%(n?a|%(=1?a:b)\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format=$'%(n=01?a:b)|%(n=1 ?a:b"
        ")|%( n=1?a:b)|%(n =1?a:b)|%(n=+1?a:b)|%(1234567890"
        "1234567890123=n?a:b)\\n' --unchanged-group-format='' x y; echo rc=$?",
        "a|%(n=1 ?a:b)|%( n=1?a:b)|%(n =1?a:b)|%(n=+1?a:b)|"
        "%(12345678901234567890123=n?a:b)\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format=$'%(n=1?a:b:c)|%(n=1?a)|"
        "%(n=2?a?b:c)|%(n=1?(x):[y])|%(n=2?(x):(y))\\n' --un"
        "changed-group-format='' x y; echo rc=$?",
        "a|a)|c|(x)|(y)\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format=$'%(n=1?a%(n=2?p:q):z)|%"
        "(n=2?a:%(n=1?p:q)z)|%(n=2?%q:%z)\\n' --unchanged-gr"
        "oup-format='' x y; echo rc=$?",
        "aq|pz|%z\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; di"
        "ff --changed-group-format=$'%5dn|%-5dN|%05de|%.3df"
        "|%xl|%om|%XM|%q|%d|%dq|%5\\n' --unchanged-group-for"
        "mat='' x y; echo rc=$?",
        "    1|1    |00001|002|2|3|3|%q|%d|%dq|%5\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-fo"
        "rmat=\"%c'x'%c'\\\\101'%c'ab'%%%\" --unchanged-group-format='' x y; rc=$?; ec"
        "ho; echo rc=$rc",
        "xA%c'ab'%%\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nc' > y; diff --changed-group-format='<%<><%>>"
        "' --unchanged-group-format='=%==' x y; rc=$?; echo; echo rc=$rc",
        "=a\n=<b\n><c\n>\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nb\\n' > y; diff -D FO"
        "O x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nb\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nb\\n' > y; diff --line-format='<%L>' x y; rc="
        "$?; echo; echo rc=$rc",
        "<a\n><b><b\n>\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nb\\n' > y; diff --line-format='<%l>' x y; rc="
        "$?; echo; echo rc=$rc",
        "<a><b><b>\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nb' > y; diff --old-line-format='O<%L>' --n"
        "ew-line-format='N<%L>' --unchanged-line-format='U<%L>' x y; rc=$?; echo; echo"
        " rc=$rc",
        "U<a\n>O<b\n>N<b>\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nb' > y; diff --line-format='<%L>' x y; rc=$?;"
        " echo; echo rc=$rc",
        "<a\n><b>\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nb' > y; diff --unchanged-group-format='G%=' x"
        " y; rc=$?; echo; echo rc=$rc",
        "Ga\nb\n\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\0b\\n' > x; printf 'a\\0c\\n' > y; diff -D "
        "FOO x y; echo rc=$?",
        "Binary files x and y differ\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\0b\\n' > x; printf 'a\\0c\\n' > y; diff -a "
        "-D FOO x y | od -c | head; echo rc=$?",
        "0000000   #   i   f   n   d   e   f       F   O   "
        "O  \\n   a  \\0   b  \\n\n"
        "0000020   #   e   l   s   e       /   *       F   "
        "O   O       *   /  \\n\n"
        "0000040   a  \\0   c  \\n   #   e   n   d   i   f   "
        "    /   *       F   O\n"
        "0000060   O       *   /  \\n\n"
        "0000065\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO --label L1 --label L2 x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "'' x y; echo rc=$?",
        "a\n#ifndef \nb\n#else /*  */\nc\n#endif /*  */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "'%<' x y; echo rc=$?",
        "a\n#ifndef b\n\nb\n#else /* b\n */\nc\n#endif /* b\n */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "'a%%b' x y; echo rc=$?",
        "a\n#ifndef a%b\nb\n#else /* a%b */\nc\n#endif /* a%b */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "'N%dn' x y; echo rc=$?",
        "a\n#ifndef N1\nb\n#else /* N1 */\nc\n#endif /* N1 */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --i"
        "fdef x y; echo rc=$?",
        "rc=2\n",
        "diff: missing operand after 'y'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format x y; echo rc=$?",
        "rc=2\n",
        "diff: missing operand after 'y'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format= x y; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld-group-format= --new-group-format= x y; echo rc=$?",
        "a\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-form='%L' --old-group='<%<' --new-line='N%L' x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --new-line-format option value 'N%L'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --o"
        "ld='<%<' x y; echo rc=$?",
        "rc=2\n",
        "diff: option '--old=<%<' is ambiguous; possibiliti"
        "es: '--old-group-format' '--old-line-format'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --u"
        "nchanged='<%<' x y; echo rc=$?",
        "rc=2\n",
        "diff: option '--unchanged=<%<' is ambiguous; possi"
        "bilities: '--unchanged-group-format' '--unchanged-line-format'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --m"
        "inimal --speed-large-files -d x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --f"
        "rom-file=x -D FOO y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=1 -t x y; echo rc=$?",
        "1c1\n< a b\n---\n> a c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=+4 -t x y; echo rc=$?",
        "1c1\n< a   b\n---\n> a   c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=' 4' -t x y; echo rc=$?",
        "1c1\n< a   b\n---\n> a   c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4x -t x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize '4x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=-4 -t x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize '-4'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize= -t x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize ''\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=04 -t x y; echo rc=$?",
        "1c1\n< a   b\n---\n> a   c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4 --tabsize=8 -t x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting tabsize options\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4 --tabsize=4 -t x y; echo rc=$?",
        "1c1\n< a   b\n---\n> a   c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4 --tabsize=x -t x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=99999999999999999999 x y; echo rc=$?",
        "1c1\n< a\tb\n---\n> a\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=9223372036854775807 x y; echo rc=$?",
        "1c1\n< a\tb\n---\n> a\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=20 -t x y; echo rc=$?",
        "1c1\n< a                   b\n---\n> a                   c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "abs=4 -t x y; echo rc=$?",
        "1c1\n< a   b\n---\n> a   c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -W "
        "x --tabsize=x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=x -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=x -U x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -U "
        "x --tabsize=x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=x -u -c x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=3 -t -y -W 30 x y; echo rc=$?",
        "a  b          |  a  c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=3 -y -W 31 x y; echo rc=$?",
        "a\tb\t\t\t\t|\ta\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=5 -y -W 40 x y; echo rc=$?",
        "a\tb\t\t   |\ta\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tb\\n' > y; diff --t"
        "absize=5 -y -W 40 --left-column x y; echo rc=$?",
        "a\tb\t\t   (\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\tcdefghijkl\\n' > x; printf 'a\\tb\\tcde"
        "fghijkl\\nz\\n' > y; diff --tabsize=4 -y -W 24 x y; echo rc=$?",
        "a\tb\tc\ta\tb\tc\n\t\t  >\tz\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\tcdefghijkl\\n' > x; printf 'a\\tb\\tcde"
        "fghijkl\\nz\\n' > y; diff --tabsize=4 -t -y -W 24 x y; echo rc=$?",
        "a   b   cd    a   b   cd\n           >  z\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4 -tc x y | tail -n +3; echo rc=$?",
        "***************\n*** 1 ****\n! a   b\n--- 1 ----\n! a   c\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'ab\\tc\\rd\\tx\\n' > x; printf 'q\\n' > y; diff"
        " --tabsize=4 -t x y | od -c | head; echo rc=$?",
        "0000000   1   c   1  \\n   <       a   b           "
        "c  \\r   <       d    \n"
        "0000020           x  \\n   -   -   -  \\n   >       q  \\n\n"
        "0000034\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a  b\\n' > y; diff --t"
        "absize=3 -E x y; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'ab\\tc\\n' > x; printf 'ab  c\\n' > y; diff -"
        "-tabsize=4 -E x y; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4 -t -e x y; echo rc=$?",
        "1c\na   c\n.\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff --t"
        "absize=4 -t -n x y; echo rc=$?",
        "d1 1\na1 1\na   c\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > p/A; echo 2 > q/"
        "A; echo 2 > q/a; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/A and q/A differ\nFiles p/a and q/a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > p/B; echo 2 > q/"
        "A; echo 2 > q/b; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/a and q/A differ\nFiles p/B and q/b differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 2 > q/A; echo 2 > q/"
        "a; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/a and q/a differ\nOnly in q: A\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 1 > p/a; echo 2 > q/"
        "a; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/a and q/a differ\nOnly in p: A\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 1 > p/a; echo 2 > q/"
        "A; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/A and q/A differ\nOnly in p: a\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > p/A; echo 1 > p/"
        "b; echo 2 > q/B; echo 2 > q/a; diff --ignore-file-"
        "name-case -q p q; echo rc=$?",
        "Files p/a and q/a differ\n"
        "Only in p: A\n"
        "Files p/b and q/B differ\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/Ab; echo 1 > p/aB; echo 2 > "
        "q/AB; echo 2 > q/ab; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/Ab and q/AB differ\nFiles p/aB and q/ab differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/Ab; echo 1 > p/aB; echo 2 > "
        "q/AB; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/Ab and q/AB differ\nOnly in p: aB\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/AB; echo 2 > q/Ab; echo 2 > "
        "q/aB; echo 2 > q/ab; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/AB and q/Ab differ\nOnly in q: aB\nOnly in q: ab\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/Ab; echo 1 > p/aB; echo 1 > "
        "p/ab; echo 2 > q/AB; echo 2 > q/aB; diff --ignore-"
        "file-name-case -q p q; echo rc=$?",
        "Files p/Ab and q/AB differ\n"
        "Files p/aB and q/aB differ\n"
        "Only in p: ab\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/Ab; echo 1 > p/aB; echo 1 > "
        "p/ab; echo 2 > q/AB; echo 2 > q/ab; echo 2 > q/aB;"
        " diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/Ab and q/AB differ\n"
        "Files p/aB and q/aB differ\n"
        "Files p/ab and q/ab differ\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; for n in a B _x Z; do echo 1 > p/$n; ec"
        "ho 2 > q/$n; done; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/_x and q/_x differ\n"
        "Files p/a and q/a differ\n"
        "Files p/B and q/B differ\n"
        "Files p/Z and q/Z differ\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; for n in a B _x Z; do echo 1 > p/$n; ec"
        "ho 2 > q/$n; done; diff -q p q; echo rc=$?",
        "Files p/B and q/B differ\n"
        "Files p/Z and q/Z differ\n"
        "Files p/_x and q/_x differ\n"
        "Files p/a and q/a differ\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; for n in a B _x Z '[' '`'; do echo 1 > "
        "p/$n; done; for n in A b _X z; do echo 2 > q/$n; d"
        "one; diff --ignore-file-name-case -q p q; echo rc=$?",
        "Only in p: [\n"
        "Files p/_x and q/_X differ\n"
        "Only in p: `\n"
        "Files p/a and q/A differ\n"
        "Files p/B and q/b differ\n"
        "Files p/Z and q/z differ\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/é; echo 2 > q/É; diff --igno"
        "re-file-name-case -q p q; echo rc=$?",
        "Only in q: É\nOnly in p: é\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --no-i"
        "gnore-file-name-case --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/A and q/a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --igno"
        "re-file-name-c -q p q; echo rc=$?",
        "Files p/A and q/a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --igno"
        "re-file -q p q; echo rc=$?",
        "Files p/A and q/a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/A; diff --igno"
        "re-file-name-case -x a p q; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/A; diff -x a -"
        "-ignore-file-name-case p q; echo rc=$?",
        "diff -x a --ignore-file-name-case p/A q/A\n"
        "1c1\n"
        "< 1\n"
        "---\n"
        "> 2\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/A; diff --igno"
        "re-file-name-case -x 'a*' -q p q; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/A; printf 'a\\n"
        "' > pats; diff --ignore-file-name-case -X pats -q p q; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p; echo 1 > p/A; echo 2 > a; diff --ignore-f"
        "ile-name-case -q p a; echo rc=$?",
        "Files p/A and a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo 1 > p/A; echo 2 > a; diff --ignore-f"
        "ile-name-case -q a p; echo rc=$?",
        "Files a and p/A differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo 1 > p/A; echo 3 > p/a; echo 2 > a; d"
        "iff --ignore-file-name-case -q p a; echo rc=$?",
        "Files p/a and a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo 1 > p/A; echo 3 > p/a; echo 2 > A; d"
        "iff --ignore-file-name-case -q p A; echo rc=$?",
        "Files p/A and A differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo 1 > p/A; echo 3 > p/a; echo 2 > Aa; "
        "diff --ignore-file-name-case -q p Aa; echo rc=$?",
        "rc=2\n",
        "diff: p/Aa: No such file or directory\n",
        0,
    ),
    (
        "mkdir p; echo 1 > p/A; echo 2 > a; diff -q p a; echo rc=$?",
        "rc=2\n",
        "diff: p/a: No such file or directory\n",
        0,
    ),
    (
        "mkdir -p p/D q/d; echo 1 > p/D/f; echo 2 > q/d/F; "
        "diff --ignore-file-name-case -rq p q; echo rc=$?",
        "Files p/D/f and q/d/F differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p p/D q/d; echo 1 > p/D/f; echo 2 > q/d/F; "
        "diff --ignore-file-name-case -q p q; echo rc=$?",
        "Common subdirectories: p/D and q/d\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p p/D q; echo 1 > p/D/f; echo 2 > q/d; diff"
        " --ignore-file-name-case -q p q; echo rc=$?",
        "File p/D is a directory while file q/d is a regular file\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/a; diff --igno"
        "re-file-name-case -N -q p q; echo rc=$?",
        "Files p/A and q/a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/A; echo 2 > q/b; diff --igno"
        "re-file-name-case -N -q p q; echo rc=$?",
        "Files p/A and q/A differ\nFiles p/b and q/b differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/"
        "a; echo 2 > q/a; diff -S b -q p q; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/"
        "a; echo 2 > q/a; diff -S B -q p q; echo rc=$?",
        "Files p/B and q/B differ\nFiles p/a and q/a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/"
        "a; echo 2 > q/a; diff -S A --ignore-file-name-case"
        " -q p q; echo rc=$?",
        "Files p/a and q/a differ\nFiles p/B and q/B differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/"
        "a; echo 2 > q/a; diff -S a -S c -q p q; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -S option value 'c'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/"
        "a; echo 2 > q/a; diff -S c -S a -q p q; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -S option value 'a'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/"
        "a; echo 2 > q/a; diff -S '' -q p q; echo rc=$?",
        "Files p/B and q/B differ\nFiles p/a and q/a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > p/c; echo 2 > q/"
        "b; echo 2 > q/d; diff -S b p q; echo rc=$?",
        "Only in q: b\nOnly in p: c\nOnly in q: d\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 1 > p/c; echo 2 > q/"
        "b; echo 2 > q/d; diff -S c -N -q p q; echo rc=$?",
        "Files p/c and q/c differ\nFiles p/d and q/d differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/ab; echo 2 > q/ab; echo 1 > "
        "p/abc; echo 2 > q/abc; diff -S abc -q p q; echo rc=$?",
        "Files p/abc and q/abc differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/ab; echo 2 > q/ab; echo 1 > "
        "p/abc; echo 2 > q/abc; diff --starting-file abb -q p q; echo rc=$?",
        "Files p/abc and q/abc differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/ab; echo 2 > q/ab; diff --st"
        "arting -q p q; echo rc=$?",
        "diff --starting -q p/ab q/ab\n1c1\n< 1\n---\n> 2\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo 1 > p/a; echo 2 > a; diff -S z -q p a; echo rc=$?",
        "Files p/a and a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p p/d q/d; echo 1 > p/d/a; echo 2 > q/d/a; "
        "diff -S e -r p q; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p p/d q/d; echo 1 > p/d/a; echo 2 > q/d/a; "
        "diff -S d p q; echo rc=$?",
        "Common subdirectories: p/d and q/d\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-c --tabsize=x x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-c -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "x -u -c x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-c -U x x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-y -U x x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "--horizon-lines=x -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid horizon length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "x --horizon-lines=x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "olor=bad -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid color 'bad'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "x --color=bad x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -L "
        "a -L b -L c -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: too many file label options\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "x -L a -L b -L c x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -I "
        "'\\(' -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: \\(: Unmatched ( or \\(\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "x -I '\\(' x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -F "
        "'\\(' -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: \\(: Unmatched ( or \\(\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "x -F '\\(' x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir p q; diff -S a -S c -W x p q; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -S option value 'c'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir p q; diff -W x -S a -S c p q; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir p q; diff --starting-file=a --starting-file=c p q; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -S option value 'c'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir p q; diff -S a --starting-file=c p q; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -S option value 'c'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 2 > q/a; diff -S a -"
        "S a -q p q; echo rc=$?",
        "Files p/a and q/a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --f"
        "rom-file=x --from-file=y -W x x; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --from-file option value 'y'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "x --from-file=x --from-file=y x; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --f"
        "rom-file=x --to-file=y -W x x; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "hanged-group-format=X --unchanged-group-format=Y -"
        "D FOO x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -D option value '%='\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --u"
        "nchanged-group-format=Y -D FOO x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -D option value '%='\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "hanged-group-format=X -D FOO x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -D option value '#ifndef FOO\n"
        "%<#else /* FOO */\n"
        "%>#endif /* FOO */\n"
        "'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --u"
        "nchanged-line-format=U --new-line-format=N --line-"
        "format=L x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting --line-format option value 'L'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "--normal x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-u -U 2 --unified=1 x y | tail -n +3; echo rc=$?",
        "@@ -1,2 +1,2 @@\n a\n-b\n+c\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -u -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -W x -u x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-W x -D FOO x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --t"
        "absize=4 --tabsize=8 -W x x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting tabsize options\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "x --tabsize=4 --tabsize=8 x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "10 -W 20 --tabsize=x x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting width options\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --t"
        "absize=x -W 10 -W 20 x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid tabsize 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "10 -W 20 -u -c x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting width options\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-c -W 10 -W 20 x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-c x; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-c x y z; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --t"
        "absize=4 --tabsize=8 x; echo rc=$?",
        "rc=2\n",
        "diff: conflicting tabsize options\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -W "
        "10 -W 20 x; echo rc=$?",
        "rc=2\n",
        "diff: conflicting width options\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -D BAR x; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -D option value '#ifndef BAR\n"
        "%<#endif /* ! BAR */\n"
        "'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-c nonexist y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-fo"
        "rmat='%(9223372036854775807=n?a:b)|%(9223372036854775808=n?a:b)|%(4294967296="
        "n?a:b)|%(2147483648=n?a:b)|%(18446744073709551615=n?a:b)|%(184467440737095516"
        "16=n?a:b)|%(000000000000000000000000001=n?a:b)|%(n=00000000000000000000000000"
        "00000001?a:b)' --unchanged-group-format='' x y; rc=$?; echo; echo rc=$rc",
        "b|%(9223372036854775808=n?a:b)|b|b|%(18446744073709551615=n?a:b)|%(1844674407"
        "3709551616=n?a:b)|a|a\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-fo"
        "rmat='%(1=1?a:b)|%(0=n?a:b)|%(n=n?a:b)|%(e=E?a:b)|%(F=f?a:b)|%(l=L?a:b)|%(m=M"
        "?a:b)|%(1=l?a:b)|%(2=l?a:b)' --unchanged-group-format='' x y; rc=$?; echo; ec"
        "ho rc=$rc",
        "a|b|a|a|a|a|a|b|a\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-fo"
        "rmat='%(n=1?%(n=1?%(n=1?deep:):):)|%(n=2?:%(n=2?:%(n=2?:else)))' --unchanged-"
        "group-format='' x y; rc=$?; echo; echo rc=$rc",
        "deep|else\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nX\\nc\\n' > y; diff --changed-group-fo"
        "rmat='%.0dn|%.0dN|%5.0dn|%-3dn|' --old-group-format='[%.0dN|%0dN|%.dN|%3.0dN|"
        "%xN|%.0xN]' --unchanged-group-format='' x y; rc=$?; echo; echo rc=$rc",
        "1|1|    1|1  |\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format='[%"
        ".0dN|%0dN|%.dN|%3.0dN|%xN|%.0xN|%05.2dn|%-05dn|%5.3xn]' --unchanged-group-for"
        "mat='' x y; rc=$?; echo; echo rc=$rc",
        "[|0||   |0||   01|1    |  001]\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb' > x; printf 'a\\nb\\n' > y; diff -w --line-format='<%L>' x y; "
        "rc=$?; echo; echo rc=$rc",
        "<a\n><b>\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nb' > y; diff -w --line-format='<%L>' x y; "
        "rc=$?; echo; echo rc=$rc",
        "<a\n><b\n>\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n b\\n' > x; printf 'a\\nb \\n' > y; diff -"
        "w --old-line-format='O%L' --new-line-format='N%L' "
        "--unchanged-line-format='U%L' x y; echo rc=$?",
        "Ua\nU b\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -y "
        "--line-format=%L x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine-format=%L --suppress-common-lines --left-column x y; echo rc=$?",
        "a\nb\nc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO --color=always x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\nd\\ne\\nf\\ng\\n' > x; printf 'a\\nb\\n"
        "c\\nX\\ne\\nf\\ng\\n' > y; diff -U 1 -D FOO x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -U "
        "1 --line-format=%L x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -C "
        "1 --old-group-format=%L x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "ontext --line-format=%L x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "mkdir p q; for n in AB Ab aB; do echo 1 > p/$n; do"
        "ne; for n in Ab ab; do echo 2 > q/$n; done; diff -"
        "-ignore-file-name-case -q p q; echo rc=$?",
        "Files p/Ab and q/Ab differ\n"
        "Files p/AB and q/ab differ\n"
        "Only in p: aB\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; for n in Ab aB ab; do echo 1 > p/$n; do"
        "ne; for n in AB ab; do echo 2 > q/$n; done; diff -"
        "-ignore-file-name-case -q p q; echo rc=$?",
        "Files p/Ab and q/AB differ\n"
        "Files p/ab and q/ab differ\n"
        "Only in p: aB\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; for n in ab aB; do echo 1 > p/$n; done;"
        " for n in AB Ab aB; do echo 2 > q/$n; done; diff -"
        "-ignore-file-name-case -q p q; echo rc=$?",
        "Files p/aB and q/aB differ\n"
        "Files p/ab and q/AB differ\n"
        "Only in q: Ab\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/É; echo 2 > q/é; LC_ALL=C.UT"
        "F-8 diff --ignore-file-name-case -q p q; echo rc=$?",
        "Only in p: É\nOnly in q: é\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/Éa; echo 2 > q/ÉA; LC_ALL=C."
        "UTF-8 diff --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/Éa and q/ÉA differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; for n in a B _x Z '[' é É; do echo 1 > "
        "p/$n; echo 2 > q/$n; done; LC_ALL=C.UTF-8 diff --i"
        "gnore-file-name-case -q p q; echo rc=$?",
        "Files p/[ and q/[ differ\n"
        "Files p/_x and q/_x differ\n"
        "Files p/a and q/a differ\n"
        "Files p/B and q/B differ\n"
        "Files p/Z and q/Z differ\n"
        "Files p/É and q/É differ\n"
        "Files p/é and q/é differ\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo 1 > p/a; echo 2 > a; diff -D FOO p a; echo rc=$?",
        "#ifndef FOO\n1\n#else /* FOO */\n2\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo 1 > p/a; echo 2 > a; diff --line-for"
        "mat=%L a p; echo rc=$?",
        "2\n1\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; diff -D FOO p q; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p q; diff -D FOO -q p q; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p; diff -D FOO p nonexist; echo rc=$?",
        "rc=2\n",
        "diff: nonexist: No such file or directory\n",
        0,
    ),
    (
        "diff -D FOO nonexist1 nonexist2; echo rc=$?",
        "rc=2\n",
        "diff: nonexist1: No such file or directory\n"
        "diff: nonexist2: No such file or directory\n",
        0,
    ),
    (
        "mkdir p; echo 1 > p/a; diff -D FOO p p; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > x; diff --from-file=x -D FOO p q; echo rc=$?",
        "rc=2\n",
        "diff: p/x: No such file or directory\n"
        "diff: q/x: No such file or directory\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 1 > x;"
        " diff --from-file=p -D FOO q x; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p q; for n in A B; do echo 1 > p/$n; echo 2 "
        "> q/$n; done; diff --ignore-file-name-case -x a --"
        "no-ignore-file-name-case -x b -q p q; echo rc=$?",
        "Files p/B and q/B differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; for n in A B; do echo 1 > p/$n; echo 2 "
        "> q/$n; done; diff -x a --ignore-file-name-case -x"
        " b --no-ignore-file-name-case -q p q; echo rc=$?",
        "Files p/A and q/A differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; for n in A B; do echo 1 > p/$n; echo 2 "
        "> q/$n; done; printf 'a\\nb\\n' > pats; diff -X pats"
        " --ignore-file-name-case -q p q; echo rc=$?",
        "Files p/A and q/A differ\nFiles p/B and q/B differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; for n in A B; do echo 1 > p/$n; echo 2 "
        "> q/$n; done; printf 'a\\n' > pats; printf 'b\\n' > "
        "pats2; diff -X pats --ignore-file-name-case -X pat"
        "s2 -q p q; echo rc=$?",
        "Files p/A and q/A differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/B; echo 2 > q/B; echo 1 > p/"
        "a; echo 2 > q/a; diff --ignore-file-name-case -S A"
        " --no-ignore-file-name-case -q p q; echo rc=$?",
        "Files p/B and q/B differ\nFiles p/a and q/a differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p p/B q/B; echo 1 > p/B/x; echo 2 > q/B/x; "
        "echo 1 > p/a; echo 2 > q/a; diff -r -S b -q p q; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/b; echo 2 > q/b; diff -S b -"
        "x b p q; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/a; echo 2 > q/c; diff -S b -"
        "N -q p q; echo rc=$?",
        "Files p/c and q/c differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/b; echo 2 > q/b; diff -Sb -q p q; echo rc=$?",
        "Files p/b and q/b differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/b; echo 2 > q/b; diff -qSb p q; echo rc=$?",
        "Files p/b and q/b differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/b; echo 2 > q/b; diff -S b -"
        "S b -S c -q p q; echo rc=$?",
        "rc=2\n",
        "diff: conflicting -S option value 'c'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -dD"
        " FOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -DF"
        "OO -DFOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --i"
        "fdef FOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --i"
        "fd=FOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --l"
        "ine=%L x y; echo rc=$?",
        "a\nb\nc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --c"
        "hanged=%L x y; echo rc=$?",
        "a\n%Lrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --n"
        "ew=%L x y; echo rc=$?",
        "rc=2\n",
        "diff: option '--new=%L' is ambiguous; possibilitie"
        "s: '--new-file' '--new-group-format' '--new-line-format'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --t"
        "ab=4 -t x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --m"
        "in x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --n"
        "o-ignore x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --i"
        "gnore-f x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --i"
        "gnore x y; echo rc=$?",
        "rc=2\n",
        "diff: option '--ignore' is ambiguous; possibilitie"
        "s: '--ignore-all-space' '--ignore-blank-lines' '--"
        "ignore-case' '--ignore-file-name-case' '--ignore-m"
        "atching-lines' '--ignore-space-change' '--ignore-t"
        "ab-expansion' '--ignore-trailing-space'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --t"
        "absize 4 -t x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --m"
        "inimal=1 x y; echo rc=$?",
        "rc=2\n",
        "diff: option '--minimal' doesn't allow an argument\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --i"
        "gnore-file-name-case=1 x y; echo rc=$?",
        "rc=2\n",
        "diff: option '--ignore-file-name-case' doesn't allow an argument\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -c "
        "-U x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -y "
        "-C x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO -C x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -c "
        "--unified=x x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -u "
        "-c -L a -L b -L c x y; echo rc=$?",
        "rc=2\n",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -L "
        "a -L b -L c -u -c x y; echo rc=$?",
        "rc=2\n",
        "diff: too many file label options\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -p "
        "-y x y; echo rc=$?",
        "a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t      |\tc\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -p "
        "-D FOO x y; echo rc=$?",
        "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -p "
        "x y | tail -n +3; echo rc=$?",
        "***************\n"
        "*** 1,2 ****\n"
        "  a\n"
        "! b\n"
        "--- 1,2 ----\n"
        "  a\n"
        "! c\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -F "
        "a x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -p "
        "--normal x y; echo rc=$?",
        "2c2\n< b\n---\n> c\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --h"
        "orizon-lines=x -u -c x y; echo rc=$?",
        "rc=2\n",
        "diff: invalid horizon length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff -D "
        "FOO --from-file=x --to-file=y x; echo rc=$?",
        "rc=2\n",
        "diff: --from-file and --to-file both specified\n",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a       b\\n' > y; dif"
        "f --tabsize=100000 -E x y; echo rc=$?",
        "1c1\n< a\tb\n---\n> a       b\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -D FOO x x; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -D FOO x ./x; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -s -D FOO x x; echo rc=$?",
        "a\nb\nFiles x and x are identical\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -y x x; echo rc=$?",
        "a\t\t\t\t\t\t\t\ta\nb\t\t\t\t\t\t\t\tb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -y -s x x; echo rc=$?",
        "a\t\t\t\t\t\t\t\ta\n"
        "b\t\t\t\t\t\t\t\tb\n"
        "Files x and x are identical\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; ln x h; diff --line-format='%"
        "dn:%L' x h; echo rc=$?",
        "1:a\n2:b\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; ln -s x l; diff --line-format"
        "='%dn:%L' x l; echo rc=$?",
        "1:a\n2:b\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -q -D FOO x x; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\0b\\n' > x; diff -D FOO x x; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff --unchanged-group-format"
        "='' x x; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -D FOO - - < x; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -D FOO nonexist nonexist; echo rc=$?",
        "rc=2\n",
        "diff: nonexist: No such file or directory\n"
        "diff: nonexist: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -N -D FOO nonexist nonexist; echo rc=$?",
        "rc=2\n",
        "diff: nonexist: No such file or directory\n"
        "diff: nonexist: No such file or directory\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 2 > x;"
        " diff --from-file=p -D FOO x q; echo rc=$?",
        "#ifndef FOO\n1\n#else /* FOO */\n2\n#endif /* FOO */\nrc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 2 > x;"
        " diff --from-file=p -D FOO q x; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 2 > x;"
        " diff --to-file=p -D FOO x q x; echo rc=$?",
        "#ifndef FOO\n2\n#else /* FOO */\n1\n#endif /* FOO */\nrc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p q; echo 1 > p/x; echo 2 > q/x; echo 2 > x;"
        " diff --from-file=p -D FOO nonexist q x; echo rc=$?",
        "rc=2\n",
        "diff: nonexist: No such file or directory\n"
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p; echo 1 > p/x; diff --from-file=p -D FOO p; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir d; echo 1 > d/f; diff -y -W 20 d d; echo rc=$?",
        "diff -y -W 20 d/f d/f\n1\t1\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; echo 1 > d/f; diff -y -W 20 -s d d; echo rc=$?",
        "diff -y -W 20 -s d/f d/f\n"
        "1\t1\n"
        "Files d/f and d/f are identical\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; echo 1 > d/f; diff -y -W 20 -r d ./d; echo rc=$?",
        "diff -y -W 20 -r d/f ./d/f\n1\t1\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -y -W 20 - - < x; echo rc=$?",
        "a\ta\nb\tb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -y -W 20 --suppress-comm"
        "on-lines x x; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -y -W 20 --left-column x x; echo rc=$?",
        "a     (\nb     (\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -y -W 20 -s - - < x; echo rc=$?",
        "a\ta\nb\tb\nFiles - and - are identical\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -s -D FOO - - < x; echo rc=$?",
        "a\nb\nFiles - and - are identical\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -D FOO - x < x; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -D FOO /dev/stdin - < x; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff --from-file=x -D FOO x; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -y -W 20 --from-file=x x x; echo rc=$?",
        "a\ta\nb\tb\na\ta\nb\tb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -y -W 20 x ./x; echo rc=$?",
        "a\ta\nb\tb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -q -y x x; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff --line-format=%L -q - - < x; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; diff -y -W 20 x - < x; echo rc=$?",
        "a\ta\nb\tb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --changed-group-format=ADDED x"
        " y; rc=$?; echo; echo rc=$rc",
        "a\nADDED\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\n' > y; diff --changed-group-format=GONE x "
        "y; rc=$?; echo; echo rc=$rc",
        "a\nGONE\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --changed-group-format=CH "
        "x y; rc=$?; echo; echo rc=$rc",
        "a\nCH\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --changed-group-format=ADDED -"
        "-new-group-format=NEW x y; rc=$?; echo; echo rc=$rc",
        "a\nNEW\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --changed-group-format=ADDED -"
        "-old-group-format=OLD x y; rc=$?; echo; echo rc=$rc",
        "a\nADDED\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --changed-group-format=ADDED -"
        "-new-group-format= x y; rc=$?; echo; echo rc=$rc",
        "a\n\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --new-group-format=NEW --chang"
        "ed-group-format=ADDED x y; rc=$?; echo; echo rc=$rc",
        "a\nNEW\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format=OLD --n"
        "ew-group-format=NEW x y; rc=$?; echo; echo rc=$rc",
        "a\nOLDNEW\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --old-group-format=OLD x y"
        "; rc=$?; echo; echo rc=$rc",
        "a\nOLDc\n\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > x; printf 'a\\nc\\n' > y; diff --new-group-format=NEW x y"
        "; rc=$?; echo; echo rc=$rc",
        "a\nb\nNEW\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --unchanged-group-format=U --c"
        "hanged-group-format='<%<|%>>' x y; rc=$?; echo; echo rc=$rc",
        "U<|b\n>\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x; printf 'a\\nb\\n' > y; diff --line-format=L --changed-grou"
        "p-format='C[%<|%>]' x y; rc=$?; echo; echo rc=$rc",
        "LC[|L]\nrc=1\n",
        "",
        0,
    ),
    (
        "yes r | head -65536 > x; echo A >> x; (echo A; yes"
        " r | head -65536) > y; diff -d x y; echo rc=$?",
        "0a1\n> A\n65537d65537\n< A\nrc=1\n",
        "",
        0,
    ),
    (
        "yes r | head -65536 > x; echo A >> x; (echo A; yes"
        " r | head -65536) > y; diff --minimal -u x y | hea"
        "d -4 | tail -2; echo rc=$?",
        "@@ -1,3 +1,4 @@\n+A\nrc=0\n",
        "",
        0,
    ),
    (
        "yes r | head -70000 > x; echo A >> x; (echo A; yes"
        " r | head -70000) > y; diff -d x y | wc -l; echo rc=$?",
        "4\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t "
        "--tabsize=65536 x y | wc -c; echo rc=$?",
        "131088\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a%65535sb\\n' '' > y; "
        "diff --tabsize=70000 -E x y > /dev/null; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a%69999sb\\n' '' > y; "
        "diff --tabsize=70000 -E x y > /dev/null; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p; echo a > p/x; diff -N p missing; echo rc=$?",
        "diff -N p/x missing/x\n1d0\n< a\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo a > p/x; diff -N missing p; echo rc=$?",
        "diff -N missing/x p/x\n0a1\n> a\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo a > p/x; diff -N -D FOO p missing; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir p; echo a > x; diff -N -D FOO --from-file=p missing x; echo rc=$?",
        "rc=2\n",
        "diff: -D option not supported with directories\n",
        0,
    ),
    (
        "mkdir d; diff --line-format= d d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p p/s; echo a > p/x; echo b > p/s/y; diff -r -N p missing; echo rc=$?",
        "diff -r -N p/s/y missing/s/y\n1d0\n< b\n"
        "diff -r -N p/x missing/x\n1d0\n< a\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p p/s; echo a > p/x; echo b > p/s/y; diff -r -N missing p; echo rc=$?",
        "diff -r -N missing/s/y p/s/y\n0a1\n> b\n"
        "diff -r -N missing/x p/x\n0a1\n> a\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p p/s; echo a > p/x; diff -N -q p missing; echo rc=$?",
        "Common subdirectories: p/s and missing/s\n"
        "Files p/x and missing/x differ\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo y > p/a; echo y > a; diff --ignore-file-name-case -x a p a; ech"
        "o rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p; echo x > p/a; echo y > a; diff -x a p a; echo rc=$?",
        "1c1\n< x\n---\n> y\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo y > p/A; echo x > p/B; echo y > a; diff --ignore-file-name-case"
        " -x b p a; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p; echo y > p/A; echo y > p/AA; echo y > a; diff --ignore-file-name-cas"
        "e a p; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p; echo a > p/x; diff -N p missing -y; echo rc=$?",
        "diff -N -y p/x missing/x\na\t\t\t\t\t\t\t      <\nrc=1\n",
        "",
        0,
    ),
    (
        "mkdir p; echo x > p/a; echo y > p/A; echo y > a; diff -x a --ignore-file-name"
        "-case p a; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p; echo y > p/A; echo y > a; diff --ignore-file-name-case -x a p a; ech"
        "o rc=$?",
        "rc=2\n",
        "diff: p/a: No such file or directory\n",
        0,
    ),
    (
        "mkdir p; echo y > p/A; echo y > a; diff --ignore-file-name-case p a; echo rc="
        "$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir p; ln -s nope p/a; echo y > p/A; echo y > a; diff --ignore-file-name-ca"
        "se p a; echo rc=$?",
        "rc=2\n",
        "diff: p/a: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\tb\\tc\\n' > x; printf 'a\\tb\\td\\n' > y; di"
        "ff -t --tabsize=5000 --line-format='%L' x y | wc -c; echo rc=$?",
        "20004\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '\\t\\t\\tb\\n' > x; printf '\\t\\t\\tc\\n' > y; di"
        "ff -t --tabsize=40 x y; echo rc=$?",
        "1c1\n"
        "<                                                 "
        "                                                  "
        "                      b\n"
        "---\n"
        ">                                                 "
        "                                                  "
        "                      c\n"
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > x; printf 'a\\tc\\n' > y; diff -t --tabsize=33 --old-line"
        "-format='-%l|' --new-line-format='+%l|' x y; rc=$?; echo; echo rc=$rc",
        "-a                                b|+a                                c|\n"
        "rc=1\n",
        "",
        0,
    ),
    # GNU's option loop checks each value as it takes it and stops at the
    # first word getopt refuses, so a bad value typed before that word is
    # the one refused; typed after it, or valid, the word is.
    (
        "diff --color=auto --nope a b",
        "",
        "diff: unrecognized option '--nope'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --color=bogus --nope a b",
        "",
        "diff: invalid color 'bogus'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --color=bogus -U a b",
        "",
        "diff: invalid color 'bogus'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --color=bogus -U x a b",
        "",
        "diff: invalid color 'bogus'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --horizon-lines=x --nope a b",
        "",
        "diff: invalid horizon length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --label=a --label=b --label=c --nope a b",
        "",
        "diff: too many file label options\n",
        2,
    ),
    (
        "diff --line-format='%q' --nope a b",
        "",
        "diff: unrecognized option '--nope'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --nope --color=bogus a b",
        "",
        "diff: unrecognized option '--nope'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --nope --nope2 a b",
        "",
        "diff: unrecognized option '--nope'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --old-group-format='%q' --nope a b",
        "",
        "diff: unrecognized option '--nope'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --tabsize=0 --nope a b",
        "",
        "diff: invalid tabsize '0'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --tabsize=x --nope a b",
        "",
        "diff: invalid tabsize 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff --width=x --nope a b",
        "",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff -C x --nope a b",
        "",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff -D x -u --nope a b",
        "",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff -F '\\(' --nope a b",
        "",
        "diff: \\(: Unmatched ( or \\(\n",
        2,
    ),
    (
        "diff -I '\\(' --nope a b",
        "",
        "diff: \\(: Unmatched ( or \\(\n",
        2,
    ),
    (
        "diff -S a -S b --nope a b",
        "",
        "diff: conflicting -S option value 'b'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff -U x --color=bogus a b",
        "",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff -U x --nope a b",
        "",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff -U x -y a b",
        "",
        "diff: invalid context length 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff -W 0 --nope a b",
        "",
        "diff: invalid width '0'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff -W x --nope a b",
        "",
        "diff: invalid width 'x'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "diff -u -c --nope a b",
        "",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > b; diff -X missing --nope a b",
        "",
        "diff: missing: No such file or directory\n",
        2,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > b; diff --nope -X missing a b",
        "",
        "diff: unrecognized option '--nope'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > b; printf 'x\\n' > p; diff -X p --nope a b",
        "",
        "diff: unrecognized option '--nope'\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > b; diff --exclude-from=missing --nope a b",
        "",
        "diff: missing: No such file or directory\n",
        2,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > b; diff -I '[' -X missing --nope a b",
        "",
        "diff: [: Invalid regular expression\n",
        2,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > b; diff -X missing -I '[' --nope a b",
        "",
        "diff: missing: No such file or directory\n",
        2,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > b; "
        "diff -X missing --color=bogus a b",
        "",
        "diff: missing: No such file or directory\n",
        2,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > b; diff -X missing -u -c a b",
        "",
        "diff: missing: No such file or directory\n",
        2,
    ),
    (
        "printf 'a\\n' > a; printf 'b\\n' > b; diff -u -c -X missing a b",
        "",
        "diff: conflicting output style options\n"
        "diff: Try 'diff --help' for more information.\n",
        2,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > b; "
        "mkdir dx; "
        "diff -X dx --color=bogus a b",
        "",
        "diff: dx: Is a directory\n",
        2,
    ),
    (
        "mkdir d1 d2; "
        "echo x > d1/x; "
        "echo y > d2/x; "
        "echo z > d1/k; "
        "echo w > d2/k; "
        "printf 'x\\n' > xp; "
        "diff -r -X xp d1 d2",
        "diff -r -X xp d1/k d2/k\n1c1\n< z\n---\n> w\n",
        "",
        1,
    ),
    (
        "mkdir d1 d2; "
        "echo x > d1/x; "
        "echo y > d2/x; "
        "echo z > d1/k; "
        "echo w > d2/k; "
        "printf 'X\\n' > up; "
        "diff -r --ignore-file-name-case -X up d1 d2",
        "diff -r --ignore-file-name-case -X up d1/k d2/k\n"
        "1c1\n"
        "< z\n"
        "---\n"
        "> w\n",
        "",
        1,
    ),
    (
        "mkdir d1 d2; "
        "echo x > d1/x; "
        "echo y > d2/x; "
        "echo z > d1/k; "
        "echo w > d2/k; "
        "printf 'x\\n' | diff -r -X - d1 d2",
        "diff -r -X - d1/k d2/k\n1c1\n< z\n---\n> w\n",
        "",
        1,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > b; "
        "mkdir dd; "
        "diff -X - -X missing a b < dd",
        "",
        "diff: -: Is a directory\n",
        2,
    ),
    (
        "printf 'a\\n' > a; "
        "printf 'b\\n' > b; "
        "mkdir dd; "
        "diff -X missing -X - a b < dd",
        "",
        "diff: missing: No such file or directory\n",
        2,
    ),
    (
        "printf 'b\\n' > b; printf 'x\\n' | diff -X - - b",
        "0a1\n> b\n",
        "",
        1,
    ),
    (
        "printf 'x\\ny' > a; printf 'x\\nz\\n' > b; diff -q -e a b; echo $?; "
        "diff -q -e -i a b; echo $?; diff -q -e -b a a; echo $?",
        "Files a and b differ\n1\nFiles a and b differ\n2\n0\n",
        "diff: a: No newline at end of file\n\n",
        0,
    ),
    (
        "printf 'one\\n\\ntwo\\nthree\\n' > a; printf "
        "'one\\ntwo\\nx\\nthree\\n\\n' > b; diff -y -W 20 -B a b; diff -y -W "
        "20 -B --left-column a b; diff -y -W 20 -B --suppress-common-lines a "
        "b",
        "one\tone\n\ttwo\ntwo   (\n      >\tx\nthree\tthree\n      )\none   "
        "(\n      (\ntwo   (\n      >\tx\nthree (\n      >\tx\n",
        "",
        1,
    ),
    (
        "seq 9 > a; seq 9 | sed s/5/five/ > b; diff -U 1 -u --label a "
        "--label b a b; diff -C 1 -c --label a --label b a b",
        "--- a\n+++ b\n@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8\n"
        "*** a\n--- b\n***************\n*** 2,8 ****\n  2\n  3\n  4\n! 5\n  "
        "6\n  7\n  8\n--- 2,8 ----\n  2\n  3\n  4\n! five\n  6\n  7\n  8\n",
        "",
        1,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_DIFF)
async def test_diff_answers_as_gnu_diffutils_does(
    line, stdout, stderr, status
):
    # Outputs from GNU diffutils 3.10 (debian:stable-slim), each line in a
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


GNU_DIFF_SAME_FILE = [
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -r f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -s f f; echo rc=$?",
        "Files f and f are identical\nrc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -u f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff f ./f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -q f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf 'a\\n' > d/f; diff -rs d d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/d/e/f", "EACCES"),
            ("readdir", "/d/e", "EACCES"),
        ],
        "mkdir -p d/e; printf 'a\\n' > d/e/f; diff -r d ./d/; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -y --suppress-common-lines f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -q -y --suppress-common-lines f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -s -y --suppress-common-lines f f; echo rc=$?",
        "Files f and f are identical\nrc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff --line-format= f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff --unchanged-group-format= f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff --unchanged-line-format= f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -q --unchanged-group-format= f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -q --unchanged-line-format= f f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -s --unchanged-line-format= f f; echo rc=$?",
        "Files f and f are identical\nrc=0\n",
        "",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf 'a\\n' > d/f; diff -y --suppress-common-lines d d; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_DIFF_SAME_FILE
)
async def test_diff_never_reads_one_file_named_twice(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU diffutils 3.10 (debian:stable-slim) run as an unprivileged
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


GNU_DIFF_REFUSALS = [
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; diff -r d d2; echo rc=$?",
        "rc=2\n",
        "diff: d2: No such file or directory\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d e; printf a > d/f; printf a > e/f; diff -r d e; echo rc=$?",
        "rc=2\n",
        "diff: d/f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -y f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -q -y f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -y --left-column f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -D FOO f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -q -D FOO f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff -s -D FOO f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff --unchanged-group-format=X f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff --old-line-format= --new-line-format= f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff --unchanged-group-format='%<' "
        "--unchanged-line-format= f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; diff --unchanged-line-format= "
        "--unchanged-group-format='X%=' f f; echo rc=$?",
        "rc=2\n",
        "diff: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf 'a\\n' > d/f; diff -q -y d d; echo rc=$?",
        "rc=2\n",
        "diff: d/f: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_DIFF_REFUSALS
)
async def test_diff_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU diffutils 3.10 (debian:stable-slim) run as an unprivileged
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
async def test_only_a_recursive_diff_asks_to_walk_the_whole_tree():
    # Without -r diff lists the two top levels and reads nothing below, so a
    # mount that refuses a walk past one file still compares them; -r walks
    # every file under both and is refused as trouble, status 2, since 1
    # would say the trees differ.
    limits = {ALL_COMMANDS: Limit(walk_limit=1)}
    ws = Workspace({"/data": (RAMVFS(), MountMode.WRITE, limits)})
    try:
        await ws.shell("cd /data")
        await ws.shell("mkdir -p a/s b/s; echo x > a/f; echo y > b/f")
        await ws.shell("echo z > a/s/g; echo z > b/s/g")
        flat = await ws.shell("diff a b")
        deep = await ws.shell("diff -r a b")
        assert (
            await flat.stdout_str(),
            await flat.stderr_str(),
            flat.exit_code,
        ) == (
            "diff a/f b/f\n1c1\n< x\n---\n> y\n"
            "Common subdirectories: a/s and b/s\n",
            "",
            1,
        )
        assert (
            await deep.stdout_str(),
            await deep.stderr_str(),
            deep.exit_code,
        ) == (
            "",
            "diff: more than 1 files in scope (walk_limit); narrow the path\n",
            2,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(("locale", "status"), [("C", 1), ("C.UTF-8", 2)])
async def test_a_pattern_before_a_refused_word_is_read_in_the_session_locale(
    locale, status
):
    """diff's option loop compiles a -I pattern where it was typed, in the
    session's locale, so a line refused for a word after it reports what
    the line's own run says of the pattern: `[ê-é]` is a range of bytes
    in C and a reversed range of two characters under UTF-8, which GNU
    refuses too (diffutils 3.10, exit 2)."""
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data; printf 'a\\n' > a; printf 'b\\n' > b")
        run = await ws.shell(f"LC_ALL={locale} diff -I '[ê-é]' a b")
        refused = await ws.shell(f"LC_ALL={locale} diff -I '[ê-é]' --nope a b")
        assert run.exit_code == status
        expected = (
            await run.stderr_str()
            if status == 2
            else "diff: unrecognized option '--nope'\n"
            "diff: Try 'diff --help' for more information.\n"
        )
        assert (await refused.stderr_str(), refused.exit_code) == (
            expected,
            2,
        )
    finally:
        await ws.close()


def _unread(path: PathSpec) -> AsyncIterator[bytes]:
    raise AssertionError(f"read {path.raw_path}")


@pytest.mark.asyncio
async def test_read_flags_takes_a_switched_off_exclude_file_as_absent():
    parsed = await read_flags({"exclude_from": False}, False, _unread)
    assert isinstance(parsed, DiffFlags)
    assert parsed.exclude_from == ()


@pytest.mark.asyncio
async def test_a_backend_failing_an_exclude_file_is_trouble():
    """GNU diff keeps exit 1 for files that differ: a -X file a backend
    cannot read is trouble, exit 2, as an operand it cannot read is."""

    async def failing(path: PathSpec) -> AsyncIterator[bytes]:
        raise ApiError("service unavailable", 503)
        yield b""

    flags = parse_line_flags(["-X", "p", "a", "b"], SPECS["diff"], "diff", "/")
    refused = await read_flags(flags.flag_kwargs, False, failing)
    assert isinstance(refused, IOResult)
    assert (refused.stderr, refused.exit_code) == (
        b"diff: service unavailable\n",
        2,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "code", "out", "err"),
    [
        ("diff -q f $'g\\xff'", 1, b"Files f and g\xff differ\n", b""),
        (
            "diff --label $'l\\xff' --label m -u f $'g\\xff' | head -n 2",
            0,
            b"--- l\xff\n+++ m\n",
            b"",
        ),
        (
            "diff f $'no\\xff'",
            2,
            b"",
            b"diff: no\xff: No such file or directory\n",
        ),
    ],
)
async def test_a_name_that_is_not_utf8_heads_a_diff(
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
