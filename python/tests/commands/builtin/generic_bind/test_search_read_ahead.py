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
import re
from collections import Counter
from collections.abc import Awaitable, Callable

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.commands.builtin.generic import grep, rg
from mirage.commands.builtin.generic_bind.files import ReadAhead
from mirage.commands.builtin.look_ahead import NAMED_AHEAD, look_ahead
from mirage.io import IOResult
from mirage.policy import Deny, Policy, VfsContext
from mirage.types import (
    FileEntry,
    FileRead,
    FileStat,
    FileType,
    MountMode,
)
from mirage.utils.key_prefix import mounted_path
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.sim.loop import run as run_in_virtual_time

WIDTH = 8


class IndexedStore(RAMVFS):
    """A remote store whose index names the files that hold a text.

    Args:
        indexed (bool): whether a search is answered at all.
        covers (bool): whether a file the answer leaves out needs no read.
        repeat (int): how many times each file repeats its line.
        cached (bool): whether a read cache keeps what is read.
        inline (int): how many hits carry their bytes.
        sized (bool): whether a hit names its size.
        batched (bool): whether named files are read whole in one call.
        leaves_out (str): the one file a call for named files leaves out.
        bounded (bool): whether hits need no size to be read ahead.
        declines (str): the folder whose search is not answered.
        older (bool): whether the older search hook answers in its place.
        width (int): how many files are read at once.
        more (int): how many more hits there are, named alike.
        walk_limit (int): how many entries a walk lists.
    """

    local = False

    def __init__(
        self,
        indexed: bool = True,
        covers: bool = True,
        repeat: int = 1,
        cached: bool = False,
        inline: int = 0,
        sized: bool = True,
        batched: bool = False,
        leaves_out: str = "",
        bounded: bool = False,
        declines: str = "-",
        older: bool = False,
        width: int = WIDTH,
        more: int = 0,
        walk_limit: int = -1,
    ) -> None:
        super().__init__()
        self.indexed = indexed
        self.search_covers_tree = covers
        self.caches_reads = cached
        self.inline = inline
        self.sized = sized
        self.batched = batched
        self.leaves_out = leaves_out
        self.bounded_read_ahead = bounded
        self.declines = declines
        self.older = older
        self.concurrent_reads = width
        self.walk_limit = walk_limit
        self.reads: list[str] = []
        self.together: list[list[str]] = []
        self.running = 0
        self.peak = 0
        self.on_read: Callable[[], None] | None = None
        self._store.dirs.add("/sub")
        for i in range(100):
            folder = "" if i % 2 == 0 else "/sub"
            line = b"needle %d\n" % i if i % 4 < 2 else b"nothing\n"
            self._store.files[f"{folder}/f{i:03}.txt"] = line * repeat
        for i in range(more):
            self._store.files[f"/sub/more-{i:024}"] = b"needle\n"

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.vfs_path)
        self.running += 1
        self.peak = max(self.peak, self.running)
        if self.on_read is not None:
            self.on_read()
        try:
            # Reads sent together are all under way before the first one ends.
            for _ in range(WIDTH):
                await asyncio.sleep(0)
            return await super().read(path, offset, size)
        finally:
            self.running -= 1

    @property
    def _windowed_batches_only(self) -> bool:
        return not self.batched

    def supports(self, name: str) -> bool:
        if name == "read_many":
            return self.batched
        if name == "files_containing":
            return self.older
        return super().supports(name)

    async def files_containing(self, path, text, **_):
        return [
            mounted_path(path, key)
            for key, data in self._store.files.items()
            if text.encode() in data
        ]

    async def read_many(self, paths, **_):
        self.together.append([path.vfs_path for path in paths])
        for path in paths:
            data = self._store.files.get(f"/{path.vfs_path}")
            if data is not None and path.vfs_path != self.leaves_out:
                yield FileRead(path=path, data=data)

    async def search_files(self, scope, query, *, controls):
        answers = self.indexed and scope.vfs_path != self.declines
        return self._hits(scope, query.texts) if answers else None

    async def _hits(self, scope, texts):
        if scope.vfs_path == "":
            yield FileEntry(
                path=mounted_path(scope, "/sub"),
                stat=FileStat(name="sub", type=FileType.DIRECTORY),
            )
        inline = self.inline
        below = f"/{scope.vfs_path}/" if scope.vfs_path else "/"
        for key, data in list(self._store.files.items()):
            if not key.startswith(below):
                continue
            if not any(text.encode() in data for text in texts):
                continue
            stat = FileStat(
                name=key.rsplit("/", 1)[-1],
                type=FileType.FILE,
                size=len(data),
            )
            yield FileEntry(
                path=mounted_path(scope, key),
                stat=stat if self.sized else None,
                content=data if inline > 0 else None,
            )
            inline -= 1


