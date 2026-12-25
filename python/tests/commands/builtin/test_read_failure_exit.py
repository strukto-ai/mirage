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

from collections.abc import Callable
from dataclasses import replace
from typing import Any

import pytest

from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.config import command
from mirage.commands.spec.types import CommandSpec
from mirage.io.errors import MemoryExhausted
from mirage.io.types import ByteSource, IOResult
from mirage.types import FileStat, MountMode, PathSpec
from mirage.vfs.base import BaseVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

# The exit code GNU answers when a command cannot read an operand,
# pinned on debian:stable-slim: coreutils 9.7, GNU sed 4.9, gzip 1.13,
# jq 1.7, binutils 2.44 (strings), util-linux 2.41.5 (column),
# bsdmainutils 12.1.8 (look), xxd 2024-12-07 from vim-common.
#
# The code belongs to the COMMAND, not to the errno: `sort dir` and
# `sort nope` are both 2, `cat` is 1 for both. Four commands are the
# exception and answer differently for the two cases, which is why this
# is keyed by a pair rather than by a single number: sed opens the
# directory and fails on the read (its own class, 4) where a missing
# file fails at open (2); the gzip family reports a directory as a
# warning (2) and a missing file as an error (1); and zgrep inverts
# that, because its exit code is grep's.
#
# Keyed by the whole command line, not the command name, because the
# line is what was pinned: `gzip -c` and `gzip` are not the same
# measurement.
#
# (directory_exit, missing_exit)
GNU_READ_EXIT = {
    "cat {p}": (1, 1),
    "wc {p}": (1, 1),
    "head {p}": (1, 1),
    "cut -c1 {p}": (1, 1),
    "nl {p}": (1, 1),
    "tac {p}": (1, 1),
    "rev {p}": (1, 1),
    "fold {p}": (1, 1),
    "fmt {p}": (1, 1),
    "expand {p}": (1, 1),
    "strings {p}": (1, 1),
    "md5sum {p}": (1, 1),
    "base64 {p}": (1, 1),
    "od {p}": (1, 1),
    "uniq {p}": (1, 1),
    "paste {p}": (1, 1),
    "tsort {p}": (1, 1),
    "shuf {p}": (1, 1),
    "split {p}": (1, 1),
    "csplit {p} 1": (1, 1),
    "column {p}": (1, 1),
    "look x {p}": (1, 1),
    "comm {p} {p}": (1, 1),
    "join {p} {p}": (1, 1),
    "iconv -f utf-8 -t utf-8 {p}": (1, 1),
    "xxd {p}": (2, 2),
    "sort {p}": (2, 2),
    "awk '{{print}}' {p}": (2, 2),
    "jq . {p}": (2, 2),
    "grep x {p}": (2, 2),
    # One file named twice is equal unread, so the second operand is
    # another file.
    "cmp {p} /ram/dir/inner.txt": (2, 2),
    "sed -n p {p}": (4, 2),
    "gzip -c {p}": (2, 1),
    "gunzip -c {p}": (2, 1),
    "zcat {p}": (2, 1),
    "zgrep x {p}": (1, 2),
}

