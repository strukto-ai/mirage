import asyncio
import weakref
from collections.abc import Awaitable, Callable

import pytest

import mirage.commands.builtin.generic.sort as sort_module
from mirage.commands.builtin.generic.sort import (
    SortFlags,
    parse_flags,
    sort_generic,
)
from mirage.io.stream import OutputStream
from mirage.io.types import IOResult, UnreadableInput, materialize
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import OpenStream
from mirage.types import MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.fault_ram import FaultRAM


async def _unused_read_bytes(_path: PathSpec) -> bytes:
    raise AssertionError("read_bytes should not be called")


async def _failed_spool_read(_spool, _offset, _size):
    raise OSError("scratch read failed")


def _parsed(flags: dict) -> SortFlags:
    parsed = parse_flags(flags, [])
    assert isinstance(parsed, SortFlags), parsed
    return parsed


def _refusal(flags: dict) -> tuple[str, int]:
    parsed = parse_flags(flags, [])
    assert isinstance(parsed, IOResult), parsed
    assert isinstance(parsed.stderr, bytes)
    return parsed.stderr.decode("latin-1"), parsed.exit_code


# GNU's word-choice refusal names the refused word quoted, so a byte
# outside 0x20-0x7e comes back escaped. Rows measured against
# GNU coreutils 9.7 under `LC_ALL=C` with a raw `bytes` argv
# (`sort --check=<w>`). Mirrored in sort.test.ts.
@pytest.mark.parametrize(
    "value,escaped",
    [
        ("xé", r"x\303\251"),
        ("x\r", r"x\r"),
        ("qu1et", "qu1et"),
    ],
)
def test_check_refusal_quotes_the_word(value, escaped):
    stderr, status = _refusal({"check": value})
    assert stderr.startswith(
        f"sort: invalid argument '{escaped}' for '--check'\n"
    )
    assert status == 1


# GNU resolves an unambiguous prefix of one candidate, so
# `sort --check=q`, `=s` and `=d` all exit 0 (measured, coreutils 9.7).
# `quiet` and `silent` are one value, so its canonical word decides
# whether the check is quiet.
def test_check_accepts_an_unambiguous_prefix():
    assert _parsed({"check": "q"}).check_quiet
    assert not _parsed({"check": "d"}).check_quiet
    assert _parsed({"check": "d"}).check


# A bare --check is -c, and --check= names the empty word, which is a
# prefix of both modes (coreutils 9.7: ambiguous, exit 1).
def test_a_bare_check_is_c_and_an_empty_word_is_ambiguous():
    parsed = _parsed({"check": True})
    assert parsed.check and not parsed.check_quiet
    stderr, status = _refusal({"check": ""})
    assert stderr.startswith("sort: ambiguous argument '' for '--check'\n")
    assert status == 1


def _spec(virtual: str, raw: str | None = None) -> PathSpec:
    return PathSpec(
        virtual=virtual,
        directory=virtual[: virtual.rfind("/") + 1],
        vfs_path=virtual,
        raw_path=raw,
    )


def _reader(
    files: dict[str, bytes | OSError],
) -> Callable[[PathSpec], Awaitable[bytes]]:
    async def read_bytes(path: PathSpec) -> bytes:
        value = files[path.virtual]
        if isinstance(value, OSError):
            raise value
        return value

    return read_bytes


async def _stderr(io: IOResult) -> bytes:
    return await materialize(io.stderr) if io.stderr is not None else b""


# Every row below was measured against GNU coreutils 9.7 on
# debian:stable-slim under LC_ALL=C.
@pytest.mark.asyncio
async def test_the_input_is_named_as_typed_and_quoted_when_it_needs_it():
    _, io = await sort_generic(
        [_spec("/data/no such.txt", "no such.txt")],
        read=_reader(
            {"/data/no such.txt": FileNotFoundError("/data/no such.txt")}
        ),
        flags={},
    )
    assert await _stderr(io) == (
        b"sort: cannot read: 'no such.txt': No such file or directory\n"
    )


