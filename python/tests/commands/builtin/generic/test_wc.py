import asyncio
from collections.abc import AsyncIterator, Sequence
from dataclasses import replace
from unittest.mock import ANY, patch

import pytest

from mirage.commands.builtin.generic.wc import (
    WCCounts,
    format_multi,
    format_wc_lines,
    number_width,
    parse_flags,
    wc,
    wc_generic,
)
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.errors.fs import enoent
from mirage.io.types import PathRecord, materialize
from mirage.rs.stream import reduce_stream
from mirage.types import FileRead, FileStat, FileType, MountMode, PathSpec
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "data,field,value",
    [
        (b"   hello   world   ", "words", 2),
        (b"hello world", "max_line_length", 11),
        (bytes(range(256)), "bytes_", 256),
    ],
)
async def test_wc_counts(data, field, value):
    # POSIX words ignore surrounding blanks, an unterminated last line is
    # measured, and arbitrary bytes count without a decode error.
    assert getattr(await wc(data), field) == value


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "chunks,expected",
    [
        (
            [b"hello ", b"world\n", b"foo bar\n"],
            WCCounts(
                lines=2, words=4, bytes_=20, chars=20, max_line_length=11
            ),
        ),
        (
            [b"hel", b"lo", b" world\n"],
            WCCounts(
                lines=1, words=2, bytes_=12, chars=12, max_line_length=11
            ),
        ),
        (
            [b"caf\xc3", b"\xa9"],
            WCCounts(lines=0, words=1, bytes_=5, chars=4, max_line_length=4),
        ),
        (
            [bytes([byte]) for byte in b"hello world\nfoo bar\n"],
            WCCounts(
                lines=2, words=4, bytes_=20, chars=20, max_line_length=11
            ),
        ),
    ],
)
async def test_wc_counts_the_same_across_chunk_boundaries(
    chunks: list[bytes], expected: WCCounts
):
    async def src():
        for chunk in chunks:
            yield chunk

    assert await wc(src()) == expected


@pytest.mark.asyncio
async def test_wc_binary_input_does_not_crash():
    """`errors='replace'` must let arbitrary bytes pass — count bytes
    accurately even when UTF-8 decoding produces replacement chars."""
    data = bytes(range(256))
    counts = await wc(data)
    assert counts.bytes_ == 256
    assert counts.lines == 1  # one \n at byte 0x0a


def _fmt(counts, **kw):
    label = kw.pop("label", None)
    return format_wc_lines([(counts, label)], **kw)[0]


def test_format_wc_lines_quotes_only_a_name_holding_a_newline():
    # coreutils 9.7 wc.c: `strchr (file, '\n') ? quotef (file) : file`.
    counts = WCCounts(lines=2)
    assert _fmt(counts, lines=True, label="/a/n\nq") == "2 '/a/n'$'\\n''q'"
    assert _fmt(counts, lines=True, label="/a/b c") == "2 /a/b c"


def test_format_wc_lines_combines_selected_counts_in_canonical_order():
    counts = WCCounts(lines=2, words=4, bytes_=20, chars=18)
    assert (
        _fmt(counts, lines=True, words=True, bytes_=True, chars=True)
        == "      2       4      18      20"
    )


def _sync_read(_path):
    return b"x\n"


@pytest.mark.asyncio
async def test_default_wc_requests_only_lines_words_and_bytes():
    with patch(
        "mirage.commands.builtin.generic.wc.reduce_stream", wraps=reduce_stream
    ) as scan:
        output, _, _ = await format_multi(
            [PathSpec.from_str_path("/a")], read=_sync_read
        )

    assert output == b"1 1 2 /a\n"
    scan.assert_called_once_with(
        "wc",
        {
            "lines": True,
            "words": True,
            "bytes": True,
            "chars": False,
            "max_line_length": False,
            "utf8": True,
            "posix": False,
        },
        ANY,
    )


async def _async_byte_read(_path):
    yield b"hello "
    yield b"world\n"


