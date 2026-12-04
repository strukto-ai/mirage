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
@pytest.mark.parametrize("stop", ["unstarted", "drained"])
async def test_debug_warns_and_releases_the_records_read_or_not(
    monkeypatch, stop
):
    stores = []
    spool = sort_module.ByteSpool

    class TrackingSpool(spool):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            stores.append(self)

    monkeypatch.setattr(sort_module, "ByteSpool", TrackingSpool)
    monkeypatch.setattr(sort_module, "SORT_RUN_BYTES", 128)
    stdout, result = await sort_generic(
        [],
        read=_unused_read_bytes,
        stdin=b"z" * 90 + b"\n" + b"a" * 90,
        flags={"debug": True},
    )
    assert isinstance(stdout, OutputStream)
    assert result.stderr is None
    assert len(stores) == 2 and all(not store.closed for store in stores)
    if stop == "drained":
        mark = b"_" * 90 + b"\n"
        assert await materialize(stdout) == (
            b"a" * 90 + b"\n" + mark + b"z" * 90 + b"\n" + mark
        )
    await stdout.aclose()
    assert all(store.closed for store in stores)
    assert (result.stderr, result.exit_code) == (
        b"sort: text ordering performed using simple byte comparison\n",
        0,
    )


@pytest.mark.asyncio
async def test_debug_warns_ahead_of_the_input_that_fails():
    async def missing(_path: PathSpec) -> bytes:
        raise FileNotFoundError

    stdout, result = await sort_generic(
        [PathSpec.from_str_path("/nofile")],
        read=missing,
        flags={"debug": True, "key": ["2,2n"]},
        env={"LC_ALL": "C.UTF-8", "HOME": "/root"},
    )
    assert await materialize(stdout) == b""
    assert (result.stderr, result.exit_code) == (
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n"
        "sort: cannot read: /nofile: No such file or directory\n".encode(),
        2,
    )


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
    (
        "printf 'b\\na\\n' | sort -T /tmp; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -T /nonexistent; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -T; echo rc=$?",
        "rc=2\n",
        "sort: option requires an argument -- 'T'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --temporary-directory=/tmp; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --temporary-directory /tmp; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -T /tmp -T /var/tmp; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -T ''; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -T/tmp; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --temp=/tmp; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=numeric; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=general-numeric; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1K\\n1M\\n2\\n' | sort --sort=human-numeric; echo rc=$?",
        "2\n1K\n1M\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'feb\\njan\\n' | sort --sort=month; echo rc=$?",
        "jan\nfeb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\nc\\n' | sort --sort=random | sort; echo rc=$?",
        "a\nb\nc\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'v1.10\\nv1.9\\n' | sort --sort=version; echo rc=$?",
        "v1.9\nv1.10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=n; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=g; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=nu; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=bogus; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort; echo rc=$?",
        "rc=2\n",
        "sort: option '--sort' requires an argument\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=; echo rc=$?",
        "rc=1\n",
        "sort: ambiguous argument '' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort numeric; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=numeric --sort=month; echo rc=$?",
        "rc=2\n",
        "sort: options '-Mn' are incompatible\n",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort -n --sort=numeric; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort -n --sort=month; echo rc=$?",
        "rc=2\n",
        "sort: options '-Mn' are incompatible\n",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=numeric -r; echo rc=$?",
        "10\n9\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=h; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=m; echo rc=$?",
        "10\n9\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=r | sort -n; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=v; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=general; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --sort=human; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '10\\n9\\n' | sort --so=numeric; echo rc=$?",
        "9\n10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --compress-program=cat; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --batch-size=4; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --batch-size=1; echo rc=$?",
        "rc=2\n",
        "sort: invalid --batch-size argument '1'\n"
        "sort: minimum --batch-size argument is '2'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=2; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1M; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --buffer-size=10%; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S x; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 0; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1b; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 10%; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 101%; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1K; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1Q; echo rc=$?",
        "rc=2\n",
        "sort: -S argument '1Q' too large\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S ''; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument ''\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S; echo rc=$?",
        "rc=2\n",
        "sort: option requires an argument -- 'S'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S -1; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument '-1'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1KiB; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1KiB'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 99999999999999999999999; echo rc=$?",
        "rc=2\n",
        "sort: -S argument '99999999999999999999999' too large\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1 -S x; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --buffer-size=1M; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --buf=1M; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=0; echo rc=$?",
        "rc=2\n",
        "sort: number in parallel must be nonzero\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=x; echo rc=$?",
        "rc=2\n",
        "sort: invalid --parallel argument 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=-1; echo rc=$?",
        "rc=2\n",
        "sort: invalid --parallel argument '-1'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=1; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=99999999999999999999; echo rc=$?",
        "rc=2\n",
        "sort: memory exhausted\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel; echo rc=$?",
        "rc=2\n",
        "sort: option '--parallel' requires an argument\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=; echo rc=$?",
        "rc=2\n",
        "sort: invalid --parallel argument ''\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel 2; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --par=2; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -T /tmp -S 1M --parallel=2 "
        "--sort=numeric; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=bogus -S x; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S x --sort=bogus; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=0 -S x; echo rc=$?",
        "rc=2\n",
        "sort: number in parallel must be nonzero\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S x --parallel=0; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -t ab --sort=bogus; echo rc=$?",
        "rc=2\n",
        "sort: multi-character tab 'ab'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=bogus -t ab; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -k 0 --sort=bogus; echo rc=$?",
        "rc=2\n",
        "sort: field number is zero: invalid field specification '0'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --batch-size=1 --sort=bogus; echo rc=$?",
        "rc=2\n",
        "sort: invalid --batch-size argument '1'\n"
        "sort: minimum --batch-size argument is '2'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=bogus --batch-size=1; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S x --batch-size=1; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --batch-size=1 -S x; echo rc=$?",
        "rc=2\n",
        "sort: invalid --batch-size argument '1'\n"
        "sort: minimum --batch-size argument is '2'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1E; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 15E; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 16E; echo rc=$?",
        "rc=2\n",
        "sort: -S argument '16E' too large\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1Z; echo rc=$?",
        "rc=2\n",
        "sort: -S argument '1Z' too large\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1Y; echo rc=$?",
        "rc=2\n",
        "sort: -S argument '1Y' too large\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1R; echo rc=$?",
        "rc=2\n",
        "sort: -S argument '1R' too large\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1k; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1KB; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1KB'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1kB; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1kB'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1.5M; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1.5M'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S ' 1'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1 '; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1 '\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S +1; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 0x10; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '0x10'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1%%; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1%%'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1bb; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1bb'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S %; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument '%'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S K; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1m; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1g; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1B; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1B'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1T; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1P; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 18446744073709551615b; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 18446744073709551616b; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '18446744073709551616b'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 18014398509481983; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 18014398509481984; echo rc=$?",
        "rc=2\n",
        "sort: -S argument '18014398509481984' too large\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1MiB; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1MiB'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1Mx; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1Mx'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1x; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 01; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 99999999999999999999999%; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '99999999999999999999999%'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=18446744073709551615; echo rc=$?",
        "rc=2\n",
        "sort: memory exhausted\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=18446744073709551616; echo rc=$?",
        "rc=2\n",
        "sort: memory exhausted\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=1000000; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=+2; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=' 2'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=2x; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in --parallel argument '2x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=2K; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in --parallel argument '2K'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=02; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=0x2; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in --parallel argument '0x2'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=00; echo rc=$?",
        "rc=2\n",
        "sort: number in parallel must be nonzero\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --batch-size=x --sort=bogus; echo rc=$?",
        "rc=2\n",
        "sort: invalid --batch-size argument 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --compress-program=a --comp"
        "ress-program=b --sort=bogus; echo rc=$?",
        "rc=2\n",
        "sort: multiple compress programs specified\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=bogus --compress-pro"
        "gram=a --compress-program=b; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --temporary-directory; echo rc=$?",
        "rc=2\n",
        "sort: option '--temporary-directory' requires an argument\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1t'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1p'; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1p'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1e'; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1e'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1z'; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1z'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1y'; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1y'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1q'; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1q'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1r'; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1r'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1G'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1M'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1K'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '0K'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '0%'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 'b'; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument 'b'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1bK'; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1bK'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S ' '; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument ' '\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '+'; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument '+'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '+K'; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument '+K'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '1 K'; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1 K'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '100%'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S '0b'; echo rc=$?",
        "a\nb\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=bogus -S; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=numeric -S; echo rc=$?",
        "rc=2\n",
        "sort: option requires an argument -- 'S'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --check=bogus -S; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--check'\n"
        "Valid arguments are:\n"
        "  - 'quiet', 'silent'\n"
        "  - 'diagnose-first'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --check=quiet -S; echo rc=$?",
        "rc=2\n",
        "sort: option requires an argument -- 'S'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=bogus --nope; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --nope --sort=bogus; echo rc=$?",
        "rc=2\n",
        "sort: unrecognized option '--nope'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=bogus --sort; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=bogus --s; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --check=bogus --debug=x; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--check'\n"
        "Valid arguments are:\n"
        "  - 'quiet', 'silent'\n"
        "  - 'diagnose-first'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort=bogus -x; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --sort= -S; echo rc=$?",
        "rc=1\n",
        "sort: ambiguous argument '' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --so=bogus -S; echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -cCS; echo rc=$?",
        "rc=2\n",
        "sort: options '-cC' are incompatible\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -cCx; echo rc=$?",
        "rc=2\n",
        "sort: options '-cC' are incompatible\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -c -C -S; echo rc=$?",
        "rc=2\n",
        "sort: options '-cC' are incompatible\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -g -n -S; echo rc=$?",
        "rc=2\n",
        "sort: option requires an argument -- 'S'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -gn --nope; echo rc=$?",
        "rc=2\n",
        "sort: unrecognized option '--nope'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -t ab --nope; echo rc=$?",
        "rc=2\n",
        "sort: multi-character tab 'ab'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -t a -t b -S; echo rc=$?",
        "rc=2\n",
        "sort: incompatible tabs\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -k 0 --nope; echo rc=$?",
        "rc=2\n",
        "sort: field number is zero: invalid field specification '0'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -k1,1 -kx -S; echo rc=$?",
        "rc=2\n",
        "sort: invalid number at field start: invalid count at start of 'x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -o a -o b --nope; echo rc=$?",
        "rc=2\n",
        "sort: multiple output files specified\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=0 -S; echo rc=$?",
        "rc=2\n",
        "sort: number in parallel must be nonzero\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --parallel=18446744073709551616 -S; echo "
        "rc=$?",
        "rc=2\n",
        "sort: option requires an argument -- 'S'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -S 1x -S; echo rc=$?",
        "rc=2\n",
        "sort: invalid suffix in -S argument '1x'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --batch-size=1 -S; echo rc=$?",
        "rc=2\n",
        "sort: invalid --batch-size argument '1'\n"
        "sort: minimum --batch-size argument is '2'\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --compress-program=a --compress-program=b "
        "-S; echo rc=$?",
        "rc=2\n",
        "sort: multiple compress programs specified\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --random-source=a --random-source=b --nope; "
        "echo rc=$?",
        "rc=2\n",
        "sort: multiple random sources specified\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --files0-from=/nonexistent --sort=bogus -S; "
        "echo rc=$?",
        "rc=1\n",
        "sort: invalid argument 'bogus' for '--sort'\n"
        "Valid arguments are:\n"
        "  - 'general-numeric'\n"
        "  - 'human-numeric'\n"
        "  - 'month'\n"
        "  - 'numeric'\n"
        "  - 'random'\n"
        "  - 'version'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort --debug -o x -S; echo rc=$?",
        "rc=2\n",
        "sort: option requires an argument -- 'S'\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'b\\na\\n' | sort -c a b --nope; echo rc=$?",
        "rc=2\n",
        "sort: unrecognized option '--nope'\n"
        "Try 'sort --help' for more information.\n",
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


GNU_DEBUG = [
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nc 1\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2; echo rc=$?",
        "c 1\n __\n___\na 10\n ___\n____\nb 2\n __\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2n; echo rc=$?",
        "c 1\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2,2n; echo rc=$?",
        "c 1\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -n; echo rc=$?",
        "a 10\n"
        "^ no match for key\n"
        "____\n"
        "b 2\n"
        "^ no match for key\n"
        "___\n"
        "c 1\n"
        "^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2,2n -k1,1; echo rc=$?",
        "c 1\n  _\n_\n___\nb 2\n  _\n_\n___\na 10\n  __\n_\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 2; con"
        "sider also specifying 'b'\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -s -k2,2n; echo rc=$?",
        "c 1\n  _\nb 2\n  _\na 10\n  __\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -u -k2,2n; echo rc=$?",
        "c 1\n  _\nb 2\n  _\na 10\n  __\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -r; echo rc=$?",
        "c 1\n___\nb 2\n___\na 10\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2,2nr; echo rc=$?",
        "a 10\n  __\n____\nb 2\n  _\n___\nc 1\n  _\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -r -k2,2n; echo rc=$?",
        "c 1\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n"
        "sort: option '-r' only applies to last-resort comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k1,1 -r; echo rc=$?",
        "c 1\n_\n___\nb 2\n_\n___\na 10\n_\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k1,1r -n; echo rc=$?",
        "c 1\n_\n___\nb 2\n_\n___\na 10\n_\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "sort: option '-n' is ignored\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k3; echo rc=$?",
        "a 10\n"
        "    ^ no match for key\n"
        "____\n"
        "b 2\n"
        "   ^ no match for key\n"
        "___\n"
        "c 1\n"
        "   ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2,1; echo rc=$?",
        "a 10\n"
        " ^ no match for key\n"
        "____\n"
        "b 2\n"
        " ^ no match for key\n"
        "___\n"
        "c 1\n"
        " ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 has zero width and will be ignored\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k1.5; echo rc=$?",
        "a 10\n"
        "    ^ no match for key\n"
        "____\n"
        "b 2\n"
        "   ^ no match for key\n"
        "___\n"
        "c 1\n"
        "   ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k1.2,1.3; echo rc=$?",
        "a 10\n __\n____\nc 1\n __\n___\nb 2\n __\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -k2b; echo rc=$?",
        "c 1\n  _\n___\na 10\n  __\n____\nb 2\n  _\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -b -k2; echo rc=$?",
        "c 1\n  _\n___\na 10\n  __\n____\nb 2\n  _\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -t' ' -k2; echo rc=$?",
        "c 1\n  _\n___\na 10\n  __\n____\nb 2\n  _\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\nc 1\\n' | sort --debug -t' ' -k2n; echo rc=$?",
        "c 1\n  _\n___\nb 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b\\t2\\na\\t10\\nc\\t1\\n' | sort --debug -k2n; echo rc=$?",
        "c>1\n  _\n___\nb>2\n  _\n___\na>10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b\\t2\\na\\t10\\nc\\t1\\n' | sort --debug; echo rc=$?",
        "a>10\n____\nb>2\n___\nc>1\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b\\t2\\na\\t10\\nc\\t1\\n' | sort --debug -t\"$(p"
        "rintf '\\t')\" -k2,2; echo rc=$?",
        "c>1\n  _\n___\na>10\n  __\n____\nb>2\n  _\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf '  b  2\\n a 10\\nc 1\\n' | sort --debug -k2; echo rc=$?",
        "  b  2\n   ___\n______\nc 1\n __\n___\n a 10\n  ___\n_____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf '  b  2\\n a 10\\nc 1\\n' | sort --debug -k2n; echo rc=$?",
        "c 1\n  _\n___\n  b  2\n     _\n______\n a 10\n   __\n_____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '  b  2\\n a 10\\nc 1\\n' | sort --debug -n; echo rc=$?",
        "  b  2\n"
        "  ^ no match for key\n"
        "______\n"
        " a 10\n"
        " ^ no match for key\n"
        "_____\n"
        "c 1\n"
        "^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '  b  2\\n a 10\\nc 1\\n' | sort --debug -b; echo rc=$?",
        " a 10\n ____\n_____\n  b  2\n  ____\n______\nc 1\n___\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf '1.5\\n-2\\n+3\\n 1e3\\n0x10\\nabc\\n\\n1,000\\n' |"
        " sort --debug -n; echo rc=$?",
        "-2\n"
        "__\n"
        "__\n"
        "\n"
        "^ no match for key\n"
        "^ no match for key\n"
        "+3\n"
        "^ no match for key\n"
        "__\n"
        "0x10\n"
        "_\n"
        "____\n"
        "abc\n"
        "^ no match for key\n"
        "___\n"
        " 1e3\n"
        " _\n"
        "____\n"
        "1,000\n"
        "_\n"
        "_____\n"
        "1.5\n"
        "___\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '1.5\\n-2\\n+3\\n 1e3\\n0x10\\nabc\\n\\n1,000\\n' |"
        " sort --debug -g; echo rc=$?",
        "\n"
        "^ no match for key\n"
        "^ no match for key\n"
        "abc\n"
        "^ no match for key\n"
        "___\n"
        "-2\n"
        "__\n"
        "__\n"
        "1,000\n"
        "_\n"
        "_____\n"
        "1.5\n"
        "___\n"
        "___\n"
        "+3\n"
        "__\n"
        "__\n"
        "0x10\n"
        "____\n"
        "____\n"
        " 1e3\n"
        " ___\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '1.5\\n-2\\n+3\\n 1e3\\n0x10\\nabc\\n\\n1,000\\n' |"
        " sort --debug -h; echo rc=$?",
        "-2\n"
        "__\n"
        "__\n"
        "\n"
        "^ no match for key\n"
        "^ no match for key\n"
        "+3\n"
        "^ no match for key\n"
        "__\n"
        "0x10\n"
        "_\n"
        "____\n"
        "abc\n"
        "^ no match for key\n"
        "___\n"
        " 1e3\n"
        " _\n"
        "____\n"
        "1,000\n"
        "_\n"
        "_____\n"
        "1.5\n"
        "___\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '1K\\n2M\\n3G\\n10\\n1Ki\\n1.5K\\n-1K\\nK\\n' | sor"
        "t --debug -h; echo rc=$?",
        "-1K\n"
        "___\n"
        "___\n"
        "K\n"
        "^ no match for key\n"
        "_\n"
        "10\n"
        "__\n"
        "__\n"
        "1K\n"
        "__\n"
        "__\n"
        "1Ki\n"
        "__\n"
        "___\n"
        "1.5K\n"
        "____\n"
        "____\n"
        "2M\n"
        "__\n"
        "__\n"
        "3G\n"
        "__\n"
        "__\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'jan\\nFEB\\n mar\\nxyz\\nDecember\\n' | sort --"
        "debug -M; echo rc=$?",
        "xyz\n"
        "^ no match for key\n"
        "___\n"
        "jan\n"
        "___\n"
        "___\n"
        "FEB\n"
        "___\n"
        "___\n"
        " mar\n"
        " ___\n"
        "____\n"
        "December\n"
        "___\n"
        "________\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a1\\na10\\na2\\n' | sort --debug -V; echo rc=$?",
        "a1\n__\n__\na2\n__\n__\na10\n___\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a-b\\nA b\\na_c\\n' | sort --debug -d; echo rc=$?",
        "A b\n___\n___\na-b\n___\n___\na_c\n___\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a-b\\nA b\\na_c\\n' | sort --debug -f; echo rc=$?",
        "A b\n___\n___\na-b\n___\n___\na_c\n___\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a-b\\nA b\\na_c\\n' | sort --debug -i; echo rc=$?",
        "A b\n___\n___\na-b\n___\n___\na_c\n___\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a-b\\nA b\\na_c\\n' | sort --debug -df; echo rc=$?",
        "A b\n___\n___\na-b\n___\n___\na_c\n___\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'x.5.y\\nx.10.y\\n' | sort --debug -t. -k2n; echo rc=$?",
        "x.5.y\n  __\n_____\nx.10.y\n  ___\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: field separator '.' is treated as a decimal point in numbers\n",
        0,
    ),
    (
        "printf 'x.5.y\\nx.10.y\\n' | sort --debug -t. -k2,2n; echo rc=$?",
        "x.5.y\n  _\n_____\nx.10.y\n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x.5.y\\nx.10.y\\n' | sort --debug -t. -k2,2g; echo rc=$?",
        "x.5.y\n  _\n_____\nx.10.y\n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x-5-y\\nx-10-y\\n' | sort --debug -t- -k2n; echo rc=$?",
        "x-5-y\n  _\n_____\nx-10-y\n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: field separator '-' is treated as a minus sign in numbers\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x-5-y\\nx-10-y\\n' | sort --debug -t- -k2,2n; echo rc=$?",
        "x-5-y\n  _\n_____\nx-10-y\n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x,5,y\\nx,10,y\\n' | sort --debug -t, -k2n; echo rc=$?",
        "x,5,y\n  _\n_____\nx,10,y\n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x+5+y\\nx+10+y\\n' | sort --debug -t+ -k2g; echo rc=$?",
        "x+5+y\n  _\n_____\nx+10+y\n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: field separator '+' is treated as a plus sign in numbers\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x5y\\nx10y\\n' | sort --debug -t5 -k2n; echo rc=$?",
        "x10y\n"
        "    ^ no match for key\n"
        "____\n"
        "x5y\n"
        "  ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1n -k2n; echo rc=$?",
        "b 2\n"
        "^ no match for key\n"
        "  _\n"
        "___\n"
        "a 10\n"
        "^ no match for key\n"
        "  __\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: key 2 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1n -k2,2n; echo rc=$?",
        "b 2\n"
        "^ no match for key\n"
        "  _\n"
        "___\n"
        "a 10\n"
        "^ no match for key\n"
        "  __\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2n,2; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,2n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,2; echo rc=$?",
        "a 10\n____\n____\nb 2\n___\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -b; echo rc=$?",
        "a 10\n_\n____\nb 2\n_\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1n -b -d -"
        "f -i -r; echo rc=$?",
        "b 2\n^ no match for key\n___\na 10\n^ no match for key\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n"
        "sort: options '-bdf' are ignored\n"
        "sort: option '-r' only applies to last-resort comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -g -h -M"
        " -R -V; echo rc=$?",
        "rc=2\n",
        "sort: options '-ghMRV' are incompatible\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -s -r; echo rc=$?",
        "b 2\n_\na 10\n_\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -u -r; echo rc=$?",
        "b 2\n_\na 10\n_\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1b,1; echo rc=$?",
        "a 10\n_\n____\nb 2\n_\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1b; echo rc=$?",
        "a 10\n_\n____\nb 2\n_\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2,2; echo rc=$?",
        "a 10\n ___\n____\nb 2\n __\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2b,2; echo rc=$?",
        "a 10\n  __\n____\nb 2\n  _\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2,2b; echo rc=$?",
        "a 10\n ___\n____\nb 2\n __\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2.1,2.2; echo rc=$?",
        "a 10\n __\n____\nb 2\n __\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1.1,1.1; echo rc=$?",
        "a 10\n_\n____\nb 2\n_\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1.2; echo rc=$?",
        "a 10\n ___\n____\nb 2\n __\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1.0; echo rc=$?",
        "a 10\n_\n____\nb 2\n_\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2.3,2.1; echo rc=$?",
        "a 10\n"
        "   ^ no match for key\n"
        "____\n"
        "b 2\n"
        "   ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -c; echo rc=$?",
        "rc=2\n",
        "sort: options '-c --debug' are incompatible\n",
        0,
    ),
    (
        "printf 'a 10\\nb 2\\n' | sort --debug -c; echo rc=$?",
        "rc=2\n",
        "sort: options '-c --debug' are incompatible\n",
        0,
    ),
    (
        "printf 'a 10\\nb 2\\n' | sort --debug -C; echo rc=$?",
        "rc=2\n",
        "sort: options '-C --debug' are incompatible\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -c -k2n; echo rc=$?",
        "rc=2\n",
        "sort: options '-c --debug' are incompatible\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -m; echo rc=$?",
        "b 2\n___\na 10\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -z | tr '\\0' '@'; echo rc=$?",
        "b 2\na 10\n\n_______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\0a 10\\0' | sort --debug -z | tr '\\0' '@'; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -o out; cat out; echo rc=$?",
        "rc=1\n",
        "sort: options '-o --debug' are incompatible\n"
        "cat: out: No such file or directory\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' > f; sort --debug f; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' > f; sort --debug -k2n f f; echo rc=$?",
        "b 2\n"
        "  _\n"
        "___\n"
        "b 2\n"
        "  _\n"
        "___\n"
        "a 10\n"
        "  __\n"
        "____\n"
        "a 10\n"
        "  __\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10' | sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf '' | sort --debug; echo rc=$?",
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf '\\n\\n' | sort --debug; echo rc=$?",
        "\n^ no match for key\n\n^ no match for key\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf '\\n\\n' | sort --debug -k1; echo rc=$?",
        "\n"
        "^ no match for key\n"
        "^ no match for key\n"
        "\n"
        "^ no match for key\n"
        "^ no match for key\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf '\\n\\n' | sort --debug -n; echo rc=$?",
        "\n"
        "^ no match for key\n"
        "^ no match for key\n"
        "\n"
        "^ no match for key\n"
        "^ no match for key\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '\\303\\251a 2\\nzz 1\\n' | sort --debug -k2n; echo rc=$?",
        "zz 1\n   _\n____\néa 2\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '\\303\\251a 2\\nzz 1\\n' | sort --debug; echo rc=$?",
        "zz 1\n____\néa 2\n_____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a\\tb\\tc\\n' | sort --debug -k2; echo rc=$?",
        "a>b>c\n ____\n_____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'a\\tb\\tc\\n' | sort --debug -k2,2; echo rc=$?",
        "a>b>c\n __\n_____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'a \\tb\\n' | sort --debug -k2; echo rc=$?",
        "a >b\n ___\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf '  12  \\n 3\\n' | sort --debug -n; echo rc=$?",
        " 3\n _\n__\n  12  \n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '  12  \\n 3\\n' | sort --debug -k1n; echo rc=$?",
        " 3\n _\n__\n  12  \n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '  12  \\n 3\\n' | sort --debug -k1,1n; echo rc=$?",
        " 3\n _\n__\n  12  \n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '  12  \\n 3\\n' | sort --debug -k1bn; echo rc=$?",
        " 3\n _\n__\n  12  \n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '  12  \\n 3\\n' | sort --debug -k1g; echo rc=$?",
        " 3\n _\n__\n  12  \n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '  12  \\n 3\\n' | sort --debug -k1h; echo rc=$?",
        " 3\n _\n__\n  12  \n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '  12  \\n 3\\n' | sort --debug -k1M; echo rc=$?",
        "  12  \n"
        "  ^ no match for key\n"
        "______\n"
        " 3\n"
        " ^ no match for key\n"
        "__\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf ' -12abc\\n- 3\\n--4\\n.5\\n-.5\\n1.\\n1..2\\n' | "
        "sort --debug -n; echo rc=$?",
        " -12abc\n"
        " ___\n"
        "_______\n"
        "-.5\n"
        "___\n"
        "___\n"
        "- 3\n"
        "^ no match for key\n"
        "___\n"
        "--4\n"
        "^ no match for key\n"
        "___\n"
        ".5\n"
        "__\n"
        "__\n"
        "1.\n"
        "__\n"
        "__\n"
        "1..2\n"
        "__\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf ' -12abc\\n- 3\\n--4\\n.5\\n-.5\\n1.\\n1..2\\n' | "
        "sort --debug -g; echo rc=$?",
        "- 3\n"
        "^ no match for key\n"
        "___\n"
        "--4\n"
        "^ no match for key\n"
        "___\n"
        " -12abc\n"
        " ___\n"
        "_______\n"
        "-.5\n"
        "___\n"
        "___\n"
        ".5\n"
        "__\n"
        "__\n"
        "1.\n"
        "__\n"
        "__\n"
        "1..2\n"
        "__\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'inf\\n-inf\\nnan\\n1e\\n1e+\\n0x1p3\\n INFINITY\\"
        "nnanx\\n' | sort --debug -g; echo rc=$?",
        "nan\n"
        "___\n"
        "___\n"
        "nanx\n"
        "___\n"
        "____\n"
        "-inf\n"
        "____\n"
        "____\n"
        "1e\n"
        "_\n"
        "__\n"
        "1e+\n"
        "_\n"
        "___\n"
        "0x1p3\n"
        "_____\n"
        "_____\n"
        " INFINITY\n"
        " ________\n"
        "_________\n"
        "inf\n"
        "___\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '1k\\n1K\\n1 K\\n1Kx\\n1E\\n1.5.5K\\n' | sort --d"
        "ebug -h; echo rc=$?",
        "1 K\n"
        "_\n"
        "___\n"
        "1.5.5K\n"
        "___\n"
        "______\n"
        "1K\n"
        "__\n"
        "__\n"
        "1Kx\n"
        "__\n"
        "___\n"
        "1k\n"
        "__\n"
        "__\n"
        "1E\n"
        "__\n"
        "__\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k 2n -k 1; echo rc=$?",
        "b 2\n  _\n___\n___\na 10\n  __\n____\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: leading blanks are significant in key 2; con"
        "sider also specifying 'b'\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug --key=2n; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -nr; echo rc=$?",
        "b 2\n^ no match for key\n___\na 10\n^ no match for key\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -n -r -u; echo rc=$?",
        "b 2\n^ no match for key\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -n -s; echo rc=$?",
        "b 2\n^ no match for key\na 10\n^ no match for key\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -k2,2; echo rc=$?",
        "a 10\n_\n ___\n____\nb 2\n_\n __\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "sort: leading blanks are significant in key 2; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1 -k1,1; echo rc=$?",
        "a 10\n_\n_\n____\nb 2\n_\n_\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "sort: leading blanks are significant in key 2; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -f -k1,1d; echo rc=$?",
        "a 10\n_\n____\nb 2\n_\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "sort: option '-f' is ignored\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -t: -k2; echo rc=$?",
        "a 10\n"
        "    ^ no match for key\n"
        "____\n"
        "b 2\n"
        "   ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b:2\\na:10\\n' | sort --debug -t: -k2 -k3; echo rc=$?",
        "a:10\n"
        "  __\n"
        "    ^ no match for key\n"
        "____\n"
        "b:2\n"
        "  _\n"
        "   ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b:2\\na:10\\n' | sort --debug -t: -k2n; echo rc=$?",
        "b:2\n  _\n___\na:10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b:2\\na:10\\n' | sort --debug -t: -k2.2; echo rc=$?",
        "b:2\n   ^ no match for key\n___\na:10\n   _\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b:2\\na:10\\n' | sort --debug -t: -k1.3; echo rc=$?",
        "a:10\n  __\n____\nb:2\n  _\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -S 1M -T /tmp "
        "--parallel=2; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug --batch-size=4; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debu; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 sort --debug -k2n; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '\\303\\251a 2\\nzz 1\\n' | LC_ALL=C.UTF-8 sort"
        " --debug -k2n; echo rc=$?",
        "zz 1\n   _\n____\néa 2\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '\\303\\251a\\tb 2\\nzz 1\\n' | LC_ALL=C.UTF-8 s"
        "ort --debug -k2; echo rc=$?",
        "éa>b 2\n  ____\n______\nzz 1\n  __\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf '\\343\\201\\202a 2\\nzz 1\\n' | LC_ALL=C.UTF-8 "
        "sort --debug -k2; echo rc=$?",
        "zz 1\n  __\n____\nあa 2\n   __\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf '\\343\\201\\202a 2\\nzz 1\\n' | sort --debug -k2; echo rc=$?",
        "zz 1\n  __\n____\nあa 2\n    __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'a\\033b 2\\nzz 1\\n' | sort --debug -k2 | od "
        "-c | head -5; echo rc=$?",
        "0000000   z   z       1  \\n           _   _  \\n   "
        "_   _   _   _  \\n   a\n"
        "0000020 033   b       2  \\n           _   _  \\n   "
        "_   _   _   _  \\n\n"
        "0000037\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'a\\rb 2\\nzz 1\\n' | sort --debug -k2 | od -c"
        " | head -5; echo rc=$?",
        "0000000   z   z       1  \\n           _   _  \\n   "
        "_   _   _   _  \\n   a\n"
        "0000020  \\r   b       2  \\n           _   _  \\n   "
        "_   _   _   _  \\n\n"
        "0000037\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2,2n 2>/dev/null; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k0; echo rc=$?",
        "rc=2\n",
        "sort: field number is zero: invalid field specification '0'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k1,1x; echo rc=$?",
        "rc=2\n",
        "sort: stray character in field spec: invalid field"
        " specification '1,1x'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug nofile; echo rc=$?",
        "rc=2\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: cannot read: nofile: No such file or directory\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -k2,1; echo rc=$?",
        "a 10\n"
        " ^ no match for key\n"
        "____\n"
        "b 2\n"
        " ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 has zero width and will be ignored\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -k1,1n -b -d -f -i -r; echo rc=$?",
        "b 2\n^ no match for key\n___\na 10\n^ no match for key\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n"
        "sort: options '-bdf' are ignored\n"
        "sort: option '-r' only applies to last-resort comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -k1,1r -n; echo rc=$?",
        "b 2\n_\n___\na 10\n_\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "sort: option '-n' is ignored\n",
        0,
    ),
    (
        "printf 'x.5.y\\nx.10.y\\n' | LC_ALL=C.UTF-8 sort --d"
        "ebug -t. -k2n; echo rc=$?",
        "x.5.y\n  __\n_____\nx.10.y\n  ___\n______\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: field separator ‘.’ is treated as a decimal point in numbers\n",
        0,
    ),
    (
        "printf 'x-5-y\\nx-10-y\\n' | LC_ALL=C.UTF-8 sort --d"
        "ebug -t- -k2n; echo rc=$?",
        "x-5-y\n  _\n_____\nx-10-y\n  __\n______\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: field separator ‘-’ is treated as a minus sign in numbers\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x+5+y\\nx+10+y\\n' | LC_ALL=C.UTF-8 sort --d"
        "ebug -t+ -k2g; echo rc=$?",
        "x+5+y\n  _\n_____\nx+10+y\n  __\n______\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: field separator ‘+’ is treated as a plus sign in numbers\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -c; echo rc=$?",
        "rc=2\n",
        "sort: options '-c --debug' are incompatible\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -o out; echo rc=$?",
        "rc=2\n",
        "sort: options '-o --debug' are incompatible\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug -k2; echo rc=$?",
        "a 10\n ___\n____\nb 2\n __\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_ALL=C sort "
        "--debug -k2n; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_COLLATE=C s"
        "ort --debug -k2n; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=C LC_COLLATE=C.UTF-8 s"
        "ort --debug -k2n; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using 'C.UTF-8' sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=C LC_CTYPE=C.UTF-8 sor"
        "t --debug -k2n; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_CTYPE=C.UTF-8 sort --deb"
        "ug -k2n; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_MESSAGES=C.UTF-8 sort --"
        "debug -k2n; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_NUMERIC=C.UTF-8 sort --d"
        "ebug -k2n; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=POSIX sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=C.utf8 sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.utf8’ sorting rules\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=bogus sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: failed to set locale\n"
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf '\\303\\251a 2\\nzz 1\\n' | LC_CTYPE=C.UTF-8 so"
        "rt --debug -k2n; echo rc=$?",
        "zz 1\n   _\n____\néa 2\n   _\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '\\303\\251a 2\\nzz 1\\n' | LC_COLLATE=C.UTF-8 "
        "sort --debug -k2n; echo rc=$?",
        "zz 1\n   _\n____\néa 2\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using 'C.UTF-8' sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'a\\001b c\\na\\177b d\\n' | LC_ALL=C.UTF-8 sor"
        "t --debug -k2 | od -c | head -6; echo rc=$?",
        "0000000   a 001   b       c  \\n           _   _  \\"
        "n   _   _   _   _  \\n\n"
        "0000020   a 177   b       d  \\n           _   _  \\"
        "n   _   _   _   _  \\n\n"
        "0000040\n"
        "rc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'a\\001b c\\na\\177b d\\n' | sort --debug -k2 |"
        " od -c | head -6; echo rc=$?",
        "0000000   a 001   b       c  \\n           _   _  \\"
        "n   _   _   _   _  \\n\n"
        "0000020   a 177   b       d  \\n           _   _  \\"
        "n   _   _   _   _  \\n\n"
        "0000040\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -T /nonexistent; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -hMnRV -k1,1r 2>&1; echo rc=$?",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "sort: options '-hMnRV' are ignored\n"
        "b 2\n"
        "_\n"
        "___\n"
        "a 10\n"
        "_\n"
        "____\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\0a 10\\0' | sort --debug -z -k2n | od -"
        "c | head -4; echo rc=$?",
        "0000000   b       2  \\n           _  \\n   _   _   "
        "_  \\n   a       1   0\n"
        "0000020  \\n           _   _  \\n   _   _   _   _  \\n\n"
        "0000033\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' > f; printf 'c 1\\n' > g; sort"
        " --debug -m f g; echo rc=$?",
        "b 2\n___\na 10\n____\nc 1\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -b -d -f -g -i"
        " -M -n -R -V -h -k1,1r 2>&1; echo rc=$?",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "sort: options '-bdfghMnRV' are ignored\n"
        "b 2\n"
        "_\n"
        "___\n"
        "a 10\n"
        "_\n"
        "____\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -t- -k1n -r -b; echo rc=$?",
        "b 2\n^ no match for key\n___\na 10\n^ no match for key\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: field separator ‘-’ is treated as a minus sign in numbers\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n"
        "sort: option '-b' is ignored\n"
        "sort: option '-r' only applies to last-resort comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_CTYPE=C.UTF-8 sort --deb"
        "ug -k2,1 -r; echo rc=$?",
        "b 2\n"
        " ^ no match for key\n"
        "___\n"
        "a 10\n"
        " ^ no match for key\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 has zero width and will be ignored\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL= LANG=C.UTF-8 sort -"
        "-debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 LANG=bogus s"
        "ort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_COLLATE=bogus sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: failed to set locale\n"
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_CTYPE=bogus sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: failed to set locale\n"
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_TIME=bogus sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: failed to set locale\n"
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " nofile; echo rc=$?",
        "rc=2\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: cannot read: nofile: No such file or directory\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2n nofile; echo rc=$?",
        "rc=2\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n"
        "sort: cannot read: nofile: No such file or directory\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2n -T /nonex"
        "istent; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2,2n --files"
        "0-from=/nonexistent; echo rc=$?",
        "rc=2\n",
        "sort: open failed: /nonexistent: No such file or directory\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2,2n --rando"
        "m-source=/nonexistent; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2,2R --rando"
        "m-source=/nonexistent; echo rc=$?",
        "rc=2\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "sort: open failed: /nonexistent: No such file or directory\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2,2n --batch"
        "-size=1; echo rc=$?",
        "rc=2\n",
        "sort: invalid --batch-size argument '1'\n"
        "sort: minimum --batch-size argument is '2'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2,2n -S x; echo rc=$?",
        "rc=2\n",
        "sort: invalid -S argument 'x'\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort -k2,2n --debug=x; echo rc=$?",
        "rc=2\n",
        "sort: option '--debug' doesn't allow an argument\n"
        "Try 'sort --help' for more information.\n",
        0,
    ),
    (
        "printf 'á 2\\nz 1\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -k2,2n -k1,1; echo rc=$?",
        "z 1\n  _\n_\n___\ná 2\n  _\n_\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 2; con"
        "sider also specifying 'b'\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'ab\\302\\205c d\\nz 1\\n' | LC_ALL=C.UTF-8 sor"
        "t --debug -k2; echo rc=$?",
        "z 1\n __\n___\nabc d\n   __\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'ab\\302\\240c d\\nz 1\\n' | LC_ALL=C.UTF-8 sor"
        "t --debug -k2; echo rc=$?",
        "z 1\n __\n___\nab c d\n    __\n______\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'ab\\342\\200\\213c d\\nz 1\\n' | LC_ALL=C.UTF-8"
        " sort --debug -k2; echo rc=$?",
        "z 1\n __\n___\nab​c d\n   __\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf '\\357\\274\\241 d\\nz 1\\n' | LC_ALL=C.UTF-8 so"
        "rt --debug -k2; echo rc=$?",
        "z 1\n __\n___\nＡ d\n  __\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'a \\001\\002 b\\n' | sort --debug -k2,2b | od"
        " -c | head; echo rc=$?",
        "0000000   a     001 002       b  \\n       _  \\n   "
        "_   _   _   _  \\n\n"
        "0000017\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n",
        0,
    ),
    (
        "printf 'a \\001\\002\\n' | sort --debug -k2b | od -c "
        "| head; echo rc=$?",
        "0000000   a     001 002  \\n           ^       n   "
        "o       m   a   t   c\n"
        "0000020   h       f   o   r       k   e   y  \\n   _   _  \\n\n"
        "0000035\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf '\\001\\n' | sort --debug | od -c | head; echo rc=$?",
        "0000000 001  \\n   ^       n   o       m   a   t   "
        "c   h       f   o   r\n"
        "0000020       k   e   y  \\n\n"
        "0000025\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -k1,1 -k2,2n -t- -g; echo rc=$?",
        "a 10\n"
        "^ no match for key\n"
        "    ^ no match for key\n"
        "____\n"
        "b 2\n"
        "^ no match for key\n"
        "   ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '\\343\\201\\202 5\\n\\303\\251 7\\n' | LC_ALL=C.U"
        "TF-8 sort --debug -k2n -k1,1; echo rc=$?",
        "あ 5\n   _\n__\n____\né 7\n  _\n_\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: leading blanks are significant in key 2; con"
        "sider also specifying 'b'\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '\\343\\201\\202\\t5\\n' | LC_ALL=C.UTF-8 sort -"
        "-debug -k2n; echo rc=$?",
        "あ>5\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\302\\255y 5\\n' | LC_ALL=C.UTF-8 sort --de"
        "bug -k2n; echo rc=$?",
        "x­y 5\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\341\\205\\237y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "xᅟy 5\n     _\n______\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\360\\237\\221\\215\\360\\237\\217\\275y 5\\n' | "
        "LC_ALL=C.UTF-8 sort --debug -k2n; echo rc=$?",
        "x👍🏽y 5\n       _\n________\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\357\\270\\217y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "x️y 5\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\342\\200\\215y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "x‍y 5\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\355\\237\\277y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "x퟿y 5\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\357\\277\\275y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "x�y 5\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\343\\200\\200y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "x　y 5\n     _\n______\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\342\\200\\250y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "x y 5\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\302\\200y 5\\n' | LC_ALL=C.UTF-8 sort --de"
        "bug -k2n; echo rc=$?",
        "xy 5\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\314\\200\\314\\201y 5\\n' | LC_ALL=C.UTF-8 s"
        "ort --debug -k2n; echo rc=$?",
        "x̀́y 5\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=POSIX sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=posix sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: failed to set locale\n"
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=c sort --debug; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: failed to set locale\n"
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.utf-8 sort --debug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.utf-8’ sorting rules\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF8 sort --debug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF8’ sorting rules\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.ISO-8859-1 sort --"
        "debug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: failed to set locale\n"
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C@x sort --debug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: failed to set locale\n"
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8@x sort --deb"
        "ug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8@x’ sorting rules\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG= LC_COLLATE=C.UTF-8 LC"
        "_CTYPE=POSIX sort --debug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using 'C.UTF-8' sorting rules\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_COLLATE=POS"
        "IX sort --debug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_COLLATE= so"
        "rt --debug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANG=C.UTF-8 LC_ALL= LC_CTY"
        "PE=C sort --debug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using 'C.UTF-8' sorting rules\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LANGUAGE=fr LANG=C.UTF-8 so"
        "rt --debug -n; echo rc=$?",
        "a 10\n^ no match for key\n____\nb 2\n^ no match for key\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -k2,2R --random-source=/nonexistent; echo rc=$?",
        "rc=2\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "sort: open failed: /nonexistent: No such file or directory\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -t. -k2n -T x; echo rc=$?",
        "a 10\n"
        "    ^ no match for key\n"
        "____\n"
        "b 2\n"
        "   ^ no match for key\n"
        "___\n"
        "rc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: field separator ‘.’ is treated as a decimal point in numbers\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug --debug -k1,1 "
        "2>&1 >/dev/null | wc -l; echo rc=$?",
        "2\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a 2\\nb 10\\n' | sort -k2,1.5; echo rc=$?",
        "b 10\na 2\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a 2\\nb 10\\n' | sort -k2,1; echo rc=$?",
        "a 2\nb 10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a 2\\nb 10\\n' | sort -s -k2,1.5; echo rc=$?",
        "b 10\na 2\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort -s -k2,1; echo rc=$?",
        "b 2\na 10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '\\v5\\n\\r7\\n\\f1\\n' | sort --debug -g | od -c"
        " | head; echo rc=$?",
        "0000000  \\f   1  \\n   _  \\n   _  \\n  \\v   5  \\n   "
        "_  \\n   _  \\n  \\r   7\n"
        "0000020  \\n   _  \\n   _  \\n\n"
        "0000025\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf '\\v5\\n\\r7\\n\\f1\\n' | sort --debug -n | od -c"
        " | head; echo rc=$?",
        "0000000  \\v   5  \\n   ^       n   o       m   a   "
        "t   c   h       f   o\n"
        "0000020   r       k   e   y  \\n   _  \\n  \\f   1  \\"
        "n   ^       n   o    \n"
        "0000040   m   a   t   c   h       f   o   r       "
        "k   e   y  \\n   _  \\n\n"
        "0000060  \\r   7  \\n   ^       n   o       m   a   "
        "t   c   h       f   o\n"
        "0000100   r       k   e   y  \\n   _  \\n\n"
        "0000110\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\315\\270y 5\\n' | LC_ALL=C.UTF-8 sort --de"
        "bug -k2n; echo rc=$?",
        "x͸y 5\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\357\\277\\277y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "x￿y 5\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\356\\200\\200y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "xy 5\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\363\\240\\200\\201y 5\\n' | LC_ALL=C.UTF-8 s"
        "ort --debug -k2n; echo rc=$?",
        "x󠀁y 5\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\360\\237\\207\\246y 5\\n' | LC_ALL=C.UTF-8 s"
        "ort --debug -k2n; echo rc=$?",
        "x🇦y 5\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\342\\201\\245y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "x⁥y 5\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\341\\205\\240y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "xᅠy 5\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\343\\205\\244y 5\\n' | LC_ALL=C.UTF-8 sort "
        "--debug -k2n; echo rc=$?",
        "xㅤy 5\n   _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\330\\200y 5\\n' | LC_ALL=C.UTF-8 sort --de"
        "bug -k2n; echo rc=$?",
        "x؀y 5\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'x\\303\\251 5\\n' | LC_ALL=C.UTF-8 sort --deb"
        "ug -k1.3,1.3 -k1.2,1.2; echo rc=$?",
        "xé 5\n  _\n _\n____\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --debug -k2,2n 2>&1; echo rc=$?",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n"
        "b 2\n"
        "  _\n"
        "___\n"
        "a 10\n"
        "  __\n"
        "____\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' > f; sort --debug -k2,2n f no"
        "file 2>&1; echo rc=$?",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n"
        "sort: cannot read: nofile: No such file or directory\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "printf '1.5.5K\\n1K\\n2\\n1.6\\n1.4K\\n' | sort -h; echo rc=$?",
        "1.5.5K\n1.6\n2\n1K\n1.4K\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1..K\\n1K\\n2\\n1.K\\n0.5K\\n' | sort -h; echo rc=$?",
        "1..K\n2\n0.5K\n1.K\n1K\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1.5.K\\n1K\\n2\\n.5.K\\n.5K\\n3\\n' | sort -h; echo rc=$?",
        ".5.K\n1.5.K\n2\n3\n.5K\n1K\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1,5K\\n1K\\n2\\n1.5..5K\\n-1.5.5K\\n-1K\\n-2\\n' "
        "| sort -h; echo rc=$?",
        "-1K\n-2\n-1.5.5K\n1,5K\n1.5..5K\n2\n1K\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1.2.3M\\n1.2M\\n1.3\\n1.1M\\n9K\\n' | sort -h; echo rc=$?",
        "1.2.3M\n1.3\n9K\n1.1M\n1.2M\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '..5K\\n.K\\n-.K\\n0K\\n1\\n-1\\n' | sort -h; echo rc=$?",
        "-1\n-.K\n..5K\n.K\n0K\n1\nrc=0\n",
        "",
        0,
    ),
    (
        "printf '1.5.5K\\n1K\\n2\\n1.6\\n1.4K\\n' | sort -s -k1,"
        "1h; echo rc=$?",
        "1.5.5K\n1.6\n2\n1K\n1.4K\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'x 1.5.5K\\nx 1K\\nx 2\\nx 1.6\\n' | sort -k2h; echo rc=$?",
        "x 1.5.5K\nx 1.6\nx 2\nx 1K\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a: z\\nb:y\\n' | sort -t: -k2b; echo rc=$?",
        "b:y\na: z\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a: z\\nb:y\\n' | sort -t: -k2; echo rc=$?",
        "a: z\nb:y\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a: z\\nb:y\\n' | sort -t: -b -k2; echo rc=$?",
        "b:y\na: z\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a: z\\nb:y\\n' | sort -t: -k2b,2; echo rc=$?",
        "b:y\na: z\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a: z\\nb:y\\n' | sort -t: -k2,2b; echo rc=$?",
        "a: z\nb:y\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a:  zx\\nb: y\\n' | sort -t: -k2.2b; echo rc=$?",
        "b: y\na:  zx\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a:  zx\\nb: y\\n' | sort -t: -k2.2; echo rc=$?",
        "a:  zx\nb: y\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a: zx:q\\nb: zw:q\\n' | sort -t: -k2,2.2b; echo rc=$?",
        "b: zw:q\na: zx:q\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a: zx:q\\nb: zw:q\\n' | sort -t: -k2,2.3b; echo rc=$?",
        "b: zw:q\na: zx:q\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a: zx:q\\nb: zw:q\\n' | sort -t: -k2,2.3; echo rc=$?",
        "b: zw:q\na: zx:q\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a:\\t z\\nb:y\\n' | sort -t: -k2b; echo rc=$?",
        "b:y\na:\t z\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a:  :c\\nb: :a\\n' | sort -t: -k2b; echo rc=$?",
        "b: :a\na:  :c\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a:  :c\\nb: :a\\n' | sort -t: -k2b,2; echo rc=$?",
        "a:  :c\nb: :a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a:  :c\\nb: :a\\n' | sort --debug -t: -k2b,2; echo rc=$?",
        "a:  :c\n"
        "    ^ no match for key\n"
        "______\n"
        "b: :a\n"
        "   ^ no match for key\n"
        "_____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a  b\\nc  a\\n' | sort -t' ' -k2b; echo rc=$?",
        "c  a\na  b\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a  b\\nc  a\\n' | sort --debug -t' ' -k2b; echo rc=$?",
        "c  a\n   _\n____\na  b\n   _\n____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a  b\\nc  a\\n' | sort --debug -t' ' -k2b,2; echo rc=$?",
        "a  b\n"
        "   ^ no match for key\n"
        "____\n"
        "c  a\n"
        "   ^ no match for key\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a  b\\nc  a\\n' | sort --debug -t' ' -k2,2; echo rc=$?",
        "a  b\n"
        "  ^ no match for key\n"
        "____\n"
        "c  a\n"
        "  ^ no match for key\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a  b\\nc  a\\n' | sort --debug -t' ' -k2,2b; echo rc=$?",
        "a  b\n"
        "  ^ no match for key\n"
        "____\n"
        "c  a\n"
        "  ^ no match for key\n"
        "____\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a  b x\\nc  a y\\n' | sort --debug -t' ' -k2b,3; echo rc=$?",
        "c  a y\n   _\n______\na  b x\n   _\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a  b x\\nc  a y\\n' | sort --debug -t' ' -k2"
        ",3.1b; echo rc=$?",
        "c  a y\n  __\n______\na  b x\n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a  b x\\nc  a y\\n' | sort --debug -t' ' -k2,3.1; echo rc=$?",
        "c  a y\n  __\n______\na  b x\n  __\n______\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf ' a:b\\nc:a\\n' | sort --debug -t: -k1b; echo rc=$?",
        " a:b\n ___\n____\nc:a\n___\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf ' a:b\\nc:a\\n' | sort -t: -k1b; echo rc=$?",
        " a:b\nc:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf ' a:b\\nc:a\\n' | sort -t: -b; echo rc=$?",
        " a:b\nc:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf ' a:b\\nc:a\\n' | sort --debug -t: -b; echo rc=$?",
        " a:b\n ___\n____\nc:a\n___\n___\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'a:  10\\nb: 9\\n' | sort -t: -k2n; echo rc=$?",
        "b: 9\na:  10\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a:  10:x\\nb: 9:y\\n' | sort --debug -t: -k2,2n; echo rc=$?",
        "b: 9:y\n   _\n______\na:  10:x\n    __\n________\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'a:\\t10\\nb: 9\\n' | sort --debug -t: -k2bn; echo rc=$?",
        "b: 9\n   _\n____\na:>10\n   __\n_____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n",
        0,
    ),
    (
        "printf 'ab: cd:e\\nxy: z\\n' | sort --debug -t: -k2b; echo rc=$?",
        "ab: cd:e\n    ____\n________\nxy: z\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'ab: cd:e\\nxy: z\\n' | sort --debug -t: -k2b,2; echo rc=$?",
        "ab: cd:e\n    __\n________\nxy: z\n    _\n_____\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: "
        "-k2b,3b; echo rc=$?",
        "ab: cd: e\n"
        "    _____\n"
        "_________\n"
        "xy: z: f\n"
        "    ____\n"
        "________\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: "
        "-k2,3.2b; echo rc=$?",
        "ab: cd: e\n"
        "   ______\n"
        "_________\n"
        "xy: z: f\n"
        "   _____\n"
        "________\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: "
        "-k2,3.2; echo rc=$?",
        "ab: cd: e\n"
        "   ______\n"
        "_________\n"
        "xy: z: f\n"
        "   _____\n"
        "________\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: "
        "-k2.2b,3.1b; echo rc=$?",
        "xy: z: f\n"
        "     ___\n"
        "________\n"
        "ab: cd: e\n"
        "     ____\n"
        "_________\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'ab: cd: e\\nxy: z: f\\n' | sort --debug -t: "
        "-k3.1b,3.1b; echo rc=$?",
        "ab: cd: e\n"
        "        _\n"
        "_________\n"
        "xy: z: f\n"
        "       _\n"
        "________\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'ab: cd:\\nxy: z:   \\n' | sort --debug -t: -k3b; echo rc=$?",
        "ab: cd:\n"
        "       ^ no match for key\n"
        "_______\n"
        "xy: z:   \n"
        "         ^ no match for key\n"
        "_________\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'ab: cd:\\nxy: z:   \\n' | sort --debug -t: -"
        "k3b,3; echo rc=$?",
        "ab: cd:\n"
        "       ^ no match for key\n"
        "_______\n"
        "xy: z:   \n"
        "         ^ no match for key\n"
        "_________\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'ab: cd:\\nxy: z:   \\n' | sort --debug -t: -"
        "k3,3.2b; echo rc=$?",
        "ab: cd:\n"
        "       ^ no match for key\n"
        "_______\n"
        "xy: z:   \n"
        "      ___\n"
        "_________\n"
        "rc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort -R --random-source=/de"
        "v/null; echo rc=$?",
        "rc=2\n",
        "sort: '/dev/null': end of file\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | sort --sort=random --random-source=/dev/null; echo r"
        "c=$?",
        "rc=2\n",
        "sort: '/dev/null': end of file\n",
        0,
    ),
    (
        "seq 3 | sort --parallel=18446744073709551616 --parallel=1; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 3 | sort -m --parallel=18446744073709551616; echo rc=$?",
        "1\n2\n3\nrc=0\n",
        "",
        0,
    ),
    (
        "seq 3 | sort --batch-size=+4294967296; echo rc=$?",
        "rc=2\n",
        "sort: --batch-size argument '+4294967296' too large\n"
        "sort: maximum --batch-size argument with current rlimit is 1048573\n",
        0,
    ),
    (
        "sort --debug --files0-from=nope -o out; echo rc=$?",
        "rc=2\n",
        "sort: open failed: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\n' | sort --debug -b -k1b,1b; echo rc=$?",
        "a\n_\n_\nrc=0\n",
        "sort: text ordering performed using simple byte comparison\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' > f; printf 'f\\0' > list; LC_"
        "ALL=C.UTF-8 sort --debug --files0-from=list; echo rc=$?",
        "a 10\n____\nb 2\n___\nrc=0\n",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' > f; printf 'f\\0' > list; sor"
        "t --debug -k2n --files0-from=list 2>&1; echo rc=$?",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use '.' as a decimal point in this locale\n"
        "b 2\n"
        "  _\n"
        "___\n"
        "a 10\n"
        "  __\n"
        "____\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -k2n 2>&1 >/dev/null; echo rc=$?",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' | LC_ALL=C.UTF-8 sort --debug"
        " -k2n 2>/dev/null; echo rc=$?",
        "b 2\n  _\n___\na 10\n  __\n____\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\na 10\\n' > f; printf 'c 1\\n' > g; LANG"
        "=C.UTF-8 sort --debug -m -k2,2n f g 2>&1; echo rc=$?",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n"
        "c 1\n"
        "  _\n"
        "___\n"
        "b 2\n"
        "  _\n"
        "___\n"
        "a 10\n"
        "  __\n"
        "____\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'b 2\\nb 2\\na 10\\n' | LC_CTYPE=C.UTF-8 sort "
        "--debug -u -k1,1 2>&1; echo rc=$?",
        "sort: text ordering performed using simple byte comparison\n"
        "sort: leading blanks are significant in key 1; con"
        "sider also specifying 'b'\n"
        "a 10\n"
        "_\n"
        "b 2\n"
        "_\n"
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf '' | LC_ALL=C.UTF-8 sort --debug -k2n 2>&1; echo rc=$?",
        "sort: text ordering performed using ‘C.UTF-8’ sorting rules\n"
        "sort: key 1 is numeric and spans multiple fields\n"
        "sort: numbers use ‘.’ as a decimal point in this locale\n"
        "rc=0\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_DEBUG)
async def test_sort_debug_marks_keys_and_warns_as_sort_does(
    line, stdout, stderr, status
):
    """Outputs from sort 9.7 (debian:stable-slim)."""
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
