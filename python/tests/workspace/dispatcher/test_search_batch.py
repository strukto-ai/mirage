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
from collections.abc import AsyncIterator, Awaitable, Callable, Sequence
from datetime import UTC, datetime
from typing import Any
from unittest.mock import patch

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from mirage.cache.file.config import CacheConfig
from mirage.cache.staged.stage import Stage, StagedRoom
from mirage.commands.builtin.generic_bind.factory import generic_reading
from mirage.context import (
    bind_caller,
    current_caller,
    reset_caller,
    set_current_session,
)
from mirage.errors.fs import MissingPathError, enoent
from mirage.errors.types import SearchIndexError
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.stream import close_quietly
from mirage.observe.context import RecordingScope
from mirage.policy import Policy, VfsResultContext
from mirage.policy.mixin import SessionScopedMixin
from mirage.shell.descriptors import FileDescription
from mirage.types import (
    FileChangeKind,
    FileEntry,
    FileEvent,
    FileRead,
    FileSearchQuery,
    FileStat,
    FileType,
    HiddenPaths,
    MountMode,
    PathSpec,
    Visibility,
)
from mirage.utils.clock import ManualClock
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import FileSearchControls
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.read_batch import READ_AHEAD_BYTES
from mirage.workspace.dispatcher.search_batch import (
    SEARCH_PAGE_BYTES,
    BatchCollector,
    FileBatch,
    SearchCursor,
    SearchRowsHeld,
    _weighed,
)
from mirage.workspace.session import SessionState


class IndexedRAM(RAMVFS):
    search_covers_tree = True

    def __init__(self, hits: list[FileEntry]) -> None:
        super().__init__()
        self.hits = hits

        self.before_yield: Callable[[], Awaitable[None]] | None = None
        self.searches = 0

    async def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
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


async def search(ws: Workspace, scope: str) -> FileBatch:
    batch, _ = await ws.dispatch(
        "search_files",
        PathSpec.from_str_path(scope),
        query=FileSearchQuery(("apple",), False, False),
        inline_bytes=1024,
        prune=True,
    )
    assert isinstance(batch, FileBatch)
    return batch


@pytest.mark.asyncio
async def test_index_spans_describe_the_answer_without_search_content(
    monkeypatch,
):
    class Index(IndexedRAM):
        async def files_containing(
            self,
            path: PathSpec,
            text: str,
            *,
            whole_word: bool,
            ignore_case: bool,
        ) -> list[PathSpec] | None:
            return [] if whole_word else None

    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    monkeypatch.setattr(trace, "get_tracer", provider.get_tracer)
    mount = Index([hit("/db/secret", "secret", b"private bytes")])
    scope = PathSpec.from_str_path("/db")
    ws = Workspace({"/db": mount})

    async def fail() -> None:
        assert mount.searches == 3
        raise ValueError("private backend error")

    try:
        batch = await search(ws, "/db")
        await batch.aclose()
        for whole in (True, False):
            await ws.dispatch(
                "files_containing",
                scope,
                text="apple",
                whole_word=whole,
                ignore_case=False,
            )
        cursor, _ = await ws.dispatch(
            "search_files",
            scope,
            query=FileSearchQuery(("apple",), False, False),
            prune=True,
            search_budget=BatchCollector(1),
        )
        assert isinstance(cursor, SearchCursor)
        assert (
            sum(
                s.name == "search.index" for s in exporter.get_finished_spans()
            )
            == 4
        )
        await cursor.aclose()
        mount.before_yield = fail
        with pytest.raises(ValueError, match="private backend error"):
            await search(ws, "/db")
    finally:
        await ws.close()
    spans = [
        s for s in exporter.get_finished_spans() if s.name == "search.index"
    ]
    assert [s.attributes for s in spans] == [
        {
            "mirage.search.method": "search_files",
            "mirage.search.outcome": "candidates",
            "mirage.search.candidate_count": 1,
        },
        {
            "mirage.search.method": "files_containing",
            "mirage.search.outcome": "candidates",
            "mirage.search.candidate_count": 0,
        },
        {
            "mirage.search.method": "files_containing",
            "mirage.search.outcome": "declined",
        },
        {
            "mirage.search.method": "search_files",
            "mirage.search.outcome": "paged",
        },
        {
            "mirage.search.method": "search_files",
            "mirage.search.outcome": "failed",
            "mirage.operation.failed": True,
        },
    ]
    assert spans[-1].status.status_code is trace.StatusCode.ERROR
    assert all(not s.events and s.status.description is None for s in spans)


