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

import asyncio
import errno
import logging
from collections.abc import AsyncIterator
from functools import partial
from unittest.mock import AsyncMock

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.errors.types import CommandTimeoutError
from mirage.io.spool import ByteSpool
from mirage.io.types import ByteSource, materialize
from mirage.shell.console import Channel, JobConsole
from mirage.shell.descriptors import FileDescription, Recorder
from mirage.types import FileStat, PathSpec
from mirage.workspace.dispatcher.dispatcher import Dispatcher
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.create import sole_stream
from mirage.workspace.executor.redirect import JobRoute, PipeRecorder
from mirage.workspace.session.session import SessionState
from tests.fixtures.fault_ram import FaultRAM
from tests.fixtures.shell_lines import shell_lines


async def _workspace() -> Workspace:
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir -p /data")
    return ws


async def _out(ws: Workspace, cmd: str) -> str:
    io = await ws.shell(cmd)
    return (io.stdout or b"").decode()


@pytest.mark.asyncio
async def test_redirect_target_expands_after_cd_in_list():
    # The parser hoists the trailing redirect over the && list; the
    # target must still expand with the cwd the last command sees.
    ws = await _workspace()
    await ws.shell("cd /data && echo hi > OUT")
    assert await _out(ws, "cat /data/OUT") == "hi\n"


@pytest.mark.asyncio
async def test_a_streamed_redirect_leaves_a_file_its_command_wrote():
    # `> f` is opened before the command runs; one that writes f itself
    # and prints nothing keeps what it wrote.
    ws = await _workspace()
    await ws.shell("shuf -i 1-1 -o /data/out > /data/out")
    assert await _out(ws, "cat /data/out") == "1\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "seq 1 2000 | awk '{print}' > /data/out",
        "seq 1 2000 | sed s/1/x/ > /data/out",
        "seq 1 2000 | tee /data/copy > /data/out",
        "{ seq 1 1000; seq 1001 2000; } > /data/out",
        "for i in 1 2; do seq 1 1000; done > /data/out",
        "f() { seq 1 2000; }; f > /data/out",
    ],
)
async def test_output_goes_into_its_file_as_it_is_written(line, monkeypatch):
    held: list[int] = []
    record = Recorder._record

    async def spy(self, key, data):
        if isinstance(self, PipeRecorder) and key == Channel.STDOUT:
            held.append(len(data))
        await record(self, key, data)

    monkeypatch.setattr(Recorder, "_record", spy)
    ws = await _workspace()
    io = await ws.shell(line)
    assert io.exit_code == 0
    assert held == []
    assert (await _out(ws, "wc -l /data/out")).split()[0] == "2000"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,status,content,stderr",
    [
        ("{ seq 3; wc -l < /data/f; } > /data/f", 0, "1\n2\n3\n3\n", ""),
        ("{ echo A; head -n 1 /data/link; } > /data/f", 0, "A\nA\n", ""),
        ("{ echo A; echo B >> /data/f; echo C; } > /data/f", 0, "A\nC\n", ""),
        (
            "for f in /data/a /data/f; do cat $f; done > /data/f",
            1,
            "a\n",
            "cat: /data/f: input file is output file\n",
        ),
        (
            "{ echo A; grep A /data/link; } > /data/f",
            2,
            "A\n",
            "grep: /data/link: input file is also the output\n",
        ),
        ("f() { seq 3; return 4; }; f > /data/f", 4, "1\n2\n3\n", ""),
        ("( echo A; exit 3 ) > /data/f", 3, "A\n", ""),
        (
            "{ echo A; wc -c < /data/f; echo B; wc -c < /data/f; echo C; }"
            " > /data/f",
            0,
            "A\n2\nB\n6\nC\n",
            "",
        ),
        ("{ echo BBBB >> /data/f; echo A; } > /data/f", 0, "A\nBB\n", ""),
        (
            "( echo A; grep A /data/f ) > /data/f",
            2,
            "A\n",
            "grep: /data/f: input file is also the output\n",
        ),
        (
            "( echo A; cat /data/f ) > /data/f",
            1,
            "A\n",
            "cat: /data/f: input file is output file\n",
        ),
        ("( echo A; exec > /data/g; cat /data/f ) > /data/f", 0, "A\n", ""),
    ],
)
async def test_an_op_on_a_streamed_file_finds_what_was_written(
    line, status, content, stderr
):
    ws = await _workspace()
    await ws.shell("echo a > /data/a; ln -s /data/f /data/link")
    io = await ws.shell(line)
    assert io.exit_code == status
    assert await io.stderr_str() == stderr
    assert await _out(ws, "cat /data/f") == content


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,files",
    [
        (
            "{ echo a; mv /data/lnk2 /data/lnk; echo b; } > /data/lnk",
            {"/data/open": "a\nb\n", "/data/other": "keep\n"},
        ),
        (
            "{ echo a; ln -sfn other /data/lnk; echo b; } > /data/lnk",
            {"/data/open": "a\nb\n", "/data/other": "keep\n"},
        ),
        (
            "{ echo A; ln -s open /data/x; mv /data/x /data/lnk; echo C; }"
            " > /data/lnk",
            {"/data/open": "A\nC\n"},
        ),
        (
            "{ echo AAAA; rm /data/lnk; echo C; } > /data/lnk",
            {"/data/open": "AAAA\nC\n", "/data/lnk": None},
        ),
        (
            "mkdir /data/s/t; ln -s /data/s/t /data/tl;"
            " { echo A; wc -l < /data/tl/../f; echo B; } > /data/tl/../f",
            {"/data/s/f": "A\n1\nB\n", "/data/f": "z\n"},
        ),
        (
            "mkdir -p /data/d /data/o/t; ln -s /data/d /data/q;"
            " ln -s /data/o/t /data/x;"
            " { echo A; mv -T /data/q/../x /data/q; echo B; } > /data/o/x",
            {"/data/o/x": "A\nB\n"},
        ),
        ("{ echo AAAA; rm /data/f; echo C; } > /data/f", {"/data/f": None}),
        (
            "{ echo AAAA; mv /data/f /data/g; echo C; } > /data/f",
            {"/data/f": None, "/data/g": "AAAA\nC\n"},
        ),
        (
            "{ echo A; mv /data/f /data/g; mv /data/g /data/h; echo B; }"
            " > /data/f",
            {"/data/f": None, "/data/h": "A\nB\n"},
        ),
        (
            "{ echo A; mv /data/other /data/open; echo C; } > /data/lnk",
            {"/data/open": "keep\n", "/data/other": None},
        ),
        (
            "{ echo A; rm /data/f; ls /nonexist; echo C; } > /data/f 2>&1",
            {"/data/f": None},
        ),
        (
            "{ echo A; mv /data/f /data/g; wc -l < /data/g; echo B; }"
            " > /data/f",
            {"/data/f": None, "/data/g": "A\n1\nB\n"},
        ),
        (
            "{ echo A; mv /data/f /data/g; date +x; echo B; } > /data/f",
            {"/data/f": None, "/data/g": "A\nx\nB\n"},
        ),
        (
            "{ echo A; mv /data/f /data/g; echo B; } >> /data/f",
            {"/data/f": None, "/data/g": "z\nA\nB\n"},
        ),
        (
            "{ echo A; mv /data/s /data/s2; echo C; } > /data/s/f",
            {"/data/s/f": None, "/data/s2/f": "A\nC\n"},
        ),
        (
            "{ echo A; rm -r /data/s; echo C; } > /data/s/f",
            {"/data/s/f": None},
        ),
        (
            "{ echo AAAA; rm /data/f; echo new > /data/f; echo C; } > /data/f",
            {"/data/f": "new\n"},
        ),
        (
            "{ echo AAAA; mv /data/other /data/f; echo C; } > /data/f",
            {"/data/f": "keep\n"},
        ),
        (
            "{ echo AAAA; mv /data/f /e/g; echo C; } > /data/f",
            {"/data/f": None, "/e/g": "AAAA\n"},
        ),
        (
            "{ echo AAAA; cp /data/other /data/f; echo C; } > /data/f",
            {"/data/f": "keep\nC\n"},
        ),
    ],
)
async def test_a_streamed_redirect_writes_the_file_it_opened(line, files):
    ws = Workspace({"/": RAMVFS(), "/e/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell(
        "mkdir -p /data/s; echo keep > /data/other; echo o > /data/open;"
        " ln -s open /data/lnk; ln -s other /data/lnk2; echo z > /data/f"
    )
    io = await ws.shell(line)
    assert io.exit_code == 0
    assert await io.stderr_str() == ""
    for path, content in files.items():
        read = await ws.shell(f"cat {path}")
        if content is None:
            assert read.exit_code == 1, path
        else:
            assert await read.stdout_str() == content, path


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,status,stderr,path,content",
    [
        (
            "{ echo x; mv /data/f /data/g; cat /data/g; } > /data/f",
            1,
            "cat: /data/g: input file is output file\n",
            "/data/g",
            "x\n",
        ),
        (
            "( echo x; { mv /data/f /data/g; cat /data/g; }; ) > /data/f",
            1,
            "cat: /data/g: input file is output file\n",
            "/data/g",
            "x\n",
        ),
        (
            "{ echo A; rm /data/f; echo new > /data/f; cat /data/f; }"
            " > /data/f",
            0,
            "",
            "/data/f",
            "new\n",
        ),
        (
            "{ echo A; mv /data/f /data/nope/g; echo C; } > /data/f",
            0,
            "mv: cannot move '/data/f' to '/data/nope/g':"
            " No such file or directory\n",
            "/data/f",
            "A\nC\n",
        ),
    ],
)
async def test_a_streamed_redirect_is_judged_by_the_file_it_writes(
    line, status, stderr, path, content
):
    ws = await _workspace()
    await ws.shell("echo z > /data/f")
    io = await ws.shell(line)
    assert io.exit_code == status
    assert await io.stderr_str() == stderr
    assert await _out(ws, f"cat {path}") == content