# GNU's wording for a failed read is per-command: `base64: read error:
# Is a directory`, `sort: read failed: dir: Is a directory`, `rev:
# fgetwc() failed: Is a directory`, `fmt: read error` with no errno at
# all, `strings: Warning: 'dir' is a directory`, and `gzip: dir is a
# directory -- ignored`. fmt, strings and the gzip family print these
# as their references do. For other commands mirage
# says the step in GNU's words only where that still names the operand
# (``FAILURE_WORDING``: head, tail and uniq
# say `error reading 'dir'`, tac and tsort `dir: read error`, sed `read
# error on dir`; sort names its failed step, and its `read failed:
# dir: Is a directory` still holds the house style) and keeps `<cmd>:
# <path>: Is a directory` for the rest, so the message test asserts that
# the operand and the errno are named and only the exit code above is
# GNU's for every line.
#
# One line prints nothing at all on a directory: `zgrep x` exits 1
# silently, because zgrep runs gzip with -q, which keeps the directory
# warning to itself. jq 1.7 was silent too, but jq 1.8.2, which both
# hosts follow, opens the directory, fails at its first read and says so
# without naming it. glibc's iconv does the same: a directory opens and
# the read fails as "error while reading the input", and join as "read
# error".
SILENT_HERE = {"zgrep x {p}"}
BARE_HERE = {
    "fmt {p}": "fmt: read error\n",
    "jq . {p}": "jq: error: Is a directory\n",
    "join {p} {p}": "join: read error: Is a directory\n",
    "iconv -f utf-8 -t utf-8 {p}": (
        "iconv: error while reading the input: Is a directory\n"
    ),
    "xxd {p}": "xxd: Is a directory\n",
}


# `diff` is absent on purpose. GNU diff DESCENDS into a directory
# operand and compares its contents, so a directory is not a read
# failure for it at all: `diff dirA dirB` exits 1 with the differences
# on stdout, and `diff dir dir` exits 0. That is different semantics,
# not a message bug.
async def _boom(*args: Any, **kwargs: Any) -> None:
    raise RuntimeError("boom")


async def _exhausted(*args: Any, **kwargs: Any) -> ByteSource:
    raise MemoryExhausted()


async def _missing(*args: Any, **kwargs: Any) -> None:
    raise FileNotFoundError("/m/nope")


async def _silent(*args: Any, **kwargs: Any) -> tuple[None, IOResult]:
    return None, IOResult()


def _own(name: str, fn: Callable[..., Any]) -> Callable[..., Any]:
    """A command of a mount's own, which runs ``fn``."""
    return command(name, vfs="ram", spec=CommandSpec())(fn)


async def _ws() -> Workspace:
    ws = Workspace({"/ram/": RAMVFS()}, mode=MountMode.WRITE)
    ws.get_session(ws.default_session_id).cwd = "/"
    await ws.shell("mkdir -p /ram/dir")
    await ws.vfs.write("/ram/dir/inner.txt", b"inner\n")
    return ws


@pytest.mark.asyncio
@pytest.mark.parametrize("template", sorted(GNU_READ_EXIT))
async def test_directory_read_exit_matches_gnu(template):
    ws = await _ws()
    result = await ws.shell(template.format(p="/ram/dir"))
    assert result.exit_code == GNU_READ_EXIT[template][0]


@pytest.mark.asyncio
@pytest.mark.parametrize("template", sorted(GNU_READ_EXIT))
async def test_missing_read_exit_matches_gnu(template):
    ws = await _ws()
    result = await ws.shell(template.format(p="/ram/nope.txt"))
    assert result.exit_code == GNU_READ_EXIT[template][1]


@pytest.mark.asyncio
@pytest.mark.parametrize("template", sorted(SILENT_HERE))
async def test_directory_read_is_silent_like_gnu(template):
    ws = await _ws()
    result = await ws.shell(template.format(p="/ram/dir"))
    assert (result.stderr or b"") == b""


@pytest.mark.asyncio
@pytest.mark.parametrize("template", sorted(BARE_HERE))
async def test_directory_read_says_so_without_naming_it(template):
    ws = await _ws()
    result = await ws.shell(template.format(p="/ram/dir"))
    assert (result.stderr or b"").decode() == BARE_HERE[template]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "template", sorted(set(GNU_READ_EXIT) - SILENT_HERE - set(BARE_HERE))
)
async def test_directory_read_says_is_a_directory(template):
    ws = await _ws()
    result = await ws.shell(template.format(p="/ram/dir"))
    stderr = (result.stderr or b"").decode()
    assert (
        "/ram/dir: Is a directory" in stderr
        or "/ram/dir: read error: Is a directory" in stderr
        or "error reading '/ram/dir': Is a directory" in stderr
        or 'cannot open "/ram/dir" (Is a directory)' in stderr
        or "gzip: /ram/dir is a directory -- ignored" in stderr
        or "strings: Warning: '/ram/dir' is a directory" in stderr
    )
    assert "No such file" not in stderr