def _shell(
    vfs: IndexedStore,
    line: str,
    before: Callable[[Workspace], Awaitable[IOResult | None]] | None = None,
) -> tuple[bytes, bytes, int]:
    async def run() -> tuple[bytes, bytes, int]:
        options = {"cache": CacheConfig()} if vfs.caches_reads else {}
        ws = Workspace({"/m": (vfs, MountMode.WRITE)}, **options)
        try:
            if before is not None:
                await before(ws)
            out = await ws.shell(line)
            return out.stdout, out.stderr or b"", out.exit_code
        finally:
            await ws.close()

    return asyncio.run(run())


def _together(vfs: IndexedStore) -> bool:
    """Whether files were read together, within the mount's limit.

    How many are depends on how far the walk had got when the first was read,
    so on the speed of the machine.
    """
    return 1 < vfs.peak <= vfs.concurrent_reads


def _found(vfs: IndexedStore, line: str = "grep -rl needle /m") -> int:
    out, err, code = _shell(vfs, line)
    assert (err, code) == (b"", 0)
    return out.count(b"\n")


@pytest.mark.parametrize(
    "line,covers,reads",
    [
        ("grep -rl needle /m", True, 50),
        ("grep -rn needle /m", True, 50),
        ("rg -l needle /m", True, 50),
        ("rg -c needle /m", True, 50),
        ("grep -Rl needle /m", True, 50),
        ("grep -rl needle /m/sub /m/f000.txt", True, 26),
        ("grep -rl needle /m", False, 100),
        ("rg -l needle /m", False, 100),
    ],
)
def test_files_an_index_names_are_read_together(line, covers, reads):
    indexed = IndexedStore(covers=covers)
    assert _shell(indexed, line) == _shell(IndexedStore(indexed=False), line)
    assert len(set(indexed.reads)) == len(indexed.reads) == reads
    assert _together(indexed)


@pytest.mark.parametrize("covers", [True, False])
def test_files_an_index_names_are_read_together_into_a_read_cache(covers):
    indexed = IndexedStore(covers=covers, cached=True)
    assert _found(indexed) == 50
    assert len(set(indexed.reads)) == len(indexed.reads)
    assert _together(indexed)


def test_a_hit_that_brought_its_bytes_is_not_read():
    indexed = IndexedStore(inline=20)
    assert _found(indexed) == 50
    assert len(set(indexed.reads)) == len(indexed.reads) == 30
    assert _together(indexed)


@pytest.mark.parametrize("covers", [True, False])
def test_a_mount_that_reads_batches_fetches_each_hit_once(covers):
    indexed = IndexedStore(batched=True, covers=covers)
    assert _found(indexed) == 50
    fetched = [name for names in indexed.together for name in names]
    fetched += indexed.reads
    assert len(set(fetched)) == len(fetched)


@pytest.mark.parametrize("covers", [True, False])
def test_an_ignore_file_fetched_with_a_named_file_is_not_read_again(covers):
    indexed = IndexedStore(batched=True, covers=covers)
    # rg enters this folder before it comes to the file named first.
    indexed._store.dirs.add("/a")
    indexed._store.files["/a/.ignore"] = b"# needle\nskip\n"
    indexed._store.files["/a/f.txt"] = b"needle\n"
    _shell(indexed, "rg -l needle /m/f000.txt /m")
    fetched = [name for names in indexed.together for name in names]
    fetched += indexed.reads
    assert fetched.count("a/.ignore") == 1


