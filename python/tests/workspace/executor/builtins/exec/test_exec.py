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
"""exec: the redirect-only form, and the refused process-replacement one.

``exec > file`` sends the shell's own output to a file for the rest of
the shell (and across later lines of the same session); ``exec cmd`` has
no OS-process referent and is refused loudly. Output is read back from a
second session, since the first has its own output diverted.
"""

import asyncio
from collections.abc import AsyncIterator
from typing import Any

import pytest

from mirage.io import IOResult
from mirage.io.types import materialize
from mirage.shell.console import JobConsole
from mirage.shell.errors import ExitSignal
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.executor.builtins.exec import handle_exec_command
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.session import SessionState


def _ws() -> Workspace:
    ws = Workspace({"data": RAMVFS()}, mode=MountMode.WRITE)
    ws._session_mgr.create("reader")
    return ws


async def _file(ws: Workspace, path: str) -> str:
    io = await ws.shell(f"cat {path}", session_id="reader")
    return await io.stdout_str()


@pytest.mark.asyncio
async def test_stdout_redirect_and_persistence():
    ws = _ws()
    await ws.shell("exec > /data/f; echo a; echo b")
    assert await _file(ws, "/data/f") == "a\nb\n"
    # Persists to a later line of the same (default) session.
    await ws.shell("echo c")
    assert await _file(ws, "/data/f") == "a\nb\nc\n"
    await ws.close()


@pytest.mark.asyncio
async def test_append_keeps_existing():
    ws = _ws()
    await ws.shell("echo old > /data/f; exec >> /data/f; echo new")
    assert await _file(ws, "/data/f") == "old\nnew\n"
    await ws.close()


@pytest.mark.asyncio
async def test_stderr_redirect():
    ws = _ws()
    await ws.shell("exec 2> /data/e; echo out; echo err >&2")
    assert await _file(ws, "/data/e") == "err\n"
    await ws.close()


@pytest.mark.asyncio
async def test_stdin_redirect_feeds_read():
    ws = _ws()
    io = await ws.shell(
        "printf 'l1\\nl2\\n' > /data/in; exec < /data/in; read a; read b; "
        "echo $a-$b",
        session_id="reader",
    )
    assert (await io.stdout_str()) == "l1-l2\n"
    await ws.close()


@pytest.mark.asyncio
async def test_stdin_dup_onto_itself_keeps_the_bound_file():
    # bash: `0<&0` and `0>&0` are a descriptor dup onto itself, so the
    # file an earlier `exec <f` bound stays; `<&-` still closes it.
    ws = _ws()
    io = await ws.shell(
        "printf 'l1\\nl2\\n' > /data/in; exec < /data/in; exec 0<&0; "
        "read a; exec 0>&0; read b; echo $a-$b; exec <&-; read c; echo rc=$?",
        session_id="reader",
    )
    assert (await io.stdout_str()) == "l1-l2\nrc=1\n"
    await ws.close()


@pytest.mark.asyncio
async def test_bare_exec_is_a_noop():
    ws = _ws()
    io = await ws.shell("exec; echo ok", session_id="reader")
    assert (await io.stdout_str()) == "ok\n"
    assert io.exit_code == 0
    await ws.close()


@pytest.mark.asyncio
async def test_exec_command_runs_and_ends_the_line():
    ws = _ws()
    io = await ws.shell("exec echo hi; echo after", session_id="reader")
    assert (io.exit_code, await io.stdout_str()) == (0, "hi\n")
    io = await ws.shell("exec nosuchcmd; echo after", session_id="reader")
    assert (io.exit_code, await io.stdout_str()) == (127, "")
    assert io.stderr == b"bash: line 1: exec: nosuchcmd: not found\n"
    io = await ws.shell(
        "mkdir -p /data/dir; printf 'echo ran\\n' > /data/run.sh; "
        "(exec /data/nope.sh); (cd /data && exec ./run.sh); (exec /data/dir); "
        "(exec <(echo echo hi))",
        session_id="reader",
    )
    assert io.exit_code == 126
    assert io.stderr == (
        b"bash: line 1: /data/nope.sh: No such file or directory\n"
        b"bash: line 1: /data/run.sh: Permission denied\n"
        b"bash: line 1: exec: /data/run.sh: cannot execute: Permission denied\n"
        b"bash: line 1: /data/dir: Is a directory\n"
        b"bash: line 1: exec: /data/dir: cannot execute: Is a directory\n"
        b"bash: line 1: /dev/fd/63: Permission denied\n"
        b"bash: line 1: exec: /dev/fd/63: cannot execute: Permission denied\n"
    )
    io = await ws.shell("echo survived", session_id="reader")
    assert await io.stdout_str() == "survived\n"
    await ws.close()


