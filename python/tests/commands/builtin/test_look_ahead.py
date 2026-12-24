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
import dataclasses
import json
import re
from collections import Counter
from collections.abc import Sequence
from pathlib import Path

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.commands.builtin.generic import grep, rg
from mirage.commands.builtin.look_ahead import NextReads, look_ahead
from mirage.types import FileEntry, FileStat, FileType, MountMode, PathSpec
from mirage.utils.key_prefix import mounted_path
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher import search_batch

# Every search below runs with read ahead on and off, here and in TypeScript.
CASES = json.loads(
    (
        Path(__file__).parents[4] / "integ/fixtures/search/read_ahead.json"
    ).read_text()
)
WIDTH = 8
# The rows of a page, where the index answers a page at a time.
PAGE_ROWS = 3
# --stats and --json print how long the search took.
ELAPSED = re.compile(rb'\d+\.\d+ seconds|"elapsed(_total)?":\{[^}]*\}')


@pytest.fixture(autouse=True)
def few_rows_a_page(monkeypatch):
    """A few files reach the later pages of an index's answer."""
    monkeypatch.setattr(search_batch, "WALK_ROWS", PAGE_ROWS)


class RecordingStore(RAMVFS):
    """A remote store with an index, which counts its reads.

    Args:
        covers (bool): whether a file the answer leaves out needs no read.
        ordered (bool): whether the index answers in the order of a walk, so
            a page at a time.
        cached (bool): whether a read cache keeps what is read.
        search_limit (int | None): how many hits a walk reads.
        walk_limit (int): how many other files a walk reads.
        links (bool): whether the workspace links into the mount.
        sized (bool): whether a listing, and the answer, give sizes.
        read_before (Sequence[str]): files the read cache holds already.
    """

    local = False
    concurrent_reads = WIDTH

    def __init__(
        self,
        covers: bool,
        ordered: bool = False,
        cached: bool = False,
        search_limit: int | None = None,
        walk_limit: int = -1,
        links: bool = False,
        sized: bool = True,
        read_before: Sequence[str] = (),
    ) -> None:
        super().__init__()
        self.search_covers_tree = covers
        self.search_in_walk_order = ordered
        self.caches_reads = cached
        self.search_limit = search_limit
        self.walk_limit = walk_limit
        self.links = links
        self.sized = sized
        self.sizes_always_known = sized
        self.read_before = read_before
        self.reads: Counter[str] = Counter()
        self.running = 0
        self.peak = 0
        for path, file in CASES["files"].items():
            folder = path.rpartition("/")[0]
            while folder:
                self._store.dirs.add(folder)
                folder = folder.rpartition("/")[0]
            self._store.files[path] = file["text"].encode()
            self._store.modified[path] = file["modified"]

    def _row(self, row: FileStat) -> FileStat:
        if self.sized or row.type is not FileType.FILE:
            return row
        return dataclasses.replace(row, size=None)

    async def stat(self, path):
        return self._row(await super().stat(path))

    async def readdir(self, path):
        return [self._row(row) for row in await super().readdir(path)]

    async def read_tree(self, path, limit=None):
        rows = await super().read_tree(path, limit)
        return {key: self._row(row) for key, row in rows.items()}

    async def read(self, path, offset=0, size=None):
        self.reads[path.vfs_path] += 1
        self.running += 1
        self.peak = max(self.peak, self.running)
        try:
            # Reads sent together are all under way before the first one ends.
            for _ in range(WIDTH):
                await asyncio.sleep(0)
            return await super().read(path, offset, size)
        finally:
            self.running -= 1

    async def search_files(self, scope, query, *, controls):
        return self._hits(scope, query) if query.texts else None

    async def _hits(self, scope, query):
        below = f"/{scope.vfs_path}/" if scope.vfs_path else "/"
        ordered = self.search_in_walk_order
        for folder in [] if ordered else sorted(self._store.dirs):
            if folder.startswith(below) and folder != below:
                yield FileEntry(
                    path=mounted_path(scope, folder),
                    stat=FileStat(
                        name=folder.rpartition("/")[2],
                        type=FileType.DIRECTORY,
                    ),
                )
        files = list(self._store.files.items())
        if ordered:
            files.sort(key=lambda file: file[0].split("/"))
        for key, data in files:
            held = data.lower() if query.ignore_case else data
            texts = [
                text.lower() if query.ignore_case else text
                for text in query.texts
            ]
            # An answer in place of the walk names the ignore files too.
            ignores = self.search_covers_tree and key.endswith("/.ignore")
            if key.startswith(below) and (
                ignores or any(text.encode() in held for text in texts)
            ):
                yield FileEntry(
                    path=mounted_path(scope, key),
                    stat=FileStat(
                        name=key.rpartition("/")[2],
                        type=FileType.FILE,
                        size=len(data) if self.sized else None,
                        modified=self._store.modified.get(key),
                    ),
                )


