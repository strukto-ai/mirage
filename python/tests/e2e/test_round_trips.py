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
import logging
import re
from collections.abc import AsyncIterator, Sequence
from typing import Any

import pytest

from mirage import MissingPathError, MountMode, Workspace
from mirage.types import (
    DirListing,
    FileEntry,
    FileRead,
    FileSearchQuery,
    FileStat,
    FileType,
    PathSpec,
)
from mirage.utils.key_prefix import child_spec, mounted_path
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import FileSearchControls, ReadDirOptions

AGENTS = [f"a{i:02}" for i in range(12)]
AUTOMATIONS = ("x0", "x1")
FOLDERS = 1 + len(AGENTS) * (2 + len(AUTOMATIONS))
# Six files of the same bytes, and those bytes' checksum.
CONFIGS = [f"/m/{agent}/automations/x0/config.json" for agent in AGENTS[:6]]
CONFIG_MD5 = "ba602d74887c36a622c822d5021e50e2"


class Rounds(RAMVFS):
    """A remote mount whose calls all wait for the ones asked beside them:
    ``rounds`` counts how many times the line waited for the mount."""

    local = False
    sole_writer = False
    concurrent_reads = 8
    index_ttl = 600

    def __init__(self) -> None:
        super().__init__()
        store = self._store
        for agent in AGENTS:
            store.dirs.update((f"/{agent}", f"/{agent}/automations"))
            store.files[f"/{agent}/AGENT.md"] = f"agent {agent}\n".encode()
            for name in AUTOMATIONS:
                folder = f"/{agent}/automations/{name}"
                store.dirs.add(folder)
                store.files[f"{folder}/config.json"] = b'{"on": true}\n'
                store.files[f"{folder}/prompt.md"] = (
                    f"needle {agent} {name}\n".encode()
                )
        self.calls: list[str] = []
        self.rounds = 0
        self._waiting: list[asyncio.Future[None]] = []
        self._round: asyncio.Task[None] | None = None

    async def _answer(self) -> None:
        # The line has asked for all it can once no call joins for a while.
        # A timer waits out the ones a long command gives its turn up with.
        while True:
            asked = len(self._waiting)
            for _ in range(60):
                await asyncio.sleep(0.00001)
            if len(self._waiting) == asked:
                break
        self.rounds += 1
        self._round = None
        waiting, self._waiting = self._waiting, []
        for call in waiting:
            if not call.done():
                call.set_result(None)

    async def _trip(self, name: str, *paths: PathSpec) -> None:
        self.calls.append(
            f"{name} {' '.join(path.virtual.rstrip('/') for path in paths)}"
        )
        call = asyncio.get_running_loop().create_future()
        self._waiting.append(call)
        if self._round is None:
            self._round = asyncio.create_task(self._answer())
        await call

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        await self._trip("readdir", path)
        return await super().readdir(path)

    async def stat(self, path: PathSpec) -> FileStat:
        await self._trip("stat", path)
        return await super().stat(path)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        await self._trip("read", path)
        return await super().read(path, offset, size)


class Listed(Rounds):
    """The same mount, answering no whole tree."""

    read_tree = None


class Leveled(Listed):
    """The same mount, listing as many levels below a folder as the line
    goes on to read."""

    async def readdir(
        self, path: PathSpec, *, options: ReadDirOptions = ReadDirOptions()
    ) -> DirListing:
        await self._trip(f"readdir:{options.remaining_depth}", path)
        listed = {"": await RAMVFS.readdir(self, path)}
        level = [""]
        for _ in range(1, min(options.remaining_depth, 9)):
            level = [
                f"{folder}/{row.name}".lstrip("/")
                for folder in level
                for row in listed[folder]
                if row.type is FileType.DIRECTORY
            ]
            for folder in level:
                listed[folder] = await RAMVFS.readdir(
                    self, child_spec(path, folder)
                )
        return DirListing(listed.pop(""), seeds=listed)