# GNU sed splits a failed operand two ways and only sed does: an OPEN
# error is reported and the run continues, a READ error is fatal. Every
# other command in the family continues past a directory (pinned:
# `cat ok dir ok2`, `wc`, `cut`, `nl`, `md5sum`, `od` and `paste` all
# emit the operands after the directory). sort emits nothing on any
# failure because it needs all input before it can sort.
# (command line, exit, stdout, stderr)
GNU_SED_MULTI = [
    (
        "sed -n p /ram/nope /ram/ok.txt",
        2,
        "a\nb\n",
        "sed: can't read /ram/nope: No such file or directory\n",
    ),
    (
        "sed -n p /ram/dir /ram/ok.txt",
        4,
        "",
        "sed: read error on /ram/dir: Is a directory\n",
    ),
    (
        "sed -n p /ram/ok.txt /ram/dir /ram/ok2.txt",
        4,
        "a\nb\n",
        "sed: read error on /ram/dir: Is a directory\n",
    ),
    (
        "sed -n p /ram/ok.txt /ram/nope /ram/ok2.txt",
        2,
        "a\nb\nc\nd\n",
        "sed: can't read /ram/nope: No such file or directory\n",
    ),
    (
        "sed -n p /ram/dir /ram/dir",
        4,
        "",
        "sed: read error on /ram/dir: Is a directory\n",
    ),
    (
        "sed -n p /ram/nope /ram/dir",
        4,
        "",
        "sed: can't read /ram/nope: No such file or directory\n"
        "sed: read error on /ram/dir: Is a directory\n",
    ),
    (
        "sort /ram/ok.txt /ram/dir /ram/ok2.txt",
        2,
        "",
        "sort: read failed: /ram/dir: Is a directory\n",
    ),
    (
        "cat /ram/ok.txt /ram/dir /ram/ok2.txt",
        1,
        "a\nb\nc\nd\n",
        "cat: /ram/dir: Is a directory\n",
    ),
    (
        "zcat /ram/dir /ram/nope",
        1,
        "",
        "gzip: /ram/dir is a directory -- ignored\n"
        "gzip: /ram/nope.gz: No such file or directory\n",
    ),
    # gzip's error outranks its warning in EITHER order, so the reversed
    # line is 1 too: `progerror` assigns ERROR outright while `WARN`
    # assigns only when nothing has failed yet. Two warnings and no error
    # stay 2.
    (
        "zcat /ram/nope /ram/dir",
        1,
        "",
        "gzip: /ram/nope.gz: No such file or directory\n"
        "gzip: /ram/dir is a directory -- ignored\n",
    ),
    (
        "zcat /ram/dir /ram/dir",
        2,
        "",
        "gzip: /ram/dir is a directory -- ignored\n"
        "gzip: /ram/dir is a directory -- ignored\n",
    ),
]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,code,out,err", GNU_SED_MULTI, ids=[c[0] for c in GNU_SED_MULTI]
)
async def test_multi_operand_read_failures_match_gnu(line, code, out, err):
    ws = await _ws()
    await ws.shell("printf 'a\\nb\\n' > /ram/ok.txt")
    await ws.shell("printf 'c\\nd\\n' > /ram/ok2.txt")
    result = await ws.shell(line)
    assert (result.stderr or b"").decode() == err
    assert (
        await result.stdout_str() if result.stdout is not None else ""
    ) == out
    assert result.exit_code == code


@pytest.mark.asyncio
async def test_a_bad_script_is_not_a_read_failure():
    ws = await _ws()
    result = await ws.shell("sed 's/o/O/0' /ram/dir/inner.txt")
    assert result.exit_code == 1


