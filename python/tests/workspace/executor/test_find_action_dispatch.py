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
"""Tests for find's action flags (-delete, -print0, -ls).

Per-VFS find handlers only emit matched paths. The dispatcher
(`mirage/workspace/executor/find_action_dispatch.py:_apply_find_actions`)
reads the parsed action flags and applies the corresponding side
effect or output reformat.
"""

import asyncio
import re
from collections.abc import AsyncIterator

import pytest

from mirage.core.generic.find import depth_first_order
from mirage.io.stream import SharedStdin
from mirage.shell.console import JobConsole
from mirage.shell.console.types import Channel
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.machine import ScriptedMachine, ok
from tests.fixtures.vfs_io import dispatched


def _ws() -> Workspace:
    return Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)


def _ws_two_mounts() -> Workspace:
    return Workspace(
        {
            "/a": (RAMVFS(), MountMode.WRITE),
            "/b": (RAMVFS(), MountMode.WRITE),
        }
    )


def _run(coro):
    return asyncio.run(coro)


async def _setup_html_files(ws: Workspace) -> None:
    ws.create_session("s")
    await ws.shell("mkdir -p /a/b", session_id="s")
    await ws.shell("touch /foo.html /bar.htm /a/b/baz.html", session_id="s")


# ── -delete ────────────────────────────────────────────────────


def test_delete_removes_matched_files() -> None:
    async def _go():
        ws = _ws()
        await _setup_html_files(ws)
        r = await ws.shell("find / -name '*.html' -delete", session_id="s")
        assert r.exit_code == 0
        assert await r.stdout_str() == ""
        assert await r.stderr_str() == ""
        # html files gone
        check = await ws.shell("find / -name '*.html'", session_id="s")
        assert await check.stdout_str() == ""
        # htm preserved
        htm = await ws.shell("find / -name '*.htm'", session_id="s")
        assert "/bar.htm" in await htm.stdout_str()

    _run(_go())


def test_delete_silent_unless_print() -> None:
    async def _go():
        ws = _ws()
        await _setup_html_files(ws)
        r = await ws.shell("find / -name '*.html' -delete", session_id="s")
        assert await r.stdout_str() == ""

    _run(_go())


def test_delete_with_print_emits_matches() -> None:
    async def _go():
        ws = _ws()
        await _setup_html_files(ws)
        r = await ws.shell(
            "find / -name '*.html' -print -delete", session_id="s"
        )
        out = await r.stdout_str()
        assert "/foo.html" in out
        assert "/a/b/baz.html" in out

    _run(_go())


def test_delete_refuses_mount_roots() -> None:
    # A mount's contents go and its root is busy, as the kernel answers
    # find's rmdir of a mountpoint (coreutils 9.7 over a tmpfs).
    async def _go():
        ws = _ws_two_mounts()
        ws.create_session("s")
        await ws.shell("touch /a/x.html /b/y.html", session_id="s")
        r = await ws.shell("find /a /b -delete", session_id="s")
        assert r.exit_code == 1
        assert await r.stderr_str() == (
            "find: cannot delete '/a': Device or resource busy\n"
            "find: cannot delete '/b': Device or resource busy\n"
        )
        ls = await ws.shell("ls -A /a /b", session_id="s")
        assert await ls.stdout_str() == "/a:\n\n/b:\n"

    _run(_go())


def test_delete_deepest_first() -> None:
    # Children deleted before parents so non-empty-dir errors
    # don't fire.
    async def _go():
        ws = _ws()
        ws.create_session("s")
        await ws.shell("mkdir -p /tmp/a/b", session_id="s")
        await ws.shell("touch /tmp/a/b/file.txt", session_id="s")
        r = await ws.shell("find /tmp -name '*.txt' -delete", session_id="s")
        assert r.exit_code == 0

    _run(_go())


# ── -print0 ────────────────────────────────────────────────────


def test_print0_separates_with_nul() -> None:
    async def _go():
        ws = _ws()
        await _setup_html_files(ws)
        r = await ws.shell("find / -name '*.html' -print0", session_id="s")
        out = await r.stdout_str()
        assert "\x00" in out
        assert "\n" not in out.replace("\x00", "")
        assert out.endswith("\x00")

    _run(_go())


# ── -ls ────────────────────────────────────────────────────────


def test_ls_renders_finds_own_layout_per_match() -> None:
    # GNU findutils 4.10 `-ls` is not `ls -l`: inode and 1K blocks lead,
    # and every column has a fixed width (inode 9, blocks 6, links 3,
    # owner and group 8 left-aligned, size 8). A VFS has no inode, so
    # that column carries `?`, the answer `stat %i` gives; the blocks are
    # what ext4 allocates for the size, as `%k` says.
    async def _go():
        ws = _ws()
        await _setup_html_files(ws)
        r = await ws.shell("find / -name '*.html' -ls", session_id="s")
        out = await r.stdout_str()
        lines = [ln for ln in out.split("\n") if ln]
        assert len(lines) >= 2
        for line in lines:
            assert re.fullmatch(
                r"        \? {6}\d -rw-r--r--   1 root     root     "
                r" {7}\d [A-Z][a-z]{2} [ \d]\d \d\d:\d\d /.*\.html",
                line,
            ), line

    _run(_go())


# ── default behavior unchanged ─────────────────────────────────


def test_no_action_flag_unchanged() -> None:
    # find without action flags must behave as before.
    async def _go():
        ws = _ws()
        await _setup_html_files(ws)
        r = await ws.shell("find / -name '*.html'", session_id="s")
        out = await r.stdout_str()
        assert "/foo.html" in out
        assert "/a/b/baz.html" in out
        assert "\x00" not in out

    _run(_go())


# ── synthetic mount entries honor -name ───────────────────────


def test_mount_entries_filtered_by_name() -> None:
    # Without -type filter, mount roots are synthesized as dir
    # entries. -name must still apply to those entries so user
    # intent ("find files matching X") isn't overridden by
    # spurious mount listings.
    async def _go():
        ws = _ws_two_mounts()
        ws.create_session("s")
        # /a and /b are mounts; -name 'a' should match only /a.
        r = await ws.shell("find / -name 'a' -type d", session_id="s")
        lines = (await r.stdout_str()).strip().split("\n")
        assert "/a" in lines
        assert "/b" not in lines

    _run(_go())


def test_delete_removes_emptied_directories() -> None:
    async def _go():
        ws = _ws()
        ws.create_session("s")
        await ws.shell("mkdir -p /tree/deep", session_id="s")
        await ws.shell("touch /tree/deep/f.txt", session_id="s")
        r = await ws.shell("find /tree -delete", session_id="s")
        assert r.exit_code == 0
        assert await r.stderr_str() == ""
        check = await ws.shell("test -e /tree", session_id="s")
        assert check.exit_code == 1
        await ws.close()

    _run(_go())


# ── -exec ──────────────────────────────────────────────────


async def _exec_ws() -> Workspace:
    ws = _ws()
    ws.create_session("s")
    await ws.shell(
        "mkdir -p /w/d/sub; printf 'a\\n' > /w/d/a.txt; "
        "printf 'bb\\n' > /w/d/b.txt; printf x > /w/d/sub/c.txt; cd /w",
        session_id="s",
    )
    return ws