@pytest.mark.asyncio
async def test_the_first_input_to_fail_its_access_check_ends_the_run():
    files: dict[str, bytes | OSError] = {
        "/data/m1": FileNotFoundError("/data/m1"),
    }
    _, io = await sort_generic(
        [_spec("/data/m1"), _spec("/data/m2")],
        read=_reader(files),
        flags={},
    )
    assert await _stderr(io) == (
        b"sort: cannot read: /data/m1: No such file or directory\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,verb",
    [
        ({}, b"stat failed"),
        ({"merge": True}, b"read failed"),
    ],
)
async def test_a_closed_stdin_fails_where_gnu_first_touches_it(flags, verb):
    _, io = await sort_generic(
        [],
        read=_unused_read_bytes,
        stdin=UnreadableInput(closed=True),
        flags=flags,
    )
    assert (
        await _stderr(io) == b"sort: " + verb + b": -: Bad file descriptor\n"
    )
    assert io.exit_code == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,mode",
    [
        ({"c": True}, "c"),
        ({"check": "quiet"}, "C"),
    ],
)
async def test_check_refuses_an_output_by_its_own_letter(flags, mode):
    flags = {**flags, "output": [_spec("/data/out.txt")]}
    _, io = await sort_generic(
        [], read=_unused_read_bytes, stdin=b"b\na\n", flags=flags
    )
    assert await _stderr(io) == (
        f"sort: options '-{mode}o' are incompatible\n".encode()
    )
    assert io.exit_code == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("flags", [{"c": True}, {"C": True}])
async def test_check_out_of_memory_is_sorts_own_line(monkeypatch, flags):
    # The engine refuses a line past its cap as sort does out of memory,
    # which -C does not silence (pinned, coreutils 9.7).
    feed = OpenStream.feed

    def refusing(self: OpenStream, chunk: bytes) -> bytes:
        if chunk.endswith(b"long"):
            raise StreamRefusal("sort: memory exhausted", b"", 2)
        return feed(self, chunk)

    monkeypatch.setattr(OpenStream, "feed", refusing)
    _, io = await sort_generic(
        [], read=_unused_read_bytes, stdin=b"a\nlong", flags=flags
    )
    assert await _stderr(io) == b"sort: memory exhausted\n"
    assert io.exit_code == 2


@pytest.mark.asyncio
async def test_a_second_operand_outranks_the_output_and_names_the_mode():
    _, io = await sort_generic(
        [_spec("/data/a"), _spec("/data/b")],
        read=_unused_read_bytes,
        flags={"C": True, "output": [_spec("/data/out.txt")]},
    )
    assert await _stderr(io) == (
        b"sort: extra operand '/data/b' not allowed with -C\n"
    )
    assert io.exit_code == 2


@pytest.mark.parametrize(
    "flags",
    [
        {"c": True, "C": True},
        {"check": "silent", "c": True},
    ],
)
def test_the_two_check_modes_refuse_to_mix(flags):
    assert _refusal(flags) == ("sort: options '-cC' are incompatible\n", 2)


def test_one_mode_may_be_asked_for_twice():
    assert _parsed({"C": True, "check": "quiet"}).check_quiet
    assert _parsed({"c": True, "check": "diagnose-first"}).check


def test_two_outputs_are_refused_unless_typed_as_one_word():
    two = {"output": [_spec("/data/p1"), _spec("/data/p2")]}
    assert _refusal(two) == ("sort: multiple output files specified\n", 2)
    typed = {"output": [_spec("/data/o", "./o"), _spec("/data/o", "o")]}
    assert _refusal(typed) == ("sort: multiple output files specified\n", 2)
    parsed = _parsed({"output": [_spec("/data/p1"), _spec("/data/p1")]})
    assert parsed.output is not None and parsed.output.virtual == "/data/p1"


def test_the_first_bad_option_on_the_line_is_the_one_refused():
    outputs = [_spec("/data/p1"), _spec("/data/p2")]
    assert _refusal({"output": outputs, "key": ["0"]}) == (
        "sort: multiple output files specified\n",
        2,
    )
    stderr, _ = _refusal({"key": ["0"], "output": outputs})
    assert "invalid field specification" in stderr
    stderr, _ = _refusal({"c": True, "C": True, "output": outputs})
    assert "'-cC'" in stderr