def _one_at_a_time(walk, _ahead, *rest):
    return look_ahead(walk, None, *rest)


async def _run(
    line: str, mount: dict[str, bool | int]
) -> tuple[tuple[bytes, bytes, int], RecordingStore]:
    vfs = RecordingStore(**mount)
    options = {"cache": CacheConfig()} if vfs.caches_reads else {}
    ws = Workspace({"/m": (vfs, MountMode.WRITE)}, **options)
    try:
        if vfs.links:
            for link, target in CASES["links"].items():
                await ws.shell(f"ln -s {target} {link}")
        if vfs.read_before:
            await ws.shell(f"cat {' '.join(vfs.read_before)}")
            vfs.reads.clear()
        out = await ws.shell(line)
        for _ in range(100 * WIDTH):
            if vfs.running == 0:
                break
            await asyncio.sleep(0)
        assert vfs.running == 0, f"{line}: a read outlived the command"
        printed = ELAPSED.sub(b"", out.stdout)
        return (printed, out.stderr or b"", out.exit_code), vfs
    finally:
        await ws.close()


async def _differences(
    lines: list[tuple[str, str]], monkeypatch: pytest.MonkeyPatch
) -> list[str]:
    found: list[str] = []
    for line, name in lines:
        mount = CASES["mounts"][name]
        with monkeypatch.context() as off:
            for command in (grep, rg):
                off.setattr(command, "look_ahead", _one_at_a_time)
            expected, serial = await _run(line, mount)
        answer, ahead = await _run(line, mount)
        if answer != expected:
            found.append(f"{line} ({name}): {answer} != {expected}")
        if extra := ahead.reads - serial.reads:
            found.append(f"{line} ({name}): reads {dict(extra)} besides")
    return found


def _every_fourth(items: Sequence[str], turn: int) -> Sequence[str]:
    """Every fourth of ``items``, starting one further on each ``turn``: over
    the turns each of them meets every search and every mount."""
    return items[turn % 4 :: 4]


@pytest.mark.parametrize("mount", CASES["mounts"])
@pytest.mark.parametrize("searched", CASES["searches"]["every mount"])
def test_read_ahead_reads_only_what_the_walk_reads(
    searched, mount, monkeypatch
):
    rests = [*CASES["operands"], *(f"/m{tail}" for tail in CASES["tails"])]
    turn = CASES["searches"]["every mount"].index(searched)
    turn += list(CASES["mounts"]).index(mount)
    lines = [
        (f"{searched} {rest}", mount) for rest in _every_fourth(rests, turn)
    ]
    assert asyncio.run(_differences(lines, monkeypatch)) == []


@pytest.mark.parametrize("searched", CASES["searches"]["every flag"])
def test_no_flag_makes_read_ahead_read_more(searched, monkeypatch):
    turn = CASES["searches"]["every flag"].index(searched)
    lines = [
        (f"{searched} {operands}", mount)
        for at, mount in enumerate(CASES["flag mounts"])
        for operands in _every_fourth(CASES["flag operands"], turn + at)
    ]
    assert asyncio.run(_differences(lines, monkeypatch)) == []


@pytest.mark.parametrize(
    "case", CASES["answers"], ids=lambda c: f"{c['search']}, {c['mount']}"
)
def test_a_limit_leaves_out_no_file_the_walk_reached(case):
    answer, _ = asyncio.run(
        _run(case["search"], CASES["mounts"][case["mount"]])
    )
    expected = (case["stdout"].encode(), case["stderr"].encode(), case["code"])
    assert answer == expected


# A file without a size may be too large for a batch to keep, so none is read
# ahead where there are no sizes.
@pytest.mark.parametrize(
    "mount",
    [name for name, m in CASES["mounts"].items() if m.get("sized", True)],
)
@pytest.mark.parametrize("searched", CASES["together"])
def test_the_files_a_search_names_are_read_together(searched, mount):
    _, vfs = asyncio.run(_run(f"{searched} /m", CASES["mounts"][mount]))
    assert vfs.peak > 1


