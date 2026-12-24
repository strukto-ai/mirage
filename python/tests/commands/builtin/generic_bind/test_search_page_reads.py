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
from collections import Counter

import pytest

from mirage.commands.builtin.generic import grep, rg
from mirage.commands.builtin.generic_bind.files import ReadAhead
from mirage.commands.builtin.look_ahead import look_ahead
from mirage.policy import Deny, Policy, VfsContext
from mirage.types import FileEntry, FileStat, FileType, MountMode
from mirage.utils.key_prefix import mounted_path
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher import search_batch
from mirage.workspace.dispatcher.search_batch import SearchCursor

pytestmark = pytest.mark.asyncio

FILES = 150
WIDTH = 8


@pytest.fixture(autouse=True)
def eleven_rows_a_page(monkeypatch):
    """A few files span many pages of an index's answer."""
    monkeypatch.setattr(search_batch, "WALK_ROWS", 11)


class PagedStore(RAMVFS):
    """An index that hands over small pages and leaves most files to their
    own read.

    Args:
        inline (int): every how many rows one carries its file's bytes, 0
            for none.
        each (int): how many files a folder holds.
        search_limit (int | None): how many hits a walk reads.
        fails_at (int): the row the index fails at, -1 for none.
    """

    local = False
    concurrent_reads = WIDTH
    search_covers_tree = True
    search_in_walk_order = True
    caches_reads = False

    def __init__(
        self,
        inline: int = 0,
        each: int = 7,
        search_limit: int | None = None,
        fails_at: int = -1,
    ) -> None:
        super().__init__()
        self.inline = inline
        self.search_limit = search_limit
        self.fails_at = fails_at
        self.reads: list[str] = []
        self.running = 0
        self.peak = 0
        self.on_read = None
        for i in range(FILES):
            folder = f"/d{i // each:02}"
            self._store.dirs.add(folder)
            text = "nothing\n" if i % 5 == 4 else f"needle {i}\n"
            self._store.files[f"{folder}/f{i:03}"] = text.encode()

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.vfs_path)
        self.running += 1
        self.peak = max(self.peak, self.running)
        try:
            if self.on_read is not None:
                self.on_read(path.vfs_path)
            for _ in range(WIDTH):
                await asyncio.sleep(0)
            return await super().read(path, offset, size)
        finally:
            self.running -= 1

    async def search_files(self, scope, query, *, controls):
        return self._hits(scope)

    async def _hits(self, scope):
        below = f"/{scope.vfs_path}/" if scope.vfs_path else "/"
        files = sorted(
            self._store.files.items(), key=lambda file: file[0].split("/")
        )
        hits = [file for file in files if file[0].startswith(below)]
        for at, (key, data) in enumerate(hits):
            if at == self.fails_at:
                raise ConnectionError("index went away")
            held = self.inline > 0 and at % self.inline == 0
            yield FileEntry(
                path=mounted_path(scope, key),
                stat=FileStat(
                    name=key.rpartition("/")[2],
                    type=FileType.FILE,
                    size=len(data),
                ),
                content=data if held else None,
            )