@pytest.mark.asyncio
async def test_search_rejects_invalid_queries_before_calling_the_backend() -> (
    None
):
    mount = IndexedRAM([])
    ws = Workspace({"/db": mount})
    scope = PathSpec.from_str_path("/db")
    error = r"^search_files\(\) needs a FileSearchQuery$"
    try:
        for kwargs in (
            {},
            {"query": None},
            {"query": 17},
            {"query": {"texts": ("apple",)}},
        ):
            with pytest.raises(TypeError, match=error):
                await ws.dispatch("search_files", scope, **kwargs)
        query = FileSearchQuery(("apple",), False, False)
        with pytest.raises(TypeError, match=error):
            await ws._registry.mount_for("/db").call(
                "search_files", scope, query, query=query
            )
        assert mount.searches == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_retry_reuses_the_query_and_builds_new_controls() -> None:
    attempts: list[tuple[FileSearchQuery, FileSearchControls]] = []

    class RetrySearch(IndexedRAM):
        index_ttl = 60

        async def search_files(
            self,
            scope: PathSpec,
            query: FileSearchQuery,
            *,
            controls: FileSearchControls,
            entry: FileStat | None = None,
        ) -> AsyncIterator[FileEntry]:
            assert entry is not None and entry.name == "scope"
            attempts.append((query, controls))
            if len(attempts) == 1:
                raise enoent(scope)
            return await super().search_files(scope, query, controls=controls)

    mount = RetrySearch([hit("/db/scope/a", "scope/a")])
    ws = Workspace({"/db": (mount, MountMode.WRITE)}, max_memory=1024)
    scope = PathSpec.from_str_path("/db/scope")
    query = FileSearchQuery(("apple",), False, False)

    async def dispatch_search() -> None:
        batch, _ = await ws.dispatch(
            "search_files", scope, query=query, inline_bytes=1024
        )
        assert isinstance(batch, FileBatch) and batch.paths == {"/db/scope/a"}

    try:
        await ws.vfs.mkdir(scope)
        await dispatch_search()
        await ws.vfs.write(PathSpec.from_str_path("/db/held"), bytes(64))
        await dispatch_search()
        (
            (first, first_controls),
            (second, second_controls),
            (third, third_controls),
        ) = attempts
        assert first is second is third is query
        assert first_controls is not second_controls
        assert (
            first_controls.inline_bytes == second_controls.inline_bytes == 1024
        )
        assert third_controls.inline_bytes == 960
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_failed_answer_releases_what_its_rows_held() -> None:
    # A mount that refuses after a few rows: what those rows held must not
    # count against the next answer sharing the command's allowance.
    class RefusesMidway(IndexedRAM):
        refuse = True

        async def candidates(self) -> AsyncIterator[FileEntry]:
            async for entry in super().candidates():
                yield entry
            if self.refuse:
                raise ValueError("search a word of 3 or more letters")

    mount = RefusesMidway([hit("/db/a", "a", bytes(600))])
    ws = Workspace({"/db": (mount, MountMode.WRITE)}, max_memory=1024)
    collector = BatchCollector()

    async def ask() -> FileBatch:
        batch, _ = await ws.dispatch(
            "search_files",
            PathSpec.from_str_path("/db"),
            query=FileSearchQuery(("apple",), False, False),
            inline_bytes=1024,
            search_budget=collector,
        )
        assert isinstance(batch, FileBatch)
        return batch

    try:
        with pytest.raises(SearchIndexError, match="3 or more letters"):
            await ask()
        mount.refuse = False
        assert (await ask()).paths == {"/db/a"}
        assert mount.searches == 2
    finally:
        await ws.close()


