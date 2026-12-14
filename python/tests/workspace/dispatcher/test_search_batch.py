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

from collections.abc import AsyncIterator, Awaitable, Callable
from datetime import UTC, datetime
from typing import Any

import pytest

from mirage.commands.builtin.generic_bind.factory import generic_reading
from mirage.context import reset_caller, set_current_session
from mirage.observe.context import RecordingScope
from mirage.policy import Policy, VfsResultContext
from mirage.types import (
    FileChangeKind,
    FileEntry,
    FileEvent,
    FileStat,
    FileType,
    HiddenPaths,
    MountMode,
    PathSpec,
    Visibility,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.search_batch import SearchBatch
from mirage.workspace.session import SessionState


class IndexedRAM(RAMVFS):
    search_covers_tree = True

    def __init__(self, hits: list[FileEntry]) -> None:
        super().__init__()
        self.hits = hits

        self.before_yield: Callable[[], Awaitable[None]] | None = None
        self.searches = 0

    async def search_files(
        self, scope: PathSpec, **kwargs: Any
    ) -> AsyncIterator[FileEntry]:
        self.searches += 1
        return self.candidates()

    async def candidates(self) -> AsyncIterator[FileEntry]:
        if self.before_yield is not None:
            await self.before_yield()
        for entry in self.hits:
            yield entry


def hit(
    virtual: str, key: str, data: bytes = b"apple", revision: str | None = None
) -> FileEntry:
    return FileEntry(
        PathSpec.from_str_path(virtual, vfs_path=key),
        FileStat(
            name=key.rsplit("/", 1)[-1],
            type=FileType.FILE,
            size=len(data),
            revision=revision,
        ),
        data,
    )


async def search(ws: Workspace, scope: str) -> SearchBatch:
    batch, _ = await ws.dispatch(
        "search_files",
        PathSpec.from_str_path(scope),
        texts=("apple",),
        inline_bytes=1024,
        prune=True,
    )
    assert isinstance(batch, SearchBatch)
    return batch


@pytest.mark.asyncio
async def test_search_batch_accepts_only_admitted_fresh_entries():
    mount = IndexedRAM(
        [
            hit("/scope/a", "scope/a", revision="v1"),
            hit("/db/scope/b", "scope/b"),
            hit("/db/scope/c", "scope/c"),
        ]
    )
    ws = Workspace({"/db": (mount, MountMode.WRITE)})
    token = set_current_session(SessionState(session_id="search"))
    try:
        await ws.vfs.mkdir(PathSpec.from_str_path("/db/scope"))
        await ws.vfs.write(PathSpec.from_str_path("/db/scope/a"), b"apple")
        scope = RecordingScope()
        try:
            batch = await search(ws, "/db/scope")
            assert batch.covers_tree
            a, b, c = (
                PathSpec.from_str_path(f"/db/scope/{key}") for key in "abc"
            )
            assert a.virtual in batch.paths
            assert await batch.read(a) == b"apple"
            stat = await batch.stat(a)
            assert stat is not None and stat.size == 5
            assert stat.dev == (await ws.vfs.stat(a)).dev
            await ws.vfs.write(b, b"apple NEW")
            assert not batch.covers_tree
            assert not batch.candidates_current(b)
            assert batch.candidates_current(c)
            assert await batch.read(b) is None
            assert await batch.stat(b) is None
            assert await batch.read(c) == b"apple"
        finally:
            scope.close()
        reads = [rec for rec in scope.records if rec.op == "read"]
        assert [(rec.path, rec.bytes) for rec in reads] == [
            (a.virtual, 5),
            (c.virtual, 5),
        ]
        assert all(rec.mount_id for rec in reads)
        assert [rec.revision for rec in reads] == ["v1", None]
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_batch_filters_scope_owner_and_visibility():
    mount = IndexedRAM(
        [
            hit("/db/scope/other", "scope/a"),
            hit("/db/scope/b", "scope/b"),
            hit("/db/scope/b", "scope/b", b"banana"),
            hit("/db/scope/secret", "scope/secret"),
            hit("/db/scope/child/a", "scope/child/a"),
            hit("/db/outside", "outside"),
        ]
    )
    ws = Workspace({"/db": mount, "/db/scope/child": RAMVFS()})
    token = set_current_session(
        SessionState(
            session_id="search",
            visibility=Visibility(
                paths=HiddenPaths(paths=("/db/scope/secret",))
            ),
        )
    )
    try:
        batch = await search(ws, "/db/scope")
        assert not batch.covers_tree
        assert batch.paths == {"/db/scope/a", "/db/scope/b"}
        for virtual in batch.paths:
            path = PathSpec.from_str_path(virtual)
            assert await batch.read(path) is None
            assert await batch.stat(path) is None
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_stops_pruning_when_visibility_changes() -> None:
    ws = Workspace({"/db": IndexedRAM([hit("/db/a", "a")])})
    session = SessionState(session_id="search")
    token = set_current_session(session)
    try:
        batch = await search(ws, "/db")
        assert batch.covers_tree
        session.visibility = Visibility(paths=HiddenPaths(paths=("/db/a",)))
        assert not batch.covers_tree
        assert await batch.read(PathSpec.from_str_path("/db/a")) is None
        hidden = await search(ws, "/db")
        assert not hidden.paths
        session.visibility = Visibility()
        assert not hidden.covers_tree
        assert not hidden.candidates_current(PathSpec.from_str_path("/db/a"))
    finally:
        reset_caller(token)
        await ws.close()


class CachedSearch(IndexedRAM):
    index_ttl = 60
    sole_writer = False


@pytest.mark.asyncio
async def test_search_hit_expires_a_contradictory_listing() -> None:
    mount = CachedSearch([hit("/db/a", "a")])
    ws = Workspace({"/db": mount})
    root = PathSpec.from_str_path("/db")
    token = set_current_session(SessionState(session_id="search"))
    try:
        assert await ws.vfs.readdir(root) == []
        mount._store.files["/a"] = b"apple"
        assert await ws.vfs.readdir(root) == []
        batch = await search(ws, "/db")
        assert await batch.read(PathSpec.from_str_path("/db/a")) == b"apple"
        assert await ws.vfs.readdir(root) == ["/db/a"]
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("during_setup", [True, False])
async def test_search_discards_a_hit_changed_during_post_vfs(
    during_setup: bool,
) -> None:
    mount = IndexedRAM([hit("/db/a", "a")])
    mount._store.files["/a"] = b"apple"
    ws = Workspace({"/db": (mount, MountMode.WRITE)})
    path = PathSpec.from_str_path("/db/a")

    class ChangeOnRead(Policy):
        async def post_vfs(self, ctx: VfsResultContext) -> None:
            if ctx.call.name == "read":
                mount._store.files["/a"] = b"changed"
                await ws.notify(
                    FileEvent(
                        kind=FileChangeKind.UPDATE,
                        path=path,
                        timestamp=datetime.now(UTC),
                    )
                )

    async def register_policy() -> None:
        ws.policies.add(ChangeOnRead())

    if during_setup:
        ws._registry.mount_for("/db").before_use = register_policy
    token = set_current_session(SessionState(session_id="search"))
    try:
        batch = await search(ws, "/db")
        missed = PathSpec.from_str_path("/db/b")
        if not during_setup:
            assert batch.covers_tree and batch.candidates_current(missed)
            await register_policy()
        assert not batch.covers_tree and not batch.candidates_current(missed)
        assert await batch.read(path) is None
        assert mount._store.files["/a"] == b"changed"
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["rg", "grep -r"])
async def test_search_observes_writes_during_candidate_collection(
    command: str,
) -> None:
    mount = IndexedRAM([hit("/db/a", "a", b"apple OLD\n")])
    mount._store.files["/a"] = b"apple OLD\n"
    ws = Workspace({"/db": (mount, MountMode.WRITE)})

    async def change_files() -> None:
        await ws.vfs.write(PathSpec.from_str_path("/db/a"), b"apple NEW\n")
        await ws.vfs.write(PathSpec.from_str_path("/db/b"), b"apple added\n")

    mount.before_yield = change_files
    try:
        result = await ws.shell(f"{command} -i apple /db")
        assert mount.searches == 1
        assert (
            await result.stdout_str() == "/db/a:apple NEW\n/db/b:apple added\n"
        )
        assert result.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_leaves_denied_reads_to_the_walk() -> None:
    mount = IndexedRAM([hit("/db/a", "a")])
    mount._store.files.update({"/a": b"apple\n", "/b": b"other\n"})
    ws = Workspace({"/db": mount})
    try:
        session = ws.create_session(
            "limited",
            profile={
                "commands": {
                    "*": {
                        "decision": "deny",
                        "reason": "sealed",
                        "paths": ["/db/b"],
                    }
                },
            },
        )
        result = await ws.shell("rg -i apple /db", session=session)
        assert await result.stdout_str() == "/db/a:apple\n"
        assert "Permission denied" in await result.stderr_str()
        assert result.exit_code == 2
        assert mount.searches == 0
    finally:
        await ws.close()


async def alternate_stream() -> AsyncIterator[bytes]:
    yield b"apple rendered\n"


@pytest.mark.asyncio
async def test_search_respects_the_commands_own_stream() -> None:
    mount = IndexedRAM([])
    mount._store.files["/a"] = b"raw"
    mount._commands = [
        generic_reading(
            "grep", vfs=mount.name, stream=lambda ctx, path: alternate_stream()
        )
    ]
    ws = Workspace({"/db": mount})
    try:
        result = await ws.shell("grep -ri apple /db")
        assert await result.stdout_str() == "/db/a:apple rendered\n"
        assert mount.searches == 0
    finally:
        await ws.close()
