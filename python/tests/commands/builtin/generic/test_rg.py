import asyncio
import errno
import os
import re

import pytest

from mirage.commands.builtin.generic.rg import (
    parse_flags,
    rg_generic,
)
from mirage.commands.builtin.grep_pushdown import SearchBinding, SearchInputs
from mirage.commands.builtin.types import FolderRefused, RgFlags
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.io.stream import OutputStream
from mirage.rs.stream import OpenStream
from mirage.types import Limit, MountMode, PathSpec, WalkErrno
from mirage.vfs.machine.config import MachineVFSConfig
from mirage.vfs.machine.machine import MachineVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.answers import memory_tree as _make_backend
from tests.fixtures.fault_ram import FaultRAM
from tests.fixtures.machine import ScriptedMachine
from tests.fixtures.machine_files import FakeFiles


def _spec(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=(path).strip("/"), virtual=path, directory=path, resolved=True
    )


async def _drain_async(stdout):
    if stdout is None:
        return b""
    if isinstance(stdout, bytes):
        return stdout
    chunks = [chunk async for chunk in stdout]
    return b"".join(chunks)


@pytest.mark.asyncio
async def test_rg_count_stdin_zero_exits_1_without_output():
    readdir, stat, rb, rs = _make_backend({})
    output, io = await rg_generic(
        [],
        ["foo"],
        Context(flags={"count": True}),
        readdir=readdir,
        stat=stat,
        read=rs,
        stdin=b"bar\nbaz\n",
    )
    assert await _drain_async(output) == b""
    assert io.exit_code == 1


def _parsed(flags: dict) -> RgFlags:
    return parse_flags(FlagView(flags, spec=SPECS["rg"]))


@pytest.mark.parametrize(
    "flags, want",
    [
        (
            {"after_context": "2", "before_context": "1", "context": "4"},
            (False, 1, 2),
        ),
        ({"context": "1", "passthru": True}, (True, 0, 0)),
        (
            {"after_context": "1", "passthru": True, "before_context": "1"},
            (False, 1, 0),
        ),
    ],
)
def test_parse_flags_context_and_passthru(flags, want):
    # ripgrep 14.1.1: -A and -B, even at 0, beat -C for their own side;
    # --passthru drops the context options before it and one after it
    # starts afresh (`-A 1 --passthru -B 1` is -B 1).
    f = _parsed(flags)
    assert (f.passthru, f.context_before, f.context_after) == want


def test_parse_flags_struct_rejects_typos():
    f = _parsed({"hidden": True})
    assert f.hidden is True
    with pytest.raises(AttributeError):
        _ = f.hiden


def _walk_refused(virtual: str, raw: str, verdict: WalkErrno) -> PathSpec:
    return PathSpec(
        vfs_path=virtual.strip("/"),
        virtual=virtual,
        directory=virtual,
        resolved=True,
        raw_path=raw,
        walk_error=verdict,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operand, message",
    [
        (
            ("/", "", "ENOENT"),
            b"rg: : IO error for operation on : "
            b"No such file or directory (os error 2)\n",
        ),
        (
            ("/lp1", "lp1", "ELOOP"),
            b"rg: lp1: IO error for operation on lp1: "
            b"Too many levels of symbolic links (os error 40)\n",
        ),
    ],
)
async def test_rg_refuses_an_operand_the_walk_refused(operand, message):
    # ripgrep 14.1.1: `rg o ''` and `rg o lp1` (a loop) refuse the operand
    # by name with exit 2. The empty name's `virtual` is the cwd it joined
    # onto, which must not be walked. Beside another operand the parallel
    # walker names it once.
    readdir, stat, rb, rs = _make_backend({"/a.txt": b"hello\n"})
    parallel = re.sub(rb"IO error for operation on [^:]*: ", b"", message)
    for paths, want, said in (
        ([_walk_refused(*operand)], b"", message),
        (
            [_spec("/a.txt"), _walk_refused(*operand)],
            b"/a.txt:hello\n",
            parallel,
        ),
    ):
        output, io = await rg_generic(
            paths,
            ["o"],
            Context(),
            readdir=readdir,
            stat=stat,
            read=rs,
        )
        assert await _drain_async(output) == want
        assert io.stderr == said
        assert io.exit_code == 2


@pytest.mark.asyncio
async def test_rg_lone_operand_it_may_not_read_is_the_searchers_refusal():
    # ripgrep 14.1.1 opens a lone file operand after the stat said it is
    # one, so a file it may not read is `rg: locked.txt: Permission denied
    # (os error 13)`, exit 2, not the shared handler's exit 1.
    readdir, stat, rb, _ = _make_backend({"/locked.txt": b"hit\n"})

    async def denied(path):
        raise PermissionError("/locked.txt")
        yield b""

    output, io = await rg_generic(
        [_typed("/locked.txt", "locked.txt")],
        ["hit"],
        Context(),
        readdir=readdir,
        stat=stat,
        read=denied,
    )
    assert await _drain_async(output) == b""
    assert io.stderr == b"rg: locked.txt: Permission denied (os error 13)\n"
    assert io.exit_code == 2


@pytest.mark.asyncio
async def test_rg_not_a_directory_operand_keeps_the_others():
    """readdir on a path whose component is a file raises ENOTDIR. rg must
    warn for that operand and keep searching the rest, as it does for ENOENT.
    """
    readdir, stat, rb, rs = _make_backend(
        {
            "/a.txt": b"hello\n",
            "/real/b.txt": b"foo\n",
        }
    )

    async def readdir_enotdir(path):
        p = path.virtual if isinstance(path, PathSpec) else path
        if p.startswith("/a.txt/"):
            raise NotADirectoryError(p)
        return await readdir(path)

    output, io = await rg_generic(
        [_spec("/a.txt/x"), _spec("/real")],
        ["foo"],
        Context(flags={"files_with_matches": True}),
        readdir=readdir_enotdir,
        stat=stat,
        read=rs,
    )
    decoded = (await _drain_async(output)).decode()
    assert decoded == "/real/b.txt\n"
    assert b"/a.txt/x" in (io.stderr or b"")


def test_rg_output_mode_is_the_last_of_c_l_and_files_without_match():
    # ripgrep 14.1.1: `-c --files-without-match` lists the matchless
    # files, `--files-without-match -c` prints counts, `-l -c` counts.
    counted = _parsed({"files_with_matches": True, "count": True})
    assert (counted.files_only, counted.count_only) == (False, True)


def _stdin_operand(raw: str = "-") -> PathSpec:
    # How the classifier hands a typed `-` over: resolved under the cwd,
    # spelled as typed.
    virtual = "/dev/stdin" if raw == "/dev/stdin" else "/-"
    return PathSpec(
        vfs_path=virtual.strip("/"),
        virtual=virtual,
        directory="/",
        resolved=True,
        raw_path=raw,
    )


async def _run(
    paths: list[PathSpec],
    texts: list[str],
    flags: dict,
    stdin,
    files: dict[str, bytes] | None = None,
):
    readdir, stat, rb, rs = _make_backend(files or {})
    output, io = await rg_generic(
        paths,
        texts,
        Context(flags=flags),
        readdir=readdir,
        stat=stat,
        read=rs,
        stdin=stdin,
    )
    return await _drain_async(output), io


@pytest.mark.asyncio
async def test_rg_dash_twice_reads_stdin_once():
    # Both operands read one cursor: the second finds it drained.
    out, io = await _run(
        [_stdin_operand(), _stdin_operand()], ["b"], {}, b"b\n"
    )
    assert (out, io.exit_code) == (b"<stdin>:b\n", 0)
    out, io = await _run(
        [_stdin_operand(), _stdin_operand()],
        ["z"],
        {"files_without_match": True},
        b"b\n",
    )
    assert (out, io.exit_code) == (b"<stdin>\n<stdin>\n", 0)


@pytest.mark.asyncio
async def test_rg_dash_listing_names_stdin():
    out, io = await _run(
        [_stdin_operand()], ["b"], {"files_with_matches": True}, b"b\n"
    )
    assert (out, io.exit_code) == (b"<stdin>\n", 0)
    out, io = await _run(
        [_stdin_operand()], ["b"], {"files_without_match": True}, b"b\n"
    )
    assert (out, io.exit_code) == (b"", 1)


@pytest.mark.asyncio
async def test_rg_dev_stdin_reads_stdin_under_its_own_name():
    # ripgrep opens /dev/stdin as the path it is, so a label names it.
    files = {"/a.txt": b"world\n"}
    out, io = await _run(
        [_stdin_operand("/dev/stdin"), _spec("/a.txt")],
        ["world"],
        {},
        b"world\n",
        files,
    )
    assert (out, io.exit_code) == (b"/dev/stdin:world\n/a.txt:world\n", 0)


async def _pipe_that_goes_on(first: bytes):
    yield first
    raise AssertionError("read past the answer")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "paths, flags, want, code",
    [
        ([], {"files_without_match": True}, b"", 1),
        ([None], {"files_with_matches": True}, b"<stdin>\n", 0),
        ([None], {"files_without_match": True}, b"", 1),
        ([None], {"max_count": "1", "context": "1"}, b"a\nb\nc\n", 0),
        ([None], {"max_count": "1", "type": ["py"]}, b"b\n", 0),
        ([None, "/a.txt"], {"max_count": "1"}, b"<stdin>:b\n", 0),
        ([], {"files_with_matches": True}, b"<stdin>\n", 0),
        ([], {"max_count": "1", "context": "1"}, b"a\nb\nc\n", 0),
        ([], {"max_count": "1", "with_filename": True}, b"<stdin>:b\n", 0),
    ],
)
async def test_rg_stdin_is_never_read_past_the_answer(
    paths, flags, want, code
):
    # A listing is settled by the first selected line and -m once its last
    # selected line (and that line's trailing context) is out, so a pipe
    # that goes on is never waited on: `None` is a typed `-`.
    operands = [_stdin_operand() if p is None else _spec(p) for p in paths]
    out, io = await _run(
        operands,
        ["b"],
        flags,
        _pipe_that_goes_on(b"a\nb\nc\n"),
        {"/a.txt": b"hello\nworld\n"},
    )
    assert (out, io.exit_code) == (want, code)