async def _rows(*rows: FileEntry) -> AsyncIterator[FileEntry]:
    for row in rows:
        yield row


# Python counts a row a little apart from TypeScript, so the budget is a
# multiple of what this one weighs.
_ROW = hit("/db/0", "0", b"x" * 1000)
_ROW_BYTES = _weighed(_ROW)[1]


@pytest.mark.asyncio
@pytest.mark.parametrize("fits,handed", [(3, 9), (2, 2)])
async def test_counts_every_page_a_search_still_holds(fits, handed) -> None:
    # The walk's page, the one before it and the next folder's first count
    # toward max_memory together.
    rows = [hit(f"/db/{i}", str(i), b"x" * 1000) for i in range(9)]
    pages = 0

    async def drain() -> None:
        nonlocal pages
        async for page in BatchCollector(1).pages(_rows(*rows), 1 << 20):
            pages += len(page.rows)

    budget = MemoryBudget(fits * _ROW_BYTES, lambda: 0)
    if handed == len(rows):
        await run_with_memory(budget, drain())
    else:
        with pytest.raises(MemoryExhausted):
            await run_with_memory(budget, drain())
    assert pages == handed


@pytest.mark.asyncio
@pytest.mark.parametrize("fits,handed", [(3, 4), (2, 2)])
async def test_counts_the_pages_of_the_folder_before(fits, handed) -> None:
    held = SearchRowsHeld()
    pages = 0

    async def drain() -> None:
        nonlocal pages
        for folder in ("a", "b"):
            rows = [hit(f"/{folder}/{n}", n, b"x" * 1000) for n in "12"]
            collector = BatchCollector(1, held)
            async for page in collector.pages(_rows(*rows), 1 << 20):
                pages += len(page.rows)

    # These paths are a few bytes shorter than the row weighed above.
    budget = MemoryBudget(fits * _ROW_BYTES, lambda: 0)
    if handed == 4:
        await run_with_memory(budget, drain())
    else:
        with pytest.raises(MemoryExhausted):
            await run_with_memory(budget, drain())
    assert pages == handed


@pytest.mark.asyncio
async def test_an_answer_asked_for_again_counts_alone() -> None:
    mount = IndexedRAM([_ROW])
    ws = Workspace({"/db": mount}, max_memory=_ROW_BYTES * 3 // 2)

    async def drop_once() -> None:
        if mount.searches == 1:
            await ws.registry.drop_caches()

    mount.before_yield = drop_once
    try:
        cursor, _ = await ws.dispatch(
            "search_files",
            PathSpec.from_str_path("/db"),
            query=FileSearchQuery(("apple",), False, False),
            inline_bytes=1 << 20,
            prune=True,
            search_budget=BatchCollector(1),
        )
        assert isinstance(cursor, SearchCursor) and mount.searches == 2
        await cursor.aclose()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_closes_the_cursor_of_pages_closed_before_the_first() -> None:
    closed = []

    class Cursor:
        def __aiter__(self) -> "Cursor":
            return self

        async def __anext__(self) -> FileEntry:
            raise AssertionError("pulled")

        async def aclose(self) -> None:
            closed.append(self)

    collector = BatchCollector(1)
    pages = collector.pages(Cursor(), 1 << 20)
    await close_quietly(pages)
    assert len(closed) == 1


@pytest.mark.asyncio
async def test_ends_a_page_once_its_rows_hold_a_megabyte() -> None:
    half = b"x" * (SEARCH_PAGE_BYTES // 2)
    stream = _rows(*(hit(f"/{n}", n, half) for n in "12345"))
    pages = BatchCollector(9).pages(stream, 1 << 30)
    assert [len(page.rows) async for page in pages] == [2, 2, 1]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "ends,sizes",
    [
        (lambda path: True, [1, 1, 2, 4, 8, 9, 9, 6]),
        # A page goes on past the names it may not end at.
        (lambda path: path.virtual > "/02", [4, 4, 8, 9, 9, 6]),
    ],
)
async def test_pages_double_for_a_search_that_may_stop(ends, sizes) -> None:
    stream = _rows(*(hit(f"/{n:02}", f"{n:02}", b"x") for n in range(40)))
    pages = BatchCollector(9, ends_at=ends).pages(stream, 1 << 30)
    assert [len(page.rows) async for page in pages] == sizes


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "first,second",
    [("whole", "whole"), ("whole", "paged"), ("paged", "whole")],
)
async def test_counts_whole_and_paged_answers_together(first, second) -> None:
    held = SearchRowsHeld()

    async def take(kind: str) -> None:
        collector = BatchCollector(None if kind == "whole" else 9, held)
        stream = _rows(*(hit(f"/{n}", n, b"x" * 1000) for n in "12"))
        if kind == "whole":
            await collector.candidates(stream, 1 << 20)
        else:
            assert [page async for page in collector.pages(stream, 1 << 20)]

    async def both() -> None:
        await take(first)
        with pytest.raises(MemoryExhausted):
            await take(second)

    await run_with_memory(MemoryBudget(3 * _ROW_BYTES, lambda: 0), both())