class Trees(Rounds):
    async def read_tree(self, path: PathSpec) -> list[FileEntry]:
        await self._trip("read_tree", path)
        return await super().read_tree(path)


async def ran(vfs: Rounds, line: str, cwd: str = "/") -> tuple[int, str, str]:
    with Workspace({"/m": (vfs, MountMode.READ)}) as ws:
        out = await ws.shell(f"cd {cwd} && {line}")
        return out.exit_code, await out.stdout_str(), await out.stderr_str()


async def plain(line: str, cwd: str = "/") -> tuple[int, str, str]:
    """What the line prints over the same files in memory."""
    ram = RAMVFS()
    ram._store.dirs |= Rounds()._store.dirs
    ram._store.files.update(Rounds()._store.files)
    with Workspace({"/m": (ram, MountMode.READ)}) as ws:
        out = await ws.shell(f"cd {cwd} && {line}")
        return out.exit_code, await out.stdout_str(), await out.stderr_str()


class Searched(Trees):
    """The same mount with an index that covers it."""

    search_covers_tree = True

    def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> AsyncIterator[FileEntry] | None:
        return self._hits(scope, query) if query.texts else None

    async def _hits(
        self, scope: PathSpec, query: FileSearchQuery
    ) -> AsyncIterator[FileEntry]:
        await self._trip("search_files", scope)
        base = scope.vfs_path.strip("/")
        for key, data in sorted(self._store.files.items()):
            if key.strip("/").startswith(f"{base}/" if base else "") and any(
                text.encode() in data for text in query.texts
            ):
                row = FileStat(
                    name=key.rpartition("/")[2],
                    type=FileType.FILE,
                    size=len(data),
                )
                yield FileEntry(mounted_path(scope, key), row, data)