class UnreachableVFS(RAMVFS):
    """A store whose listings answer and whose reads fail."""

    async def read(self, *args: Any, **kwargs: Any) -> ByteSource:
        raise RuntimeError("store unreachable")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,code",
    [
        ("grep x /far/a.txt", 2),
        ("grep -r x /far", 2),
        ("egrep x /far/a.txt", 2),
        ("fgrep x /far/a.txt", 2),
        ("rgrep x /far", 2),
        ("zgrep x /far/a.txt", 2),
        ("zegrep x /far/a.txt", 2),
        ("zfgrep x /far/a.txt", 2),
        ("rg x /far/a.txt", 2),
        ("cat /far/a.txt", 1),
    ],
)
async def test_a_failed_search_is_told_from_no_match(line, code):
    ws = Workspace({"/far/": UnreachableVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/far/a.txt", b"inner\n")
    result = await ws.shell(line)
    assert "store unreachable" in await result.stderr_str()
    assert result.exit_code == code
    await ws.close()


class LostVFS(RAMVFS):
    """A store that is lost once its files are written."""

    lost: Exception | None = None

    async def read(self, *args: Any, **kwargs: Any) -> ByteSource:
        if self.lost is not None:
            raise self.lost
        return await super().read(*args, **kwargs)

    async def stat(self, path: PathSpec) -> FileStat:
        if self.lost is not None:
            raise self.lost
        return await super().stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        if self.lost is not None:
            raise self.lost
        return await super().readdir(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out,err",
    [
        ("grep -f /far/a.txt /ok/b.txt", "", "grep"),
        ("egrep -f /far/a.txt /ok/b.txt", "", "grep"),
        ("zgrep -f /far/a.txt /ok/b.txt", "", "zgrep"),
        ("rg -f /far/a.txt /ok/b.txt", "", "rg"),
        ("grep x --exclude-from=/far/a.txt /ok/b.txt", "", "grep"),
        ("grep -D skip x /far/a.txt /ok/b.txt", "/ok/b.txt:x\n", "grep"),
        ("grep -d skip x /far/a.txt /ok/b.txt", "/ok/b.txt:x\n", "grep"),
        ("grep --include='*.md' x /far/a.txt /ok/b.txt", "", "grep"),
        ("rg x /ok/b.txt /far/a.txt", "/ok/b.txt:x\n", "rg: /far/a.txt"),
        ("rg x /far/a.txt /ok/b.txt", "/ok/b.txt:x\n", "rg: /far/a.txt"),
    ],
)
async def test_a_search_that_fails_before_an_operand_exits_2(line, out, err):
    far = LostVFS()
    ws = Workspace({"/far/": far, "/ok/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/far/a.txt", b"x\n")
    await ws.vfs.write("/ok/b.txt", b"x\n")
    far.lost = RuntimeError("store unreachable")
    result = await ws.shell(f"{line}; echo after=$?")
    assert await result.stdout_str() == f"{out}after=2\n"
    assert await result.stderr_str() == f"{err}: store unreachable\n"
    await ws.close()


class LostFileVFS(RAMVFS):
    """A store that fails on one of its files."""

    async def stat(self, path: PathSpec) -> FileStat:
        if path.virtual == "/far/lost.txt":
            raise RuntimeError("store unreachable")
        return await super().stat(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out,err,code",
    [
        (
            "rg -j1 x /far/a.txt /far/lost.txt /far/a.txt",
            "/far/a.txt:x\n",
            "rg: store unreachable\n",
            2,
        ),
        (
            "rg --sort path -c x /far/a.txt /far/gone /far/lost.txt",
            "/far/a.txt:1\n",
            "rg: /far/gone: IO error for operation on /far/gone: "
            "No such file or directory (os error 2)\n"
            "rg: store unreachable\n",
            2,
        ),
        ("rg -j1 -q x /far/a.txt /far/lost.txt", "", "", 0),
        ("rg -q x /ok/b.txt /far/lost.txt", "", "", 0),
        (
            "rg x /ok/b.txt /ok/gone /far/lost.txt",
            "/ok/b.txt:x\n",
            "rg: /ok/gone: No such file or directory (os error 2)\n"
            "rg: /far/lost.txt: store unreachable\n",
            2,
        ),
        (
            "rg x /ok/b.txt /far/lost.txt 2>&1",
            "/ok/b.txt:x\nrg: /far/lost.txt: store unreachable\n",
            "",
            2,
        ),
        (
            "rg x /far/lost.txt /ok/gone /ok/b.txt",
            "/ok/b.txt:x\n",
            "rg: /far/lost.txt: store unreachable\n"
            "rg: /ok/gone: No such file or directory (os error 2)\n",
            2,
        ),
    ],
)
async def test_rg_inside_one_store_ends_at_the_operand_it_fails_on(
    line, out, err, code
):
    ws = Workspace(
        {"/far/": LostFileVFS(), "/ok/": RAMVFS()}, mode=MountMode.WRITE
    )
    await ws.vfs.write("/far/a.txt", b"x\n")
    await ws.vfs.write("/ok/b.txt", b"x\n")
    result = await ws.shell(line)
    assert await result.stdout_str() == out
    assert await result.stderr_str() == err
    assert result.exit_code == code
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out",
    [
        ("grep -D skip x /far/a.txt /ok/b.txt", "/ok/b.txt:x\n"),
        ("grep --include='*.md' x /far/a.txt /ok/b.txt", ""),
        ("grep x /far/a.txt /ok/b.txt", "/ok/b.txt:x\n"),
    ],
)
async def test_a_search_across_mounts_out_of_memory_exits_2(line, out):
    far = LostVFS()
    ws = Workspace({"/far/": far, "/ok/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/far/a.txt", b"x\n")
    await ws.vfs.write("/ok/b.txt", b"x\n")
    far.lost = MemoryExhausted()
    result = await ws.shell(f"{line}; echo after=$?")
    assert await result.stdout_str() == f"{out}after=2\n"
    assert await result.stderr_str() == "grep: memory exhausted\n"
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "echo hi > /far/*.txt",
        "echo /far/*.txt",
        "grep x /ok/b.txt /far/*.txt",
    ],
)
async def test_a_glob_the_shell_cannot_list_ends_the_line(line):
    far = LostVFS()
    ws = Workspace({"/far/": far, "/ok/": RAMVFS()}, mode=MountMode.WRITE)
    await ws.vfs.write("/far/a.txt", b"x\n")
    await ws.vfs.write("/ok/b.txt", b"x\n")
    far.lost = RuntimeError("store unreachable")
    result = await ws.shell(f"{line}; echo after=$?")
    assert await result.stdout_str() == ""
    assert await result.stderr_str() == "store unreachable\n"
    assert result.exit_code == 1
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,code",
    [
        ("grep -f - /ok/b.txt", 2),
        ("grep x --exclude-from=- /ok/b.txt", 2),
        ("zgrep -f - /ok/b.txt", 2),
        ("rg -f - /ok/b.txt", 2),
        ("sed -f - /ok/b.txt", 1),
        ("awk -f - /ok/b.txt", 2),
    ],
)
async def test_a_program_too_large_to_hold_fails_its_command(line, code):
    ws = Workspace({"/ok/": RAMVFS()}, mode=MountMode.WRITE, max_memory=4096)
    await ws.vfs.write("/ok/b.txt", b"x\n")
    result = await ws.shell(f"seq 1 5000 | {line}; echo after=$?")
    assert await result.stdout_str() == f"after={code}\n"
    name = line.split()[0]
    assert await result.stderr_str() == f"{name}: memory exhausted\n"
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,code",
    [
        ("sed -f /far/a.txt /ok/b.txt", 1),
        ("awk -f /far/a.txt /ok/b.txt", 2),
        ("awk 1 /far/a.txt", 2),
        ("cmp /ok/b.txt /far/a.txt", 2),
        ("diff /ok/b.txt /far/a.txt", 2),
        ("zcmp /ok/b.txt /far/a.txt", 2),
        ("zdiff /ok/b.txt /far/a.txt", 2),
        ("diff /far/a.txt /far/c.txt", 2),
        ("sort -c /far/a.txt", 2),
        ("sort /ok/b.txt /far/a.txt", 2),
        ("jq -e . /far/a.txt", 2),
    ],
)
@pytest.mark.parametrize(
    "lost", [RuntimeError("store unreachable"), MemoryExhausted()]
)
async def test_a_lost_store_fails_its_command_alone(line, code, lost):
    # 1 is an answer for cmp and diff ("they differ"), `sort -c` ("out of
    # order") and `jq -e` ("false"), so a failure is 2.
    far = LostVFS()
    ws = Workspace({"/far/": far, "/ok/": RAMVFS()}, mode=MountMode.WRITE)
    for path in ("/far/a.txt", "/far/c.txt", "/ok/b.txt"):
        await ws.vfs.write(path, b"1\n")
    far.lost = lost
    result = await ws.shell(f"{line}; echo after=$?")
    assert await result.stdout_str() == f"after={code}\n"
    assert (await result.stderr_str()).endswith(f": {lost}\n")
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,out,err,code",
    [
        (
            "sed -n p /far/a.txt /ok/b.txt",
            "1\n",
            "sed: can't read /far/a.txt: store unreachable\n",
            2,
        ),
        (
            "jq -es . /ok/b.txt /far/a.txt",
            "[\n  1\n]\n",
            "jq: error: Could not open file /far/a.txt: store unreachable\n",
            2,
        ),
        (
            "fold /far/a.txt /ok/b.txt",
            "1\n",
            "fold: /far/a.txt: store unreachable\n",
            1,
        ),
        (
            "zgrep 1 /far/a.txt /ok/b.txt",
            "/ok/b.txt:1\n",
            "gzip: /far/a.txt: store unreachable\n",
            2,
        ),
        (
            "grep -r 1 /far /ok",
            "/ok/b.txt:1\n",
            "grep: /far: store unreachable\n",
            2,
        ),
        (
            "rg 1 /far /ok",
            "/ok/b.txt:1\n",
            "rg: /far: store unreachable\n",
            2,
        ),
        (
            "ls /far /ok",
            "/ok:\nb.txt\n",
            "ls: cannot access '/far': store unreachable\n",
            2,
        ),
        (
            "tree /far /ok",
            "/far  [error opening dir]\n/ok\n`-- b.txt\n\n1 directory, 1 file\n",
            "tree: /far: store unreachable\n",
            2,
        ),
        (
            "sed -i s/1/2/ /far/a.txt /ok/b.txt; echo $?; cat /ok/b.txt",
            "2\n2\n",
            "sed: can't read /far/a.txt: store unreachable\n",
            0,
        ),
        (
            "file /far/a.txt /ok/b.txt",
            "/far/a.txt: cannot open `/far/a.txt' (store unreachable)\n"
            "/ok/b.txt:  ASCII text\n",
            "",
            0,
        ),
        (
            "realpath /far/a.txt /ok/b.txt",
            "/ok/b.txt\n",
            "realpath: /far/a.txt: store unreachable\n",
            1,
        ),
        (
            "zcmp /ok/b.txt /far/a.txt",
            "",
            "/usr/bin/zdiff: 96: cannot open /far/a.txt: store unreachable\n",
            2,
        ),
        (
            "tar -cf /ok/x.tar /ok/b.txt /far/a.txt",
            "",
            "tar: store unreachable\n",
            1,
        ),
        (
            "zip -q /ok/x.zip /ok/b.txt /far/a.txt",
            "",
            "zip: store unreachable\n",
            1,
        ),
    ],
)
async def test_a_run_over_several_stores_goes_on_past_a_lost_one(
    line, out, err, code
):
    # An archive that left the file out would pass for a whole one, so tar
    # and zip end there.
    far = LostVFS()
    ws = Workspace({"/far/": far, "/ok/": RAMVFS()}, mode=MountMode.WRITE)
    for path in ("/far/a.txt", "/ok/b.txt"):
        await ws.vfs.write(path, b"1\n")
    far.lost = RuntimeError("store unreachable")
    result = await ws.shell(line)
    assert await result.stdout_str() == out
    assert await result.stderr_str() == err
    assert result.exit_code == code
    await ws.close()


