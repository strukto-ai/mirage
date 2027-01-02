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
import json
import posixpath
from functools import partial
from pathlib import Path

import pytest

from mirage.commands.builtin.generic.rg import (
    parse_flags,
    rg_generic,
    walk_filter,
)
from mirage.commands.builtin.rg_glob import (
    IgnoreRules,
    IgnoreSources,
    Verdict,
)
from mirage.commands.builtin.rg_scan import (
    WalkFilter,
    loop_error_line,
    on_other_mount,
    open_error_line,
    os_error_text,
    root_stack,
    walk_error_line,
    walk_haystacks,
)
from mirage.commands.builtin.utils.wrap import to_pathspec
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.ram.fs.mkdir import mkdir
from mirage.core.ram.fs.read import read
from mirage.core.ram.fs.readdir import readdir
from mirage.core.ram.fs.stat import stat
from mirage.core.ram.fs.write import write
from mirage.io.types import materialize
from mirage.io.yield_budget import YIELD_CALLS
from mirage.types import ContentType, FileStat, FileType, PathSpec


async def _listed(client, path: PathSpec) -> list[str]:
    rows = await readdir(client, path)
    base = (path.dir if path.pattern else path).virtual.rstrip("/")
    return [f"{base}/{row.name}" for row in rows]


async def _scan(backend, path, pattern, flags, scenario=None):
    client = backend.client

    async def stat_path(p: PathSpec) -> FileStat:
        if scenario is None or "stats" not in scenario:
            return await stat(client, p)
        fields = scenario["stats"][p.virtual]
        return FileStat(
            **fields,
            type=FileType.DIRECTORY
            if p.virtual in scenario["directories"]
            else FileType.FILE,
            content=ContentType.TEXT if "size" in fields else None,
        )

    async def list_path(p: PathSpec) -> list[str]:
        if scenario is None or "directories" not in scenario:
            return await _listed(client, p)
        return list(scenario["directories"][p.virtual])

    out, io = await rg_generic(
        [to_pathspec(path)],
        [pattern],
        Context(flags=flags),
        readdir=list_path,
        stat=stat_path,
        read=partial(read, client),
    )
    return await materialize(out), io


def _walk(**flags) -> WalkFilter:
    return walk_filter(parse_flags(FlagView(flags, spec=SPECS["rg"])))


class TestWalkFilter:
    def test_hidden_excluded(self):
        assert not _walk().admits_file(".hidden", ".hidden", None)

    def test_hidden_included(self):
        assert _walk(hidden=True).admits_file(".hidden", ".hidden", None)

    def test_file_type_match(self):
        assert _walk(type=["py"]).admits_file("file.py", "file.py", None)

    def test_file_type_no_match(self):
        assert not _walk(type=["py"]).admits_file("file.txt", "file.txt", None)

    def test_glob_match(self):
        assert _walk(glob=["*.py"]).admits_file("file.py", "file.py", None)

    def test_glob_no_match(self):
        assert not _walk(glob=["*.py"]).admits_file(
            "file.txt", "file.txt", None
        )

    def test_a_type_or_glob_keeps_a_hidden_file(self):
        # ripgrep 14.1.1: `rg -t txt` and `rg -g '*.txt'` search
        # .hid.txt, since a whitelist decides before the hidden filter.
        assert _walk(type=["txt"]).admits_file(".hid.txt", ".hid.txt", None)
        assert _walk(glob=["*.txt"]).admits_file(".hid.txt", ".hid.txt", None)

    def test_a_negated_glob_outranks_a_type(self):
        walk = _walk(type=["py"], glob=["!b.py"])
        assert not walk.admits_file("b.py", "b.py", None)
        assert walk.admits_file("a.py", "a.py", None)

    def test_max_filesize_drops_a_larger_file(self):
        walk = _walk(max_filesize="10")
        small = FileStat(name="a", size=10, type=FileType.FILE)
        big = FileStat(name="b", size=11, type=FileType.FILE)
        assert walk.admits_file("a", "a", small)
        assert not walk.admits_file("b", "b", big)

    def test_a_binary_extension_is_walked_as_any_file(self):
        # ripgrep tells a binary file by its bytes, never by its name.
        assert _walk().admits_file("m.gguf", "m.gguf", None)
        assert _walk(text=True, no_text=True).admits_file(
            "m.gguf", "m.gguf", None
        )

    def test_a_file_its_mount_excludes_is_left_out(self):
        walk = walk_filter(
            parse_flags(FlagView({}, spec=SPECS["rg"])),
            excluded=lambda path: path.endswith(".gguf"),
        )
        assert not walk.admits_file("m.gguf", "m.gguf", None, path="/m.gguf")
        assert not walk.may_admit("m.gguf", "m.gguf", False, "/m.gguf")
        assert walk.admits_file("a.txt", "a.txt", None, path="/a.txt")
        assert walk.may_admit("models", "models", True, "/models.gguf")

    def test_may_admit_drops_only_what_no_other_rule_keeps(self):
        assert not _walk(glob=["!build/"]).may_admit("build", "build", True)
        assert _walk(glob=["*.py"]).may_admit("src", "src", True)
        assert not _walk(type=["py"]).may_admit("a.txt", "a.txt", False)
        assert _walk(type=["py"], glob=["*.txt"]).may_admit(
            "a.txt", "a.txt", False
        )
        assert not _walk(type=["py"], glob=["!b.py"]).may_admit(
            "b.py", "b.py", False
        )
        assert _walk().may_admit(".env", ".env", False)
        assert not _walk().admits_file(".env", ".env", None)
        assert _walk().may_admit("m.gguf", "m.gguf", False)
        ignoring = walk_filter(
            parse_flags(FlagView({}, spec=SPECS["rg"])),
            ignores=IgnoreRules(["*.log"]),
        )
        assert ignoring.may_admit("a.log", "a.log", False)
        assert not ignoring.admits_file("a.log", "a.log", None)