@pytest.mark.asyncio
@pytest.mark.parametrize("age", [0, 1])
async def test_search_batch_accepts_only_admitted_fresh_entries(
    age: int,
) -> None:
    clock = ManualClock()
    mount = IndexedRAM(
        [
            hit("/scope/a", "scope/a", revision="v1"),
            hit("/db/scope/b", "scope/b"),
            hit("/db/scope/c", "scope/c"),
        ]
    )
    ws = Workspace({"/db": (mount, MountMode.WRITE)}, clock=clock)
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
            clock.advance(age)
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
async def test_search_reuses_a_clean_scope_at_the_same_sequence() -> None:
    clock = ManualClock()
    mount = IndexedRAM([hit("/db/a", "a"), hit("/db/b", "b")])
    ws = Workspace({"/db": (mount, MountMode.WRITE)}, clock=clock)
    a = PathSpec.from_str_path("/db/a")
    b = PathSpec.from_str_path("/db/b")
    changes = ws.registry.changes
    token = set_current_session(SessionState(session_id="search"))
    try:
        before = changes.count
        batch = await search(ws, "/db")
        for index in range(129):
            changes.note(f"/elsewhere{index}")
        with patch.object(
            changes, "reached_since", wraps=changes.reached_since
        ) as reached:
            assert batch.covers_tree
            clock.advance(1)
            assert changes.reached_since(before, ("/db",))
            reached.reset_mock()

            assert batch.covers_tree
            assert await batch.read(a) == b"apple"
            assert await batch.stat(b) is not None
            reached.assert_not_called()

            changes.note("/elsewhere/later")
            assert batch.covers_tree
            assert await batch.read(a) == b"apple"

            await ws.vfs.write(a, b"changed")
            assert not batch.covers_tree
            assert await batch.read(a) is None
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_clean_scope_does_not_allow_a_followed_path_outside_it() -> None:
    mount = IndexedRAM([hit("/db/scope/link", "scope/link")])
    ws = Workspace({"/db": (mount, MountMode.WRITE)})
    link = PathSpec.from_str_path("/db/scope/link")
    token = set_current_session(SessionState(session_id="search"))
    try:
        await ws.vfs.mkdir(PathSpec.from_str_path("/db/scope"))
        await ws.vfs.write(PathSpec.from_str_path("/db/outside"), b"outside")
        batch = await search(ws, "/db/scope")
        assert batch.covers_tree
        assert await batch.read(link) == b"apple"

        await ws.vfs.symlink(link.virtual, "/db/outside")
        assert await batch.read(link) is None
        assert await ws.vfs.read(link) == b"outside"
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_batch_filters_scope_owner_and_visibility() -> None:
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
        # The writes land while the mount searches, so it is asked once more.
        assert mount.searches == 2
        assert (
            await result.stdout_str() == "/db/a:apple NEW\n/db/b:apple added\n"
        )
        assert result.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_asks_again_when_a_cache_drop_lands_while_it_runs() -> (
    None
):
    mount = IndexedRAM([hit("/db/a", "a", b"apple\n")])
    mount._store.files.set_many([("/a", b"apple\n"), ("/b", b"other\n")])
    ws = Workspace({"/db": mount})
    drops: list[None] = []

    async def drop_once() -> None:
        if not drops:
            drops.append(None)
            await ws.registry.drop_caches()

    mount.before_yield = drop_once
    try:
        result = await ws.shell("rg -l apple /db")
        assert mount.searches == 2
        assert await result.stdout_str() == "/db/a\n"
        assert result.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("below,searches", [(True, 1), (False, 2)])