async def _run_line(ws: Workspace, line: str) -> tuple[str, str, int]:
    r = await ws.shell(line, session_id="s")
    return await r.stdout_str(), await r.stderr_str(), r.exit_code


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            r'find d -name "*.txt" -exec echo got {} \;',
            "got d/a.txt\ngot d/b.txt\ngot d/sub/c.txt\n",
            "",
            0,
        ),
        (
            'find d -name "*.txt" -exec echo got {} +',
            "got d/a.txt d/b.txt d/sub/c.txt\n",
            "",
            0,
        ),
        (r'find d -name "*.txt" -exec false \;', "", "", 0),
        ('find d -name "*.txt" -exec false {} +', "", "", 1),
        (r'find d -name "*.txt" -exec false \; -print', "", "", 0),
        (
            r'find d -name "*.txt" -exec echo {} \; -print',
            "d/a.txt\nd/a.txt\nd/b.txt\nd/b.txt\nd/sub/c.txt\nd/sub/c.txt\n",
            "",
            0,
        ),
        (
            r'find d -name "*.txt" -exec nosuchcmd {} \;',
            "",
            "find: 'nosuchcmd': No such file or directory\n" * 3,
            0,
        ),
        (
            r'find d -name "*.txt" -exec echo x{}y \;',
            "xd/a.txty\nxd/b.txty\nxd/sub/c.txty\n",
            "",
            0,
        ),
        (
            r'find d -name "*.txt" -exec echo pre {} \; -exec echo post {} \;',
            "pre d/a.txt\npost d/a.txt\npre d/b.txt\npost d/b.txt\n"
            "pre d/sub/c.txt\npost d/sub/c.txt\n",
            "",
            0,
        ),
        (
            r'find d -name "*.txt" -exec echo "a b" {} \;',
            "a b d/a.txt\na b d/b.txt\na b d/sub/c.txt\n",
            "",
            0,
        ),
        (
            'find d -name "*.txt" -exec sh -c "echo err >&2; exit 3" {} +',
            "",
            "err\n",
            1,
        ),
        (
            r'find d -name "*.txt" -exec echo {} \; -exec false \; -print',
            "d/a.txt\nd/b.txt\nd/sub/c.txt\n",
            "",
            0,
        ),
        (
            r'find d -name "*.txt" -exec grep -q x {} \; -print',
            "d/sub/c.txt\n",
            "",
            0,
        ),
        (
            'find d -name "*.txt" -exec echo {} + -print',
            "d/a.txt\nd/b.txt\nd/sub/c.txt\nd/a.txt d/b.txt d/sub/c.txt\n",
            "",
            0,
        ),
        ("find d -name nomatch -exec echo batch {} +", "", "", 0),
        (
            "find d \\( -name a.txt -o -name b.txt \\) -exec echo {} \\;",
            "d/a.txt\nd/b.txt\n",
            "",
            0,
        ),
        (r"find -name a.txt -exec echo {} \;", "./d/a.txt\n", "", 0),
        (
            r"find /w/d -name b.txt -exec echo abs {} \;",
            "abs /w/d/b.txt\n",
            "",
            0,
        ),
    ],
)
async def test_exec_matches_gnu(line, stdout, stderr, code):
    # Pinned against GNU findutils on debian:stable-slim.
    ws = await _exec_ws()
    assert await _run_line(ws, line) == (stdout, stderr, code)


@pytest.mark.asyncio
async def test_exec_with_print0_interleaves():
    ws = await _exec_ws()
    out, _, code = await _run_line(
        ws, r"find d -name a.txt -exec echo {} \; -print0"
    )
    assert out == "d/a.txt\nd/a.txt\0"
    assert code == 0


@pytest.mark.asyncio
async def test_exec_then_delete_removes_accepted_rows():
    ws = await _exec_ws()
    out, err, code = await _run_line(
        ws, r'find d -name "*.txt" -exec cat {} \; -delete'
    )
    assert (out, err, code) == ("a\nbb\nx", "", 0)
    listing, _, _ = await _run_line(ws, "find d -type f")
    assert listing == ""


@pytest.mark.asyncio
async def test_delete_runs_at_its_position():
    # GNU: the row is gone before the next action sees it, so cat fails,
    # its failure ends the chain, and -print never fires.
    ws = await _exec_ws()
    out, err, code = await _run_line(
        ws, r"find d -type f -delete -exec cat {} \; -print"
    )
    assert (out, err, code) == (
        "",
        "cat: d/a.txt: No such file or directory\n"
        "cat: d/b.txt: No such file or directory\n"
        "cat: d/sub/c.txt: No such file or directory\n",
        0,
    )
    listing, _, _ = await _run_line(ws, "find d -type f")
    assert listing == ""


@pytest.mark.asyncio
async def test_delete_orders_a_directory_after_its_contents():
    # -delete implies -depth, so every action runs in that order.
    ws = await _exec_ws()
    out, err, code = await _run_line(
        ws, r"find d -exec echo saw {} \; -delete -print"
    )
    assert (out, err, code) == (
        "saw d/a.txt\nd/a.txt\nsaw d/b.txt\nd/b.txt\nsaw d/sub/c.txt\n"
        "d/sub/c.txt\nsaw d/sub\nd/sub\nsaw d\nd\n",
        "",
        0,
    )
    assert await _run_line(ws, "test -e d") == ("", "", 1)


@pytest.mark.asyncio
async def test_depth_reorders_the_implicit_print():
    ws = await _exec_ws()
    post = "d/a.txt\nd/b.txt\nd/sub/c.txt\nd/sub\nd\n"
    assert await _run_line(ws, "find d -depth") == (post, "", 0)
    assert await _run_line(ws, "find d -depth -print") == (post, "", 0)
    assert await _run_line(ws, "find d") == (
        "d\nd/a.txt\nd/b.txt\nd/sub\nd/sub/c.txt\n",
        "",
        0,
    )


@pytest.mark.asyncio
async def test_depth_orders_each_start_point_on_its_own():
    # GNU findutils 4.10 walks each start point to completion, so
    # `find b a -depth` is b's tree post-order, then a's: one sort over
    # every row put a's tree first, and -delete removed in that order.
    ws = await _exec_ws()
    await ws.shell(
        "mkdir -p b a; printf x > b/x; printf y > a/y", session_id="s"
    )
    assert await _run_line(ws, "find b a -depth") == (
        "b/x\nb\na/y\na\n",
        "",
        0,
    )
    assert await _run_line(ws, "find b a -depth -print -delete") == (
        "b/x\nb\na/y\na\n",
        "",
        0,
    )
    assert await _run_line(ws, "test -e a -o -e b") == ("", "", 1)


@pytest.mark.asyncio
async def test_depth_walks_a_nested_or_repeated_start_point_on_its_own():
    # GNU findutils 4.10 finishes `d` before it begins `d/sub` again, and
    # walks a repeated start point twice; the rows arrive as one run per
    # start point, so no sort can fold the two traversals together.
    ws = await _exec_ws()
    post = "d/a.txt\nd/b.txt\nd/sub/c.txt\nd/sub\nd\n"
    assert await _run_line(ws, "find d d/sub -depth -print") == (
        post + "d/sub/c.txt\nd/sub\n",
        "",
        0,
    )
    assert await _run_line(ws, "find d d -depth") == (post + post, "", 0)
    assert await _run_line(
        ws, "find d d/sub -depth -exec echo saw {} \\;"
    ) == (
        "".join(f"saw {r}\n" for r in (post + "d/sub/c.txt\nd/sub\n").split()),
        "",
        0,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        (
            r"find d -type f -printf '%p\n' -exec cat {} \;",
            "d/a.txt\na\nd/b.txt\nbb\nd/sub/c.txt\nx",
        ),
        (
            r"find d -type f -exec cat {} \; -printf '%f\n'",
            "a\na.txt\nbb\nb.txt\nxc.txt\n",
        ),
        (
            "find d -type f -printf '%p ' -print",
            "d/a.txt d/a.txt\nd/b.txt d/b.txt\nd/sub/c.txt d/sub/c.txt\n",
        ),
        (
            "find d -type f -printf '%f ' -printf '%s\\n'",
            "a.txt 2\nb.txt 3\nc.txt 1\n",
        ),
        (
            r"find d -type f -exec grep -q x {} \; -printf 'hit %p\n'",
            "hit d/sub/c.txt\n",
        ),
        (r"find d -type f -exec false \; -printf 'never %p\n'", ""),
        (
            "find d -type f -printf '%f\\n' -exec echo batch {} +",
            "a.txt\nb.txt\nc.txt\nbatch d/a.txt d/b.txt d/sub/c.txt\n",
        ),
        (
            "find d -type f -printf '<%f>' -print0",
            "<a.txt>d/a.txt\0<b.txt>d/b.txt\0<c.txt>d/sub/c.txt\0",
        ),
    ],
)
async def test_printf_runs_per_row_beside_other_actions(line, stdout):
    # GNU findutils 4.10 runs the -a chain per row, in the order written:
    # a failing `-exec ;` ends it before a later -printf, and a batched
    # `-exec +` runs once after every row.
    ws = await _exec_ws()
    assert await _run_line(ws, line) == (stdout, "", 0)