@pytest.mark.parametrize("covers", [True, False])
def test_an_ignore_file_fetched_with_its_batch_is_not_read_again(covers):
    indexed = IndexedStore(batched=True, covers=covers)
    files = indexed._store.files
    for name in ("a", "b", "c"):
        indexed._store.dirs.add(f"/sub/{name}")
        files[f"/sub/{name}/.ignore"] = b"# needle\nskip\n"
        files[f"/sub/{name}/skip"] = b"needle\n"
        files[f"/sub/{name}/f.txt"] = b"needle\n"
    out, err, code = _shell(indexed, "rg -l needle /m/sub")
    assert (err, code) == (b"", 0)
    assert out.count(b"\n") == 28
    fetched = Counter([*sum(indexed.together, []), *indexed.reads])
    # The walk reads the first folder's before the batch is asked for.
    assert fetched["sub/b/.ignore"] == fetched["sub/c/.ignore"] == 1
    # The files a partial answer leaves out come in calls of many too.
    assert len(indexed.reads) == 1
    assert len(indexed.together) <= 10


# grep and rg print 2,000 lines at most. What is read ahead of the last one,
# or of a reader that leaves, is no more than the reads under way.
@pytest.mark.parametrize(
    "line,needed",
    [
        ("grep -rn needle /m", 11),
        ("rg -n needle /m", 11),
        ("head -1 <(grep -rn needle /m)", 1),
        ("head -1 <(rg -n needle /m)", 1),
    ],
)
def test_output_that_is_cut_short_costs_the_reads_under_way(line, needed):
    indexed = IndexedStore(repeat=200)
    assert _shell(indexed, line) == _shell(
        IndexedStore(indexed=False, repeat=200), line
    )
    assert len(set(indexed.reads)) == len(indexed.reads)
    assert len(indexed.reads) <= needed + WIDTH
    assert indexed.running == 0


def test_the_sizes_an_answer_gave_hold_the_read_ahead_allowance():
    # 400 KB each, so a 1 MiB batch takes two.
    indexed = IndexedStore(repeat=41_000)
    assert _found(indexed) == 50
    assert len(set(indexed.reads)) == len(indexed.reads) == 50
    assert indexed.peak <= 4


def test_large_hits_without_sizes_are_each_read_once():
    indexed = IndexedStore(repeat=110_000, sized=False)
    assert _found(indexed) == 50
    assert len(set(indexed.reads)) == len(indexed.reads)


@pytest.mark.parametrize("covers", [True, False])
def test_nothing_is_read_past_the_walk_limit(covers):
    indexed = IndexedStore(covers=covers, walk_limit=10)
    _, err, code = _shell(indexed, "grep -rl needle /m")
    assert code == 2 and b"walk_limit" in err
    assert len(indexed.reads) <= 10


@pytest.mark.parametrize(
    "line",
    [
        "grep -rn needle /m | head -1",
        "rg needle /m | head -5",
        "grep -rq needle /m",
        "rg -q needle /m",
    ],
)
def test_nothing_is_read_past_a_reader_that_stops(line):
    indexed = IndexedStore(repeat=4000)
    _shell(indexed, line)
    assert len(indexed.reads) == 1


def test_a_hidden_hit_rg_passes_over_is_not_read_ahead():
    indexed = IndexedStore()
    indexed._store.dirs.add("/sub/.hid")
    for i in range(20):
        indexed._store.files[f"/sub/.h{i}"] = b"needle\n"
        indexed._store.files[f"/sub/.hid/h{i}"] = b"needle\n"
    _shell(indexed, "rg -l needle /m")
    assert not [name for name in indexed.reads if ".h" in name]