@pytest.mark.asyncio
@pytest.mark.parametrize("read", [_sync_read, _async_byte_read])
async def test_format_multi_accepts_a_sync_or_async_iterator_read(read):
    paths = [PathSpec.from_str_path("/a.txt")]
    assert await format_multi(paths, read=read, lines=True) == (
        b"1 /a.txt\n",
        [],
        [PathRecord(paths[0], values=(1,))],
    )


@pytest.mark.asyncio
async def test_format_multi_empty_paths_returns_empty():
    async def fake_read(_path):
        return b""

    out, notes, _ = await format_multi([], read=fake_read, lines=True)
    assert out == b""
    assert notes == []


@pytest.mark.asyncio
async def test_format_multi_all_missing_zero_total():
    paths = [
        PathSpec.from_str_path("/m1.txt"),
        PathSpec.from_str_path("/m2.txt"),
    ]

    async def fake_read(path):
        raise FileNotFoundError(path.virtual)

    out, notes, runs = await format_multi(paths, read=fake_read, lines=True)
    assert runs == []
    assert out == b"0 total\n"
    assert notes == [
        (0, b"wc: /m1.txt: No such file or directory\n"),
        (0, b"wc: /m2.txt: No such file or directory\n"),
    ]


# GNU's word-choice refusal names the refused word quoted, so a byte
# outside 0x20-0x7e comes back escaped. Rows measured against
# GNU coreutils 9.4 under `LC_ALL=C` with a raw `bytes` argv
# (`wc --total=<w>`). Mirrored in wc.test.ts.
@pytest.mark.parametrize(
    "value,escaped",
    [
        ("xé", r"x\303\251"),
        ("x\r", r"x\r"),
    ],
)
def test_total_refusal_quotes_the_word(value, escaped):
    with pytest.raises(UsageError) as exc:
        parse_flags({"total": value})
    assert str(exc.value).startswith(
        f"wc: invalid argument '{escaped}' for '--total'\n"
    )


def test_an_empty_total_is_ambiguous_not_the_default():
    """`wc --total=` is `ambiguous argument ''`, exit 1 (measured).

    python used to read the empty word as the `auto` default and exit 0
    through an `or "auto"` fallback, which was also the one py/ts split
    at this slot -- TypeScript refused it.
    """
    with pytest.raises(UsageError) as exc:
        parse_flags({"total": ""})
    assert str(exc.value).startswith(
        "wc: ambiguous argument '' for '--total'\n"
    )
    assert exc.value.exit_code == 1


# `wc --total=al` is `always` and `--total=au` is `auto` (measured,
# coreutils 9.4), while the bare `a` they share spans two values.
def test_total_accepts_an_unambiguous_prefix():
    assert parse_flags({"total": "al"}).total == "always"
    assert parse_flags({"total": "au"}).total == "auto"


@pytest.mark.parametrize(
    "sizes,operands,counts,width",
    [
        ([None, 24], 2, 1, 7),
        ([123456789], 2, 1, 9),
    ],
)
def test_number_width_follows_the_operands(sizes, operands, counts, width):
    # coreutils 9.7: one operand with one count is unpadded; otherwise the
    # regular files' total size, at least 7 beside a stream or directory.
    assert number_width(sizes, operands, counts) == width


@pytest.mark.asyncio
async def test_format_multi_asks_line_count_for_lines_alone():
    paths = [PathSpec.from_str_path("/a"), PathSpec.from_str_path("/bb")]
    read_paths: list[str] = []

    async def read(path):
        read_paths.append(path.virtual)
        return b"x y\n" * 12345

    async def line_count(path):
        return 5 if path.virtual == "/a" else None

    out, notes, _ = await format_multi(
        paths, read=read, lines=True, line_count=line_count
    )
    assert read_paths == ["/bb"]
    assert (out, notes) == (b"    5 /a\n12345 /bb\n12350 total\n", [])
    out, _, _ = await format_multi(
        paths, read=read, lines=True, words=True, line_count=line_count
    )
    assert read_paths == ["/bb", "/a", "/bb"]