# How many times each line waits for the mount, and how many calls that
# takes: on a mount that lists a folder at a time, on one that answers a
# whole tree, and on one whose index covers it too. A walk in another order
# than its names' (``-r``) asks for each folder as it opens it. What is named
# as a file is asks for nothing below it.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "cwd", "listed", "trees", "searched"),
    [
        ("find /m", "/", (8, 50), (1, 2), (1, 2)),
        ("find /m -maxdepth 2", "/", (3, 14), (3, 14), (3, 14)),
        ("tree /m", "/", (8, 50), (1, 2), (1, 2)),
        ("tree -L 2 /m", "/", (3, 14), (3, 14), (3, 14)),
        ("tree -L 2 -r /m", "/", (14, 14), (14, 14), (14, 14)),
        ("du -s /m", "/", (8, 50), (1, 2), (1, 2)),
        ("ls -R /m", "/", (8, 49), (1, 1), (1, 1)),
        ("ls -Rr /m", "/", (49, 49), (1, 1), (1, 1)),
        ("ls -R /m/a00 /m/a01", "/", (4, 8), (1, 2), (1, 2)),
        ("tree /m/a00 /m/a01", "/", (4, 10), (2, 4), (2, 4)),
        ("tree -L 1 /m/a00 /m/a01 /m/a02", "/", (2, 6), (2, 6), (2, 6)),
        ("find /m -name x0 -prune -o -print", "/", (7, 38), (7, 38), (7, 38)),
        ("find . -name x0 -prune -o -print", "/m", (8, 39), (8, 39), (8, 39)),
        ("find /m -name prompt.md -print0", "/", (8, 50), (1, 2), (1, 2)),
        ("find /m -name prompt.md -quit", "/", (5, 5), (3, 3), (3, 3)),
        ("find /m/* -name prompt.md", "/", (8, 49), (5, 13), (5, 13)),
        ("du -s /m/*", "/", (8, 49), (4, 13), (4, 13)),
        (
            "cat /m/*/automations/x0/config.json",
            "/",
            (6, 25),
            (6, 25),
            (6, 25),
        ),
        ("ls /m/*/automations/x0/config.json", "/", (5, 25), (5, 25), (5, 25)),
        ("sort /m/*/AGENT.md", "/", (5, 25), (5, 25), (5, 25)),
        ("du /m/a00/AGENT.md", "/", (1, 1), (1, 1), (1, 1)),
        ("tree /m/a00/AGENT.md", "/", (1, 1), (1, 1), (1, 1)),
        ("find /m/a00/AGENT.md -size +0", "/", (1, 1), (1, 1), (1, 1)),
        ("tar -cf - /m/a00/AGENT.md | wc -c", "/", (2, 2), (2, 2), (2, 2)),
        ("ls /m/a00/AGENT.md", "/", (2, 2), (2, 2), (2, 2)),
        ("ls -l /m/a00/AGENT.md", "/", (2, 2), (2, 2), (2, 2)),
        ("ls -la /m/a00/AGENT.md", "/", (1, 3), (1, 3), (1, 3)),
        ("ls -la /m/a00/automations", "/", (1, 3), (1, 3), (1, 3)),
        ("ls -la /m/nope", "/", (1, 3), (1, 3), (1, 3)),
        ("ls -l /m/a00/*", "/", (2, 2), (2, 2), (2, 2)),
        ("ls /m/a00/automations/x0/*", "/", (1, 1), (1, 1), (1, 1)),
        (
            "nl /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md",
            "/",
            (4, 6),
            (4, 6),
            (4, 6),
        ),
        (
            "cut -c1-3 /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md",
            "/",
            (2, 6),
            (2, 6),
            (2, 6),
        ),
        (
            "sed s/agent/x/ /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md",
            "/",
            (1, 3),
            (1, 3),
            (1, 3),
        ),
        (
            "awk '{print $2}' /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md",
            "/",
            (1, 3),
            (1, 3),
            (1, 3),
        ),
        (
            "paste /m/a00/AGENT.md /m/a01/AGENT.md /m/a02/AGENT.md",
            "/",
            (1, 3),
            (1, 3),
            (1, 3),
        ),
        ("diff /m/a00/AGENT.md /m/a01/AGENT.md", "/", (2, 4), (2, 4), (2, 4)),
        ("comm /m/a00/AGENT.md /m/a01/AGENT.md", "/", (1, 2), (1, 2), (1, 2)),
        ("grep -r needle /m", "/", (40, 110), (10, 62), (2, 2)),
        ("rg -l needle /m/a00 /m/a01 /m/a02", "/", (20, 31), (8, 22), (2, 7)),
        ("rg -l needle /m/*/automations", "/", (53, 109), (29, 85), (7, 37)),
        ("rg -c needle /m/a00", "/", (8, 11), (4, 8), (2, 3)),
        ("grep -rl agent /m", "/", (40, 110), (10, 62), (2, 2)),
        (
            "nl /m/a00/AGENT.md /m/a01/AGENT.md | head -n 1",
            "/",
            (4, 4),
            (4, 4),
            (4, 4),
        ),
        ("ls -R /m | head -n 3", "/", (8, 49), (1, 1), (1, 1)),
        ("rg -l needle", "/m", (41, 111), (11, 63), (3, 3)),
        ("rg -l absent", "/m", (41, 111), (11, 63), (4, 4)),
        ("rg needle", "/m/a03/automations", (7, 11), (5, 9), (3, 5)),
        (
            "printf '"
            + "".join(f"{CONFIG_MD5}  {name}\\n" for name in CONFIGS)
            + "' | md5sum -c",
            "/",
            (3, 12),
            (3, 12),
            (3, 12),
        ),
        *(
            (
                f"printf '{'\\0'.join(CONFIGS)}' | {command} --files0-from=-",
                "/",
                waited,
                waited,
                waited,
            )
            for command, waited in (
                ("wc", (8, 12)),
                ("wc -c", (2, 12)),
                ("sort", (1, 6)),
            )
        ),
    ],
)
async def test_a_line_waits_for_its_mount_no_more_than_it_must(
    line, cwd, listed, trees, searched
):
    expected = await plain(line, cwd)
    waited = []
    for kind in (Listed, Trees, Searched):
        vfs = kind()
        assert await ran(vfs, line, cwd) == expected
        waited.append((vfs.rounds, len(vfs.calls)))
    assert waited == [listed, trees, searched]