# A read before the first byte leaves the file empty, so what comes after
# still lands as one stream, not as blocks a store would rewrite the file
# for one after another.
@pytest.mark.asyncio
async def test_a_read_of_an_empty_target_keeps_its_one_stream(monkeypatch):
    ops: list[str] = []
    dispatch = Dispatcher.dispatch

    async def spy(self, name, path, /, **kwargs):
        ops.append(name)
        return await dispatch(self, name, path, **kwargs)

    monkeypatch.setattr(Dispatcher, "dispatch", spy)
    ws = await _workspace()
    io = await ws.shell(
        "{ wc -c < /data/f > /dev/null; seq 1 300000; } > /data/f"
    )
    assert io.exit_code == 0
    assert "pwrite" not in ops
    assert (await _out(ws, "wc -l < /data/f")).strip() == "300000"


# Another description streaming the same file keeps the claim, so a
# resumed writer takes windows instead of replacing what that stream writes.
@pytest.mark.asyncio
async def test_a_resumed_writer_into_a_file_another_streams_takes_windows(
    monkeypatch,
):
    ops: list[str] = []
    dispatch = Dispatcher.dispatch

    async def spy(self, name, path, /, **kwargs):
        ops.append(name)
        return await dispatch(self, name, path, **kwargs)

    monkeypatch.setattr(Dispatcher, "dispatch", spy)
    ws = await _workspace()
    other = FileDescription(PathSpec.from_str_path("/data/f"))
    async with sole_stream(ws._dispatcher.dispatch, other):
        io = await ws.shell(
            "{ wc -c < /data/f > /dev/null; seq 1 3000; } > /data/f"
        )
    assert io.exit_code == 0
    assert "pwrite" in ops
    assert (await _out(ws, "wc -l < /data/f")).strip() == "3000"


@pytest.mark.asyncio
async def test_cat_and_grep_refuse_their_own_output_file_as_gnu_does():
    ws = await _workspace()
    await ws.shell("echo x > /data/f")
    io = await ws.shell("cat /data/f >> /data/f")
    assert io.exit_code == 1
    assert await io.stderr_str() == "cat: /data/f: input file is output file\n"
    io = await ws.shell("grep -c x /data/f >> /data/f")
    assert io.exit_code == 0
    io = await ws.shell("grep x /data/f >> /data/f")
    assert io.exit_code == 2
    assert await io.stderr_str() == (
        "grep: /data/f: input file is also the output\n"
    )
    assert await _out(ws, "cat /data/f") == "x\n1\n"
    io = await ws.shell("cat /data/f > /data/f")
    assert io.exit_code == 0
    assert await _out(ws, "cat /data/f") == ""


@pytest.mark.asyncio
async def test_redirect_captures_only_last_command():
    ws = await _workspace()
    out = await _out(ws, "echo one && echo two > /data/f")
    assert out == "one\n"
    assert await _out(ws, "cat /data/f") == "two\n"


@pytest.mark.asyncio
async def test_redirect_short_circuit_and():
    ws = await _workspace()
    io = await ws.shell("false && echo never > /data/f3")
    assert io.exit_code == 1
    io = await ws.shell("test -f /data/f3")
    assert io.exit_code == 1


@pytest.mark.asyncio
async def test_redirect_short_circuit_or():
    ws = await _workspace()
    await ws.shell("false || echo fallback > /data/f4")
    assert await _out(ws, "cat /data/f4") == "fallback\n"


@pytest.mark.asyncio
async def test_redirect_chain_compounds():
    # Each redirect re-associates independently, so a multi-redirect
    # chain executes left to right instead of hoisting.
    ws = await _workspace()
    out = await _out(
        ws,
        "echo a > /data/c && echo b >> /data/c && cat /data/c"
        " && wc -l < /data/c",
    )
    assert out == "a\nb\n2\n"


@pytest.mark.asyncio
async def test_redirect_group_keeps_whole_body():
    # Compound bodies are real bash group redirects, not hoists.
    ws = await _workspace()
    await ws.shell("{ echo g1; echo g2; } > /data/grp")
    assert await _out(ws, "cat /data/grp") == "g1\ng2\n"


@pytest.mark.asyncio
async def test_redirect_subshell_keeps_whole_body():
    ws = await _workspace()
    await ws.shell("(echo s1; echo s2) > /data/subq")
    assert await _out(ws, "cat /data/subq") == "s1\ns2\n"


@pytest.mark.asyncio
async def test_redirect_pipeline_right_side():
    ws = await _workspace()
    out = await _out(
        ws, "echo x && echo y | tr a-z A-Z > /data/up && cat /data/up"
    )
    assert out == "x\nY\n"


@pytest.mark.asyncio
async def test_stdin_redirect_binds_last_command():
    ws = await _workspace()
    await ws.shell("printf 'l1\\nl2\\n' | tee /data/seed > /dev/null")
    out = await _out(ws, "echo lead && wc -l < /data/seed")
    assert out == "lead\n2\n"