@pytest.mark.asyncio
async def test_lines_the_mount_counted_pad_by_the_files_sizes():
    paths = [PathSpec.from_str_path("/a"), PathSpec.from_str_path("/bb")]
    asked: list[str] = []

    async def read(path):
        raise AssertionError(f"read {path.virtual}")

    async def line_count(path):
        return 2 if path.virtual == "/a" else 1

    async def stat_size(path):
        asked.append(path.virtual)
        return 23 if path.virtual == "/a" else 14

    async def no_size(path):
        return None

    # coreutils 9.7: the width is the digits of the files' total size.
    out, _, _ = await format_multi(
        paths,
        read=read,
        lines=True,
        line_count=line_count,
        stat_size=stat_size,
    )
    assert out == b" 2 /a\n 1 /bb\n 3 total\n"
    assert asked == ["/a", "/bb"]
    out, _, _ = await format_multi(
        paths, read=read, lines=True, line_count=line_count, stat_size=no_size
    )
    assert out == b"2 /a\n1 /bb\n3 total\n"
    asked.clear()
    out, _, _ = await format_multi(
        paths[:1],
        read=read,
        lines=True,
        line_count=line_count,
        stat_size=stat_size,
    )
    assert (out, asked) == (b"2 /a\n", [])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,sized,read",
    [
        ({"bytes_": True}, True, False),
        ({"bytes_": True, "lines": True}, False, True),
        ({"chars": True}, False, True),
    ],
)
async def test_bytes_alone_come_from_the_size(flags, sized, read):
    reads: list[str] = []
    asked: list[str] = []

    async def stream(path):
        reads.append(path.virtual)
        yield b"abc\n"

    async def size_of(path):
        asked.append(path.virtual)
        return 4

    p = PathSpec.from_str_path("/f", "")
    body, notes, _ = await format_multi(
        [p], read=stream, size_of=size_of, **flags
    )
    assert notes == []
    assert body.split()[0] in (b"4", b"1")
    assert (bool(asked), bool(reads)) == (sized, read)


async def _five_bytes(path):
    yield b"abcde"


async def _unknown_size(path):
    return None


@pytest.mark.asyncio
async def test_an_unknown_size_reads_the_file():
    p = PathSpec.from_str_path("/f", "")
    body, _, _ = await format_multi(
        [p], read=_five_bytes, size_of=_unknown_size, bytes_=True
    )
    assert body == b"5 /f\n"


@pytest.mark.asyncio
async def test_a_listed_file_is_read_whatever_the_mount_counts():
    files = {"/l": b"/a\0", "/a": b"x\ny\n"}

    async def read(path):
        return files[path.virtual]

    async def line_count(path):
        raise AssertionError(f"line_count asked for {path.virtual}")

    flags = {"lines": True, "files0_from": PathSpec.from_str_path("/l")}
    body, io = await wc_generic([], Context(flags=flags), read, line_count)
    assert (await materialize(body), io.exit_code) == (b"2 /a\n", 0)


def test_wc_L(env):
    env.create_file("f.txt", b"short\na much longer line\nmed\n")
    assert env.run("wc -L /data/f.txt").split()[0] == "18"


def test_wc_L_of_an_empty_file(env):
    env.create_file("f.txt", b"")
    assert env.run("wc -L /data/f.txt") == "0 /data/f.txt\n"