@pytest.mark.parametrize("covers", [True, False])
def test_the_file_the_command_writes_is_not_read_ahead(covers):
    indexed = IndexedStore(covers=covers)
    _, err, _ = _shell(indexed, "grep -rn needle /m >> /m/sub/f097.txt")
    assert b"/m/sub/f097.txt: input file is also the output" in err
    assert "sub/f097.txt" not in indexed.reads
    assert _together(indexed)


@pytest.mark.parametrize(
    "line",
    [
        "rg -l needle /m | wc -l",
        "rg -n needle /m | wc -l",
        "rg -n needle /m | sort",
        "rg -n needle /m | sort -u",
        "rg -l needle /m | head -5",
        "grep -rc needle /m/sub | head -5",
    ],
)
def test_a_pipe_that_takes_them_all_is_read_ahead_of(line):
    indexed = IndexedStore()
    assert _shell(indexed, line) == _shell(IndexedStore(indexed=False), line)
    assert len(set(indexed.reads)) == len(indexed.reads)
    assert _together(indexed)


def test_head_taking_the_first_names_costs_no_more_reads():
    indexed = IndexedStore(width=64, more=532)
    out, _, _ = _shell(indexed, "rg -l needle /m | head -5")
    assert out.count(b"\n") == 5
    assert len(set(indexed.reads)) == len(indexed.reads) == 582
    assert _together(indexed)


def test_the_older_hook_still_reads_ahead_of_a_pipe():
    older = IndexedStore(indexed=False, older=True, covers=False)
    _shell(older, "rg -n needle /m | sort")
    assert _together(older)


@pytest.mark.parametrize(
    "line",
    [
        "rg -l -g '*0.txt' needle /m",
        "grep -rl --include='*0.txt' needle /m",
    ],
)
def test_hits_a_name_filter_leaves_in_are_read_together(line):
    indexed = IndexedStore()
    out, _, _ = _shell(indexed, line)
    names = [name.removeprefix("/m/") for name in out.decode().split()]
    assert len(names) == 5
    assert sorted(indexed.reads) == sorted(names)
    assert _together(indexed)


@pytest.mark.parametrize(
    "line,folder",
    [
        ("rg -l -g '*.txt' needle /m", "/.hid"),
        ("rg -l --max-depth 2 needle /m", "/.hid"),
        ("rg -l -g '!skip' needle /m", "/skip"),
        ("grep -rl --exclude-dir=skip needle /m", "/skip"),
    ],
)
def test_a_folder_the_walk_leaves_out_is_not_read(line, folder):
    indexed = IndexedStore()
    indexed._store.dirs.add(folder)
    for i in range(20):
        indexed._store.files[f"{folder}/s{i}.txt"] = b"needle\n"
    assert _found(indexed, line) == 50
    assert len(set(indexed.reads)) == len(indexed.reads) == 50
    assert _together(indexed)


def test_a_name_filter_holds_below_a_folder_whose_search_is_declined():
    indexed = IndexedStore(declines="other")
    indexed._store.dirs.add("/other")
    for i in range(40):
        name = f"/other/g{i}.{'md' if i % 2 else 'txt'}"
        indexed._store.files[name] = b"needle\n"
    line = "rg -l -g '*.md' -g 'f*' needle /m/other /m/sub"
    assert _found(indexed, line) == 45
    assert len(set(indexed.reads)) == len(indexed.reads) == 45
    assert _together(indexed)


@pytest.mark.parametrize(
    "line,reads",
    [
        ("grep -rl --include='*0.txt' needle /m/*", 10),
        ("grep -rl --exclude='*[1-9].txt' needle /m/*", 10),
        ("grep -rn needle /m/* | head -3", 75),
    ],
)
def test_files_named_on_the_line_are_not_read_ahead(line, reads):
    indexed = IndexedStore()
    assert _shell(indexed, line) == _shell(IndexedStore(indexed=False), line)
    assert len(set(indexed.reads)) == len(indexed.reads) == reads
    assert indexed.peak == 1


