from collections.abc import AsyncIterator

import pytest

from mirage import MountMode, Workspace
from mirage.commands.builtin.generic.uniq import (
    uniq_flags,
    uniq_generic,
)
from mirage.commands.spec.types import FlagValue
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import ByteSource, IOResult
from mirage.types import JsonValue, PathSpec
from mirage.vfs.ram import RAMVFS
from tests.fixtures.fault_ram import FaultRAM


def _unused_read_stream(_client, _path):
    raise AssertionError("read_stream should not be called for stdin input")


def _flags(flags: dict[str, FlagValue]) -> dict[str, JsonValue]:
    parsed = uniq_flags(flags)
    assert isinstance(parsed, dict)
    return parsed


def _refusal(flags: dict[str, FlagValue]) -> str:
    result = uniq_flags(flags)
    assert isinstance(result, IOResult)
    assert result.exit_code == 1
    assert isinstance(result.stderr, bytes)
    assert result.stderr.endswith(b"\n")
    return result.stderr[:-1].decode()


async def _collect(
    stdin: ByteSource | None, flags: dict[str, FlagValue] | None = None
) -> bytes:
    source, _io = await uniq_generic(
        _flags(flags or {}),
        [],
        read_stream=_unused_read_stream,
        stdin=stdin,
    )
    chunks = [chunk async for chunk in source]
    return b"".join(chunks)


@pytest.mark.asyncio
async def test_skip_fields_unset_matches_zero():
    data = b"a one\nb one\n"
    unset = await _collect(data)
    zero = await _collect(data, {"skip_fields": "0"})
    assert unset == zero == b"a one\nb one\n"


@pytest.mark.asyncio
async def test_check_chars_unset_compares_full_line():
    data = b"abcAAA\nabcBBB\n"
    out = await _collect(data)
    assert out == b"abcAAA\nabcBBB\n"


@pytest.mark.asyncio
async def test_keeps_non_adjacent_dupes():
    """Real uniq only collapses adjacent duplicates."""
    assert await _collect(b"a\nb\na\n") == b"a\nb\na\n"


ARGUMENT_OPTIONS = [
    ("all_repeated", "--all-repeated"),
    ("group", "--group"),
]


# Both of uniq's word-choice refusals name the refused word quoted, so a
# byte outside 0x20-0x7e comes back escaped. Rows measured
# against GNU coreutils 9.4 under `LC_ALL=C` with a raw `bytes` argv
# (`uniq --all-repeated=<w>`, `uniq --group=<w>`). Mirrored in
# uniq.test.ts.
@pytest.mark.parametrize(
    "value,escaped", [("xé", r"x\303\251"), ("x\\", r"x\\")]
)
@pytest.mark.parametrize("dest,option", ARGUMENT_OPTIONS)
def test_an_argument_refusal_quotes_the_word(dest, option, value, escaped):
    message = _refusal({dest: value})
    assert message.startswith(
        f"uniq: invalid argument '{escaped}' for '{option}'\n"
    )


# Measured, coreutils 9.4: both refusals append gnulib's candidate list
# and the Try-help line, in GNU's own declaration order -- `--group`
# lists `prepend append separate both`, not the accepted-set order that
# starts at its `separate` default.
@pytest.mark.parametrize(
    "dest,option,candidates",
    [
        ("all_repeated", "--all-repeated", ["none", "prepend", "separate"]),
        ("group", "--group", ["prepend", "append", "separate", "both"]),
    ],
)
def test_an_argument_refusal_carries_gnus_candidate_block(
    dest, option, candidates
):
    message = _refusal({dest: "x"})
    listed = "".join(f"  - '{word}'\n" for word in candidates)
    assert message == (
        f"uniq: invalid argument 'x' for '{option}'\n"
        f"Valid arguments are:\n{listed}"
        "Try 'uniq --help' for more information."
    )


def test_an_empty_argument_is_ambiguous():
    """`uniq --group=` is `ambiguous argument ''`."""
    message = _refusal({"group": ""})
    assert message.startswith("uniq: ambiguous argument '' for '--group'\n")


@pytest.mark.parametrize("value", ["-1", "1é"])
def test_a_count_refusal_names_the_value_raw(value):
    """GNU words it `uniq: <w>: invalid number of fields to skip`, the
    bytes as typed, never through quote(): `uniq -f 1é` keeps both
    UTF-8 bytes intact.
    """
    refusal = uniq_flags({"skip_fields": value})
    assert isinstance(refusal, IOResult)
    assert (refusal.stderr, refusal.exit_code) == (
        f"uniq: {value}: invalid number of fields to skip\n".encode(),
        1,
    )


# Neither option's candidates share a prefix that spans two values, so
# `uniq --group=p` and `--all-repeated=n` both exit 0 (measured,
# coreutils 9.4).
def test_group_and_all_repeated_accept_an_unambiguous_prefix():
    assert _flags({"group": "p"})["group"] == "prepend"
    assert _flags({"all_repeated": "n"})["all_repeated"] == "none"