# A trailing redirect binds to the command it follows, whatever the
# parse wrapped it around: a pipeline in an &&/|| list, a list the parse
# pulled into a pipeline's first stage, a pipeline pulled in the same way,
# and a `!`. Every row is GNU bash 5.2 in debian:stable-slim; PS prints
# $? and PIPESTATUS.
PS = '; echo "rc=$? ps=${PIPESTATUS[*]}"'
BINDS = [
    ("true && printf 'x\\n' | cat < /data/b.txt", "1\n2\n3\n", "", 0),
    ("true && printf 'x\\n' | wc -l < /dev/null", "0\n", "", 0),
    ("false || printf 'x\\n' | cat < /dev/null", "", "", 0),
    ("(cd /data && printf 'x\\n' | cat < b.txt)", "1\n2\n3\n", "", 0),
    ("true && printf 'x\\n' | cat | cat < /data/b.txt", "1\n2\n3\n", "", 0),
    ("false && true || printf 'x\\n' | cat < /data/b.txt", "1\n2\n3\n", "", 0),
    (
        "true && printf 'x\\n' | cat < /nonexistent" + PS,
        "rc=1 ps=0 1\n",
        "bash: line 1: /nonexistent: No such file or directory\n",
        0,
    ),
    (
        "true && printf 'x\\n' | cat < /data/b.txt && echo after",
        "1\n2\n3\nafter\n",
        "",
        0,
    ),
    (
        "f() { true && printf 'x\\n' | cat < /data/b.txt; }; f",
        "1\n2\n3\n",
        "",
        0,
    ),
    (
        "true && { echo e1 >&2; echo o; } | { cat; echo e2 >&2; } 2> /data/e;"
        " echo ---; cat /data/e",
        "o\n---\ne2\n",
        "e1\n",
        0,
    ),
    (
        "false || { echo e1 >&2; echo o; } | { cat; echo e2 >&2; } 2>&1",
        "o\ne2\n",
        "e1\n",
        0,
    ),
    ("true && printf 'x\\n' | cat <<EOF\nH\nEOF", "H\n", "", 0),
    ("true && { printf 'x\\n' | cat; } < /data/b.txt", "x\n", "", 0),
    ("true && (printf 'x\\n' | cat) < /data/b.txt", "x\n", "", 0),
    (
        "true && printf 'x\\n' | cat < /data/b.txt | tr 3 Z" + PS,
        "1\n2\nZ\nrc=0 ps=0 0 0\n",
        "",
        0,
    ),
    (
        "false && printf 'x\\n' | cat < /data/b.txt | cat" + PS,
        "rc=1 ps=1\n",
        "",
        0,
    ),
    (
        "false && cat <<EOF | tr a-z A-Z\nhi\nEOF\n" + PS[2:],
        "rc=1 ps=1\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | false && cat < /data/b.txt | tr 1 X" + PS,
        "rc=1 ps=0 1\n",
        "",
        0,
    ),
    (
        "(set -e; false && cat < /data/b.txt | tr 1 X; echo survived)",
        "survived\n",
        "",
        0,
    ),
    (
        "printf 'x\\n' | cat < /data/b.txt | cat" + PS,
        "1\n2\n3\nrc=0 ps=0 0 0\n",
        "",
        0,
    ),
    (
        "! printf 'x\\n' | cat < /data/b.txt | cat" + PS,
        "1\n2\n3\nrc=1 ps=0 0 0\n",
        "",
        0,
    ),
    ("! cat < /data/b.txt | tr 1 X" + PS, "X\n2\n3\nrc=1 ps=0 0\n", "", 0),
    ("! false | true > /dev/null" + PS, "rc=1 ps=1 0\n", "", 0),
    (
        "! cat < /nonexistent" + PS,
        "rc=0 ps=1\n",
        "bash: line 1: /nonexistent: No such file or directory\n",
        0,
    ),
    (
        "true && { echo e >&2; echo o; } |& cat > /data/p; cat /data/p",
        "e\no\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize("line,stdout,stderr,code", BINDS)
async def test_trailing_redirect_binds_to_the_command_it_follows(
    line, stdout, stderr, code
):
    ws = await _workspace()
    try:
        await ws.shell("printf '1\\n2\\n3\\n' > /data/b.txt")
        io = await ws.shell(line)
        # A producer whose reader never reads the pipe, cat taking its input
        # elsewhere or false, may finish before the pipe closes or receive
        # SIGPIPE, as GNU bash does under different process scheduling,
        # whether or not the reader opened it.
        allowed = {stdout}
        if ("| cat <" in line or "| false" in line) and "ps=0 " in stdout:
            allowed.add(stdout.replace("ps=0 ", "ps=141 ", 1))
        assert await io.stdout_str() in allowed
        assert (await io.stderr_str(), io.exit_code) == (stderr, code)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_fd_table_file_then_merge():
    # `> f 2>&1` — fd2 follows fd1 into the file (canonical idiom).
    ws = await _workspace()
    io = await ws.shell("{ echo out; ls /data/missing; } > /data/both 2>&1")
    assert (io.stdout or b"") == b""
    assert io.stderr is None
    both = await _out(ws, "cat /data/both")
    assert both.startswith("out\n")
    assert "missing" in both


@pytest.mark.asyncio
async def test_fd_table_merge_then_file():
    # `2>&1 > f` — fd2 keeps the ORIGINAL stdout; only stdout hits f.
    ws = await _workspace()
    io = await ws.shell("{ echo out; ls /data/missing; } 2>&1 > /data/only")
    assert b"missing" in (io.stdout or b"")
    assert await _out(ws, "cat /data/only") == "out\n"


@pytest.mark.asyncio
async def test_fd_table_stdout_dup_then_stderr_file():
    # `>&2 2>> f` — fd1 points at the ORIGINAL stderr before fd2 moves.
    ws = await _workspace()
    io = await ws.shell("echo a >&2 2>> /data/elog")
    assert (io.stdout or b"") == b""
    assert (io.stderr or b"") == b"a\n"
    assert await _out(ws, "cat /data/elog") == ""


@pytest.mark.asyncio
async def test_multiple_stdout_redirects_truncate_all_write_last(monkeypatch):
    vfs = RAMVFS()
    ws = Workspace({"data": vfs}, mode=MountMode.WRITE)
    with monkeypatch.context() as patched:
        patched.setattr(
            vfs, "read", AsyncMock(side_effect=PermissionError("read refused"))
        )
        patched.setattr(
            vfs,
            "pwrite",
            AsyncMock(side_effect=PermissionError("pwrite needs read")),
        )
        io = await ws.shell("echo body > /data/m1 > /data/m2")
        assert io.exit_code == 0
        vfs.read.assert_not_awaited()
        vfs.pwrite.assert_not_awaited()
    assert await _out(ws, "cat /data/m1") == ""
    assert await _out(ws, "cat /data/m2") == "body\n"
    io = await ws.shell(
        'printf x > /data/m1 2> "$(printf tail > /data/m1; echo /data/m2)"'
    )
    assert io.exit_code == 0
    assert await _out(ws, "cat /data/m1") == "xail"
    await ws.shell("ln -s /data/m1 /data/alias; ln -s /data /data/parent")
    for path in ("/data/m1", "/data/alias", "/data/parent/m1"):
        for redirects in (f"2>/data/m1 >{path}", f">{path} 2>/data/m1"):
            io = await ws.shell(f"printf '%d\\n' abc {redirects}")
            assert io.exit_code == 1
            assert "abc" in await _out(ws, "cat /data/m1")
            with monkeypatch.context() as patched:
                pwrite = AsyncMock(wraps=vfs.pwrite)

                async def pwrite_at(path: PathSpec, data: bytes, offset: int):
                    await pwrite(path, data, offset)

                patched.setattr(vfs, "pwrite", pwrite_at)
                io = await ws.shell(
                    "{ printf ab >&2; printf cd >&2; printf ef >&2;"
                    " printf X; printf Y; printf G >&2; printf H >&2;"
                    f" printf Z; }} {redirects}"
                )
                assert io.exit_code == 0
                assert [call.args[1:3] for call in pwrite.await_args_list] == [
                    (b"XY", 0),
                    (b"GH", 6),
                    (b"Z", 2),
                ]
            assert await _out(ws, "cat /data/m1") == "XYZdefGH"


@pytest.mark.asyncio
async def test_bare_redirect_creates_empty_file():
    ws = await _workspace()
    io = await ws.shell("> /data/bare")
    assert io.exit_code == 0
    io = await ws.shell("test -f /data/bare")
    assert io.exit_code == 0
    assert await _out(ws, "cat /data/bare") == ""


@pytest.mark.asyncio
async def test_stderr_redirect_creates_file_even_when_empty():
    ws = await _workspace()
    await ws.shell("echo fine 2> /data/errs")
    io = await ws.shell("test -f /data/errs")
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_both_redirect_append():
    ws = await _workspace()
    await ws.shell("echo one &> /data/acc")
    await ws.shell("ls /data/nope &>> /data/acc")
    await ws.shell("echo three &>> /data/acc")
    acc = await _out(ws, "cat /data/acc")
    assert acc.startswith("one\n")
    assert acc.endswith("three\n")
    assert "nope" in acc


@pytest.mark.asyncio
async def test_heredoc_with_file_redirect():
    # `cat <<END > f` — the file redirect parses INSIDE the heredoc
    # node and must still be applied.
    ws = await _workspace()
    io = await ws.shell("cat <<END > /data/hd\nwritten\nEND")
    assert io.exit_code == 0
    assert (io.stdout or b"") == b""
    assert await _out(ws, "cat /data/hd") == "written\n"


@pytest.mark.asyncio
async def test_stdin_from_process_substitution():
    ws = await _workspace()
    out = await _out(ws, "wc -l < <(printf 'x\\ny\\n')")
    assert out.strip() == "2"


# ── unopenable redirect target (GNU bash 5.2.37 pinned) ─────
# bash answers both `cat < missing` and `echo x > /nosuchdir/f` with
# "bash: line 1: <target>: No such file or directory", exit 1, and
# never names the command.


@pytest.mark.asyncio
async def test_stdin_missing_source_is_shell_attributed():
    ws = await _workspace()
    io = await ws.shell("cat < /data/missing")
    assert io.exit_code == 1
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /data/missing: No such file or directory\n"


@pytest.mark.asyncio
async def test_stdin_missing_source_does_not_run_command():
    # bash never reaches the command, so `hi` is not printed and the
    # message is not prefixed with the command name.
    ws = await _workspace()
    io = await ws.shell("echo hi < /data/missing")
    assert io.exit_code == 1
    assert (io.stdout or b"") == b""
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /data/missing: No such file or directory\n"


@pytest.mark.asyncio
async def test_stdin_missing_source_keeps_rest_of_line():
    # GNU: `cat < missing; echo next` prints next and exits 0 — the
    # redirect failure is not fatal to the line.
    ws = await _workspace()
    io = await ws.shell("cat < /data/missing; echo next")
    assert io.exit_code == 0
    assert (io.stdout or b"") == b"next\n"
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /data/missing: No such file or directory\n"


@pytest.mark.asyncio
async def test_stdin_missing_source_logs_the_probe_at_debug(caplog):
    ws = await _workspace()
    caplog.set_level(logging.DEBUG, logger="mirage")
    io = await ws.shell("wc -l < /data/missing.txt")
    assert (io.exit_code, await io.stdout_str(), await io.stderr_str()) == (
        1,
        "",
        "bash: line 1: /data/missing.txt: No such file or directory\n",
    )
    probes = [
        record.levelno
        for record in caplog.records
        if "redirect probe found nothing at /data/missing.txt"
        in record.getMessage()
    ]
    assert probes == [logging.DEBUG]
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR]


@pytest.mark.asyncio
async def test_stdin_missing_source_short_circuits_and():
    ws = await _workspace()
    io = await ws.shell("cat < /data/missing && echo YES")
    assert io.exit_code == 1
    assert (io.stdout or b"") == b""


@pytest.mark.asyncio
async def test_stdin_missing_source_runs_or_branch():
    ws = await _workspace()
    io = await ws.shell("cat < /data/missing || echo OR")
    assert io.exit_code == 0
    assert (io.stdout or b"") == b"OR\n"


@pytest.mark.asyncio
async def test_stdin_missing_source_leaves_pipeline_running():
    # GNU: the failing element contributes nothing but `wc -l` still
    # runs, prints 0, and owns the pipeline's exit code.
    ws = await _workspace()
    io = await ws.shell("cat < /data/missing | wc -l")
    assert io.exit_code == 0
    assert (io.stdout or b"").strip() == b"0"
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /data/missing: No such file or directory\n"


@pytest.mark.asyncio
async def test_stdin_missing_source_reported_as_typed():
    # GNU reports the target's spelling, not a resolved absolute path.
    ws = await _workspace()
    io = await ws.shell("cd /data && cat < missing")
    assert io.exit_code == 1
    assert (
        io.stderr or b""
    ) == b"bash: line 1: missing: No such file or directory\n"


@pytest.mark.asyncio
async def test_stdin_missing_source_stops_at_first_failure():
    # Two `<` redirects, the first missing: bash stops processing
    # redirects there, so exactly one message is emitted.
    ws = await _workspace()
    await ws.shell("printf PRE > /data/good")
    io = await ws.shell("cat < /data/missing < /data/good")
    assert io.exit_code == 1
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /data/missing: No such file or directory\n"


@pytest.mark.asyncio
async def test_stdin_missing_source_skips_later_output_redirect():
    # `< missing > out` fails before `out` is created, like bash.
    ws = await _workspace()
    io = await ws.shell("echo hi < /data/missing > /data/late")
    assert io.exit_code == 1
    assert (await ws.shell("test -e /data/late")).exit_code == 1


class _StopsAnswering(RAMVFS):
    """A store that fails once it has sent the first part of a file."""

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        async def chunks() -> AsyncIterator[bytes]:
            yield b"first\n"
            raise RuntimeError("503 Service Unavailable")

        return chunks()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,said,err",
    [
        ('x=$(</dir); echo "[$x] $?"', "[] 0\n", ""),
        ('echo "<$(</dir)>"', "<>\n", ""),
        ('exec 3</dir; x=$(</dev/fd/3); echo "[$x] $?"', "[] 0\n", ""),
        ("x=$(</dir) || echo or; echo after", "after\n", ""),
        ('x=$(cat </dir); echo "[$x] $?"', "[] 1\n", "cat: -: Is a directory"),
        (
            'x=$(</far/f); echo "[$x] $?"',
            "[first] 1\n",
            "bash: line 1: /far/f: 503 Service Unavailable",
        ),
        (
            'exec 3</far/f; x=$(</dev/fd/3); echo "[$x] $?"',
            "[first] 1\n",
            "bash: line 1: /dev/fd/3: 503 Service Unavailable",
        ),
    ],
)
async def test_a_file_that_cannot_be_read_leaves_its_substitution(
    line, said, err
):
    # bash 5.2.37 reads nothing of a directory and says nothing of it.
    far = _StopsAnswering()
    far._store.files["/f"] = b"x"
    ws = Workspace({"/": RAMVFS(), "/far": far}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(f"mkdir /dir; {line}")
        assert (await io.stdout_str(), io.exit_code) == (said, 0)
        assert (await io.stderr_str()).rstrip("\n") == err
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_substitution_past_max_memory_ends_its_line():
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        max_memory="24MB",
        max_env=None,
    )
    try:
        await ws.shell("head -c 14000000 /dev/zero | tr '\\0' a > /big")
        io = await ws.shell("x=$(</big); echo after")
        assert (await io.stdout_str(), io.exit_code) == ("", 1)
        assert "memory exhausted" in await io.stderr_str()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_stdin_missing_source_does_not_prefix_first_word_of_line():
    # Regression: the failure used to unwind to the workspace-level
    # OSError handler, which stamped the line's first word onto the
    # message (`cd /data && cat < missing` reported "cd:").
    ws = await _workspace()
    io = await ws.shell("cd /data && cat < missing")
    stderr = (io.stderr or b"").decode()
    assert not stderr.startswith("cd:")
    assert not stderr.startswith("cat:")