# A listing says how many levels the line reads from there, so a mount that
# lists them together is asked once for a glob and for what the command lists
# below its matches.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "cwd", "waited"),
    [
        ("cat /m/*/automations/x0/config.json", "/", (4, 13)),
        ("ls /m/*/automations/x0/config.json", "/", (1, 1)),
        ("ls -d /m/*/*", "/", (1, 1)),
        ("ls /m/*", "/", (1, 1)),
        ("find /m/* -name prompt.md", "/", (8, 49)),
        ("find /m -maxdepth 2", "/", (1, 2)),
        ("du -s /m/*", "/", (8, 49)),
        ("rg -l needle /m/*/automations", "/", (49, 85)),
        ("sort /m/*/AGENT.md", "/", (3, 13)),
        ("for f in */automations/*; do echo $f; done", "/m", (2, 2)),
    ],
)
async def test_a_mount_that_lists_several_levels_is_asked_once_for_them(
    line, cwd, waited
):
    vfs = Leveled()
    assert await ran(vfs, line, cwd) == await plain(line, cwd)
    assert (vfs.rounds, len(vfs.calls)) == waited


# A copy or an archive knows every file it reads once its walk is done, so
# they are read together whatever folder each is in. ``-n`` may leave some
# at the source, so it reads each as it comes to it.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "listed", "trees"),
    [
        ("cp -r /m/a00 /out", (6, 10), (3, 7)),
        ("cp -rn /m/a00 /out", (10, 10), (6, 7)),
        (
            "cp /m/a00/AGENT.md /m/a00/automations/x0/prompt.md"
            " /m/a01/automations/x1/config.json /tmp",
            (2, 6),
            (2, 6),
        ),
        ("mv /m/a00 /out", (6, 10), (3, 7)),
        ("tar -cf /out.tar /m/a00", (5, 10), (2, 7)),
        ("tar -cf /out.tar --exclude=prompt.md /m/a00", (5, 8), (2, 5)),
        ("zip -qr /out.zip /m/a00", (5, 10), (2, 7)),
        ("cp -r /m/a00 /m/a01 /m/a02 /m/a03 /tmp", (13, 40), (7, 28)),
        ("tar -cf /out.tar /m/a00 /m/a01 /m/a02 /m/a03", (7, 40), (6, 28)),
        ("zip -qr /out.zip /m/a00 /m/a01 /m/a02 /m/a03", (7, 40), (6, 28)),
    ],
)
async def test_a_copy_reads_its_files_together(line, listed, trees):
    made = []
    waited = []
    for vfs in (RAMVFS(), Listed(), Trees()):
        if not isinstance(vfs, Rounds):
            vfs._store.dirs |= Rounds()._store.dirs
            vfs._store.files.update(Rounds()._store.files)
        root = RAMVFS()
        with Workspace(
            {"/": (root, MountMode.WRITE), "/m": (vfs, MountMode.WRITE)}
        ) as ws:
            out = await ws.shell(f"mkdir -p /tmp && {line}")
            assert out.exit_code == 0, await out.stderr_str()
            if isinstance(vfs, Rounds):
                waited.append((vfs.rounds, len(vfs.calls)))
            unpacked = await ws.shell(
                "mkdir /x && cd /x && for f in /out.*; do case $f in"
                " *.tar) tar -xf $f ;; *.zip) unzip -q $f ;; esac; done"
            )
            assert unpacked.exit_code == 0, await unpacked.stderr_str()
        made.append(
            {
                name: data
                for name, data in root._store.files.items()
                if not name.startswith("/out.")
            }
        )
    assert made[0] and made[0] == made[1] == made[2]
    assert waited == [listed, trees]