@pytest.mark.asyncio
async def test_printf_measures_from_the_start_point_a_row_came_from():
    # GNU: `find d d/sub` walks d/sub twice, once under each start point.
    ws = await _exec_ws()
    assert await _run_line(
        ws, "find d d/sub -name c.txt -printf '%P %d|' -print"
    ) == ("sub/c.txt 2|d/sub/c.txt\nc.txt 1|d/sub/c.txt\n", "", 0)


@pytest.mark.asyncio
async def test_depth_orders_printf_rows():
    ws = await _exec_ws()
    assert await _run_line(ws, "find d -depth -printf '%p\\n'") == (
        "d/a.txt\nd/b.txt\nd/sub/c.txt\nd/sub\nd\n",
        "",
        0,
    )


@pytest.mark.asyncio
async def test_printf_renders_the_stat_find_already_holds():
    # GNU stats a row once: -printf reads a row an earlier -delete removed
    # only when a test or an earlier -printf statted it first, and
    # otherwise reports it gone and exits 1. A format with no stat
    # directive never looks.
    ws = await _exec_ws()
    out, err, _ = await _run_line(
        ws,
        "echo 1 > d/f; find d -name f -delete -printf '%s %p\\n'; "
        "echo rc=$?; echo 1 > d/f; find d -name f -delete -printf '%p\\n'; "
        "echo rc=$?; echo 1 > d/f; "
        "find d -name f -printf '%s|' -delete -printf '%s\\n'; echo rc=$?; "
        "echo 1 > d/f; find d -name f -size -2k -delete -printf '%s\\n'; "
        "echo rc=$?",
    )
    assert out == "rc=1\nd/f\nrc=0\n2|2\nrc=0\n2\nrc=0\n"
    assert err == "find: 'd/f': No such file or directory\n"


@pytest.mark.asyncio
async def test_ls_escapes_the_name_as_findutils_does():
    # GNU findutils 4.10 `-ls` keeps one row on one line: a space, a
    # backslash and a double quote take a backslash, a newline is `\n`,
    # and a byte outside ASCII is octal; `-print` stays raw.
    ws = await _exec_ws()
    await ws.shell(
        "touch 'd/a b' 'd/c\\d' 'd/e\"f' \"d/n\nl\" 'd/ü'; "
        "ln -s 'a b' 'd/li nk'",
        session_id="s",
    )
    out, err, code = await _run_line(ws, "find d -mindepth 1 -ls | sort")
    assert (err, code) == ("", 0)
    names = sorted(
        re.sub(r"^.*? \d\d:\d\d ", "", row) for row in out.splitlines()
    )
    assert names == sorted(
        [
            "d/a.txt",
            "d/a\\ b",
            "d/b.txt",
            "d/c\\\\d",
            'd/e\\"f',
            "d/li\\ nk -> a\\ b",
            "d/n\\nl",
            "d/sub",
            "d/sub/c.txt",
            "d/\\303\\274",
        ]
    )
    assert await _run_line(ws, "find d -name 'a b'") == ("d/a b\n", "", 0)


@pytest.mark.asyncio
async def test_depth_orders_a_trailing_slash_start_point_after_its_tree():
    # `find d/` prints its root as `d/` and the rest as `d/a`; the slash
    # left an empty final component that sorted the directory first, so
    # `find d/ -delete` refused the non-empty directory and exited 1.
    ws = await _exec_ws()
    assert await _run_line(ws, "find d/ -depth") == (
        "d/a.txt\nd/b.txt\nd/sub/c.txt\nd/sub\nd/\n",
        "",
        0,
    )
    assert await _run_line(ws, "find d/ -delete") == ("", "", 0)
    assert await _run_line(ws, "test -e d") == ("", "", 1)


def test_depth_first_order_drops_a_trailing_slash():
    assert depth_first_order("d/") == depth_first_order("d")
    assert depth_first_order("d/a") < depth_first_order("d/")
    assert depth_first_order("/a") < depth_first_order("/")


@pytest.mark.asyncio
async def test_delete_failure_ends_the_chain_in_gnus_words():
    ws = await _exec_ws()
    out, err, code = await _run_line(ws, "find d ! -name c.txt -delete -print")
    assert (out, err, code) == (
        "d/a.txt\nd/b.txt\n",
        "find: cannot delete 'd/sub': Directory not empty\n"
        "find: cannot delete 'd': Directory not empty\n",
        1,
    )
    out, err, code = await _run_line(
        ws, "find d -name c.txt -delete -delete -print"
    )
    assert (out, err, code) == (
        "",
        "find: cannot delete 'd/sub/c.txt': No such file or directory\n",
        1,
    )


MUTATE = "sh -c 'echo \"$KEEP:$PWD\"; KEEP=child; cd /'"
MUTATE_EXIT = "sh -c 'KEEP=child; cd /; exit 7'"
BATCH = "sh -c 'KEEP=child; cd /; set -- child; set -u'"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "action,terminator",
    [
        (action, r"\;")
        for action in (
            "sh -c 'cd /'",
            "sh -c 'unset KEEP'",
            "sh -c 'export KEEP=child'",
            "sh -c 'set -- child'",
            "sh -c 'set -u'",
            MUTATE,
            MUTATE_EXIT,
        )
    ]
    + [(action, "{} +") for action in (BATCH, MUTATE, MUTATE_EXIT)],
)
async def test_exec_isolates_each_invocation(action, terminator):
    # The mutating programs are `sh -c` lines: GNU's -exec sees no shell
    # function, so a function head would not run at all.
    ws = await _exec_ws()
    try:
        await ws.shell("export KEEP=parent; set -- original", session_id="s")
        io = await ws.shell(
            f'find d -name "*.txt" -exec {action} {terminator}; '
            'echo "$KEEP:$PWD:$1"; echo "${UNSET_FOR_TEST}"',
            session_id="s",
        )
        out = await io.stdout_str()
        assert out.endswith("parent:/w:original\n\n")
        if action == MUTATE and terminator == "\\;":
            assert out == "parent:/w\n" * 3 + "parent:/w:original\n\n"
        assert await io.stderr_str() == ""
        assert io.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_exec_child_exit_127_is_not_a_missing_command():
    ws = await _exec_ws()
    try:
        out, err, code = await _run_line(
            ws,
            "find d -maxdepth 0 -exec sh -c 'echo ownerr >&2; exit 127' \\;"
            "; echo rc=$?",
        )
        assert (out, err, code) == ("rc=0\n", "ownerr\n", 0)
        out, err, code = await _run_line(
            ws, "find d -maxdepth 0 -exec nosuchcmd {} \\; ; echo rc=$?"
        )
        assert (out, err, code) == (
            "rc=0\n",
            "find: 'nosuchcmd': No such file or directory\n",
            0,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        (
            "find d -print -name '*.txt' -printf 'T:%p\\n'",
            "d\nd/a.txt\nT:d/a.txt\nd/b.txt\nT:d/b.txt\nd/sub\n"
            "d/sub/c.txt\nT:d/sub/c.txt\n",
        ),
        (
            "find d -exec echo seen {} \\; -name 'a*' -print",
            "seen d\nseen d/a.txt\nd/a.txt\nseen d/b.txt\nseen d/sub\n"
            "seen d/sub/c.txt\n",
        ),
        (
            "find d -exec false \\; -name 'a*' -print",
            "",
        ),
        (
            "find d -name 'a*' -print -o -name sub -printf 'S:%p\\n'",
            "d/a.txt\nS:d/sub\n",
        ),
        (
            "find d -name sub -prune -printf 'P:%p\\n' -o -print",
            "d\nd/a.txt\nd/b.txt\nP:d/sub\n",
        ),
        (
            "find d ! -print",
            "d\nd/a.txt\nd/b.txt\nd/sub\nd/sub/c.txt\n",
        ),
        (
            "find d -print -quit -print",
            "d\n",
        ),
        (
            "find d/a.txt -print -name b -print",
            "d/a.txt\n",
        ),
        (
            "find d/a.txt -name b -print -o -printf 'O:%p\\n'",
            "O:d/a.txt\n",
        ),
    ],
)
async def test_a_row_runs_the_actions_its_evaluation_reached(line, stdout):
    # GNU findutils 4.10.0 evaluates the expression for each entry and runs
    # an action when the evaluation reaches it.
    ws = await _exec_ws()
    try:
        assert await _run_line(ws, line) == (stdout, "", 0)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("nested", [False, True])
