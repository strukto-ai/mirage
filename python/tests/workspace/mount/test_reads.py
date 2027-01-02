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
from collections.abc import AsyncIterator

import pytest

from mirage.cache.context import read_versioned
from mirage.errors.fs import MissingPathError, enoent
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.types import ByteSource
from mirage.observe.context import (
    RecordingScope,
    command_records,
    record_stream,
)
from mirage.types import FileEntry, FileStat, FileType, MountMode, PathSpec
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.mount.mount import MountEntry
from tests.fixtures.mounted_reads import ReadsMany


class _OpenStream:
    """A stream that holds something open before it is pulled."""

    def __init__(self) -> None:
        self.closed = 0

    def __aiter__(self) -> "_OpenStream":
        return self

    async def __anext__(self) -> bytes:
        return b"x\n"

    async def aclose(self) -> None:
        self.closed += 1


class _EagerFollow(RAMVFS):
    def __init__(self) -> None:
        super().__init__()
        self.opened = _OpenStream()

    async def follow(self, path: PathSpec, n: int, interval: float):
        return self.opened


@pytest.mark.asyncio
async def test_a_stream_closed_before_its_first_pull_closes_its_source():
    vfs = _EagerFollow()
    mount = MountEntry("/", vfs, MountMode.WRITE)
    stream = await mount.call("follow", "/a.txt", 1, 1.0)
    await stream.aclose()
    assert vfs.opened.closed >= 1


@pytest.mark.asyncio
async def test_a_pulled_stream_closes_its_source_once_through_the_wrappers():
    vfs = _EagerFollow()
    mount = MountEntry("/", vfs, MountMode.WRITE)
    stream = await mount.call("follow", "/a.txt", 1, 1.0)
    assert await anext(stream) == b"x\n"
    await stream.aclose()
    assert vfs.opened.closed >= 1


async def _versioned(data: bytes, path: PathSpec) -> AsyncIterator[bytes]:
    rec = record_stream("read", path.virtual, "ram")
    if rec is not None:
        rec.fingerprint = "v1"
    yield data


class _VersionedStream(RAMVFS):
    """Answers a whole read with a stream that records its version."""

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if offset or size is not None:
            return await super().read(path, offset, size)
        return _versioned(await super().read(path), path)


# A read-modify-write sends the version of the bytes it read, so a whole
# read collected from a stream carries the version the stream recorded.
@pytest.mark.asyncio
async def test_a_collected_stream_hands_its_version_to_the_bytes():
    vfs = _VersionedStream()
    vfs._store.files["/f"] = b"old"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    try:
        mount = ws.mount("/m")
        data, version = await read_versioned(
            PathSpec.from_str_path("/m/f"), lambda: mount.call("read", "/m/f")
        )
        assert (data, version) == (b"old", "v1")
    finally:
        await ws.close()


# A rewrite's write proves the copy it extends by the read before it, so a
# read collected from a stream leaves its record in the block around it.
@pytest.mark.asyncio
async def test_a_collected_read_stays_in_the_records_around_it():
    vfs = _VersionedStream()
    vfs._store.files["/f"] = b"old"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    scope = RecordingScope()
    try:
        with command_records() as mine:
            await ws.mount("/m").call("read", "/m/f")
        assert ("read", "v1") in [(r.op, r.fingerprint) for r in mine]
    finally:
        scope.close()
        await ws.close()


class _Racing(RAMVFS):
    """Numbers each whole read's version and holds the first one open
    until ``gate`` is set."""

    def __init__(self) -> None:
        super().__init__()
        self.calls = 0
        self.started = asyncio.Event()
        self.gate = asyncio.Event()

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if offset or size is not None:
            return await super().read(path, offset, size)
        self.calls += 1
        if self.calls == 1:
            self.started.set()
        return self._numbered(path, self.calls)

    async def _numbered(self, path: PathSpec, n: int) -> AsyncIterator[bytes]:
        rec = record_stream("read", path.virtual, "ram")
        if rec is not None:
            rec.fingerprint = f"v{n}"
        if n == 1:
            await self.gate.wait()
        yield f"bytes{n}".encode()


# Two reads of one file in one command share its records; the one that
# finishes last still labels its bytes with its own version.
@pytest.mark.asyncio
async def test_parallel_collected_reads_keep_their_own_versions():
    vfs = _Racing()
    vfs._store.files["/f"] = b"x"
    ws = Workspace({"/m": vfs}, mode=MountMode.WRITE)
    mount = ws.mount("/m")
    path = PathSpec.from_str_path("/m/f")
    scope = RecordingScope()
    try:
        with command_records():
            first = asyncio.create_task(
                read_versioned(path, lambda: mount.call("read", "/m/f"))
            )
            await vfs.started.wait()
            second = await read_versioned(
                path, lambda: mount.call("read", "/m/f")
            )
            vfs.gate.set()
            older = await first
        assert (older, second) == ((b"bytes1", "v1"), (b"bytes2", "v2"))
    finally:
        scope.close()
        await ws.close()


