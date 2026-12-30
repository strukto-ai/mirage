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
from contextlib import suppress
from itertools import product
from pathlib import Path

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.commands.builtin.generic import grep, rg
from mirage.commands.builtin.look_ahead import look_ahead
from mirage.commands.builtin.types import NextReads
from mirage.types import (
    FileEntry,
    FileRead,
    FileStat,
    FileType,
    MountMode,
    PathSpec,
)
from mirage.utils.key_prefix import mounted_path, under_path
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
        batches (bool): whether one request reads many files.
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
        batches: bool = False,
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
        self.batches = batches
        self.reads: Counter[str] = Counter()
        self.requests = 0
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

    def supports(self, name):
        return (self.batches or name != "read_many") and super().supports(name)

    async def read_many(self, paths, **_):
        self.requests += 1
        for path in paths:
            self.reads[path.vfs_path] += 1
            await asyncio.sleep(0)
            yield FileRead(
                path=path, data=self._store.files[f"/{path.vfs_path}"]
            )

    async def read(self, path, offset=0, size=None):
        self.requests += 1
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
            vfs.requests = 0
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
        if ahead.requests > serial.requests:
            found.append(
                f"{line} ({name}): {ahead.requests} requests, not "
                f"{serial.requests}"
            )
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


@pytest.mark.parametrize("mount", CASES["beside a folder"]["mounts"])
def test_a_file_named_beside_a_folder_is_read_as_the_walk_found_it(
    mount, monkeypatch
):
    beside = CASES["beside a folder"]
    lines = [
        (f"{searched} {operands}", mount)
        for searched, operands in product(
            beside["searches"], beside["operands"]
        )
    ]
    assert asyncio.run(_differences(lines, monkeypatch)) == []


@pytest.mark.parametrize("operands", CASES["beside a folder"]["operands"])
@pytest.mark.parametrize("searched", CASES["beside a folder"]["searches"])
def test_no_file_is_read_more_often_than_the_walk_meets_it(searched, operands):
    shape = CASES["mounts"]["covers, in order"]
    _, vfs = asyncio.run(_run(f"{searched} {operands}", shape))
    for file, reads in vfs.reads.items():
        met = [
            operand
            for operand in operands.split()
            if under_path(f"/m/{file}", operand)
        ]
        # rg reads an ignore file for its rules, wherever the walk is.
        assert reads <= len(met) or file == "sub/.ignore", file


@pytest.mark.parametrize("mount", CASES["beside a folder"]["limited"])
@pytest.mark.parametrize("searched", CASES["beside a folder"]["searches"])
def test_a_named_file_brings_no_more_than_the_limit_of_its_folder(
    searched, mount
):
    shape = CASES["mounts"][mount]
    limit = max(shape.get("search_limit", 0), shape.get("walk_limit", 0))
    left_out = 0 if shape["covers"] else limit - 1
    for operands in ("/m/sub/b5.txt /m/sub", "/m/sub /m/sub/b5.txt"):
        _, vfs = asyncio.run(_run(f"{searched} {operands}", shape))
        assert vfs.reads.total() <= limit + (limit + 2) + left_out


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
    assert vfs.peak > 1 or vfs.requests < vfs.reads.total()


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


def _fall_silent() -> None:
    pass


def _nothing_said():
    return _fall_silent


def _unnamed(name: str) -> tuple[PathSpec, None]:
    return PathSpec.from_str_path(name), None


class NativePanic(BaseException):
    """What a panic in native code raises: no Exception."""


async def _three_files(end: BaseException | None, waits: bool):
    for i in range(3):
        yield f"/{i}"
    if waits:
        await asyncio.sleep(0)
    if end is not None:
        raise end


# A command that takes a few turns over each file, and one that takes none.
@pytest.mark.asyncio
@pytest.mark.parametrize("turns", [0, 5])
@pytest.mark.parametrize("waits", [False, True])
@pytest.mark.parametrize(
    "end", [None, OSError, asyncio.CancelledError, NativePanic]
)
async def test_the_command_hears_how_the_walk_ended_after_its_files(
    end, waits, turns
):
    walk = _three_files(None if end is None else end(), waits)
    always = NextReads(
        lambda: True, lambda *_: True, _fall_silent, lambda: True
    )
    found = look_ahead(walk, always, _unnamed, _nothing_said)
    for i in range(3):
        assert await anext(found) == f"/{i}"
        for _ in range(turns):
            await asyncio.sleep(0)
    with pytest.raises(StopAsyncIteration if end is None else end):
        await anext(found)