@pytest.mark.parametrize("declines", ["-", "sub"])
def test_a_folder_inside_another_operand_is_read_together(declines):
    indexed = IndexedStore(declines=declines)
    out, _, _ = _shell(indexed, "grep -rl needle /m /m/sub")
    names = {name.removeprefix("/m/") for name in out.decode().split()}
    assert len(names) == 50
    assert [name for name in indexed.reads if name not in names] == []
    assert _together(indexed)


def test_reads_stop_within_two_batches_of_head_closing():
    # The names fill the pipe's 64 KB, and then head is gone.
    reads = []
    for width in (1, 64):
        indexed = IndexedStore(width=width)
        folder = f"/long/{'d' * 120}"
        indexed._store.dirs.update({"/long", folder})
        for i in range(900):
            indexed._store.files[f"{folder}/{i:020}"] = b"needle\n"
        out, err, code = _shell(indexed, "rg -l needle /m/long | head -5")
        assert (out.count(b"\n"), err, code) == (5, b"", 0)
        assert len(set(indexed.reads)) == len(indexed.reads)
        assert indexed.running == 0
        reads.append(len(indexed.reads))
    serial, together = reads
    assert serial < 600
    assert serial <= together <= serial + 128


@pytest.mark.parametrize("flag", ["-c", "-C"])
def test_a_sort_that_can_stop_early_is_read_one_at_a_time(flag):
    indexed = IndexedStore()
    _shell(indexed, f"rg -n needle /m | sort {flag}")
    assert indexed.peak == 1


def test_a_policy_added_during_the_walk_judges_the_later_files():
    indexed = IndexedStore()
    made: list[Workspace] = []

    async def keep(ws: Workspace) -> None:
        made.append(ws)

    class Sealed(Policy):
        async def pre_vfs(self, ctx: VfsContext) -> Deny | None:
            if ctx.path.virtual == "/m/sub/f097.txt":
                return Deny("sealed\n")
            return None

    def seal() -> None:
        if len(indexed.reads) == 1:
            made[0].policies.add(Sealed())

    indexed.on_read = seal
    out, err, code = _shell(indexed, "grep -rl needle /m", keep)
    assert code == 2 and b"f097.txt" in err
    assert out.count(b"\n") == 49
    assert "sub/f097.txt" not in indexed.reads


def test_a_file_a_batch_leaves_out_is_asked_for_no_more_often():
    indexed = IndexedStore(batched=True, bounded=True, leaves_out="f004.txt")
    assert _found(indexed) == 50
    # Once among the files after it, once as the file being read.
    asked = [name for names in indexed.together for name in names]
    assert asked.count("f004.txt") == 2
    assert indexed.reads == ["f004.txt"]


@pytest.mark.parametrize("covers", [True, False])
def test_a_folder_the_answer_names_is_not_read(covers):
    indexed = IndexedStore(bounded=True, sized=False, covers=covers)
    # A depth limit has the walk list each folder by itself.
    assert _found(indexed, "rg -l --max-depth 5 needle /m") == 50
    assert "sub" not in indexed.reads
    assert _together(indexed)


def test_a_folder_the_answer_names_is_not_named_to_read_ahead(monkeypatch):
    named: list[str] = []
    reads_next = ReadAhead.reads_next

    def spied(self, path, stat):
        named.append(path.virtual)
        reads_next(self, path, stat)

    monkeypatch.setattr(ReadAhead, "reads_next", spied)
    assert _found(IndexedStore(bounded=True, sized=False)) == 50
    assert len(named) == 50
    assert "/m/sub" not in named


@pytest.mark.parametrize("covers", [True, False])
def test_an_older_hook_beside_an_answered_folder_reads_none_ahead(covers):
    indexed = IndexedStore(older=True, declines="other", covers=covers)
    indexed._store.dirs.add("/other")
    for i in range(20):
        indexed._store.files[f"/other/g{i}"] = b"needle\n"
    assert _found(indexed, "grep -rl needle /m/other /m/sub") == 45
    assert indexed.peak == 1