@pytest.mark.asyncio
async def test_missing_target_leaves_redirect_unchanged():
    ws = _ws()
    io = await ws.shell("exec > /nodir/f; echo after", session_id="reader")
    assert (await io.stdout_str()) == "after\n"
    await ws.close()


@pytest.mark.asyncio
async def test_append_creates_the_target_with_no_output():
    """bash opens an `exec >>` target as it processes the exec, so the
    file is there before any statement runs."""
    ws = _ws()
    io = await ws.shell(
        "( exec >> /data/new; ); test -e /data/new", session_id="reader"
    )
    assert io.exit_code == 0
    await ws.close()


@pytest.mark.asyncio
async def test_append_open_keeps_existing_bytes():
    ws = _ws()
    io = await ws.shell(
        "echo old > /data/keep; ( exec >> /data/keep; ); cat /data/keep",
        session_id="reader",
    )
    assert (await io.stdout_str()) == "old\n"
    await ws.close()


@pytest.mark.asyncio
async def test_opened_targets_take_the_umask_mode():
    """The same rule a plain `>` redirect follows, since both open a
    file: 0666 masked by the session umask."""
    ws = _ws()
    io = await ws.shell(
        "umask 077; ( exec > /data/m; echo z ); ( exec >> /data/a; ); "
        "stat -c '%a %n' /data/m /data/a",
        session_id="reader",
    )
    assert (await io.stdout_str()) == "600 /data/m\n600 /data/a\n"
    await ws.close()