class _Built(VFS):
    """Answers a whole read with bytes built for it, as a renderer does."""

    name = "built"

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        return b"x" * 16


@pytest.mark.asyncio
async def test_a_whole_read_built_fresh_must_fit_in_what_is_left():
    built = MountEntry("/b/", _Built())
    ram = RAMVFS()
    ram._store.files["/f"] = b"x" * 16
    stored = MountEntry("/r/", ram)
    budget = MemoryBudget(8, lambda: 0)
    with pytest.raises(MemoryExhausted):
        await run_with_memory(budget, built.call("read", "/b/f"))
    with pytest.raises(MemoryExhausted):
        await run_with_memory(budget, built.call("read", "/b/f", size=1))
    assert await run_with_memory(budget, stored.call("read", "/r/f")) == (
        b"x" * 16
    )


class _WindowStream(VFS):
    name = "window_stream"
    closed = 0

    async def read(self, path: PathSpec) -> AsyncIterator[bytes]:
        try:
            rec = record_stream("read", path.virtual, self.name)
            if rec is not None:
                rec.fingerprint = "v1"
            yield b"abc"
            yield b"def"
            raise AssertionError("read past the requested window")
        finally:
            self.closed += 1


@pytest.mark.asyncio
async def test_an_unranged_stream_closes_at_the_window_end() -> None:
    vfs = _WindowStream()
    mount = MountEntry("/s/", vfs)
    path = PathSpec.from_str_path("/s/f")
    budget = MemoryBudget(2, lambda: 0)
    data, version = await read_versioned(
        path,
        lambda: run_with_memory(
            budget, mount.call("read", path, offset=2, size=2)
        ),
    )
    assert (data, version, vfs.closed) == (b"cd", None, 1)
    with pytest.raises(MemoryExhausted):
        await run_with_memory(
            budget, mount.call("read", path, offset=2, size=3)
        )
    assert vfs.closed == 2


class _FailingRAM(RAMVFS):
    """A RAM mount whose read of one file fails."""

    async def read(self, path, offset=0, size=None):
        if path.virtual.endswith("/bad"):
            raise OSError(errno.EIO, "unreadable", path.virtual)
        return await super().read(path, offset, size)


@pytest.mark.asyncio
async def test_a_batch_read_without_one_on_the_vfs_reads_each_file():
    # The VFS reads no batch, so each file is read as its own read would
    # read it; one longer than the limit, and one whose read fails, is left
    # for that read.
    vfs = _FailingRAM()
    vfs._store.files.update(
        {"/a": b"a\n", "/big": b"x" * 9, "/bad": b"b\n", "/e": b""}
    )
    mount = MountEntry("/d/", vfs)
    assert not vfs.supports("batch_read")
    read = await mount.batch_read(["/d/a", "/d/big", "/d/bad", "/d/e"], 8)
    assert read == {"/d/a": b"a\n", "/d/e": b""}


class _CountedRAM(RAMVFS):
    """A RAM mount that counts its reads, local or a store read at once."""

    concurrent_reads = 4

    def __init__(self, local: bool) -> None:
        super().__init__()
        self.local = local
        self.reads: list[str] = []

    async def read(self, path, offset=0, size=None):
        self.reads.append(path.virtual)
        # Scheduler turns, no time: a store read at once has its three reads
        # under way together before any lands.
        for _ in range(100):
            if self.local or len(self.reads) >= 3:
                break
            await asyncio.sleep(0)
        return await super().read(path, offset, size)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "local, read",
    [(True, ["/d/a", "/d/b"]), (False, ["/d/a", "/d/b", "/d/c"])],
    ids=["one-at-a-time", "at-once"],
)
async def test_a_batch_read_starts_no_file_past_its_total_and_keeps_each(
    local, read
):
    # Read one after another, the batch starts no file once what it kept
    # reaches its total; read at once, each file fetched is kept, so none
    # is read again by its own read.
    vfs = _CountedRAM(local)
    vfs._store.files.update({f"/{name}": b"x" * 6 for name in "abc"})
    mount = MountEntry("/d/", vfs)
    kept = await mount.batch_read(["/d/a", "/d/b", "/d/c"], 8, 0, 10)
    assert sorted(kept) == read
    assert sorted(vfs.reads) == read


class _Shrinking(VFS):
    """Reads one file after another; reading b fails after the workspace's
    stores grow by 5 bytes."""

    name = "shrinking"
    local = True

    def __init__(self, used: list[int]) -> None:
        super().__init__()
        self.used = used

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if path.virtual == "/d/b":
            self.used[0] = 5
            raise enoent(path.virtual)
        return b"x" * 6