_MIXED = {"numeric_sort": True, "general_numeric_sort": True}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,refusal",
    [
        (
            {"key": ["0"]},
            b"sort: field number is zero: invalid field specification '0'\n",
        ),
        ({"c": True, "C": True}, b"sort: options '-cC' are incompatible\n"),
    ],
)
async def test_the_option_loop_outranks_incompatible_orderings(flags, refusal):
    _, io = await sort_generic(
        [],
        read=_unused_read_bytes,
        stdin=b"a\n",
        flags={**_MIXED, **flags},
    )
    assert await _stderr(io) == refusal
    assert io.exit_code == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "paths,flags",
    [
        (["/data/a", "/data/b"], {"c": True}),
        (["/data/missing"], {}),
    ],
)
async def test_incompatible_orderings_outrank_the_operands(paths, flags):
    _, io = await sort_generic(
        [_spec(path) for path in paths],
        read=_reader({"/data/missing": FileNotFoundError("/data/missing")}),
        flags={**_MIXED, **flags},
    )
    assert await _stderr(io) == b"sort: options '-gn' are incompatible\n"
    assert io.exit_code == 2


@pytest.mark.asyncio
async def test_merge_trusts_its_inputs_and_never_reorders_one():
    stdout, _ = await sort_generic(
        [_spec("/data/in.txt")],
        read=_reader({"/data/in.txt": b"b\na\n"}),
        flags={"merge": True},
    )
    assert await materialize(stdout) == b"b\na\n"
    stdout, _ = await sort_generic(
        [_spec("/data/s1"), _spec("/data/s2")],
        read=_reader({"/data/s1": b"c\na\n", "/data/s2": b"b\n"}),
        flags={"merge": True},
    )
    assert await materialize(stdout) == b"b\nc\na\n"


WORDS = ["b", "a", "B", "10", "9", "c x", "a y", "a x"]


async def _sorted(lines, flags):
    stdout, result = await sort_generic(
        [_spec("/data/in.txt")],
        read=_reader({"/data/in.txt": "\n".join(lines).encode()}),
        flags=flags,
    )
    assert result.exit_code == 0
    return await materialize(stdout)


@pytest.mark.parametrize(
    "flags",
    [
        {},
        {"reverse": True},
        {"unique": True},
        {"numeric_sort": True, "unique": True},
        {"key": ["2,2"], "stable": True},
        {"ignore_case": True, "unique": True, "reverse": True},
    ],
)
@pytest.mark.asyncio
async def test_a_sort_spilled_into_runs_orders_as_one_sort(flags, monkeypatch):
    lines = [
        f"{WORDS[i % len(WORDS)]} {WORDS[i * 7 % len(WORDS)]} {i % 5}"
        for i in range(643)
    ]
    want = await _sorted(lines, flags)
    monkeypatch.setattr(sort_module, "SORT_RUN_BYTES", 256)
    monkeypatch.setattr(sort_module, "MERGE_FAN_IN", 2)
    assert await _sorted(lines, flags) == want


@pytest.mark.asyncio
async def test_long_records_sort_as_one_sort(monkeypatch):
    lines = [
        f"{WORDS[i % len(WORDS)] * (i * 997 % 4000)} {i % 3}"
        for i in range(60)
    ]
    want = await _sorted(lines, {"key": ["2,2"]})
    monkeypatch.setattr(sort_module, "SORT_RUN_BYTES", 4096)
    monkeypatch.setattr(sort_module, "MERGE_FAN_IN", 2)
    assert await _sorted(lines, {"key": ["2,2"]}) == want


@pytest.mark.asyncio
async def test_each_input_ends_its_last_record():
    stdout, _ = await sort_generic(
        [_spec("/data/a"), _spec("/data/b")],
        read=_reader({"/data/a": b"c", "/data/b": b"b\na"}),
        flags={},
    )
    assert await materialize(stdout) == b"a\nb\nc\n"
    stdout, _ = await sort_generic(
        [_spec("/data/a")],
        read=_reader({"/data/a": b"b\na"}),
        flags={"merge": True},
    )
    assert await materialize(stdout) == b"b\na\n"


@pytest.mark.asyncio
async def test_bytes_that_are_not_utf8_come_back_unchanged():
    stdout, _ = await sort_generic(
        [_spec("/data/a")],
        read=_reader({"/data/a": b"\xff\nb\n\xc3\xa9\n"}),
        flags={},
    )
    assert await materialize(stdout) == b"b\n\xc3\xa9\n\xff\n"


@pytest.mark.asyncio
async def test_check_names_the_disordered_record():
    _, result = await sort_generic(
        [_spec("/data/a")],
        read=_reader({"/data/a": b"a\nc\nb\n"}),
        flags={"c": True},
    )
    assert result.exit_code == 1
    assert await _stderr(result) == b"sort: /data/a:3: disorder: b\n"


