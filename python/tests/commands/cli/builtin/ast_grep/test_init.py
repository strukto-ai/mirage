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

import errno
import posixpath
from collections.abc import AsyncIterator, Awaitable

import pytest

from mirage.commands.cli.builtin.ast_grep import AST_GREP
from mirage.io.types import ByteSource
from mirage.policy.builtin.output_cap import ALL_COMMANDS
from mirage.types import FileStat, Limit, MountMode, PathSpec
from mirage.utils.key_prefix import mounted_path
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "option,expected",
    [
        (
            "--match '['",
            "Error: Cannot parse outline item matcher\n\nCaused by:\n"
            "    regex parse error:\n        [\n        ^\n"
            "    error: unclosed character class\n",
        ),
        (
            "--type 'function, import' --match '['",
            "Error: Unknown outline symbol type `import`\n",
        ),
        ("--type class,", "Error: Unknown outline symbol type ``\n"),
    ],
)
async def test_a_bad_outline_option_is_refused_for_any_file(
    option: str, expected: str
) -> None:
    # ast-grep reads --match and --type before any file, so a file it
    # outlines as nothing found (JSON) refuses a bad one as a parsed file
    # (Python) does.
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell(
            "printf '{}\\n' > /data/conf.json && printf 'x = 1\\n' > /data/a.py"
        )
        for name in ("conf.json", "a.py"):
            result = await ws.shell(f"ast-grep outline /data/{name} {option}")
            assert (
                await result.stdout_str(),
                await result.stderr_str(),
                result.exit_code,
            ) == ("", expected, 1)


@pytest.mark.asyncio
async def test_a_missing_path_is_reported_and_the_rest_searched() -> None:
    # ast-grep's walker reports a path that is not there and goes on, so
    # the search's own status stands: 0 with a match elsewhere, 1 with
    # none (outputs from ast-grep 0.51.3).
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell("printf 'def main():\\n    print(42)\\n' > /data/b.py")
        found = await ws.shell(
            "cd /data && ast-grep run -l py -p 'print($A)' b.py gone/"
        )
        assert (
            await found.stdout_str(),
            await found.stderr_str(),
            found.exit_code,
        ) == (
            "b.py:2:    print(42)\n",
            "ERROR: gone/: No such file or directory (os error 2)\n",
            0,
        )
        none = await ws.shell(
            "cd /data && ast-grep run -l py -p 'f()' gone.py"
        )
        assert (
            await none.stdout_str(),
            await none.stderr_str(),
            none.exit_code,
        ) == (
            "",
            "ERROR: gone.py: No such file or directory (os error 2)\n",
            1,
        )


@pytest.mark.asyncio
async def test_debug_query_prints_the_pattern_before_the_search() -> None:
    # A bare --debug-query dumps the pattern, a named format its own view,
    # once and before any file is read, so it prints even when the only
    # path is missing (outputs from ast-grep 0.51.3).
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell("printf 'def main():\\n    print(42)\\n' > /data/b.py")
        bare = await ws.shell(
            "cd /data && ast-grep run -l py -p 'print($A)' --debug-query b.py"
        )
        assert (
            await bare.stdout_str(),
            await bare.stderr_str(),
            bare.exit_code,
        ) == (
            "b.py:2:    print(42)\n",
            "Debug Pattern:\ncall\n  identifier print\n  argument_list\n"
            "    (\n    MetaVar $A\n    )\n\n",
            0,
        )
        sexp = await ws.shell(
            "cd /data && ast-grep run -l py -p 'f()' --debug-query=sexp gone.py"
        )
        assert (
            await sexp.stdout_str(),
            await sexp.stderr_str(),
            sexp.exit_code,
        ) == (
            "",
            "Debug Sexp:\n(module (expression_statement (call function: "
            "(identifier) arguments: (argument_list))))\n"
            "ERROR: gone.py: No such file or directory (os error 2)\n",
            1,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("operands", "stdout"),
    [
        ("conf.json", "conf.json\nnothing found\n"),
        (
            "a.py conf.json",
            "a.py\n1: def f():\n\nconf.json\nnothing found\n",
        ),
        ("empty.sh", "nothing found\n"),
        ("conf.json .", "./a.py\nfunction: f\n"),
    ],
    ids=["alone", "after-another-file", "empty", "beside-a-directory"],
)
async def test_a_file_it_cannot_parse_is_outlined_as_nothing_found(
    operands: str, stdout: str
) -> None:
    # A file named on the line in a language ast-grep cannot outline (JSON
    # here) is printed as nothing found, a blank line apart from the file
    # before it. ast-grep 0.51.3 prints the one file so; for two it prints
    # each block as its parallel walk finishes it, in an order that varies
    # between runs, and Mirage keeps the line's.
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell(
            "printf 'def f():\\n    pass\\n' > /data/a.py"
            " && printf '{}\\n' > /data/conf.json && touch /data/empty.sh"
        )
        result = await ws.shell(f"cd /data && ast-grep outline {operands}")
        assert (
            await result.stdout_str(),
            await result.stderr_str(),
            result.exit_code,
        ) == (stdout, "", 0)