@pytest.mark.asyncio
async def test_rg_no_operand_cancellation_closes_stdin(monkeypatch):
    # Let the search yield between blocks even when this host can finish
    # the entire line before the normal time budget expires.
    monkeypatch.setattr("mirage.io.yield_budget.YIELD_CALLS", 3)
    closed = False
    task = asyncio.current_task()

    async def source():
        nonlocal closed
        try:
            asyncio.get_running_loop().call_soon(task.cancel)
            yield b"needle " * 100000 + b"\n"
            raise AssertionError("read beyond the matching line")
        finally:
            closed = True

    with pytest.raises(asyncio.CancelledError):
        await _run(
            [],
            ["needle"],
            {"only_matching": True, "byte_offset": True},
            source(),
        )
    assert closed


O_FILES = {
    "/oc/x.txt": b"b1\nb22\n",
    "/ovc/abc.txt": b"abc\n",
    "/ovc/def.txt": b"def\n",
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "paths, stdin, want",
    [
        ([], b"b1\nb22\n", b"3\n"),
        (["/oc"], None, b"/oc/x.txt:3\n"),
    ],
)
async def test_rg_o_c_counts_matches_not_lines(paths, stdin, want):
    # `rg -o -c '[0-9]'` over b1\nb22\n is 3 on ripgrep 14.1.1.
    out, io = await _run(
        [_spec(p) for p in paths],
        ["[0-9]"],
        {"only_matching": True, "count": True},
        stdin,
        O_FILES,
    )
    assert (out, io.exit_code) == (want, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "paths, stdin, want, code",
    [
        ([], b"abc\n", b"", 1),
        (["/ovc"], None, b"/ovc/def.txt:0\n", 0),
    ],
)
async def test_rg_o_v_c_lists_an_input_that_selected_with_no_match(
    paths, stdin, want, code
):
    # ripgrep 14.1.1 counts the matches an inverted selection holds, none,
    # and still lists every input that selected a line.
    out, io = await _run(
        [_spec(p) for p in paths],
        ["abc"],
        {"only_matching": True, "invert_match": True, "count": True},
        stdin,
        O_FILES,
    )
    assert (out, io.exit_code) == (want, code)


def _typed(virtual: str, raw: str) -> PathSpec:
    return PathSpec(
        vfs_path=virtual.strip("/"),
        virtual=virtual,
        directory=virtual,
        resolved=True,
        raw_path=raw,
    )


async def _run_locked(paths: list[PathSpec], flags: dict):
    files = {"/d/sub/locked.txt": b"hit\n", "/d/sub/ok.txt": b"hit\n"}
    readdir, stat, rb, _ = _make_backend(files)

    async def read_bytes(path):
        virtual = path.virtual if isinstance(path, PathSpec) else path
        if virtual == "/d/sub/locked.txt":
            raise PermissionError(
                errno.EACCES, os.strerror(errno.EACCES), virtual
            )
        return await rb(path)

    async def read_stream(path):
        yield await read_bytes(path)

    output, io = await rg_generic(
        paths,
        ["hit"],
        Context(flags=flags),
        readdir=readdir,
        stat=stat,
        read=read_stream,
    )
    return await _drain_async(output), await _drain_async(io.stderr), io


@pytest.mark.asyncio
async def test_rg_walk_names_a_file_it_could_not_read_as_typed():
    out, err, io = await _run_locked([_typed("/d/sub", "sub")], {})
    assert out == b"sub/ok.txt:hit\n"
    assert err == b"rg: sub/locked.txt: Permission denied (os error 13)\n"
    assert io.exit_code == 2


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["rg needle /data/f", "cat /data/f | rg needle"]
)
async def test_rg_feeds_its_stream_in_its_own_blocks(monkeypatch, line):
    # rg cuts what it reads into its stream's 64 KiB blocks itself, a yield
    # between them, so a RAM file or a pipe reaches it in the producer's
    # chunks rather than the 16 KiB pieces a scan reads.
    fed: list[int] = []
    feed = OpenStream.feed

    def counted(self: OpenStream, chunk: bytes) -> bytes:
        fed.append(len(chunk))
        return feed(self, chunk)

    monkeypatch.setattr(OpenStream, "feed", counted)
    ram = RAMVFS()
    ram._store.files["/f"] = (b"x" * 99 + b"\n") * 3000 + b"needle\n"
    ws = Workspace({"/data": (ram, MountMode.WRITE)}, mode=MountMode.WRITE)
    r = await ws.shell(line)
    assert await r.materialize_stdout() == b"needle\n"
    assert max(fed) == 64 * 1024


async def _walked(line: str) -> tuple[str, str, int]:
    """Run ``line`` in /data, where s holds f, t holds g and a.txt says
    hello and world, beside a read-only /ro holding f, as ripgrep 14.1.1
    was pinned."""
    ro = RAMVFS()
    ro._store.files["/f"] = b"ro\n"
    ws = Workspace(
        {
            "/data": (RAMVFS(), MountMode.WRITE),
            "/ro": (ro, MountMode.READ),
        },
        mode=MountMode.WRITE,
    )
    await ws.shell(
        "cd /data && mkdir s t && printf 'hello\\nworld\\n' > a.txt"
        " && printf o > s/f && printf o > t/g"
    )
    r = await ws.shell(f"cd /data && {line}")
    return (
        (await r.materialize_stdout()).decode(),
        (await r.materialize_stderr()).decode(),
        r.exit_code,
    )


AL = "ln -s ../a.txt s/al && "
DANG = (
    "rg: {0}: IO error for operation on {0}: No such file or directory "
    "(os error 2)\n"
)
LOOP = (
    "rg: {0}: IO error for operation on {0}: Too many levels of "
    "symbolic links (os error 40)\n"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, stdout, stderr, code",
    [
        (AL + "rg --sort path o s", "s/f:o\n", "", 0),
        (
            AL + "rg --no-follow -L --sort path o s",
            "s/al:hello\ns/al:world\ns/f:o\n",
            "",
            0,
        ),
        ("ln -s /ro s/rol && rg -L --sort path ro s", "s/rol/f:ro\n", "", 0),
        (
            "ln -s /ro s/rol && rg -L --one-file-system --files --sort path s",
            "s/f\n",
            "",
            0,
        ),
        (
            "ln -s /ro/f s/rf && rg -L --one-file-system --files --sort path s",
            "s/f\ns/rf\n",
            "",
            0,
        ),
    ],
)
async def test_rg_follows_a_walked_link_only_under_dash_upper_l(
    line: str, stdout: str, stderr: str, code: int
):
    # A link the walk meets is skipped unless -L (the last of it and
    # --no-follow) says to follow it; one to a directory is descended under
    # the link's own name, onto any mount, unless --one-file-system keeps
    # the walk on the operand's.
    assert await _walked(line) == (stdout, stderr, code)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, stdout, stderr",
    [
        (
            "ln -s nowhere s/.dang && rg -L -g '*.txt' o s",
            "",
            "rg: s/.dang: No such file or directory (os error 2)\n",
        ),
        (
            "ln -s lp2 s/lp1 && ln -s lp1 s/lp2 && rg -L --sort path o s",
            "s/f:o\n",
            LOOP.format("s/lp1") + LOOP.format("s/lp2"),
        ),
        (
            "mkdir s/sub && ln -s .. s/sub/up && cd s && rg -L --files",
            "f\n",
            "rg: File system loop found: ./sub/up points to an ancestor ./\n",
        ),
    ],
)
async def test_rg_reports_a_link_it_cannot_follow_before_any_filter(
    line: str, stdout: str, stderr: str
):
    # The ignore crate follows a link before a filter sees its name, so a
    # dangling, looping or ancestor link is reported even hidden or
    # glob-excluded, each named as the walker spells it: `./x` under the
    # implicit cwd, whose matches print bare (ripgrep 14.1.1).
    assert await _walked(line) == (stdout, stderr, 2)


@pytest.mark.asyncio
async def test_rg_dash_q_keeps_status_0_past_a_dangling_link():
    assert await _walked(
        "ln -s nowhere s/dang && rg -L -q --sort path o s"
    ) == ("", DANG.format("s/dang"), 0)


@pytest.mark.asyncio
async def test_rg_walks_under_the_ignore_files_of_each_directory():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    lines = [
        "mkdir -p /w/a/env /w/a/b && cd /w && touch a/env/e.py a/b/x.py"
        " a/g.py a/i.py a/r.py a/k.log && printf 'env/\\n*.log\\n' >"
        " a/.gitignore && printf 'i.py\\n' > a/.ignore && printf 'r.py\\n' >"
        " a/.rgignore && rg --files a | sort | tr '\\n' ' '",
        "cd /w && mkdir .git && rg --files a | sort | tr '\\n' ' '",
        "cd /w && rg --files --no-ignore-vcs a | sort | tr '\\n' ' '",
        "cd /w && rg --files -u a | sort | tr '\\n' ' '",
        "cd /w/a && rg --files | sort | tr '\\n' ' '",
    ]
    out = []
    try:
        for line in lines:
            io = await ws.shell(line)
            out.append((io.stdout or b"").decode())
    finally:
        await ws.close()
    assert out == [
        "a/b/x.py a/env/e.py a/g.py a/k.log ",
        "a/b/x.py a/g.py ",
        "a/b/x.py a/env/e.py a/g.py a/k.log ",
        "a/b/x.py a/env/e.py a/g.py a/i.py a/k.log a/r.py ",
        "b/x.py g.py ",
    ]