def test_group_still_refuses_an_unmatched_word():
    message = _refusal({"group": "pp"})
    assert message.startswith("uniq: invalid argument 'pp' for '--group'\n")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,data,expected",
    [
        ({}, b"a\n", b"a\n"),
        ({"count": True}, b"a\na\nb\n", b"      2 a\n"),
        ({"repeated": True}, b"a\na\n", b"a\n"),
        ({"unique": True}, b"a\nb\n", b"a\n"),
        ({"D": True}, b"a\na\n", b"a\na\n"),
        ({"group": "prepend"}, b"a\n", b"\na\n"),
        ({"all_repeated": "prepend"}, b"a\na\n", b"\na\na\n"),
        ({"zero_terminated": True}, b"a\0", b"a\0"),
    ],
)
async def test_uniq_emits_before_reading_the_tail_and_closes(
    flags, data, expected
):
    closed = False

    async def source():
        nonlocal closed
        try:
            yield data
            raise AssertionError("uniq fetched the tail")
        finally:
            closed = True

    output, _ = await uniq_generic(
        _flags(flags), [], read_stream=_unused_read_stream, stdin=source()
    )
    try:
        assert await anext(output) == expected
    finally:
        await output.aclose()
    assert closed


async def _one_byte_chunks(data: bytes) -> AsyncIterator[bytes]:
    for byte in data:
        yield bytes([byte])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "flags,expected",
    [
        ({"ignore_case": True}, b"A\nb\nC\n"),
        (
            {"ignore_case": True, "group": True, "count": 0},
            b"A\na\nA\n\nb\n\nC\nc\n",
        ),
        (
            {"ignore_case": True, "count": True},
            b"      3 A\n      1 b\n      2 C\n",
        ),
        (
            {"ignore_case": True, "all_repeated": "separate"},
            b"A\na\nA\n\nC\nc\n",
        ),
        (
            {"ignore_case": True, "group": "both"},
            b"\nA\na\nA\n\nb\n\nC\nc\n\n",
        ),
    ],
)
async def test_uniq_groups_survive_one_byte_chunks(flags, expected):
    source = _one_byte_chunks(b"A\na\nA\nb\nC\nc")
    assert await _collect(source, flags=flags) == expected


@pytest.mark.asyncio
async def test_output_operand_spills_past_the_default_memory_budget():
    chunk = b"a" * 8191 + b"\n" + b"b" * 8191 + b"\n"
    source_done = False
    written = 0

    async def read(path):
        nonlocal source_done
        for _ in range(2176):
            yield chunk
        source_done = True

    async def write(path, source):
        nonlocal written
        assert source_done
        assert not isinstance(source, bytes)
        async for part in source:
            written += len(part)

    async def run():
        path = PathSpec.from_str_path("/same")
        out, io = await uniq_generic(
            _flags({}), [path, path], read_stream=read, write_bytes=write
        )
        assert out == b""
        assert io.exit_code == 0

    await run_with_memory(MemoryBudget(32 << 20, lambda: 0), run())
    assert written == 34 << 20


def test_uniq_w(env):
    data = b"abc\nabd\nxyz\n"
    assert env.run("uniq -w 2", stdin=data) == "abc\nxyz\n"