@pytest.mark.asyncio
async def test_debug_query_requires_a_language() -> None:
    # clap requires --lang beside --debug-query, since the dump names no
    # language of its own (ast-grep 0.51.3's refusal, exit 2). Its usage
    # line names the missing --lang before what the line used, then the
    # rule group and the paths it typed.
    with Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell("printf 'print(42)\\n' > /data/b.py")
        result = await ws.shell(
            "ast-grep run -p 'print($A)' --debug-query /data/b.py"
        )
        assert (
            await result.stdout_str(),
            await result.stderr_str(),
            result.exit_code,
        ) == (
            "",
            "error: the following required arguments were not provided:\n"
            "  --lang <LANG>\n\n"
            "Usage: ast-grep run --lang <LANG> --debug-query[=<format>] "
            "<--pattern <PATTERN>|--selector <KIND>|"
            "--strictness <STRICTNESS>|--kind <KIND>> <PATHS>...\n\n"
            "For more information, try '--help'.\n",
            2,
        )


class _SealedRAMVFS(RAMVFS):
    """A RAM folder whose ``locked`` directory cannot be listed and whose
    ``b.py`` cannot be read, as mode 000 seals them from their owner. It
    reads no subtree in one call, so a walk lists each directory."""

    async def read_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        return None

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        if posixpath.basename(path.virtual.rstrip("/")) == "locked":
            raise PermissionError(
                errno.EACCES, "Permission denied", path.virtual
            )
        return await super().readdir(path)

    def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        if posixpath.basename(path.virtual) == "b.py":
            raise PermissionError(
                errno.EACCES, "Permission denied", path.virtual
            )
        return super().read(path, offset, size)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stdout", "stderr"),
    [
        (
            "cd /data && ast-grep run -p 'print($A)'",
            "a.py:2:    print(1)\nsub/c.py:2:    print(3)\n",
            "ERROR: ./sub/locked: Permission denied (os error 13)\n",
        ),
        (
            "cd /data && ast-grep run -p 'print($A)' sub b.py",
            "sub/c.py:2:    print(3)\n",
            "ERROR: sub/locked: Permission denied (os error 13)\n",
        ),
        (
            "cd /data && ast-grep run -p 'print($A)' sub/locked a.py",
            "a.py:2:    print(1)\n",
            "ERROR: sub/locked: Permission denied (os error 13)\n",
        ),
        (
            "cd /data && ast-grep outline a.py b.py",
            "a.py\n1: def f():\n",
            "ERROR: Cannot extract outline from b.py: Cannot read file b.py: "
            "Permission denied (os error 13)\n",
        ),
        (
            "cd /data/sub && ast-grep outline",
            "./c.py\nfunction: h\n",
            "ERROR: ./locked: Permission denied (os error 13)\n",
        ),
    ],
)
async def test_what_cannot_be_read_is_passed_over(
    line: str, stdout: str, stderr: str
) -> None:
    # ast-grep's walker reports a directory it cannot list, named or met on
    # the way, and goes on, and
    # skips a file it cannot read, naming it only for the outline it cannot
    # give; a walk with no path starts at ``.``, which outline prints
    # (outputs from ast-grep 0.51.3 with a directory and a file mode 000).
    with Workspace({"/data": _SealedRAMVFS()}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell(
            "mkdir -p /data/sub/locked"
            " && printf 'def f():\\n    print(1)\\n' > /data/a.py"
            " && printf 'def g():\\n    print(2)\\n' > /data/b.py"
            " && printf 'def h():\\n    print(3)\\n' > /data/sub/c.py"
            " && printf 'print(4)\\n' > /data/sub/locked/d.py"
        )
        result = await ws.shell(line)
        assert (
            await result.stdout_str(),
            await result.stderr_str(),
            result.exit_code,
        ) == (stdout, stderr, 0)


@pytest.mark.asyncio
async def test_a_walk_stops_at_a_crossed_mount_walk_limit() -> None:
    # A walk that crosses into a mount whose walk limit is 2 stops there
    # once that mount holds more: the guard before the walk counts only the
    # outer mount's files, and the walk lists no further than the limit and
    # names the inner mount, exit 1, before it searches anything there.
    limits = {ALL_COMMANDS: Limit(walk_limit=2)}
    with Workspace(
        {
            "/data": (RAMVFS(), MountMode.WRITE),
            "/data/inner": (RAMVFS(), MountMode.WRITE, limits),
        }
    ) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell(
            "printf 'print(1)\\n' > /data/inner/a.py"
            " && printf 'print(2)\\n' > /data/inner/b.py"
            " && printf 'print(3)\\n' > /data/inner/c.py"
        )
        result = await ws.shell("ast-grep run -l py -p 'print($A)' /data")
        assert (
            await result.stdout_str(),
            await result.stderr_str(),
            result.exit_code,
        ) == (
            "",
            "ast-grep: /data/inner: stopped after 2 files (walk_limit); "
            "narrow the path\n",
            1,
        )


class _SearchableRAMVFS(RAMVFS):
    """A RAM folder whose search answers which files hold a text, as a
    service's content search does, and which records each file it reads."""

    def __init__(self) -> None:
        super().__init__()
        self.reads: list[str] = []

    async def files_containing(
        self,
        path: PathSpec,
        text: str,
        *,
        whole_word: bool,
        ignore_case: bool,
    ) -> list[PathSpec] | None:
        under = path.mount_path.rstrip("/") + "/"
        return [
            mounted_path(path, key)
            for key, data in self.accessor.store.files.items()
            if key.startswith(under) and text.encode() in bytes(data)
        ]

    def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> Awaitable[ByteSource] | AsyncIterator[bytes]:
        self.reads.append(path.mount_path)
        return super().read(path, offset, size)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("pattern", "stdout", "reads"),
    [
        ("'value = $V'", "src/b.py:1:value = 1\n", ["/src/b.py"]),
        (
            "\"'é'\"",
            "src/c.py:1:y = 'é'\n",
            ["/src/a.py", "/src/b.py", "/src/c.py"],
        ),
    ],
    ids=["ruled-out", "not-plain"],
)
async def test_a_run_reads_only_the_files_the_mount_search_leaves(
    pattern: str, stdout: str, reads: list[str]
) -> None:
    # A run under a folder asks the mount's search for its pattern's fixed
    # text, the text ast-grep rules a file out by before it parses it, and
    # never reads a file the search rules out (only b.py holds ``value``); a
    # fixed text that is not plain ASCII is not asked, so every file is
    # read.
    vfs = _SearchableRAMVFS()
    with Workspace({"/data": vfs}, mode=MountMode.WRITE) as ws:
        ws.register_cli("ast-grep", AST_GREP)
        await ws.shell(
            "mkdir -p /data/src"
            " && printf 'print(1)\\n' > /data/src/a.py"
            " && printf 'value = 1\\n' > /data/src/b.py"
            " && printf \"y = '\\303\\251'\\n\" > /data/src/c.py"
        )
        vfs.reads.clear()
        result = await ws.shell(
            f"cd /data && ast-grep run -l py -p {pattern} src"
        )
        assert (
            await result.stdout_str(),
            await result.stderr_str(),
            result.exit_code,
        ) == (stdout, "", 0)
        assert sorted(k for k in vfs.reads if k.endswith(".py")) == reads