@pytest.mark.asyncio
async def test_write_target_unwritable_is_shell_attributed():
    # The `>` side gets the same treatment as `<`: bash reports the
    # target, not the command, and not the backend's prose (which used
    # to surface as "echo: parent directory does not exist: /nodir").
    ws = await _workspace()
    io = await ws.shell("echo x > /nodir/f")
    assert io.exit_code == 1
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /nodir/f: No such file or directory\n"


@pytest.mark.asyncio
async def test_write_target_unwritable_keeps_rest_of_line(monkeypatch, caplog):
    # Regression: the write raised with no handler, so the whole line
    # died; GNU prints the error and runs `echo next`.
    ws = await _workspace()
    io = await ws.shell("echo x > /nodir/f; echo next")
    assert io.exit_code == 0
    assert (io.stdout or b"") == b"next\n"
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /nodir/f: No such file or directory\n"
    await ws.close()
    vfs = RAMVFS()
    ws = Workspace({"data": vfs}, mode=MountMode.WRITE)
    original_write = vfs.write
    original_pwrite = vfs.pwrite
    caplog.set_level(
        logging.DEBUG, logger="mirage.workspace.executor.redirect"
    )
    try:
        for error, reason in (
            (PermissionError("write refused"), "Permission denied"),
            (
                OSError(errno.ENOSPC, "No space left on device"),
                "No space left on device",
            ),
        ):
            failing = {"/data/out", "/data/err"}

            async def write(path: PathSpec, data: bytes) -> None:
                if data and path.virtual in failing:
                    raise error
                await original_write(path, data)

            async def pwrite(path: PathSpec, data: bytes, offset: int) -> None:
                if data and path.virtual in failing:
                    raise error
                await original_pwrite(path, data, offset)

            with monkeypatch.context() as patched:
                patched.setattr(vfs, "write", write)
                patched.setattr(vfs, "pwrite", pwrite)
                for redirects in (
                    "> /data/out 2>&1",
                    "> /data/out 2> /data/err",
                ):
                    io = await ws.shell(
                        f"echo hi {redirects}; echo rc=$?; echo next"
                    )
                    assert (
                        io.exit_code,
                        await io.stdout_str(),
                        await io.stderr_str(),
                    ) == (0, "rc=1\nnext\n", "")
                assert "redirect error reporting failed" in caplog.text
                assert {
                    r.levelno
                    for r in caplog.records
                    if "redirect error reporting failed" in r.getMessage()
                } == {logging.DEBUG}
                assert not [
                    r for r in caplog.records if r.levelno >= logging.ERROR
                ]
                caplog.clear()
                io = await ws.shell("echo hi > /data/out; echo next")
                assert (
                    io.exit_code,
                    await io.stdout_str(),
                    await io.stderr_str(),
                ) == (0, "next\n", f"bash: line 1: /data/out: {reason}\n")
                failing = {"/data/err"}
                for redirects in (
                    "> /data/out 2> /data/err",
                    "2> /data/err > /data/out",
                ):
                    io = await ws.shell(
                        f"printf '%d\\n' abc {redirects}; echo rc=$?"
                    )
                    assert (
                        io.exit_code,
                        await io.stdout_str(),
                        await io.stderr_str(),
                    ) == (0, "rc=1\n", "")
                    assert await _out(ws, "cat /data/out") == "0\n"
                io = await ws.shell(
                    "printf '%d\\n' abc 2> /data/err; echo rc=$?"
                )
                assert (
                    io.exit_code,
                    await io.stdout_str(),
                    await io.stderr_str(),
                ) == (0, "0\nrc=1\n", "")

    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_write_target_unwritable_short_circuits_and():
    ws = await _workspace()
    io = await ws.shell("echo x > /nodir/f && echo YES")
    assert io.exit_code == 1
    assert (io.stdout or b"") == b""


@pytest.mark.asyncio
async def test_write_target_unwritable_runs_or_branch():
    ws = await _workspace()
    io = await ws.shell("echo x > /nodir/f || echo OR")
    assert io.exit_code == 0
    assert (io.stdout or b"") == b"OR\n"


@pytest.mark.asyncio
async def test_write_target_unwritable_stops_at_first_failure():
    # GNU stops processing redirects at the failed open, so the later
    # target is never created and only one message is emitted:
    #   $ echo x > /nodir/f > /data/out
    #   bash: line 1: /nodir/f: No such file or directory   # rc=1
    #   $ ls /data/out -> No such file or directory
    ws = await _workspace()
    io = await ws.shell("echo x > /nodir/f > /data/out")
    assert io.exit_code == 1
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /nodir/f: No such file or directory\n"
    assert (await ws.shell("test -e /data/out")).exit_code == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("redirect", [">", "2>", "3>"])
async def test_write_target_unwritable_keeps_earlier_target(redirect):
    # The mirror case: GNU already opened (and truncated) the earlier
    # target before the failing one, so it survives as an empty file.
    #   $ echo y > /data/out2 > /nodir/g
    #   bash: line 1: /nodir/g: No such file or directory   # rc=1
    #   $ ls -l /data/out2 -> 0 bytes
    ws = await _workspace()
    io = await ws.shell(f"echo y > /data/out2 {redirect} /nodir/g")
    assert io.exit_code == 1
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /nodir/g: No such file or directory\n"
    assert (await ws.shell("test -e /data/out2")).exit_code == 0
    assert await _out(ws, "cat /data/out2") == ""


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "echo x >> /nodir/f",
        "echo x 2> /nodir/f",
        "> /nodir/f",
    ],
)
async def test_write_target_unwritable_same_line_for_every_form(line: str):
    # GNU spells the append, stderr and command-less forms identically.
    ws = await _workspace()
    io = await ws.shell(line)
    assert io.exit_code == 1
    assert (
        io.stderr or b""
    ) == b"bash: line 1: /nodir/f: No such file or directory\n"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        ("cat 0<&1; echo rc=$?", ("rc=1\n", "cat: -: Bad file descriptor\n")),
        ("cat 0<&2; echo rc=$?", ("rc=1\n", "cat: -: Bad file descriptor\n")),
        (
            "cat <&-; echo rc=$?",
            (
                "rc=1\n",
                "cat: -: Bad file descriptor\n"
                "cat: closing standard input: Bad file descriptor\n",
            ),
        ),
        ("true 0<&1; echo rc=$?", ("rc=0\n", "")),
        ("echo hi 0<&1; echo rc=$?", ("hi\nrc=0\n", "")),
        (
            "read x 0<&1; echo rc=$?",
            (
                "rc=1\n",
                "bash: line 1: read: read error: 0: Bad file descriptor\n",
            ),
        ),
    ],
)
async def test_stdin_from_a_closed_or_write_only_descriptor_is_unreadable(
    line, expected
):
    # bash 5.2.37 opens the command all the same and the first read
    # fails with EBADF; a command that never reads succeeds. With no
    # descriptor at all (`<&-`) GNU cat's close fails too, its second
    # line.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(line)
        assert (await io.stdout_str(), await io.stderr_str()) == expected
    finally:
        await ws.close()


# Pinned against bash 5.2 on debian:stable-slim: the `&&`/`||` written on
# a heredoc's operator line wraps the heredoc'd command, as it would any
# other command. Read inside the heredoc, that tail used to make
# `|| echo` a phantom pipe stage: the body was lost and the recovery never
# ran.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        ("false <<'EOF' || echo recovered\nignored\nEOF", ("recovered\n", 0)),
        ("cat <<'EOF' && echo after\nhello\nEOF", ("hello\nafter\n", 0)),
        ("cat <<EOF 2>/dev/null || echo fb\nhello\nEOF", ("hello\n", 0)),
        ("true <<'EOF' || echo notrun\nx\nEOF", ("", 0)),
        ("false <<'EOF' && echo notrun\nx\nEOF", ("", 1)),
        ("cat <<EOF | tr a-z A-Z && echo done\nabc\nEOF", ("ABC\ndone\n", 0)),
        ("cat <<EOF | tr a-z A-Z | rev && echo c\nabc\nEOF", ("CBA\nc\n", 0)),
        (
            "cat <<EOF | tr a-z A-Z || echo c && echo d\nabc\nEOF",
            ("ABC\nd\n", 0),
        ),
        ("false <<EOF || echo a && echo b\nx\nEOF", ("a\nb\n", 0)),
        ("true <<EOF || echo a && echo b\nx\nEOF", ("b\n", 0)),
        ("false <<EOF || echo a || echo b\nx\nEOF", ("a\n", 0)),
        ("false <<EOF || echo a | tr a A\nx\nEOF", ("A\n", 0)),
        ("false <<EOF || { echo a; echo b; }\nx\nEOF", ("a\nb\n", 0)),
        ("false <<EOF || (echo x)\nx\nEOF", ("x\n", 0)),
        ("false <<EOF || ! true\nx\nEOF", ("", 1)),
        ("true && cat <<EOF || echo x\nbody\nEOF", ("body\n", 0)),
        ("cat <<-EOF && echo after\n\thello\n\tEOF", ("hello\nafter\n", 0)),
        (
            'x=$(cat <<EOF && echo after\nhello\nEOF\n); echo "[$x]"',
            ("[hello\nafter]\n", 0),
        ),
        ("if false <<EOF || true\nx\nEOF\nthen echo yes; fi", ("yes\n", 0)),
        ("cat /nonexistent <<EOF 2>/dev/null || echo fb\nx\nEOF", ("fb\n", 0)),
    ],
)
async def test_heredoc_operator_line_list(line, expected):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(line)
        assert (await io.stdout_str(), io.exit_code) == expected
        assert await io.stderr_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_heredoc_file_redirect_then_list():
    ws = await _workspace()
    out = await _out(ws, "cat <<EOF > /data/ho && cat /data/ho\ninner\nEOF")
    assert out == "inner\n"