@pytest.mark.asyncio
async def test_external_sort_preserves_stability_across_spill_and_merge_levels(
    monkeypatch,
):
    monkeypatch.setattr(sort_module, "SORT_RUN_BYTES", 128)
    monkeypatch.setattr(sort_module, "MERGE_FAN_IN", 2)
    lines = [f"{i % 7} item{i}" for i in range(97)]
    flags = {"key": ["1,1"], "stable": True}
    stdout, result = await sort_generic(
        [],
        read=_unused_read_bytes,
        stdin=("\n".join(lines) + "\n").encode(),
        flags=flags,
    )
    assert (await materialize(stdout)).decode().splitlines() == sorted(
        lines, key=lambda line: line.split()[0]
    )
    assert result.exit_code == 0


@pytest.mark.asyncio
async def test_merge_retires_groups_before_reading_all_operands(monkeypatch):
    live = set()
    peak = 0
    spool = sort_module.ByteSpool

    class TrackingSpool(spool):
        def __init__(self, **kwargs):
            nonlocal peak
            super().__init__(**kwargs)
            live.add(self)
            peak = max(peak, len(live))

        async def close(self):
            await super().close()
            live.discard(self)

    monkeypatch.setattr(sort_module, "ByteSpool", TrackingSpool)
    files = {f"/f{i}": f"x {i:04d}\n".encode() for i in range(1024)}
    stdout, result = await sort_generic(
        [_spec(path) for path in files],
        read=_reader(files),
        flags={"merge": True, "stable": True, "key": ["1,1"]},
    )
    assert await materialize(stdout) == b"".join(files.values())
    assert result.exit_code == 0
    assert peak < 32
    assert not live


@pytest.mark.asyncio
@pytest.mark.parametrize("stop", ["unstarted", "cancel"])
async def test_final_merge_owns_runs_until_the_consumer_closes(
    monkeypatch, stop
):
    stores = []
    engines = []
    opening = sort_module.open_stream
    spool = sort_module.ByteSpool

    def opened(*args, **kwargs):
        stream = opening(*args, **kwargs)
        engines.append(weakref.ref(stream))
        return stream

    class TrackingSpool(spool):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            stores.append(self)

    monkeypatch.setattr(sort_module, "ByteSpool", TrackingSpool)
    monkeypatch.setattr(sort_module, "open_stream", opened)
    monkeypatch.setattr(sort_module, "SORT_RUN_BYTES", 128)
    stdout, result = await sort_generic(
        [],
        read=_unused_read_bytes,
        stdin=b"z" * 90 + b"\n" + b"a" * 90,
        flags={},
    )
    assert result.exit_code == 0
    assert isinstance(stdout, OutputStream)
    assert len(stores) == 2 and all(not store.closed for store in stores)
    if stop == "cancel":
        entered = asyncio.Event()

        async def blocked(self, offset, size):
            entered.set()
            await asyncio.Event().wait()

        monkeypatch.setattr(TrackingSpool, "read", blocked)
        task = asyncio.create_task(anext(stdout))
        await asyncio.wait_for(entered.wait(), 1)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    await stdout.aclose()
    assert all(store.closed for store in stores)
    if stop == "unstarted":
        assert all(engine() is None for engine in engines)


@pytest.mark.asyncio
async def test_output_file_waits_for_final_merge_read_errors(monkeypatch):
    monkeypatch.setattr(sort_module, "SORT_RUN_BYTES", 128)
    written = []

    async def write(path, source):
        written.append(path)
        await materialize(source)

    monkeypatch.setattr(sort_module.ByteSpool, "read", _failed_spool_read)
    with pytest.raises(OSError, match="scratch read failed"):
        await sort_generic(
            [],
            read=_unused_read_bytes,
            write_bytes=write,
            stdin=b"z" * 90 + b"\n" + b"a" * 90,
            flags={"output": [_spec("/out")]},
        )
    assert not written


def test_sort_f(env):
    env.create_file("f.txt", b"B\na\nC\nb\n")
    result = env.run("sort -f /data/f.txt")
    assert "a" in result and "B" in result