@pytest.mark.asyncio
async def test_a_batch_read_keeps_only_what_still_fits_once_its_reads_end():
    # a fit when it arrived, but the stores grew while b was read: once
    # the reads end, what is kept must fit in what is left now.
    used = [0]
    mount = MountEntry("/d/", _Shrinking(used))
    budget = MemoryBudget(10, lambda: used[0])
    kept = await run_with_memory(
        budget, mount.batch_read(["/d/a", "/d/b"], 8, 0, 10)
    )
    assert kept == {}


class _Streamed(VFS):
    """Answers a whole read as a stream, 16 bytes in four chunks, each one
    a round trip after the last."""

    name = "streamed"

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> AsyncIterator[bytes]:
        for _ in range(4):
            await asyncio.sleep(0)
            yield b"x" * 4


@pytest.mark.asyncio
async def test_a_batch_read_leaves_out_what_its_own_read_could_not_fit():
    # The files a batch reads must fit together, beside what the batch
    # already holds, in what the workspace has left, as one file must for
    # its own read, so a read of one left out meets the refusal; what a RAM
    # store holds is already counted. The store is not local, so the batch
    # asks for f and g at once and their chunks arrive in turn: once both
    # are 12 bytes in, f's last would take the bytes built past the 24
    # left, counting g's still arriving, so f is left out, and its bytes go
    # with it, which leaves room for g's last.
    ram = RAMVFS()
    ram._store.files.update({"/f": b"x" * 16, "/g": b"x" * 16})
    one = MemoryBudget(8, lambda: 0)
    both = MemoryBudget(24, lambda: 0)
    built = MountEntry("/b/", _Built())
    streamed = MountEntry("/s/", _Streamed())
    stored = MountEntry("/r/", ram)
    assert await run_with_memory(one, built.batch_read(["/b/f"], 64)) == {}
    assert await run_with_memory(one, streamed.batch_read(["/s/f"], 64)) == {}
    assert await run_with_memory(
        both, built.batch_read(["/b/f", "/b/g"], 64)
    ) == {"/b/f": b"x" * 16}
    assert (
        await run_with_memory(both, built.batch_read(["/b/f"], 64, 16)) == {}
    )
    assert await run_with_memory(
        both, streamed.batch_read(["/s/f", "/s/g"], 64)
    ) == {"/s/g": b"x" * 16}
    assert await run_with_memory(
        one, stored.batch_read(["/r/f", "/r/g"], 64)
    ) == {"/r/f": b"x" * 16, "/r/g": b"x" * 16}
    assert await streamed.batch_read(["/s/f"], 64) == {"/s/f": b"x" * 16}


class _Remote(VFS):
    """A store whose reads each wait a round trip; counts how many of them
    are out at once."""

    name = "remote"
    concurrent_reads = 3

    def __init__(self) -> None:
        super().__init__()
        self.out = 0
        self.most = 0

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        self.out += 1
        self.most = max(self.most, self.out)
        await asyncio.sleep(0)
        self.out -= 1
        return b"x"


class _Local(_Remote):
    """The same store, holding its data locally."""

    local = True


@pytest.mark.asyncio
async def test_a_batch_read_asks_a_store_for_as_many_as_it_reads_at_once():
    # Each read of a store that is not local waits a round trip, so a batch
    # with no batch read of its own asks it for its concurrent_reads files
    # at once; a local one is read a file after another.
    paths = [f"/d/f{i}" for i in range(7)]
    remote, local = _Remote(), _Local()
    assert await MountEntry("/d/", remote).batch_read(paths, 64) == {
        p: b"x" for p in paths
    }
    assert await MountEntry("/d/", local).batch_read(paths, 64) == {
        p: b"x" for p in paths
    }
    assert (remote.most, local.most) == (3, 1)


class _Batched(VFS):
    """Reads a batch itself, keeping the room each batch read was handed."""

    name = "batched"

    def __init__(self) -> None:
        super().__init__()
        self.rooms: list[int | None] = []

    async def batch_read(
        self, paths: list[PathSpec], limit: int, room: int | None = None
    ) -> dict[str, bytes]:
        self.rooms.append(room)
        return {p.virtual: b"x" for p in paths}


@pytest.mark.asyncio
async def test_a_batch_read_hands_its_vfs_the_room_its_files_must_fit():
    # A VFS that reads a batch itself is handed what the workspace has left
    # beside what the batch already holds, and no bound without a budget.
    vfs = _Batched()
    mount = MountEntry("/b/", vfs)
    budget = MemoryBudget(24, lambda: 0)
    assert await run_with_memory(
        budget, mount.batch_read(["/b/f"], 64, 16)
    ) == {"/b/f": b"x"}
    await mount.batch_read(["/b/f"], 64, 16)
    assert vfs.rooms == [8, None]


