import pytest

from mirage.commands.builtin.generic.program import (
    prepare_program,
    program_file_refusal,
    read_program_file,
)
from mirage.commands.spec.flag_view import FlagBag, flag_occurrences
from mirage.io.types import IOResult, materialize
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


def _typed(raw: str) -> PathSpec:
    virtual = raw if raw.startswith("/") else "/" + raw
    return PathSpec(
        virtual=virtual,
        directory="/",
        vfs_path="",
        resolved=True,
        raw_path=raw,
    )


async def _no_dispatch(op, path):
    raise AssertionError(f"stdin only, but {op} {path} was dispatched")


@pytest.mark.asyncio
async def test_rg_pattern_file_from_stdin_lowers_to_regexp():
    texts, flags, rest, error = await prepare_program(
        "rg",
        ["/in"],
        {"file": [_typed("-")], "regexp": ["c"]},
        b"a\nb\n",
        _no_dispatch,
    )
    assert error is None
    assert (texts, flags) == (["/in"], {"file": [], "regexp": ["a", "b", "c"]})
    assert await materialize(rest) == b""


@pytest.mark.asyncio
async def test_a_grep_pattern_keeps_where_it_is_from():
    # Each line of an -e value is a pattern too, so it takes a place.
    _, flags, _, _ = await prepare_program(
        "grep",
        ["/in"],
        {"file": [_typed("-")], "regexp": ["c\nd"]},
        b"a\nb\n",
        _no_dispatch,
    )
    assert flags == {
        "file": ["-:1", "-:2", "", ""],
        "regexp": ["a", "b", "c\nd"],
    }


@pytest.mark.asyncio
async def test_grep_exclude_from_trims_trailing_ascii_whitespace():
    _, flags, _, error = await prepare_program(
        "grep",
        ["/in"],
        {"exclude_from": [_typed("-")]},
        "*.log \t\v\f\r\n \t\n\tkeep\u00a0\n".encode(),
        _no_dispatch,
    )
    assert error is None
    assert flags["exclude_from"] == ["*.log", "\tkeep\u00a0"]


@pytest.mark.asyncio
async def test_grep_exclude_from_spreads_each_list_where_it_was_typed():
    bag = FlagBag(
        {
            "exclude_from": [_typed("-"), _typed("-")],
            "include": ["a"],
            "devices": "read",
        }
    )
    bag.occurrences = [
        ("devices", "skip"),
        ("exclude_from", "-"),
        ("include", "a"),
        ("exclude_from", "-"),
        ("devices", "read"),
    ]
    _, flags, rest, error = await prepare_program(
        "grep", ["foo"], bag, b"a\n\nb\n", _no_dispatch
    )
    assert error is None
    assert await materialize(rest) == b""
    assert flags["exclude_from"] == ["a", "b"]
    assert flag_occurrences(flags) == [
        ("devices", "skip"),
        ("exclude_from", "a"),
        ("exclude_from", "b"),
        ("include", "a"),
        ("devices", "read"),
    ]
    assert bag.occurrences[1] == ("exclude_from", "-")


@pytest.mark.asyncio
async def test_grep_exclude_from_reads_a_long_run_of_tabs():
    _, flags, _, _ = await prepare_program(
        "grep",
        ["/in"],
        {"exclude_from": [_typed("-")]},
        b"\t" * 200_000 + b"x",
        _no_dispatch,
    )
    assert len(flags["exclude_from"][0]) == 200_001


@pytest.mark.asyncio
@pytest.mark.parametrize("name,data", [("sed", b""), ("grep", None)])
async def test_a_directory_program_file_is_read_as_the_command_reads_it(
    name, data
):
    # sed 4.9 reads a directory as an empty script; everyone else fails
    # its read, which the stat tells from a keyed store's plain miss.

    async def dispatch(op, path, **kwargs):
        assert op == "stat", f"{op} {path.virtual} was dispatched"
        return FileStat(name="dir", type=FileType.DIRECTORY), IOResult()

    if data is None:
        with pytest.raises(IsADirectoryError):
            await read_program_file(name, _typed("dir"), dispatch)
    else:
        assert await read_program_file(name, _typed("dir"), dispatch) == data


def test_a_program_file_refusal_without_a_posix_phrase_names_the_error():
    line, code = program_file_refusal(
        "sed", _typed("p.sed"), OSError("backend exploded")
    )
    assert (line, code) == (
        "sed: couldn't open file p.sed: backend exploded\n",
        4,
    )


GNU_PROGRAM = [
    (
        "printf 'a\\n' > f; mkdir d; grep -f d f; echo rc=$?",
        "rc=2\n",
        "grep: d: Is a directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; grep -f '' f; echo rc=$?; "
        "rg -f '' f; echo rc=$?; sed -f '' f; echo rc=$?",
        "rc=2\nrc=2\nrc=4\n",
        "grep: : No such file or directory\n"
        "rg: : No such file or directory (os error 2)\n"
        "sed: couldn't open file : No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; grep -f nope f; echo rc=$?",
        "rc=2\n",
        "grep: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'a\\n' > p; grep -f p f",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf '' > p; grep -f p f; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'a\\n' | grep -f - f",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'a\\n' | grep -f - -; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; "
        "printf 'a\\n' > p; "
        "printf 'b\\n' > q; "
        "grep -f p -f q f",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; printf 'a\\n' > p; grep -f p -e b f",
        "a\nb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; mkdir d; rg -f d f; echo rc=$?",
        "rc=2\n",
        "rg: d:Is a directory (os error 21)\n",
        0,
    ),
    (
        "printf 'a\\n' > f; rg -f nope f; echo rc=$?",
        "rc=2\n",
        "rg: nope: No such file or directory (os error 2)\n",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'a\\n' > p; rg -f p f",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'a\\n' | rg -f - f",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'a\\n' | rg -f - -; echo rc=$?",
        "rc=2\n",
        "rg: error: attempted to read patterns from stdin while also searching stdin\n",
        0,
    ),
    (
        "printf 'a\\n' > f; gzip f; zgrep -f nope f.gz; echo rc=$?",
        "rc=2\n",
        "cat: nope: No such file or directory\n",
        0,
    ),
    (
        "printf 'a\\n' > f; gzip f; printf 'a\\n' > p; zgrep -f p f.gz",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; awk -f nope f; echo rc=$?",
        "rc=2\n",
        'awk: cannot open "nope" (No such file or directory)\n',
        0,
    ),
    (
        "printf 'a\\n' > f; mkdir d; awk -f d f; echo rc=$?",
        "rc=2\n",
        "awk: read error (Is a directory)\n",
        0,
    ),
    (
        "printf 'a\\n' > f; printf '{print \"x\" $0}\\n' > p; awk -f p f",
        "xa\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf '{print \"x\" $0}\\n' | awk -f - f",
        "xa\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 's/a/b/\\n' | sed -f - f",
        "b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 's/a/b/\\n' | sed -f - -; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf a > f; realpath; echo rc=$?",
        "rc=1\n",
        "realpath: missing operand\n"
        "Try 'realpath --help' for more information.\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_PROGRAM)
async def test_program_files_answer_as_the_reference_tools_do(
    line, stdout, stderr, status
):
    # Outputs from grep 3.11, ripgrep 14.1.1, gzip 1.13, awk and sed 4.9
    # (debian:stable-slim), each line in a fresh directory.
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