# KEYDEF grammar cases pinned to GNU coreutils 9.7 output (BSD sort on
# macOS diverges on these, so they use hardcoded expectations rather than
# env.native).
def test_sort_multi_key_with_per_key_modifiers(env):
    env.create_file("f.txt", b"a 2 z\nb 2 a\nc 1 m\n")
    assert env.run("sort -k2,2n -k1,1r /data/f.txt") == "c 1 m\nb 2 a\na 2 z\n"


def test_sort_combined_global_reverse_and_key(env):
    env.create_file("f.txt", b"z 2\nm 2\na 2\n")
    assert env.run("sort -rk2,2n /data/f.txt") == "z 2\nm 2\na 2\n"


def test_sort_field_to_eol_differs_from_range(env):
    env.create_file("f.txt", b"a 2 z\nb 2 a\nc 1 m\n")
    assert env.run("sort -k2 /data/f.txt") == "c 1 m\nb 2 a\na 2 z\n"
    assert env.run("sort -k2,2 /data/f.txt") == "c 1 m\na 2 z\nb 2 a\n"


def test_sort_char_offset_with_sep(env):
    env.create_file("f.txt", b"apple:12\nbee:3\ncat:100\n")
    assert (
        env.run("sort -t: -k1.2,1.3 /data/f.txt")
        == "cat:100\nbee:3\napple:12\n"
    )


def test_sort_stable_keeps_input_order_on_ties(env):
    env.create_file("f.txt", b"z 2\nm 2\na 2\n")
    assert env.run("sort -s -k2,2n /data/f.txt") == "z 2\nm 2\na 2\n"