class Refused(Listed):
    """The same mount, which lets no whole walk of a00 run and never lists
    a01."""

    async def before_full_walk(self, path: PathSpec, **options: Any) -> None:
        if path.virtual == "/m/a00":
            raise ValueError("not that one")

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        if path.virtual.startswith("/m/a01"):
            self.calls.append("readdir /m/a01")
            await asyncio.Event().wait()
        return await super().readdir(path)


@pytest.mark.asyncio
async def test_a_refused_copy_does_not_wait_for_the_folders_ahead():
    vfs = Refused()
    code, _, said = await asyncio.wait_for(
        ran(vfs, "cp -r /m/a00 /m/a01 /"), 10
    )
    assert (code, said) == (1, "cp: not that one\n")
    assert "readdir /m/a01" not in vfs.calls


# A folder the line copies into before it comes to it is copied with what the
# copy left there, so it is not walked ahead of that.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "exit_code", "holds"),
    [
        (
            "cp -r /m/a00 /m/a01 /m/a01",
            1,
            "/m/a01/a01/a00/automations/x0/prompt.md",
        ),
        (
            "mkdir -p /out/a00 && ln -s /m/a01 /out/a00/automations"
            " && cp -r /m/a00 /m/a01 /out",
            0,
            "/out/a01/x0/prompt.md",
        ),
    ],
    ids=["inside-it", "through-a-link"],
)
@pytest.mark.parametrize("kind", [Listed, Trees])
async def test_a_copy_takes_what_the_line_put_into_a_later_source(
    line, exit_code, holds, kind
):
    with Workspace(
        {"/": (RAMVFS(), MountMode.WRITE), "/m": (kind(), MountMode.WRITE)}
    ) as ws:
        out = await ws.shell(line)
        assert out.exit_code == exit_code, await out.stderr_str()
        copied = await ws.shell(f"cat {holds}")
        assert await copied.stdout_str() == "needle a00 x0\n"


# A source that is the destination itself, or one its own mount renames, is
# not among the files the line copies.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "exit_code"),
    [
        ("cp /a/a01/automations/x0/prompt.md /b/a00/AGENT.md /b/a00", 1),
        ("mv /a/a01/automations/x0/prompt.md /b/a01/AGENT.md /b/a00", 0),
    ],
)
async def test_a_file_that_stays_on_its_mount_is_not_read(line, exit_code):
    if line.startswith("mv"):
        line = f"rm /b/a00/AGENT.md && {line}"
    source, target = Rounds(), Rounds()
    with Workspace(
        {"/a": (source, MountMode.WRITE), "/b": (target, MountMode.WRITE)}
    ) as ws:
        out = await ws.shell(line)
        assert out.exit_code == exit_code, await out.stderr_str()
    assert "read /a/a01/automations/x0/prompt.md" in source.calls
    assert not [call for call in target.calls if call.startswith("read ")]


@pytest.mark.asyncio
async def test_an_excluded_operand_is_not_read():
    kept = [f"{agent}/automations/x0/config.json" for agent in AGENTS[:3]]
    line = (
        f"tar -cf - --exclude=AGENT.md {kept[0]} a00/AGENT.md"
        f" {kept[1]} {kept[2]} | tar -t"
    )
    vfs = Rounds()
    assert await ran(vfs, line, "/m") == await plain(line, "/m")
    assert [c for c in vfs.calls if c.startswith("read ")] == [
        f"read /m/{name}" for name in kept
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [Listed, Trees])
async def test_a_pruned_start_point_is_not_listed(kind):
    line = "find /m/a00 /m/a01 /m/a02 -name a01 -prune -o -print"
    vfs = kind()
    assert await ran(vfs, line) == await plain(line)
    assert any(call.endswith(" /m/a02") for call in vfs.calls)
    assert [c for c in vfs.calls if "/m/a01" in c] == ["stat /m/a01"]