@pytest.mark.parametrize(
    "action", ["-exec rm {} \\;", "-exec rm {} +", "-delete"]
)
async def test_actions_preserve_newline_paths_and_unrelated_files(
    nested, action
):
    mounts = {"/": RAMVFS()}
    if nested:
        mounts["/d/nested\nmount"] = RAMVFS()
    ws = Workspace(mounts, mode=MountMode.WRITE)
    root = "d/nested\nmount" if nested else "d"
    await ws.shell(f'mkdir -p "{root}"; touch "{root}/a\nb" b')
    io = await ws.shell(f"find d -type f {action}")
    assert io.exit_code == 0
    assert await io.stderr_str() == ""
    io = await ws.shell(f'test -f b && test ! -e "{root}/a\nb"')
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_print0_preserves_newlines_through_mount_fanout():
    ws = Workspace(
        {"/": RAMVFS(), "/d/nested\nmount": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.shell('touch "/d/nested\nmount/a\nb"')
    io = await ws.shell("find /d -print0")
    assert (
        await io.materialize_stdout()
        == b"/d\0/d/nested\nmount\0/d/nested\nmount/a\nb\0"
    )
    assert await io.stderr_str() == ""


@pytest.mark.asyncio
async def test_delete_under_or_removes_only_the_other_arm():
    # GNU findutils 4.10.0: `keep` short-circuits the -o, everything else
    # reaches -delete, and the directory holding `keep` cannot go.
    ws = _ws()
    await ws.shell("mkdir d; touch d/keep d/remove")
    io = await ws.shell("find d -name keep -o -delete")
    assert io.exit_code == 1
    assert (
        await io.stderr_str()
        == "find: cannot delete 'd': Directory not empty\n"
    )
    io = await ws.shell("test -f d/keep && test ! -e d/remove")
    assert io.exit_code == 0


@pytest.mark.asyncio
async def test_ls_action_receives_the_whole_newline_path():
    ws = _ws()
    await ws.shell('mkdir d; touch "d/a\nb"')
    io = await ws.shell("find d -type f -ls")
    assert io.exit_code == 0
    assert await io.stderr_str() == ""
    # -ls escapes the newline, as findutils does; the row stays one line.
    assert "d/a\\nb\n" in await io.stdout_str()


@pytest.mark.asyncio
async def test_a_repeated_print_prints_every_row_twice():
    # GNU runs both actions; one explicit -print is the implicit one.
    ws = await _exec_ws()
    assert await _run_line(ws, "find d -name a.txt -print -print") == (
        "d/a.txt\nd/a.txt\n",
        "",
        0,
    )
    assert await _run_line(ws, "find d -name a.txt -print") == (
        "d/a.txt\n",
        "",
        0,
    )


@pytest.mark.asyncio
async def test_exec_runs_a_slash_head_through_the_loader():
    # bash hands a slash-carrying head to the loader, so a workspace
    # script with an execute bit runs; one without it, a directory, or
    # one that is not there, is GNU's execvp line, per match, with
    # find's exit status untouched.
    ws = await _exec_ws()
    await ws.shell(
        "printf '#!/bin/sh\\necho ran $1\\n' > /w/check.sh", session_id="s"
    )
    assert await _run_line(
        ws, r"find d -name a.txt -exec ./check.sh {} \; -print"
    ) == ("", "find: './check.sh': Permission denied\n", 0)
    await ws.shell("chmod +x /w/check.sh", session_id="s")
    assert await _run_line(
        ws, r"find d -name a.txt -exec ./check.sh {} \; -print"
    ) == ("ran d/a.txt\nd/a.txt\n", "", 0)
    assert await _run_line(
        ws, r"find d -name a.txt -exec /w/check.sh {} \;"
    ) == ("ran d/a.txt\n", "", 0)
    assert await _run_line(
        ws, r"find d -name a.txt -exec ./missing.sh {} \; -print"
    ) == ("", "find: './missing.sh': No such file or directory\n", 0)
    assert await _run_line(
        ws, r"find d -name a.txt -exec ./d {} \; -print"
    ) == ("", "find: './d': Permission denied\n", 0)


@pytest.mark.asyncio
async def test_ls_renders_a_symlink_row():
    # A symlink is namespace state no backend stat can see, so the
    # delegated ls needs the link view to render the row at all.
    ws = await _exec_ws()
    await ws.shell(
        "ln -s a.txt d/link; ln -s nowhere d/dangling", session_id="s"
    )
    out, err, code = await _run_line(ws, "find d -type l -ls")
    assert (err, code) == ("", 0)
    rows = out.splitlines()
    assert [r.split()[-3:] for r in rows] == [
        ["d/dangling", "->", "nowhere"],
        ["d/link", "->", "a.txt"],
    ]
    assert all("lrwxrwxrwx" in r for r in rows)


@pytest.mark.asyncio
async def test_delete_unlinks_a_symlink_through_the_namespace():
    # A symlink row comes from the namespace, which no backend can see,
    # so the removal goes through the op dispatcher the way `rm link`
    # does; the mount's rm would only report the row absent and leave
    # the link in place.
    ws = await _exec_ws()
    await ws.shell(
        "ln -s a.txt d/link; ln -s nowhere d/dangling", session_id="s"
    )
    assert await _run_line(ws, "find d -type l -delete") == ("", "", 0)
    assert await _run_line(ws, "find d -type l") == ("", "", 0)
    assert await _run_line(ws, "cat d/a.txt") == ("a\n", "", 0)
    # An unfiltered -delete meets the link among the backend rows and
    # removes the whole tree, the directory holding it included.
    await ws.shell("ln -s a.txt d/sub/link", session_id="s")
    assert await _run_line(ws, "find d -delete") == ("", "", 0)
    assert await _run_line(ws, "find d") == (
        "",
        "find: 'd': No such file or directory\n",
        1,
    )


@pytest.mark.asyncio
async def test_batched_exec_is_one_invocation_across_mounts():
    # GNU: `-exec ... {} +` collects every start point's matches into one
    # batch; the actions run once at the command boundary, not once per
    # operand's native run.
    ws = _ws_two_mounts()
    ws.create_session("s")
    await ws.shell("touch /a/x.txt /b/y.txt", session_id="s")
    assert await _run_line(
        ws, "find /a /b -maxdepth 0 -exec echo batch {} +"
    ) == ("batch /a /b\n", "", 0)
    assert await _run_line(ws, r"find /a /b -type f -exec echo {} \;") == (
        "/a/x.txt\n/b/y.txt\n",
        "",
        0,
    )
    assert await _run_line(
        ws, "find /a /b -type f -exec echo {} + -print"
    ) == ("/a/x.txt\n/b/y.txt\n/a/x.txt /b/y.txt\n", "", 0)


@pytest.mark.asyncio
async def test_batched_exec_runs_again_once_its_command_line_is_full():
    # findutils 4.10 fills a command line to 128 KiB, each word and its
    # NUL, the command's own words included: the long word leaves 27
    # bytes, four names of six, so six names run as four, then two.
    ws = _ws_two_mounts()
    ws.create_session("s")
    await ws.shell("touch /a/a1 /a/a2 /a/a3 /a/a4 /a/a5 /a/a6", session_id="s")
    line = (
        "find /a -type f -exec sh -c "
        "\"echo \\$#; : $(printf '%0131024d' 0)\" sh {} +"
    )
    assert await _run_line(ws, line) == ("4\n2\n", "", 0)


_FULL_AT_FOUR = "-exec sh -c \"echo \\$#; : $(printf '%0131024d' 0)\" sh {} +"
_CANNOT_FIT = (
    "find: cannot fit single argument within argument list size limit\n"
)


@pytest.mark.asyncio
async def test_a_full_batch_runs_before_the_rows_after_it():
    # findutils 4.10 runs a batch the moment the next name does not fit,
    # in the middle of the walk: a -print ahead of the -exec shows that
    # name before the batch's output, one after it shows the name after.
    ws = _ws_two_mounts()
    ws.create_session("s")
    await ws.shell("touch /a/a1 /a/a2 /a/a3 /a/a4 /a/a5 /a/a6", session_id="s")
    names = [f"/a/a{i}\n" for i in range(1, 7)]
    printed_first = await _run_line(
        ws, f"find /a -type f -print {_FULL_AT_FOUR}"
    )
    assert printed_first == (
        "".join(names[:5]) + "4\n" + names[5] + "2\n",
        "",
        0,
    )
    printed_after = await _run_line(
        ws, f"find /a -type f {_FULL_AT_FOUR} -print"
    )
    assert printed_after == (
        "".join(names[:4]) + "4\n" + "".join(names[4:]) + "2\n",
        "",
        0,
    )


@pytest.mark.asyncio
async def test_execdir_runs_a_directory_batch_as_the_walk_leaves_it():
    # findutils 4.10 runs what -execdir gathered in one directory once a
    # row from another directory comes, ahead of that row's -print.
    ws = _ws_two_mounts()
    ws.create_session("s")
    await ws.shell(
        "mkdir -p /a/d/B && touch /a/d/a1 /a/d/B/b1 /a/d/z1", session_id="s"
    )
    line = "cd /a && find d -print -execdir echo X {} +"
    assert await _run_line(ws, line) == (
        "d\nX ./d\nd/B\nX ./B\nd/B/b1\nX ./b1\nd/a1\nd/z1\nX ./a1 ./z1\n",
        "",
        0,
    )


@pytest.mark.asyncio
async def test_a_name_with_no_room_in_an_empty_batch_ends_find():
    # findutils 4.10 refuses a batched command whose own words fill the
    # line before it walks, so a line with no match fails too. A name too
    # long for an empty batch ends find there, another -exec's pending
    # batch unrun; one that overflows a batch starts the next unchecked.
    ws = _ws_two_mounts()
    ws.create_session("s")
    long = "/a/" + "z" * 30
    await ws.shell(f"touch /a/a1 {long}", session_id="s")
    words = "\"$(printf '%070000d' 0)\" \"$(printf '%070000d' 0)\""
    assert await _run_line(
        ws, f"find /a -name none -exec sh -c : sh {words} {{}} +"
    ) == ("", _CANNOT_FIT, 1)
    assert await _run_line(
        ws, f"find {long} /a/a1 -print -exec echo X {{}} + {_FULL_AT_FOUR}"
    ) == (f"{long}\n", _CANNOT_FIT, 1)
    assert await _run_line(ws, f"find /a/a1 {long} {_FULL_AT_FOUR}") == (
        "1\n1\n",
        "",
        0,
    )


@pytest.mark.asyncio
async def test_a_command_too_wide_for_the_line_is_refused_before_the_walk():
    # findutils 4.10 refuses it while it parses: no start point is walked,
    # so a missing one says nothing and a -print before it prints nothing,
    # and only the references and warnings typed before it are read.
    ws = _ws_two_mounts()
    ws.create_session("s")
    await ws.shell("touch /a/a1", session_id="s")
    wide = (
        "-exec sh -c : sh \"$(printf '%070000d' 0)\" "
        "\"$(printf '%070000d' 0)\" {} +"
    )
    for line, stderr in [
        (f"find /a/missing /a -print {wide}", _CANNOT_FIT),
        (
            f"find /a -printf '\\q' {wide} -printf '\\z' -bogus",
            f"find: warning: unrecognized escape `\\q'\n{_CANNOT_FIT}",
        ),
        (
            f"find /a -newer /a/missing {wide}",
            "find: '/a/missing': No such file or directory\n",
        ),
        (f"find /a {wide} -newer /a/missing", _CANNOT_FIT),
    ]:
        assert await _run_line(ws, line) == ("", stderr, 1), line


@pytest.mark.asyncio
async def test_a_row_ls_cannot_list_ends_its_chain():
    # GNU find 4.9: a row -delete removed is `find: 'd/a.txt': No such
    # file or directory` at -ls, exit 1, and -print never runs for it.
    ws = await _exec_ws()
    assert await _run_line(ws, "find d -type f -delete -ls -print") == (
        "",
        "find: 'd/a.txt': No such file or directory\n"
        "find: 'd/b.txt': No such file or directory\n"
        "find: 'd/sub/c.txt': No such file or directory\n",
        1,
    )
    assert await _run_line(ws, "find d -type f") == ("", "", 0)


@pytest.mark.asyncio
async def test_exec_does_not_see_a_shell_only_builtin():
    # GNU findutils 4.10 finds `echo`, `true`, `printf`, `test` and the
    # like through execvp, since coreutils ships them, and nothing the
    # shell alone defines: `cd`, `export`, `read` are `No such file or
    # directory` per match, exit 0.
    ws = await _exec_ws()
    assert await _run_line(
        ws, "find d -maxdepth 0 -exec cd {} \\;; echo rc=$?"
    ) == ("rc=0\n", "find: 'cd': No such file or directory\n", 0)
    assert await _run_line(
        ws,
        "find d -maxdepth 0 -exec export X=1 \\;; find d -maxdepth 0 "
        "-exec echo hi {} \\;",
    ) == ("hi d\n", "find: 'export': No such file or directory\n", 0)


@pytest.mark.asyncio
async def test_exec_does_not_see_a_shell_function():
    # GNU findutils 4.10 execs the head through execvp, which sees no
    # shell function: `find: 'f': No such file or directory` per match,
    # exit 0, and the function never runs.
    ws = await _exec_ws()
    assert await _run_line(
        ws, "f() { echo BAD; }; find d -maxdepth 0 -exec f {} \\;; echo rc=$?"
    ) == ("rc=0\n", "find: 'f': No such file or directory\n", 0)


@pytest.mark.asyncio
async def test_exec_head_is_substituted_before_the_lookup():
    # GNU substitutes the match into the words and only then execs, so
    # `-exec {} \;` runs each match itself rather than looking up `{}`.
    ws = _ws()
    try:
        io = await ws.shell(
            "mkdir -p /data/fh/s; printf 'echo ran\\n' > /data/fh/s/x; "
            "chmod 700 /data/fh/s/x; cd /data/fh; "
            "find s -type f -exec {} \\; ; echo rc=$?"
        )
        assert await io.stdout_str() == "ran\nrc=0\n"
        assert await io.stderr_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_delete_drops_the_rows_node_meta():
    # A chmod that lives in the namespace overlay goes with the row, as
    # it does through `rm`, so a later file at the same name does not
    # inherit the removed one's mode.
    ws = _ws()
    try:
        await ws.shell("mkdir -p /data/m; touch /data/m/f /data/m/d")
        await ws._namespace.set_attrs("/data/m/f", mode=0o600)
        await ws._namespace.set_attrs("/data/m/d", mode=0o700)
        assert ws._namespace.meta_for("/data/m/f") is not None
        io = await ws.shell("find /data/m -name f -delete; echo rc=$?")
        assert await io.stdout_str() == "rc=0\n"
        assert ws._namespace.meta_for("/data/m/f") is None
        assert ws._namespace.meta_for("/data/m/d") is not None
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_exec_runs_a_program_a_function_shadows():
    # execvp never sees a shell function, so `cat(){ ...; }` neither
    # hides the program from find nor runs in its place.
    ws = _ws()
    try:
        io = await ws.shell(
            "mkdir -p /data/sh; printf 'content\\n' > /data/sh/f; "
            "cd /data/sh; "
            "cat() { echo BAD; }; "
            "find . -type f -exec cat {} \\; ; "
            "echo rc=$?"
        )
        assert await io.stdout_str() == "content\nrc=0\n"
        assert await io.stderr_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_delete_removes_a_directory_with_rmdir():
    # `find emptydir -delete` removes the directory as `rmdir emptydir`
    # does, and a file as `rm file` does, so the dispatcher judges each
    # as that op.
    ws = _ws()
    seen = dispatched(ws)
    try:
        io = await ws.shell(
            "mkdir -p /data/rd/e; touch /data/rd/f; "
            "find /data/rd/f -delete; find /data/rd/e -delete; "
            "test -d /data/rd/e; echo $?"
        )
        assert await io.stdout_str() == "1\n"
        assert ("unlink", "/data/rd/f") in seen
        assert ("rmdir", "/data/rd/e") in seen
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_exec_children_inherit_finds_stdin():
    # GNU's children inherit find's stdin, and a pipe feeds one reader:
    # the first child takes it and the next reads EOF.
    ws = _ws()
    try:
        io = await ws.shell(
            "mkdir -p /data/fi/d; touch /data/fi/d/a /data/fi/d/b; "
            "cd /data/fi; printf x | find d -maxdepth 0 -exec cat \\; ; "
            "echo rc=$?; printf y | find d -type f -exec cat \\; ; "
            "echo rc=$?; "
            "printf z | find d -maxdepth 0 -exec true \\; -exec cat \\; ; "
            "echo rc=$?; "
            "printf abc | find d -maxdepth 0 -exec head -c 1 \\; "
            "-exec cat \\; ; "
            "echo rc=$?"
        )
        # A child that never reads (`true`) leaves the bytes for the next,
        # and one that reads part (`head -c 1`) leaves the rest.
        assert await io.stdout_str() == "xrc=0\nyrc=0\nzrc=0\nabcrc=0\n"
        assert await io.stderr_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_exec_runs_a_program_an_alias_shadows():
    # An alias is as invisible to execvp as a function: the program runs.
    ws = _ws()
    try:
        await ws.shell("shopt -s expand_aliases; alias cat='echo BAD'")
        io = await ws.shell(
            "mkdir -p /data/al; printf 'content\\n' > /data/al/f; "
            "cd /data/al; find . -type f -exec cat {} \\; ; echo rc=$?; "
            "command cat f"
        )
        assert await io.stdout_str() == "content\nrc=0\ncontent\n"
        assert await io.stderr_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_exec_child_reads_a_slow_stdin_incrementally():
    # A source that only ever yields its first chunk after a while and
    # never ends must still feed `head -c 1` its byte: the cursor pulls
    # a chunk at a time rather than waiting for EOF.

    async def endless():
        yield b"ab"
        while True:
            await asyncio.sleep(3600)

    shared = SharedStdin(endless())
    assert await anext(aiter(shared)) == b"ab"


@pytest.mark.asyncio
async def test_ls_renders_the_stat_find_already_holds():
    # GNU findutils 4.9: a start point is statted when the walk opens and
    # any other row only for a test that needs the inode, so `find d/f
    # -delete -ls` and `find d -name g -size -1k -delete -ls` list the
    # row they removed (exit 0) while `-type f -delete -ls` (pinned in
    # test_a_row_ls_cannot_list_ends_its_chain) reports it gone.
    ws = _ws()
    try:
        io = await ws.shell(
            "mkdir -p /data/dl; touch /data/dl/f /data/dl/g; cd /data; "
            "find dl/f -delete -ls; echo rc=$?; "
            "find dl -name g -size -1k -delete -ls; echo rc=$?; "
            "find dl -type d -delete -ls; echo rc=$?; test -e dl; echo e=$?"
        )
        lines = (await io.stdout_str()).splitlines()
        rows = [
            line for line in lines if line.endswith((" dl/f", " dl/g", " dl"))
        ]
        assert [row.rsplit(" ", 1)[1] for row in rows] == [
            "dl/f",
            "dl/g",
            "dl",
        ]
        assert rows[0].split()[2].startswith("-")
        assert rows[2].split()[2].startswith("d")
        assert [line for line in lines if line.startswith(("rc=", "e="))] == [
            "rc=0",
            "rc=0",
            "rc=0",
            "e=1",
        ]
        assert await io.stderr_str() == ""
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_exec_runs_the_head_as_a_program():
    # execvp answers `printf` with coreutils printf, which has no -v: the
    # word is the format, and it warns about the arguments the format
    # leaves over. A nested shell the line starts is a shell again, so
    # its printf assigns.
    ws = _ws()
    try:
        io = await ws.shell(
            "mkdir -p /data/fp; touch /data/fp/f; cd /data/fp; "
            'find . -type f -exec printf -v x hi \\; ; echo "[$x]"; '
            "find . -type f -exec sh -c 'printf -v y hi; echo \"[$y]\"' \\; ; "
            'printf -v z hi; echo "[$z]"'
        )
        assert await io.stdout_str() == "-v[]\n[hi]\n[hi]\n"
        assert await io.stderr_str() == (
            "printf: warning: ignoring excess arguments, starting with 'x'\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_delete_keeps_a_directory_with_an_unmatched_link():
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        await ws.shell("mkdir /data/d; ln -s nowhere /data/d/link")
        result = await ws.shell("find /data/d -type d -delete")
        assert result.exit_code == 1
        assert (
            await result.stderr_str()
            == "find: cannot delete '/data/d': Directory not empty\n"
        )
        assert ws.namespace.is_link("/data/d/link")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            r'find d -name "*.txt" -execdir echo {} \;',
            "./a.txt\n./b.txt\n./c.txt\n",
            "",
            0,
        ),
        (
            'find d -name "*.txt" -execdir echo {} +',
            "./a.txt ./b.txt\n./c.txt\n",
            "",
            0,
        ),
        (r"find d/sub -execdir pwd \;", "/w/d\n/w/d/sub\n", "", 0),
        ("find d -name a.txt -fprint out; cat out", "d/a.txt\n", "", 0),
        ("find d -name zz -fprint out; cat out; echo rc=$?", "rc=0\n", "", 0),
        (
            "find d -fprint nodir/out",
            "",
            "find: 'nodir/out': No such file or directory\n",
            1,
        ),
        (
            "find d -name a.txt -fprintf out '%f %s\\n'; cat out",
            "a.txt 2\n",
            "",
            0,
        ),
        ("find d -name a.txt -fprint /dev/stdout", "d/a.txt\n", "", 0),
        ("find d -name '*.txt' -print -quit", "d/a.txt\n", "", 0),
        ("find d d -name b.txt -print -quit", "d/b.txt\n", "", 0),
        ("find d -quit -print", "", "", 0),
        (
            r"find d/a.txt -print -quit -exec echo RAN {} \;",
            "d/a.txt\n",
            "",
            0,
        ),
        ("find d -depth -print -quit", "d/a.txt\n", "", 0),
        ("find d -type f -size +2c -print -quit", "d/b.txt\n", "", 0),
        (
            "find d -name a.txt -o -size +2c",
            "d\nd/a.txt\nd/b.txt\nd/sub\n",
            "",
            0,
        ),
        ("find d -prune -size -1k -print", "", "", 0),
        (
            "touch ./-files0-from; printf './-files0-from\\0' > list; "
            "find -name -files0-from -files0-from list",
            "./-files0-from\n",
            "",
            0,
        ),
        (
            'find -files0-from ""',
            "",
            "find: cannot open '' for reading: No such file or directory\n",
            1,
        ),
        (
            r"find d/a.txt -fprint out -exec mv out saved \;; ls out",
            "",
            "ls: cannot access 'out': No such file or directory\n",
            2,
        ),
        (
            "printf 'd/a.txt\\0d/sub\\0' | find -files0-from - -maxdepth 0",
            "d/a.txt\nd/sub\n",
            "",
            0,
        ),
        (
            "printf 'd/a.txt\\0\\0' > list; find -files0-from list",
            "d/a.txt\n",
            "find: 'list':2: invalid zero-length file name\n",
            1,
        ),
        (
            "printf 'd/a.txt\\0\\0' | find -files0-from -",
            "d/a.txt\n",
            "find: '(standard input)':2: invalid zero-length file name\n",
            1,
        ),
        (
            "find d -files0-from list",
            "",
            "find: extra operand 'd'\n"
            "find: file operands cannot be combined with -files0-from\n",
            1,
        ),
        (
            "find -files0-from nolist",
            "",
            "find: cannot open 'nolist' for reading: "
            "No such file or directory\n",
            1,
        ),
        (
            "find -files0-from d/a.txt/",
            "",
            "find: cannot open 'd/a.txt/' for reading: Not a directory\n",
            1,
        ),
        (
            "find d -fls ''",
            "",
            "find: '': No such file or directory\n",
            1,
        ),
    ],
)
async def test_execdir_fprint_quit_and_files0_from(line, stdout, stderr, code):
    # Pinned against findutils 4.10 on debian:stable-slim; the reference orders the
    # rows by directory reads, mirage by name.
    ws = await _exec_ws()
    assert await _run_line(ws, line) == (stdout, stderr, code)


