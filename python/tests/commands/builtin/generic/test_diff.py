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
from types import SimpleNamespace

import pytest

from mirage.commands.builtin.generic.diff import (
    DiffFlags,
    diff,
    parse_flags,
    quote_header_name,
    switch_words,
)
from mirage.commands.spec import SPECS
from mirage.core.api.errors import ApiError
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.stream import OutputStream
from mirage.io.types import IOResult, materialize
from mirage.policy.builtin.output_cap import ALL_COMMANDS
from mirage.rs.diff_pool import DiffPool
from mirage.rs.diff_types import DiffOptions, PairResult
from mirage.types import FileStat, FileType, Limit, MountMode, PathSpec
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

    pool = DiffPool()
    try:
        failed = [_operand("a", "/d/a"), _operand("b", "/d/b")]
        out, io = await diff(
            failed,
            stream=read,
            readdir_fn=_readdir,
            stat_fn=_stat,
            flags=DiffFlags(),
            computer=pool,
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
            computer=pool,
        )
        assert io.exit_code == 0
        assert closed == ["/d/a", "/d/b", "/d/c"]
    finally:
        await pool.close()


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
            exclude_from=(_operand("-", "/d/-"),),
        ),
        stdin=b"a\n",
    )
    assert (await materialize(out), io.exit_code) == (b"0a1,2\n> a\n> b\n", 1)


@pytest.mark.asyncio
async def test_a_from_file_comparison_that_fails_closes_the_ones_before():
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

    with pytest.raises(ValueError):
        await diff(
            [_operand("y", "/d/y"), _operand("z", "/d/z")],
            stream=_readdir,
            readdir_fn=_readdir,
            stat_fn=_file_stat,
            flags=DiffFlags(from_file=_operand("x", "/d/x")),
            computer=SimpleNamespace(compare=compare),
        )
    assert closed == [True]


@pytest.mark.asyncio
async def test_a_walk_that_fails_closes_the_output_it_kept():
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

    out, io = await diff(
        [_operand("a", "/d/a"), _operand("b", "/d/b")],
        stream=_readdir,
        readdir_fn=readdir,
        stat_fn=stat,
        flags=DiffFlags(recursive=True),
        computer=SimpleNamespace(compare=compare),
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