async def test_a_paged_search_outlives_a_change_below_its_folder(
    below: bool, searches: int
) -> None:
    mount = IndexedRAM([hit("/db/a", "a", b"apple\n")])
    mount.search_in_walk_order = True
    mount._store.files.set_many([("/a", b"apple\n"), ("/b", b"other\n")])
    ws = Workspace({"/db": (mount, MountMode.WRITE)})
    landed: list[None] = []

    async def change_once() -> None:
        if not landed:
            landed.append(None)
            if below:
                await ws.vfs.write("/db/b", b"new\n")
            else:
                await ws.registry.drop_caches()

    mount.before_yield = change_once
    try:
        result = await ws.shell("rg -l apple /db")
        assert await result.stdout_str() == "/db/a\n"
        assert (result.exit_code, mount.searches) == (0, searches)
    finally:
        await ws.close()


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
            logging.DEBUG, logger="mirage.workspace.dispatcher.dispatcher"
        ):
            assert await batch.read(a) is None
            assert await batch.read(b) is None
        assert mount.groups == [[a.virtual, b.virtual]]
        assert [
            (rec.levelno, rec.getMessage())
            for rec in caplog.records
            if rec.name == "mirage.workspace.dispatcher.dispatcher"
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
async def test_search_asks_no_more_once_a_policy_lands_while_it_runs() -> None:
    mount = IndexedRAM([hit("/db/a", "a", b"apple\n")])
    mount._store.files.set_many([("/a", b"apple\n"), ("/b", b"other\n")])
    ws = Workspace({"/db": mount})

    class InspectReads(Policy):
        async def post_vfs(self, ctx: VfsResultContext) -> None:
            return None

    async def drop_and_watch() -> None:
        if mount.searches == 1:
            await ws.registry.drop_caches()
            ws.policies.add(InspectReads())

    mount.before_yield = drop_and_watch
    try:
        result = await ws.shell("rg -l apple /db")
        assert mount.searches == 1
        assert await result.stdout_str() == "/db/a\n"
        assert result.exit_code == 0
    finally:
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
    dispatcher = ws._dispatcher
    admit = dispatcher._batch_read_call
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
        with patch.object(dispatcher, "_batch_read_call", admitting):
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
    dispatcher = ws._dispatcher
    policies = ws.policies
    admit = dispatcher._batch_read_call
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
            patch.object(dispatcher, "_batch_read_call", admitting),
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


@pytest.mark.asyncio
async def test_bad_index_keys_disable_pruning_and_inline_reads() -> None:
    mount = IndexedRAM(
        [hit("/db/a", "a"), hit("/db/other", "../other"), hit("/db/b", "b\0")]
    )
    ws = Workspace({"/db": mount})
    token = set_current_session(SessionState(session_id="search"))
    try:
        batch = await search(ws, "/db")
        assert batch.paths == {"/db/a"}
        assert not batch.covers_tree
        assert not batch.candidates_current(PathSpec.from_str_path("/db/b"))
        assert await batch.read(PathSpec.from_str_path("/db/a")) is None
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_search_never_serves_a_link_loop_or_an_oversized_body() -> None:
    a = PathSpec.from_str_path("/db/a")
    mount = IndexedRAM(
        [
            hit("/db/loop", "loop"),
            FileEntry(
                PathSpec.from_str_path("/db/a", "a"), content=b"a" * 1025
            ),
            hit("/db/b", "b"),
        ]
    )
    ws = Workspace({"/db": (mount, MountMode.WRITE)})
    token = set_current_session(SessionState(session_id="search"))
    try:
        await ws.vfs.symlink("/db/loop", "/db/loop")
        batch = await search(ws, "/db")
        assert batch.paths == {"/db/a", "/db/b"}
        assert not batch.covers_tree
        assert await batch.read(a) is None
        assert await batch.stat(a) is None
        assert await batch.read(PathSpec.from_str_path("/db/b")) == b"apple"
    finally:
        reset_caller(token)
        await ws.close()


@pytest.mark.asyncio
async def test_pending_outputs_override_indexed_bytes() -> None:
    paths = [PathSpec.from_str_path(f"/db/{key}") for key in "abcd"]
    ws = Workspace(
        {"/db": IndexedRAM([hit(f"/db/{key}", key) for key in "abcd"])}
    )
    token = set_current_session(SessionState(session_id="search"))

    class Written:
        def descriptions(self) -> list[FileDescription]:
            return [FileDescription(paths[2])]

        async def hold(self, file: FileDescription) -> None:
            raise AssertionError(f"unexpected flush of {file.where.virtual}")

    try:
        batch = await search(ws, "/db")
        assert batch.covers_tree
        stage = Stage(StagedRoom(1 << 20))
        stage.hold(paths[0], "/db/", b"pending", None)
        staged = bind_caller(current_caller().changed({"stage": stage}))
        try:
            assert not batch.covers_tree
            assert await batch.read(paths[0]) is None
            assert await batch.read(paths[1]) == b"apple"
        finally:
            reset_caller(staged)
        redirected = bind_caller(
            current_caller().changed(
                {
                    "output_file": paths[1].virtual,
                    "streamed": (Written(),),
                }
            )
        )
        try:
            assert not batch.covers_tree
            assert await batch.read(paths[1]) is None
            assert await batch.read(paths[2]) is None
            assert await batch.read(paths[3]) == b"apple"
        finally:
            reset_caller(redirected)
    finally:
        reset_caller(token)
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
async def test_pinned_revision_disables_containing_index_misses() -> None:
    class ContainingIndex(RAMVFS):
        async def files_containing(
            self,
            path: PathSpec,
            text: str,
            *,
            whole_word: bool,
            ignore_case: bool,
        ) -> list[PathSpec]:
            return []

    ws = Workspace({"/db": ContainingIndex()})
    scope = PathSpec.from_str_path("/db")

    async def candidates() -> list[PathSpec] | None:
        result, _ = await ws.dispatch(
            "files_containing",
            scope,
            text="apple",
            whole_word=False,
            ignore_case=False,
        )
        assert result is None or isinstance(result, list)
        return result

    try:
        assert await candidates() == []
        ws._registry.mount_for("/db").revisions["/db/pinned"] = "v1"
        assert await candidates() is None
    finally:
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
@pytest.mark.parametrize("complete", [False, True])
async def test_missing_batch_rechecks_namespace_and_changes(
    complete: bool,
) -> None:
    class MissingRAM(RAMVFS):
        read_many_complete = complete

        async def read_many(
            self, paths: Sequence[PathSpec], **kwargs: Any
        ) -> AsyncIterator[MissingPathError]:
            if self.read_many_complete:
                return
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