# Pinned against bash 5.2 on debian:stable-slim: a terminator after the
# operator runs its tail after the heredoc command, an unquoted delimiter
# ends at a metacharacter, and the bodies of two heredocs on one line
# follow in source order (issue #1070).
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,expected",
    [
        ("cat <<EOF; echo x\nhi\nEOF", ("hi\nx\n", 0)),
        ("cat <<EOF;echo x\nhi\nEOF", ("hi\nx\n", 0)),
        ("cat <<EOF>/hs; cat /hs\nhi\nEOF", ("hi\n", 0)),
        ("cat <<EOF|wc -l\nhi\nEOF", ("1\n", 0)),
        ("cat <<EOF&&echo x\nhi\nEOF", ("hi\nx\n", 0)),
        ("cat <<'EOF'; echo x\nhi $HOME\nEOF", ("hi $HOME\nx\n", 0)),
        ("cat <<A && cat <<B\na\nA\nb\nB", ("a\nb\n", 0)),
        ("cat <<A | cat <<B\na\nA\nb\nB", ("b\n", 0)),
        ("cat <<A || cat <<B\na\nA\nb\nB", ("a\n", 0)),
        ("false <<A || cat <<B\na\nA\nb\nB", ("b\n", 0)),
        ("cat <<A; cat <<B\na\nA\nb\nB", ("a\nb\n", 0)),
        ("cat <<A && cat <<B; echo c\na\nA\nb\nB", ("a\nb\nc\n", 0)),
        ("cat <<A && false <<B || echo no\na\nA\nb\nB", ("a\nno\n", 0)),
        ("cat <<A | tr a-z A-Z <<B; echo z\na\nA\nb\nB", ("B\nz\n", 0)),
        (
            "echo a; cat <<E1 | cat <<E2; echo z\n1\nE1\n2\nE2",
            ("a\n2\nz\n", 0),
        ),
        ("cat <<A && cat <<B\n\na\nA\n\nb\nB", ("\na\n\nb\n", 0)),
        ("(cat <<EOF)\nhi\nEOF", ("hi\n", 0)),
        ("{ cat <<EOF; }\nhi\nEOF", ("hi\n", 0)),
        ("if true; then cat <<EOF; fi\nhi\nEOF", ("hi\n", 0)),
        ("case x in x) cat <<EOF;; esac\nhi\nEOF", ("hi\n", 0)),
        ("cat <<EOF; # comment\nhi\nEOF", ("hi\n", 0)),
        ("cat <<-EOF; echo x\n\thi\n\tEOF", ("hi\nx\n", 0)),
        ("true; cat <<EOF; echo x\nhi\nEOF", ("hi\nx\n", 0)),
        ("cat <<EOF; cat <<EOF\na\nEOF\nb\nEOF", ("a\nb\n", 0)),
        ("cat <<EOF; echo x; echo y\nhi\nEOF", ("hi\nx\ny\n", 0)),
        ("for i in 1 2; do cat <<EOF; done\n$i\nEOF", ("1\n2\n", 0)),
        ("f() { cat <<EOF; }; f; f\nhi\nEOF", ("hi\nhi\n", 0)),
        (
            'while read l; do echo "[$l]"; done <<EOF; echo done\na\nb\nEOF',
            ("[a]\n[b]\ndone\n", 0),
        ),
        ("false <<EOF; echo $?\nEOF", ("1\n", 0)),
        ("cat <<EOF; echo x\n  hi\nEOF", ("  hi\nx\n", 0)),
        ("cat <<EOF;\nhi\nEOF", ("hi\n", 0)),
        ("cat <<EOF; case y in y) echo z;; esac\nhi\nEOF", ("hi\nz\n", 0)),
        (
            "cat <<EOF; for ((i=0;i<2;i++)); do echo $i; done\nhi\nEOF",
            ("hi\n0\n1\n", 0),
        ),
        ("x=1; cat <<EOF; echo $x\n$x\nEOF", ("1\n1\n", 0)),
    ],
)
async def test_heredoc_operator_line_terminators(line, expected):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(line)
        assert (await io.stdout_str(), io.exit_code) == expected
        assert await io.stderr_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_slashed_redirect_target_is_refused_before_the_command():
    # GNU bash 5.2: open(2) with O_CREAT answers `missing/` with EISDIR
    # before looking anything up, so the line prints `missing/: Is a
    # directory`, exits 1, and the command never runs; a plain file
    # behind the slash gets the same answer and keeps its bytes.
    ws = await _workspace()
    await ws.shell("printf y > /data/reg")
    for line in (
        "echo hi > /data/missing/",
        "echo hi >> /data/missing/",
        "echo hi > /data/reg/",
        "echo hi >> /data/reg/",
        "touch /data/marker > /data/missing/",
    ):
        io = await ws.shell(line)
        assert io.exit_code == 1, line
        target = line.split()[-1]
        assert (
            io.stderr == f"bash: line 1: {target}: Is a directory\n".encode()
        ), line
    assert (await ws.shell("test -e /data/missing")).exit_code == 1
    assert (await ws.shell("test -e /data/marker")).exit_code == 1
    assert await _out(ws, "cat /data/reg") == "y"


@pytest.mark.asyncio
async def test_slashed_redirect_refusal_keeps_the_opens_before_it():
    # bash opens left to right, so `> a > missing/` has created `a`
    # (empty) by the time the second open refuses.
    ws = await _workspace()
    io = await ws.shell("echo hi > /data/a > /data/missing/")
    assert io.exit_code == 1
    assert io.stderr == b"bash: line 1: /data/missing/: Is a directory\n"
    assert await _out(ws, "cat /data/a") == ""


@pytest.mark.asyncio
async def test_an_earlier_failed_open_wins_over_a_later_refusal():
    # bash stops at the first open it cannot perform, so a redirect under
    # an absent parent is reported ahead of a slashed or noclobbered
    # target written after it, and nothing is created.
    ws = await _workspace()
    await ws.shell("printf y > /data/reg")
    for line in (
        "echo hi > /data/nodir/f > /data/missing/",
        "set -C; echo hi > /data/nodir/f > /data/reg",
    ):
        io = await ws.shell(line)
        assert io.exit_code == 1, line
        assert (
            io.stderr
            == b"bash: line 1: /data/nodir/f: No such file or directory\n"
        ), line
    assert (await ws.shell("test -e /data/nodir")).exit_code == 1
    assert (await ws.shell("test -e /data/missing")).exit_code == 1
    assert await _out(ws, "cat /data/reg") == "y"


@pytest.mark.asyncio
async def test_stdin_from_a_character_device_leaves_rg_the_cwd():
    # ripgrep 14.1.1 searches stdin only when a file, FIFO or socket is
    # attached: /dev/null is neither, so `rg` searches the cwd, while an
    # empty regular file is still the stdin it searches.
    ws = await _workspace()
    await ws.shell("printf 'hit\\n' > /data/x.txt && printf '' > /data/e")
    assert await _out(ws, "cd /data && rg hit < /dev/null") == "x.txt:hit\n"
    io = await ws.shell("cd /data && rg hit < /data/e")
    assert (io.stdout or b"", io.exit_code) == (b"", 1)
    assert await _out(ws, "cat < /dev/null") == ""


class FailingVFS(RAMVFS):
    closed = False

    def __init__(self):
        super().__init__()
        self._store.files["/bad"] = b"firstrest"

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        try:
            yield b"first"
            raise PermissionError(13, "Permission denied", path.virtual)
        finally:
            self.closed = True


@pytest.mark.asyncio
async def test_redirect_closes_an_input_rebound_by_exec():
    files = FailingVFS()
    ws = Workspace({"/data": files}, mode=MountMode.WRITE)
    try:
        result = await ws.shell("{ exec 1</data/bad; } >/data/out")
        assert result.exit_code == 0
        assert files.closed
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_file_read_failing_midway_keeps_streamed_output():
    ws = Workspace({"/data": FailingVFS()}, mode=MountMode.WRITE)
    try:
        io = await asyncio.wait_for(
            ws.shell("cat < /data/bad; echo after:$?"), 5
        )
        assert (io.exit_code, await io.stdout_str()) == (0, "firstafter:1\n")
        assert "Permission denied" in await io.stderr_str()
    finally:
        await ws.close()


async def _refuse_dispatch(op: str, scope: PathSpec, **kwargs):
    raise AssertionError(f"unexpected {op}")


@pytest.mark.asyncio
async def test_a_job_write_under_way_when_the_route_releases_lands():
    landed: list[bytes] = []
    gate = asyncio.Event()

    async def collect(data: bytes) -> None:
        landed.append(data)

    recorder = Recorder()
    append = recorder.storage.append

    async def slow_append(data: bytes) -> None:
        await gate.wait()
        await append(data)

    recorder.storage.append = slow_append  # type: ignore[method-assign]
    stdout = FileDescription(PathSpec.from_str_path("/f"), emit=collect)
    route = JobRoute(
        recorder,
        {1: stdout},
        JobConsole(),
        _refuse_dispatch,
        EvaluationContext(SessionState("s")),
    )
    route.record(recorder)
    writing = asyncio.create_task(route.emit(Channel.STDOUT, b"job\n"))
    await asyncio.sleep(0)
    releasing = asyncio.create_task(route.release())
    await asyncio.sleep(0)
    gate.set()
    await asyncio.gather(writing, releasing)
    assert landed == [b"job\n"]


class SlowWriteVFS(RAMVFS):
    """A store whose upload outlasts a job's short sleep."""

    async def write(
        self, path: PathSpec, data: ByteSource, *, atomic: bool = False
    ) -> None:
        await asyncio.sleep(0.2)
        await super().write(path, data, atomic=atomic)


