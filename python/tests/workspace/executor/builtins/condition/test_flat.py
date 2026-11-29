from typing import cast

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.types import PathSpec
from mirage.workspace.executor.builtins.condition import (
    CondContext,
    CondError,
    eval_flat,
)
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.session import SessionState


class _StubNamespace:
    """Namespace stand-in with no symlinks."""

    def symlink_targets(self) -> dict[str, str]:
        return {}

    def is_link(self, path: str) -> bool:
        return False


class _StubSession:
    """Session stand-in exposing only what the evaluator touches."""

    cwd = "/data"


def _ctx() -> CondContext:
    return CondContext(
        dispatch=None,
        namespace=cast(Namespace, _StubNamespace()),
        session=cast(SessionState, _StubSession()),
        name="test",
    )


@pytest.mark.asyncio
async def test_flat_arity_zero_one_two():
    assert await eval_flat(_ctx(), []) is False
    assert await eval_flat(_ctx(), ["x"]) is True
    assert await eval_flat(_ctx(), [""]) is False
    assert await eval_flat(_ctx(), ["-z", ""]) is True
    assert await eval_flat(_ctx(), ["-n", "abc"]) is True
    assert await eval_flat(_ctx(), ["!", ""]) is True


@pytest.mark.asyncio
async def test_flat_binary_string_and_integer_operators():
    assert await eval_flat(_ctx(), ["a", "=", "a"]) is True
    assert await eval_flat(_ctx(), ["a", "!=", "b"]) is True
    assert await eval_flat(_ctx(), ["3", "-lt", "10"]) is True
    assert await eval_flat(_ctx(), ["10", "-le", "3"]) is False
    assert await eval_flat(_ctx(), ["!", "a", "=", "b"]) is True


@pytest.mark.asyncio
async def test_string_operators_read_a_path_word_as_typed():
    # bash compares the words, not the files: `[ ./a.txt = a.txt ]` is
    # false though both name /data/a.txt, and a glob's match compares by
    # the name it expanded to. Only a file operator reads the path.
    typed = PathSpec.from_str_path("./a.txt", cwd="/data")
    assert typed.virtual == "/data/a.txt"
    assert await eval_flat(_ctx(), [typed, "=", "./a.txt"]) is True
    assert await eval_flat(_ctx(), [typed, "=", "/data/a.txt"]) is False
    assert await eval_flat(_ctx(), [typed, "!=", "a.txt"]) is True
    assert await eval_flat(_ctx(), ["./b.txt", ">", typed]) is True
    assert await eval_flat(_ctx(), ["-n", typed]) is True
    assert await eval_flat(_ctx(), [typed]) is True


@pytest.mark.asyncio
async def test_flat_and_or_and_parentheses():
    assert await eval_flat(_ctx(), ["a", "-a", ""]) is False
    assert await eval_flat(_ctx(), ["", "-o", "b"]) is True
    assert await eval_flat(_ctx(), ["(", "a", "=", "a", ")"]) is True


@pytest.mark.asyncio
async def test_flat_reads_a_long_chain_in_a_loop():
    # test reads -a and -o chains in a loop, so a chain's length costs
    # no stack: 3000 terms read and evaluate as 3 do.
    assert await eval_flat(_ctx(), ["x"] + ["-a", "x"] * 2999) is True
    assert await eval_flat(_ctx(), ["x"] + ["-o", ""] * 2999) is True
    assert (
        await eval_flat(_ctx(), ["x"] + ["-a", "x"] * 2998 + ["-a", ""])
        is False
    )