@pytest.mark.asyncio
async def test_rg_leaves_the_machine_above_the_search_mount_asleep():
    files = FakeFiles({"/.gitignore": b"x.txt\n", "/.git/info/exclude": b""})
    box = ScriptedMachine("box", files.answer)
    ws = Workspace(
        {"/": MachineVFS(MachineVFSConfig(root="/")), "/workspace": RAMVFS()},
        mode=MountMode.WRITE,
        machines={"box": box},
        env={"PATH": "/usr/bin"},
    )
    try:
        setup = await ws.shell("printf 'foo\\n' > /workspace/x.txt")
        assert setup.exit_code == 0
        before = box.exec_calls
        result = await ws.shell("rg foo", cwd="/workspace")
        assert result.exit_code == 0
        assert await result.stdout_str() == "x.txt:foo\n"
        assert await result.stderr_str() == ""
        assert box.exec_calls == before
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_rg_nested_mount_run_keeps_its_operands_ignores():
    files = FakeFiles({"/.ignore": b"*.txt\n"})
    box = ScriptedMachine("box", files.answer)
    ws = Workspace(
        {
            "/": MachineVFS(MachineVFSConfig(root="/")),
            "/workspace": RAMVFS(),
            "/workspace/m": RAMVFS(),
        },
        mode=MountMode.WRITE,
        machines={"box": box},
        env={"PATH": "/usr/bin"},
    )
    try:
        setup = await ws.shell(
            "printf '*.log\\n' > /workspace/.ignore && "
            "printf 'foo\\n' > /workspace/m/debug.log && "
            "printf 'foo\\n' > /workspace/m/a.txt"
        )
        assert setup.exit_code == 0
        before = box.exec_calls
        walked = await ws.shell("rg foo", cwd="/workspace")
        assert await walked.stdout_str() == "m/a.txt:foo\n"
        assert walked.exit_code == 0
        typed = await ws.shell("rg foo m", cwd="/workspace")
        assert sorted((await typed.stdout_str()).splitlines()) == [
            "m/a.txt:foo",
            "m/debug.log:foo",
        ]
        both = await ws.shell("rg foo m .", cwd="/workspace")
        assert sorted((await both.stdout_str()).splitlines()) == [
            "./m/a.txt:foo",
            "m/a.txt:foo",
            "m/debug.log:foo",
        ]
        assert box.exec_calls == before
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_rg_skips_mount_gitignore_when_the_repository_is_above():
    files = FakeFiles({"/.git/info/exclude": b""})
    box = ScriptedMachine("box", files.answer)
    ws = Workspace(
        {"/": MachineVFS(MachineVFSConfig(root="/")), "/workspace": RAMVFS()},
        mode=MountMode.WRITE,
        machines={"box": box},
        env={"PATH": "/usr/bin"},
    )
    try:
        setup = await ws.shell(
            "printf '*.log\\n' > /workspace/.gitignore && "
            "printf 'foo\\n' > /workspace/debug.log"
        )
        assert setup.exit_code == 0
        before = box.exec_calls
        result = await ws.shell("rg foo", cwd="/workspace")
        assert result.exit_code == 0
        assert await result.stdout_str() == "debug.log:foo\n"
        assert await result.stderr_str() == ""
        assert box.exec_calls == before
    finally:
        await ws.close()


async def _lines(*lines: str) -> list[tuple[str, str, int]]:
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    out = []
    try:
        for line in lines:
            io = await ws.shell(line)
            out.append(
                (
                    (io.stdout or b"").decode(),
                    (io.stderr or b"").decode(),
                    io.exit_code,
                )
            )
    finally:
        await ws.close()
    return out


@pytest.mark.asyncio
async def test_rg_keeps_the_rules_around_a_bad_ignore_line():
    bad = "error parsing glob '[': unclosed character class; missing ']'"
    out = await _lines(
        "mkdir -p /w/n/d && cd /w/n && echo t > b.txt && echo t > a.log"
        " && echo t > d/c.txt && printf '[\\n*.log\\n' > .ignore"
        " && printf '[1\\n[2\\n' > ig",
        "cd /w/n && rg --files --sort=path",
        "cd /w/n && rg -l zzz",
        "cd /w/n/d && rg --files",
        "cd /w/n && rg --files --sort=path --ignore-file ig d",
    )
    assert out[1] == (
        "b.txt\nd/c.txt\nig\n",
        f"rg: ./.ignore: line 1: {bad}\n",
        0,
    )
    assert out[2] == ("", f"rg: ./.ignore: line 1: {bad}\n", 1)
    assert out[3] == ("c.txt\n", f"rg: /w/n/.ignore: line 1: {bad}\n", 2)
    assert out[4] == (
        "d/c.txt\n",
        "rg: ig: line 1: error parsing glob '[1': unclosed character class;"
        " missing ']'\nig: line 2: error parsing glob '[2': unclosed"
        f" character class; missing ']'\nrg: /w/n/.ignore: line 1: {bad}\n",
        2,
    )


@pytest.mark.asyncio
async def test_rg_no_ignore_messages_silences_only_the_ignore_files():
    out = await _lines(
        "mkdir -p /w/m/d && cd /w/m && echo t > d/c.txt"
        " && printf '[z-a]\\n' > .ignore && printf '[\\n' > d/.ignore",
        "cd /w/m && rg --files --no-ignore-messages --ignore-file nosuch",
        "cd /w/m/d && rg --files --no-ignore-messages",
    )
    assert out[1] == ("d/c.txt\n", "", 0)
    assert out[2] == (
        "c.txt\n",
        "rg: /w/m/.ignore: line 1: error parsing glob '[z-a]': invalid "
        "range; 'z' > 'a'\n",
        2,
    )


@pytest.mark.asyncio
async def test_rg_keeps_a_repository_above_without_its_rules():
    out = await _lines(
        "mkdir -p /w/q/.git /w/q/sub && cd /w/q && touch sub/keep sub/drop"
        " sub/top && echo drop > sub/.gitignore && echo top > .gitignore",
        "cd /w/q/sub && rg --files --sort=path",
        "cd /w/q/sub && rg --files --sort=path --no-ignore-parent",
    )
    assert out[1][0] == "keep\n"
    assert out[2][0] == "keep\ntop\n"


@pytest.mark.asyncio
async def test_rg_matches_ignore_rules_on_the_path_it_walked():
    out = await _lines(
        "mkdir -p /w/L/repo /w/L/other && touch /w/L/other/a.log"
        " /w/L/other/b.txt && printf '*.log\\n' > /w/L/repo/.ignore"
        " && ln -s ../other /w/L/repo/link",
        "cd /w/L/repo && rg -L --files",
    )
    assert out[1] == ("link/b.txt\n", "", 0)


@pytest.mark.asyncio
async def test_rg_stops_at_the_write_a_closed_pipe_refuses():
    # ripgrep 14.1.1: one thread reaches each operand in turn and stops at
    # the write a closed pipe refuses, the file it was writing counting for
    # nothing; a file whose output the pipe took counts, and its walk goes
    # on. The parallel walker looks every operand up first.
    gone = "No such file or directory (os error 2)\n"
    out = await _lines(
        "seq 200000 > /big && echo hello > /a",
        "rg -j1 '^' /big /nosuch | head -n 1; echo ${PIPESTATUS[0]}",
        "rg -j1 '^' /nosuch /big | head -n 1; echo ${PIPESTATUS[0]}",
        "rg -j1 '^' /a /big | head -n 1; echo ${PIPESTATUS[0]}",
        "rg -j1 -c '^' /big /nosuch | head -n 1; echo ${PIPESTATUS[0]}",
        "rg '^' /big /nosuch | head -n 1; echo ${PIPESTATUS[0]}",
        "rg '^' /big | head -n 1; echo ${PIPESTATUS[0]}",
        "seq 200000 | rg '^' | head -n 1; echo ${PIPESTATUS[1]}",
    )
    assert out[1:] == [
        ("/big:1\n1\n", "", 0),
        (
            "/big:1\n2\n",
            f"rg: /nosuch: IO error for operation on /nosuch: {gone}",
            0,
        ),
        ("/a:hello\n0\n", "", 0),
        (
            "/big:200000\n2\n",
            f"rg: /nosuch: IO error for operation on /nosuch: {gone}",
            0,
        ),
        ("/big:1\n2\n", f"rg: /nosuch: {gone}", 0),
        ("1\n1\n", "", 0),
        ("1\n1\n", "", 0),
    ]


NEWLINE_REFUSED = (
    'rg: the literal "\\n" is not allowed in a regex\n\n'
    "Consider enabling multiline mode with the --multiline flag (or -U for "
    "short).\nWhen multiline mode is enabled, new line characters can be "
    "matched.\n"
)

