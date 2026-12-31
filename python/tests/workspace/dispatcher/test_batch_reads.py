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

import logging
from collections.abc import AsyncIterator, Sequence
from typing import Any
from unittest.mock import patch

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.cache.staged.stage import Stage, StagedRoom
from mirage.context import (
    bind_caller,
    current_caller,
    reset_caller,
    set_current_session,
)
from mirage.errors.fs import MissingPathError
from mirage.observe.context import RecordingScope
from mirage.policy import Policy, VfsResultContext
from mirage.policy.mixin import SessionScopedMixin
from mirage.types import (
    FileEntry,
    FileRead,
    FileSearchQuery,
    FileStat,
    FileType,
    MountMode,
    PathSpec,
)
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.search_batch import (
    FileBatch,
)
from mirage.workspace.planner.constants import READ_AHEAD_BYTES
from mirage.workspace.session import SessionState
from tests.fixtures.search_hits import IndexedRAM, hit, search


class BareHits(IndexedRAM):
    def __init__(self, hits: list[FileEntry], data: dict[str, bytes]) -> None:
        super().__init__(hits)
        self.data = data
        self.groups: list[list[str]] = []
        self.error: OSError | None = None
        self.revision: str | None = None

    async def read_many(
        self, paths: Sequence[PathSpec], **kwargs: Any
    ) -> AsyncIterator[FileRead | MissingPathError]:
        self.groups.append([p.virtual for p in paths])
        if self.error is not None:
            raise self.error
        for path in paths:
            data = self.data.get(path.virtual)
            if data is None:
                yield MissingPathError(path)
                continue
            stat = (
                None
                if self.revision is None
                else FileStat(
                    name=path.virtual.rsplit("/", 1)[-1],
                    type=FileType.FILE,
                    size=len(data),
                    revision=self.revision,
                )
            )
            yield FileRead(path, data, stat)


def bare(key: str, size: int = 6, revision: str | None = None) -> FileEntry:
    return FileEntry(
        PathSpec.from_str_path(f"/db/{key}", vfs_path=key),
        FileStat(
            name=key.rsplit("/", 1)[-1],
            type=FileType.FILE,
            size=size,
            revision=revision,
        ),
    )