@pytest.mark.asyncio
async def test_flat_reports_a_bad_integer_as_an_error():
    with pytest.raises(CondError):
        await eval_flat(_ctx(), ["x", "-eq", "1"])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        ("[ d/b.txt -nt d/a.txt ]", 0),
        ("[ d/a.txt -nt d/b.txt ]", 1),
        ("[ d/a.txt -ot d/b.txt ]", 0),
        ("[ d/a.txt -ef d/a.txt ]", 0),
        ("[ d/a.txt -ef d/b.txt ]", 1),
        ("[ d/a.txt -nt nope ]", 0),
        ("[ nope -nt d/a.txt ]", 1),
        ("[ nope -ot d/a.txt ]", 0),
        ("[ d/a.txt -ot nope ]", 1),
        ("[ nope -ef nope ]", 1),
        ("[ nope -nt nope ]", 1),
        ("[ l -ef d/a.txt ]", 0),
        ("[ l -nt d/a.txt ]", 1),
        ("[ d -ef d/ ]", 0),
        ("[ ./d/a.txt -ef d/a.txt ]", 0),
        ("[[ d/b.txt -nt d/a.txt ]]", 0),
        ("test d/a.txt -nt d/a.txt", 1),
        ('[ "" -nt d/a.txt ]', 1),
        ('[ d/a.txt -nt "" ]', 0),
        ("[ d/a.txt -ef /w/l ]", 0),
    ],
)
async def test_file_pair_operators_match_bash(line, expected):
    # Pinned against GNU bash 5.2: a missing right side makes -nt true,
    # a missing left side makes -ot true, -ef follows symlinks.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell(
        "mkdir -p /w/d; printf a > /w/d/a.txt; "
        "touch -d '2020-01-01 00:00:00' /w/d/a.txt; "
        "printf bb > /w/d/b.txt; ln -s d/a.txt /w/l; cd /w"
    )
    io = await ws.shell(line)
    assert io.exit_code == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        ("[ /w/d/a.txt = ./d/a.txt ]", 1),
        ("[ d/a.txt = ./d/a.txt ]", 1),
        ("[ d/a.txt != ./d/a.txt ]", 0),
        ("[ d/a.txt = d/a.txt ]", 0),
        ("[ d/a.tx? = d/a.txt ]", 0),
        ("[ d/a.txt = d/a.tx? ]", 0),
        ("[ '*.nope' = *.nope ]", 0),
        ("[ 'd/*.nope' = d/*.nope ]", 0),
        ("test d/a.txt = d/a.txt -a /w/d/a.txt != d/a.txt", 0),
        ("[ d/b.txt \\> d/a.txt ]", 0),
        ("[ ./d/a.txt \\< d/a.txt ]", 0),
        ("[ -z d/*.nope ]", 1),
        ("[ d/a.txt -ef ./d/a.txt ]", 0),
        ("[ d/*.txt = d/a.txt ]", 2),
    ],
)
async def test_string_operators_match_bash(line, expected):
    # Pinned against GNU bash 5.2: a string operator compares the words,
    # so two spellings of one file differ, a glob's match compares by the
    # name it expanded to and an unmatched glob by the word as typed;
    # -ef still reads the files, and two matches are too many arguments.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell(
        "mkdir -p /w/d; printf a > /w/d/a.txt; printf bb > /w/d/b.txt; cd /w"
    )
    io = await ws.shell(line)
    assert io.exit_code == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "code", "err"),
    [
        ("[ ' 10 ' -eq 10 ]", 0, ""),
        ("[ $'\\n10\\t' -eq 10 ]", 0, ""),
        ("[ +010 -eq 10 ]", 0, ""),
        ("[ -9223372036854775808 -lt 9223372036854775807 ]", 0, ""),
        (
            "[ 1_0 -eq 10 ]",
            2,
            "bash: line 1: [: 1_0: integer expression expected\n",
        ),
        (
            "[ $'10\\n' -eq 10 ]",
            2,
            "bash: line 1: [: 10\n: integer expression expected\n",
        ),
        (
            "[ 0x10 -eq 16 ]",
            2,
            "bash: line 1: [: 0x10: integer expression expected\n",
        ),
        (
            "[ 9223372036854775808 -eq 0 ]",
            2,
            "bash: line 1: [: 9223372036854775808: "
            "integer expression expected\n",
        ),
        (
            "[ [0-9]* -eq 10 ]",
            2,
            "bash: line 1: [: 1_0: integer expression expected\n",
        ),
        (
            "test 10 -ge [0-9]_0",
            2,
            "bash: line 1: test: 1_0: integer expression expected\n",
        ),
        ("z=$(printf '%05000d' 10); [ \"-$z\" -eq -10 ]", 0, ""),
        (
            "z=$(printf '%05000d' 0); [ \"${z}x\" -eq 0 ] 2>/dev/null",
            2,
            "",
        ),
        (
            "n=$(printf '9%.0s' $(seq 5000)); [ \"$n\" -eq 0 ] 2>/dev/null",
            2,
            "",
        ),
    ],
)
async def test_integer_operands_match_bash(line, code, err):
    # Pinned against GNU bash 5.2 beside a file named `1_0`: an integer
    # is decimal digits with a sign perhaps, any whitespace ahead of it
    # and only spaces or tabs after, within 64 bits. A glob's match is
    # read by the same rule, so the name `1_0` is no integer. Leading
    # zeros are free, so 5000 digits that come to 10 are an integer and
    # 5000 nines are not.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /w; cd /w; printf x > 1_0")
    io = await ws.shell(line)
    assert (io.exit_code, await io.stderr_str()) == (code, err)


@pytest.mark.asyncio
async def test_equal_mtimes_are_neither_newer_nor_older():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /w; touch -d '2020-01-01 00:00:00' /w/a /w/b")
    assert (await ws.shell("[ /w/a -nt /w/b ]")).exit_code == 1
    assert (await ws.shell("[ /w/a -ot /w/b ]")).exit_code == 1


@pytest.mark.asyncio
async def test_flat_reaches_a_term_before_a_grammar_error_after_it():
    with pytest.raises(CondError, match="x: integer expression expected"):
        await eval_flat(_ctx(), ["1", "-eq", "x", "-a"])