# ── -exec streams its children's output ────────────────────────


async def _stream_ws() -> Workspace:
    ws = _ws()
    ws.create_session("s")
    await ws.shell("mkdir -p /d && touch /d/a /d/b", session_id="s")
    return ws


async def _lines(ws: Workspace, line: str) -> tuple[str, str, int]:
    io = await asyncio.wait_for(ws.shell(line, session_id="s"), 30)
    return await io.stdout_str(), await io.stderr_str(), io.exit_code


@pytest.mark.asyncio
async def test_exec_runs_on_past_a_reader_that_stops() -> None:
    # head closing its input stops the child it was reading, and find
    # goes on as GNU's does: each later child runs, writes into the
    # closed pipe and dies of SIGPIPE, which find reports; its own status
    # stays 0 (findutils 4.10 on debian:stable-slim).
    ws = await _stream_ws()
    line = (
        'find /d/a /d/b -exec sh -c \'echo "$1" >> /ran; exec yes "$1"\' '
        r'sh {} \; | head -n1; echo "${PIPESTATUS[@]}"; cat /ran'
    )
    assert await _lines(ws, line) == (
        "/d/a\n0 0\n/d/a\n/d/b\n",
        "find: 'sh' terminated by signal 13\n" * 2,
        0,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("run", "stderr"),
    [
        (
            'trap "" PIPE; echo second; exit 141',
            "bash: line 1: echo: write error: Broken pipe\nreached-c\n",
        ),
        (
            "echo second; echo after-b >&2",
            "find: 'bash' terminated by signal 13\nreached-c\n",
        ),
        ("seq 100000", "reached-c\n"),
        (
            "exec seq 100000",
            "find: 'bash' terminated by signal 13\nreached-c\n",
        ),
        (
            'trap "echo x" EXIT; exit 0',
            "find: 'bash' terminated by signal 13\nreached-c\n",
        ),
        (
            'trap "sleep 0" EXIT; echo second',
            "find: 'bash' terminated by signal 13\nreached-c\n",
        ),
    ],
)
async def test_exec_reports_a_signal_only_for_a_run_that_died_of_it(
    run, stderr
) -> None:
    # A run dies of SIGPIPE when its own write meets the closed pipe, or
    # the program it execs does; one that handled the write, or exits 141
    # because a program it ran died, failed with that status, and says
    # nothing more. The first run is cut short as its reader leaves, so
    # the second starts with that reader gone (findutils 4.10 and bash
    # 5.2.37 on debian:stable-slim).
    ws = await _stream_ws()
    await ws.shell("touch /d/c", session_id="s")
    line = (
        "b='" + run + "'; find /d/a /d/b /d/c -exec bash -c"
        ' "case \\${1##*/} in a) yes | head -c 1000000;; b) $b;;'
        ' c) echo reached-c >&2;; esac" bash {} \\; | head -n1;'
        ' echo "${PIPESTATUS[*]}"'
    )
    assert await _lines(ws, line) == ("y\n0 0\n", stderr, 0)


