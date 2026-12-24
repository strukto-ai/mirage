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
from collections.abc import AsyncIterator, Awaitable, Callable

import pytest

from mirage.io.errors import MemoryExhausted
from mirage.io.types import ByteSource
from mirage.types import FileStat, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace

# The steps Mirage takes for a search, before it runs or while it does,
# against a store that fails. Every file holds a match, so exit 1 ("no match")
# is always wrong, and the line always goes on, SHELL_GLOBS aside. A step
# added later needs a line here. Mirrors search_failures.test.ts.

GREPS = ("grep", "egrep", "fgrep", "rgrep")
ZGREPS = ("zgrep", "zegrep", "zfgrep")
NAMES = (*GREPS, *ZGREPS, "rg")

# What a line does before the store is lost, and the line. `{r}` marks a
# search of a folder: `-r` for grep, nothing for rg, and no line for zgrep,
# which skips folders.
LINES = {
    "a file": ("", "{n} x /far/a.txt"),
    "a glob": ("", "{n} x /far/*.txt"),
    "a glob below a glob": ("", "{n} x /far/*/c.txt"),
    "a folder": ("", "{n} {r} x /far"),
    "a folder below": ("", "{n} {r} x /far/d"),
    "the working folder": ("cd /far", "{n} {r} x ."),
    "a relative file": ("cd /far", "{n} x a.txt"),
    "a relative glob": ("cd /far", "{n} x *.txt"),
    "a file across mounts": ("", "{n} x /ok/b.txt /far/a.txt"),
    "a glob across mounts": ("", "{n} x /ok/b.txt /far/*.txt"),
    "a glob first": ("", "{n} x /far/*.txt /ok/b.txt"),
    "a folder glob across mounts": ("", "{n} x /ok/b.txt /far/*/c.txt"),
    "folders across mounts": ("", "{n} {r} x /ok /far"),
    "a link": ("", "{n} x /ok/file"),
    "a link across mounts": ("", "{n} x /ok/b.txt /ok/file"),
    "a glob through a link": ("", "{n} x /ok/b.txt /ok/folder/*.txt"),
    "a nested mount": ("", "{n} {r} x /ok"),
    "a glob over a nested mount": ("", "{n} x /ok/*/a.txt"),
    "globstar": ("shopt -s globstar", "{n} x /far/**/*.txt"),
    "nullglob": ("shopt -s nullglob", "{n} x /ok/b.txt /far/*.txt"),
    "failglob": ("shopt -s failglob", "{n} x /ok/b.txt /far/*.txt"),
    "eval": ("", "eval '{n} x /ok/b.txt /far/*.txt'"),
    "timeout": ("", "timeout 5 {n} x /ok/b.txt /far/*.txt"),
    "env": ("", "env A=1 {n} x /far/*.txt"),
    "command": ("", "command {n} x /ok/b.txt /far/*.txt"),
    "one wrapper in another": ("", "nohup nice -n 5 {n} x /far/*.txt"),
    "a program by its path": ("", "/usr/bin/{n} x /ok/b.txt /far/*.txt"),
    "a pipe": ("", "cat /ok/b.txt | {n} x - /far/*.txt"),
}
# The lines whose glob the shell lists itself. One it cannot list ends the
# line with the store's error in Python, for a search as for any command;
# TypeScript hands the word to the search, which exits 2.
SHELL_GLOBS = frozenset(
    {
        "a glob across mounts",
        "a glob first",
        "a folder glob across mounts",
        "a glob through a link",
        "a glob over a nested mount",
        "globstar",
        "nullglob",
        "failglob",
        "eval",
        "timeout",
        "env",
        "command",
        "one wrapper in another",
        "a program by its path",
        "a pipe",
    }
)
PATTERN_FILES = {
    "-f": (NAMES, "{n} -f /far/a.txt /ok/b.txt"),
    "--exclude-from": (GREPS, "{n} x --exclude-from=/far/a.txt /ok/b.txt"),
}
ERRORS: dict[str, Callable[[], Exception]] = {
    "error": lambda: RuntimeError("store unreachable"),
    "I/O error": lambda: OSError(errno.EIO, "Input/output error"),
    "memory": MemoryExhausted,
}
CALLS = ("read", "stat", "readdir")


class FailingVFS(RAMVFS):
    """A store some of whose calls fail once its files are written."""

    failing: tuple[str, ...] = ()
    error: Callable[[], Exception] = ERRORS["error"]

    def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        if "read" in self.failing:
            return self._refuse()
        return super().read(path, offset, size)

    async def _refuse(self) -> ByteSource:
        raise self.error()

    async def stat(self, path: PathSpec) -> FileStat:
        if "stat" in self.failing:
            raise self.error()
        return await super().stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        if "readdir" in self.failing:
            raise self.error()
        return await super().readdir(path)