GNU_WC = [
    (
        "printf 'a b\\nc\\n' > f; wc f",
        "2 3 6 f\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc -l f",
        "2 f\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc -w f",
        "3 f\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc -c f",
        "6 f\n",
        "",
        0,
    ),
    (
        "printf 'h\u00e9llo\\n' > f; LC_ALL=C.UTF-8 wc -m f",
        "6 f\n",
        "",
        0,
    ),
    (
        "printf 'ab\\nabcd\\n' > f; wc -L f",
        "4 f\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'b c\\n' > g; wc f g",
        "1 1 2 f\n1 2 4 g\n2 3 6 total\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; wc -lwc f < /dev/null",
        "1 1 2 f\n",
        "",
        0,
    ),
    (
        "wc nope; echo rc=$?",
        "rc=1\n",
        "wc: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; wc f nope; echo rc=$?",
        "1 1 2 f\n1 1 2 total\nrc=1\n",
        "wc: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'f\\0' > list; wc --files0-from=list",
        "1 1 2 f\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' | wc -l",
        "2\n",
        "",
        0,
    ),
    (
        "mkdir d; wc d; echo rc=$?",
        "      0       0       0 d\nrc=1\n",
        "wc: d: Is a directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; wc --total=always f",
        "1 1 2 f\n1 1 2 total\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; wc --total=never f f",
        "1 1 2 f\n1 1 2 f\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; wc --total=only f f",
        "2 2 4\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; wc --total=bogus f; echo rc=$?",
        "rc=1\n",
        "wc: invalid argument 'bogus' for '--total'\n"
        "Valid arguments are:\n"
        "  - 'auto'\n"
        "  - 'always'\n"
        "  - 'only'\n"
        "  - 'never'\n"
        "Try 'wc --help' for more information.\n",
        0,
    ),
    (
        "printf '\\xff\\xfe\\n' > f; LC_ALL=C.UTF-8 wc -m f",
        "1 f\n",
        "",
        0,
    ),
    (
        "printf 'a\\tb\\n' > f; wc -L f",
        "9 f\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc -L f",
        "3 f\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc -lwc f",
        "2 3 6 f\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; printf 'x\\n' > g; wc f g",
        "2 3 6 f\n1 1 2 g\n3 4 8 total\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc --total=never f f",
        " 2  3  6 f\n 2  3  6 f\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc --total=only f f",
        "4 6 12\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc --total=always f",
        "2 3 6 f\n2 3 6 total\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc --total=bogus f; echo rc=$?",
        "rc=1\n",
        "wc: invalid argument 'bogus' for '--total'\n"
        "Valid arguments are:\n"
        "  - 'auto'\n"
        "  - 'always'\n"
        "  - 'only'\n"
        "  - 'never'\n"
        "Try 'wc --help' for more information.\n",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; "
        "printf 'f\\0f\\0' > list; "
        "wc --files0-from=list",
        " 2  3  6 f\n 2  3  6 f\n 4  6 12 total\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc nope f; echo rc=$?",
        "2 3 6 f\n2 3 6 total\nrc=1\n",
        "wc: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc -m f",
        "6 f\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc --bytes --lines f",
        "2 6 f\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc < f",
        "2 3 6\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc -c < f",
        "6\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc -l < f",
        "2\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc -lw < f",
        "2 3\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; cat f | wc",
        "      2       3       6\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc - < f",
        "2 3 6 -\n",
        "",
        0,
    ),
    (
        "printf 'a b\\nc\\n' > f; wc f - < f",
        " 2  3  6 f\n 2  3  6 -\n 4  6 12 total\n",
        "",
        0,
    ),
    (
        "seq 100000 > f; wc < f",
        "100000 100000 588895\n",
        "",
        0,
    ),
    # GNU's option loop checks each value as it takes it and stops at the
    # first word getopt refuses, so a bad value typed before that word is
    # the one refused; typed after it, or valid, the word is.
    (
        "wc --nope --total=bogus",
        "",
        "wc: unrecognized option '--nope'\n"
        "Try 'wc --help' for more information.\n",
        1,
    ),
    (
        "wc --total= --nope",
        "",
        "wc: ambiguous argument '' for '--total'\n"
        "Valid arguments are:\n"
        "  - 'auto'\n"
        "  - 'always'\n"
        "  - 'only'\n"
        "  - 'never'\n"
        "Try 'wc --help' for more information.\n",
        1,
    ),
    (
        "wc --total=a --nope",
        "",
        "wc: ambiguous argument 'a' for '--total'\n"
        "Valid arguments are:\n"
        "  - 'auto'\n"
        "  - 'always'\n"
        "  - 'only'\n"
        "  - 'never'\n"
        "Try 'wc --help' for more information.\n",
        1,
    ),
    (
        "wc --total=bogus --files0-from",
        "",
        "wc: invalid argument 'bogus' for '--total'\n"
        "Valid arguments are:\n"
        "  - 'auto'\n"
        "  - 'always'\n"
        "  - 'only'\n"
        "  - 'never'\n"
        "Try 'wc --help' for more information.\n",
        1,
    ),
    (
        "wc --total=bogus --nope",
        "",
        "wc: invalid argument 'bogus' for '--total'\n"
        "Valid arguments are:\n"
        "  - 'auto'\n"
        "  - 'always'\n"
        "  - 'only'\n"
        "  - 'never'\n"
        "Try 'wc --help' for more information.\n",
        1,
    ),
    (
        "wc --total=bogus --total=auto",
        "",
        "wc: invalid argument 'bogus' for '--total'\n"
        "Valid arguments are:\n"
        "  - 'auto'\n"
        "  - 'always'\n"
        "  - 'only'\n"
        "  - 'never'\n"
        "Try 'wc --help' for more information.\n",
        1,
    ),
    (
        "wc --total=bogus --total=auto --nope",
        "",
        "wc: invalid argument 'bogus' for '--total'\n"
        "Valid arguments are:\n"
        "  - 'auto'\n"
        "  - 'always'\n"
        "  - 'only'\n"
        "  - 'never'\n"
        "Try 'wc --help' for more information.\n",
        1,
    ),
    (
        "wc --total=bogus -y",
        "",
        "wc: invalid argument 'bogus' for '--total'\n"
        "Valid arguments are:\n"
        "  - 'auto'\n"
        "  - 'always'\n"
        "  - 'only'\n"
        "  - 'never'\n"
        "Try 'wc --help' for more information.\n",
        1,
    ),
    (
        "wc --total=never --nope",
        "",
        "wc: unrecognized option '--nope'\n"
        "Try 'wc --help' for more information.\n",
        1,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_WC)
async def test_wc_answers_as_gnu_coreutils_does(line, stdout, stderr, status):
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


@pytest.mark.asyncio
async def test_wc_c_on_a_redirected_file_counts_from_its_offset():
    """GNU's wc -c sizes a regular file on its input from where its
    offset stands and leaves it at the end."""
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("seq 30000 > /data/f; seq 10 > /data/t")
        io = await ws.shell(
            "wc -c < /data/f; { wc -c; echo cat:; cat; } < /data/t; "
            "{ head -c 5 > /dev/null; wc -c; } < /data/t; "
            "wc -c /data/t - < /data/f"
        )
        assert await io.stdout_str() == (
            "168894\n21\ncat:\n16\n    21 /data/t\n168894 -\n168915 total\n"
        )
    finally:
        await ws.close()


class TurnStatRAM(RAMVFS):
    """A mount whose stat yields a turn first, counting how many run at once."""

    def __init__(self) -> None:
        super().__init__()
        self.running = 0
        self.most = 0

    async def stat(self, path: PathSpec) -> FileStat:
        self.running += 1
        self.most = max(self.most, self.running)
        try:
            await asyncio.sleep(0)
            return await super().stat(path)
        finally:
            self.running -= 1


@pytest.mark.asyncio
async def test_wc_asks_the_sizes_of_operands_no_batch_read_answered_together() -> (
    None
):
    vfs = TurnStatRAM()
    ws = Workspace({"/m": vfs})
    try:
        io = await ws.shell("wc -c /m/x /m/y /m/z")
        assert io.exit_code == 1
        assert await io.stderr_str() == (
            "wc: /m/x: No such file or directory\n"
            "wc: /m/y: No such file or directory\n"
            "wc: /m/z: No such file or directory\n"
        )
        assert vfs.most == 3
    finally:
        await ws.close()


UNSIZED = {"a": b"x", "b": b"xx", "c": b"xxx"}


class UnsizedVFS(VFS):
    """A mount whose stat knows no size and whose batch read answers stats
    alone, so ``wc -c`` reads each file; a read waits for the others to
    arrive, a bounded number of loop turns so reads made one at a time
    still finish, counting how many run at once."""

    name = "unsized"

    def __init__(self) -> None:
        super().__init__()
        self.running = 0
        self.most = 0

    async def stat(self, path: PathSpec) -> FileStat:
        if not path.vfs_path:
            return FileStat(name="/", type=FileType.DIRECTORY)
        if path.vfs_path not in UNSIZED:
            raise enoent(path)
        return FileStat(name=path.vfs_path, type=FileType.FILE)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        self.running += 1
        self.most = max(self.most, self.running)
        try:
            for _ in range(200):
                if self.running >= len(UNSIZED):
                    break
                await asyncio.sleep(0)
            return UNSIZED[path.vfs_path][offset:][:size]
        finally:
            self.running -= 1

    def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
    ) -> AsyncIterator[FileRead] | None:
        if first_lines != 0:
            return None
        return self._stats(paths)

    async def _stats(
        self, paths: Sequence[PathSpec]
    ) -> AsyncIterator[FileRead]:
        for path in paths:
            if path.vfs_path in UNSIZED:
                yield FileRead(path, b"", await self.stat(path))