@pytest.mark.asyncio
async def test_exec_reports_a_signal_for_a_program_on_a_machine() -> None:
    # A machine's program takes the run's process, so its death is the
    # run's: each run's write meets the closed pipe, and find names the
    # signal for each (findutils 4.10 on debian:stable-slim).
    dev = ScriptedMachine("dev", lambda line, data: ok(b"y\n" * 100000))
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.WRITE, machines={"dev": dev}
    )
    try:
        ws.create_session("s")
        await ws.shell("mkdir -p /d && touch /d/a /d/b", session_id="s")
        line = (
            "find /d/a /d/b -exec tool {} \\; | head -n1;"
            ' echo "${PIPESTATUS[*]}"'
        )
        assert await _lines(ws, line) == (
            "y\n0 0\n",
            "find: 'tool' terminated by signal 13\n" * 2,
            0,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_exec_child_stderr_survives_a_reader_that_stops() -> None:
    # A child the reader stopped still says what it wrote to stderr, as
    # GNU's child writes it straight to find's stderr.
    ws = await _stream_ws()
    line = r"find /d/a -exec sh -c 'echo warning >&2; exec yes' \; | head -n1"
    assert await _lines(ws, line) == (
        "y\n",
        "warning\nfind: 'sh' terminated by signal 13\n",
        0,
    )


@pytest.mark.asyncio
async def test_exec_batch_cut_short_fails_find() -> None:
    # A batch the reader cut short died of SIGPIPE, which fails find as
    # GNU's does (findutils 4.10 exits 1).
    ws = await _stream_ws()
    line = 'find /d/a /d/b -exec yes {} + | head -n1; echo "${PIPESTATUS[@]}"'
    assert await _lines(ws, line) == (
        "/d/a /d/b\n1 0\n",
        "find: 'yes' terminated by signal 13\n",
        0,
    )


@pytest.mark.asyncio
async def test_exec_child_stderr_follows_its_own_output() -> None:
    # Each child's stderr goes out after its stdout and before the next
    # child's, as GNU's children write straight to find's streams.
    ws = await _stream_ws()
    line = (
        'find /d/a /d/b -exec sh -c \'echo out "$1"; echo err "$1" >&2\' '
        r"sh {} \; 2>&1"
    )
    assert await _lines(ws, line) == (
        "out /d/a\nerr /d/a\nout /d/b\nerr /d/b\n",
        "",
        0,
    )


@pytest.mark.asyncio
async def test_exec_keeps_rows_and_children_in_order() -> None:
    # find's own rows and a child's output keep the order they were
    # made in, though the child's output streams past the rows held.
    ws = await _stream_ws()
    line = r"find /d/a /d/b -print -exec echo ran {} \; -fprint /dev/stderr"
    assert await _lines(ws, line + " 2>&1") == (
        "/d/a\nran /d/a\n/d/a\n/d/b\nran /d/b\n/d/b\n",
        "",
        0,
    )


@pytest.mark.asyncio
async def test_files0_from_runs_on_past_a_reader_that_stops() -> None:
    ws = await _stream_ws()
    line = (
        "printf '/d/a\\0/d/b\\0' | find -files0-from - -exec sh -c "
        '\'echo "$1" >> /ran; exec yes "$1"\' sh {} \\; | head -n1; cat /ran'
    )
    assert await _lines(ws, line) == (
        "/d/a\n/d/a\n/d/b\n",
        "find: 'sh' terminated by signal 13\n" * 2,
        0,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr,code",
    [
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok echo hi {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? hi a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'n\\n' | find "
                "a/f -ok echo hi {} \\; 2>&1; echo rc=$?"
            ),
            "< echo ... a/f > ? rc=0\n",
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'yes\\n' | find "
                "a/f -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'Y\\n' | find "
                "a/f -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf ' y\\n' | find "
                "a/f -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            "< echo ... a/f > ? rc=0\n",
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf '\\n' | find "
                "a/f -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            "< echo ... a/f > ? rc=0\n",
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'yx\\n' | find "
                "a/f -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; find a/f -ok echo {} "
                "\\; < /dev/null 2>&1; echo rc=$?"
            ),
            "< echo ... a/f > ? rc=0\n",
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf y | find a/f "
                "-ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok echo {} \\; 2>/dev/null; echo rc=$?"
            ),
            ("a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok echo {} \\; -print 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a/f\na/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'n\\n' | find "
                "a/f -ok echo {} \\; -print 2>&1; echo rc=$?"
            ),
            "< echo ... a/f > ? rc=0\n",
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\nmore\\n' | "
                "find a/f -ok cat \\; 2>&1; echo rc=$?"
            ),
            (
                "< cat ... a/f > ? cat: -: Bad file descriptor\n"
                "cat: closing standard input: Bad file descriptor\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -okdir echo hi {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? hi ./f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -okdir pwd \\; 2>&1; echo rc=$?"
            ),
            ("< pwd ... a/f > ? /d/a\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find a "
                "-okdir echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a > ? ./a\n< echo ... a/f > ? rc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\ny\\n' | "
                "find a -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a > ? a\n< echo ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'n\\ny\\n' | "
                "find a -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a > ? < echo ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok echo {} + 2>&1; echo rc=$?"
            ),
            ("find: missing argument to `-ok'\nrc=1\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -okdir echo {} + 2>&1; echo rc=$?"
            ),
            ("find: missing argument to `-okdir'\nrc=1\n"),
            "",
            0,
        ),
        (
            "cd /d; find . -ok 2>&1; echo rc=$?",
            ("find: missing argument to `-ok'\nrc=1\n"),
            "",
            0,
        ),
        (
            "cd /d; find . -okdir 2>&1; echo rc=$?",
            ("find: missing argument to `-okdir'\nrc=1\n"),
            "",
            0,
        ),
        (
            "cd /d; find . -ok \\; 2>&1; echo rc=$?",
            ("find: invalid argument `;' to `-ok'\nrc=1\n"),
            "",
            0,
        ),
        (
            "cd /d; find . -ok echo 2>&1; echo rc=$?",
            ("find: missing argument to `-ok'\nrc=1\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok echo x{}y {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? xa/fy a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok nosuchcmd {} \\; 2>&1; echo rc=$?"
            ),
            (
                "< nosuchcmd ... a/f > ? find: 'nosuchcmd': No such "
                "file or directory\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok sh -c 'echo \"$1\"; exit 3' sh {} \\; 2>&1; echo rc=$?"
            ),
            ("< sh ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok echo 'a b' {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a b a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -okdir echo {} \\; -okdir echo again {} \\; 2>&1; "
                "echo rc=$?"
            ),
            ("< echo ... a/f > ? ./f\n< echo ... a/f > ? rc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\nn\\n' | "
                "find a/f -ok echo one \\; -ok echo two \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? one\n< echo ... a/f > ? rc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok echo {} \\; | od -c | head -3"
            ),
            ("0000000   a   /   f  \\n\n0000004\n"),
            "< echo ... a/f > ? ",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok echo {} \\; 2>&1 >/dev/null | od -c | head -3"
            ),
            (
                "0000000   <       e   c   h   o       .   .   .       "
                "a   /   f       >\n"
                "0000020       ?    \n"
                "0000023\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\nrest\\n' | "
                "{ find a/f -ok echo {} \\; ; cat; } 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'n\\n' | find "
                "a/f -ok echo {} \\; 2>&1 | od -c | head -3"
            ),
            (
                "0000000   <       e   c   h   o       .   .   .       "
                "a   /   f       >\n"
                "0000020       ?    \n"
                "0000023\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > 'a/b c'; printf 'y\\n' | "
                "find a -type f -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/b c > ? a/b c\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > \"a/it's\"; printf 'y\\n' | "
                "find a -type f -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/it's > ? a/it's\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf 'y\\n' | find . -maxdepth 0 "
                "-okdir echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... . > ? ./.\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\nfoo\\n' | "
                "find a/f -ok echo {} \\; -exec cat \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok 'my cmd' {} \\; 2>&1; echo rc=$?"
            ),
            (
                "< my cmd ... a/f > ? find: 'my cmd': No such file or "
                "directory\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok sh -c 'cat <&3' \\; 3<a/f 2>&1; echo rc=$?"
            ),
            "< sh ... a/f > ? xrc=0\n",
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok cat - \\; 2>&1; echo rc=$?"
            ),
            (
                "< cat ... a/f > ? cat: -: Bad file descriptor\n"
                "cat: closing standard input: Bad file descriptor\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok wc -c \\; 2>&1; echo rc=$?"
            ),
            (
                "< wc ... a/f > ? 0\n"
                "wc: 'standard input': Bad file descriptor\n"
                "wc: -: Bad file descriptor\n"
                "rc=0\n"
            ),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok cd {} \\; 2>&1; echo rc=$?"
            ),
            ("< cd ... a/f > ? find: 'cd': No such file or directory\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; f(){ echo fn; }; "
                "printf 'y\\n' | find a/f -ok f {} \\; 2>&1; echo rc=$?"
            ),
            ("< f ... a/f > ? find: 'f': No such file or directory\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | "
                "LC_ALL=C.UTF-8 find a/f -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a/f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'Yes please\\n' "
                "| find a/f -okdir echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? ./f\nrc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y' | find a/f "
                "-ok echo 1 \\; -ok echo 2 \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? 1\n< echo ... a/f > ? rc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f -ok echo {} \\; -fprint out 2>&1; echo rc=$?; cat out"
            ),
            ("< echo ... a/f > ? a/f\nrc=0\na/f\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; printf 'y\\n' | find "
                "a/f a/f -ok echo {} \\; 2>&1; echo rc=$?"
            ),
            ("< echo ... a/f > ? a/f\n< echo ... a/f > ? rc=0\n"),
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; find a/f -ok echo {} "
                "\\; <&- 2>&1; echo rc=$?"
            ),
            "< echo ... a/f > ? rc=0\n",
            "",
            0,
        ),
        (
            (
                "cd /d; mkdir a; printf x > a/f; find a/f -ok echo {} "
                "\\; -print <&- 2>&1; echo rc=$?"
            ),
            "< echo ... a/f > ? rc=0\n",
            "",
            0,
        ),
    ],
)
async def test_ok_asks_before_each_run_as_find_does(
    line, stdout, stderr, code
):
    """findutils 4.10 asks before each -ok and -okdir run on stderr, the head
    word as typed, '...' and the row as printed, with no newline; it reads
    the answer off its own input, keeping a read's rest for the next
    question and giving none back, runs on a line starting y or Y with the
    command's standard input closed, takes anything else, the end of input
    or an input it cannot read as no, never fails for it, and refuses a +
    terminator."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    io = await ws.shell(line)
    assert await io.stdout_str() == stdout
    assert await io.stderr_str() == stderr
    assert io.exit_code == code


class _Asked(JobConsole):
    """A streaming caller that notes when a line's stderr has asked an
    ``-ok`` question."""

    def __init__(self) -> None:
        super().__init__()
        self.asked = asyncio.Event()

    async def emit(self, channel: Channel, data: bytes) -> None:
        await super().emit(channel, data)
        if channel is Channel.STDERR and data.endswith(b"> ? "):
            self.asked.set()


@pytest.mark.asyncio
async def test_ok_asks_before_it_reads_the_answer():
    """find puts its question out before it reads the answer, so whoever
    types the answer sees the question first: the answer here arrives
    only once the question has reached the caller, so a find that read
    first would wait on it for good."""
    ws = Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE)
    await ws.shell("mkdir /d/a; printf x > /d/a/f")
    console = _Asked()

    async def typed() -> AsyncIterator[bytes]:
        await console.asked.wait()
        yield b"y\n"

    io = await asyncio.wait_for(
        ws.shell("find /d/a/f -ok echo {} \\;", stdin=typed(), sink=console),
        timeout=30,
    )
    assert await console.snapshot(Channel.STDERR) == b"< echo ... /d/a/f > ? "
    assert await console.snapshot(Channel.STDOUT) == b"/d/a/f\n"
    assert io.exit_code == 0