async def _run(
    name: str, before: str, line: str, fail: Callable[[Workspace], None]
) -> tuple[str, str, int]:
    """What a line answers over a store that fails after ``before``."""
    ws = Workspace(
        {"/ok/": RAMVFS(), "/ok/in/": FailingVFS(), "/far/": FailingVFS()},
        mode=MountMode.WRITE,
    )
    await ws.shell("mkdir /far/d")
    for path in ("/far/a.txt", "/far/d/c.txt", "/ok/b.txt", "/ok/in/a.txt"):
        await ws.vfs.write(path, b"x\n")
    await ws.shell("ln -s /far/a.txt /ok/file; ln -s /far /ok/folder")
    await ws.shell(before or ":")
    fail(ws)
    folder = "-r" if name in GREPS else ""
    result = await ws.shell(
        line.replace("{n}", name).replace("{r}", folder) + "; echo after=$?"
    )
    answer = await result.stdout_str(), await result.stderr_str()
    await ws.close()
    return *answer, result.exit_code


def _names(line: str) -> tuple[str, ...]:
    """The names a line is run under."""
    return (*GREPS, "rg") if "{r}" in line else NAMES


def _shell_reported(case: str, out: str, code: int) -> bool:
    """Whether the shell stopped at a glob it could not list: the line
    ended, or ``eval`` did and answered 1."""
    ended = "after=" not in out and code == 1
    return case in SHELL_GLOBS and (
        ended or case == "eval" and out == "after=1\n"
    )


def _failing(
    calls: tuple[str, ...], error: Callable[[], Exception]
) -> Callable[[Workspace], None]:
    """Fail ``calls`` of the stores beside ``/ok``."""

    def fail(ws: Workspace) -> None:
        for prefix in ("/far", "/ok/in"):
            vfs = ws.mount(prefix).vfs
            assert isinstance(vfs, FailingVFS)
            vfs.failing, vfs.error = calls, error

    return fail


@pytest.mark.asyncio
@pytest.mark.parametrize("error", ERRORS)
@pytest.mark.parametrize("case", LINES)
async def test_a_search_over_a_lost_store_exits_2(case, error):
    before, line = LINES[case]
    fail = _failing(CALLS, ERRORS[error])
    names = _names(line)
    answers = await asyncio.gather(
        *(_run(name, before, line, fail) for name in names)
    )
    for name, (out, err, code) in zip(names, answers):
        assert err != ""
        if not _shell_reported(case, out, code):
            assert (name, out.splitlines()[-1:]) == (name, ["after=2"])


@pytest.mark.asyncio
@pytest.mark.parametrize("call", CALLS)
@pytest.mark.parametrize("case", LINES)
async def test_a_search_with_one_failing_call_never_says_no_match(case, call):
    before, line = LINES[case]
    fail = _failing((call,), ERRORS["error"])
    names = [n for n in ("grep", "zgrep", "rg") if n in _names(line)]
    answers = await asyncio.gather(
        *(_run(name, before, line, fail) for name in names)
    )
    for name, (out, err, code) in zip(names, answers):
        if _shell_reported(case, out, code):
            assert err != ""
            continue
        last = out.splitlines()[-1:]
        assert (name, last) in ((name, ["after=0"]), (name, ["after=2"]))
        assert err != "" or last == ["after=0"]


@pytest.mark.asyncio
@pytest.mark.parametrize("error", ERRORS)
@pytest.mark.parametrize("case", PATTERN_FILES)
async def test_a_lost_pattern_file_exits_2(case, error):
    names, line = PATTERN_FILES[case]
    fail = _failing(CALLS, ERRORS[error])
    for name in names:
        out, err, _ = await _run(name, "", line, fail)
        assert (name, out) == (name, "after=2\n")
        assert err != ""


@pytest.mark.asyncio
@pytest.mark.parametrize("error", ERRORS)
@pytest.mark.parametrize(
    "case",
    [
        *("a file", "a glob", "a folder", "the working folder", "a link"),
        *("a file across mounts", "folders across mounts", "a nested mount"),
    ],
)
async def test_a_search_on_a_mount_that_is_not_ready_exits_2(case, error):
    before, line = LINES[case]

    async def not_ready() -> None:
        raise ERRORS[error]()

    def fail(ws: Workspace) -> None:
        for prefix in ("/far", "/ok/in"):
            ws.mount(prefix).before_use = not_ready

    for name in _names(line):
        out, err, _ = await _run(name, before, line, fail)
        assert (name, out.splitlines()[-1:]) == (name, ["after=2"])
        assert err != ""