@pytest.mark.asyncio
@pytest.mark.parametrize("job", ["echo second", "echo second >&3"])
async def test_a_job_writing_while_its_redirect_commits_lands_after_it(job):
    ws = Workspace({"/": SlowWriteVFS()}, mode=MountMode.WRITE)
    await ws.shell(f"{{ echo first; (sleep .05; {job}) & }} > /f 3>&1; wait")
    assert await _out(ws, "cat /f") == "first\nsecond\n"


class RejectingVFS(RAMVFS):
    """A store whose uploads fail with its own error, no ``OSError``: a
    Drive 503 or a botocore ``ClientError`` on commit.

    Args:
        error (Exception): what an upload fails with.
        empty_ok (bool): an empty upload (the open) lands.
        reads (bool): reads fail with it too.
        stats (bool): stats fail with it too.
    """

    def __init__(
        self,
        error: Exception,
        empty_ok: bool = False,
        reads: bool = False,
        stats: bool = False,
    ):
        super().__init__()
        self._store.files["/r.txt"] = b"old\n"
        self.error = error
        self.empty_ok = empty_ok
        self.reads = reads
        self.stats = stats

    async def stat(self, path: PathSpec) -> FileStat:
        if self.stats:
            raise self.error
        return await super().stat(path)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if self.reads:
            raise self.error
        return await super().read(path, offset, size)

    async def write(self, path: PathSpec, data: ByteSource) -> None:
        whole = await materialize(data)
        if self.empty_ok and not whole:
            return await super().write(path, whole)
        raise self.error

    async def append(self, path: PathSpec, data: ByteSource) -> None:
        whole = await materialize(data)
        if self.empty_ok and not whole:
            return await super().append(path, whole)
        raise self.error

    async def pwrite(self, path: PathSpec, data: bytes, offset: int) -> None:
        raise self.error


def _rejecting(vfs: RejectingVFS) -> Workspace:
    src = RAMVFS()
    src._store.files["/s"] = b"src\n"
    return Workspace({"/data": vfs, "/src": src}, mode=MountMode.WRITE)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr"),
    [
        (
            'echo once > /data/r.txt 2>/dev/null; echo "s=$?"',
            "s=1\n",
            "bash: line 1: /data/r.txt: upload refused: 503\n",
        ),
        ('echo once 2>/dev/null > /data/r.txt; echo "s=$?"', "s=1\n", ""),
        (
            'echo once > /data/r.txt; echo "s=$?"',
            "s=1\n",
            "bash: line 1: /data/r.txt: upload refused: 503\n",
        ),
        (
            'cat /src/s > /data/r.txt; echo "s=$?"',
            "s=1\n",
            "bash: line 1: /data/r.txt: upload refused: 503\n",
        ),
        (
            "echo once >> /data/r.txt || echo ran",
            "ran\n",
            "bash: line 1: /data/r.txt: upload refused: 503\n",
        ),
        (
            'exec 3> /data/r.txt; echo "s=$?"',
            "s=1\n",
            "bash: line 1: /data/r.txt: upload refused: 503\n",
        ),
    ],
)
async def test_a_failed_upload_fails_its_redirect_and_the_line_goes_on(
    line: str, stdout: str, stderr: str
):
    # bash 5.2 in debian:stable-slim: a target it cannot open fails the
    # command that owns it with status 1, before any later `2>` of that
    # command applies, and the list goes on.
    ws = _rejecting(RejectingVFS(RuntimeError("upload refused: 503")))
    try:
        io = await ws.shell(line)
        assert (
            io.exit_code,
            await io.stdout_str(),
            await io.stderr_str(),
        ) == (
            0,
            stdout,
            stderr,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["cat /src/s > /data/r.txt", "cat /src/s >> /data/r.txt"]
)
async def test_a_streamed_write_failing_past_its_open_fails_its_redirect(
    line: str,
):
    ws = _rejecting(
        RejectingVFS(RuntimeError("upload refused: 503"), empty_ok=True)
    )
    try:
        io = await ws.shell(f'{line}; echo "s=$?"')
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "s=1\n",
            "bash: line 1: /data/r.txt: upload refused: 503\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("op", ["<", "<>"])
async def test_a_store_refusing_a_read_fails_its_redirect(op: str):
    ws = _rejecting(
        RejectingVFS(RuntimeError("download refused: 503"), reads=True)
    )
    try:
        io = await ws.shell(f'cat {op} /data/r.txt; echo "s=$?"')
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "s=1\n",
            "bash: line 1: /data/r.txt: download refused: 503\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "echo once > /data/r.txt; echo after",
        "echo once > /data/r.txt 2>/dev/null; echo after",
        "exec 3> /data/r.txt; echo after",
    ],
)
async def test_a_timeout_on_upload_still_ends_the_line(line: str):
    ws = _rejecting(RejectingVFS(CommandTimeoutError("write", 1)))
    try:
        io = await ws.shell(line)
        assert io.exit_code == 124
        assert await io.stdout_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_failed_output_recovery_preserves_the_timeout(monkeypatch):
    ws = await _workspace()
    timeout = CommandTimeoutError("line", 0.2)
    captured: list[ByteSpool] = []

    async def fail_read(self, offset, size):
        captured.append(self)
        raise OSError(errno.EIO, "spool lost a write")

    monkeypatch.setattr(PipeRecorder, "emit", AsyncMock(side_effect=timeout))
    monkeypatch.setattr(ByteSpool, "read", fail_read)
    try:
        io = await ws.shell("echo once > /data/r.txt; echo after")
        assert io.exit_code == 124
        assert await io.stdout_str() == ""
        assert await io.stderr_str() == "line: timed out after 0.2s\n"
        assert captured and all(spool.closed for spool in captured)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_store_refusing_the_noclobber_probe_fails_its_redirect():
    # bash 5.2: `set -C; echo x > f` refuses an existing f on the
    # command alone, with status 1, and the list goes on.
    ws = _rejecting(
        RejectingVFS(RuntimeError("stat refused: 503"), stats=True)
    )
    try:
        io = await ws.shell('set -C; echo x > /data/r.txt; echo "s=$?"')
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "s=1\n",
            "bash: line 1: /data/r.txt: stat refused: 503\n",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_exec_whose_diagnostic_cannot_be_written_still_goes_on(
    caplog,
):
    # bash 5.2 writes the diagnostic of `exec 2>e 3>bad` into e, then
    # goes on with the line; a store refusing that write loses only it.
    ws = Workspace(
        {
            "/data": RejectingVFS(
                RuntimeError("upload refused: 503"), empty_ok=True
            ),
            "/bad": RejectingVFS(RuntimeError("upload refused: 503")),
        },
        mode=MountMode.WRITE,
    )
    caplog.set_level(logging.DEBUG, logger="mirage")
    try:
        io = await ws.shell("exec 2>/data/e 3>/bad/r.txt; echo after")
        assert (io.exit_code, await io.stdout_str()) == (0, "after\n")
        assert [
            record.levelno
            for record in caplog.records
            if "exec write failed for /data/e" in record.getMessage()
        ] == [logging.DEBUG]
        assert not [r for r in caplog.records if r.levelno >= logging.ERROR]
    finally:
        await ws.close()


# Each live channel fails on its own: a stdout file that refuses its upload
# leaves the stderr streaming into a healthy file untouched, and the first
# failure is the one reported.
@pytest.mark.asyncio
async def test_a_failed_live_file_does_not_silence_the_other_channel():
    bad = FileDescription(PathSpec.from_str_path("/bad"))
    good = FileDescription(PathSpec.from_str_path("/good"))
    landed: dict[str, bytes] = {}

    async def dispatch(op, scope, data=None, **kwargs):
        if scope.virtual == "/bad":
            raise RuntimeError("upload refused")
        landed[scope.virtual] = await materialize(data)

    recorder = PipeRecorder(
        dispatch, SessionState(session_id="t"), {}, {}, None, False
    )
    recorder.stream_to(bad)
    recorder.stream_to(good, Channel.STDERR)
    await recorder.emit(Channel.STDOUT, b"out\n")
    await asyncio.sleep(0)
    await recorder.emit(Channel.STDOUT, b"more\n")
    await recorder.emit(Channel.STDERR, b"err\n")
    await recorder.finish_writer()
    assert landed == {"/good": b"err\n"}
    assert recorder.files.failure is not None
    failed, reason = recorder.files.failure
    assert failed is bad
    assert str(reason) == "upload refused"