GNU_RG = [
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg foo d",
        "d/a.txt:foo\nd/a.txt:bar foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg -i foo d",
        "d/a.txt:foo\nd/a.txt:bar foo\nd/s/b.py:Foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg -S Foo d",
        "d/s/b.py:Foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg -c foo d",
        "d/a.txt:2\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg -l foo d",
        "d/a.txt\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg --files d",
        "d/a.txt\nd/s/b.py\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg -t py -i foo d",
        "d/s/b.py:Foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg -T py foo d",
        "d/a.txt:foo\nd/a.txt:bar foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg -g '*.txt' foo d",
        "d/a.txt:foo\nd/a.txt:bar foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg -o 'o+' d/a.txt",
        "oo\noo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg -n --column foo d/a.txt",
        "1:1:foo\n2:5:bar foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg --vimgrep foo d/a.txt",
        "d/a.txt:1:1:foo\nd/a.txt:2:5:bar foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg -r X foo d/a.txt",
        "X\nbar X\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -w bar d/a.txt",
        "bar foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; printf 'foo\\nbar foo\\n' > d/a.txt; rg -x foo d/a.txt",
        "foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg -v foo d/a.txt; "
        "echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; printf 'a\\nfoo\\nb\\n' > d/a.txt; rg -C1 foo d/a.txt",
        "a\nfoo\nb\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'a\\nfoo\\nb\\n' > d/a.txt; "
        "rg -A1 -B1 --no-line-number foo d/a.txt",
        "a\nfoo\nb\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg --json foo d/a.txt | head -c 80; "
        "echo",
        '{"type":"begin","data":{"path":{"text":"d/a.txt"}}}\n'
        '{"type":"match","data":{"pat\n',
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg -m1 foo d/a.txt",
        "foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg -F 'r f' d/a.txt",
        "bar foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg -e foo -e bar d/a.txt",
        "foo\nbar foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; printf 'foo\\n' > d/a.txt; rg nope d/a.txt; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "rg foo nope; echo rc=$?",
        "rc=2\n",
        "rg: nope: IO error for operation on nope: No such file or directory"
        " (os error 2)\n",
        0,
    ),
    (
        "mkdir -p d/s; printf 'foo\\n' > d/a.txt; rg '(' d; echo rc=$?",
        "rc=2\n",
        "rg: regex parse error:\n    (?:()\n    ^\nerror: unclosed group\n",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\n' > d/a.txt; "
        "rg --bogus foo d; "
        "echo rc=$?",
        "rc=2\n",
        "rg: unrecognized flag --bogus\n",
        0,
    ),
    (
        "mkdir -p d; "
        "printf 'foo\\n' > d/.hid; "
        "rg foo d; "
        "echo rc=$?; "
        "rg --hidden foo d",
        "rc=1\nd/.hid:foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d; printf 'foo\\0bar\\n' > d/bin; rg foo d; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf 'foo\\0bar\\n' > d/bin; "
        "rg -a foo d | od -c | head -2",
        "0000000   d   /   b   i   n   :   f   o   o  \\0   b   a   r  \\n\n"
        "0000016\n",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf 'foo\\n' > d/a; "
        "printf 'x\\n' > d/.ignore; "
        "printf 'foo\\n' > d/x; "
        "rg foo d",
        "d/a:foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d; "
        "printf 'foo\\n' > d/a; "
        "printf 'x\\n' > d/.ignore; "
        "printf 'foo\\n' > d/x; "
        "rg -u foo d",
        "d/a:foo\nd/x:foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "printf 'Foo\\n' > d/s/b.py; "
        "rg --sort path -l -i foo d",
        "d/a.txt\nd/s/b.py\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg --stats foo d/a.txt | head -4",
        "foo\nbar foo\n\n2 matches\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\nbar foo\\n' > d/a.txt; "
        "rg --max-depth 0 foo d; "
        "echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p d/s; "
        "printf 'foo\\n' > d/s/x; "
        "rg --max-depth 1 foo d; "
        "echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p d; printf 'foo bar\\n' > d/a; rg -o -r '$1' '(foo) bar' d/a",
        "foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d; printf 'foo\\n' > d/a; rg --count-matches o d/a",
        "2\n",
        "",
        0,
    ),
    (
        "mkdir -p d; printf 'foo\\n' > d/a; rg -q foo d/a; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -p d; printf 'foo\\n' > d/a; rg --files-without-match bar d",
        "d/a\n",
        "",
        0,
    ),
    (
        "mkdir -p d; printf 'foo\\nfoo\\n' > d/a; rg --passthru x d/a",
        "foo\nfoo\n",
        "",
        1,
    ),
    (
        "mkdir -p d; printf 'foo\\n' > d/a; rg -H foo d/a; rg -I foo d",
        "d/a:foo\nfoo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/.h; "
        "printf 'foo\\n' > d/a; "
        "rg --sort path --hidden --no-hidden foo d",
        "d/a:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/.h; "
        "printf 'foo\\n' > d/a; "
        "rg --sort path --no-hidden --hidden foo d",
        "d/.h:foo\nd/a:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "printf 'b\\n' > d/.ignore; "
        "rg --sort path --no-ignore --ignore foo d",
        "d/a:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "printf 'b\\n' > d/.ignore; "
        "rg --sort path --ignore --no-ignore foo d",
        "d/a:foo\nd/b:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a.txt; "
        "printf 'foo\\n' > d/b.md; "
        "rg --sort path --type-add 'mine:*.md' -t mine foo d",
        "d/b.md:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a.txt; "
        "printf 'foo\\n' > d/b.md; "
        "rg --sort path --type-clear txt --type-add 'txt:*.md' -t txt foo d",
        "d/b.md:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a.txt; "
        "rg --type-clear bogus foo d; "
        "echo rc=$?",
        "d/a.txt:foo\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "printf 'b\\n' > ign; "
        "rg --sort path --ignore-file ign foo d",
        "d/a:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "rg --sort path --ignore-file nope foo d; "
        "echo rc=$?",
        "d/a:foo\nd/b:foo\nrc=0\n",
        "rg: nope: No such file or directory (os error 2)\n",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "printf 'b\\n' > ign; "
        "rg --sort path --ignore-file ign --no-ignore-files foo d",
        "d/a:foo\nd/b:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "printf 'b\\n' > d/.rgignore; "
        "rg --sort path foo d",
        "d/a:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "printf 'b\\n' > d/.rgignore; "
        "rg --sort path --no-ignore-dot foo d",
        "d/a:foo\nd/b:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/b; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/c; "
        "rg --sortr path foo d",
        "d/c:foo\nd/b:foo\nd/a:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/b; "
        "touch -d 2000-01-01 d/b; "
        "printf 'foo\\n' > d/a; "
        "touch -d 2001-01-01 d/a; "
        "rg --sort modified foo d",
        "d/b:foo\nd/a:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/b; "
        "touch -d 2000-01-01 d/b; "
        "printf 'foo\\n' > d/a; "
        "touch -d 2001-01-01 d/a; "
        "rg --sortr modified foo d",
        "d/a:foo\nd/b:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/b; "
        "printf 'foo\\n' > d/a; "
        "rg --sort none foo d | sort",
        "d/a:foo\nd/b:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/b; "
        "printf 'foo\\n' > d/a; "
        "rg --sort bogus foo d; "
        "echo rc=$?",
        "rc=2\n",
        "rg: error parsing flag --sort: choice 'bogus' is unrecognized\n",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/b; "
        "printf 'foo\\n' > d/a; "
        "rg --sort accessed -l foo d | sort",
        "d/a\nd/b\n",
        "",
        0,
    ),
    (
        "printf 'foo\\nbar\\n' > f; gzip -k f; rg -z foo f.gz",
        "foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\nbar\\n' > f; gzip -k f; rg -z -c o f.gz",
        "1\n",
        "",
        0,
    ),
    (
        "printf 'not gzip\\n' > g.gz; rg -z foo g.gz; echo rc=$?",
        "rc=2\n",
        "rg: g.gz: \n"
        "-----------------------------------------------------------------------------"
        "--\n"
        "gzip: g.gz: not in gzip format\n"
        "-----------------------------------------------------------------------------"
        "--\n",
        0,
    ),
    (
        "printf 'foo\\nbar\\n' > f; "
        "gzip -c f | head -c 10 > cut.gz; "
        "rg -z foo cut.gz; "
        "echo rc=$?",
        "rc=2\n",
        "rg: cut.gz: \n"
        "-----------------------------------------------------------------------------"
        "--\n"
        "gzip: cut.gz: unexpected end of file\n"
        "-----------------------------------------------------------------------------"
        "--\n",
        0,
    ),
    (
        "printf 'foo\\n' > f; "
        "printf '#!/bin/sh\\ntr a-z A-Z < \"$1\"\\n' > up; "
        "chmod +x up; "
        "rg --pre ./up FOO f",
        "FOO\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > f; rg --pre ./nope foo f; echo rc=$?",
        "rc=2\n",
        'rg: f: preprocessor command could not start: \'"./nope" "f"\': No such '
        "file or directory (os error 2)\n",
        0,
    ),
    (
        "printf 'foo\\n' > f; "
        "printf '#!/bin/sh\\necho bad >&2; "
        "exit 3\\n' > fail; "
        "chmod +x fail; "
        "rg --pre ./fail foo f; "
        "echo rc=$?",
        "rc=2\n",
        'rg: f: preprocessor command failed: \'"./fail" "f"\': \n'
        "-----------------------------------------------------------------------------"
        "--\n"
        "bad\n"
        "-----------------------------------------------------------------------------"
        "--\n",
        0,
    ),
    (
        "printf 'foo\\n' > f; "
        "printf '#!/bin/sh\\nexit 3\\n' > quiet; "
        "chmod +x quiet; "
        "rg --pre ./quiet foo f; "
        "echo rc=$?",
        "rc=2\n",
        'rg: f: preprocessor command failed: \'"./quiet" "f"\': <stderr is empty>\n',
        0,
    ),
    (
        "printf 'foo\\n' > f.txt; "
        "printf 'foo\\n' > g.md; "
        "printf '#!/bin/sh\\ntr a-z A-Z < \"$1\"\\n' > up; "
        "chmod +x up; "
        "rg --sort path --pre ./up --pre-glob '*.md' FOO .",
        "./g.md:FOO\n",
        "",
        0,
    ),
    (
        "printf 'foo\\nfoo\\n' > f; rg -q foo f; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'foo\\nfoo\\n' > f; "
        "printf 'bar\\n' > g; "
        "rg -q bar f g; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > f; rg foo f nope; echo rc=$?",
        "f:foo\nrc=2\n",
        "rg: nope: No such file or directory (os error 2)\n",
        0,
    ),
    (
        "printf 'foo\\n' > f; rg --no-messages foo nope f; echo rc=$?",
        "f:foo\nrc=2\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "rg --files --sort path d nope; "
        "echo rc=$?",
        "d/a\nrc=2\n",
        "rg: nope: IO error for operation on nope: No such file or directory (os "
        "error 2)\n",
        0,
    ),
    (
        "printf 'foo\\n' > f; rg -e '' -c f",
        "1\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > f; rg --regexp=foo --regexp=bar f",
        "foo\n",
        "",
        0,
    ),
    (
        "printf 'abab\\nab b\\na b\\n' > f; "
        "for o in -oU -oUP -oUF -oUw; do rg $o $'b\\na' f; echo; done; "
        "rg -oU -e $'b\\na' -e 'ab b' f",
        "b\na\nb\na\n\n" * 3 + "b\na\n\nb\na\nb\na\n",
        "",
        0,
    ),
    (
        "printf 'ab\\n' > f; "
        "rg $'a\\nb' f; echo rc=$?; "
        "rg -F -e b -e $'a\\nb' f; echo rc=$?; "
        "rg -P $'a\\nb' f; echo rc=$?; "
        "rg -FP $'a\\nb' f; echo rc=$?; "
        "rg $'(?x)a\\nb' f; "
        "rg -P $'(?x)a # note\\nb' f",
        "rc=2\nrc=2\nrc=1\nrc=1\nab\nab\n",
        NEWLINE_REFUSED * 2,
        0,
    ),
    (
        "printf 'foo\\n' > f; rg; echo rc=$?",
        "rc=2\n",
        "rg: ripgrep requires at least one pattern to execute a search\n",
        0,
    ),
    (
        "printf 'foo\\n' > f; printf 'foo\\n' > pats; rg -f pats -f pats f",
        "foo\n",
        "",
        0,
    ),
    (
        "printf 'abab\\nab b\\n' > f; printf 'ab\\n' > p; "
        "rg -o -f p -e abab f; echo; rg -o -e abab -f p f; "
        "rg -f p -f p -e '(' f",
        "ab\nab\nab\n\nabab\nab\n",
        "rg: regex parse error:\n    (?:ab)|(?:()\n           ^\n"
        "error: unclosed group\n",
        2,
    ),
    (
        "printf 'a\\nb\\nc\\n' > f; printf 'a\\r\\nb\\r\\n' > p; rg -f p f; "
        "grep -c -f p f",
        "a\nb\n0\n",
        "",
        1,
    ),
    (
        "printf 'a\\n' > f; : > p; "
        "for o in '' -v --files-without-match --stats '-c --include-zero'; "
        "do rg $o -f p f nope; echo rc=$?; done; "
        "rg -v -f p -t nosuch f; echo rc=$?; rg -v -f p -e b f; "
        "rg --files -f nope f",
        "rc=1\nrc=1\nrc=1\nrc=1\nrc=1\nrc=2\na\nf\n",
        "rg: unrecognized file type: nosuch\n",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "rg --sort path --heading -n foo d",
        "d/a\n1:foo\n\nd/b\n1:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "rg --sort path --no-heading -n foo d",
        "d/a:1:foo\nd/b:1:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "rg --sort path -c foo d",
        "d/a:1\nd/b:1\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        "rg --sort path --stats foo d | grep -v second",
        "d/a:foo\n"
        "d/b:foo\n"
        "\n"
        "2 matches\n"
        "2 matched lines\n"
        "2 files contained matches\n"
        "2 files searched\n"
        "16 bytes printed\n"
        "8 bytes searched\n",
        "",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > d/b; "
        'rg --sort path --json foo d | grep -o \'"type":"[a-z]*"\' | sort | uniq -c',
        '      2 "type":"begin"\n'
        '      2 "type":"end"\n'
        '      2 "type":"match"\n'
        '      1 "type":"summary"\n',
        "",
        0,
    ),
    (
        "printf 'foo\\n' > f; "
        'rg --json --stats foo f | grep -o \'"type":"[a-z]*"\'',
        '"type":"begin"\n"type":"match"\n"type":"end"\n"type":"summary"\n',
        "",
        0,
    ),
    (
        "printf 'foo\\n' > f; rg --line-buffered foo f",
        "foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > f; rg --block-buffered foo f",
        "foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > f; rg -j2 foo f",
        "foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; "
        "printf 'foo\\n' > d/e/a; "
        "rg --sort path --max-depth=1 foo d; "
        "echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "mkdir -p d/e; printf 'foo\\n' > d/e/a; rg --sort path -d 2 foo d",
        "d/e/a:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > f; ln -s f l; rg foo l",
        "foo\n",
        "",
        0,
    ),
    (
        "mkdir d; printf 'foo\\n' > d/a; ln -s a d/l; rg --sort path foo d",
        "d/a:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; printf 'foo\\n' > d/a; ln -s a d/l; rg --sort path -L foo d",
        "d/a:foo\nd/l:foo\n",
        "",
        0,
    ),
    (
        "mkdir d; ln -s nope d/l; rg -L foo d; echo rc=$?",
        "rc=2\n",
        "rg: d/l: No such file or directory (os error 2)\n",
        0,
    ),
    (
        "printf 'a\\n' > .h; "
        "printf 'a\\n' > v; "
        "rg --hidden --no-hidden a --sort path; "
        "echo rc=$?",
        "v:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > .h; "
        "printf 'a\\n' > v; "
        "rg --no-hidden --hidden a --sort path; "
        "echo rc=$?",
        ".h:a\nv:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > v; "
        "printf 'a\\n' > w; "
        "printf 'w\\n' > .ignore; "
        "rg --no-ignore --ignore a --sort path; "
        "echo rc=$?",
        "v:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > v; "
        "printf 'a\\n' > w; "
        "printf 'w\\n' > .ignore; "
        "rg --ignore --no-ignore a --sort path; "
        "echo rc=$?",
        "v:a\nw:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x.py; "
        "printf 'a\\n' > y.rs; "
        "rg --type-not py a --sort path; "
        "echo rc=$?",
        "y.rs:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x.foo; "
        "printf 'a\\n' > y.rs; "
        "rg --type-add 'foo:*.foo' -tfoo a; "
        "echo rc=$?",
        "x.foo:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > x.py; "
        "rg --type-clear py --type-add 'py:*.zz' -tpy a; "
        "echo rc=$?",
        "rc=2\n",
        "rg: No files were searched, which means ripgrep probably applied a filter "
        "you didn't expect.\n"
        "Running with --debug will show why files are being skipped.\n",
        0,
    ),
    (
        "printf 'a\\r\\n' > f; rg --crlf 'a$' f; echo rc=$?",
        "a\r\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\r\\n' > f; rg --crlf --no-crlf 'a$' f; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\0b\\0' > f; "
        "rg --null-data --crlf a f | tr '\\0' '@'; "
        "echo rc=$?",
        'binary file matches (found "\\0" byte around offset 1)\nrc=0\n',
        "",
        0,
    ),
    (
        "mkdir d; printf 'a\\n' > d/f; rg --path-separator '|' a; echo rc=$?",
        "d|f:a\nrc=0\n",
        "",
        0,
    ),
    (
        "mkdir d; printf 'a\\n' > d/f; rg --path-separator '' a; echo rc=$?",
        "d/f:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'a\\n' > q; "
        "touch -d 2001-01-01 q; "
        "rg --sort modified -l a; "
        "echo rc=$?",
        "q\np\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'a\\n' > q; "
        "touch -d 2001-01-01 q; "
        "rg --sortr modified -l a; "
        "echo rc=$?",
        "p\nq\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'a\\n' > q; "
        "touch -a -d 2001-01-01 q; "
        "rg --sort accessed -l a; "
        "echo rc=$?",
        "q\np\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'a\\n' > q; "
        "rg --sortr path -l a; "
        "echo rc=$?",
        "q\np\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'a\\n' > q; "
        "rg --sort none -l a | sort; "
        "echo rc=$?",
        "p\nq\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "rg -q --stats a p | grep -c 'matched lines'; "
        "echo rc=$?",
        "1\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'b\\n' > q; "
        "rg --files-without-match -q a --sort path; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'b\\n' > q; "
        "rg --files-without-match a --sort path; "
        "echo rc=$?",
        "q\nrc=0\n",
        "",
        0,
    ),
    (
        "rg a; echo rc=$?",
        "rc=2\n",
        "rg: No files were searched, which means ripgrep probably applied a filter "
        "you didn't expect.\n"
        "Running with --debug will show why files are being skipped.\n",
        0,
    ),
    (
        "mkdir e; cd e; rg a; echo rc=$?",
        "rc=2\n",
        "rg: No files were searched, which means ripgrep probably applied a filter "
        "you didn't expect.\n"
        "Running with --debug will show why files are being skipped.\n",
        0,
    ),
    (
        "mkdir e; cd e; rg -q a; echo rc=$?",
        "rc=2\n",
        "rg: No files were searched, which means ripgrep probably applied a filter "
        "you didn't expect.\n"
        "Running with --debug will show why files are being skipped.\n",
        0,
    ),
    (
        "mkdir e; cd e; rg --no-messages a; echo rc=$?",
        "rc=2\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'a\\n' > q; "
        "rg -0 -l a --sort path | tr '\\0' '@'; "
        "echo rc=$?",
        "p@q@rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'a\\n' > q; "
        "rg -0 -c a --sort path | tr '\\0' '@'; "
        "echo rc=$?",
        "p@1\nq@1\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; rg --pre cat a p; echo rc=$?",
        "a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'b\\n' > x.gz; "
        "rg --pre cat --pre-glob '*.gz' a --sort path; "
        "echo rc=$?",
        "p:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'a\\n' > q; "
        "rg --heading a --sort path; "
        "echo rc=$?",
        "p\na\n\nq\na\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; "
        "printf 'a\\n' > q; "
        "rg --no-heading a --sort path; "
        "echo rc=$?",
        "p:a\nq:a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'aaaa\\n' > p; rg -P '(a+)+$' p; echo rc=$?",
        "aaaa\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; rg -P 'a(?=' p; echo rc=$?",
        "rc=2\n",
        "rg: PCRE2: error compiling pattern at offset 8: missing closing parenthesis\n",
        0,
    ),
    (
        "printf 'ab\\r\\nb b\\n\\r\\na\\rb\\n' > f; (rg -nP --crlf 'b\\n' f; "
        "rg -nP --crlf -x '' f; rg -onP --crlf 'b$' f; "
        "rg -cUP --crlf '\\sb' f; "
        "rg -cUP --crlf '\\nb' f) | tr '\\r' '^'",
        "2:b b\n4:a^b\n3:^\n1:b^\n2:b^\n4:b^\n2^\n1^\n",
        "",
        0,
    ),
    (
        "printf 'ab\\0b\\0' > f; rg -aUP --null-data -o '' f; "
        "echo rc=$?; rg -aUP --null-data -c '' f | tr '\\0' '@'; "
        "rg -aP --null-data -o 'b' f | tr '\\0' '@'",
        "rc=0\n5@b@b@",
        "",
        0,
    ),
    (
        "printf 'a\\316\\261 1\\n' > f; rg -oP '\\p{Greek}|\\p{Nd}' f; "
        "rg -cP '\\p{Cs}' f; echo rc=$?; "
        "rg -oP '\\p{ ^Alphabetic }' f; rg -P '\\p{Letter}' f; "
        "rg -P '[\\p{Foo}]' f; rg '(?=a)' f; "
        "rg --engine auto '(?=a' f; echo rc=$?",
        "α\n1\nrc=1\n \n1\nrc=2\n",
        "rg: PCRE2: error compiling pattern at offset 13: unknown property "
        "after \\P or \\p\n"
        "rg: PCRE2: error compiling pattern at offset 11: unknown property "
        "after \\P or \\p\n"
        "rg: regex parse error:\n    (?:(?=a))\n       ^^^\n"
        "error: look-around, including look-ahead and look-behind, is not "
        "supported\n"
        "\n"
        "Consider enabling PCRE2 with the --pcre2 flag, which can handle "
        "backreferences\n"
        "and look-around.\n"
        "rg: regex could not be compiled with either the default regex "
        "engine or with PCRE2.\n"
        "\ndefault regex engine error:\n"
        "~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\n"
        "regex parse error:\n    (?:(?=a)\n       ^^^\n"
        "error: look-around, including look-ahead and look-behind, is not "
        "supported\n"
        "~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~\n"
        "\nPCRE2 regex engine error:\n"
        "PCRE2: error compiling pattern at offset 8: missing closing "
        "parenthesis\n",
        0,
    ),
    (
        "printf 'a\\n' > p; rg -e '' p; echo rc=$?",
        "a\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > p; rg -f /dev/null p; echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'a\\0b\\0' > f; "
        "rg --crlf --null-data a f | tr '\\0' '@'; "
        "echo rc=$?",
        "a@rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\0b\\0' > f; "
        "rg --null-data --crlf a f | tr '\\0' '@'; "
        "echo rc=$?",
        'binary file matches (found "\\0" byte around offset 1)\nrc=0\n',
        "",
        0,
    ),
    (
        "printf 'a\\0b\\0' > f; "
        "rg --null-data --crlf --no-crlf a f | tr '\\0' '@'; "
        "echo rc=$?",
        'binary file matches (found "\\0" byte around offset 1)\nrc=0\n',
        "",
        0,
    ),
    (
        "printf 'a\\0b\\0' > f; rg --null-data a f | tr '\\0' '@'; echo rc=$?",
        "a@rc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\r\\nb\\r\\n' > f; "
        "rg --null-data --crlf 'a$' f | od -c | head -2; "
        "echo rc=$?",
        "0000000   a  \\r  \\n\n0000003\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a\\r\\nb\\r\\n' > f; "
        "rg --crlf --null-data 'b' f | od -c | head -2; "
        "echo rc=$?",
        "0000000   a  \\r  \\n   b  \\r  \\n  \\0\n0000007\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; rg -v foo v; echo rc=$?; "
        "rg -v foo < v; echo rc=$?",
        'rc=1\nbinary file matches (found "\\0" byte around offset 2)\nrc=0\n',
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; rg -vc bar v; rg -vc bar < v; "
        "rg -vc bar - < v; cat v | rg -vc bar",
        "1\n2\n2\n2\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; rg -vc --no-mmap bar v; "
        "rg -vc --no-mmap --mmap bar v; rg -vc --mmap --no-mmap bar v; "
        "rg -vc --mmap bar < v",
        "2\n1\n2\n2\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; ln -s v l; rg -vc bar l; "
        "rg -vc -E none bar v; rg -vc -E utf-8 bar v",
        "1\n1\n2\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; gzip -c v > v.gz; rg -z -vc bar v; "
        "rg -z -vc bar v.gz; rg --pre cat -vc bar v",
        "1\n2\n2\n",
        "",
        0,
    ),
    ("printf '\\357\\273\\277a \\0 foo\\n' > v; rg -vc bar v", "2\n", "", 0),
    (
        "printf 'a \\0 foo\\n' > v; mkdir d; rg -j1 -vc bar v v; "
        "rg -j1 -vc bar v d; rg -j1 -vc --mmap bar v d",
        "v:1\nv:1\nv:2\nv:1\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; rg -j1 -vc bar v nope; echo rc=$?",
        "v:2\nrc=2\n",
        "rg: nope: IO error for operation on nope: No such file or "
        "directory (os error 2)\n",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; rg -j1 -vc bar v - < v",
        "v:2\n<stdin>:2\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; "
        "rg -j1 -vc bar v v v v v v v v v v | uniq -c | tr -s ' '; "
        "rg -j1 -vc bar v v v v v v v v v v v | uniq -c | tr -s ' '",
        " 10 v:1\n 11 v:2\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; rg -vc bar v v; "
        "rg --sort path -vc bar v v; rg --stats -vc bar v v | head -2",
        "v:1\nv:1\nv:1\nv:1\nv:1\nv:1\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; "
        'rg -j1 --json -v foo v v | grep -c \'"type":"match"\'; '
        "rg -j1 --json --no-mmap -v foo v v | grep -c "
        '\'"type":"match"\'',
        "0\n2\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; mkdir d; cp v d; rg -vc bar d; "
        "echo rc=$?; rg --binary -vc bar d; rg --binary --mmap -vc bar d",
        "rc=1\nd/v:2\nd/v:1\n",
        "",
        0,
    ),
    (
        "mkdir d; { echo foo; "
        "yes "
        "................................................................ "
        "| head -1200; "
        "printf 'foo \\0\\n'; } > d/f; rg foo d; rg -l foo d; "
        "rg -c foo d; echo rc=$?; rg --mmap -c foo d; echo rc=$?; "
        "rg --stats -c foo d | sed -n '2,5p'",
        "d/f:foo\n"
        "d/f: WARNING: stopped searching binary file after match (found "
        '"\\0" byte around offset 78008)\n'
        "d/f\nrc=1\nrc=1\n1 matches\n1 matched lines\n"
        "1 files contained matches\n1 files searched\n",
        "",
        0,
    ),
    (
        "printf 'one\\nfoo \\0\\n' > f; for o in -B1 -C1 --passthru -A1; "
        "do rg $o foo f; echo rc=$?; rg $o foo < f; echo rc=$?; done",
        "rc=1\nrc=1\nrc=1\nrc=1\nrc=1\nrc=1\n"
        'binary file matches (found "\\0" byte around offset 8)\nrc=0\n'
        'binary file matches (found "\\0" byte around offset 8)\nrc=0\n',
        "",
        0,
    ),
    (
        "printf 'x\\0 foo\\n' > f; rg -B1 foo f; echo rc=$?; "
        "rg -B1 foo < f; echo rc=$?",
        'binary file matches (found "\\0" byte around offset 1)\nrc=0\nrc=1\n',
        "",
        0,
    ),
    (
        "printf 'one\\nfoo \\0\\n' > f; rg -c -B1 foo f; "
        "rg -l -B1 foo f; rg -B1 -o foo f; echo rc=$?; "
        "rg -U -B1 'foo.*\\n' f; echo rc=$?",
        "1\nf\nrc=1\nrc=1\n",
        "",
        0,
    ),
    (
        "{ echo foo; "
        "yes "
        "................................................................ "
        "| head -1200; "
        "printf 'bar\\0\\nfoo\\n'; } > f; rg foo f; rg foo < f; "
        "rg -A1 foo < f | cut -c1-9",
        "foo\nfoo\nfoo\n"
        'binary file matches (found "\\0" byte around offset 78007)\n'
        "foo\n.........\n--\nbinary fi\n",
        "",
        0,
    ),
    (
        "echo foo > a; echo foo > b; rg -j1 foo a nope b; echo rc=$?",
        "a:foo\nb:foo\nrc=2\n",
        "rg: nope: IO error for operation on nope: No such file or "
        "directory (os error 2)\n",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "rg foo a nope 2>&1; "
        "echo rc=$?; "
        "rg foo nope a nope2 2>&1; "
        "rg -c foo a nope 2>&1; "
        "rg -q foo a nope; "
        "echo rc=$?",
        "rg: nope: No such file or directory (os error 2)\n"
        "a:foo\n"
        "rc=2\n"
        "rg: nope: No such file or directory (os error 2)\n"
        "rg: nope2: No such file or directory (os error 2)\n"
        "a:foo\n"
        "rg: nope: No such file or directory (os error 2)\n"
        "a:1\n"
        "rc=0\n",
        "rg: nope: No such file or directory (os error 2)\n",
        0,
    ),
    (
        "mkdir d; "
        "printf 'foo\\n' > d/b; "
        "rg foo d nope 2>&1; "
        "rg --files d nope 2>&1; "
        "echo rc=$?",
        "rg: nope: No such file or directory (os error 2)\n"
        "d/b:foo\n"
        "rg: nope: No such file or directory (os error 2)\n"
        "d/b\n"
        "rc=2\n",
        "",
        0,
    ),
    (
        "printf '[z\\n' > bad; "
        "printf 'foo\\n' > a; "
        "rg --ignore-file bad foo a 2>&1; "
        "rg --ignore-file bad foo a nope 2>&1; "
        "rg --ignore-file bad --no-ignore-messages foo a 2>&1",
        "rg: bad: line 1: error parsing glob '[z': unclosed character class; "
        "missing ']'\n"
        "foo\n"
        "rg: bad: line 1: error parsing glob '[z': unclosed character class; "
        "missing ']'\n"
        "rg: nope: No such file or directory (os error 2)\n"
        "a:foo\n"
        "foo\n",
        "",
        0,
    ),
    (
        "mkdir -p d/z e; "
        "printf 'foo\\n' > d/a; "
        "printf '[z\\n' > d/z/.ignore; "
        "rg --stats zzz d 2>&1 | grep 'rg:\\|matches'; "
        "rg --json zzz d 2>&1 | cut -c1-26; "
        "cd e; "
        "rg --stats foo 2>&1 | grep 'rg:\\|matches'",
        "rg: d/z/.ignore: line 1: error parsing glob '[z': unclosed "
        "character class; "
        "missing ']'\n"
        "0 matches\n"
        "0 files contained matches\n"
        "rg: d/z/.ignore: line 1: e\n"
        '{"data":{"elapsed_total":{\n'
        "rg: No files were searched, which means ripgrep probably "
        "applied a filter you didn't expect.\n"
        "0 matches\n"
        "0 files contained matches\n",
        "",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg -l "
        "--type-add 'foo:f' -t foo NEEDLE; rg -l -t all --type-clear txt "
        "NEEDLE; echo $?; rg -l --type-clear py -t all NEEDLE; echo $?",
        "f\n2\n2\n",
        "rg: unrecognized file type: txt\nrg: No files were searched, which "
        "means ripgrep probably applied a filter you didn't expect.\nRunning "
        "with --debug will show why files are being skipped.\n",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg -c "
        "--count-matches NEEDLE f; rg --count-matches -l NEEDLE f; rg -l -c "
        "NEEDLE f; rg --files -c NEEDLE; rg -c --files; rg --type-list -l "
        "NEEDLE",
        "3\nf\n2\nf:2\nf\nf\n",
        "",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg "
        "--json -c NEEDLE f; rg -c --json -q NEEDLE f | grep -c summary",
        "2\n1\n",
        "",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg -m 0 "
        "NEEDLE f; echo $?; rg -m 0 '(' f; echo $?; rg -m 0 --files; rg -m 0 "
        "-t nosuch x f; echo $?",
        "1\n1\nf\n2\n",
        "rg: unrecognized file type: nosuch\n",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg "
        "--stats -m 1 -A 2 NEEDLE f | grep -v seconds; rg --stats -M 5 "
        "NEEDLE f | head -n 2",
        "a NEEDLE b NEEDLE\nfoo\nbar NEEDLE\n\n3 matches\n2 matched lines\n1 "
        "files contained matches\n1 files searched\n33 bytes printed\n33 "
        "bytes searched\n[Omitted long line with 2 matches]\n[Omitted long "
        "line with 1 matches]\n",
        "",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg "
        "--column -v -C1 NEEDLE f; rg -b -o --column -v -C1 NEEDLE f; rg "
        "--vimgrep -v -C1 NEEDLE f",
        "1-3-a NEEDLE b NEEDLE\n2:foo\n3-5-bar NEEDLE\n4:baz\n1-3-2-NEEDLE\n"
        "1-12-11-NEEDLE\n2:18:foo\n3-5-26-NEEDLE\n4:33:baz\nf-1-3-a NEEDLE b "
        "NEEDLE\nf-1-12-a NEEDLE b NEEDLE\nf:2:foo\nf-3-5-bar NEEDLE\n"
        "f:4:baz\n",
        "",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; gzip f; "
        "rg -c --pre head -z NEEDLE f.gz; rg -c -z --pre cat NEEDLE f.gz; "
        "echo $?; rg -c -z --pre cat --no-pre NEEDLE f.gz; echo $?; rg -c -z "
        "--pre cat --pre '' NEEDLE f.gz; echo $?; rg -c --pre cat -z --pre '' "
        "NEEDLE f.gz; rg -c -z --pre cat --pre '' -z NEEDLE f.gz; rg -c -z "
        "--pre '' NEEDLE f.gz",
        "2\n1\n1\n1\n2\n2\n2\n",
        "",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg "
        '--json --path-separator : baz ./f | grep -o \'"text":"./f"\'; rg '
        "--path-separator : -l baz ./f",
        '"text":"./f"\n"text":"./f"\n"text":"./f"\n.:f\n',
        "",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg "
        "--null-data --no-crlf -c NEEDLE f | tr '\\0' @; echo; rg "
        "--null-data --crlf -c NEEDLE f | od -An -c; rg --null-data --crlf "
        "--no-crlf -c NEEDLE f",
        "1@\n   2  \\r  \\n\n2\n",
        "",
        0,
    ),
    (
        "printf 'a NEEDLE b NEEDLE\\nfoo\\nbar NEEDLE\\nbaz\\n' > f; rg -v "
        "--stop-on-nonmatch -P NEEDLE f; echo --; rg -c --stop-on-nonmatch "
        "NEEDLE f; rg -P -o '.*?E' f | head -n 2",
        "foo\n--\n1\na NE\nE\n",
        "",
        0,
    ),
    (
        "mkdir -p a/b; echo 'x' > a/b/f; echo b > a/.ignore; rg -l x a; echo "
        "$?; rg -l --no-ignore-dot x a; rg -l -u --ignore-dot x a; echo $?; "
        "rg -l --no-ignore --ignore x a; echo $?",
        "1\na/b/f\n1\n1\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_RG)
async def test_rg_answers_as_ripgrep_does(line, stdout, stderr, status):
    # Outputs from ripgrep 14.1.1 (debian:stable-slim), each line in a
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


GNU_RG_ACROSS = [
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg --sort path foo .",
        "./a:foo\n./m/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'a\\n' > a; printf 'a\\n' > m/b; : > p; "
        "rg -v --stats -f p a m nope; echo rc=$?; "
        "rg -v -f p -t nosuch a m; echo rc=$?",
        "rc=1\nrc=2\n",
        "rg: unrecognized file type: nosuch\n",
        0,
    ),
    (
        "printf 'foo\\nbar\\n' > a; "
        "printf 'bar\\nfoo\\n' > m/b; "
        "rg -j1 -nU $'foo\\nbar' a m; "
        "rg $'foo\\nbar' a m; echo rc=$?",
        "a:1:foo\na:2:bar\nrc=2\n",
        NEWLINE_REFUSED,
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 foo a m/b",
        "a:foo\nm/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg --sort path -c foo .",
        "./a:1\n./m/b:1\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg --sort path -l foo .",
        "./a\n./m/b\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg --sort path --files .",
        "./a\n./m/b\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -q foo .; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -q nope .; "
        "echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -q foo a m/b; "
        "echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 --stats foo a m/b | grep -v second",
        "a:foo\n"
        "m/b:foo\n"
        "\n"
        "2 matches\n"
        "2 matched lines\n"
        "2 files contained matches\n"
        "2 files searched\n"
        "14 bytes printed\n"
        "12 bytes searched\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 --stats -q foo a m/b | grep -v second",
        "\n"
        "2 matches\n"
        "2 matched lines\n"
        "2 files contained matches\n"
        "2 files searched\n"
        "0 bytes printed\n"
        "12 bytes searched\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg --sort path --stats foo . | grep -v second",
        "./a:foo\n"
        "./m/b:foo\n"
        "\n"
        "2 matches\n"
        "2 matched lines\n"
        "2 files contained matches\n"
        "2 files searched\n"
        "18 bytes printed\n"
        "12 bytes searched\n",
        "",
        0,
    ),
    (
        "printf 'a\\nfoo\\nb\\n' > a; "
        "printf 'c\\nfoo\\nd\\n' > m/b; "
        "rg -j1 -C1 foo a m/b",
        "a-a\na:foo\na-b\n--\nm/b-c\nm/b:foo\nm/b-d\n",
        "",
        0,
    ),
    (
        "printf 'a\\nfoo\\nb\\n' > a; "
        "printf 'c\\nfoo\\nd\\n' > m/b; "
        "rg --sort path -C1 foo .",
        "./a-a\n./a:foo\n./a-b\n--\n./m/b-c\n./m/b:foo\n./m/b-d\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > m/b; rg foo nope m/b; echo rc=$?",
        "m/b:foo\nrc=2\n",
        "rg: nope: No such file or directory (os error 2)\n",
        0,
    ),
    (
        "printf 'foo\\n' > m/b; rg --no-messages foo nope m/b; echo rc=$?",
        "m/b:foo\nrc=2\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg --type-list | head -2",
        "ada: *.adb, *.ads\nagda: *.agda, *.lagda\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a.txt; "
        "printf 'foo\\n' > m/b.txt; "
        "printf 'foo\\n' > m/c.py; "
        "rg --sort path -g '*.txt' foo .",
        "./a.txt:foo\n./m/b.txt:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a.txt; "
        "printf 'foo\\n' > m/b.txt; "
        "printf 'foo\\n' > m/c.py; "
        "rg --sort path -t py foo .",
        "./m/c.py:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "mkdir m/s; "
        "printf 'foo\\n' > m/s/b; "
        "rg --sort path --max-depth 2 foo .",
        "./a:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nfoo\\n' > m/b; "
        "rg --sort path -m1 foo .",
        "./a:foo\n./m/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo foo\\n' > m/b; "
        "rg --sort path --count-matches foo .",
        "./a:1\n./m/b:2\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'bar\\n' > m/b; "
        "rg --sort path --files-without-match foo .",
        "./m/b\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > m/b; printf 'foo\\n' > m/.h; rg --sort path foo m",
        "m/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > m/b; "
        "printf 'foo\\n' > m/.h; "
        "rg --sort path --hidden foo .",
        "./m/.h:foo\n./m/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\n' > m/b; "
        "printf 'm/b\\n' > .ignore; "
        "rg --sort path foo .",
        "./a:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\n' > m/b; "
        "printf 'b\\n' > m/.ignore; "
        "rg --sort path foo .",
        "./a:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\n' > m/b; "
        "printf 'b\\n' > .ignore; "
        "rg --sort path -u foo .",
        "./a:foo\n./m/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 -n foo a m/b",
        "a:1:foo\nm/b:1:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 --vimgrep foo a m/b",
        "a:1:1:foo\nm/b:1:1:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        'rg -j1 --json foo a m/b | grep -o \'"type":"[a-z]*"\'',
        '"type":"begin"\n'
        '"type":"match"\n'
        '"type":"end"\n'
        '"type":"begin"\n'
        '"type":"match"\n'
        '"type":"end"\n'
        '"type":"summary"\n',
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\nbar\\n' > m/b; rg -j1 -o oo a m/b",
        "a:oo\nm/b:oo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 -v foo a m/b",
        "m/b:bar\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 --null -l foo a m/b | od -c | head -2",
        "0000000   a  \\0   m   /   b  \\0\n0000006\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 -H foo a m/b; "
        "rg -j1 -I foo a m/b",
        "a:foo\nm/b:foo\nfoo\nfoo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 --heading foo a m/b",
        "a\nfoo\n\nm/b\nfoo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 --no-heading foo a m/b",
        "a:foo\nm/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\nbar\\n' > m/b; "
        "rg -j1 --passthru foo a m/b",
        "a:foo\nm/b:foo\nm/b-bar\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; printf 'foo\\n' > m/b; rg -j1 foo - m/b < a",
        "<stdin>:foo\nm/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\n' > m/b; "
        "rg --sort path --one-file-system foo .",
        "./a:foo\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'foo\\n' > m/b; "
        "rg --sort path --one-file-system foo m",
        "m/b:foo\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; cp v m/v; rg -j1 -vc bar v m/v; "
        "rg -j1 --no-mmap -vc bar v m/v",
        "v:1\nm/v:1\nv:2\nm/v:2\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; cp v m/v; mkdir d; "
        "rg -j1 -vc bar v m/v d; rg -j1 --mmap -vc bar v m/v d",
        "v:2\nm/v:2\nv:1\nm/v:1\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; cp v m/v; rg -j1 -vc bar v m/v nope; "
        "echo rc=$?",
        "v:2\nm/v:2\nrc=2\n",
        "rg: nope: IO error for operation on nope: No such file or "
        "directory (os error 2)\n",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; cp v m/v; "
        "rg --sort path -vc bar v m/v; "
        "rg --sort path --no-mmap -vc bar v m/v",
        "v:1\nm/v:1\nv:2\nm/v:2\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; cp v m/v; mkdir d; "
        "rg -qv foo v m/v; echo rc=$?; "
        "rg -qv --no-mmap foo v m/v; echo rc=$?; "
        "rg -qv foo v m/v d; echo rc=$?; "
        "rg -qx ' foo' v m/v; echo rc=$?; "
        "rg -qx ' foo' v - m/v < v; echo rc=$?",
        "rc=1\nrc=0\nrc=0\nrc=1\nrc=0\n",
        "",
        0,
    ),
    (
        "printf 'a \\0 foo\\n' > v; cp v m/v; rg -j1 -vc bar v - m/v < v",
        "v:2\n<stdin>:2\nm/v:2\n",
        "",
        0,
    ),
    (
        "printf 'one\\nfoo \\0\\n' > f; cp f m/f; rg -j1 -B1 foo f m/f; "
        "echo rc=$?",
        "rc=1\n",
        "",
        0,
    ),
    (
        "printf 'foo \\0\\n' > n; "
        "printf 'foo\\nx \\0\\n' > p; "
        "printf 'foo\\n' > t; "
        "cp n p t m; "
        "rg --sort path foo .; "
        "rg --sort path -c foo; "
        "rg --sort path -l foo .",
        "./m/t:foo\n./t:foo\nm/t:1\nt:1\n./m/t\n./t\n",
        "",
        0,
    ),
    (
        "printf 'foo \\0\\n' > n; "
        "printf 'foo\\nx \\0\\n' > p; "
        "printf 'foo\\n' > t; "
        "cp n p t m; "
        "rg foo . | sort; "
        "rg -c foo | sort; "
        "rg -l foo . | sort",
        "./m/t:foo\n./t:foo\nm/t:1\nt:1\n./m/t\n./t\n",
        "",
        0,
    ),
    (
        "printf 'foo \\0\\n' > n; "
        "printf 'foo\\nx \\0\\n' > p; "
        "printf 'foo\\n' > t; "
        "cp n p t m; "
        "rg --sort path --files-without-match foo; "
        "echo rc=$?; "
        "rg --sort path -c --include-zero zzz; "
        "echo rc=$?; "
        "rg -v -g n zzz; "
        "echo rc=$?",
        "rc=0\nm/t:0\nt:0\nrc=1\nrc=1\n",
        "",
        0,
    ),
    (
        "printf 'foo \\0\\n' > n; "
        "printf 'foo\\nx \\0\\n' > p; "
        "printf 'foo\\n' > t; "
        "cp n p t m; "
        "rg --sort path foo n . m/n; "
        "rg --sort path --binary -c foo .",
        'n: binary file matches (found "\\0" byte around offset 4)\n'
        "./m/t:foo\n"
        "./t:foo\n"
        'm/n: binary file matches (found "\\0" byte around offset 4)\n'
        "./m/n:1\n"
        "./m/p:1\n"
        "./m/t:1\n"
        "./n:1\n"
        "./p:1\n"
        "./t:1\n",
        "",
        0,
    ),
    (
        "printf 'foo \\0\\n' > n; "
        "printf 'foo\\nx \\0\\n' > p; "
        "printf 'foo\\n' > t; "
        "cp n p t m; "
        "rg -j1 --stats foo . | grep 'match\\|searched$'",
        "2 matches\n"
        "2 matched lines\n"
        "2 files contained matches\n"
        "6 files searched\n"
        "8 bytes searched\n",
        "",
        0,
    ),
    (
        "printf 'foo\\n' > a; "
        "printf 'bar\\n' > m/b; "
        "rg foo a m/nope m/b 2>&1; "
        "echo rc=$?; "
        "rg foo nope m a 2>&1; "
        "rg --files m/b nope 2>&1",
        "rg: m/nope: No such file or directory (os error 2)\n"
        "a:foo\n"
        "rc=2\n"
        "rg: nope: No such file or directory (os error 2)\n"
        "a:foo\n"
        "rg: nope: No such file or directory (os error 2)\n"
        "m/b\n",
        "",
        2,
    ),
    (
        "printf 'foo\\n' > a; "
        "rg foo a m/nope | head -n 1; "
        "echo ${PIPESTATUS[0]}",
        "a:foo\n2\n",
        "rg: m/nope: No such file or directory (os error 2)\n",
        0,
    ),
    (
        "printf '[z\\n' > bad; "
        "printf 'foo\\n' > a; "
        "rg --ignore-file bad foo a m/nope 2>&1",
        "rg: bad: line 1: error parsing glob '[z': unclosed character class; "
        "missing ']'\n"
        "rg: m/nope: No such file or directory (os error 2)\n"
        "a:foo\n",
        "",
        2,
    ),
    (
        "mkdir d m/y; "
        "printf 'foo\\n' > d/a; "
        "printf 'foo\\n' > m/t; "
        "printf '[x\\n' > m/y/.ignore; "
        "rg --stats zzz d m 2>&1 | grep 'rg:\\|matches'; "
        "rg --json zzz m d 2>&1 | cut -c1-26",
        "rg: m/y/.ignore: line 1: error parsing glob '[x': unclosed "
        "character class; "
        "missing ']'\n"
        "0 matches\n"
        "0 files contained matches\n"
        "rg: m/y/.ignore: line 1: e\n"
        '{"data":{"elapsed_total":{\n',
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout", "stderr", "status"), GNU_RG_ACROSS)
async def test_rg_across_mounts_answers_as_ripgrep(
    line, stdout, stderr, status
):
    # Outputs from ripgrep 14.1.1 (debian:stable-slim), each line in a fresh
    # directory holding a directory m, which mirage mounts on its own, as a
    # second device would be.
    ws = Workspace(
        {"/data": RAMVFS(), "/data/m": RAMVFS()}, mode=MountMode.WRITE
    )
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


GNU_RG_REFUSALS = [
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; rg . d; echo rc=$?",
        "d/g:b\nrc=2\n",
        "rg: d/f: Permission denied (os error 13)\n",
        0,
    ),
    (
        [
            ("read", "/d/f", "EACCES"),
        ],
        "mkdir d; printf a > d/f; printf b > d/g; rg -l . d; echo rc=$?",
        "d/g\nrc=2\n",
        "rg: d/f: Permission denied (os error 13)\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_RG_REFUSALS
)
async def test_rg_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from ripgrep 14.1.1 (debian:stable-slim) run as an unprivileged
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
@pytest.mark.parametrize("path", ["/a", "/"])
async def test_unstarted_output_releases_the_search_engine(monkeypatch, path):
    opened = []
    initialize = OpenStream.__init__

    def track(stream, kind, config):
        initialize(stream, kind, config)
        if kind == "rg":
            opened.append(stream)

    monkeypatch.setattr(OpenStream, "__init__", track)
    readdir, stat, _, read = _make_backend({"/a": b"needle\n"})
    output, _ = await rg_generic(
        [_spec(path)],
        ["needle"],
        Context(),
        readdir=readdir,
        stat=stat,
        read=read,
    )
    assert isinstance(output, OutputStream)
    assert len(opened) == 1 and opened[0].live
    await output.aclose()
    assert not opened[0].live


@pytest.mark.asyncio
async def test_follow_judges_a_link_against_exclude_by_its_walked_name():
    # A mount's exclude matches the name the walk finds, as grep's
    # --exclude does, so a link is judged by its own name, not its target's.
    ws = Workspace(
        {
            "/data": (
                RAMVFS(),
                MountMode.WRITE,
                {"@all": Limit(exclude=("*.gguf",))},
            )
        },
        mode=MountMode.WRITE,
    )
    try:
        seeded = await ws.shell(
            "cd /data && printf 'needle\\n' > weights.gguf"
            " && printf 'needle\\n' > notes.txt"
            " && ln -s weights.gguf link.txt && ln -s notes.txt link.gguf"
        )
        assert seeded.exit_code == 0, seeded.stderr
        found = await ws.shell("rg -L --sort path needle /data")
        assert (
            found.stdout == b"/data/link.txt:needle\n/data/notes.txt:needle\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_excluded_ignore_file_still_gives_rg_its_rules():
    # ripgrep 14.1.1 reads a .ignore its own -g '!.ignore' leaves out for
    # its rules; a mount's exclude leaves it out the same way.
    ws = Workspace(
        {
            "/data": (
                RAMVFS(),
                MountMode.WRITE,
                {"@all": Limit(exclude=(".ignore",))},
            )
        },
        mode=MountMode.WRITE,
    )
    try:
        seeded = await ws.shell(
            "printf 'needle\\n' > /data/a.txt"
            " && printf 'needle\\n' > /data/b.txt"
            " && printf 'a.txt\\n' > /data/.ignore"
        )
        assert seeded.exit_code == 0, seeded.stderr
        found = await ws.shell("rg --sort path needle /data")
        assert found.stdout == b"/data/b.txt:needle\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_refused_folder_is_not_listed_to_word_the_empty_search():
    # A search of the cwd that found no file walks the whole listing, to say
    # whether there was one, and leaves out a folder already refused.
    readdir, stat, _, read = _make_backend({"/sub/nested.txt": b"nested\n"})
    refused = FolderRefused("index went away")
    listed: list[str] = []

    async def list_dir(path):
        listed.append(path.virtual)
        return await readdir(path)

    async def enter(folder):
        return refused

    async def inputs(*_, **__):
        return SearchInputs(
            read=read,
            readdir=list_dir,
            stat=stat,
            settled=lambda folder: refused,
            enter=enter,
            unpruned=(list_dir, stat),
        )

    cwd = PathSpec(
        vfs_path="sub", virtual="/sub", directory="/sub", raw_path=""
    )
    output, io = await rg_generic(
        [cwd],
        ["nested"],
        Context(cwd=cwd),
        readdir=list_dir,
        stat=stat,
        read=read,
        binding=SearchBinding("none", inputs),
    )
    assert await _drain_async(output) == b""
    assert b"index went away" in await _drain_async(io.stderr)
    assert (io.exit_code, listed) == (2, [])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "code", "out", "err"),
    [
        ("rg -H a $'g\\xff'", 0, b"g\xff:a\n", b""),
        (
            "rg a $'no\\xff'",
            2,
            b"",
            b"rg: no\xef\xbf\xbd: IO error for operation on no\xef\xbf\xbd: "
            b"No such file or directory (os error 2)\n",
        ),
    ],
)
async def test_a_name_that_is_not_utf8_is_raw_in_a_row_and_replaced_in_words(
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