class ChangingStore(RecordingStore):
    """A store where another line writes a hit as the first one is read."""

    ws: Workspace

    async def read(self, path, offset=0, size=None):
        if path.vfs_path == "sub/b0.md":
            await self.ws.shell("echo needle > /m/sub/b3.txt")
        return await super().read(path, offset, size)


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["grep -rl", "rg -l"])
async def test_a_changed_hit_counts_where_the_walk_found_it(command):
    vfs = ChangingStore(covers=True, search_limit=500, walk_limit=0)
    vfs.ws = Workspace({"/m": (vfs, MountMode.WRITE)})
    try:
        out = await vfs.ws.shell(f"{command} needle /m/sub")
        assert (out.stderr or b"", out.exit_code) == (b"", 0)
        assert b"/m/sub/b3.txt\n" in out.stdout
    finally:
        await vfs.ws.close()


class StuckStore(RecordingStore):
    """A store whose reads never end, and count until they are cancelled."""

    async def read(self, path, offset=0, size=None):
        self.running += 1
        try:
            await asyncio.Event().wait()
        finally:
            self.running -= 1


@pytest.mark.asyncio
@pytest.mark.parametrize("searched", CASES["together"])
async def test_a_cancelled_search_leaves_no_read_running(searched):
    vfs = StuckStore(covers=False)
    ws = Workspace({"/m": (vfs, MountMode.WRITE)})
    try:
        before = asyncio.all_tasks()
        command = asyncio.ensure_future(ws.shell(f"{searched} /m"))
        while vfs.running < 2:
            await asyncio.sleep(0)
        command.cancel()
        with pytest.raises(asyncio.CancelledError):
            await command
        assert vfs.running == 0
        assert asyncio.all_tasks() - {command} <= before
    finally:
        await ws.close()


class SlowWalk:
    """A walk whose second folder is listed only once ``listed`` is set."""

    def __init__(self) -> None:
        self.listed = asyncio.Event()
        self.said: list[str] = []
        self.heard: list[str] = []
        self.named: list[str] = []
        self.closed = False

    async def walk(self):
        try:
            yield "/a/1"
            yield "/a/2"
            self.said.append("entering b")
            await self.listed.wait()
            yield "/b/1"
        finally:
            self.closed = True

    def ahead(self):
        def name(path: PathSpec, _stat: FileStat | None) -> bool:
            self.named.append(path.virtual)
            return True

        def said():
            lines = self.said.copy()
            self.said.clear()
            return lambda: self.heard.extend(lines)

        return look_ahead(
            self.walk(),
            NextReads(lambda: True, name, lambda: None, lambda: True),
            lambda name: (PathSpec.from_str_path(name), None),
            said,
        )


@pytest.mark.asyncio
async def test_a_waiting_walk_hands_over_the_files_it_has():
    slow = SlowWalk()
    found = slow.ahead()
    assert await anext(found) == "/a/1"
    assert slow.named == ["/a/1", "/a/2"]
    assert await anext(found) == "/a/2"
    slow.listed.set()
    assert slow.heard == []
    assert await anext(found) == "/b/1"
    assert slow.heard == ["entering b"]
    assert await anext(found, None) is None
    assert slow.named == ["/a/1", "/a/2", "/b/1"]


@pytest.mark.asyncio
async def test_a_command_that_ends_first_ends_a_waiting_walk():
    slow = SlowWalk()
    found = slow.ahead()
    await anext(found)
    await found.aclose()
    assert slow.closed
    assert slow.named == ["/a/1", "/a/2"]


class SparseStore(RecordingStore):
    """A store whose first file fills the output, with only empty folders
    after it. Its tenth listing never ends."""

    def __init__(self) -> None:
        super().__init__(covers=False)
        self.listed = 0
        self._store.files.clear()
        self._store.files["/a"] = b"needle\n" * 3000
        for i in range(10, 50):
            self._store.dirs.add(f"/b{i}")

    def supports(self, name: str) -> bool:
        return name != "read_tree" and super().supports(name)

    async def readdir(self, path):
        self.listed += 1
        if self.listed == 10:
            await asyncio.Event().wait()
        return await super().readdir(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line", ["grep -rn --exclude-dir=q needle /m", "grep -rn needle /m"]
)
async def test_a_command_that_ends_first_lists_no_more_folders(line):
    store = SparseStore()
    ws = Workspace({"/m": (store, MountMode.WRITE)})
    try:
        await ws.shell(line)
        listed = store.listed
        await asyncio.sleep(0)
        assert store.listed == listed <= 10 + WIDTH
    finally:
        await ws.close()