GNU_UNIQ_REFUSALS = [
    (
        [
            ("write", "/d/o", "EACCES"),
            ("create", "/d/o", "EACCES"),
        ],
        "mkdir d; printf 'b\\na\\n' > f; uniq f d/o; echo rc=$?",
        "rc=1\n",
        "uniq: d/o: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_UNIQ_REFUSALS
)
async def test_uniq_refusals_answer_as_gnu_does(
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


# Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
# directory. GNU's option loop checks each count, method word and operand as
# it takes it and stops at the first word getopt refuses, so a bad one typed
# before that word is the one refused; typed after it, or valid, the word is.
GNU_UNIQ = [
    (
        "uniq --all-repeated=bogus --nope",
        "",
        "uniq: invalid argument 'bogus' for '--all-repeated'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'prepend'\n"
        "  - 'separate'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --all-repeated=bogus -D --nope",
        "",
        "uniq: invalid argument 'bogus' for '--all-repeated'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'prepend'\n"
        "  - 'separate'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group --nope",
        "",
        "uniq: unrecognized option '--nope'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group -c --nope",
        "",
        "uniq: unrecognized option '--nope'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group= --nope",
        "",
        "uniq: ambiguous argument '' for '--group'\n"
        "Valid arguments are:\n"
        "  - 'prepend'\n"
        "  - 'append'\n"
        "  - 'separate'\n"
        "  - 'both'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group=a --nope",
        "",
        "uniq: unrecognized option '--nope'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group=bogus --group=both",
        "",
        "uniq: invalid argument 'bogus' for '--group'\n"
        "Valid arguments are:\n"
        "  - 'prepend'\n"
        "  - 'append'\n"
        "  - 'separate'\n"
        "  - 'both'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group=bogus --group=both --nope",
        "",
        "uniq: invalid argument 'bogus' for '--group'\n"
        "Valid arguments are:\n"
        "  - 'prepend'\n"
        "  - 'append'\n"
        "  - 'separate'\n"
        "  - 'both'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group=bogus --nope",
        "",
        "uniq: invalid argument 'bogus' for '--group'\n"
        "Valid arguments are:\n"
        "  - 'prepend'\n"
        "  - 'append'\n"
        "  - 'separate'\n"
        "  - 'both'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group=bogus -f",
        "",
        "uniq: invalid argument 'bogus' for '--group'\n"
        "Valid arguments are:\n"
        "  - 'prepend'\n"
        "  - 'append'\n"
        "  - 'separate'\n"
        "  - 'both'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group=bogus -f x",
        "",
        "uniq: invalid argument 'bogus' for '--group'\n"
        "Valid arguments are:\n"
        "  - 'prepend'\n"
        "  - 'append'\n"
        "  - 'separate'\n"
        "  - 'both'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --group=both --nope",
        "",
        "uniq: unrecognized option '--nope'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq --nope --group=bogus",
        "",
        "uniq: unrecognized option '--nope'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq -D --all-repeated=bogus --nope",
        "",
        "uniq: invalid argument 'bogus' for '--all-repeated'\n"
        "Valid arguments are:\n"
        "  - 'none'\n"
        "  - 'prepend'\n"
        "  - 'separate'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq -c --group --nope",
        "",
        "uniq: unrecognized option '--nope'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq -f x --group=bogus",
        "",
        "uniq: x: invalid number of fields to skip\n",
        1,
    ),
    (
        "uniq -f x --nope",
        "",
        "uniq: x: invalid number of fields to skip\n",
        1,
    ),
    (
        "uniq -s x --nope",
        "",
        "uniq: x: invalid number of bytes to skip\n",
        1,
    ),
    (
        "uniq -w x --nope",
        "",
        "uniq: x: invalid number of bytes to compare\n",
        1,
    ),
    (
        "uniq a b c --nope",
        "",
        "uniq: extra operand 'c'\nTry 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq a b c -f x",
        "",
        "uniq: extra operand 'c'\nTry 'uniq --help' for more information.\n",
        1,
    ),
    (
        "touch g1 g2 g3; uniq g* --nope",
        "",
        "uniq: extra operand 'g3'\nTry 'uniq --help' for more information.\n",
        1,
    ),
    (
        "touch g1 g2; uniq g* --nope",
        "",
        "uniq: unrecognized option '--nope'\n"
        "Try 'uniq --help' for more information.\n",
        1,
    ),
    (
        "uniq a b '' --nope",
        "",
        "uniq: extra operand ''\nTry 'uniq --help' for more information.\n",
        1,
    ),
    (
        "printf 'élan\\nÉlan\\nelan\\n' | LC_ALL=C.UTF-8 uniq -s 1",
        "élan\n",
        "",
        0,
    ),
    (
        "printf 'éa\\néb\\n' | LC_ALL=C.UTF-8 uniq -w 2",
        "éa\néb\n",
        "",
        0,
    ),
    (
        "printf 'abé\\nabè\\n' | LC_ALL=C.UTF-8 uniq -w 3",
        "abé\n",
        "",
        0,
    ),
    (
        "printf 'éa\\néb\\n' | uniq -w 2",
        "éa\n",
        "",
        0,
    ),
    (
        "printf 'x\\343\\200\\200a\\ny\\343\\200\\200b\\n' | LC_ALL=C.UTF-8 "
        "uniq -f 1",
        "x　a\ny　b\n",
        "",
        0,
    ),
    (
        "printf 'a\\na\\nb\\nc\\nc\\n' | uniq -D --all-repeated=prepend",
        "\na\na\n\nc\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\na\\nb\\nc\\nc\\n' | uniq --all-repeated=prepend -D",
        "a\na\nc\nc\n",
        "",
        0,
    ),
    (
        "printf 'a\\na\\nb\\n' | uniq --group=prepend --group",
        "a\na\n\nb\n",
        "",
        0,
    ),
    (
        "printf 'a\\na\\nb\\nc\\nc\\nc\\n' | uniq -D -u",
        "a\nc\nc\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_UNIQ)
async def test_uniq_answers_as_gnu_coreutils_does(
    line, stdout, stderr, status
):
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
async def test_an_integer_count_reaches_the_engine_as_its_digits():
    """A caller's flags may hold a count as an integer, which uniq's
    engine reads as the digits a line would have typed: one field skipped
    leaves `a k` and `b k` the same line."""
    assert _flags({"skip_fields": 1})["skip_fields"] == 1
    assert await _collect(b"a k\nb k\n", {"skip_fields": 1}) == b"a k\n"