FIXTURE = (
    Path(__file__).resolve().parents[4] / "integ/fixtures/commands/rg.json"
)


@pytest.mark.anyio
@pytest.mark.parametrize(
    "scenario,case",
    [
        pytest.param(scenario, case, id=case[0])
        for scenario in json.loads(FIXTURE.read_bytes())
        for case in scenario["cases"]
    ],
)
async def test_rg_scan(backend, scenario, case):
    _, operand, pattern, flags, lines, *status = case
    client = backend.client
    for path, content in scenario["files"].items():
        await mkdir(client, to_pathspec(posixpath.dirname(path)), parents=True)
        data = (
            content.encode()
            if isinstance(content, str)
            else bytes.fromhex(content["hex"])
        )
        await write(client, to_pathspec(path), data)
    stdout, io = await _scan(backend, operand, pattern, flags, scenario)
    assert stdout.decode(errors="surrogateescape") == "".join(
        line + "\n" for line in lines
    )
    assert await materialize(io.stderr) == b""
    if status:
        assert io.exit_code == status[0]


@pytest.mark.anyio
@pytest.mark.parametrize("path", ["/tmp/nonexistent.txt", "/tmp/nodir"])
async def test_rg_reports_a_missing_operand(backend, path):
    stdout, io = await _scan(backend, path, "foo", {"line_number": True})
    assert stdout == b""
    diagnostic = (
        f"rg: {path}: IO error for operation on {path}: "
        "No such file or directory (os error 2)\n"
    )
    assert await materialize(io.stderr) == diagnostic.encode()


@pytest.mark.anyio
async def test_rg_missing_operand_allows_ignoring_stderr(backend):
    stdout, _ = await _scan(
        backend, "/tmp/nonexistent.txt", "foo", {"line_number": True}
    )
    assert stdout == b""


def test_os_error_text_numbers_what_the_vocabulary_names():
    # Rust's io::Error display: the strerror, then Linux's errno. A failure
    # the vocabulary cannot number keeps its own words.
    assert (
        os_error_text(FileNotFoundError("x"))
        == "No such file or directory (os error 2)"
    )
    assert os_error_text(RuntimeError("Server disconnected")) == (
        "Server disconnected"
    )


def test_walker_and_searcher_lines_take_ripgreps_two_shapes():
    # ripgrep 14.1.1: the walker names the path twice, the searcher once.
    assert walk_error_line("nope", FileNotFoundError("nope")) == (
        "rg: nope: IO error for operation on nope: "
        "No such file or directory (os error 2)"
    )
    assert open_error_line("locked", PermissionError("locked")) == (
        "rg: locked: Permission denied (os error 13)"
    )


def test_a_loop_line_names_the_link_then_the_ancestor_it_leads_to():
    # ripgrep 14.1.1's ignore crate, for a link -L follows back up the walk.
    assert loop_error_line("s/sub/up", "s") == (
        "rg: File system loop found: s/sub/up points to an ancestor s"
    )


@pytest.mark.parametrize(
    "path, crosses",
    [
        ("/data/s", False),
        ("/data/m", True),
        ("/ro/sub", True),
    ],
)
def test_one_file_system_keeps_the_walk_on_the_operands_mount(
    path: str, crosses: bool
):
    # A directory crosses by being a mount root, a link by leading onto
    # another mount: both are a different mount root than the operand's.
    roots = {"/data/m": "/data/m/", "/ro/sub": "/ro/"}
    assert (
        on_other_mount(lambda p: roots.get(p, "/data/"), "/data/", path)
        is crosses
    )