class PageWatch:
    """Notes the page of each file named, and of each file the command
    reaches."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.pages = []
        self.reached = 0
        self.span = 1
        batch_for = SearchCursor.batch_for

        def watched(cursor, path):
            batch = batch_for(cursor, path)
            if batch is not None:
                self.span = max(
                    self.span, self._number(batch) - self.reached + 1
                )
            return batch

        monkeypatch.setattr(SearchCursor, "batch_for", watched)

    def _number(self, batch):
        for number, page in enumerate(self.pages):
            if page is batch:
                return number
        number = len(self.pages)
        self.pages.append(batch)
        read = batch.read

        async def reads(*args, **options):
            self.reached = number
            return await read(*args, **options)

        object.__setattr__(batch, "read", reads)
        return number


async def _shell(store, line, before=None):
    ws = Workspace({"/m": (store, MountMode.WRITE)})
    try:
        if before is not None:
            before(ws)
        out = await ws.shell(line)
        assert store.running == 0
        return out.stdout.decode(), (out.stderr or b"").decode(), out.exit_code
    finally:
        await ws.close()


def _one_at_a_time(walk, _ahead, *rest):
    return look_ahead(walk, None, *rest)


async def _one_by_one(monkeypatch, store, line):
    """What a line answers one file at a time."""
    with monkeypatch.context() as off:
        for command in (grep, rg):
            off.setattr(command, "look_ahead", _one_at_a_time)
        return await _shell(store, line)


@pytest.mark.parametrize("inline", [0, 3])
@pytest.mark.parametrize(
    "line",
    [
        "rg -l needle /m",
        "rg -n needle /m",
        "rg -c needle /m",
        "rg -l --sort path needle /m",
        "rg -l -g '*[02468]' needle /m",
        "grep -rl needle /m",
        "grep -rn needle /m",
    ],
)
async def test_files_are_read_together_at_most_two_pages_held(
    line, inline, monkeypatch
):
    serial, store = PagedStore(inline), PagedStore(inline)
    expected = await _one_by_one(monkeypatch, serial, line)
    watch = PageWatch(monkeypatch)
    assert await _shell(store, line) == expected
    assert sorted(store.reads) == sorted(serial.reads)
    assert serial.peak == 1
    assert store.peak > 1
    assert len(watch.pages) > 10
    assert watch.span == 2


class CountedPages(PagedStore):
    """An index that counts the rows it sends, and never sends its thirtieth.
    Its first file fills the output."""

    def __init__(self) -> None:
        super().__init__()
        self.sent = 0
        self._store.files["/d00/f000"] = b"needle\n" * 3000

    async def _hits(self, scope):
        async for row in super()._hits(scope):
            self.sent += 1
            if self.sent == 30:
                await asyncio.Event().wait()
            yield row


async def test_a_command_that_has_ended_asks_for_no_more_pages():
    store = CountedPages()
    await _shell(store, "grep -rn --include=f000 needle /m")
    assert store.sent <= 30


# Seven files a folder make one page, and forty make four.
@pytest.mark.parametrize("inline", [0, 3])
@pytest.mark.parametrize(
    ("each", "line"),
    [
        (7, "rg -l needle /m/d00 /m/d01 /m/d02 /m/d03"),
        (7, "grep -rn needle /m/d00 /m/d01 /m/d02 /m/d03"),
        (7, "rg -c needle /m/d00/f003 /m/d02 /m/d00 /m/d01"),
        (7, "grep -rl needle /m/d02/f015 /m/d02 /m/d01"),
        (7, "rg -l needle /m/d00 /m/d00 /m/d01"),
        (7, "rg -l needle /m/d00 /m/d01 /m/d00"),
        (7, "rg -l --sort path needle /m/d01 /m/d00 /m/d02"),
        (40, "rg -l needle /m/d00 /m/d01 /m/d02 /m/d03"),
        (40, "grep -rl needle /m/d00 /m/d01 /m/d02 /m/d03"),
        (40, "rg -n needle /m/d02 /m/d00 /m/d01"),
    ],
)
async def test_files_of_several_folders_are_read_together(
    each, line, inline, monkeypatch
):
    serial, store = PagedStore(inline, each), PagedStore(inline, each)
    expected = await _one_by_one(monkeypatch, serial, line)
    watch = PageWatch(monkeypatch)
    assert await _shell(store, line) == expected
    # A file named beside its folder can come with the folder's answer.
    assert not Counter(store.reads) - Counter(serial.reads)
    assert store.peak > 1
    assert len(watch.pages) > 1
    assert watch.span <= 2


@pytest.mark.parametrize(
    ("each", "limit", "line"),
    [
        (40, 5, "rg -l needle /m/d00 /m/d01 /m/d02"),
        (40, 5, "grep -rl needle /m/d00 /m/d01 /m/d02"),
        (40, 7, "rg -c needle /m/d00 /m/d01 /m/d02"),
        (7, 10, "rg -l needle /m"),
        (7, 11, "rg -l needle /m"),
        (7, 12, "grep -rl needle /m"),
        (7, 30, "grep -rn needle /m"),
    ],
)
async def test_a_limit_stops_the_reads_where_one_at_a_time_stops(
    each, limit, line, monkeypatch
):
    serial, store = (PagedStore(0, each, limit) for _ in range(2))
    expected = await _one_by_one(monkeypatch, serial, line)
    assert await _shell(store, line) == expected
    assert expected[2] == 2
    assert sorted(store.reads) == sorted(serial.reads)


@pytest.mark.parametrize(
    "line",
    [
        "rg -q needle /m",
        "rg needle /m -m1 | head -1",
        "grep -rq needle /m",
    ],
)
async def test_a_search_that_may_stop_reads_no_sooner(line, monkeypatch):
    serial, store = PagedStore(), PagedStore()
    expected = await _one_by_one(monkeypatch, serial, line)
    assert await _shell(store, line) == expected
    assert store.reads == serial.reads


@pytest.mark.parametrize("command", ["rg -n", "grep -rn"])
@pytest.mark.parametrize("at", [11, 25, 60])
async def test_the_files_before_a_failed_page_are_searched_first(
    command, at, monkeypatch
):
    line = f"{command} needle /m"
    serial, store = PagedStore(fails_at=at), PagedStore(fails_at=at)
    expected = await _one_by_one(monkeypatch, serial, line)
    assert await _shell(store, line) == expected
    out, err, code = expected
    assert out.count("\n") >= 8
    assert err == f"{command.split()[0]}: /m: index went away\n"
    assert code == 2


async def test_the_files_named_stay_few_however_many_there_are(monkeypatch):
    most = 0
    names_next = ReadAhead.reads_next

    def noted(ahead, path, stat):
        nonlocal most
        names_next(ahead, path, stat)
        most = max(most, len(ahead.next.names), len(ahead.stats))

    monkeypatch.setattr(ReadAhead, "reads_next", noted)
    store = PagedStore()
    for i in range(400):
        store._store.files[f"/d00/n{i:05}"] = b"needle\n"
    out, err, code = await _shell(store, "rg -l needle /m")
    assert (err, code) == ("", 0)
    assert out.count("\n") == 400 + FILES * 4 // 5
    assert store.peak > 1
    # A file is let go within a batch of the command passing it.
    assert most <= 96 + 2 * 64


# The walk is a page on by the time the command reaches these files.
LATER = ["d01/f009", "d01/f010", "d01/f011", "d01/f012"]


class Sealed(Policy):
    async def pre_vfs(self, ctx: VfsContext):
        if any(ctx.path.virtual == f"/m/{late}" for late in LATER):
            return Deny("sealed\n")
        return None


async def test_a_policy_added_while_a_page_is_held_judges_its_files():
    store = PagedStore()

    def before(ws):
        def on_read(name):
            if name == "d00/f000":
                ws.policies.add(Sealed())

        store.on_read = on_read

    out, err, code = await _shell(store, "grep -rl needle /m", before)
    assert code == 2
    assert not any(late in out or late in store.reads for late in LATER)
    assert "d01/f010" in err


async def test_a_write_while_a_page_is_held_reaches_the_command():
    store = PagedStore()
    written = []

    def before(ws):
        def on_read(name):
            if name == "d00/f000":
                line = "echo needle changed > /m/d01/f011"
                written.append(asyncio.ensure_future(ws.shell(line)))

        store.on_read = on_read

    out, err, code = await _shell(store, "grep -rn needle /m", before)
    await asyncio.gather(*written)
    assert (err, code) == ("", 0)
    assert "/m/d01/f011:1:needle changed\n" in out
    assert "needle 11\n" not in out
    assert out.count("\n") == FILES * 4 // 5