# What the command asks of a walk can fail too, not only the walk.
@pytest.mark.asyncio
@pytest.mark.parametrize("fails, at", [("room", 3), ("said", 2)])
async def test_a_failure_beside_the_walk_ends_the_command(fails, at):
    asked: Counter[str] = Counter()

    def ask(name: str):
        asked[name] += 1
        if name == fails and asked[name] == at:
            raise OSError(name)
        return _nothing_said() if name == "said" else True

    ahead = NextReads(
        lambda: True, lambda *_: True, _fall_silent, lambda: ask("room")
    )
    found = look_ahead(
        _three_files(None, True), ahead, _unnamed, lambda: ask("said")
    )
    assert await anext(found) == "/0"
    with pytest.raises(OSError, match=fails):
        await anext(found)


@pytest.mark.asyncio
async def test_a_command_cancelled_while_it_waits_for_the_walk_ends_at_once():
    closed = asyncio.Event()

    async def stuck():
        try:
            yield "/0"
            await asyncio.Event().wait()
        finally:
            closed.set()

    found = look_ahead(stuck(), None, _unnamed, _nothing_said)
    assert await anext(found) == "/0"
    command = asyncio.ensure_future(anext(found))
    await asyncio.sleep(0)
    command.cancel()
    with pytest.raises(asyncio.CancelledError):
        await command
    assert closed.is_set()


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
    while "/b/1" not in slow.named:
        await asyncio.sleep(0)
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
    """A store whose first file ends the command, once the walk waits for a
    call that never ends.

    Args:
        text (bytes | None): what the first file holds, None where its read
            fails.
        open_call (str): the call that never ends.
    """

    def __init__(self, text: bytes | None, open_call: str) -> None:
        # An index that covers the tree, in the order of a walk, answers by
        # the page.
        paged = open_call == "next page"
        super().__init__(covers=paged, ordered=paged)
        self.text = text
        self.open_call = open_call
        self.waiting = asyncio.Event()
        self.asked = 0
        self._store.files.clear()
        self._store.files["/a"] = text or b"needle"
        if paged:
            for name in ("/c1", "/c2", "/c3"):
                self._store.files[name] = b"needle"
        for i in range(10, 50):
            self._store.dirs.add(f"/b{i}")
        self._store.files["/b19/.ignore"] = b"q\n"

    async def _called(self, call: str) -> None:
        self.asked += 1
        if call == self.open_call:
            self.waiting.set()
            await asyncio.Event().wait()

    def supports(self, name: str) -> bool:
        return name != "read_tree" and super().supports(name)

    async def _hits(self, scope, query):
        async for hit in super()._hits(scope, query):
            if hit.path.vfs_path == "c3":
                await self._called("next page")
            yield hit

    async def stat(self, path):
        await self._called(f"stat {path.vfs_path}")
        return await super().stat(path)

    async def readdir(self, path):
        await self._called(f"list {path.vfs_path}")
        return await super().readdir(path)

    async def read(self, path, offset=0, size=None):
        await self._called(f"read {path.vfs_path}")
        if path.vfs_path == "a":
            await self.waiting.wait()
            if self.text is None:
                raise RuntimeError("the store is gone")
        return await super().read(path, offset, size)


# The output of grep is cut, which rg lists on after; its read fails.
CUT = b"needle\n" * 3000


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, text, open_call",
    [
        ("grep -rn --exclude-dir=q needle /m", CUT, "list b19"),
        ("grep -rn needle /m", CUT, "list b19"),
        ("rg -n -g '!q' needle /m", None, "list b19"),
        ("rg -n needle /m", None, "list b19"),
        ("rg -n needle /m", None, "read b19/.ignore"),
        ("grep -rn needle /m", CUT, "next page"),
        ("rg -n needle /m", None, "next page"),
    ],
)
async def test_a_command_that_ends_first_cancels_the_call_under_way(
    line, text, open_call
):
    store = SparseStore(text, open_call)
    ws = Workspace({"/m": (store, MountMode.WRITE)})
    try:
        before = asyncio.all_tasks()
        with suppress(RuntimeError):
            await ws.shell(line)
        asked = store.asked
        for _ in range(100):
            await asyncio.sleep(0)
        assert store.asked == asked
        assert asyncio.all_tasks() <= before
    finally:
        await ws.close()