class _Tree:
    """Files by path on a mount at /db, and the ignore files a walk that
    began at ``start`` reads there.

    Args:
        files (dict[str, str]): file text by virtual path.
        start (str | None): the operand of the walk a run carries on.
    """

    def __init__(self, files: dict[str, str], start: str | None = None):
        self.files = files
        self.start = start
        self.listed: list[str] = []

    def scope_root(self, path: str) -> str:
        return "/db"

    def walk_root(self, path: str) -> str:
        return path if self.start is None else self.start

    async def read(self, path: str) -> bytes | None:
        body = self.files.get(path)
        return None if body is None else body.encode()

    async def names(self, dir_: str) -> frozenset[str]:
        self.listed.append(dir_)
        return frozenset(
            path[len(dir_) + 1 :].split("/")[0]
            for path in self.files
            if path.startswith(dir_ + "/")
        )

    async def readdir(self, path: str) -> list[str]:
        return [f"{path}/{name}" for name in sorted(await self.names(path))]

    async def stat(self, path: str) -> FileStat:
        return FileStat(
            name=path,
            type=FileType.FILE if path in self.files else FileType.DIRECTORY,
        )


def _sources(**flags) -> IgnoreSources:
    return parse_flags(FlagView(flags, spec=SPECS["rg"])).ignore_sources


@pytest.mark.asyncio
async def test_a_run_that_carries_on_a_walk_keeps_the_rules_it_came_through():
    files = {
        "/db/.ignore": "n.txt\n",
        "/db/team/.ignore": "/old/z.txt\n",
    }
    seen = {}
    for name, start, flags in (
        ("own", None, {}),
        ("own, no parents", None, {"no_ignore_parent": True}),
        ("carried on", "/db/team", {}),
        ("carried on, no parents", "/db/team", {"no_ignore_parent": True}),
    ):
        stack = await root_stack(
            "/db/team/old", _sources(**flags), _Tree(files, start)
        )
        seen[name] = [
            entry
            for entry in ("n.txt", "z.txt")
            if stack.verdict(f"/db/team/old/{entry}", False) is Verdict.IGNORE
        ]
    # A rule the walk came through matches by path and is no parent's.
    assert seen == {
        "own": ["n.txt", "z.txt"],
        "own, no parents": [],
        "carried on": ["n.txt", "z.txt"],
        "carried on, no parents": ["z.txt"],
    }


@pytest.mark.asyncio
async def test_a_walk_that_reads_no_ignore_file_lists_nothing_above_it():
    for start in (None, "/db"):
        tree = _Tree({"/db/.ignore": "*\n"}, start)
        await root_stack("/db/team/old", _sources(no_ignore=True), tree)
        assert tree.listed == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("start", "warnings"),
    [
        (
            None,
            [
                "rg: /db/.ignore: line 1: error parsing glob '[': "
                "unclosed character class; missing ']'"
            ],
        ),
        ("/db", []),
    ],
)
async def test_only_the_walk_that_starts_reports_a_bad_line_above(
    start, warnings
):
    tree = _Tree({"/db/.ignore": "[\n", "/db/team/a.txt": ""}, start)
    said: list[str] = []
    found = [
        h.virtual
        async for h in walk_haystacks(
            tree.readdir,
            tree.stat,
            "/db/team",
            "/db/team",
            "/",
            _walk(),
            False,
            said,
            ignore=(_sources(), tree),
        )
    ]
    assert (found, said) == (["/db/team/a.txt"], warnings)


@pytest.mark.asyncio
async def test_a_walk_over_many_rows_gives_the_loop_a_turn():
    tree = _Tree({f"/db/{n}.txt": "" for n in range(2 * YIELD_CALLS)})
    turns: list[int] = []
    asyncio.get_running_loop().call_soon(turns.append, 1)
    found = 0
    async for _ in walk_haystacks(
        tree.readdir, tree.stat, "/db", "/db", "/", _walk(), False, None
    ):
        found += 1
    assert (found, turns) == (2 * YIELD_CALLS, [1])


@pytest.mark.asyncio
async def test_a_walk_hands_a_whole_directory_over_unless_a_rule_drops_it():
    tree = _Tree(
        {
            "/db/.ignore": "skip/\n",
            "/db/keep/a.txt": "",
            "/db/skip/b.txt": "",
            "/db/split/c.txt": "",
        }
    )
    found = [
        (h.shown, h.stat.type if h.stat else None)
        async for h in walk_haystacks(
            tree.readdir,
            tree.stat,
            "/db",
            "db",
            "/",
            _walk(),
            False,
            None,
            ignore=(_sources(), tree),
            whole=lambda path: path != "/db/split",
        )
    ]
    assert found == [
        ("db/keep", FileType.DIRECTORY),
        ("db/split/c.txt", FileType.FILE),
    ]
    assert "/db/keep" not in tree.listed