@pytest.mark.asyncio
async def test_a_redirect_streams_while_another_workspace_streams_its_path():
    entered = asyncio.Event()
    release = asyncio.Event()

    class Held(RAMVFS):
        async def write(self, path, data, *, atomic=False):
            if data != b"":
                entered.set()
                await release.wait()
            await super().write(path, data, atomic=atomic)

    plain = RAMVFS()
    plain.pwrite = AsyncMock(side_effect=AssertionError("windowed"))
    first = Workspace(
        {"/data": (Held(), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    second = Workspace(
        {"/data": (plain, MountMode.WRITE)}, mode=MountMode.WRITE
    )
    held = asyncio.create_task(
        first.shell("seq 1 3 > /data/out", record=False)
    )
    try:
        await asyncio.wait_for(entered.wait(), 5)
        io = await second.shell(
            "seq 1 3 > /data/out; cat /data/out", record=False
        )
        assert (io.exit_code, io.stdout) == (0, b"1\n2\n3\n")
    finally:
        release.set()
        await held
        await first.close()
        await second.close()


@pytest.mark.asyncio
async def test_a_redirect_takes_the_windows_while_its_store_streams_elsewhere():
    entered = asyncio.Event()
    release = asyncio.Event()

    class Held(RAMVFS):
        async def write(self, path, data, *, atomic=False):
            if data != b"" and not entered.is_set():
                entered.set()
                await release.wait()
            await super().write(path, data, atomic=atomic)

    shared = Held()
    first = Workspace(
        {"/data": (shared, MountMode.WRITE)}, mode=MountMode.WRITE
    )
    second = Workspace(
        {"/data": (shared, MountMode.WRITE)}, mode=MountMode.WRITE
    )
    held = asyncio.create_task(
        first.shell("seq 1 5 > /data/out", record=False)
    )
    try:
        await asyncio.wait_for(entered.wait(), 5)
        io = await asyncio.wait_for(
            second.shell("seq 7 8 > /data/out; cat /data/out", record=False),
            5,
        )
        assert (io.exit_code, io.stdout) == (0, b"7\n8\n")
    finally:
        release.set()
        await held
        await first.close()
        await second.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stream"),
    [
        ("{ echo d; sleep 30\n} 2>&1", "stdout"),
        ("( echo d; sleep 30 ) 2>/dev/null", "stdout"),
        ("for i in 1; do echo d; sleep 30; done 2>&1", "stdout"),
        ("while true; do echo d; sleep 30; done 2>&1", "stdout"),
        ("if true; then echo d; sleep 30; fi 2>&1", "stdout"),
        ("f() { echo d; sleep 30; }; f 2>&1", "stdout"),
        ("{ echo d >&3; sleep 30; } 3>&1", "stdout"),
        ("true && { echo d; sleep 30; } 2>&1", "stdout"),
        ("echo x | { echo d; sleep 30; } 2>&1", "stdout"),
        ("{ echo d >&2; sleep 30; } >/dev/null", "stderr"),
        ("{ { echo d; sleep 30; } >&3; } 3>&1 2>&1", "stdout"),
    ],
)
async def test_a_redirected_compound_streams_what_it_prints(line, stream):
    ws = Workspace({})
    try:
        async with await ws.shell(line, stream=True) as execution:
            event = await asyncio.wait_for(anext(execution.events), 5)
            assert (event.stream, event.data) == (stream, b"d\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "write",
    [
        "echo more 2>/dev/null",
        "printf 'more\\n' 2>/dev/null",
        "echo more 2>&1",
        "f 2>/dev/null",
        "{ echo more; } 2>/dev/null",
        "{ echo more; } 2>&1",
    ],
)
async def test_an_ignored_pipe_fails_a_redirected_builtins_write(write):
    # Under `trap '' PIPE` a builtin's write into a pipe whose reader has
    # gone fails with 1 and the shell goes on, its own redirects or not;
    # the write error goes to its own stderr, lost when that is the closed
    # pipe (bash 5.2.37 on debian:stable-slim).
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC)
    try:
        io = await ws.shell(
            "(trap '' PIPE; f() { echo more; }; echo bye; while :; do "
            + write
            + ' || { echo "st=$?" >&3; break; }; done)'
            ' 3>&2 | head -c1 >/dev/null; echo "${PIPESTATUS[*]}"'
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "0 0\n",
            "st=1\n",
        )
    finally:
        await ws.close()


GNU_REDIRECT_REFUSALS = [
    (
        [
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
        ],
        "mkdir d; echo a > d/g; echo rc=$?",
        "rc=1\n",
        "bash: line 1: d/g: Permission denied\n",
        0,
    ),
    (
        [
            ("append", "/d/g", "EACCES"),
            ("write", "/d/g", "EACCES"),
            ("create", "/d/g", "EACCES"),
        ],
        "mkdir d; echo a >> d/g; echo rc=$?",
        "rc=1\n",
        "bash: line 1: d/g: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; tee g < f; echo rc=$?",
        "rc=1\n",
        "bash: line 1: f: Permission denied\n",
        0,
    ),
    (
        [
            ("append", "/g", "EACCES"),
            ("write", "/g", "EACCES"),
        ],
        "printf a > h; mv h g; echo b >> g; echo rc=$?; cat g",
        "rc=1\na",
        "bash: line 1: g: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; tr a b < f; echo rc=$?",
        "rc=1\n",
        "bash: line 1: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; while read l; do echo $l; done < f; echo rc=$?",
        "rc=1\n",
        "bash: line 1: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; cat < f; echo rc=$?",
        "rc=1\n",
        "bash: line 1: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; echo $(cat f); echo rc=$?",
        "\nrc=0\n",
        "cat: f: Permission denied\n",
        0,
    ),
    (
        [
            ("read", "/f", "EACCES"),
        ],
        "printf 'a\\n' > f; mapfile -t a < f; echo rc=$?",
        "rc=1\n",
        "bash: line 1: f: Permission denied\n",
        0,
    ),
    (
        [("unlink", "/f", "EACCES")],
        "printf abc > f; { rm f; printf def >> f; stat -c %s -; } < f",
        "6\n",
        "rm: cannot remove 'f': Permission denied\n",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("faults", "line", "stdout", "stderr", "status"), GNU_REDIRECT_REFUSALS
)
async def test_redirect_refusals_answer_as_gnu_does(
    faults, line, stdout, stderr, status
):
    # Outputs from GNU bash 5.2 (debian:stable-slim) run as an unprivileged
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


GNU_OPENED_INPUTS = [
    (
        "printf abc > f; { mv f saved; mkdir f; stat -c %F -; "
        "test -f /dev/stdin; echo rc=$?; cat; } < f",
        "regular file\nrc=0\nabc",
    ),
    (
        "printf abc > f; { rm f; stat -c '%F %s' -; wc -c; } < f",
        "regular file 3\n3\n",
    ),
    (
        "printf abc > f; { mv f g; printf xyzw > f; stat -c '%F %s' -; "
        "wc -c; } < f",
        "regular file 3\n3\n",
    ),
    (
        "mkdir d; { rmdir d; printf abc > d; stat -c %F -; "
        "test -d /dev/stdin; echo rc=$?; } < d",
        "directory\nrc=0\n",
    ),
    (
        "{ printf abc > n; stat -c %F -; test -c /dev/stdin; echo rc=$?; } "
        "< /dev/null",
        "character special file\nrc=0\n",
    ),
    (
        "printf abc > f; { mv f saved; printf def >> saved; stat -c "
        "'%F %s' -; } < f",
        "regular file 6\n",
    ),
    (
        "printf abc > f; { chmod 600 f; mv f g; chmod 640 g; stat -c "
        "%a -; } < f",
        "640\n",
    ),
    (
        "mkdir d; printf abc > d/f; { mv d e; printf def >> e/f; "
        "stat -c '%F %s' -; } < d/f",
        "regular file 6\n",
    ),
    (
        "printf abc > f; printf xyzw > g; { mv g f; stat -c '%F %s' -; } < f",
        "regular file 3\n",
    ),
    (
        "printf abc > f; printf xyzw > g; { mv g f; stat -c %s -; } < g",
        "4\n",
    ),
    (
        "printf abc > f; { rm f; printf longer > f; chmod 600 f; "
        "stat -c '%s %a' -; } < f",
        "3 644\n",
    ),
    (
        "mkdir d; printf abc > d/f; { rm -r d; stat -c '%F %s' -; } < d/f",
        "regular file 3\n",
    ),
    (
        "mkdir d; { mv d e; stat -c %F -; rmdir e; stat -c %F -; } < d",
        "directory\ndirectory\n",
    ),
    (
        "printf abc > f; ln -s f l; { mv f g; printf de >> g; stat "
        "-c %s -; } < l",
        "5\n",
    ),
    (
        "printf abc > f; { printf def >> f; rm f; stat -c %s -; } <> f",
        "6\n",
    ),
    (
        "printf abc > f; touch other; { rm other; printf def >> f; "
        "touch -d '2001-02-03 04:05:06' f; chmod 604 f; TZ=UTC stat "
        "-c '%s %a %y' -; } < f",
        "6 604 2001-02-03 04:05:06.000000000 +0000\n",
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(("line", "stdout"), GNU_OPENED_INPUTS)
async def test_an_input_keeps_the_file_its_redirect_opened(line, stdout):
    # Outputs from bash 5.2 and GNU coreutils 9.7 (debian:stable-slim):
    # a descriptor holds the file it opened, whatever the line does to
    # the name after.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data")
        io = await ws.shell(line)
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (stdout, "", 0)
    finally:
        await ws.close()


# A redirect moves the shell's own fd 0 and puts it back after, so an
# `exec <` under it ends with it. Outputs from bash 5.2.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout"),
    [
        ("echo hi | { { exec < f; } < g; cat; }", "hi\n"),
        ("echo hi | { h() { exec < f; }; h < g; cat; }", "hi\n"),
        ("echo hi | { trap cat ERR; { exec < f; } < g; false; }", "hi\n"),
        ("echo hi | { { exec < f; cat; } <<< here; cat; }", "file\nhi\n"),
        ("exec < f; { exec < g; } < g; cat", "file\n"),
        ("exec < f; { exec <&-; } < g; cat", "file\n"),
        ("echo hi | { { exec <&-; } < g; cat; }", "hi\n"),
        ("exec < f; { exec 0<&1; } < g; cat", "file\n"),
        (
            'exec < f; { x=$(cat); echo "[$x]"; } < g; x=$(cat); echo "[$x]"',
            "[gee]\n[file]\n",
        ),
        ("exec <&-; { cat; } < g; cat 2> /dev/null; echo $?", "gee\n1\n"),
        # A descriptor copied onto itself is no redirect; one named by its
        # path is.
        ("exec < f; { exec < g; } 0<&0; cat", "gee\n"),
        ("exec < f; { exec < g; } 0<&0-; cat", "gee\n"),
        ("exec 5> o; { echo x >&5; } 5>&5-; echo y >&5; cat o", "x\ny\n"),
        ("echo hi | { { exec < g; } <&0; cat; }", "gee\n"),
        ("{ exec > o; } 1>&1; echo x; cat o >&2", ""),
        ("exec < f; { exec < g; } < /dev/stdin; cat", "file\n"),
        ("echo hi | { { exec < g; } < /dev/stdin; cat; }", "hi\n"),
        ("exec < f; { exec <&-; } < /dev/stdin; cat", "file\n"),
    ],
)
async def test_an_exec_under_a_redirect_of_stdin_ends_with_it(line, stdout):
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("cd /data; echo file > f; echo gee > g")
        assert await (await ws.shell(line)).stdout_str() == stdout
    finally:
        await ws.close()


# A shell forked for one redirected command never puts the redirects back, so
# its EXIT action writes, reads and ends under them. One around the command
# puts them back first. Pinned on bash 5.2.
@pytest.mark.parametrize(
    ("line", "out"),
    [
        ("{ trap 'echo bye' EXIT; echo a; } >f | cat; cat f", "a\nbye\n"),
        ("{ trap 'echo bye' EXIT; exit 3; } >f | cat; cat f", "bye\n"),
        (
            "{ set -e; trap 'echo bye' EXIT; echo a; false; } >f | cat; "
            "echo ${PIPESTATUS[0]}; cat f",
            "1\na\nbye\n",
        ),
        (
            "g() { { trap 'echo bye' EXIT; return 3; } >f | cat; "
            "echo ${PIPESTATUS[0]}; }; g; cat f",
            "3\nbye\n",
        ),
        ("{ trap 'exit 4' EXIT; } >f | cat; echo ${PIPESTATUS[0]}", "4\n"),
        (
            "{ trap 'exit 4' EXIT; exit 3; } >f | cat; echo ${PIPESTATUS[0]}",
            "4\n",
        ),
        (
            "printf '1\n2\n' | { trap cat EXIT; read x; } >f | cat; cat f",
            "2\n",
        ),
        ("{ trap cat EXIT; } <<< in | cat", "in\n"),
        ("trap 'echo bye' EXIT >f | cat; cat f", "bye\n"),
        ("f() { trap 'echo bye' EXIT; }; f >f | cat; cat f", "bye\n"),
        ("{ trap 'echo bye >&3' EXIT; } 3>f | cat; cat f", "bye\n"),
        ("{ trap 'echo bye' EXIT; } >f & wait; cat f", "bye\n"),
        ("{ { trap 'echo bye' EXIT; } >f; } | cat; cat f", "bye\n"),
        ("( { trap 'echo bye' EXIT; } >f ); cat f", "bye\n"),
    ],
)
def test_an_exit_action_keeps_the_redirects_its_shell_was_forked_with(
    line, out
):
    [(stdout, stderr, _)] = shell_lines(line)
    assert (stdout, stderr) == (out, "")


FULL = "bash: line 1: f: Disk quota exceeded\n"
CLOSED = ": write error: Bad file descriptor\n"


# A write of the command's that failed is told of, and fails the command,
# before its EXIT action runs; one of the action's own leaves the status,
# unless `set -e` held as it was made.
# Pinned on bash 5.2, `>/dev/full` for the store that refuses the bytes.
@pytest.mark.parametrize(
    ("line", "out", "err"),
    [
        ("{ trap 'echo s$? >&2' EXIT; echo hi; } >f", "1 0", f"{FULL}s1\n"),
        ("{ trap 'exit 5' EXIT; echo hi; } >f", "5 0", FULL),
        (
            "{ set -e; trap 'echo s$? >&2' EXIT; echo hi; false; } >f",
            "1 0",
            f"{FULL}s1\n",
        ),
        ("{ trap 'echo bye' EXIT; } >f", "0 0", FULL),
        ("{ trap 'echo bye' EXIT; echo hi; } >f", "1 0", FULL * 2),
        ("{ set -e; trap 'echo bye; exit 6' EXIT; } >f", "1 0", FULL),
        ("{ set -e; trap 'echo bye; set +e; exit 6' EXIT; } >f", "1 0", FULL),
        ("{ trap 'echo bye; set -e; exit 6' EXIT; } >f", "6 0", FULL),
        ("{ set -e; trap '! echo bye; exit 6' EXIT; } >f", "6 0", FULL),
        (
            "{ set -e; trap 'echo a; stat f >/dev/null; set +e; echo bye; "
            "exit 6' EXIT; } >f",
            "6 0",
            FULL,
        ),
        (
            "{ trap 'echo s$? >&2; exit 6' EXIT; exec 2>&1; } >f",
            "6 0",
            "",
        ),
        (
            "{ trap 'echo s$? >&2' EXIT; echo hi; } 2>&1 >f",
            f"{FULL}s1\n1 0",
            "",
        ),
        (
            "{ set -e; trap 'echo bye; exit 6' EXIT; echo hi; false; } "
            ">f 2>&1",
            "1 0",
            "",
        ),
        (
            "{ set -e; trap 'echo bye' EXIT; kill $BASHPID; sleep 1; } >f",
            "143 0",
            FULL,
        ),
        ("{ exec printf hey; } >f", "1 0", FULL),
        (
            "f() { trap 'echo s$? >&2' EXIT; echo hi; }; f >f",
            "1 0",
            f"{FULL}s1\n",
        ),
        (
            "{ trap 'echo s$? >&2' EXIT; echo hi; } >&-",
            "1 0",
            f"{{{CLOSED}s1\n",
        ),
        ("{ trap 'exit 5' EXIT; echo hi; } >&-", "5 0", f"{{{CLOSED}"),
        ("{ trap 'echo bye' EXIT; } >&-", "0 0", f"{{{CLOSED}"),
        (
            "{ set -e; trap 'echo bye; set +e; exit 6' EXIT; } >&-",
            "1 0",
            f"{{{CLOSED}",
        ),
        (
            "{ trap 'echo bye; set -e; exit 6' EXIT; } >&-",
            "6 0",
            f"{{{CLOSED}",
        ),
        ("{ exec echo hi; } >&-", "1 0", f"echo{CLOSED}"),
    ],
)
def test_an_exit_action_finds_how_its_commands_writes_ended(line, out, err):
    [(stdout, stderr, _)] = shell_lines(
        f'{line} | cat; echo "${{PIPESTATUS[*]}}"',
        store=partial(RAMVFS, capacity=2),
    )
    assert (stdout, stderr) == (f"{out}\n", err)


@pytest.mark.parametrize("closed", [">f", ">&-"])
@pytest.mark.parametrize(
    ("shell", "said"),
    [("", "s1\n141\n"), ("trap '' PIPE; ", "s1\n5\n")],
)
def test_an_exit_action_runs_when_its_commands_failure_meets_a_closed_pipe(
    shell, said, closed
):
    # The failure is told to a pipe nobody reads, so SIGPIPE ends the shell,
    # once its action ran; one that ignores PIPE goes on (bash 5.2).
    [(stdout, stderr, _)] = shell_lines(
        f"{shell}{{ {{ trap 'echo s$? >o; exit 5' EXIT; sleep 1; "
        f"echo too much; }} {closed} | cat; echo ${{PIPESTATUS[0]}} >>o; }} "
        "2>&1 | true; cat o",
        store=partial(RAMVFS, capacity=8),
    )
    assert (stdout, stderr) == (said, "")


@pytest.mark.asyncio
async def test_a_closed_stdout_keeps_nothing_written_to_it():
    recorder = PipeRecorder(
        AsyncMock(), SessionState(session_id="t"), {}, {}, None, True
    )
    recorder.shut = True
    await recorder.emit(Channel.STDOUT, b"")
    assert not recorder.unwritten
    await recorder.emit(Channel.STDOUT, b"lost")
    await recorder.emit(Channel.STDERR, b"kept")
    assert recorder.unwritten
    assert await recorder.take() == [(Channel.STDERR, b"kept")]


def test_a_job_that_dies_telling_of_a_failed_write_ends_by_the_signal():
    # The message of its action's write meets a pipe nobody reads (bash 5.2).
    job = "{ trap 'echo bye; exit 5' EXIT; sleep 1; }"
    [(stdout, _, _)] = shell_lines(
        f"{{ {job} >&- & sleep 2; jobs >o; }} 2>&1 | true; cat o"
    )
    assert stdout == f"[1]+  Broken pipe             {job} 1>&-\n"


class _Failing(RAMVFS):
    """Fails a write of more than eight bytes, as a disk that is filling up.

    Args:
        left (Callable[[bytes], bytes]): what the file holds of it after.
    """

    def __init__(self, left):
        super().__init__()
        self.left = left

    async def write(self, path, data, *, atomic=False):
        body = await materialize(data)
        fails = len(body) > 8
        await super().write(
            path, self.left(body) if fails else body, atomic=atomic
        )
        if fails:
            raise OSError(errno.ENOSPC, "No space left on device")

    async def append(self, path, data):
        body = await materialize(data)
        fails = len(body) > 8
        await super().append(path, self.left(body) if fails else body)
        if fails:
            raise OSError(errno.ENOSPC, "No space left on device")


@pytest.mark.parametrize(
    "body",
    [
        # The store took the first write and refused the one after `set +e`.
        "echo a; set +e; echo too much",
        # The write is a job's, which ends no shell but its own.
        "echo too much & wait; set +e",
    ],
)
def test_an_exit_action_finishes_after_a_refused_write(body):
    # Pinned on bash 5.2, `ulimit -f` for the disk.
    [(stdout, _, _)] = shell_lines(
        "{ set -e; trap 'false; echo cleaned >&2; exit 6' EXIT; "
        f'{body}; }} 2>&1 >f | cat; echo "${{PIPESTATUS[*]}}"',
        store=partial(_Failing, lambda written: written[:8]),
    )
    assert stdout == (
        "bash: line 1: f: No space left on device\ncleaned\n6 0\n"
    )


@pytest.mark.parametrize("operator", [">f", ">>f"])
@pytest.mark.parametrize(
    "left",
    [
        pytest.param(lambda written: b"", id="nothing"),
        pytest.param(lambda written: written[:8], id="a part"),
        pytest.param(lambda written: written, id="all"),
        pytest.param(lambda written: b"from another client\n", id="other"),
    ],
)
def test_a_failed_commit_fails_the_write_set_e_held_for(left, operator):
    # What the file holds after does not tell which of the two writes landed.
    [(stdout, _, _)] = shell_lines(
        "echo 1234567 >f; { set -e; "
        "trap 'echo too much; set +e; echo a; exit 0' EXIT; } "
        f'2>&1 {operator} | cat; echo "${{PIPESTATUS[*]}}"',
        store=partial(_Failing, left),
    )
    assert stdout == "bash: line 1: f: No space left on device\n1 0\n"