@pytest.mark.asyncio
async def test_wc_reads_the_files_a_stat_gives_no_size_together() -> None:
    vfs = UnsizedVFS()
    ws = Workspace({"/m": vfs})
    try:
        io = await ws.shell("wc -c /m/a /m/b /m/c")
        assert io.exit_code == 0
        assert await io.stdout_str() == "1 /m/a\n2 /m/b\n3 /m/c\n6 total\n"
        assert vfs.most == 3
    finally:
        await ws.close()


class FailedBatch(RAMVFS):
    bounded_read_ahead = True

    def __init__(self) -> None:
        super().__init__()
        self.batches: list[list[str]] = []

    def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
    ) -> AsyncIterator[FileRead] | None:
        self.batches.append([p.virtual for p in paths])
        raise enoent(paths[0])


@pytest.mark.asyncio
async def test_listed_line_counts_retry_files_after_a_batch_failure():
    vfs = FailedBatch()
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "cd /data; echo a > f; printf 'b\\nc\\n' > g;"
            " printf 'f\\0g\\0' > list; wc -l --files0-from=list"
        )
        assert ["/data/f", "/data/g"] in vfs.batches
        assert io.exit_code == 0
        assert await io.stdout_str() == "1 f\n2 g\n3 total\n"
        assert not io.stderr
    finally:
        await ws.close()


class Unsized(RAMVFS):
    """A mount that gives no sizes, and notes how many reads of one file it
    served at once."""

    concurrent_reads = 8

    def __init__(self) -> None:
        super().__init__()
        self.reading: list[str] = []
        self.most = 0

    async def stat(self, path: PathSpec) -> FileStat:
        return replace(await super().stat(path), size=None)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        self.reading.append(path.virtual)
        self.most = max(self.most, self.reading.count(path.virtual))
        await asyncio.sleep(0)
        self.reading.remove(path.virtual)
        return await super().read(path, offset, size)


@pytest.mark.asyncio
async def test_a_name_listed_twice_is_not_read_twice_at_once():
    vfs = Unsized()
    ws = Workspace({"/data": vfs}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            "cd /data; printf abc > f; printf de > g;"
            " printf 'f\\0g\\0f\\0' > list; wc -c --files0-from=list"
        )
        assert await io.stdout_str() == "3 f\n2 g\n3 f\n8 total\n"
        assert vfs.most == 1
    finally:
        await ws.close()