@pytest.mark.asyncio
async def test_search_reads_hits_without_bytes_together() -> None:
    a, b, c, d = (PathSpec.from_str_path(f"/db/{key}") for key in "abcd")
    mount = BareHits(
        [bare(key) for key in "abcd"],
        {path.virtual: b"apple\n" for path in (a, b, c)},
    )
    ws = Workspace({"/db": mount})
    token = set_current_session(SessionState(session_id="search"))
    try:
        batch = await search(ws, "/db")
        assert await batch.read(b) == b"apple\n"
        # d is gone: reading it asks once more, with the bytes the first
        # read held but did not serve yet, and the walk reads it alone.
        assert await batch.read(d) is None
        assert await batch.read(a) == b"apple\n"
        assert await batch.read(c) == b"apple\n"
        assert await batch.read(d) is None
        assert mount.groups == [
            [b.virtual, c.virtual, d.virtual, a.virtual],
            [d.virtual, a.virtual, c.virtual],
        ]
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_leaves_hits_to_single_reads_when_the_batch_fails(
    caplog: pytest.LogCaptureFixture,
) -> None:
    a, b = (PathSpec.from_str_path(f"/db/{key}") for key in "ab")
    mount = BareHits([bare("a"), bare("b")], {})
    mount.error = PermissionError("denied")
    ws = Workspace({"/db": mount})
    token = set_current_session(SessionState(session_id="search"))
    try:
        batch = await search(ws, "/db")
        with caplog.at_level(
            logging.DEBUG, logger="mirage.workspace.dispatcher.batch_reads"
        ):
            assert await batch.read(a) is None
            assert await batch.read(b) is None
        assert mount.groups == [[a.virtual, b.virtual]]
        assert [
            (rec.levelno, rec.getMessage())
            for rec in caplog.records
            if rec.name == "mirage.workspace.dispatcher.batch_reads"
        ] == [(logging.DEBUG, "hits on /db read one by one: denied")]
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_reads_hits_in_windows_a_held_read_ahead_fits() -> None:
    names = [f"f{index:02}" for index in range(70)]
    large = b"apple\n".ljust(600_000, b".")
    data = {f"/db/{name}": b"apple\n" for name in names}
    data.update({"/db/mx": large, "/db/my": large})
    mount = BareHits(
        [bare(name) for name in names]
        + [bare("big", READ_AHEAD_BYTES + 1)]
        + [bare(name, len(large)) for name in ("mx", "my")],
        data,
    )
    ws = Workspace({"/db": mount})
    token = set_current_session(SessionState(session_id="search"))
    try:
        batch = await search(ws, "/db")
        for name in [*names, "mx", "my"]:
            path = PathSpec.from_str_path(f"/db/{name}")
            assert await batch.read(path) == data[path.virtual]
        # No window holds big, so its own read reads it.
        assert await batch.read(PathSpec.from_str_path("/db/big")) is None
        assert mount.groups == [
            [f"/db/{name}" for name in names[:64]],
            [f"/db/{name}" for name in names[64:]] + ["/db/mx"],
            ["/db/my"],
        ]
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_fetches_no_hit_bytes_while_a_policy_watches_reads() -> (
    None
):
    a = PathSpec.from_str_path("/db/a")
    mount = BareHits([bare("a")], {a.virtual: b"apple\n"})
    ws = Workspace({"/db": mount})
    token = set_current_session(SessionState(session_id="search"))

    class InspectReads(Policy):
        async def post_vfs(self, ctx: VfsResultContext) -> None:
            return None

    try:
        batch = await search(ws, "/db")
        ws.policies.add(InspectReads())
        assert await batch.read(a) is None
        assert mount.groups == []
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_keeps_the_row_a_hit_read_answers_with() -> None:
    a = PathSpec.from_str_path("/db/a")
    mount = BareHits([bare("a", revision="v1")], {a.virtual: b"apple v2\n"})
    mount.revision = "v2"
    ws = Workspace({"/db": mount})
    token = set_current_session(SessionState(session_id="search"))
    try:
        scope = RecordingScope()
        try:
            batch = await search(ws, "/db")
            assert await batch.read(a) == b"apple v2\n"
        finally:
            scope.close()
        reads = [rec for rec in scope.records if rec.op == "read"]
        assert [(rec.path, rec.revision) for rec in reads] == [
            (a.virtual, "v2")
        ]
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_fetches_no_hit_past_the_walk_limit() -> None:
    names = [f"f{index}" for index in range(6)]
    mount = BareHits(
        [bare(name) for name in names],
        {f"/db/{name}": b"apple\n" for name in names},
    )
    mount.walk_limit = 3
    ws = Workspace({"/db": mount})
    try:
        result = await ws.shell("grep -rl apple /db")
        assert (
            result.exit_code,
            await result.stdout_str(),
            await result.stderr_str(),
        ) == (
            2,
            "/db/f0\n/db/f1\n/db/f2\n",
            "grep: /db: stopped after 3 files (walk_limit); narrow the path\n",
        )
        # The walk stops at its third file, so no read reaches past it.
        assert mount.groups == [["/db/f0", "/db/f1", "/db/f2"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_fetches_hits_in_the_order_the_walk_reads_them() -> None:
    keys = ["a/one", "a.txt", "b.txt"]
    mount = BareHits(
        [bare(key) for key in keys],
        {f"/db/{key}": b"apple\n" for key in keys},
    )
    mount._store.dirs.add("/a")
    mount._store.files.set_many([(f"/{key}", b"apple\n") for key in keys])
    mount.walk_limit = 2
    ws = Workspace({"/db": mount})
    try:
        result = await ws.shell("grep -rl apple /db")
        assert (
            result.exit_code,
            await result.stdout_str(),
            await result.stderr_str(),
        ) == (
            2,
            "/db/a/one\n/db/a.txt\n",
            "grep: /db: stopped after 2 files (walk_limit); narrow the path\n",
        )
        # A walk reads a/one before a.txt, though a.txt sorts first.
        assert mount.groups == [["/db/a/one", "/db/a.txt"]]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_asks_no_more_once_a_policy_speaks_for_the_session() -> (
    None
):
    class Later(Policy, SessionScopedMixin):
        def __init__(self) -> None:
            super().__init__()
            self.on = False

        async def wants_for(self, method: str, session_id: str) -> bool:
            return self.on and method == "post_vfs"

        async def post_vfs(self, ctx: VfsResultContext) -> None:
            return None

    later = Later()
    mount = IndexedRAM([hit("/db/a", "a", b"apple\n")])
    mount._store.files.set_many([("/a", b"apple\n"), ("/b", b"other\n")])
    ws = Workspace({"/db": mount}, policies=[later])

    async def drop_and_speak() -> None:
        if mount.searches == 1 and not later.on:
            later.on = True
            await ws.registry.drop_caches()

    mount.before_yield = drop_and_speak
    try:
        result = await ws.shell("rg -l apple /db")
        assert mount.searches == 1
        assert await result.stdout_str() == "/db/a\n"
        assert result.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_fetches_nothing_once_a_policy_lands_during_selection() -> (
    None
):
    a = PathSpec.from_str_path("/db/a")
    mount = BareHits(
        [bare(key) for key in "abc"],
        {f"/db/{key}": b"apple\n" for key in "abc"},
    )
    ws = Workspace({"/db": mount})
    token = set_current_session(SessionState(session_id="search"))
    batches = ws._dispatcher._batches
    admit = batches._batch_read_call
    admitted: list[str] = []

    class InspectReads(Policy):
        async def post_vfs(self, ctx: VfsResultContext) -> None:
            return None

    async def admitting(path: PathSpec, *args: Any) -> Any:
        admitted.append(path.virtual)
        if len(admitted) == 2:
            ws.policies.add(InspectReads())
        return await admit(path, *args)

    try:
        batch = await search(ws, "/db")
        with patch.object(batches, "_batch_read_call", admitting):
            assert await batch.read(a) is None
        assert admitted == ["/db/a", "/db/b", "/db/c"]
        assert mount.groups == []
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_fetches_nothing_once_a_policy_lands_after_the_last_check() -> (
    None
):
    a = PathSpec.from_str_path("/db/a")
    mount = BareHits(
        [bare(key) for key in "abc"],
        {f"/db/{key}": b"apple\n" for key in "abc"},
    )
    ws = Workspace({"/db": mount})
    token = set_current_session(SessionState(session_id="search"))
    batches = ws._dispatcher._batches
    policies = ws.policies
    admit = batches._batch_read_call
    ask = policies.wants_for
    admitted: list[str] = []
    landed: list[str] = []

    class InspectReads(Policy):
        async def post_vfs(self, ctx: VfsResultContext) -> None:
            return None

    async def admitting(path: PathSpec, *args: Any) -> Any:
        admitted.append(path.virtual)
        return await admit(path, *args)

    async def asking(method: str, session_id: str, *args: Any) -> bool:
        wanted = await ask(method, session_id, *args)
        # The last check answers no, and a policy lands right after it.
        if method == "post_vfs" and len(admitted) == 3 and not landed:
            landed.append(method)
            policies.add(InspectReads())
        return wanted

    try:
        batch = await search(ws, "/db")
        with (
            patch.object(batches, "_batch_read_call", admitting),
            patch.object(policies, "wants_for", asking),
        ):
            assert await batch.read(a) is None
        assert landed == ["post_vfs"]
        assert mount.groups == []
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_leaves_denied_reads_to_the_walk() -> None:
    mount = IndexedRAM([hit("/db/a", "a")])
    mount._store.files.set_many([("/a", b"apple\n"), ("/b", b"other\n")])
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


class BatchRAM(RAMVFS):
    def __init__(self) -> None:
        super().__init__()
        self.groups: list[list[str]] = []

    async def read_many(
        self, paths: Sequence[PathSpec], **kwargs: Any
    ) -> AsyncIterator[FileRead]:
        self.groups.append([p.virtual for p in paths])
        for path in paths:
            if path.vfs_path == "bad":
                raise ValueError("invalid batch")
            yield FileRead(
                PathSpec.from_str_path(path.virtual, "wrong"), b"wrong"
            )
            yield FileRead(path, b"apple")


@pytest.mark.asyncio
async def test_batch_admits_only_safe_names_and_rechecks_policy() -> None:
    mount = BatchRAM()
    ws = Workspace({"/db": mount, "/other": RAMVFS()})
    token = set_current_session(SessionState(session_id="read"))
    a = PathSpec.from_str_path("/db/a")
    pinned = PathSpec.from_str_path("/db/pinned")

    class InspectReads(Policy):
        async def post_vfs(self, ctx: VfsResultContext) -> None:
            return None

    try:
        ws._registry.mount_for("/db").revisions[pinned.virtual] = "v1"
        offered, _ = await ws.dispatch(
            "read_many",
            a,
            paths=[
                a,
                pinned,
                PathSpec.from_str_path("/db/d/"),
                PathSpec.from_str_path("/other/b"),
            ],
        )
        assert isinstance(offered, FileBatch)
        assert offered.paths == {a.virtual}
        assert await offered.read(a) == b"apple"
        assert not offered.covers_tree
        assert (await ws.dispatch("read_many", pinned))[0] is None
        ws.policies.add(InspectReads())
        assert await offered.read(a) is None
        assert (await ws.dispatch("read_many", a))[0] is None
        assert mount.groups == [[a.virtual]]
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_batch_declines_or_raises() -> None:
    ws = Workspace({"/db": BatchRAM(), "/other": RAMVFS()})
    try:
        path = PathSpec.from_str_path("/other/a")
        assert (await ws.dispatch("read_many", path))[0] is None
        result, _ = await ws.dispatch(
            "search_files",
            path,
            query=FileSearchQuery(("apple",), False, False),
        )
        assert result is None
        with pytest.raises(ValueError, match="invalid batch"):
            await ws.dispatch("read_many", PathSpec.from_str_path("/db/bad"))
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_cached_body_takes_precedence_over_new_index_data() -> None:
    mount = IndexedRAM([hit("/db/a", "a")])
    mount.caches_reads = True
    mount._store.files["/a"] = b"saved"
    ws = Workspace({"/db": mount}, cache=CacheConfig())
    token = set_current_session(SessionState(session_id="search"))
    path = PathSpec.from_str_path("/db/a")
    try:
        assert await ws.vfs.read(path) == b"saved"
        batch = await search(ws, "/db")
        assert not batch.covers_tree
        assert await batch.read(path) is None
        assert await ws.vfs.read(path) == b"saved"
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_root_batch_skips_staged_files_before_backend_io() -> None:
    mount = BatchRAM()
    ws = Workspace({"/": mount})
    a = PathSpec.from_str_path("/a")
    b = PathSpec.from_str_path("/b")
    stage = Stage(StagedRoom(1 << 20))
    stage.hold(a, "/", b"pending", None)
    session = SessionState(session_id="read")
    token = bind_caller(
        current_caller().changed({"stage": stage, "session": session})
    )
    try:
        batch, _ = await ws.dispatch("read_many", a, paths=[b])
        assert isinstance(batch, FileBatch)
        assert mount.groups == [[b.virtual]]
        assert await batch.read(a) is None
        assert await batch.read(b) == b"apple"
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_missing_batch_rechecks_namespace_and_changes() -> None:
    class MissingRAM(RAMVFS):
        async def read_many(
            self, paths: Sequence[PathSpec], **kwargs: Any
        ) -> AsyncIterator[MissingPathError]:
            for path in paths:
                yield MissingPathError(path)

    ws = Workspace(
        {"/db": (MissingRAM(), MountMode.WRITE), "/db/virtual/child": RAMVFS()}
    )
    token = set_current_session(SessionState(session_id="read"))
    virtual = PathSpec.from_str_path("/db/virtual")
    missing = PathSpec.from_str_path("/db/missing")
    try:
        batch, _ = await ws.dispatch("read_many", virtual, paths=[missing])
        assert isinstance(batch, FileBatch)
        assert await batch.stat(virtual) is None
        assert await batch.read(virtual) is None
        with pytest.raises(FileNotFoundError):
            await batch.stat(missing)
        with pytest.raises(FileNotFoundError):
            await batch.read(missing)
        out = await ws.shell("cat /db/virtual")
        assert await out.stderr_str() == "cat: /db/virtual: Is a directory\n"
        assert out.exit_code == 1
        await ws.vfs.write(missing, b"landed")
        assert await batch.stat(missing) is None
        assert await batch.read(missing) is None
    finally:
        reset_caller(token)
        await ws.close()
