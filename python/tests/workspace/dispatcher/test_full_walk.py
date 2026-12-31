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

import dataclasses

import pytest

from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.policy.constants import ALL_COMMANDS
from mirage.types import (
    Limit,
    MountMode,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.fixtures.dispatched import LimitedRAM, ListedRAM
from tests.fixtures.dispatched_ops import (
    SearchedRAM,
    path_of,
    searched,
)


@pytest.mark.asyncio
async def test_a_scan_guard_counts_only_the_files_the_session_sees(
    secret_hidden,
):
    vfs = searched()
    with Workspace({"/ram/": vfs}) as ws:
        await ws.dispatch("before_full_walk", path_of("/ram/d"))
        assert vfs.counted == [1]


class TreeCountingRAM(RAMVFS):
    """A RAM mount with no walk guard that counts its tree reads."""

    walk_limit = -1

    def __init__(self) -> None:
        super().__init__()
        self.trees = 0

    async def read_tree(self, path):
        self.trees += 1
        return await super().read_tree(path)


@pytest.mark.asyncio
async def test_a_mount_with_no_scan_guard_is_not_counted():
    vfs = TreeCountingRAM()
    vfs._store.dirs.add("/d")
    with Workspace({"/ram/": vfs}) as ws:
        answer, _ = await ws.dispatch("before_full_walk", path_of("/ram/d"))
    assert (answer, vfs.trees) == (None, 0)


class LinedRAM(LimitedRAM):
    """The limited mount handing each file's matching lines over itself."""

    def __init__(self) -> None:
        super().__init__()
        self.asked: list[str] = []

    async def lines_containing(self, path, text, *, ignore_case):
        self.asked.append(path.virtual)
        data = await self.read(path)
        return b"".join(
            line
            for line in data.splitlines(keepends=True)
            if text.encode() in line
        )


def _limited(cls: type[RAMVFS], files: int) -> RAMVFS:
    vfs = cls()
    vfs._store.dirs.update({"/d", "/d/secret"})
    vfs._store.files["/d/secret/b.txt"] = b"b\n"
    for i in range(files - 1):
        vfs._store.files[f"/d/a{i}.txt"] = b"a\n"
    return vfs


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_search_past_the_walk_limit_stops_there(cls):
    with Workspace({"/ram/": _limited(cls, 3)}) as ws:
        out = await ws.shell("grep -r a /ram/d")
        assert (await out.stdout_str(), out.stderr, out.exit_code) == (
            "/ram/d/a0.txt:a\n/ram/d/a1.txt:a\n",
            b"grep: /ram/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            2,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
@pytest.mark.parametrize(
    "line, out, code",
    [
        ("find /ram/d", "/ram/d\n/ram/d/a0.txt\n/ram/d/a1.txt\n", 1),
        ("ls -R /ram/d", "/ram/d:\na0.txt\na1.txt\n", 1),
        (
            "tree /ram/d",
            "/ram/d\n|-- a0.txt\n`-- a1.txt\n\n1 directory, 2 files\n",
            2,
        ),
        (
            "du -a /ram/d",
            "4\t/ram/d/a0.txt\n4\t/ram/d/a1.txt\n12\t/ram/d\n",
            1,
        ),
    ],
)
async def test_a_listing_past_the_walk_limit_stops_there(cls, line, out, code):
    with Workspace({"/ram/": _limited(cls, 3)}) as ws:
        result = await ws.shell(line)
        name = line.split()[0]
        assert (
            await result.stdout_str(),
            result.stderr,
            result.exit_code,
        ) == (
            out,
            name.encode() + b": /ram/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            code,
        )


@pytest.mark.asyncio
async def test_a_listing_across_mounts_stops_at_each_mounts_limit():
    with Workspace(
        {"/a/": _limited(LimitedRAM, 3), "/b/": _limited(LimitedRAM, 3)}
    ) as ws:
        result = await ws.shell("ls -R /a/d /b/d")
        assert (
            await result.stdout_str(),
            result.stderr,
            result.exit_code,
        ) == (
            "/a/d:\na0.txt\na1.txt\n\n/b/d:\na0.txt\na1.txt\n",
            b"ls: /a/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n"
            b"ls: /b/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            1,
        )


GLOB_REFUSED = (
    "/ram/d/*: matches more than 2 files (walk_limit); narrow the path"
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, out, err",
    [
        (
            "cat /ram/d/*; echo $?",
            "126\n",
            f"cat: Argument list too long\ncat: {GLOB_REFUSED}\n",
        ),
        (
            "echo /ram/d/*; echo $?",
            "126\n",
            f"echo: Argument list too long\necho: {GLOB_REFUSED}\n",
        ),
        (
            "for f in /ram/d/*; do echo $f; done; echo after",
            "",
            f"bash: line 1: {GLOB_REFUSED}\n",
        ),
        ("cat /ram/d/a*", "a\na\n", ""),
        ("echo /ram/d/*/b.txt", "/ram/d/secret/b.txt\n", ""),
    ],
)
async def test_a_glob_past_the_walk_limit_is_refused(line, out, err):
    with Workspace({"/ram/": _limited(LimitedRAM, 3)}) as ws:
        result = await ws.shell(line)
        assert (await result.stdout_str(), await result.stderr_str()) == (
            out,
            err,
        )


@pytest.mark.asyncio
async def test_a_glob_counts_against_the_profiles_walk_limit():
    with Workspace({"/ram/": _limited(RAMVFS, 3)}) as ws:
        ws.create_session(
            "capped", profile={"command_limits": {"@all": {"walk_limit": 2}}}
        )
        result = await ws.shell("echo /ram/d/*; echo $?", session_id="capped")
        assert (await result.stdout_str(), await result.stderr_str()) == (
            "126\n",
            f"echo: Argument list too long\necho: {GLOB_REFUSED}\n",
        )


@pytest.mark.asyncio
async def test_a_named_file_counts_nothing_against_a_walk():
    vfs = LimitedRAM()
    vfs._store.dirs.add("/d")
    for i in range(2):
        vfs._store.files[f"/d/a{i}.txt"] = b"a\n"
    with Workspace({"/ram/": vfs}) as ws:
        out = await ws.shell("grep -r a /ram/d /ram/d/a0.txt")
        assert (
            await out.stdout_str(),
            await out.stderr_str(),
            out.exit_code,
        ) == ("/ram/d/a0.txt:a\n/ram/d/a1.txt:a\n/ram/d/a0.txt:a\n", "", 0)


@pytest.mark.asyncio
async def test_lines_a_search_hands_over_count_against_the_limit():
    vfs = LinedRAM()
    vfs._store.dirs.add("/d")
    for i in range(4):
        vfs._store.files[f"/d/f{i}.txt"] = b"hello\nother\n"
    with Workspace({"/ram/": vfs}) as ws:
        out = await ws.shell("grep -r hello /ram/d")
        assert (await out.stdout_str(), out.stderr, out.exit_code) == (
            "/ram/d/f0.txt:hello\n/ram/d/f1.txt:hello\n",
            b"grep: /ram/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            2,
        )
    assert vfs.asked == ["/ram/d/f0.txt", "/ram/d/f1.txt"]


def _capped(
    top: RAMVFS, remote: RAMVFS, mode: MountMode = MountMode.READ
) -> dict[str, tuple[RAMVFS, MountMode, dict[str, Limit]]]:
    """``top`` at ``/a`` with no walk cap and ``remote`` under it at
    ``/a/remote`` held to two files."""
    return {
        "/a/": (top, mode, {ALL_COMMANDS: Limit(walk_limit=-1)}),
        "/a/remote/": (remote, mode, {ALL_COMMANDS: Limit(walk_limit=2)}),
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("sort", ["path", "modified"])
async def test_a_planned_rg_counts_each_file_against_its_own_mount(sort):
    top, remote = RAMVFS(), RAMVFS()
    top._store.files["/t.txt"] = b"hello\n"
    for i in range(4):
        remote._store.files[f"/r{i}.txt"] = b"hello\n"
    with Workspace(_capped(top, remote)) as ws:
        out = await ws.shell(f"rg --sort {sort} -l hello /a")
        assert (
            sorted((await out.stdout_str()).splitlines()),
            out.stderr,
            out.exit_code,
        ) == (
            ["/a/remote/r0.txt", "/a/remote/r1.txt", "/a/t.txt"],
            b"rg: /a/remote: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            2,
        )


NESTED_REFUSED = (
    "/a/*/*.txt: matches more than 2 files (walk_limit); narrow the path"
)


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["cat", "echo"])
async def test_a_glob_counts_each_match_against_its_own_mount(command):
    top, remote = RAMVFS(), RAMVFS()
    top._store.dirs.add("/b")
    top._store.files["/b/t.txt"] = b"t\n"
    for i in range(3):
        remote._store.files[f"/r{i}.txt"] = b"r\n"
    with Workspace(_capped(top, remote)) as ws:
        out = await ws.shell(f"{command} /a/*/*.txt; echo $?")
        assert (await out.stdout_str(), await out.stderr_str()) == (
            "126\n",
            f"{command}: Argument list too long\n"
            f"{command}: {NESTED_REFUSED}\n",
        )


@pytest.mark.asyncio
async def test_a_glob_through_a_link_counts_against_the_target_mount():
    top, remote = RAMVFS(), RAMVFS()
    top._store.dirs.add("/data")
    for i in range(3):
        top._store.files[f"/data/t{i}.txt"] = b"t\n"
    with Workspace(
        _capped(top, remote, MountMode.WRITE), mode=MountMode.WRITE
    ) as ws:
        await ws.shell("ln -s /a/data /a/remote/link")
        out = await ws.shell("echo /a/*/*/*.txt; echo $?")
        assert (await out.stdout_str(), await out.stderr_str()) == (
            "/a/remote/link/t0.txt /a/remote/link/t1.txt"
            " /a/remote/link/t2.txt\n0\n",
            "",
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_copy_past_the_walk_limit_is_refused(cls):
    with Workspace({"/ram/": _limited(cls, 3)}, mode=MountMode.WRITE) as ws:
        out = await ws.shell("tar -cf /ram/d.tar /ram/d")
        assert (await out.stdout_str(), out.stderr, out.exit_code) == (
            "",
            b"tar: more than 2 files in scope (walk_limit); narrow the path\n",
            1,
        )


@pytest.mark.asyncio
async def test_a_full_walk_follows_the_commands_walk_limit():
    vfs = _limited(RAMVFS, 3)
    limits = {"rm": Limit(walk_limit=2)}
    with Workspace(
        {"/ram/": (vfs, MountMode.WRITE, limits)}, mode=MountMode.WRITE
    ) as ws:
        out = await ws.shell("rm -r /ram/d")
        assert (out.stderr, out.exit_code) == (
            b"rm: more than 2 files in scope (walk_limit); narrow the path\n",
            1,
        )
    assert len(vfs._store.files) == 3


@pytest.mark.asyncio
async def test_a_backend_walk_rule_is_asked_within_the_commands_limit():
    vfs = SearchedRAM()
    vfs._store.dirs.add("/d")
    for i in range(3):
        vfs._store.files[f"/d/a{i}.txt"] = b"a\n"
    limits = {"rm": Limit(walk_limit=2)}
    with Workspace(
        {"/ram/": (vfs, MountMode.WRITE, limits)}, mode=MountMode.WRITE
    ) as ws:
        refused = await ws.shell("rm -r /ram/d")
        assert (refused.stderr, vfs.counted) == (
            b"rm: more than 2 files in scope (walk_limit); narrow the path\n",
            [],
        )
        ran = await ws.shell("rm /ram/d/a0.txt && rm -r /ram/d")
        assert (ran.exit_code, vfs.counted) == (0, [2])


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "name, line, out",
    [
        ("tar", "cd /ram && tar -cf d.tar d; echo $?", "0\n"),
        ("find", "find /ram/d -type f | wc -l", "3\n"),
    ],
)
async def test_a_null_walk_limit_lifts_the_mounts(name, line, out):
    limits = {name: Limit(walk_limit=None)}
    with Workspace(
        {"/ram/": (_limited(LimitedRAM, 3), MountMode.WRITE, limits)},
        mode=MountMode.WRITE,
    ) as ws:
        result = await ws.shell(line)
        assert (await result.stdout_str(), await result.stderr_str()) == (
            out,
            "",
        )


@pytest.mark.asyncio
async def test_a_registered_command_walks_under_its_declared_limit():
    with Workspace({"/ram/": _limited(RAMVFS, 3)}) as ws:
        mount = ws.mount("/ram/")
        find = mount.resolve_command("find")
        mount.register_commands(
            [dataclasses.replace(find, limit=Limit(walk_limit=2))]
        )
        result = await ws.shell("find /ram/d")
        assert (
            await result.stdout_str(),
            result.stderr,
            result.exit_code,
        ) == (
            "/ram/d\n/ram/d/a0.txt\n/ram/d/a1.txt\n",
            b"find: /ram/d: stopped after 2 files (walk_limit); "
            b"narrow the path\n",
            1,
        )


async def _nested_chmod(client, paths, texts, ctx):
    assert ctx.shell is not None
    inner = await ctx.shell("chmod -R 700 /ram/d")
    return inner.stdout, inner


@pytest.mark.asyncio
async def test_a_command_a_registered_one_runs_keeps_none_of_its_limit():
    unbounded = Limit(walk_limit=-1)
    tree = CLI(
        spec=CommandSpec(name="outer"),
        handlers={"": CLIHandler(fn=_nested_chmod, limit=unbounded)},
    )
    with Workspace(
        {"/ram/": _limited(LimitedRAM, 3)}, mode=MountMode.WRITE
    ) as ws:
        ws.mount("/ram/").register_commands([tree])
        result = await ws.shell("outer")
        assert await result.stderr_str() == (
            "chmod: more than 2 files in scope (walk_limit); narrow the path\n"
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_copy_counts_no_file_a_nested_mount_covers(cls):
    vfs = cls()
    vfs._store.dirs.update({"/d", "/d/sub"})
    vfs._store.files["/d/x.txt"] = b"x\n"
    for i in range(3):
        vfs._store.files[f"/d/sub/c{i}.txt"] = b"c\n"
    with Workspace(
        {"/ram/": vfs, "/ram/d/sub/": RAMVFS()}, mode=MountMode.WRITE
    ) as ws:
        out = await ws.shell("tar -cf /ram/d.tar /ram/d; tar -tf /ram/d.tar")
        assert (await out.stdout_str(), out.exit_code) == (
            "ram/d/\nram/d/sub/\nram/d/x.txt\n",
            0,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_walk_within_the_walk_limit_runs(cls):
    with Workspace({"/ram/": _limited(cls, 2)}) as ws:
        out = await ws.shell("grep -rl a /ram/d")
        assert await out.stdout_str() == "/ram/d/a0.txt\n"
        assert out.exit_code == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("cls", [LimitedRAM, ListedRAM])
async def test_a_hidden_file_does_not_count_to_the_walk_limit(
    cls, secret_hidden
):
    vfs = _limited(cls, 3)
    with Workspace({"/ram/": vfs}) as ws:
        answer, _ = await ws.dispatch("before_full_walk", path_of("/ram/d"))
    assert answer is None


@pytest.mark.asyncio
async def test_a_listed_count_stops_one_file_past_the_limit():
    vfs = ListedRAM()
    for i in range(6):
        vfs._store.dirs.add(f"/d/s{i}")
        vfs._store.files[f"/d/s{i}/f.txt"] = b"f\n"
    vfs._store.dirs.add("/d")
    with Workspace({"/ram/": vfs}) as ws:
        with pytest.raises(ValueError, match="more than 2 files"):
            await ws.dispatch("before_full_walk", path_of("/ram/d"))
    assert len(vfs.listed) == 4
