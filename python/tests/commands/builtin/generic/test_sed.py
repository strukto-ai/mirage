import errno
from collections.abc import AsyncGenerator, AsyncIterator

import pytest

import mirage.commands.builtin.generic.sed as sed_module
from mirage.commands.builtin.generic.sed import (
    _script_origins,
    facts,
    sed_generic,
)
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.types import Context
from mirage.io.types import materialize
from mirage.types import JsonValue, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.command.flags import parse_flags
from mirage.workspace.files import Files
from mirage.workspace.lookup.constants import line_stream
from tests.fixtures.fault_ram import FaultRAM


def _spec(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=(path).strip("/"),
        virtual=path,
        directory=path,
        resolved=True,
        raw_path=path,
    )


async def _resolved(paths: list[PathSpec]) -> list[PathSpec]:
    return paths


async def _no_read(path: PathSpec) -> AsyncIterator[bytes]:
    raise AssertionError(f"read {path.virtual}")
    yield b""


def _writes(flags: dict[str, FlagValue], texts: list[str]) -> bool:
    return facts(FlagView(flags, spec=SPECS["sed"]), texts).writes


def test_script_origins_name_the_script_files() -> None:
    argv = ["-n", "-e", "p", "-f", "s.sed", "-fx.sed", "--line-length", "5"]
    assert _script_origins(argv, 3) == [None, "s.sed", "x.sed"]
    assert _script_origins(argv, 2) is None
    assert _script_origins([], 1) is None


@pytest.mark.parametrize(
    "flags,texts,writes",
    [
        ({}, ["p"], False),
        ({}, ["w /o"], True),
        ({}, ["s/a/b/w /dev/stdout"], True),
        ({"expression": ["w /o", "k"]}, [], True),
        ({"expression": ["k", "w /o"]}, [], False),
        ({"in_place": True}, ["p"], True),
        ({}, [], False),
    ],
)
def test_sed_writes_when_its_script_names_a_w_file(
    flags: dict[str, FlagValue], texts: list[str], writes: bool
) -> None:
    assert _writes(flags, texts) is writes


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "script,separate,out",
    [
        ("p", False, b"one\ntwo\nthree\n"),
        ("n;p", True, b"two\n"),
        ("1,2p", False, b"one\ntwo\n"),
    ],
)
async def test_sed_reads_nothing_after_a_directory(
    script: str, separate: bool, out: bytes
) -> None:
    files = {"/f": b"one\ntwo\nthree\n", "/g": b"L1\nL2\n"}
    reads: list[str] = []

    async def read(path: PathSpec) -> AsyncIterator[bytes]:
        reads.append(path.virtual)
        if path.virtual == "/d":
            raise IsADirectoryError(errno.EISDIR, "Is a directory", "/d")
        yield files[path.virtual]

    ctx = Context(flags={"quiet": True, "separate": separate})
    output, io = await sed_generic(
        [_spec("/f"), _spec("/d"), _spec("/g")],
        [script],
        ctx,
        _resolved,
        read,
        False,
    )
    assert await materialize(output) == out
    assert io.exit_code == 4
    assert reads == ["/f", "/d"]