class Limited(Rounds):
    """The same mount, whose walks stop after five entries."""

    walk_limit = 5

    def __init__(self) -> None:
        super().__init__()
        self.limits: list[int | None] = []

    async def read_tree(
        self, path: PathSpec, limit: int | None = None
    ) -> dict[str, FileStat] | None:
        self.limits.append(limit)
        await self._trip("read_tree", path)
        return await super().read_tree(path, limit)


@pytest.mark.asyncio
async def test_a_walk_that_prunes_asks_for_a_level_at_a_time():
    # What lies below a folder it passes over is none of its business.
    vfs = Leveled()
    line = "find /m -maxdepth 3 -name x0 -prune -o -print"
    assert await ran(vfs, line) == await plain(line)
    listed = [call for call in vfs.calls if call.startswith("readdir")]
    assert listed[0] == "readdir:1 /m"
    assert all(call.startswith("readdir:1 ") for call in listed)


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["du -s", "ls -R", "tree", "find"])
async def test_a_limited_walk_asks_for_no_more_ahead_of_itself(command):
    vfs = Limited()
    _, _, stderr = await ran(vfs, f"{command} /m/a00 /m/a01 /m/a02")
    assert "stopped after 5 files" in stderr
    assert vfs.limits
    assert max(limit or 1_000_000 for limit in vfs.limits) <= 6


@pytest.mark.asyncio
async def test_a_walk_asks_for_each_folder_once():
    for line in ("find /m", "tree /m", "du -s /m", "ls -R /m", "rg x /m"):
        vfs = Listed()
        await ran(vfs, line)
        listings = [c for c in vfs.calls if c.startswith("readdir ")]
        assert len(set(listings)) == len(listings) == FOLDERS, line


@pytest.mark.asyncio
@pytest.mark.parametrize("line", ["grep -rl needle /m", "rg -l needle /m"])
async def test_listing_ahead_leaves_a_folders_files_read_together(line):
    vfs = Listed()
    vfs._store.dirs.clear()
    vfs._store.files.clear()
    vfs._store.dirs.add("/")
    for folder in (f"/f{i:02}" for i in range(40)):
        vfs._store.dirs.add(folder)
        for name in range(20):
            vfs._store.files[f"{folder}/{name:02}.md"] = b"needle\n"
    code, stdout, _ = await ran(vfs, line)
    assert (code, stdout.count("\n")) == (0, 800)
    assert (vfs.rounds, len(vfs.calls)) == (123, 842)


# A line that needs no more of a file ends its read, but for one that may be a
# pipe, whose writer would meet a closed reader.
@pytest.mark.asyncio
@pytest.mark.parametrize("named_pipes", [False, True])
@pytest.mark.parametrize(
    ("line", "asks"),
    [
        ("sed 1q /m/a00/AGENT.md /m/a01/AGENT.md", False),
        ("awk '{print; exit}' /m/a00/AGENT.md /m/a01/AGENT.md", False),
        ("sed -n 2p /m/a00/AGENT.md", True),
    ],
)
async def test_a_line_that_stops_early_reads_no_further(
    line, asks, named_pipes
):
    vfs = Rounds()
    vfs.named_pipes = named_pipes
    vfs._store.files["/a00/AGENT.md"] = b"agent a00\n" * 300_000
    assert await ran(vfs, line) == (0, "agent a00\n", "")
    assert vfs.calls == ["read /m/a00/AGENT.md"] + (
        ["stat /m/a00/AGENT.md"] if asks and named_pipes else []
    )


# The listing that matched a glob holds its files' rows, so none is asked for.
@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["ls -l", "wc -c", "stat", "du -ab"])
@pytest.mark.parametrize("batched", [False, True])
async def test_a_file_the_line_listed_is_not_asked_for_again(command, batched):
    vfs = Batched() if batched else Rounds()
    line = f"{command} /m/a00/automations/x0/*"
    assert (await ran(vfs, line))[0] == 0
    assert vfs.calls == ["readdir /m/a00/automations/x0"]


