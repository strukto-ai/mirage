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

import pytest

from mirage import RAMVFS, MountMode, Workspace
from mirage.accessor.base import NOOPAccessor
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.config import Context
from mirage.commands.spec.types import CommandSpec
from mirage.io.async_line_iterator import AsyncLineIterator
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.runtime.python.monty.runtime import MontyRuntime
from mirage.types import PathSpec


async def drain(
    accessor: NOOPAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    return await materialize(ctx.stdin), IOResult()


@pytest.mark.asyncio
async def test_a_heredoc_body_expands_by_its_own_escapes():
    # The body rides in a double-quoted word, but a quote is plain text in
    # it and a backslash escapes only `$`, a backtick and itself.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(
            'x=v; cat <<E\n"$x" \\"y\\" \\q \\$x \\\\ `echo t`\nE'
        )
        assert await io.stdout_str() == '"v" \\"y\\" \\q $x \\ t\n'
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "expected"),
    [
        ('echo hi | { x=$(cat); echo "[$x]"; }', "[hi]\n"),
        ('echo hi | echo "[$(cat)]"', "[hi]\n"),
        ('echo hi | { x=$(</dev/stdin); echo "[$x]"; }', "[hi]\n"),
        # What a substitution reads is gone, and what it leaves is not.
        ('echo hi | { x=$(cat); cat; echo "[$x]"; }', "[hi]\n"),
        ('echo hi | { x=$(true); cat; echo "[$x]"; }', "hi\n[]\n"),
        (
            "printf 'a\\nb\\n' | while read -r l; do "
            'x=$(cat); echo "$l [$x]"; done',
            "a [b]\n",
        ),
        # A command's words expand before its redirect applies, and a
        # construct's body after.
        ('echo hi | { x=$(cat) < f; echo "[$x]"; }', "[hi]\n"),
        ('echo hi | { x=$(cat); echo "[$x]"; } < f', "[file]\n"),
        ("echo f | cat < $(cat)", "file\n"),
        # A word the construct expands itself reads what `exec <` opened.
        (
            "echo hi | { exec < f; for i in $(cat); do echo $i; done; }",
            "file\n",
        ),
        (
            "for i in 1; do exec < f; for ((j=$(wc -l); j < 3; j++)); "
            "do echo $j; done; done",
            "1\n2\n",
        ),
        ("echo hi | case hi in $(cat)) echo matched;; esac", "matched\n"),
        ("printf 'a\\nb\\n' | cat 2>$(read x; echo e)", "b\n"),
        ("printf 'a\\nb\\n' | cat 2>`read x; echo e`", "b\n"),
        # A copy of the input a child shell closes stays open in its parent.
        ("echo hi | { x=$(exec 3<&0); cat; }", "hi\n"),
        ("echo hi | { cat <(exec 3<&0); cat; }", "hi\n"),
        ("echo hi | { (exec 3<&0); cat; }", "hi\n"),
        ("echo hi | { bash -c 'exec 3<&0'; cat; }", "hi\n"),
        ("echo hi | { exec 3<&0; exec 3<&-; cat; }", "hi\n"),
        (
            "echo hi | { x=$({ exec 3<&0; } > /dev/null; exec 3<&-; cat); "
            'echo "[$x]"; cat; }',
            "[hi]\n",
        ),
        (
            "echo hi | { { exec 3<&0; } < /dev/stdin; exec 3<&-; cat; }",
            "hi\n",
        ),
        # No input at all ends at once.
        ('x=$(cat); echo "[$x]"', "[]\n"),
    ],
)
async def test_a_substitution_reads_the_input_of_its_shell(line, expected):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("echo file > /f; cd /")
        io = await asyncio.wait_for(ws.shell(line), 10)
        assert (await io.stdout_str(), io.exit_code) == (expected, 0)
        assert await io.stderr_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr"),
    [
        # What the words say goes out before the command writes.
        ("{ echo $(echo a >&2; echo b); } 2>&1", "a\nb\n", ""),
        ("{ bash -c 'echo $0' $(echo a >&2; echo b); } 2>&1", "a\nb\n", ""),
        ("{ cat <<< $(echo a >&2; echo b); } 2>&1", "a\nb\n", ""),
        ("{ echo $(echo a >&2) $(echo b >&2) c; } 2>&1", "a\nb\nc\n", ""),
        (
            "{ for i in $(echo a >&2; echo b); do echo $i; done; } 2>&1",
            "a\nb\n",
            "",
        ),
        (
            "{ x=$(y=$(echo a >&2; echo c); echo b >&2; echo $y); "
            "echo $x; } 2>&1",
            "a\nb\nc\n",
            "",
        ),
        (
            "{ v=(1); echo ${v[-5]} $(echo a >&2) b; } 2>&1",
            "bash: line 1: v: bad array subscript\na\nb\n",
            "",
        ),
        (
            "{ echo $(< /nope) a; } 2>&1",
            "bash: line 1: /nope: No such file or directory\na\n",
            "",
        ),
        # A command's own redirect does not reach its words, and a
        # construct's does.
        ("echo $(echo a >&2; echo b) 2>/dev/null", "b\n", "a\n"),
        ("x=$(echo a >&2; echo b) 2>/dev/null; echo $x", "b\n", "a\n"),
        ("{ x=$(echo a >&2; echo b); } 2>/dev/null; echo $x", "b\n", ""),
        (
            "for i in $(echo a >&2; echo b); do echo $i; done 2>/dev/null",
            "b\n",
            "",
        ),
        # It goes out as it is said: the substitution waits for its reader.
        (
            "{ x=$(echo a >&2; until [ -e /go ]; do sleep 0.01; done; "
            "echo b); echo $x; } 2>&1 | { read l; echo $l; : > /go; cat; }",
            "a\nb\n",
            "",
        ),
    ],
)
async def test_a_substitution_writes_to_the_stderr_of_its_shell(
    line, stdout, stderr
):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await asyncio.wait_for(ws.shell(line), 10)
        assert (await io.stdout_str(), await io.stderr_str()) == (
            stdout,
            stderr,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_substitution_leaves_a_pipe_still_being_written():
    # The writer waits for what the reader does with the first line, so a
    # substitution that read ahead to the end would never return.
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    line = (
        "{ echo a; until [ -e /got ]; do sleep 0.01; done; echo b; } | "
        '{ x=$(head -n 1); echo "$x" > /got; y=$(cat); echo "$x $y"; }'
    )
    try:
        io = await asyncio.wait_for(ws.shell(line), 10)
        assert await io.stdout_str() == "a b\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "program",
    ["drain", 'python3 -c \'print((stdin or b"").decode(), end="")\''],
    ids=["cli", "runtime"],
)
@pytest.mark.parametrize(
    ("line", "expected"),
    [
        # One that takes all of its input leaves the loop's alone.
        ("x=$(PROGRAM)", "a []\nb []\n"),
        ("x=$(PROGRAM | cat)", "a []\nb []\n"),
        ("x=$( (PROGRAM) )", "a []\nb []\n"),
        ("x=$(cat <(PROGRAM))", "a []\nb []\n"),
        ("cat <(PROGRAM); x=", "a []\nb []\n"),
        ("x=$(find / -maxdepth 0 -exec bash /p ';')", "a []\nb []\n"),
        ("x=$(awk 'BEGIN { system(\"bash /p\") }')", "a []\nb []\n"),
        ("x=$(true < /f; PROGRAM)", "a []\nb []\n"),
        # What the line itself hands it still arrives.
        ("x=$(echo in | PROGRAM)", "a [in]\nb [in]\n"),
        ("x=$(PROGRAM <<< in)", "a [in]\nb [in]\n"),
        ("x=$(echo in | tee >(PROGRAM) > /dev/null)", "a [in]\nb [in]\n"),
        ("PROGRAM; x=", "b\na []\n"),
        ("exec 3<&0; x=$(PROGRAM <&3)", "a [b]\n"),
        ("exec 3<&0; x=$({ PROGRAM; } <&3)", "a [b]\n"),
        ("x=$(PROGRAM <&0)", "a [b]\n"),
        ("x=$({ PROGRAM; } <&0)", "a [b]\n"),
        ("exec 3<&0; x=$(exec <&3; PROGRAM)", "a [b]\n"),
        # So does what `exec <` opened, as before.
        ("exec < /f; x=$(PROGRAM)", "a [file]\n"),
        ("exec < /f; x=$(bash /p)", "a [file]\n"),
    ],
)
async def test_a_program_in_a_substitution_takes_no_inherited_input(
    program, line, expected
):
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    ws.register_cli(
        "drain",
        CLI(
            spec=CommandSpec(name="drain"), handlers={"": CLIHandler(fn=drain)}
        ),
    )
    loop = (
        "printf 'a\\nb\\n' | while read -r l; do BODY; echo \"$l [$x]\"; done"
    )
    try:
        await ws.shell(f"echo file > /f; cat > /p <<'EOF'\n{program}\nEOF")
        body = line.replace("PROGRAM", program)
        io = await asyncio.wait_for(ws.shell(loop.replace("BODY", body)), 10)
        assert await io.stdout_str() == expected
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_kept_copy_of_a_lines_input_closes_with_its_descriptor():
    closed = asyncio.Event()

    async def source():
        try:
            yield b"a\n"
            yield b"b\n"
        finally:
            closed.set()

    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("exec 3<&0; read x <&3", stdin=source())
        assert not closed.is_set()
        await ws.shell("exec 3<&-")
        assert closed.is_set()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_file_the_shell_opened_closes_with_its_last_copy(monkeypatch):
    released = []
    release = AsyncLineIterator.release

    async def counted(self):
        released.append(self)
        await release(self)

    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        await ws.shell("echo file > /f; exec < /f; exec 3<&0; exec 3<&-")
        monkeypatch.setattr(AsyncLineIterator, "release", counted)
        await ws.shell("exec <&-")
        assert len(released) == 1
        await ws.shell("exec < /f; exec 3<&0; exec 3<&-; exec <&-")
        assert len(released) == 2
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["{ exec < <(yes); read x; } < /f", "{ exec 3< <(yes); } 3< /f"],
)
async def test_a_redirect_ends_a_substitution_only_it_named(line):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    gone = "while ps | grep -q 'yes$'; do sleep 0.01; done; echo gone"
    try:
        await ws.shell("echo file > /f")
        io = await asyncio.wait_for(ws.shell(f"{line}; {gone}"), 5)
        assert await io.stdout_str() == "gone\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "expected"),
    [
        (
            "exec > >(cat); { echo a > /dev/null; } > /dev/null; echo b",
            "b\n",
        ),
        (
            "exec 3< <(sleep .05; echo sub); "
            "{ { :; } > /dev/null; } 3< /dev/null; cat <&3",
            "sub\n",
        ),
        (
            "exec 3< <(sleep .05; echo sub); "
            "{ exec 4< /dev/null; } 3< /dev/null; cat <&3",
            "sub\n",
        ),
    ],
)
async def test_a_substitution_a_redirect_shadows_stays_open(line, expected):
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await ws.shell(line)
        assert (await io.stdout_str(), io.exit_code) == (expected, 0)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "( exec 3< <(cat) ); echo x",
        "x=$(exec 3< <(cat); exec 3<&-); echo x",
        "bash -c 'exec 3< <(cat)'; echo x",
    ],
)
async def test_a_shell_ends_without_a_substitution_that_waits_for_input(line):
    waiting = asyncio.Event()

    async def idle():
        await waiting.wait()
        yield b""

    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await asyncio.wait_for(ws.shell(line, stdin=idle()), 5)
        assert (await io.stdout_str(), io.exit_code) == ("x\n", 0)
        await asyncio.wait_for(ws.close(), 5)
    finally:
        waiting.set()
        await ws.close()


@pytest.mark.asyncio
async def test_a_job_lets_go_of_a_substitution_its_own_redirect_closes():
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        io = await asyncio.wait_for(
            ws.shell(
                "exec 3> >(cat; touch /gone); "
                "{ { :; } > /dev/null; "
                "until [ -e /gone ]; do sleep .05; done; echo job; } 3>&- & "
                "exec 3>&-; wait $!"
            ),
            5,
        )
        assert (await io.stdout_str(), io.exit_code) == ("job\n", 0)
    finally:
        await ws.close()