@pytest.mark.asyncio
async def test_standard_descriptors_open_in_the_other_direction():
    # bash accepts `exec 0>f` (fd 0 write-only: a read is EBADF) and
    # `exec 1<f` / `exec 2<f` (the stream read-only: a write fails),
    # pinned on 5.2; the file itself stays what the redirect made it.
    ws = _ws()
    try:
        await ws.shell(
            "echo original > /data/input; echo readable > /data/source"
        )
        io = await ws.shell(
            "( exec 0>/data/input; echo rc=$?; cat; "
            "echo rc=$?; read v; echo rc=$? )"
        )
        assert await io.stdout_str() == "rc=0\nrc=1\nrc=1\n"
        assert "cat: -: Bad file descriptor" in (await io.stderr_str())
        assert await _file(ws, "/data/input") == ""
        io = await ws.shell("( exec 1</data/source; echo hi; echo rc=$? >&2 )")
        assert await io.stdout_str() == ""
        assert await io.stderr_str() == (
            "bash: line 1: echo: write error: Bad file descriptor\nrc=1\n"
        )
        io = await ws.shell("( exec 2</data/source; echo hi >&2; echo rc=$? )")
        assert await io.stdout_str() == "rc=1\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_explicit_stdin_file_redirect_persists():
    ws = _ws()
    try:
        await ws.shell("echo readable > /data/input; exec 0</data/input")
        io = await ws.shell("read value; echo $value")
        assert await io.stdout_str() == "readable\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_failed_later_redirect_puts_every_earlier_one_back():
    # bash 5.2 keeps the file each earlier redirect opened but restores
    # the descriptors, and writes the diagnostic through the descriptors
    # as they stood at the failure.
    ws = _ws()
    missing = "bash: line 1: /data/missing: No such file or directory\n"
    try:
        io = await ws.shell("exec > /data/good < /data/missing; echo visible")
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == ("visible\n", missing, 0)
        assert await _file(ws, "/data/good") == ""
        io = await ws.shell("exec 2> /data/e < /data/missing; echo toerr >&2")
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "",
            "toerr\n",
        )
        assert await _file(ws, "/data/e") == missing
        io = await ws.shell("exec > /data/expanded >$((1/0))")
        assert io.exit_code == 1
        io = await ws.shell("echo restored")
        assert await io.stdout_str() == "restored\n"
        assert await _file(ws, "/data/expanded") == ""
        io = await ws.shell(
            "exec > /data/g2; exec >> /data/g3 < /data/missing; echo where"
        )
        assert (await io.stdout_str(), await io.stderr_str()) == ("", missing)
        assert await _file(ws, "/data/g2") == "where\n"
        assert await _file(ws, "/data/g3") == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_dups_copy_the_terminal_stream_they_name():
    # bash 5.2: `exec 2>&1` puts stderr on the terminal's stdout, `exec
    # 1>&2` the reverse, and a dup copies the target as it stood, so
    # `1>&2` then `2>&1` leaves both on stderr.
    ws = _ws()
    try:
        io = await ws.shell("( exec 2>&1; echo err >&2 ); echo after >&2")
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "err\n",
            "after\n",
        )
        io = await ws.shell("( exec 1>&2; echo a ); echo b")
        assert (await io.stdout_str(), await io.stderr_str()) == ("b\n", "a\n")
        io = await ws.shell("( exec 1>&2; exec 2>&1; echo a; echo b >&2 )")
        assert (await io.stdout_str(), await io.stderr_str()) == ("", "a\nb\n")
        io = await ws.shell(
            "( exec 2>&1 < /data/missing; echo out; echo err >&2 )"
        )
        assert (
            await io.stdout_str(),
            await io.stderr_str(),
            io.exit_code,
        ) == (
            "bash: line 1: /data/missing: No such file or directory\nout\n",
            "err\n",
            0,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_stream_bound_to_stdin_cannot_be_written():
    # bash 5.2: after `exec 1>&0` every write to stdout is `write error:
    # Bad file descriptor`, status 1; with stderr bound there the
    # message itself has nowhere to go.
    ws = _ws()
    try:
        io = await ws.shell(
            "( exec 1>&0; echo hi; echo rc=$? >&2; echo again ); echo back"
        )
        assert (await io.stdout_str(), await io.stderr_str()) == (
            "back\n",
            "bash: line 1: echo: write error: Bad file descriptor\nrc=1\n"
            "bash: line 1: echo: write error: Bad file descriptor\n",
        )
        io = await ws.shell("( exec 2>&0; echo hi >&2; echo rc=$? )")
        assert (await io.stdout_str(), await io.stderr_str()) == ("rc=1\n", "")
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command,stdout,stderr,code",
    [
        ("printf x >/data/f; exec 1</data/f; exec 0<&1; cat >&2", "", "x", 0),
        # A stream aliased onto stdin's read end reads what stdin reads, and
        # keeps the file a `exec <f` bound even after `exec 0<&-`.
        (
            "printf x >/data/f; exec </data/f; exec 1<&0; cat <&1 >&2; "
            "echo rc=$? >&2",
            "",
            "xrc=0\n",
            0,
        ),
        (
            "printf x >/data/f; exec </data/f; exec 1<&0; exec 0<&-;"
            "cat <&1 >&2; "
            "echo rc=$? >&2",
            "",
            "xrc=0\n",
            0,
        ),
        (
            "printf x >/data/f; exec </data/f; exec 2<&0; cat <&2 >&2",
            "",
            "",
            1,
        ),
        (
            "printf x | { exec 1<&0; cat <&1 >&2; }; echo rc=$? >&2",
            "",
            "xrc=0\n",
            0,
        ),
        (
            "printf xy >/data/f; exec 1</data/f; exec 0<&1; exec 1>&-; cat >&2",
            "",
            "xy",
            0,
        ),
        (
            "printf x >/data/f; exec 1</data/f; exec 0<&1; exec 1>&2; cat",
            "",
            "x",
            0,
        ),
        ("printf x >/data/f; exec 2</data/f; exec 0<&2; cat >&2", "", "", 1),
        (
            "printf x >/data/f; exec 1</data/f; cat <&1 >&2; echo rc=$? >&2",
            "",
            "xrc=0\n",
            0,
        ),
        # A dup is another descriptor on the same open file: a read
        # through either moves the one offset, whatever fd 0 was bound
        # to in between, and each open starts its own.
        (
            "printf 'a\\nb\\n' >/data/f; exec </data/f; exec 1<&0; "
            'read x; exec 0<&1; read y; echo "[$x][$y]" >&2',
            "",
            "[a][b]\n",
            0,
        ),
        (
            "printf 'a\\nb\\n' >/data/f; exec 1</data/f; read x <&1; "
            'read y <&1; echo "[$x][$y]" >&2',
            "",
            "[a][b]\n",
            0,
        ),
        (
            "printf 'a\\nb\\n' >/data/f; exec 1</data/f; exec 0<&1; "
            "read x; exec 1</data/f; exec 0<&1; read y; "
            'echo "[$x][$y]" >&2',
            "",
            "[a][a]\n",
            0,
        ),
        (
            "printf 'a\\nb\\n' >/data/f; exec </data/f; exec 1<&0; "
            "exec </data/f; read x; read y; exec 0<&1; read z; "
            'echo "[$x][$y][$z]" >&2',
            "",
            "[a][b][a]\n",
            0,
        ),
        (
            "printf 'a\\n' >/data/f; exec 1</data/f; cat <&1 >&2; "
            "cat <&1 >&2; echo rc=$? >&2",
            "",
            "a\nrc=0\n",
            0,
        ),
        (
            "printf 'a\\nb\\n' >/data/f; exec 1</data/f; ( read x <&1; "
            'echo "[$x]" >&2 ); read y <&1; echo "[$y]" >&2',
            "",
            "[a]\n[b]\n",
            0,
        ),
        (
            "printf 'a\\nb\\nc\\n' >/data/f; exec 1</data/f; exec 0<&1; "
            'read x; read y <&1; read z; echo "[$x][$y][$z]" >&2',
            "",
            "[a][b][c]\n",
            0,
        ),
        (
            "printf 'a\\nb\\n' >/data/f; ( exec 2</data/f; exec 1<&2; "
            'read x <&1; read y <&2; echo "[$x][$y]" >/data/o ); '
            "cat /data/o",
            "[a][b]\n",
            "",
            0,
        ),
        (
            "printf 'a\\nb\\n' >/data/f; ( exec 1</data/f; exec 2>&1; "
            'read x <&2; read y <&1; echo "[$x][$y]" >/data/o ); '
            "cat /data/o",
            "[a][b]\n",
            "",
            0,
        ),
        (
            "printf 'a\\n' >/data/f; printf 'p\\n' | ( exec 1<&0; "
            'exec </data/f; exec 0<&1; read x; echo "[$x]" >&2 )',
            "",
            "[p]\n",
            0,
        ),
        (
            "printf 'a\\n' >/data/f; exec 1</data/f; rm /data/f; "
            'read x <&1; echo "[$x]" >&2',
            "",
            "[a]\n",
            0,
        ),
        (
            "exec 0>/data/f; echo x >&0; echo y >&0; cat /data/f",
            "x\ny\n",
            "",
            0,
        ),
        (
            "exec 0>/data/f; { echo a; echo b; } >&0; cat /data/f",
            "a\nb\n",
            "",
            0,
        ),
        ("exec 0>/data/f; echo x >&0; exec 0<&-; cat /data/f", "x\n", "", 0),
        (
            "exec 0>/data/f; echo x >&0; exec 1>&0; echo y; exec 1>&2; "
            "cat /data/f >&2",
            "",
            "x\ny\n",
            0,
        ),
        ("exec 0>/data/f; echo x 1>&0 2>&0; cat /data/f", "x\n", "", 0),
        ("exec 0<&1; echo x >&0", "x\n", "", 0),
        (
            "echo x >&0; echo rc=$?",
            "rc=1\n",
            "bash: line 1: echo: write error: Bad file descriptor\n",
            0,
        ),
    ],
)
async def test_descriptor_identities_survive_dups(
    command, stdout, stderr, code
):
    # bash 5.2 on debian:stable-slim with stdin from /dev/null: a stream
    # opened for reading keeps the file through a dup (`exec 1<f; exec
    # 0<&1`) and answers a transient `<&1`; fd 0 opened for writing takes
    # a transient `>&0`, appending as bash's shared offset does.
    ws = _ws()
    try:
        io = await ws.shell(command)
        assert await io.stdout_str() == stdout
        assert await io.stderr_str() == stderr
        assert io.exit_code == code
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command, stdout",
    [
        ('exec yes | head -n1; echo "${PIPESTATUS[@]}"', "y\n141 0\n"),
        ('( exec yes ) | head -n1; echo "${PIPESTATUS[@]}"', "y\n141 0\n"),
        ('{ exec yes; } | head -n1; echo "${PIPESTATUS[@]}"', "y\n141 0\n"),
        ("f() { exec yes; }; f | head -n2", "y\ny\n"),
        (
            "exec sh -c 'echo a >> /data/ran; yes' | head -n1; cat /data/ran",
            "y\na\n",
        ),
    ],
)
async def test_exec_streams_to_a_reader_that_stops(
    command: str, stdout: str
) -> None:
    # The program writes where the statement writes as it runs, so a
    # reader that stops early stops it (bash 5.2 on debian:stable-slim:
    # `exec yes | head -n1` is `y` and `141 0`).
    ws = _ws()
    try:
        io = await asyncio.wait_for(ws.shell(command), 30)
        assert (await io.stdout_str(), io.exit_code) == (stdout, 0)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_exec_hands_on_returned_output_unread() -> None:
    # With nowhere to write, what the program returned rides the signal
    # as it is, for the boundary the signal reaches to read.
    registry = MountRegistry()
    session = SessionState(session_id="s")
    seen: list[JobConsole | None] = []

    async def returned() -> AsyncIterator[bytes]:
        yield b"out\n"

    stream = returned()

    async def execute_fn(line: str, **kwargs: Any) -> IOResult:
        seen.append(kwargs.get("sink"))
        return IOResult(stdout=stream, stderr=b"err\n", exit_code=3)

    with pytest.raises(ExitSignal) as raised:
        await handle_exec_command(["echo", "x"], session, execute_fn, registry)
    assert seen == [None]
    assert raised.value.stdout is stream
    assert (raised.value.exit_code, raised.value.stderr) == (3, b"err\n")
    assert await materialize(raised.value.stdout) == b"out\n"
    sink = JobConsole()
    with pytest.raises(ExitSignal):
        await handle_exec_command(
            ["echo", "x"], session, execute_fn, registry, sink=sink
        )
    assert seen[-1] is sink