@pytest.mark.asyncio
async def test_repeated_stdin_operands_share_one_byte_cursor() -> None:
    output, io = await sed_generic(
        [_spec("-"), _spec("-")],
        [""],
        Context(stdin=b"x\n"),
        _resolved,
        _no_read,
        False,
    )
    assert await materialize(output) == b"x\n"
    assert io.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "script,code", [("w /data/saved", 0), ("w /data/saved\nq7", 7)]
)
async def test_reached_writes_and_status_survive_early_output_close(
    script: str, code: int
) -> None:
    ws = Workspace({"/data/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        data = b"".join(b"%d\n" % n for n in range(100_000))
        ctx = Context(stdin=data, vfs=Files(ws.dispatch, log_ops=False))
        output, io = await sed_generic(
            [], [script], ctx, _resolved, _no_read, True
        )
        assert isinstance(output, AsyncGenerator)
        first = await anext(output)
        await output.aclose()
        saved, _ = await ws.dispatch(
            "read", PathSpec.from_str_path("/data/saved")
        )
        assert first.startswith(b"0\n") and data.startswith(saved)
        assert len(first) <= len(saved) < len(data)
        assert io.exit_code == code
    finally:
        await ws.close()


def test_many_empty_scripts_are_not_retained_in_the_write_cache():
    sed_module._write_checks.clear()
    assert not _writes({"expression": [""] * 5000}, [])
    assert not sed_module._write_checks
    assert not _writes({"expression": ["# small"]}, [])
    assert len(sed_module._write_checks) == 1
    sed_module._write_checks.clear()


def test_sed_i(env):
    env.create_file("f.txt", b"hello world\n")
    env.run("sed -i s/hello/bye/ /data/f.txt")
    result = env.run("cat /data/f.txt")
    assert "bye" in result


def test_sed_e(env):
    data = b"hello world\n"
    result = env.run("sed -e s/hello/bye/", stdin=data)
    assert "bye" in result


def test_sed_f_multiple_commands(env):
    env.create_file("prog2.sed", b"s/hello/HI/\ns/world/EARTH/\n")
    env.create_file("inf2.txt", b"hello world\n")
    assert env.run("sed -f /data/prog2.sed /data/inf2.txt") == "HI EARTH\n"


GNU_SED = [
    (
        "printf 'a\\n' > f; sed --expression=s/a/b/ f",
        "b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --expression s/a/b/ f",
        "b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --expr=s/a/b/ f",
        "b\n",
        "",
        0,
    ),
    (
        "printf 's/a/b/\\n' > s; printf 'a\\n' > f; sed --file=s f",
        "b\n",
        "",
        0,
    ),
    (
        "printf 's/a/b/\\n' > s; printf 'a\\n' > f; sed --file s f",
        "b\n",
        "",
        0,
    ),
    (
        "printf 's/a/b/\\n' > s; printf 'a\\n' > f; sed -f s -e 's/b/c/' f",
        "c\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed -n -e p -- f",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed -f nope f; echo rc=$?",
        "rc=4\n",
        "sed: couldn't open file nope: No such file or directory\n",
        0,
    ),
    (
        "mkdir d; printf 'a\\n' > f; sed -f d f; echo rc=$?",
        "a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed -i s/a/b/ f; cat f",
        "b\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; printf 'a\\n' > g; sed -i s/a/b/ f g; cat f g",
        "b\nb\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed -i.bak s/a/b/ f; cat f f.bak",
        "b\na\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --in-place=.orig s/a/b/ f; cat f.orig",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed -i s/a/b/ nope; echo rc=$?",
        "rc=2\n",
        "sed: can't read nope: No such file or directory\n",
        0,
    ),
    (
        "mkdir d; sed -i s/a/b/ d; echo rc=$?",
        "rc=4\n",
        "sed: couldn't edit d: not a regular file\n",
        0,
    ),
    (
        "printf 'a\\n' > f; sed -s -n '$=' f f",
        "1\n1\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\n' > f; sed -z s/a/x/ f | od -c | head -2",
        "0000000   x  \\n   b  \\n\n0000004\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed -E 's/(a)/[\\1]/' f",
        "[a]\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed -r 's/(a)/[\\1]/' f",
        "[a]\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --regexp-extended 's/(a)/[\\1]/' f",
        "[a]\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --quiet p f",
        "a\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --posix p f",
        "a\na\n",
        "",
        0,
    ),
    (
        "printf 'aaa\\n' > f; sed -l 2 l f",
        "a\\\na\\\na$\naaa\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --debug p f | head -3",
        "SED PROGRAM:\n  p\nINPUT:   'f' line 1\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --sandbox 'w x' f; echo rc=$?",
        "rc=1\n",
        "sed: -e expression #1, char 1: e/r/w commands disabled in sandbox mode\n",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --separate p f f",
        "a\na\na\na\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed --null-data p f | od -c | head -1",
        "0000000   a  \\n  \\0   a  \\n\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed -u p f",
        "a\na\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > f; sed 's/a/b' f; echo rc=$?",
        "rc=1\n",
        "sed: -e expression #1, char 5: unterminated `s' command\n",
        0,
    ),
    (
        "printf 'a\\n' > a; mkdir d; sed -i p d a; echo rc=$?; cat a",
        "rc=4\na\n",
        "sed: couldn't edit d: not a regular file\n",
        0,
    ),
    (
        "printf 'a\\n' > a; mkdir d; sed -i p a d; echo rc=$?; cat a",
        "rc=4\na\na\n",
        "sed: couldn't edit d: not a regular file\n",
        0,
    ),
    (
        "printf 'a\\n' > a; mkdir d; sed -n p d a; echo rc=$?",
        "rc=4\n",
        "sed: read error on d: Is a directory\n",
        0,
    ),
    (
        "printf 'a\\n' > a; "
        "ln -s a l; "
        "sed -i p l; "
        "echo rc=$?; "
        "ls -l l | cut -c1; "
        "cat a",
        "rc=0\n-\na\n",
        "",
        0,
    ),
    (
        "printf 'a\\nb\\nc\\n' > a; printf 'e\\nf\\n' > b; sed --posix -s N "
        "a b; echo --; sed --posix N a b; echo --; sed --posix -s 'N;P;D' a b",
        "a\nb\ne\nf\n--\na\nb\nc\ne\n--\na\nb\ne\n",
        "",
        0,
    ),
    (
        "seq 9 | sed 3q; seq 9 > a; sed -n '2{p;q}' a; sed 1Q5 a; echo $?",
        "1\n2\n3\n2\n5\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_SED)
async def test_sed_answers_as_gnu_sed_does(line, stdout, stderr, status):
    # Outputs from GNU sed 4.9 (debian:stable-slim), each line in a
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


GNU_SED_REFUSALS = [
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; sed -i p f; echo rc=$?",
        "rc=2\n",
        "sed: can't read f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; sed -n p f g; echo rc=$?",
        "rc=2\n",
        "sed: can't read f: Permission denied\n"
        "sed: can't read g: No such file or directory\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; printf 'b\\n' > g; sed -n p f g; echo rc=$?",
        "b\nrc=2\n",
        "sed: can't read f: Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_SED_REFUSALS
)
async def test_sed_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU sed 4.9 (debian:stable-slim) run as an unprivileged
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
    "words",
    [
        ["s/1/x/"],
        ["-n", "-e", "p", "-e", "s/a/b/"],
        ["-E", "-z", "s/(a)/\\1/"],
        ["--posix", "-s", "-l", "5", "l"],
    ],
)
async def test_a_filter_stream_is_what_sed_opens_on_its_standard_input(
    monkeypatch: pytest.MonkeyPatch, words: list[str]
) -> None:
    # A loop's walker runs the stream the handler would open, read off
    # the same parse, so the two never drift apart.
    env = {"LC_ALL": "C.UTF-8"}
    opened: list[tuple[str, JsonValue]] = []
    monkeypatch.setattr(
        sed_module,
        "hosted_stream",
        lambda kind, config, host, io: opened.append((kind, config)),
    )
    parsed = parse_flags(list(words), SPECS["sed"], "sed", "/w", env)
    ctx = Context(
        flags=parsed.flag_kwargs, argv=words, env=env, cwd=_spec("/w")
    )
    await sed_generic(parsed.paths, parsed.texts, ctx, None, _no_read, True)
    stream = line_stream("sed", words, "/w", env)
    assert stream is not None and stream.requests
    assert [(stream.kind, dict(stream.config))] == opened


@pytest.mark.parametrize(
    "words",
    [["p", "f"], ["-i", "p"], ["-e", "p", "f"], ["-f", "s.sed"], []],
)
def test_a_sed_line_that_reads_or_edits_a_file_runs_as_no_filter_stream(
    words: list[str],
) -> None:
    assert line_stream("sed", words, "/", {}) is None