GNU_SORT = [
    (
        "printf 'b\\na\\nc\\na\\n' > f; sort f",
        "a\na\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\nc\\na\\n' > f; sort -u f",
        "a\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\nc\\na\\n' > f; sort -r f",
        "c\nb\na\na\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n100\\n' > f; sort -n f",
        "9\n10\n100\n",
        "",
        0,
    ),
    (
        "printf '1K\\n2M\\n3\\n' > f; sort -h f",
        "3\n1K\n2M\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\na 1\\nc 3\\n' > f; sort -k2 f",
        "a 1\nb 2\nc 3\n",
        "",
        0,
    ),
    (
        "printf 'b,2\\na,1\\nc,3\\n' > f; sort -t, -k2,2n f",
        "a,1\nb,2\nc,3\n",
        "",
        0,
    ),
    (
        "printf 'B\\na\\nC\\n' > f; sort -f f",
        "a\nB\nC\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -c f; echo rc=$?",
        "rc=1\n",
        "sort: f:2: disorder: a\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; sort -c f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -C f; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; printf 'c\\nd\\n' > g; sort -m f g",
        "b\na\nc\nd\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -o out f; cat out",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'v1.10\\nv1.2\\n' > f; sort -V f",
        "v1.2\nv1.10\n",
        "",
        0,
    ),
    (
        "printf 'Feb\\nJan\\nMar\\n' > f; sort -M f",
        "Jan\nFeb\nMar\n",
        "",
        0,
    ),
    (
        "printf '3\\n1\\n2\\n' > f; sort -s -k1,1 f",
        "1\n2\n3\n",
        "",
        0,
    ),
    (
        "printf 'b\\0a\\0' > f; sort -z f | od -c | head -1",
        "0000000   a  \\0   b  \\0\n",
        "",
        0,
    ),
    (
        "printf ' b\\na\\n' > f; sort -b f",
        "a\n b\n",
        "",
        0,
    ),
    (
        "printf 'a1\\na10\\na2\\n' > f; sort -d f",
        "a1\na10\na2\n",
        "",
        0,
    ),
    (
        "printf '1e3\\n2\\n' > f; sort -g f",
        "2\n1e3\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' > f; sort -k0 f; echo rc=$?",
        "rc=2\n",
        "sort: field number is zero: invalid field specification '0'\n",
        0,
    ),
    (
        "printf 'x\\n' > f; sort -t ab f; echo rc=$?",
        "rc=2\n",
        "sort: multi-character tab 'ab'\n",
        0,
    ),
    (
        "sort nope; echo rc=$?",
        "rc=2\n",
        "sort: cannot read: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; sort -n -M f; echo rc=$?",
        "rc=2\n",
        "sort: options '-Mn' are incompatible\n",
        0,
    ),
    (
        "printf '2\\n1\\n' > f; sort -R --random-source=f f | wc -l",
        "0\n",
        "sort: 'f': end of file\n",
        0,
    ),
    (
        "printf 'a b\\nc d\\n' > f; sort -k2.1,2.1 -r f",
        "c d\na b\n",
        "",
        0,
    ),
    (
        "printf 'aa\\nab\\n' > f; sort -k1.2 f",
        "aa\nab\n",
        "",
        0,
    ),
    (
        "printf '-1\\n-10\\n2\\n' > f; sort -n f",
        "",
        "bash: line 1: printf: -1: invalid option\n"
        "printf: usage: printf [-v var] format [arguments]\n",
        0,
    ),
    (
        "printf 'b\\n' > f; "
        "printf 'a\\n' > g; "
        "printf 'f\\0g\\0' > list; "
        "sort --files0-from=list",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'b\\n' > f; "
        "printf 'f\\0' > list; "
        "sort --files0-from=list f; "
        "echo rc=$?",
        "rc=2\n",
        "sort: extra operand 'f'\n"
        "file operands cannot be combined with --files0-from\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\n' > f; "
        "printf 'a\\n' > g; "
        "printf 'f\\0g\\0' | sort --files0-from=-",
        "a\nb\n",
        "",
        0,
    ),
    (
        "mkdir d; sort --files0-from=d; echo rc=$?",
        "rc=2\n",
        "sort: cannot read file names from 'd'\n",
        0,
    ),
    (
        "sort --files0-from=nope; echo rc=$?",
        "rc=2\n",
        "sort: open failed: nope: No such file or directory\n",
        0,
    ),
    (
        "printf '' > list; sort --files0-from=list; echo rc=$?",
        "rc=2\n",
        "sort: no input from 'list'\n",
        0,
    ),
    (
        "printf 'b\\n' > f; "
        "printf 'f\\0\\0' > list; "
        "sort --files0-from=list; "
        "echo rc=$?",
        "rc=2\n",
        "sort: list:2: invalid zero-length file name\n",
        0,
    ),
    (
        "printf -- '-\\0' | sort --files0-from=-; echo rc=$?",
        "rc=2\n",
        "sort: when reading file names from stdin, no file name of '-' allowed\n",
        0,
    ),
    (
        "printf 'b\\n' > f; "
        "printf 'f\\0nope\\0' > list; "
        "sort --files0-from=list; "
        "echo rc=$?",
        "rc=2\n",
        "sort: cannot read: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --batch-size=x f; echo rc=$?",
        "rc=2\n",
        "sort: invalid --batch-size argument 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --batch-size=1 f; echo rc=$?",
        "rc=2\n",
        "sort: invalid --batch-size argument '1'\n"
        "sort: minimum --batch-size argument is '2'\n",
        0,
    ),
    (
        "printf 'b\\n' > f; "
        "printf 'a\\n' > g; "
        "printf 'c\\n' > h; "
        "sort --batch-size=2 -m f g h",
        "a\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; "
        "sort --compress-program=gzip --compress-program=xz f; "
        "echo rc=$?",
        "rc=2\n",
        "sort: multiple compress programs specified\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --compress-program=gzip f",
        "a\nb\n",
        "",
        0,
    ),
    (
        "for i in $(seq 1 20); "
        "do printf '%s\\n' $i > f$i; "
        "done; "
        "sort -m -n f*",
        "1\n"
        "2\n"
        "3\n"
        "4\n"
        "5\n"
        "6\n"
        "7\n"
        "8\n"
        "9\n"
        "10\n"
        "11\n"
        "12\n"
        "13\n"
        "14\n"
        "15\n"
        "16\n"
        "17\n"
        "18\n"
        "19\n"
        "20\n",
        "",
        0,
    ),
    (
        "for i in $(seq 1 40); "
        "do printf '%s\\n' $((40 - i)) > f$i; "
        "done; "
        "sort -n f* | head -3",
        "0\n1\n2\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'b\\n' > g; sort -c f g; echo rc=$?",
        "rc=2\n",
        "sort: extra operand 'g' not allowed with -c\n",
        0,
    ),
    (
        "printf 'a\\na\\n' > f; sort -cu f; echo rc=$?",
        "rc=1\n",
        "sort: f:2: disorder: a\n",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; sort -cu f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -o f f; cat f",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -o g -o h f; echo rc=$?",
        "rc=2\n",
        "sort: multiple output files specified\n",
        0,
    ),
    (
        "printf 'b 1\\na 2\\n' > f; sort -k2nr f",
        "a 2\nb 1\n",
        "",
        0,
    ),
    (
        "printf 'b 1\\na 2\\na 1\\n' > f; sort -k1,1 -k2n f",
        "a 1\na 2\nb 1\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -t '' f; echo rc=$?",
        "rc=2\n",
        "sort: empty tab\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --check=quiet f; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --check=silent f; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --check=diagnose-first f; echo rc=$?",
        "rc=1\n",
        "sort: f:2: disorder: a\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --check=bogus f; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--check'\n"
        "Valid arguments are:\n"
        "  - 'quiet', 'silent'\n"
        "  - 'diagnose-first'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf '1k\\n1K\\n1M\\n1G\\n' > f; sort -h f",
        "1K\n1k\n1M\n1G\n",
        "",
        0,
    ),
    (
        "printf 'b\\001x\\na\\n' > f; sort -i f | od -c | head -2",
        "0000000   a  \\n   b 001   x  \\n\n0000006\n",
        "",
        0,
    ),
    (
        "printf 'Jan\\nMar\\nFeb\\n' > f; sort -M -r f",
        "Mar\nFeb\nJan\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; printf 'c\\n' | sort - f",
        "a\nb\nc\n",
        "",
        0,
    ),
    (
        "printf 'b\\n' > f; sort f nope; echo rc=$?",
        "rc=2\n",
        "sort: cannot read: nope: No such file or directory\n",
        0,
    ),
    (
        "mkdir d; sort d; echo rc=$?",
        "rc=2\n",
        "sort: read failed: d: Is a directory\n",
        0,
    ),
    (
        "printf 'a b\\na c\\n' > f; sort -u -k1,1 f",
        "a b\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -z -o g f; od -c g | head -1",
        "0000000   b  \\n   a  \\n  \\0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -k 1.x f; echo rc=$?",
        "rc=2\n",
        "sort: invalid number after '.': invalid count at start of 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -k 1,x f; echo rc=$?",
        "rc=2\n",
        "sort: invalid number after ',': invalid count at start of 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -k 1b f",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -k 1.2b,1.3 f",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -nr -k1 f",
        "b\na\n",
        "",
        0,
    ),
    (
        "printf '3\\n1\\n2\\n' > f; sort -n -u f",
        "1\n2\n3\n",
        "",
        0,
    ),
    (
        "printf '1.5\\n1.25\\n' > f; sort -g -r f",
        "1.5\n1.25\n",
        "",
        0,
    ),
    (
        "printf 'nan\\n1\\ninf\\n-inf\\n' > f; sort -g f",
        "nan\n-inf\n1\ninf\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --reverse --unique f",
        "b\na\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --field-separator=, --key=1 f",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort --zero-terminated f | od -c | head -1",
        "0000000   b  \\n   a  \\n  \\0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sort -m f nope; echo rc=$?",
        "rc=2\n",
        "sort: cannot read: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; printf 'c\\n' > g; sort -m -c f g; echo rc=$?",
        "rc=2\n",
        "sort: extra operand 'g' not allowed with -c\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; "
        "sort --random-sort --random-source=nope f; "
        "echo rc=$?",
        "rc=2\n",
        "sort: open failed: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -R f | sort",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' > f; sort -fu f",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'B\\nb\\na\\n' > f; sort -f -u f",
        "a\nB\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' > f; sort -V -r f",
        "10\n9\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sort -s f",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a,b\\nc,d\\n' > f; sort -t, -k2r f",
        "c,d\na,b\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' > f; sort -k2,1 f; echo rc=$?",
        "x\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' > f; sort -o nope/out f; echo rc=$?",
        "rc=2\n",
        "sort: open failed: nope/out: No such file or directory\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_SORT)
async def test_sort_answers_as_gnu_coreutils_does(
    line, stdout, stderr, status
):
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


GNU_SORT_REFUSALS = [
    (
        [
            ("write", "/d/o", "EACCES"),
            ("create", "/d/o", "EACCES"),
        ],
        "mkdir d; printf 'b\\na\\n' > f; sort -o d/o f; echo rc=$?",
        "rc=2\n",
        "sort: open failed: d/o: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_SORT_REFUSALS
)
async def test_sort_refusals_answer_as_gnu_does(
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
