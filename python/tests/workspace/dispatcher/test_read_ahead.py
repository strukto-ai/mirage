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
from collections.abc import AsyncIterator
from unittest.mock import AsyncMock, patch

import pytest

from mirage.cache.errors import Unshared
from mirage.cache.file.config import CacheConfig
from mirage.context import (
    reset_caller,
    set_current_session,
)
from mirage.policy import Action, Policy, VfsResultContext
from mirage.types import (
    FileStat,
    FileType,
    HiddenPaths,
    MountMode,
    Visibility,
)
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.read_ahead import answered
from mirage.workspace.planner.constants import READ_AHEAD_BYTES
from mirage.workspace.session import SessionState
from tests.fixtures.dispatched_ops import DenyLocked, by_command, path_of
from tests.fixtures.vfs_io import BatchedRAM, HeldRAM


@pytest.mark.asyncio
async def test_a_failed_read_ahead_batch_is_not_shared():
    batch: asyncio.Future[dict[str, bytes]] = (
        asyncio.get_running_loop().create_future()
    )
    batch.set_exception(OSError("batch down"))
    with pytest.raises(Unshared):
        await answered(batch, "/tape/a.txt")


@pytest.mark.asyncio
async def test_a_read_ahead_keeps_what_one_batch_answers():
    vfs = BatchedRAM()
    session = SessionState(
        session_id="agent",
        visibility=Visibility(paths=HiddenPaths(paths=("/r/secret",))),
    )
    token = set_current_session(session)
    try:
        with Workspace({"/r/": vfs}, cache=CacheConfig()) as ws:
            await ws.dispatch(
                "batch_read",
                path_of("/r/a"),
                paths=[path_of("/r/b"), path_of("/r/secret/c")],
            )
            data, _ = await ws.dispatch("read", path_of("/r/b"))
    finally:
        reset_caller(token)
    assert vfs.batches == [["/r/a", "/r/b"]]
    assert (data, vfs.reads) == (b"b\n", [])


@pytest.mark.asyncio
async def test_a_read_ahead_reads_only_the_files_listed_small():
    vfs = BatchedRAM(batched=False)
    vfs._store.files["/big"] = b"x" * (READ_AHEAD_BYTES + 1)
    ws = Workspace({"/r/": vfs}, cache=CacheConfig())
    try:
        await ws.mount("/r/").index.set_dir(
            "/r",
            [
                (n, FileStat(name=n, type=FileType.FILE, size=s))
                for n, s in [("a", 2), ("big", READ_AHEAD_BYTES + 1)]
            ],
        )
        await ws.dispatch(
            "batch_read",
            path_of("/r/a"),
            paths=[path_of("/r/big"), path_of("/r/b")],
        )
        assert vfs.reads == ["/r/a"]
        await ws.dispatch("read", path_of("/r/a"))
        assert vfs.reads == ["/r/a"]
    finally:
        await ws.close()


class OneReadAtATime(BatchedRAM):
    concurrent_reads = 1

    def __init__(self) -> None:
        super().__init__(batched=False)
        self._store.files.update({"/c": b"c\n", "/d": b"d\n"})
        self.running = 0
        self.most = 0

    async def read(self, path, offset=0, size=None):
        self.running += 1
        self.most = max(self.most, self.running)
        try:
            await asyncio.sleep(0)
            return await super().read(path, offset, size)
        finally:
            self.running -= 1