class Broken(Listed):
    """The same mount, whose own fault ends the listing of one folder."""

    def __init__(self) -> None:
        super().__init__()
        self.open = 0

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        self.open += 1
        try:
            rows = await super().readdir(path)
        finally:
            self.open -= 1
        if path.virtual.rstrip("/") == "/m/a00":
            raise RuntimeError("broken")
        return rows


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "stderr"),
    [
        ("ls -R /m", "ls: broken\n"),
        ("ls -R /m/a00", "ls: broken\n"),
        ("tree /m", "tree: broken\n"),
        ("tree /m/a00", "tree: broken\n"),
    ],
)
async def test_a_mount_that_breaks_leaves_no_listing_running(line, stderr):
    vfs = Broken()
    with Workspace({"/m": (vfs, MountMode.READ)}) as ws:
        out = await ws.shell(line)
        assert (out.exit_code, await out.stderr_str()) == (1, stderr)
        assert vfs.open == 0


class Batched(Rounds):
    """The same mount, reading the files a line names in one call."""

    async def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
    ) -> AsyncIterator[FileRead]:
        await self._trip("read_many", *paths)
        for path in paths:
            data = self._store.files[f"/{path.vfs_path.strip('/')}"]
            row = FileStat(
                name=path.virtual.rpartition("/")[2],
                type=FileType.FILE,
                size=len(data),
            )
            yield FileRead(path, data, row)


class Reported(Trees):
    """The same mount, whose batch says which operands are not there."""

    async def read_many(
        self,
        paths: Sequence[PathSpec],
        *,
        first_lines: int | None = None,
        last_lines: int | None = None,
    ) -> AsyncIterator[FileRead | MissingPathError]:
        await self._trip("read_many", *paths)
        for path in paths:
            if path.virtual == "/m/gone":
                yield MissingPathError(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["ls -R /m/a00 /m/gone /m/a01", "ls -R /m/gone /m/a00"]
)
async def test_a_missing_operand_leaves_the_others_listed(line):
    vfs = Reported()
    expected = await plain(line)
    assert expected[0] == 2 and "/m/a00/automations/x1:" in expected[1]
    assert await ran(vfs, line) == expected
    assert vfs.calls[0].startswith("read_many ")


@pytest.mark.asyncio
async def test_a_search_leaves_out_a_folder_nested_past_the_stack():
    vfs = Trees()
    folder = "/deep"
    for _ in range(1100):
        vfs._store.dirs.add(folder)
        folder += "/d"
    vfs._store.dirs.add(folder)
    vfs._store.files[f"{folder}/prompt.md"] = b"needle\n"
    line = "grep -rl --exclude-dir=deep 'needle a00 x0' /m"
    assert await ran(vfs, line) == (0, "/m/a00/automations/x0/prompt.md\n", "")


# How many batches and single reads each line makes: none before its options
# hold, nor of a file it may leave alone. Into a pipe its reader may close,
# the first file is read on its own and the next ahead of it.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("line", "batches", "reads"),
    [
        ("expand -t 0 A B", 0, 0),
        ("unexpand --tabs=0 A B", 0, 0),
        ("nl -w abc A B", 0, 0),
        ("sort --files0-from=/m/list A B", 0, 0),
        ("sed 'k;;(' A B", 0, 0),
        ("comm A B C", 0, 0),
        ("awk '{' A B", 0, 0),
        ("diff A A", 0, 0),
        ("awk 'NR==1 {ARGV[2]=\"\"} {print}' A B", 0, 1),
        ("awk '{print}' A ARGC=2 B", 0, 1),
        ("comm A B | head -n 1", 1, 1),
        ("paste -s A B | head -n 1", 1, 1),
        ("comm A B", 1, 0),
        ("diff A B", 1, 0),
        ("nl A B", 1, 0),
        ("sort A B", 1, 0),
    ],
)
async def test_a_line_reads_its_files_together_once_it_looks_at_one(
    line, batches, reads
):
    for name, agent in zip("ABC", AGENTS, strict=False):
        line = re.sub(rf"\b{name}\b", f"/m/{agent}/AGENT.md", line)
    vfs = Batched()
    assert await ran(vfs, line) == await plain(line)
    kinds = [call.split()[0] for call in vfs.calls]
    assert (kinds.count("read_many"), kinds.count("read")) == (batches, reads)