GNU_EXEC_INPUT = [
    (
        "printf abc > f; exec < f; stat -c '%F %s' -",
        "regular file 3\n",
        "",
        0,
    ),
    (
        "printf abc > f; exec < f; wc -c",
        "3\n",
        "",
        0,
    ),
    (
        "printf abc > f; exec 3< f; stat -c '%F %s' - <&3",
        "regular file 3\n",
        "",
        0,
    ),
    (
        "mkdir d; exec < d; stat -c %F -",
        "directory\n",
        "",
        0,
    ),
    (
        "printf abc | { exec 3<&0; stat -c %F - <&3; }",
        "fifo\n",
        "",
        0,
    ),
    (
        "printf abc > f; exec < f; test -f /dev/stdin; echo rc=$?",
        "rc=0\n",
        "",
        0,
    ),
    (
        "mkdir -m 700 d; exec < d; stat -c '%F %a' -",
        "directory 700\n",
        "",
        0,
    ),
    (
        "printf abc > f; exec < f; mv f saved; mkdir f; stat -c %F -; "
        "test -f /dev/stdin; echo rc=$?; cat",
        "regular file\nrc=0\nabc",
        "",
        0,
    ),
    (
        "printf abc > f; exec < f; rm f; stat -c '%F %s' -; "
        "test -f /dev/stdin; echo rc=$?",
        "regular file 3\nrc=0\n",
        "",
        0,
    ),
    (
        "printf abc > f; exec 3< f; mv f g; printf xyzw > f; "
        "stat -c '%F %s' - <&3",
        "regular file 3\n",
        "",
        0,
    ),
    (
        "printf abc > f; touch other; exec < f; rm other; printf def "
        ">> f; stat -c %s -",
        "6\n",
        "",
        0,
    ),
    (
        "printf abc > f; exec 3< f; mv f saved; printf def >> saved; "
        "stat -c %s - <&3; rm saved; stat -c %s - <&3",
        "6\n6\n",
        "",
        0,
    ),
    (
        "printf abc > f; touch other; exec < f; mv other elsewhere; "
        "printf def >> f; chmod 600 f; stat -c '%s %a' -",
        "6 600\n",
        "",
        0,
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr", "status"), GNU_EXEC_INPUT
)
async def test_exec_gives_the_shell_what_the_redirect_opened(
    line, stdout, stderr, status
):
    # Outputs from bash 5.2 and GNU coreutils 9.7 (debian:stable-slim).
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