class PatchyVFS(RAMVFS):
    """A store that fails at one call on one path. It lists one folder at a
    time, without sizes."""

    index_ttl = 0
    read_tree = BaseVFS.read_tree
    fails: tuple[str, str] | None = None

    def check(self, call: str, path: PathSpec) -> None:
        if self.fails == (call, path.virtual.rstrip("/")):
            raise RuntimeError("store unreachable")

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        self.check("read", path)
        return await super().read(path, offset, size)

    async def stat(self, path: PathSpec) -> FileStat:
        self.check("stat", path)
        return await super().stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        self.check("readdir", path)
        rows = await super().readdir(path)
        return [replace(row, size=None) for row in rows]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "call,path,line,out,err",
    [
        (
            "stat",
            "/far/a.txt",
            "tree -I in /far /ok",
            "/far\n`-- sub\n    `-- c.txt\n/ok\n`-- b.txt\n\n"
            "3 directories, 2 files\n",
            "tree: /far/a.txt: store unreachable\n",
        ),
        (
            "readdir",
            "/far/sub",
            "tree -I in /far /ok",
            "/far\n|-- a.txt\n`-- sub  [error opening dir]\n/ok\n`-- b.txt\n\n"
            "3 directories, 2 files\n",
            "tree: /far/sub: store unreachable\n",
        ),
        (
            "readdir",
            "/far/sub",
            "tree /far/sub /ok",
            "/far/sub  [error opening dir]\n/ok\n`-- b.txt\n\n"
            "1 directory, 2 files\n",
            "tree: /far/sub: store unreachable\n",
        ),
        (
            "read",
            "/far/.gitignore",
            "tree -I in --gitignore /far /ok",
            "/far\n|-- a.txt\n`-- sub\n    `-- c.txt\n/ok\n`-- b.txt\n\n"
            "3 directories, 3 files\n",
            "tree: /far/.gitignore: store unreachable\n",
        ),
        # What the file hides is searched, so a search that goes on says so.
        (
            "read",
            "/far/.ignore",
            "rg --sort path 1 /far /ok",
            "/far/a.txt:1\n/far/sub/c.txt:1\n/ok/b.txt:1\n",
            "rg: /far/.ignore: store unreachable\n",
        ),
        (
            "readdir",
            "/far",
            "rg --sort path 1 /far/sub /ok",
            "/far/sub/c.txt:1\n/ok/b.txt:1\n",
            "rg: /far: store unreachable\n",
        ),
        (
            "stat",
            "/far",
            "ls -d /far /ok",
            "/ok\n",
            "ls: cannot access '/far': store unreachable\n",
        ),
    ],
)
async def test_a_store_that_fails_in_one_place_is_named_there(
    call, path, line, out, err
):
    # /far/in, a mount of its own, makes /far a folder even without its store.
    far = PatchyVFS()
    ws = Workspace(
        {"/far/": far, "/far/in/": RAMVFS(), "/ok/": RAMVFS()},
        mode=MountMode.WRITE,
    )
    await ws.vfs.mkdir("/far/sub")
    for name in ("/far/a.txt", "/far/sub/c.txt", "/ok/b.txt"):
        await ws.vfs.write(name, b"1\n")
    for name in ("/far/.gitignore", "/far/.ignore"):
        await ws.vfs.write(name, b"a.txt\n")
    far.fails = (call, path)
    result = await ws.shell(line)
    assert await result.stdout_str() == out
    assert await result.stderr_str() == err
    assert result.exit_code == 2
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,others",
    [
        ("cmp", "/ok/b.txt"),
        ("zcmp", "/ok/b.txt"),
        ("diff", "/ok/b.txt"),
        ("zdiff", "/ok/b.txt"),
        ("diff", "--from-file=/ok/b.txt /ok/c.txt"),
        ("zdiff", "--from-file=/ok/b.txt /ok/c.txt"),
    ],
)
async def test_a_comparison_out_of_memory_prints_its_own_name_alone(
    name, others
):
    far = LostVFS()
    ws = Workspace({"/far/": far, "/ok/": RAMVFS()}, mode=MountMode.WRITE)
    for path in ("/far/a.txt", "/ok/b.txt", "/ok/c.txt"):
        await ws.vfs.write(path, path.encode() + b"\n")
    # A file that is found and then does not fit.
    far.read = _exhausted
    result = await ws.shell(f"{name} {others} /far/a.txt")
    assert await result.stdout_str() == ""
    assert await result.stderr_str() == f"{name}: memory exhausted\n"
    assert result.exit_code == 2
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,code",
    [("grep", 2), ("rgrep", 2), ("zegrep", 2), ("rg", 2), ("look", 1)],
)
async def test_a_mounts_own_command_fails_under_its_name(name, code):
    ws = Workspace({"/m/": RAMVFS()}, mode=MountMode.WRITE)
    ws.mount("/m").register_commands([_own(name, _boom)])
    result = await ws.shell(f"cd /m && {name}")
    assert await result.stderr_str() == f"{name}: boom\n"
    assert result.exit_code == code
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name,code",
    [("grep", 2), ("rgrep", 2), ("zegrep", 2), ("zfgrep", 2), ("look", 1)],
)
async def test_a_mounts_own_command_misses_a_file_under_its_name(name, code):
    ws = Workspace({"/m/": RAMVFS()}, mode=MountMode.WRITE)
    ws.mount("/m").register_commands([_own(name, _missing)])
    result = await ws.shell(f"cd /m && {name}")
    assert result.exit_code == code
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["grep", "rgrep", "zegrep", "sort", "jq"])
async def test_a_mounts_own_command_reports_a_mount_that_is_not_ready(name):
    ws = Workspace({"/m/": RAMVFS()}, mode=MountMode.WRITE)
    ws.mount("/m").register_commands([_own(name, _silent)])
    await ws.shell("cd /m")
    ws.mount("/m").before_use = _boom
    result = await ws.shell(f"{name}; echo after=$?")
    assert await result.stdout_str() == "after=2\n"
    await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("name,code", [("grep", 2), ("look", 1)])
async def test_a_mounts_own_command_tree_fails_under_its_name(name, code):
    ws = Workspace({"/m/": RAMVFS()}, mode=MountMode.WRITE)
    ws.mount("/m").register_commands(
        [CLI(CommandSpec(name=name), handlers={"": CLIHandler(fn=_boom)})]
    )
    result = await ws.shell(f"cd /m && {name}")
    assert await result.stderr_str() == f"{name}: boom\n"
    assert result.exit_code == code
    await ws.close()


@pytest.mark.asyncio
async def test_a_mounts_own_search_tree_reports_a_mount_that_is_not_ready():
    ws = Workspace({"/m/": RAMVFS()}, mode=MountMode.WRITE)
    ws.mount("/m").register_commands(
        [CLI(CommandSpec(name="grep"), handlers={"": CLIHandler(fn=_silent)})]
    )
    await ws.shell("cd /m")
    ws.mount("/m").before_use = _boom
    result = await ws.shell("grep; echo after=$?")
    assert await result.stdout_str() == "after=2\n"
    assert await result.stderr_str() == "grep: boom\n"
    await ws.close()
