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
from datetime import UTC, datetime
from unittest.mock import patch

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import (
    InMemorySpanExporter,
)

from mirage.cache.staged.stage import Stage, StagedRoom
from mirage.commands.builtin.generic_bind.factory import generic_reading
from mirage.context import (
    bind_caller,
    current_caller,
    reset_caller,
    set_current_session,
)
from mirage.errors.fs import enoent
from mirage.errors.types import SearchIndexError
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.io.stream import close_quietly
from mirage.observe.context import RecordingScope
from mirage.policy import Policy, VfsResultContext
from mirage.shell.descriptors import FileDescription
from mirage.types import (
    FileChangeKind,
    FileEntry,
    FileEvent,
    FileSearchQuery,
    FileStat,
    HiddenPaths,
    MountMode,
    PathSpec,
    Visibility,
)
from mirage.utils.clock import ManualClock
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import FileSearchControls
from mirage.workspace import Workspace
from mirage.workspace.dispatcher.search_batch import (
    SEARCH_PAGE_BYTES,
    BatchCollector,
    FileBatch,
    SearchCursor,
    SearchRowsHeld,
    _weighed,
)
from mirage.workspace.session import SessionState
from tests.fixtures.search_hits import IndexedRAM, hit, search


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
@pytest.mark.parametrize("paged", [False, True])
async def test_a_search_outlives_a_hosts_own_drop(paged: bool) -> None:
    mount = IndexedRAM([hit("/db/a", "a", b"apple\n")])
    mount.search_in_walk_order = paged
    mount._store.files.set_many([("/a", b"apple\n"), ("/b", b"other\n")])
    ws = Workspace({"/db": mount})
    searching, dropped = asyncio.Event(), asyncio.Event()

    async def hold() -> None:
        searching.set()
        await dropped.wait()

    mount.before_yield = hold
    try:
        running = asyncio.create_task(ws.shell("rg -l apple /db"))
        await searching.wait()
        await ws.registry.drop_caches()
        dropped.set()
        result = await running
        assert await result.stdout_str() == "/db/a\n"
        assert (result.exit_code, mount.searches) == (0, 1)
        # What was asked for before the drop is no later line's.
        await ws.shell("rg -l apple /db")
        assert mount.searches == 2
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