def test_a_folder_walked_beside_a_pruned_one_reads_only_its_hits():
    indexed = IndexedStore(inline=10)
    indexed._store.dirs.add("/other")
    for i in range(40):
        indexed._store.files[f"/other/g{i}"] = (
            b"needle\n" if i % 2 else b"nothing\n"
        )
    # A link below a folder has the walk list it.
    out, err, _ = _shell(
        indexed,
        "grep -rl needle /m/other /m/sub",
        lambda ws: ws.shell("ln -s g1 /m/other/link"),
    )
    assert err == b""
    assert out.count(b"\n") == 45
    # 20 + 25 hits, less 10 whose bytes came in each folder's answer.
    assert len(set(indexed.reads)) == len(indexed.reads) == 25
    assert _together(indexed)


def test_any_number_of_hits_is_read_together():
    indexed = IndexedStore()
    for i in range(600):
        indexed._store.files[f"/sub/n{i}"] = b"needle\n"
    out, _, _ = _shell(indexed, "grep -rl needle /m | wc -l")
    assert out.strip() == b"650"
    assert len(set(indexed.reads)) == len(indexed.reads) == 650
    assert _together(indexed)


def test_every_one_of_many_folders_is_read_together():
    indexed = IndexedStore()
    indexed._store.files.clear()
    peaks = [0] * 20
    for d in range(20):
        indexed._store.dirs.add(f"/d{d}")
        for i in range(20):
            indexed._store.files[f"/d{d}/f{i}"] = b"needle\n"

    def note() -> None:
        folder = int(re.match(r"d(\d+)", indexed.reads[-1])[1])
        peaks[folder] = max(peaks[folder], indexed.running)

    indexed.on_read = note
    _shell(indexed, "grep -rl needle /m/d*")
    assert len(set(indexed.reads)) == len(indexed.reads) == 400
    assert all(1 < peak <= WIDTH for peak in peaks)


class FileAFolderStore(IndexedStore):
    """Folders of one file each, listed one by one, and all of them before a
    file is read. The first file has more lines than a command prints."""

    def __init__(self) -> None:
        super().__init__(covers=False)
        self.listed = 0
        self._store.files.clear()
        for i in range(150):
            self._store.dirs.add(f"/d{i:03}")
            text = b"needle\n" * (1 if i else 3000)
            self._store.files[f"/d{i:03}/f"] = text

    def supports(self, name):
        return name != "read_tree" and super().supports(name)

    async def readdir(self, path):
        self.listed += 1
        return await super().readdir(path)

    async def read(self, path, offset=0, size=None):
        await asyncio.sleep(1)
        return await super().read(path, offset, size)


@pytest.mark.parametrize(
    "line",
    [
        "grep -rn needle /m",
        "rg -n needle /m",
        "head -1 <(grep -rn needle /m)",
    ],
)
def test_the_walk_lists_no_further_than_the_files_it_names(line, monkeypatch):
    def listed() -> int:
        store = FileAFolderStore()

        async def run() -> None:
            ws = Workspace({"/m": (store, MountMode.WRITE)})
            try:
                await ws.shell(line)
            finally:
                await ws.close()

        run_in_virtual_time(run())
        return store.listed

    ahead = listed()
    for command in (grep, rg):
        monkeypatch.setattr(
            command,
            "look_ahead",
            lambda walk, _, *rest: look_ahead(walk, None, *rest),
        )
    alone = listed()
    assert alone < ahead <= alone + NAMED_AHEAD


def test_a_write_during_the_walk_is_what_the_command_reads():
    indexed = IndexedStore()
    made: list[Workspace] = []
    writes: list[asyncio.Task] = []

    async def keep(ws: Workspace) -> None:
        made.append(ws)

    def write() -> None:
        if not writes:
            line = made[0].shell("echo gone > /m/sub/f097.txt")
            writes.append(asyncio.ensure_future(line))

    indexed.on_read = write
    out, err, _ = _shell(indexed, "grep -rl needle /m", keep)
    assert writes[0].done()
    assert err == b""
    assert b"/m/sub/f001.txt" in out
    assert b"/m/sub/f097.txt" not in out