class Unanswered(Batched):
    """The same mount, whose batches fail."""

    async def _trip(self, name: str, *paths: PathSpec) -> None:
        await super()._trip(name, *paths)
        if name == "read_many":
            raise RuntimeError("no answer")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command", ["comm", "diff", "paste", "sort", "awk '{print}'"]
)
async def test_a_failed_batch_leaves_each_file_to_its_own_read(
    command, caplog
):
    line = f"{command} /m/a00/AGENT.md /m/a01/AGENT.md"
    vfs = Unanswered()
    with caplog.at_level(logging.DEBUG, logger="mirage"):
        assert await ran(vfs, line) == await plain(line)
    failed = [r for r in caplog.records if "no answer" in r.getMessage()]
    assert {r.levelno for r in failed} == {logging.DEBUG}
    kinds = [call.split()[0] for call in vfs.calls]
    assert kinds.count("read") == 2


# Another mount has its own limits, and may be slower: nothing of it is asked
# for before the walk comes to it.
@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [Listed, Trees])
async def test_a_tree_reads_ahead_on_the_mount_it_is_on(kind):
    near, far = kind(), kind()
    far.calls = near.calls
    with Workspace(
        {"/near": (near, MountMode.READ), "/far": (far, MountMode.READ)}
    ) as ws:
        out = await ws.shell("tree /near/a00 /near/a01 /far/a02 /far/a03")
        assert out.exit_code == 0
    asked = [call.split()[1].split("/")[1] for call in near.calls]
    assert asked == sorted(asked, reverse=True)
    assert set(asked) == {"near", "far"}


class NoCopy(Rounds):
    """The same mount, copying nothing by itself."""

    copy = None


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [Rounds, NoCopy])
async def test_a_copy_reads_ahead_only_what_no_mount_copies(kind):
    near, far = Rounds(), kind()
    far._store.dirs.add("/to")
    with Workspace(
        {"/near": (near, MountMode.WRITE), "/far": (far, MountMode.WRITE)}
    ) as ws:
        out = await ws.shell(
            "cp /near/a00/AGENT.md /far/a01/automations/x0/config.json"
            " /far/a01/automations/x0/prompt.md /far/to"
        )
        assert out.exit_code == 0
    assert "read /near/a00/AGENT.md" in near.calls
    ahead = [
        "read /far/a01/automations/x0/config.json",
        "read /far/a01/automations/x0/prompt.md",
    ]
    reads = [i for i, call in enumerate(far.calls) if call.startswith("read ")]
    assert [far.calls[i] for i in reads] == ([] if kind is Rounds else ahead)
    # Side by side, before the first copy is made.
    assert kind is Rounds or reads[1] == reads[0] + 1


# --ignore-file's rules are in hand before the walk, so a file they leave out
# is not fetched. One an .ignore below brings back is still searched.
@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [Rounds, Trees])
@pytest.mark.parametrize("back", [False, True])
async def test_a_search_fetches_no_file_its_ignore_file_names(kind, back):
    vfs, rules = kind(), RAMVFS()
    rules._store.files["/skip"] = b"prompt.md\n"
    if back:
        vfs._store.files["/a03/.ignore"] = b"!prompt.md\n"
    with Workspace(
        {"/m": (vfs, MountMode.READ), "/rules": (rules, MountMode.READ)}
    ) as ws:
        out = await ws.shell(
            "rg -l --sort path --ignore-file /rules/skip needle /m"
        )
        found = (await out.stdout_str()).splitlines()
    kept = [f"/m/a03/automations/x{i}/prompt.md" for i in (0, 1)]
    assert found == (kept if back else [])
    assert {call for call in vfs.calls if call.endswith("/prompt.md")} == {
        f"read {path}" for path in found
    }