class _StoresGrow(VFS):
    """Reads a batch whole, taking no room, while the workspace's stores
    grow by ``grows`` bytes."""

    name = "grows"

    def __init__(self, files: dict[str, bytes], grows: int) -> None:
        super().__init__()
        self.files = files
        self.grows = grows
        self.held = 0

    async def batch_read(
        self, paths: list[PathSpec], limit: int
    ) -> dict[str, bytes]:
        self.held += self.grows
        return {p.virtual: self.files[p.virtual] for p in paths}


@pytest.mark.asyncio
async def test_a_batch_read_keeps_what_fits_in_the_room_left_once_it_is_done():
    # The stores grew by 10 bytes while the VFS read, so of what it answers
    # the mount keeps, in the order asked, only what fits beside the 16 the
    # batch holds in the 22 left now: /g/a, then /g/c after /g/b no longer
    # fits.
    vfs = _StoresGrow(
        {"/g/a": b"a" * 4, "/g/b": b"b" * 8, "/g/c": b"c" * 2}, 10
    )
    mount = MountEntry("/g/", vfs)
    budget = MemoryBudget(32, lambda: vfs.held)
    got = await run_with_memory(
        budget, mount.batch_read(["/g/a", "/g/b", "/g/c"], 64, 16)
    )
    assert got == {"/g/a": b"a" * 4, "/g/c": b"c" * 2}


@pytest.mark.asyncio
async def test_a_read_many_batch_keeps_only_what_fits_its_total() -> None:
    # Each file fits the per-file limit; with a total of 1000 bytes, /m/b no
    # longer fits beside /m/a, and /m/c after it still does.
    vfs = ReadsMany({"a": b"a" * 600, "b": b"b" * 600, "c": b"c"})
    mount = MountEntry("/m/", vfs)
    paths = ["/m/a", "/m/b", "/m/c"]
    assert sorted(await mount.batch_read(paths, 1000)) == paths
    assert sorted(await mount.batch_read(paths, 1000, 0, 1000)) == [
        "/m/a",
        "/m/c",
    ]
    # With no room left the store is not asked at all.
    assert await mount.batch_read(paths, 1000, 0, 0) == {}
    assert vfs.asked == 2


@pytest.mark.asyncio
async def test_a_read_many_batch_skips_a_file_past_its_limit_first() -> None:
    # /m/a is past the per-file limit, so it takes none of the 2000 bytes the
    # batch may hold and /m/b still fits.
    vfs = ReadsMany({"a": b"a" * 1500, "b": b"b" * 600})
    mount = MountEntry("/m/", vfs)
    assert list(await mount.batch_read(["/m/a", "/m/b"], 1000)) == ["/m/b"]


@pytest.mark.asyncio
async def test_a_read_many_batch_records_each_file_with_its_version() -> None:
    # The fingerprint keeps the cache's copy checkable; the revision pins a
    # snapshot to what was read.
    mount = MountEntry("/m/", ReadsMany({"a": b"a\n", "b": b"b\n"}))
    scope = RecordingScope()
    try:
        await mount.batch_read(["/m/a", "/m/b"], 1000)
    finally:
        scope.close()
    assert [
        (r.op, r.path, r.fingerprint, r.revision) for r in scope.records
    ] == [
        ("read", "/m/a", "v-a", "r-a"),
        ("read", "/m/b", "v-b", "r-b"),
    ]


@pytest.mark.asyncio
async def test_rows_a_listing_answers_count_toward_the_batchs_memory(
    monkeypatch,
) -> None:
    class Lists(ReadsMany):
        async def readdir(self, path: PathSpec) -> list[FileStat]:
            return [
                FileStat(name=name, type=FileType.FILE, size=len(data))
                for name, data in self.files.items()
            ]

    vfs = Lists({f"file-{n}": b"x" * n for n in range(8)})
    mount = MountEntry("/m/", vfs)
    await mount.call("readdir", "/m")
    monkeypatch.setattr(
        type(mount.index), "listed_this_command", lambda *_: True
    )
    paths = [f"/m/file-{n}" for n in range(8)]

    async def rows(room: int) -> list[FileEntry | MissingPathError] | None:
        return await run_with_memory(
            MemoryBudget(room, lambda: 0),
            mount.read_many(paths, room, 0, None, explicit=True),
        )

    found = await rows(1 << 20)
    assert found is not None
    assert [(row.path.virtual, row.stat.size) for row in found] == [
        (path, n) for n, path in enumerate(paths)
    ]
    with pytest.raises(MemoryExhausted):
        await rows(64)
    assert vfs.asked == 0