@pytest.mark.asyncio
async def test_a_read_ahead_reads_each_file_as_many_at_once_as_its_mount():
    vfs = OneReadAtATime()
    ws = Workspace({"/r/": vfs}, cache=CacheConfig())
    try:
        await ws.mount("/r/").index.set_dir(
            "/r",
            [
                (n, FileStat(name=n, type=FileType.FILE, size=2))
                for n in "abcd"
            ],
        )
        await ws.dispatch(
            "batch_read",
            path_of("/r/a"),
            paths=[path_of(f"/r/{n}") for n in "bcd"],
        )
        assert sorted(vfs.reads) == ["/r/a", "/r/b", "/r/c", "/r/d"]
        assert vfs.most == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_read_ahead_skips_cache_probes_for_known_directories():
    vfs = BatchedRAM()
    vfs._store.dirs.add("/empty")
    ws = Workspace({"/r": vfs}, cache=CacheConfig())
    try:
        await ws.mount("/r").index.set_dir(
            "/r",
            [
                ("a", FileStat(name="a", type=FileType.FILE, size=2)),
                ("secret", FileStat(name="secret", type=FileType.DIRECTORY)),
                ("empty", FileStat(name="empty", type=FileType.DIRECTORY)),
            ],
        )
        exists = AsyncMock(wraps=ws.cache.exists)
        ws.cache.exists = exists
        await ws.dispatch(
            "batch_read",
            path_of("/r/a"),
            paths=[path_of("/r/secret"), path_of("/r/empty")],
        )
        assert [call.args[0] for call in exists.call_args_list] == ["/r/a"]
        assert vfs.batches == [["/r/a"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_warm_read_ahead_batches_metadata_lookups():
    vfs = BatchedRAM()
    ws = Workspace({"/r": vfs}, cache=CacheConfig())
    try:
        await ws.dispatch(
            "batch_read", path_of("/r/a"), paths=[path_of("/r/b")]
        )
        index = ws.mount("/r").index
        with patch.object(index, "get_many", wraps=index.get_many) as lookup:
            await ws.dispatch(
                "batch_read", path_of("/r/a"), paths=[path_of("/r/b")]
            )
        lookup.assert_awaited_once_with(["/r/a", "/r/b"])
        assert vfs.batches == [["/r/a", "/r/b"]]
        data, _ = await ws.dispatch("read", path_of("/r/a"))
        assert data == b"a\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_read_ahead_fetches_nothing_a_policy_could_refuse():
    vfs = BatchedRAM()
    with Workspace({"/r/": vfs}, policies=[DenyLocked()]) as ws:
        await ws.dispatch(
            "batch_read", path_of("/r/a"), paths=[path_of("/r/b")]
        )
    assert (vfs.batches, vfs.reads) == ([], [])


def _sized(**sizes: int) -> dict[str, FileStat]:
    """What a command's listing found at each file under ``/r``.

    Args:
        **sizes (int): each file's size, by name.
    """
    return {
        f"/r/{name}": FileStat(name=name, type=FileType.FILE, size=size)
        for name, size in sizes.items()
    }


class _ScopingGate:
    """An EntryGate whose path rule reaches one path."""

    scoped = True
    granted = ()
    judged: frozenset[str] = frozenset()

    def __init__(self, scope: str) -> None:
        self.scope = scope

    def check(self, virtual: str) -> None:
        return None

    def scopes(self, virtual: str) -> bool:
        return virtual == self.scope


class SeenReads(Policy):
    async def post_vfs(self, ctx: VfsResultContext) -> Action | None:
        return None


@pytest.mark.asyncio
@pytest.mark.parametrize("batched", [True, False])
async def test_a_read_ahead_on_a_local_mount_holds_each_file_for_one_read(
    batched,
):
    # One batch where the store reads one, each file read in turn where not.
    vfs = HeldRAM(batched)
    with Workspace({"/r/": vfs}) as ws:
        batch, _ = await ws.dispatch(
            "batch_read",
            path_of("/r/a"),
            paths=[path_of("/r/b")],
            stats=_sized(a=2, b=2),
        )
    assert (batch.kept, batch.holds) == (False, True)
    assert (vfs.batches, vfs.reads) == (
        ([["/r/a", "/r/b"]], []) if batched else ([], ["/r/a", "/r/b"])
    )
    assert (batch.take("/r/a"), batch.take("/r/a")) == (b"a\n", None)
    assert batch.take("/r/b") == b"b\n"


@pytest.mark.asyncio
async def test_a_write_since_the_read_ahead_drops_the_held_file():
    vfs = HeldRAM()
    with Workspace({"/r/": vfs}, mode=MountMode.WRITE) as ws:
        batch, _ = await ws.dispatch(
            "batch_read",
            path_of("/r/a"),
            paths=[path_of("/r/b")],
            stats=_sized(a=2, b=2),
        )
        await ws.dispatch("write", path_of("/r/b"), data=b"new\n")
        data, _ = await ws.dispatch("read", path_of("/r/b"))
    assert (batch.take("/r/a"), batch.take("/r/b")) == (b"a\n", None)
    assert data == b"new\n"


@pytest.mark.asyncio
async def test_a_copy_since_the_read_ahead_keeps_its_held_source():
    # A copy changes only what it writes: its source is still the held
    # bytes, its destination is not.
    vfs = HeldRAM()
    with Workspace({"/r/": vfs}, mode=MountMode.WRITE) as ws:
        batch, _ = await ws.dispatch(
            "batch_read",
            path_of("/r/a"),
            paths=[path_of("/r/b")],
            stats=_sized(a=2, b=2),
        )
        await ws.dispatch("copy", path_of("/r/a"), dst=path_of("/r/b"))
    assert (batch.take("/r/a"), batch.take("/r/b")) == (b"a\n", None)


@pytest.mark.asyncio
async def test_a_read_ahead_across_mounts_holds_one_batch_of_bytes():
    # The room is the batch's, not each mount's: a file on the second mount
    # past what the first left is left to its own read.
    size = READ_AHEAD_BYTES // 2 + 1
    first, second = HeldRAM(batched=False), HeldRAM(batched=False)
    first._store.files["/big"] = b"x" * size
    second._store.files["/big"] = b"y" * size
    stats = {
        f"/{m}/big": FileStat(name="big", type=FileType.FILE, size=size)
        for m in ("r", "s")
    }
    with Workspace({"/r/": first, "/s/": second}) as ws:
        batch, _ = await ws.dispatch(
            "batch_read",
            path_of("/r/big"),
            paths=[path_of("/s/big")],
            stats=stats,
        )
    assert (sorted(batch.held), second.reads) == (["/r/big"], [])


@pytest.mark.asyncio
async def test_a_link_changed_since_the_read_ahead_drops_the_held_files():
    # /r/one reaches /r/a through /r/two; pointing /r/two at /r/b changes
    # neither the name read nor the file it reached, and the read must
    # still follow the link as it now stands.
    vfs = HeldRAM()
    with Workspace({"/r/": vfs}, mode=MountMode.WRITE) as ws:
        await ws.dispatch("symlink", path_of("/r/two"), target="/r/a")
        await ws.dispatch("symlink", path_of("/r/one"), target="/r/two")
        batch, _ = await ws.dispatch(
            "batch_read",
            path_of("/r/one"),
            paths=[path_of("/r/b")],
            stats=_sized(one=2, b=2),
        )
        assert sorted(batch.held) == ["/r/b", "/r/one"]
        await ws.dispatch("unlink", path_of("/r/two"))
        await ws.dispatch("symlink", path_of("/r/two"), target="/r/b")
        data, _ = await ws.dispatch("read", path_of("/r/one"))
    assert (batch.take("/r/one"), batch.take("/r/b")) == (None, None)
    assert data == b"b\n"


@pytest.mark.asyncio
async def test_a_streamed_write_drops_the_held_file_as_it_starts():
    # The write has landed a chunk and waits for the next: the held bytes
    # are what the file held before it, so none is handed out.
    vfs = HeldRAM()
    landed = asyncio.Event()
    finish = asyncio.Event()

    async def body() -> AsyncIterator[bytes]:
        yield b"ne"
        landed.set()
        await finish.wait()
        yield b"w\n"

    with Workspace({"/r/": vfs}, mode=MountMode.WRITE) as ws:
        batch, _ = await ws.dispatch(
            "batch_read",
            path_of("/r/a"),
            paths=[path_of("/r/b")],
            stats=_sized(a=2, b=2),
        )
        writing = asyncio.ensure_future(
            ws.dispatch("write", path_of("/r/b"), data=body())
        )
        await landed.wait()
        taken = batch.take("/r/b")
        finish.set()
        await writing
    assert (batch.take("/r/a"), taken) == (b"a\n", None)


@pytest.mark.asyncio
async def test_a_read_ahead_holds_no_hidden_ruled_unsized_or_empty_file():
    # A hidden or ruled file is left to a read the checks refuse, one no
    # listing sized to its own read, and an empty one to the read that
    # asks whether a directory is there.
    vfs = HeldRAM(batched=False)
    vfs._store.files.update({"/d": b"d\n", "/e": b""})
    session = SessionState(
        session_id="agent",
        visibility=Visibility(paths=HiddenPaths(paths=("/r/secret",))),
    )
    token = set_current_session(session)
    try:
        with Workspace({"/r/": vfs}) as ws:
            batch, _ = await ws.dispatch(
                "batch_read",
                path_of("/r/a"),
                paths=[
                    path_of(p) for p in ("/r/secret/c", "/r/b", "/r/d", "/r/e")
                ],
                stats={
                    **_sized(a=2, d=2, e=0),
                    "/r/secret/c": FileStat(
                        name="c", type=FileType.FILE, size=2
                    ),
                },
                caller=by_command(_ScopingGate("/r/d")),
            )
    finally:
        reset_caller(token)
    assert (batch.holds, vfs.reads, sorted(batch.held)) == (
        True,
        ["/r/a"],
        ["/r/a"],
    )


@pytest.mark.asyncio
async def test_a_read_ahead_holds_nothing_a_policy_could_judge():
    # A coded pre_vfs policy keeps the read-ahead from reading at all, and
    # a post_vfs one from holding what its reads would judge.
    for policy in (DenyLocked(), SeenReads()):
        vfs = HeldRAM(batched=False)
        with Workspace({"/r/": vfs}, policies=[policy]) as ws:
            batch, _ = await ws.dispatch(
                "batch_read",
                path_of("/r/a"),
                paths=[path_of("/r/b")],
                stats=_sized(a=2, b=2),
            )
        assert (batch.holds, batch.held, vfs.reads) == (False, {}, [])


@pytest.mark.asyncio
async def test_a_read_ahead_holds_no_file_the_read_cache_answers():
    # A local mount that keeps reads too serves each read from its read
    # cache, which may hold a copy older than the store.
    vfs = HeldRAM(batched=False)
    vfs.caches_reads = True
    with Workspace({"/r/": vfs}, cache=CacheConfig()) as ws:
        batch, _ = await ws.dispatch(
            "batch_read",
            path_of("/r/a"),
            paths=[path_of("/r/b")],
            stats=_sized(a=2, b=2),
        )
    assert (batch.holds, batch.held, vfs.reads) == (False, {}, [])
