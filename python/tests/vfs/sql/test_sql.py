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
import contextlib
import errno
import functools
import sqlite3
import threading
import time
from collections.abc import AsyncIterator, Sequence
from unittest.mock import AsyncMock, patch

import pytest
import pytest_asyncio

from mirage.cache.index.config import IndexConfig
from mirage.commands.cli.builtin.ast_grep import AST_GREP
from mirage.commands.cli.builtin.git import GIT
from mirage.core.sql.constants import (
    DEFAULT_CHUNK_SIZE,
    DIR,
    FILE,
    FLUSH_BYTES,
    READ_RUN_BYTES,
    clear_under,
)
from mirage.core.sql.fs.pwrite import pwrite
from mirage.core.sql.path import walk
from mirage.io.types import materialize
from mirage.observe.context import RecordingScope
from mirage.types import (
    CapacityState,
    DirListing,
    FileEntry,
    FileSearchQuery,
    FileType,
    Limit,
    MetadataFields,
    MountMode,
    PathSpec,
)
from mirage.vfs.base import BaseVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.sql.driver import SqliteDriver
from mirage.vfs.sql.postgres import PostgresSqlDriver
from mirage.vfs.sql.sql import SqlVFS
from mirage.vfs.sql.types import (
    SqlDialect,
    SqlDriver,
    SqlRow,
    SqlStatement,
    SqlValue,
)
from mirage.vfs.testing import MutationFixture, check_mutation_contract
from mirage.vfs.types import FileSearchControls, ReadDirOptions
from mirage.workspace import Workspace
from mirage.workspace.mount.namespace.store import RecordNamespaceStore
from mirage.workspace.record.sql import RECORD_SQL, SqlRecordClient
from mirage.workspace.store.sql import SqlWorkspaceStateStore
from tests.fixtures.postgres import ON_POSTGRES, fresh_database

SCRATCH = MutationFixture(
    PathSpec(virtual="/sql/scratch", directory="/sql", vfs_path="scratch")
)
CS = DEFAULT_CHUNK_SIZE


def at(p: str) -> PathSpec:
    return PathSpec.from_str_path(p)


async def whole(vfs: SqlVFS, p: str) -> bytes:
    return await materialize(await vfs.read(at(p)))


async def _streamed(*chunks: bytes) -> AsyncIterator[bytes]:
    for chunk in chunks:
        yield chunk


def racing(vfs: SqlVFS, sql: list[str]) -> None:
    """A writer racing the next op: ``sql`` lands just before the op's
    own batch, after its lookups."""
    driver = vfs.accessor.driver
    batch = driver.batch
    pending = [True]

    def landing(statements: Sequence[SqlStatement]) -> None:
        if pending:
            pending.clear()
            batch([SqlStatement(s) for s in sql])
        batch(statements)

    driver.batch = landing  # type: ignore[method-assign]


# D1 and Durable Objects run SQLite with these limits lowered to 100.
WORKERD_LIMITS = (
    sqlite3.SQLITE_LIMIT_COLUMN,
    sqlite3.SQLITE_LIMIT_EXPR_DEPTH,
    sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER,
)


# A Postgres database again, the suite's mount on a folder of it.
ON_POSTGRES_FOLDER = pytest.param("postgres_folder", marks=ON_POSTGRES.marks)


@pytest_asyncio.fixture(
    params=[
        "sqlite",
        "workerd_limits",
        "folder",
        ON_POSTGRES,
        ON_POSTGRES_FOLDER,
    ]
)
async def vfs(request: pytest.FixtureRequest) -> AsyncIterator[SqlVFS]:
    database = contextlib.ExitStack()
    driver: SqlDriver
    if request.param.startswith("postgres"):
        driver = PostgresSqlDriver(database.enter_context(fresh_database()))
    else:
        sqlite = SqliteDriver()
        if request.param == "workerd_limits":
            db = sqlite._open()
            for limit in WORKERD_LIMITS:
                db.setlimit(limit, 100)
        driver = sqlite
    root = "/"
    if request.param.endswith("folder"):
        # A file beside the folder, which the suite's mount never sees.
        await SqlVFS(driver=driver).write(at("/beside"), b"kept")
        root = "/a/b"
    v = SqlVFS(driver=driver, root=root)
    yield v
    await v.close()
    driver.close()
    database.close()


@pytest.mark.asyncio
async def test_it_passes_the_mutation_contract(vfs: SqlVFS):
    await vfs.mkdir(at("/scratch"))
    await check_mutation_contract(vfs, SCRATCH)


@pytest.mark.asyncio
async def test_it_refuses_a_name_that_is_not_utf8(vfs: SqlVFS):
    # A name is text in the database: SQLite's driver takes no other, and
    # another name would be kept in its place.
    with Workspace({"/t": vfs}, mode=MountMode.EXEC) as ws:
        io = await ws.shell("cd /t; echo x > $'n\\xff'; cat $'n\\xff'; ls")
        assert await io.materialize_stdout() == b""
        assert await io.materialize_stderr() == (
            b"bash: line 1: n\xff: Invalid argument\n"
            b"cat: n\xff: No such file or directory\n"
        )


@pytest.mark.asyncio
async def test_a_file_across_chunk_boundaries_reads_whole_and_in_windows(
    vfs: SqlVFS,
):
    data = bytes(i % 251 for i in range(CS * 2 + 5))
    rows = await vfs.accessor.query("SELECT COUNT(*) AS n FROM fs_data")
    before = rows[0]["n"]
    await vfs.write(at("/big"), data)
    assert (await vfs.stat(at("/big"))).size == len(data)
    assert await whole(vfs, "/big") == data
    assert await vfs.read(at("/big"), CS - 2, 6) == data[CS - 2 : CS + 4]
    assert await vfs.read(at("/big"), CS * 2, None) == data[CS * 2 :]
    rows = await vfs.accessor.query("SELECT COUNT(*) AS n FROM fs_data")
    assert rows[0]["n"] - before == 3


@pytest.mark.asyncio
async def test_a_batch_read_answers_its_files_in_a_few_queries(vfs: SqlVFS):
    # However many files a batch names, each folder is walked once, the
    # entries it names come in one query and the rows of the files kept in
    # one more, each split where a statement's parameters run out (120
    # names here: two entry queries in /b, and three row queries for the
    # 121 files kept at two parameters a file); the walks of /a, /b and the
    # missing /gone make 3, so 9 in all. A file across rows reads whole,
    # and a folder, a file gone or one longer than the limit is left for
    # its own read. Each file kept is recorded once, one named twice too.
    data = bytes(i % 251 for i in range(CS * 2 + 5))
    await vfs.mkdir(at("/a"))
    await vfs.mkdir(at("/a/sub"))
    await vfs.mkdir(at("/b"))
    await vfs.write(at("/a/big"), data)
    await vfs.write(at("/a/long"), b"x" * (CS * 3))
    small = {f"/b/{i}": f"{i}\n".encode() for i in range(120)}
    for key, body in small.items():
        await vfs.write(at(key), body)
    queries: list[str] = []
    query = vfs.accessor.query

    async def counting(
        sql: str, params: Sequence[SqlValue] = ()
    ) -> list[SqlRow]:
        queries.append(sql)
        return await query(sql, params)

    vfs.accessor.query = counting  # type: ignore[method-assign]
    names = ["/a/big", "/a/sub", "/a/gone", "/a/long", "/gone/x", *small]
    scope = RecordingScope()
    try:
        got = await vfs.batch_read([at(p) for p in names], len(data))
    finally:
        scope.close()
    assert got == {"/a/big": data, **small}
    assert len(queries) <= 9
    assert sorted(r.path for r in scope.records) == sorted(got)
    scope = RecordingScope()
    try:
        twice = await vfs.batch_read([at("/a/big"), at("/a/big")], len(data))
    finally:
        scope.close()
    assert twice == {"/a/big": data}
    assert [r.path for r in scope.records] == ["/a/big"]


@pytest.mark.asyncio
async def test_a_batch_read_fetches_its_rows_a_run_at_a_time(vfs: SqlVFS):
    # The rows a query answers live beside the files built from them, so a
    # query asks for the rows of at most READ_RUN_BYTES of files: three
    # files of 100 KiB come in two row queries, and a file longer than a
    # run comes alone in its own.
    files = {f"/r{i}": bytes([i + 1]) * (100 * 1024) for i in range(3)}
    files["/long"] = b"L" * (READ_RUN_BYTES + 1)
    for key, body in files.items():
        await vfs.write(at(key), body)
    queries: list[str] = []
    query = vfs.accessor.query

    async def counting(
        sql: str, params: Sequence[SqlValue] = ()
    ) -> list[SqlRow]:
        queries.append(sql)
        return await query(sql, params)

    vfs.accessor.query = counting  # type: ignore[method-assign]
    got = await vfs.batch_read([at(k) for k in files], 1 << 20)
    assert got == files
    assert sum("FROM fs_data" in q for q in queries) == 3


@pytest.mark.asyncio
async def test_a_batch_read_keeps_an_inode_two_paths_reach_once(vfs: SqlVFS):
    # Two paths can reach one inode (a file moved between the folders'
    # lookups, or a spec keyed by another path, as here), each with the
    # size it saw then; the first is kept and the later one is left for its
    # own read, so neither is answered with the size the other saw.
    await vfs.mkdir(at("/a"))
    await vfs.write(at("/a/f"), b"f" * 6)
    alias = PathSpec.from_str_path("/b/f", vfs_path="a/f")
    scope = RecordingScope()
    try:
        got = await vfs.batch_read([at("/a/f"), alias], 64)
    finally:
        scope.close()
    assert got == {"/a/f": b"f" * 6}
    assert [r.path for r in scope.records] == ["/a/f"]


@pytest.mark.asyncio
async def test_a_batch_read_fetches_no_row_past_the_size_it_kept(
    vfs: SqlVFS,
):
    # The rows come in a query after the sizes were checked, so a file
    # that grew between them is fetched only as far as the size the batch
    # kept it at: here its inode answers CS + 1 bytes of a file that is
    # three rows long now, so only its first two rows come. Those rows
    # carry the size it has now, so it is then left for its own read.
    await vfs.write(at("/g"), b"g" * (CS * 3))
    fetched: list[SqlRow] = []
    query = vfs.accessor.query

    async def grown(sql: str, params: Sequence[SqlValue] = ()) -> list[SqlRow]:
        rows = await query(sql, params)
        if "d.name IN" in sql:
            return [{**r, "size": CS + 1} for r in rows]
        if "FROM fs_data" in sql:
            fetched.extend(rows)
        return rows

    vfs.accessor.query = grown  # type: ignore[method-assign]
    got = await vfs.batch_read([at("/g")], CS * 3)
    assert got == {}
    assert sorted(int(r["chunk_index"] or 0) for r in fetched) == [0, 1]


@pytest.mark.asyncio
async def test_a_batch_read_leaves_out_a_file_written_between_its_queries(
    vfs: SqlVFS,
):
    # A truncate or an unlink that lands after the sizes were checked and
    # before the rows come would leave a file padded with zeros to the
    # size the batch saw; each row carries the size its file has as it is
    # read, so a file whose rows carry another size, or that has none, is
    # left for its own read, and an untouched one still comes.
    await vfs.write(at("/t"), b"ab")
    await vfs.write(at("/u"), b"uu")
    await vfs.write(at("/k"), b"kk")
    query = vfs.accessor.query
    landed: list[bool] = []

    async def racing(
        sql: str, params: Sequence[SqlValue] = ()
    ) -> list[SqlRow]:
        if "chunk_index <=" in sql and not landed:
            landed.append(True)
            await vfs.truncate(at("/t"), 1)
            await vfs.unlink(at("/u"))
        return await query(sql, params)

    vfs.accessor.query = racing  # type: ignore[method-assign]
    got = await vfs.batch_read([at("/t"), at("/u"), at("/k")], 64)
    assert landed
    assert got == {"/k": b"kk"}


@pytest.mark.asyncio
async def test_a_batch_read_keeps_the_files_that_fit_its_room(vfs: SqlVFS):
    # A file that would take the batch past its room is left out before
    # its rows are asked for, and a smaller one after it still fits.
    for key, size in (("/f", 16), ("/g", 16), ("/h", 4)):
        await vfs.write(at(key), b"x" * size)
    files = [at("/f"), at("/g"), at("/h")]
    assert sorted(await vfs.batch_read(files, 64, 20)) == ["/f", "/h"]
    assert await vfs.batch_read(files, 64, -1) == {}
    assert len(await vfs.batch_read(files, 64)) == 3


@pytest.mark.asyncio
async def test_subtree_limit_declines_instead_of_returning_a_partial_tree(
    vfs: SqlVFS,
):
    await vfs.mkdir(at("/folder"))
    await vfs.write(at("/folder/a"), b"a")
    await vfs.write(at("/folder/b"), b"b")
    assert await vfs.read_tree(at("/folder"), limit=1) is None
    assert list(await vfs.read_tree(at("/folder"), limit=2) or {}) == [
        "a",
        "b",
    ]


# The walk lists a declined subtree a level at a time, so the decline
# reads none of its rows first: it counts the subtree, a batch of folders
# a turn.
@pytest.mark.asyncio
async def test_subtree_limit_declines_before_reading_rows(vfs: SqlVFS):
    await vfs.mkdir(at("/folder"))
    await vfs.mkdir(at("/folder/sub"))
    for name in ("a", "b", "sub/c", "sub/d"):
        await vfs.write(at(f"/folder/{name}"), name.encode())
    asked: list[str] = []
    query = vfs.accessor.query

    async def recorded(
        sql: str, params: Sequence[SqlValue] = ()
    ) -> list[SqlRow]:
        asked.append(sql)
        return await query(sql, params)

    with patch.object(vfs.accessor, "query", recorded):
        assert await vfs.read_tree(at("/folder"), limit=4) is None
    assert any("SELECT COUNT(*) AS n FROM" in sql for sql in asked)
    assert not any("SELECT d.parent_ino, d.name" in sql for sql in asked)
    assert list(await vfs.read_tree(at("/folder"), limit=5) or {}) == [
        "a",
        "b",
        "sub",
        "sub/c",
        "sub/d",
    ]


# More folders than the count just named: the batch grew since it was
# counted, so the subtree is declined rather than read past the count.
@pytest.mark.asyncio
async def test_subtree_that_grew_since_its_count_is_declined(vfs: SqlVFS):
    await vfs.mkdir(at("/grown"))
    await vfs.mkdir(at("/grown/a"))
    await vfs.mkdir(at("/grown/b"))
    query = vfs.accessor.query

    async def undercounted(
        sql: str, params: Sequence[SqlValue] = ()
    ) -> list[SqlRow]:
        if "SELECT COUNT(*) AS n FROM" in sql:
            return [{"n": 1}]
        return await query(sql, params)

    with patch.object(vfs.accessor, "query", undercounted):
        assert await vfs.read_tree(at("/grown"), limit=10) is None


@pytest.mark.asyncio
async def test_search_keeps_chunk_edge_matches_and_bom_files(vfs: SqlVFS):
    await vfs.mkdir(at("/src"))
    for position in (1, 3, 5):
        await vfs.write(
            at(f"/src/{position}"), b"." * (CS - position) + b"ABCDEF"
        )
    await vfs.write(at("/src/wide"), "ABCDEF".encode("utf-16"))
    await vfs.write(at("/src/miss"), b"other")
    await vfs.write(at("/outside"), b"ABCDEF")
    scope = PathSpec(
        virtual="/review/src/", directory="/review", vfs_path="src/"
    )
    flags = {"whole_word": False, "ignore_case": False}
    hits = await vfs.files_containing(scope, "ABCDEF", **flags)
    if vfs.accessor.driver.dialect == SqlDialect.SQLITE:
        assert sorted(p.virtual for p in hits or []) == [
            "/review/src/1",
            "/review/src/3",
            "/review/src/5",
            "/review/src/wide",
        ]
    else:
        assert hits is None
    assert await vfs.files_containing(scope, "é", **flags) is None
    folded = await vfs.files_containing(
        scope, "abcdef", whole_word=False, ignore_case=True
    )
    assert folded == hits
    assert (
        await vfs.files_containing(
            scope, "KIS", whole_word=False, ignore_case=True
        )
        is None
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("encoding", ["UTF-16le", "UTF-16be"])
async def test_case_insensitive_candidates_in_a_utf16_database(encoding):
    driver = SqliteDriver()
    try:
        driver.query(f"PRAGMA encoding = '{encoding}'")
        vfs = SqlVFS(driver=driver)
        await vfs.mkdir(at("/sub"))
        await vfs.write(at("/sub/file"), b"NEEDLE!")
        assert driver.query("PRAGMA encoding")[0]["encoding"] == encoding
        hits = await vfs.files_containing(
            at("/"), "needle", whole_word=False, ignore_case=True
        )
        assert [(hit.virtual, hit.directory) for hit in hits or []] == [
            ("/sub/file", at("/sub/file").directory)
        ]
    finally:
        driver.close()


@pytest.mark.asyncio
async def test_grouped_sql_search_at_the_bind_limit(vfs: SqlVFS) -> None:
    await vfs.mkdir(at("/src"))
    await vfs.write(at("/src/hit"), b"TERM12")
    await vfs.write(at("/outside"), b"TERM12")
    for count in (13, 15, 16):
        hits = await vfs.search_files(
            at("/src"),
            FileSearchQuery(
                tuple(f"term{i:02}" for i in range(count)),
                whole_word=False,
                ignore_case=True,
            ),
            controls=FileSearchControls(100),
        )
        if count > 15 or vfs.accessor.driver.dialect != SqlDialect.SQLITE:
            assert hits is None
        else:
            assert hits is not None
            assert [(h.path.virtual, h.content) async for h in hits] == [
                ("/src/hit", b"TERM12")
            ]


@pytest.mark.asyncio
async def test_grouped_sql_search_resolves_scope_with_hits() -> None:
    vfs = SqlVFS(root="/mount/nested")
    try:
        await vfs.mkdir(at("/src"))
        query = vfs.accessor.query

        async def move_before_search(
            sql: str, params: Sequence[SqlValue] = ()
        ) -> list[SqlRow]:
            if "FROM fs_data b" in sql:
                await vfs.rename(at("/src"), at("/moved"))
                await vfs.mkdir(at("/src"))
                await vfs.write(at("/moved/new"), b"other")
                await vfs.write(at("/src/current"), b"match")
            return await query(sql, params)

        with patch.object(vfs.accessor, "query", move_before_search):
            hits = await vfs.search_files(
                at("/src"),
                FileSearchQuery(
                    ("match", "other"), whole_word=False, ignore_case=False
                ),
                controls=FileSearchControls(100),
            )
        assert hits is not None
        assert [(h.path.virtual, h.content) async for h in hits] == [
            ("/src/current", b"match")
        ]
        for scope in ("/missing", "/src/current"):
            assert (
                await vfs.files_containing(
                    at(scope), "match", whole_word=False, ignore_case=False
                )
                is None
            )
    finally:
        await vfs.close()


@pytest.mark.asyncio
async def test_grouped_sql_search_reuses_complete_small_hits() -> None:
    vfs = SqlVFS()
    ws = Workspace({"/work": vfs}, mode=MountMode.WRITE)
    try:
        await vfs.write(at("/a"), b"transcript")
        await vfs.write(at("/b"), b"RECONCILIATION")
        await vfs.write(at("/c"), b"other")
        with (
            patch.object(
                vfs.accessor, "query", wraps=vfs.accessor.query
            ) as queries,
            patch.object(vfs, "read_tree", wraps=vfs.read_tree) as tree,
            patch.object(vfs, "read", wraps=vfs.read) as read,
        ):
            result = await ws.shell("rg -il 'transcript|reconciliation' /work")
            assert (result.exit_code, result.stdout, result.stderr) == (
                0,
                b"/work/a\n/work/b\n",
                None,
            )
            assert (
                sum(
                    "WITH RECURSIVE scope" in c[0][0]
                    for c in queries.call_args_list
                )
                == 1
            )
            tree.assert_not_called()
            read.assert_not_called()
        await vfs.mkdir(at("/.git"))
        await vfs.write(at("/.gitignore"), b"a\n")
        assert (
            await ws.shell("rg -il 'transcript|reconciliation' /work")
        ).stdout == b"/work/b\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_grouped_sql_search_applies_size_before_candidate_cap() -> None:
    vfs = SqlVFS()
    try:
        await vfs.batch_write(
            [(at(f"/large{i}"), b"needle!") for i in range(65)]
        )
        await vfs.write(at("/equal"), b"needle")
        await vfs.write(at("/.rgignore"), b"ignored\n")
        hits = await vfs.search_files(
            at("/"),
            FileSearchQuery(
                ("needle",),
                whole_word=False,
                ignore_case=False,
                max_filesize=6,
            ),
            controls=FileSearchControls(14),
        )
        assert hits is not None
        assert {hit.path.virtual: hit.content async for hit in hits} == {
            "/equal": b"needle",
            "/.rgignore": b"ignored\n",
        }
    finally:
        await vfs.close()


@pytest.mark.asyncio
async def test_grouped_sql_search_leaves_its_answer_for_an_excluded_file_unused():
    # The store's one query scans every row under the scope, so it names
    # the excluded b.log and hands back its body; grep and rg still leave
    # the file out, and nothing reads it again.
    vfs = SqlVFS()
    ws = Workspace(
        {"/work": (vfs, MountMode.WRITE, {"@all": Limit(exclude=("*.log",))})},
        mode=MountMode.WRITE,
    )
    try:
        await vfs.write(at("/a.txt"), b"needle\n")
        await vfs.write(at("/b.log"), b"needle\n")
        for line in ("grep -r needle /work", "rg needle /work"):
            with (
                patch.object(
                    vfs.accessor, "query", wraps=vfs.accessor.query
                ) as queries,
                patch.object(vfs, "read", wraps=vfs.read) as read,
            ):
                result = await ws.shell(line)
                assert (result.exit_code, result.stdout, result.stderr) == (
                    0,
                    b"/work/a.txt:needle\n",
                    None,
                ), line
                searches = [
                    c
                    for c in queries.call_args_list
                    if "WITH RECURSIVE scope" in c[0][0]
                ]
                assert len(searches) == 1, line
                read.assert_not_called()
            rows = await vfs.accessor.query(*searches[0][0])
            assert {str(row["rel"]) for row in rows} == {"a.txt", "b.log"}
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_grouped_sql_search_bounded_inline_bytes() -> None:
    vfs = SqlVFS()
    try:
        data = b"." * (CS - 3) + b"ABCDEF"
        await vfs.write(at("/a"), data)
        await vfs.write(at("/b"), b"second")

        async def search(
            limit: int, texts: tuple[str, ...] = ("ABCDEF", "second")
        ) -> AsyncIterator[FileEntry] | None:
            return await vfs.search_files(
                at("/"),
                FileSearchQuery(texts, whole_word=False, ignore_case=False),
                controls=FileSearchControls(limit),
            )

        full = await search(2 * CS)
        assert full is not None
        rows = {r.path.virtual: r.content async for r in full}
        assert rows == {"/a": data, "/b": b"second"}
        none = await search(0)
        assert none is not None
        names = []
        async for hit in none:
            assert hit.content is None
            assert hit.stat == await vfs.stat(hit.path)
            names.append(hit.path.virtual)
        assert sorted(names) == ["/a", "/b"]
        single = await search(200, ("second",))
        assert single is not None
        assert [(r.path.virtual, r.content) async for r in single] == [
            ("/b", b"second")
        ]
        assert await search(200, ("other", "é")) is None
        assert await search(200, tuple(str(i) for i in range(20))) is None
        await vfs.batch_write(
            [(at(f"/file{i}"), b"second") for i in range(80)]
        )
        assert await search(200) is None
    finally:
        await vfs.close()


@pytest.mark.asyncio
async def test_quiet_short_literal_finds_the_only_candidate_with_a_one_file_limit():
    vfs = SqlVFS(":memory:")
    vfs.walk_limit = 1
    ws = Workspace({"/work": vfs}, mode=MountMode.WRITE)
    try:
        await vfs.write(at("/a"), b"other")
        await vfs.write(at("/b"), b"Z")
        result = await ws.shell("grep -rqF Z /work")
        assert (result.exit_code, result.stdout, result.stderr) == (
            0,
            b"",
            None,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_recursive_grep_walks_after_one_declined_candidate_query(
    monkeypatch,
):
    vfs = SqlVFS(":memory:")
    ws = Workspace({"/work": vfs}, mode=MountMode.WRITE)
    try:
        await vfs.write(at("/file"), "needle\nneedleſ\n".encode())
        candidates = AsyncMock(return_value=None)
        monkeypatch.setattr(vfs, "search_files", AsyncMock(return_value=None))
        monkeypatch.setattr(vfs, "files_containing", candidates)
        result = await ws.shell("grep -rlF needle /work")
        assert (result.stdout, result.exit_code) == (b"/work/file\n", 0)
        candidates.assert_awaited_once()
        candidates.reset_mock()
        quiet = await ws.shell("grep -rqF n /work")
        assert quiet.exit_code == 0
        candidates.assert_awaited_once()
        candidates.reset_mock()
        word = await ws.shell("LC_ALL=C grep -rwF needle /work")
        assert (word.exit_code, word.stdout) == (
            0,
            "/work/file:needle\n/work/file:needleſ\n".encode(),
        )
        candidates.assert_awaited_once()
        assert candidates.await_args.kwargs["whole_word"] is False
        candidates.reset_mock()
        word = await ws.shell("LC_ALL=C.UTF-8 grep -rwF needle /work")
        assert (word.exit_code, word.stdout) == (0, b"/work/file:needle\n")
        candidates.assert_awaited_once()
        assert candidates.await_args.kwargs["whole_word"] is True
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_seeded_listing_respects_depth_and_keeps_only_complete_folders(
    vfs: SqlVFS,
):
    await vfs.mkdir(at("/root/a/sub/leaf"), parents=True)
    await vfs.mkdir(at("/root/empty"))
    await vfs.write(at("/root/a/file"), b"body")
    listing = await vfs.readdir(
        at("/root"), options=ReadDirOptions(remaining_depth=2)
    )
    assert isinstance(listing, DirListing)
    assert set(listing.seeds) == {"a", "empty"}
    assert listing.seeds["empty"] == []
    assert [row.name for row in listing.seeds["a"]] == ["file", "sub"]
    assert listing.seeds["a"][1] == await vfs.stat(at("/root/a/sub"))
    limited = await vfs.readdir(
        at("/root"), options=ReadDirOptions(limit=4, remaining_depth=2)
    )
    assert limited == listing.entries


@pytest.mark.asyncio
async def test_find_uses_sql_seeds_and_admits_namespace_links():
    vfs = SqlVFS()
    ws = Workspace(
        {"/work": vfs}, mode=MountMode.WRITE, index=IndexConfig(ttl=60)
    )
    try:
        for i in range(12):
            await vfs.mkdir(at(f"/d{i}/sub/deeper"), parents=True)
        with patch.object(
            vfs.accessor, "query", wraps=vfs.accessor.query
        ) as query:
            result = await ws.shell("find /work -maxdepth 2 -type d | wc -l")
            assert (result.exit_code, result.stdout) == (0, b"25\n")
            assert query.call_count <= 6
        made = await ws.shell("ln -s /work/d0 /work/shortcut")
        assert made.exit_code == 0
        linked = await ws.shell("find -L /work -maxdepth 2 -type d | wc -l")
        assert (linked.exit_code, linked.stdout) == (0, b"27\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_find_lists_directories_when_the_sql_seed_query_fails():
    vfs = SqlVFS()
    ws = Workspace(
        {"/work": vfs}, mode=MountMode.WRITE, index=IndexConfig(ttl=60)
    )
    try:
        for name in ("a", "b"):
            await vfs.mkdir(at(f"/{name}"))
            await vfs.write(at(f"/{name}/file"), b"body")
        query = vfs.accessor.query
        declined = False

        async def fail_seeds(
            sql: str, params: Sequence[SqlValue] = ()
        ) -> list[SqlRow]:
            nonlocal declined
            if sql.startswith("SELECT d.parent_ino, d.name"):
                declined = True
                raise sqlite3.OperationalError("seed query unavailable")
            return await query(sql, params)

        with patch.object(vfs.accessor, "query", fail_seeds):
            result = await ws.shell("find /work -maxdepth 2 -type f | sort")
        assert declined
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            b"/work/a/file\n/work/b/file\n",
            b"",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_seed_cannot_hide_a_file_written_while_listing():
    vfs = SqlVFS()
    ws = Workspace(
        {"/work": vfs}, mode=MountMode.WRITE, index=IndexConfig(ttl=60)
    )
    try:
        await vfs.mkdir(at("/a"))
        await vfs.write(at("/a/f"), b"f")
        captured = asyncio.Event()
        resume = asyncio.Event()
        query = vfs.accessor.query

        async def paused(
            sql: str, params: Sequence[SqlValue] = ()
        ) -> list[SqlRow]:
            rows = await query(sql, params)
            if (
                sql.startswith("SELECT d.parent_ino, d.name")
                and not captured.is_set()
            ):
                captured.set()
                await resume.wait()
            return rows

        line = "find /work -maxdepth 2 -type f | sort"
        with patch.object(vfs.accessor, "query", paused):
            listing = asyncio.create_task(ws.shell(line))
            try:
                await asyncio.wait_for(captured.wait(), timeout=5)
                await ws.vfs.write("/work/a/g", b"g")
            finally:
                resume.set()
                overlapping = await listing
        later = await ws.shell(line)
        assert overlapping.stdout == later.stdout == b"/work/a/f\n/work/a/g\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_line_windows_keep_sparse_ranges_and_decline_over_budget(
    vfs: SqlVFS,
):
    await vfs.write(at("/full"), b"first\n" + b"x" * (CS * 10) + b"\nlast")
    await vfs.truncate(at("/hole"), CS * 10)
    await pwrite(vfs.accessor, at("/hole"), b"\nlast", CS * 10 - 5)
    reads = vfs.read_many(
        [at("/full"), at("/hole")], last_lines=1, inline_bytes=CS
    )
    assert reads is not None
    picked = [row async for row in reads]
    assert [(row.path.virtual, row.data) for row in picked] == [
        ("/full", b"last"),
        ("/hole", b"last"),
    ]
    small = vfs.read_many([at("/full")], first_lines=1, inline_bytes=5)
    assert small is not None
    assert [row async for row in small] == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("command", "output"), [("head", b"first\n"), ("tail", b"last\n")]
)
async def test_sql_line_commands_batch_windows(command: str, output: bytes):
    vfs = SqlVFS()
    ws = Workspace({"/work": vfs}, mode=MountMode.WRITE)
    try:
        for name in ("a", "b", "c"):
            await vfs.write(
                at(f"/{name}"), b"first\n" + b"x" * (CS * 20) + b"\nlast\n"
            )
        version = vfs.accessor.read_version()
        query = vfs.accessor.query
        costs: list[int] = []

        async def measured(
            sql: str, params: Sequence[SqlValue] = ()
        ) -> list[SqlRow]:
            rows = await query(sql, params)
            costs.append(
                sum(
                    len(blob)
                    for row in rows
                    if isinstance(blob := row.get("data"), bytes)
                )
            )
            return rows

        with patch.object(vfs.accessor, "query", measured):
            result = await ws.shell(
                f"{command} -q -n 1 /work/a /work/b /work/c"
            )
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            output * 3,
            b"",
        )
        assert vfs.accessor.read_version() == version
        assert len(costs) <= 4
        assert sum(costs) <= CS * 6
        reads = [
            r for r in ws.vfs.records if r.op == "read" and r.source == "sql"
        ]
        assert [(r.path, r.bytes) for r in reads] == [
            (f"/work/{name}", len(output)) for name in ("a", "b", "c")
        ]
        assert all(r.fingerprint for r in reads)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_head_uses_the_regular_read_when_the_sql_window_query_fails():
    vfs = SqlVFS()
    ws = Workspace({"/work": vfs}, mode=MountMode.WRITE)
    try:
        await vfs.write(at("/f"), b"first\nsecond\n")
        query = vfs.accessor.query
        declined = False

        async def fail_window(
            sql: str, params: Sequence[SqlValue] = ()
        ) -> list[SqlRow]:
            nonlocal declined
            if "LEFT JOIN fs_data d" in sql:
                declined = True
                raise sqlite3.OperationalError("line window unavailable")
            return await query(sql, params)

        with patch.object(vfs.accessor, "query", fail_window):
            result = await ws.shell("head -n 1 /work/f")
        assert declined
        assert (result.exit_code, result.stdout, result.stderr or b"") == (
            0,
            b"first\n",
            b"",
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_find_walks_more_files_than_a_remote_service_allows():
    ws = Workspace({"/work": SqlVFS(":memory:")}, mode=MountMode.WRITE)
    try:
        seeded = await ws.shell("mkdir /work/d && touch /work/d/f{1..1001}")
        assert seeded.exit_code == 0
        found = await ws.shell("find /work/d -type f | wc -l")
        assert (found.stdout, found.stderr or b"", found.exit_code) == (
            b"1001\n",
            b"",
            0,
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_recursive_grep_keeps_file_diagnostics_and_zero_counts():
    ws = Workspace({"/work": SqlVFS(":memory:")}, mode=MountMode.WRITE)
    try:
        seeded = await ws.shell(
            "mkdir -p /work/d/sub && echo none >/work/d/a && echo Needle >/work/d/sub/b"
        )
        assert seeded.exit_code == 0
        first = await ws.shell("grep -rinF needle /work/d")
        assert first.stdout == b"/work/d/sub/b:1:Needle\n"
        assert first.exit_code == 0
        absent = await ws.shell("grep -rlF absent /work/d")
        assert (absent.stdout, absent.exit_code) == (b"", 1)
        counts = await ws.shell("grep -ricF needle /work/d")
        assert counts.stdout == b"/work/d/a:0\n/work/d/sub/b:1\n"
        ws.create_session(
            "agent",
            profile={
                "commands": {
                    "*": [
                        "allow",
                        {
                            "decision": "deny",
                            "reason": "sealed",
                            "paths": ["/work/d/a"],
                        },
                    ]
                }
            },
        )
        refused = await ws.shell(
            "grep -rilF needle /work/d", session_id="agent"
        )
        assert (refused.stdout, refused.exit_code) == (b"/work/d/sub/b\n", 2)
        assert b"/work/d/a: Permission denied" in (refused.stderr or b"")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_append_crosses_a_chunk_edge_and_truncate_pads_zeros(
    vfs: SqlVFS,
):
    await vfs.write(at("/f"), b"a" * (CS - 1))
    await vfs.append(at("/f"), b"xyz")
    grown = await whole(vfs, "/f")
    assert len(grown) == CS + 2
    assert grown[-3:] == b"xyz"
    await vfs.truncate(at("/f"), 2)
    await vfs.truncate(at("/f"), 5)
    assert await whole(vfs, "/f") == b"aa\x00\x00\x00"
    await vfs.truncate(at("/missing"), 3, True)
    assert not await vfs.exists(at("/missing"))


def _put(model: bytearray, offset: int, data: bytes) -> None:
    model.extend(b"\0" * max(0, offset - len(model)))
    model[offset : offset + len(data)] = data


def _landed(vfs: SqlVFS) -> list[list[SqlStatement]]:
    """Every batch the next ops land, in order."""
    landed: list[list[SqlStatement]] = []
    driver = vfs.accessor.driver
    batch = driver.batch

    def counting(statements: Sequence[SqlStatement]) -> None:
        landed.append(list(statements))
        batch(statements)

    driver.batch = counting  # type: ignore[method-assign]
    return landed


def _row_bytes(statements: list[SqlStatement]) -> int:
    return sum(
        len(p)
        for s in statements
        if s.sql.startswith("INSERT INTO fs_data")
        for p in s.params
        if isinstance(p, bytes)
    )


@pytest.mark.asyncio
async def test_a_pwrite_keeps_every_byte_outside_it(vfs: SqlVFS):
    # In the middle of a row, across a row edge, at the end, and past the
    # end, whose gap reads as zeros: each keeps the rest of the file.
    model = bytearray(i % 251 for i in range(CS * 3 + 7))
    await vfs.write(at("/f"), bytes(model))
    for offset, data in [
        (CS + 5, b"m" * 10),
        (CS - 3, b"e" * 6),
        (len(model), b"tail"),
        (len(model) + 4 + CS * 2 + 3, b"far"),
        (CS * 4 + 1, b"gap"),
    ]:
        await vfs.pwrite(at("/f"), data, offset)
        _put(model, offset, data)
        assert await whole(vfs, "/f") == bytes(model)
        assert (await vfs.stat(at("/f"))).size == len(model)


@pytest.mark.asyncio
async def test_a_pwrite_rewrites_only_the_rows_it_touches(vfs: SqlVFS):
    await vfs.write(at("/f"), b"a" * (CS * 4))
    landed = _landed(vfs)
    await vfs.pwrite(at("/f"), b"XY", CS * 2 + 1)
    (statements,) = landed
    deletes = [
        s for s in statements if s.sql.startswith("DELETE FROM fs_data")
    ]
    assert all("chunk_index" in s.sql for s in deletes)
    assert _row_bytes(statements) == CS
    await vfs.pwrite(at("/f"), b"Z" * 4, CS - 2)
    assert _row_bytes(landed[1]) == CS * 2
    data = await whole(vfs, "/f")
    assert data[CS * 2 : CS * 2 + 4] == b"aXYa"
    assert data[CS - 3 : CS + 3] == b"aZZZZa"


@pytest.mark.asyncio
async def test_many_small_pwrites_each_land_only_their_own_rows(vfs: SqlVFS):
    # A file written a window at a time, as a FUSE flush writes it: each
    # window costs the one or two rows it spans, never the whole file.
    window = bytes(range(97)) * 3
    model = bytearray()
    landed = _landed(vfs)
    for i in range(60):
        await vfs.pwrite(at("/f"), window, i * len(window))
        _put(model, i * len(window), window)
    assert await whole(vfs, "/f") == bytes(model)
    assert len(model) > CS * 4
    assert max(_row_bytes(b) for b in landed) <= CS * 2


@pytest.mark.asyncio
async def test_a_pwrite_makes_a_missing_file_and_nothing_leaves_one_as_is(
    vfs: SqlVFS,
):
    await vfs.pwrite(at("/new"), b"ab", 3)
    assert await whole(vfs, "/new") == b"\0\0\0ab"
    await vfs.pwrite(at("/new"), b"", 100)
    assert (await vfs.stat(at("/new"))).size == 5
    await vfs.pwrite(at("/empty"), b"", 5)
    assert (await vfs.stat(at("/empty"))).size == 0
    with pytest.raises(FileNotFoundError):
        await vfs.pwrite(at("/gone/f"), b"x", 0)


@pytest.mark.asyncio
async def test_a_pwrite_lands_on_a_file_made_after_its_walk(vfs: SqlVFS):
    # Another writer makes the file between the walk that found none and
    # the pwrite's own batch: the pwrite lands on that file, as pwrite(2)
    # under O_CREAT does, instead of failing on the name.
    stale = await walk(vfs.accessor, at("/f"))
    await vfs.write(at("/f"), b"abcdef")
    size = await pwrite(vfs.accessor, at("/f"), b"XY", 2, walked=stale)
    assert size == 6
    assert await whole(vfs, "/f") == b"abXYef"


@pytest.mark.asyncio
async def test_a_mount_hands_a_pwrite_to_the_database_not_a_rewrite(
    vfs: SqlVFS,
):
    ws = Workspace({"/work": vfs}, mode=MountMode.WRITE)
    try:
        # A rewrite would land the file's three rows again; a pwrite lands
        # only the one its bytes fall in.
        await ws.vfs.write("/work/f", b"a" * (CS * 3))
        landed = _landed(vfs)
        await ws.vfs.pwrite("/work/f", b"XY", CS + 1)
        assert sum(_row_bytes(b) for b in landed) == CS
        data = await ws.vfs.read("/work/f")
        assert data[CS : CS + 4] == b"aXYa" and len(data) == CS * 3
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_capped_pwrite_counts_only_what_it_grew():
    driver = SqliteDriver()
    vfs = SqlVFS(driver=driver, capacity=10)
    usage = vfs.usage
    assert usage is not None
    await vfs.write(at("/f"), b"abcd")
    await vfs.pwrite(at("/f"), b"XY", 1)
    assert usage.used == 4
    await vfs.pwrite(at("/f"), b"!", 7)
    assert usage.used == 8
    assert await whole(vfs, "/f") == b"aXYd\0\0\0!"
    with pytest.raises(OSError) as raised:
        await vfs.pwrite(at("/f"), b"123", 9)
    assert raised.value.errno == errno.EDQUOT
    assert usage.used == 8
    assert await whole(vfs, "/f") == b"aXYd\0\0\0!"
    await vfs.close()
    driver.close()


@pytest.mark.asyncio
async def test_a_stream_lands_as_it_arrives(vfs: SqlVFS):

    async def parts() -> AsyncIterator[bytes]:
        yield b"ab"
        yield b"cd"

    await vfs.write(at("/s"), parts())
    assert await whole(vfs, "/s") == b"abcd"
    await vfs.append(at("/s"), parts())
    assert await whole(vfs, "/s") == b"abcdabcd"


async def _stages(vfs: SqlVFS) -> tuple[list[int], list[str]]:
    """The inodes no entry names and the stage rows the database holds."""
    unnamed = await vfs.accessor.query(
        "SELECT i.ino FROM fs_inode i WHERE i.ino <> 1 AND NOT EXISTS"
        " (SELECT 1 FROM fs_dentry d WHERE d.ino = i.ino)"
    )
    rows = await vfs.accessor.query(
        "SELECT key FROM fs_config WHERE key LIKE 'stage:%'"
    )
    return [int(r["ino"]) for r in unnamed], [str(r["key"]) for r in rows]


# An atomic stream lands on a stage past a block's worth of bytes, and the
# file keeps its old bytes until the stream has ended whole.
@pytest.mark.asyncio
async def test_an_atomic_stream_shows_nothing_until_it_ends(vfs: SqlVFS):
    await vfs.write(at("/f"), b"old")
    big = b"x" * (FLUSH_BYTES + 5)
    seen: list[bytes] = []

    async def parts() -> AsyncIterator[bytes]:
        yield big
        seen.append(await whole(vfs, "/f"))
        yield b"tail"

    await vfs.write(at("/f"), parts(), atomic=True)
    assert seen == [b"old"]
    assert await whole(vfs, "/f") == big + b"tail"
    assert (await vfs.stat(at("/f"))).size == len(big) + 4
    await vfs.write(at("/new"), _streamed(b"made"), atomic=True)
    assert await whole(vfs, "/new") == b"made"
    assert await _stages(vfs) == ([], [])


# A stream that fails leaves the file as it was and its stage gone.
@pytest.mark.asyncio
async def test_a_failed_atomic_stream_drops_its_stage(vfs: SqlVFS):
    await vfs.write(at("/f"), b"old")

    async def parts() -> AsyncIterator[bytes]:
        yield b"x" * (FLUSH_BYTES + 1)
        raise OSError(errno.EIO, "the source failed")

    with pytest.raises(OSError, match="the source failed"):
        await vfs.write(at("/f"), parts(), atomic=True)
    assert await whole(vfs, "/f") == b"old"
    assert await _stages(vfs) == ([], [])


# A file another writer put in the name mid-stream is replaced in turn; a
# directory put there fails the write, which drops its stage.
@pytest.mark.asyncio
async def test_an_atomic_stream_lands_over_what_took_the_name(vfs: SqlVFS):
    await vfs.write(at("/f"), b"old")

    async def theirs() -> AsyncIterator[bytes]:
        yield b"mine"
        await vfs.unlink(at("/f"))
        await vfs.write(at("/f"), b"theirs")

    await vfs.write(at("/f"), theirs(), atomic=True)
    assert await whole(vfs, "/f") == b"mine"
    assert await _stages(vfs) == ([], [])

    async def folder() -> AsyncIterator[bytes]:
        yield b"mine"
        await vfs.unlink(at("/f"))
        await vfs.mkdir(at("/f"))

    with pytest.raises(IsADirectoryError):
        await vfs.write(at("/f"), folder(), atomic=True)
    assert (await vfs.stat(at("/f"))).type == FileType.DIRECTORY
    assert await _stages(vfs) == ([], [])


# A stage a crash left goes with the next atomic write once it has gone an
# hour without a block on the host's clock; a younger one, maybe another
# writer's, stays, even after a file stamped far ahead moved the times files
# are given.
@pytest.mark.asyncio
async def test_an_atomic_write_drops_the_stages_a_crash_left(vfs: SqlVFS):
    accessor = vfs.accessor
    await vfs.write(at("/ahead"), b"x")
    await accessor.batch(
        [
            SqlStatement(
                "UPDATE fs_inode SET mtime = ? WHERE ino = ?",
                (
                    4102444800,
                    (
                        await vfs.accessor.query(
                            "SELECT ino FROM fs_dentry WHERE name = 'ahead'"
                        )
                    )[0]["ino"],
                ),
            )
        ]
    )
    await vfs.write(at("/ahead"), b"y")
    now = int(time.time())
    left: list[int] = []
    for n, idle in enumerate((3600, 10)):
        rows = await accessor.query(
            "INSERT INTO fs_inode (mode, size, mtime, mtime_nsec)"
            " VALUES (?, 0, 0, 0) RETURNING ino",
            (FILE,),
        )
        ino = int(rows[0]["ino"])
        left.append(ino)
        await accessor.batch(
            [
                SqlStatement(
                    "INSERT INTO fs_data (ino, chunk_index, data)"
                    " VALUES (?, 0, ?)",
                    (ino, b"partial"),
                ),
                SqlStatement(
                    "INSERT INTO fs_config (key, value) VALUES (?, ?)",
                    (f"stage:{ino}", f"{now - idle} left{n}"),
                ),
            ]
        )
    await vfs.write(at("/f"), _streamed(b"new"), atomic=True)
    assert await whole(vfs, "/f") == b"new"
    assert await _stages(vfs) == ([left[1]], [f"stage:{left[1]}"])
    data = await accessor.query(
        "SELECT ino FROM fs_data WHERE ino IN (?, ?)", tuple(left)
    )
    assert [int(r["ino"]) for r in data] == [left[1]]


# The sweep drops a stage only while its row holds what the sweep read: a
# writer that landed a block since keeps it.
@pytest.mark.asyncio
async def test_the_sweep_keeps_a_stage_its_writer_moved_on(vfs: SqlVFS):
    accessor = vfs.accessor
    rows = await accessor.query(
        "INSERT INTO fs_inode (mode, size, mtime, mtime_nsec)"
        " VALUES (?, 0, 0, 0) RETURNING ino",
        (FILE,),
    )
    ino = int(rows[0]["ino"])
    old = int(time.time()) - 3600
    await accessor.batch(
        [
            SqlStatement(
                "INSERT INTO fs_config (key, value) VALUES (?, ?)",
                (f"stage:{ino}", f"{old} theirs"),
            )
        ]
    )
    racing(
        vfs,
        [
            f"UPDATE fs_config SET value = '{old + 3600} theirs'"
            f" WHERE key = 'stage:{ino}'"
        ],
    )
    await vfs.write(at("/f"), _streamed(b"new"), atomic=True)
    assert await whole(vfs, "/f") == b"new"
    assert await _stages(vfs) == ([ino], [f"stage:{ino}"])


# A stream that stood still while a sweep dropped its stage fails at its
# next block (EIO) and leaves none of its bytes, rather than land them
# where nothing will name them.
@pytest.mark.asyncio
async def test_a_stream_whose_stage_a_sweep_dropped_fails(vfs: SqlVFS):
    accessor = vfs.accessor
    await vfs.write(at("/f"), b"old")

    async def parts() -> AsyncIterator[bytes]:
        yield b"x" * (FLUSH_BYTES + 1)
        rows = await accessor.query(
            "SELECT key FROM fs_config WHERE key LIKE 'stage:%'"
        )
        ino = int(str(rows[0]["key"]).split(":")[1])
        await accessor.batch(
            [
                SqlStatement("DELETE FROM fs_config WHERE key LIKE 'stage:%'"),
                SqlStatement(f"DELETE FROM fs_data WHERE ino = {ino}"),
                SqlStatement(f"DELETE FROM fs_inode WHERE ino = {ino}"),
            ]
        )
        yield b"y" * (FLUSH_BYTES + 1)

    with pytest.raises(OSError) as raised:
        await vfs.write(at("/f"), parts(), atomic=True)
    assert raised.value.errno == errno.EIO
    assert await whole(vfs, "/f") == b"old"
    assert await _stages(vfs) == ([], [])
    stray = await accessor.query(
        "SELECT ino FROM fs_data WHERE ino NOT IN (SELECT ino FROM fs_inode)"
    )
    assert stray == []


# A stage made but not handed back, its row lost on the way, goes at once
# rather than wait an hour for the sweep.
@pytest.mark.asyncio
async def test_a_stage_not_handed_back_goes_at_once(vfs: SqlVFS):
    accessor = vfs.accessor
    query = accessor.query
    lost: list[str] = []

    async def losing(
        sql: str, params: Sequence[SqlValue] = ()
    ) -> list[SqlRow]:
        if (
            sql.startswith("SELECT key FROM fs_config WHERE key LIKE")
            and not lost
        ):
            lost.append(sql)
            raise OSError(errno.EIO, "the answer was lost")
        return await query(sql, params)

    accessor.query = losing  # type: ignore[method-assign]
    with pytest.raises(OSError, match="the answer was lost"):
        await vfs.write(at("/f"), _streamed(b"new"), atomic=True)
    accessor.query = query  # type: ignore[method-assign]
    assert await _stages(vfs) == ([], [])


# A read whose file went in the middle, removed or replaced whole, fails
# (EIO) rather than read the rest as zeros; a hole the file never wrote
# still reads as zeros.
@pytest.mark.asyncio
async def test_a_read_whose_file_went_fails(vfs: SqlVFS):
    body = bytes(range(1, 256)) * (2 * FLUSH_BYTES // 255 + 1)
    for gone in ("rm", "replace"):
        await vfs.write(at("/f"), body)
        stream = await vfs.read(at("/f"))
        assert not isinstance(stream, bytes)
        source = aiter(stream)
        first = await anext(source)
        assert first == body[: len(first)]
        if gone == "rm":
            await vfs.unlink(at("/f"))
        else:
            await vfs.write(at("/f"), _streamed(b"new"), atomic=True)
        with pytest.raises(OSError) as raised:
            async for _ in source:
                pass
        assert raised.value.errno == errno.EIO
    await vfs.write(at("/f"), b"")
    await vfs.truncate(at("/f"), 3 * CS)
    assert await whole(vfs, "/f") == bytes(3 * CS)
    assert await vfs.read(at("/f"), CS, CS) == bytes(CS)


@pytest.mark.asyncio
async def test_a_batch_write_lands_its_files_in_one_transaction(vfs: SqlVFS):
    # A file replaced across a chunk edge, one made beside it and one made
    # in another folder all land in one batch, and each is recorded once.
    await vfs.mkdir(at("/a"))
    await vfs.write(at("/a/x"), b"old")
    batches: list[int] = []
    driver = vfs.accessor.driver
    batch = driver.batch

    def counting(statements: Sequence[SqlStatement]) -> None:
        batches.append(len(statements))
        batch(statements)

    driver.batch = counting  # type: ignore[method-assign]
    big = b"y" * (CS + 3)
    scope = RecordingScope()
    try:
        await vfs.batch_write(
            [(at("/a/x"), big), (at("/a/y"), b"new"), (at("/z"), b"")]
        )
    finally:
        scope.close()
    assert len(batches) == 1
    assert await whole(vfs, "/a/x") == big
    assert await whole(vfs, "/a/y") == b"new"
    assert await whole(vfs, "/z") == b""
    assert sorted((r.op, r.path, r.bytes) for r in scope.records) == [
        ("write", "/a/x", CS + 3),
        ("write", "/a/y", 3),
        ("write", "/z", 0),
    ]


@pytest.mark.asyncio
async def test_a_batch_write_one_file_refuses_writes_none(vfs: SqlVFS):
    # A missing parent and a folder in a file's place each refuse the
    # whole batch before a statement goes: the file listed first is kept.
    await vfs.write(at("/x"), b"kept")
    await vfs.mkdir(at("/d"))
    with pytest.raises(FileNotFoundError):
        await vfs.batch_write([(at("/x"), b"lost"), (at("/gone/y"), b"y")])
    with pytest.raises(IsADirectoryError):
        await vfs.batch_write([(at("/x"), b"lost"), (at("/d"), b"y")])
    assert await whole(vfs, "/x") == b"kept"
    assert not await vfs.exists(at("/gone"))


@pytest.mark.asyncio
async def test_a_batch_write_builds_again_when_a_file_moves_under_it(
    vfs: SqlVFS,
):
    # Another writer resizes a file after the batch walked it: the guard
    # fails the batch whole, the file's inode is read again and the batch
    # lands on the file as it is now.
    top = vfs.accessor.root_ino()
    await vfs.write(at("/x"), b"one")
    racing(
        vfs,
        [
            "UPDATE fs_inode SET size = size + 1, mtime = mtime + 1"
            " WHERE ino = (SELECT ino FROM fs_dentry"
            f" WHERE parent_ino = {top} AND name = 'x')"
        ],
    )
    await vfs.batch_write([(at("/x"), b"mine"), (at("/y"), b"too")])
    assert await whole(vfs, "/x") == b"mine"
    assert await whole(vfs, "/y") == b"too"


@pytest.mark.asyncio
async def test_a_batch_write_follows_a_file_moved_away_under_it(vfs: SqlVFS):
    # Another writer renames /x and touches it after the batch read it: the
    # batch lands on its inode where it went, as a single write follows
    # its inode, and makes no new /x.
    top = vfs.accessor.root_ino()
    await vfs.write(at("/x"), b"one")
    racing(
        vfs,
        [
            "UPDATE fs_inode SET mtime = mtime + 1 WHERE ino = (SELECT ino"
            f" FROM fs_dentry WHERE parent_ino = {top} AND name = 'x')",
            f"UPDATE fs_dentry SET name = 'moved' WHERE parent_ino = {top}"
            " AND name = 'x'",
        ],
    )
    await vfs.batch_write([(at("/x"), b"mine"), (at("/y"), b"too")])
    assert await whole(vfs, "/moved") == b"mine"
    assert not await vfs.exists(at("/x"))
    assert await whole(vfs, "/y") == b"too"


@pytest.mark.asyncio
async def test_a_batch_write_never_takes_a_name_made_under_it(vfs: SqlVFS):
    # Another writer makes /y after the batch found it absent: the batch
    # fails whole on the database's unique name, as a single write making
    # /y would, rather than writing over the other writer's file.
    top = vfs.accessor.root_ino()
    await vfs.write(at("/x"), b"one")
    racing(
        vfs,
        [
            "INSERT INTO fs_dentry (name, parent_ino, ino) SELECT 'y',"
            f" parent_ino, ino FROM fs_dentry WHERE parent_ino = {top}"
            " AND name = 'x'"
        ],
    )
    with pytest.raises(Exception, match="(?i)unique"):
        await vfs.batch_write([(at("/x"), b"mine"), (at("/y"), b"too")])
    assert await whole(vfs, "/x") == b"one"
    assert await whole(vfs, "/y") == b"one"


@pytest.mark.asyncio
async def test_a_tree_moves_with_one_entry_and_goes_whole(vfs: SqlVFS):
    count = "SELECT COUNT(*) AS n FROM fs_inode"
    before = (await vfs.accessor.query(count))[0]["n"]
    await vfs.mkdir(at("/a/b"), parents=True)
    await vfs.write(at("/a/b/f"), b"hi")
    await vfs.rename(at("/a"), at("/z"))
    assert await whole(vfs, "/z/b/f") == b"hi"
    assert not await vfs.exists(at("/a"))
    with pytest.raises(OSError):
        await vfs.rename(at("/z"), at("/z/b/in"))
    await vfs.rm_r(at("/z"))
    assert await vfs.readdir(at("/")) == []
    assert (await vfs.accessor.query(count))[0]["n"] == before


@pytest.mark.asyncio
async def test_copy_stays_inside_the_database(vfs: SqlVFS):
    await vfs.write(at("/src"), b"copied")
    await vfs.copy(at("/src"), at("/dst"))
    assert await whole(vfs, "/dst") == b"copied"
    assert await whole(vfs, "/src") == b"copied"


@pytest.mark.asyncio
async def test_a_path_deeper_than_one_query_joins_still_walks(vfs: SqlVFS):
    deep = "/" + "/".join(f"d{i}" for i in range(40))
    await vfs.mkdir(at(deep), parents=True)
    await vfs.write(at(f"{deep}/f"), b"deep")
    assert await whole(vfs, f"{deep}/f") == b"deep"
    assert (await vfs.stat(at(deep))).type == FileType.DIRECTORY
    assert not await vfs.exists(at(f"{deep}/nope/f"))


@pytest.mark.asyncio
@pytest.mark.parametrize("depth", [19, 20, 31, 32, 96])
async def test_it_makes_writes_reads_moves_copies_and_removes_deep(
    vfs: SqlVFS, depth: int
):
    d = "/" + "/".join(f"d{i}" for i in range(depth - 1))
    await vfs.mkdir(at(f"{d}/g"), parents=True)
    await vfs.write(at(f"{d}/f"), b"deep")
    assert await whole(vfs, f"{d}/f") == b"deep"
    assert (await vfs.stat(at(f"{d}/g"))).type == FileType.DIRECTORY
    await vfs.rename(at(f"{d}/f"), at(f"{d}/h"))
    assert await whole(vfs, f"{d}/h") == b"deep"
    await vfs.copy(at(f"{d}/h"), at(f"{d}/c"))
    assert await whole(vfs, f"{d}/c") == b"deep"
    await vfs.unlink(at(f"{d}/h"))
    assert not await vfs.exists(at(f"{d}/h"))
    assert [e.name for e in await vfs.readdir(at(d))] == ["c", "g"]
    await vfs.rm_r(at("/d0"))
    assert await vfs.readdir(at("/")) == []


@pytest.mark.asyncio
async def test_a_move_onto_a_directory_written_into_since_its_check_fails(
    vfs: SqlVFS,
):
    top = vfs.accessor.root_ino()
    await vfs.mkdir(at("/src"))
    await vfs.mkdir(at("/dst"))
    racing(
        vfs,
        [
            "INSERT INTO fs_inode (ino, mode, size, mtime)"
            f" VALUES (1000, {FILE}, 0, 0)",
            "INSERT INTO fs_dentry (name, parent_ino, ino) SELECT 'new',"
            f" ino, 1000 FROM fs_dentry WHERE parent_ino = {top} AND name = 'dst'",
        ],
    )
    with pytest.raises(OSError) as raised:
        await vfs.rename(at("/src"), at("/dst"))
    assert raised.value.errno == errno.ENOTEMPTY
    assert await vfs.exists(at("/dst/new"))
    assert await vfs.exists(at("/src"))


@pytest.mark.asyncio
async def test_a_write_whose_directory_went_since_its_lookup_strands_nothing(
    vfs: SqlVFS,
):
    top = vfs.accessor.root_ino()
    await vfs.mkdir(at("/d"))
    racing(
        vfs,
        [
            "DELETE FROM fs_inode WHERE ino IN (SELECT ino FROM fs_dentry"
            f" WHERE parent_ino = {top} AND name = 'd')",
            f"DELETE FROM fs_dentry WHERE parent_ino = {top} AND name = 'd'",
        ],
    )
    with pytest.raises(Exception):
        await vfs.write(at("/d/f"), b"x")
    rows = await vfs.accessor.query(
        f"SELECT ino FROM fs_inode WHERE ino > {top}"
    )
    assert rows == []


@pytest.mark.asyncio
async def test_an_append_raced_by_another_lands_at_the_end_it_left(
    vfs: SqlVFS,
):
    top = vfs.accessor.root_ino()
    await vfs.write(at("/f"), b"a")
    named = (
        f"(SELECT ino FROM fs_dentry WHERE parent_ino = {top} AND name = 'f')"
    )
    ab = (
        "'\\x6162'::bytea"
        if vfs.accessor.driver.dialect == SqlDialect.POSTGRES
        else "X'6162'"
    )
    racing(
        vfs,
        [
            f"UPDATE fs_data SET data = {ab} WHERE ino = {named}",
            f"UPDATE fs_inode SET size = 2, mtime = mtime + 1 WHERE ino = {named}",
        ],
    )
    await vfs.append(at("/f"), b"c")
    assert await whole(vfs, "/f") == b"abc"


@pytest.mark.asyncio
async def test_a_file_moved_while_its_old_name_is_unlinked_is_kept(
    vfs: SqlVFS,
):
    top = vfs.accessor.root_ino()
    await vfs.write(at("/a"), b"kept")
    racing(
        vfs,
        [
            "UPDATE fs_dentry SET name = 'b'"
            f" WHERE parent_ino = {top} AND name = 'a'"
        ],
    )
    await vfs.unlink(at("/a"))
    assert await whole(vfs, "/b") == b"kept"


@pytest.mark.asyncio
async def test_an_append_retries_on_its_own_file_not_its_old_path(
    vfs: SqlVFS,
):
    top = vfs.accessor.root_ino()
    await vfs.write(at("/f"), b"a")
    named = (
        f"(SELECT ino FROM fs_dentry WHERE parent_ino = {top} AND name = 'g')"
    )
    racing(
        vfs,
        [
            "UPDATE fs_dentry SET name = 'g'"
            f" WHERE parent_ino = {top} AND name = 'f'",
            f"UPDATE fs_inode SET mtime = mtime + 1 WHERE ino = {named}",
            "INSERT INTO fs_inode (ino, mode, size, mtime)"
            f" VALUES (1000, {DIR}, 0, 0)",
            "INSERT INTO fs_dentry (name, parent_ino, ino)"
            f" VALUES ('f', {top}, 1000)",
        ],
    )
    await vfs.append(at("/f"), b"c")
    assert await whole(vfs, "/g") == b"ac"
    assert (await vfs.stat(at("/f"))).type == FileType.DIRECTORY


@pytest.mark.asyncio
async def test_a_restore_takes_fresh_inode_numbers(vfs: SqlVFS):
    deep = "/" + "/".join(f"d{i}" for i in range(40))
    await vfs.mkdir(at(deep), parents=True)
    await vfs.write(at(f"{deep}/f"), b"x")

    top = vfs.accessor.root_ino()

    async def inos() -> list[int]:
        rows = await vfs.accessor.query(
            f"SELECT ino FROM fs_inode WHERE ino > {top}"
        )
        return [int(r["ino"] or 0) for r in rows]

    before = max(await inos())
    vfs.load_state(vfs.get_state())
    assert min(await inos()) > before
    assert await whole(vfs, f"{deep}/f") == b"x"
    await vfs.write(at("/later"), b"y")
    assert await whole(vfs, "/later") == b"y"


@pytest.mark.asyncio
async def test_a_folder_counts_its_subfolders_and_dates_its_changes(
    vfs: SqlVFS,
):
    old = "2000-01-01T00:00:00Z"
    await vfs.mkdir(at("/d"))
    await vfs.mkdir(at("/d/s"))
    await vfs.write(at("/d/f"), b"x")
    assert (
        (await vfs.stat(at("/d"))).nlink,
        (await vfs.stat(at("/d/f"))).nlink,
    ) == (3, 1)
    assert {e.name: e.nlink for e in await vfs.readdir(at("/d"))} == {
        "f": 1,
        "s": 2,
    }
    tree = await vfs.read_tree(at("/"))
    assert tree is not None and tree["d"].nlink == 3
    for change in (
        lambda: vfs.write(at("/d/g"), b"y"),
        lambda: vfs.unlink(at("/d/g")),
        lambda: vfs.rename(at("/d/f"), at("/d/h")),
        lambda: vfs.rmdir(at("/d/s")),
    ):
        await vfs.setattr(at("/d"), mtime=old)
        await change()
        assert (await vfs.stat(at("/d"))).modified != old
    assert (await vfs.stat(at("/d"))).nlink == 2


@pytest.mark.asyncio
async def test_it_keeps_the_mtime_and_leaves_the_rest_to_the_namespace(
    vfs: SqlVFS,
):
    await vfs.write(at("/f"), b"x")
    rest = await vfs.setattr(
        at("/f"),
        mode=0o600,
        uid=7,
        atime="2025-01-02T03:04:05Z",
        mtime="2025-08-13T10:00:00.123456789Z",
    )
    assert rest == {"mode": 0o600, "uid": 7, "atime": "2025-01-02T03:04:05Z"}
    assert (await vfs.stat(at("/f"))).modified == (
        "2025-08-13T10:00:00.123456Z"
    )
    await vfs.setattr(at("/f"), mtime="2025-08-13T10:00:00")
    assert (await vfs.stat(at("/f"))).modified == "2025-08-13T10:00:00Z"


@pytest.mark.asyncio
async def test_its_tables_hold_the_tree_and_the_bytes_alone():
    driver = SqliteDriver()
    vfs = SqlVFS(driver=driver)
    try:
        await vfs.mkdir(at("/d"))
        await vfs.write(at("/d/f"), b"hi")
        tables = driver.query(
            "SELECT name FROM sqlite_master WHERE type = 'table'"
            " AND name LIKE 'fs_%' ORDER BY name"
        )
        assert [t["name"] for t in tables] == [
            "fs_config",
            "fs_data",
            "fs_dentry",
            "fs_inode",
        ]
        assert driver.query("SELECT key, value FROM fs_config") == [
            {"key": "chunk_size", "value": str(CS)}
        ]
        tree = driver.query(
            "SELECT d.name, i.mode, i.size FROM fs_dentry d"
            " JOIN fs_inode i ON i.ino = d.ino ORDER BY d.name"
        )
        assert tree == [
            {"name": "d", "mode": DIR, "size": 0},
            {"name": "f", "mode": FILE, "size": 2},
        ]
    finally:
        await vfs.close()
        driver.close()


@pytest.mark.asyncio
async def test_chmod_lands_in_the_namespace_not_the_tables():
    driver = SqliteDriver()
    ws = Workspace({"/w": SqlVFS(driver=driver)}, mode=MountMode.WRITE)
    try:
        r = await ws.shell("touch /w/f && chmod 600 /w/f && stat -c %a /w/f")
        assert await r.stdout_str() == "600\n"
        assert driver.query("SELECT mode FROM fs_inode WHERE ino > 1") == [
            {"mode": FILE}
        ]
    finally:
        await ws.close()
        driver.close()


@pytest.mark.asyncio
async def test_a_cas_record_lands_only_at_the_generation_it_expects():
    driver = SqliteDriver()
    records = SqlRecordClient(driver, "w/sessions/")
    assert await records.cas_put("s", {"generation": 1, "cwd": "/"}, 0)
    assert not await records.cas_put("s", {"generation": 1, "cwd": "/x"}, 0)
    assert await records.cas_put("s", {"generation": 2, "cwd": "/y"}, 1)
    assert not await records.cas_put("s", {"generation": 3, "cwd": "/z"}, 1)
    assert (await records.get("s"))[0] == {"generation": 2, "cwd": "/y"}
    await records.put("legacy", {"cwd": "/"})
    await records.put("legacy", {"cwd": "/"})
    assert await records.cas_put("legacy", {"generation": 1, "cwd": "/a"}, 0)
    assert await SqlRecordClient(driver, "other/").list_names() == []
    assert await records.list_names() == ["legacy", "s"]
    driver.close()


@pytest.mark.asyncio
async def test_sql_namespace_batches_load_replace_and_rename():
    driver = SqliteDriver()
    records = SqlRecordClient(driver, "nodes")
    store = RecordNamespaceStore(records)
    ws = Workspace({"/data": RAMVFS()}, namespace_store=store)
    old = {
        "/data/old/a": {"target": "/a", "generation": 2},
        "/data/old/b": {"target": "/b"},
    }
    try:
        await SqlRecordClient(driver, "other").put("unused", {"target": "/x"})
        await store.set("/stale", {"mode": 1})
        with patch.object(driver, "batch", wraps=driver.batch) as batch:
            await store.replace_all(old)
            assert [
                [statement.sql for statement in call.args[0]]
                for call in batch.call_args_list
            ] == [[RECORD_SQL["delete"]], [RECORD_SQL["put"]] * 2]

        with patch.object(driver, "query", wraps=driver.query) as query:
            assert await store.load() == old
            query.assert_called_once_with(RECORD_SQL["get_all"], ("nodes",))
        assert await records.get("/data/old/a") == (old["/data/old/a"], "2")

        await ws.namespace.ensure_loaded()
        with patch.object(driver, "batch", wraps=driver.batch) as batch:
            assert (
                await ws.namespace.rename_under("/data/old", "/data/new") == 2
            )
            assert [
                [statement.sql for statement in call.args[0]]
                for call in batch.call_args_list
            ] == [[RECORD_SQL["put"]] * 2, [RECORD_SQL["delete"]] * 2]
        assert await store.load() == {
            "/data/new/a": {"target": "/a"},
            "/data/new/b": {"target": "/b"},
        }
    finally:
        await ws.close()
        driver.close()


@pytest.mark.asyncio
async def test_the_next_workspace_on_the_file_keeps_cwd_and_env(tmp_path):
    path = str(tmp_path / "state.db")

    def open_workspace() -> Workspace:
        return Workspace(
            {"/work": SqlVFS(path)},
            mode=MountMode.WRITE,
            workspace_id="w1",
            store=SqlWorkspaceStateStore(SqliteDriver(path), owns_driver=True),
            owns_store=True,
        )

    first = open_workspace()
    try:
        r = await first.shell("mkdir -p /work/p && cd /work/p && export A=1")
        assert r.exit_code == 0
    finally:
        await first.close()
    second = open_workspace()
    try:
        r = await second.shell('pwd; echo "A=$A"')
        assert await r.stdout_str() == "/work/p\nA=1\n"
    finally:
        await second.close()


@pytest.mark.asyncio
async def test_the_shell_runs_and_a_reopened_file_keeps_what_was_written(
    tmp_path,
):
    path = str(tmp_path / "fs.db")
    first = Workspace({"/work": SqlVFS(path)}, mode=MountMode.WRITE)
    try:
        r = await first.shell(
            "mkdir -p /work/out && printf 'b\\na\\n' > /work/out/x.txt"
            " && mv /work/out/x.txt /work/out/y.txt && sort /work/out/y.txt"
        )
        assert r.exit_code == 0
        assert await r.stdout_str() == "a\nb\n"
    finally:
        await first.close()
    second = Workspace({"/work": SqlVFS(path)}, mode=MountMode.WRITE)
    try:
        r = await second.shell("ls /work/out && cat /work/out/y.txt")
        assert await r.stdout_str() == "y.txt\nb\na\n"
    finally:
        await second.close()


@pytest.mark.asyncio
async def test_a_snapshot_carries_the_files_into_a_fresh_mount():
    source = SqlVFS()
    ws = Workspace({"/w": source}, mode=MountMode.WRITE)
    try:
        r = await ws.shell("mkdir -p /w/d && printf hi > /w/d/f")
        assert r.exit_code == 0
        state = source.get_state()
    finally:
        await ws.close()
    assert state["config"] == {}
    assert state["files"] == {"/d/f": b"hi"}
    assert state["dirs"] == ["/", "/d"]
    copy = SqlVFS()
    copy.load_state(state)
    try:
        assert await whole(copy, "/d/f") == b"hi"
        assert (await copy.stat(at("/d"))).type == FileType.DIRECTORY
    finally:
        await copy.close()


@pytest.mark.asyncio
async def test_an_uncapped_database_grows(vfs: SqlVFS):
    assert (await vfs.capacity()).state == CapacityState.ELASTIC
    folder = "" if vfs.accessor.root == "/" else vfs.accessor.root
    assert vfs.storage_location() == (
        f"sql:{vfs.accessor.driver.location}{folder}"
    )


def test_two_memory_databases_differ_and_two_names_of_one_file_agree(
    tmp_path,
):
    assert SqlVFS().storage_location() != SqlVFS().storage_location()
    path = tmp_path / "fs.db"
    assert (
        SqlVFS(str(path)).storage_location()
        == SqlVFS(f"{tmp_path}/./fs.db").storage_location()
    )


@pytest.mark.asyncio
async def test_its_ops_are_recorded_under_its_own_name(vfs: SqlVFS):
    path = at("/f")
    scope = RecordingScope()
    await vfs.write(path, b"hi")
    assert await vfs.read(path, 0, 2) == b"hi"
    scope.close()
    assert [(r.op, r.source) for r in scope.records] == [
        ("write", "sql"),
        ("read", "sql"),
    ]


def test_it_takes_a_path_or_a_driver_not_both():
    with pytest.raises(ValueError, match="a path or a driver, not both"):
        SqlVFS(":memory:", driver=SqliteDriver())


async def names(vfs: SqlVFS) -> list[str]:
    return [e.name for e in await vfs.readdir(at("/"))]


@pytest.mark.asyncio
async def test_a_folder_of_the_database_is_made_and_the_whole_shows_it():
    driver = SqliteDriver()
    whole_db = SqlVFS(driver=driver)
    folder = SqlVFS(driver=driver, root="/workspace/")
    await folder.write(at("/a.txt"), b"hi")
    assert await names(folder) == ["a.txt"]
    assert await names(whole_db) == ["workspace"]
    assert await whole(whole_db, "/workspace/a.txt") == b"hi"
    assert folder.storage_location() == (
        f"{whole_db.storage_location()}/workspace"
    )
    driver.close()


@pytest.mark.asyncio
async def test_a_gone_folder_is_made_again_and_a_file_at_it_refused():
    driver = SqliteDriver()
    whole_db = SqlVFS(driver=driver)
    await whole_db.write(at("/f"), b"x")
    with pytest.raises(NotADirectoryError):
        await SqlVFS(driver=driver, root="/f").readdir(at("/"))
    folder = SqlVFS(driver=driver, root="/d")
    await folder.write(at("/a"), b"x")
    await whole_db.rm_r(at("/d"))
    assert await names(folder) == []
    assert folder.get_state()["files"] == {}
    await folder.write(at("/b"), b"y")
    assert await whole(whole_db, "/d/b") == b"y"
    driver.close()


@pytest.mark.asyncio
async def test_a_file_at_the_folder_is_no_directory_nor_written_beside():
    driver = SqliteDriver()
    whole_db = SqlVFS(driver=driver)
    folder = SqlVFS(driver=driver, root="/d")
    await folder.write(at("/a"), b"x")
    await whole_db.rm_r(at("/d"))
    await whole_db.write(at("/d"), b"file")
    with pytest.raises(NotADirectoryError):
        await folder.stat(at("/"))
    with pytest.raises(NotADirectoryError):
        await folder.mkdir(at("/"))
    with pytest.raises(NotADirectoryError):
        await folder.mkdir(at("/x/y"), parents=True)
    with pytest.raises(NotADirectoryError):
        await folder.write(at("/"), b"z")
    assert driver.query("SELECT name FROM fs_dentry WHERE name = ''") == []
    under = driver.query(
        "SELECT name FROM fs_dentry WHERE parent_ino ="
        " (SELECT ino FROM fs_dentry WHERE parent_ino = 1 AND name = 'd')"
    )
    assert under == []
    driver.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("first", ["whole", "folder"])
async def test_both_snapshots_restore_in_either_order(first: str):
    driver = SqliteDriver()
    whole_db = SqlVFS(driver=driver)
    folder = SqlVFS(driver=driver, root="/w")
    await whole_db.write(at("/keep"), b"k")
    # The whole database's snapshot comes first, before the folder's
    # first op made the folder.
    whole_state = whole_db.get_state()
    own = folder.get_state()
    await folder.write(at("/later"), b"l")
    if first == "folder":
        folder.load_state(own)
    whole_db.load_state(whole_state)
    if first == "whole":
        folder.load_state(own)
    assert await names(folder) == []
    assert await whole(whole_db, "/keep") == b"k"
    driver.close()


@pytest.mark.asyncio
async def test_a_restore_whose_folder_went_before_its_batch_strands_nothing():
    driver = SqliteDriver()
    whole_db = SqlVFS(driver=driver)
    folder = SqlVFS(driver=driver, root="/d")
    await folder.write(at("/a"), b"x")
    state = folder.get_state()
    top = folder.accessor.root_ino()
    racing(
        folder,
        [
            *clear_under(top),
            "DELETE FROM fs_dentry WHERE parent_ino = 1 AND name = 'd'",
            f"DELETE FROM fs_inode WHERE ino = {top}",
        ],
    )
    with pytest.raises(Exception):
        folder.load_state(state)
    assert await names(whole_db) == []
    assert driver.query("SELECT COUNT(*) AS n FROM fs_inode")[0]["n"] == 1
    driver.close()


@pytest.mark.asyncio
async def test_two_writes_on_one_file_through_two_mounts_overlap():
    driver = SqliteDriver()
    whole_db = SqlVFS(driver=driver, capacity=100)
    folder = SqlVFS(driver=driver, root="/w", capacity=100)
    usage = whole_db.usage
    assert usage is not None
    await whole_db.mkdir(at("/w"))
    gate = asyncio.Event()

    async def slow() -> AsyncIterator[bytes]:
        yield b"ab"
        await gate.wait()
        yield b"cd"

    first = asyncio.create_task(folder.write(at("/f"), slow()))
    while len(usage.active) < 1:
        await asyncio.sleep(0.01)
    # The second lands while the first is open, and marks the count for
    # a recount, as two writes on one file through one mount do.
    assert not usage.dirty
    await whole_db.write(at("/w/f"), b"xyz")
    assert usage.dirty
    gate.set()
    await first
    driver.close()


@pytest.mark.asyncio
async def test_a_capped_write_walks_its_path_once_and_counts_what_it_wrote():
    driver = SqliteDriver()
    vfs = SqlVFS(driver=driver, capacity=100)
    usage = vfs.usage
    assert usage is not None
    await vfs.mkdir(at("/d"))
    await vfs.write(at("/d/warm"), b"")
    asked: list[str] = []
    query = driver.query

    def counting(sql: str, params: Sequence[SqlValue] = ()):
        asked.append(sql)
        return query(sql, params)

    driver.query = counting  # type: ignore[method-assign]
    await vfs.write(at("/d/f"), b"abcd")
    assert len(asked) == 1
    assert usage.used == 4
    await vfs.write(at("/d/f"), b"xy")
    assert usage.used == 2
    await vfs.append(at("/d/f"), b"123")
    assert usage.used == 5
    await vfs.write(at("/d/f"), _streamed(b"ab", b"cd"))
    assert usage.used == 4
    await vfs.append(at("/d/f"), _streamed(b"ab", b"cd"))
    assert usage.used == 8
    assert await whole(vfs, "/d/f") == b"abcdabcd"
    assert (
        usage.used
        == (
            await vfs.accessor.query(
                "SELECT COALESCE(SUM(size), 0) AS n FROM fs_inode WHERE ino IN"
                " (SELECT ino FROM fs_dentry WHERE name = 'f')"
            )
        )[0]["n"]
    )
    # A replacement refused part way has emptied the file, and the count
    # follows the file as it stands, not as the write first found it.
    small = SqlVFS(capacity=8)
    await small.write(at("/f"), b"abcdefgh")
    with pytest.raises(OSError) as raised:
        await small.write(at("/f"), _streamed(b"123456789"))
    assert raised.value.errno == errno.EDQUOT
    assert small.usage is not None and small.usage.used == 0
    await small.write(at("/g"), b"1")
    assert small.usage.used == 1
    await small.close()
    driver.close()


@pytest.mark.asyncio
async def test_stat_and_read_share_one_walk_until_another_writer_lands():
    driver = SqliteDriver()
    vfs = SqlVFS(driver=driver)
    other = SqlVFS(driver=driver, root="/src")
    path = at("/src/f")
    try:
        await vfs.mkdir(at("/src"))
        await vfs.write(path, b"one")
        with patch.object(driver, "query", wraps=driver.query) as query:
            assert (await vfs.stat(path)).size == 3
            assert await whole(vfs, "/src/f") == b"one"
            assert query.call_count == 2
        await other.write(at("/f"), b"longer")
        assert (await vfs.stat(path)).size == 6
        driver.query("UPDATE fs_dentry SET name = 'moved' WHERE name = 'src'")
        with pytest.raises(FileNotFoundError):
            await vfs.stat(path)
        assert await whole(vfs, "/moved/f") == b"longer"
    finally:
        driver.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("batch", [True, False])
async def test_read_waits_for_an_in_flight_sqlite_write(batch: bool):
    driver = SqliteDriver()
    vfs = SqlVFS(driver=driver)
    loop = asyncio.get_running_loop()
    writing = asyncio.Event()
    reading = threading.Event()
    query = vfs.accessor.query
    update = "UPDATE fs_inode SET size = 6 WHERE size = 3"

    def trace(sql: str) -> None:
        if sql == update:
            loop.call_soon_threadsafe(writing.set)
            reading.wait(timeout=10)

    async def read_query(
        sql: str, params: Sequence[SqlValue] = ()
    ) -> list[SqlRow]:
        reading.set()
        return await query(sql, params)

    try:
        await vfs.write(at("/f"), b"abc")
        assert (await vfs.stat(at("/f"))).size == 3
        driver._open().set_trace_callback(trace)
        statements = [
            SqlStatement(update),
            SqlStatement("UPDATE fs_data SET data = ?", (b"longer",)),
        ]
        writer = asyncio.create_task(
            asyncio.to_thread(driver.batch, statements)
            if batch
            else asyncio.to_thread(driver.query, update)
        )
        try:
            await asyncio.wait_for(writing.wait(), timeout=10)
            with patch.object(vfs.accessor, "query", read_query):
                data = await whole(vfs, "/f")
        finally:
            reading.set()
            await writer
        assert data == (b"longer" if batch else b"abc\0\0\0")
    finally:
        driver.close()


@pytest.mark.asyncio
async def test_path_probes_share_a_missing_ancestor_until_it_is_created():
    driver = SqliteDriver()
    vfs = SqlVFS(driver=driver)
    try:
        await vfs.write(at("/usr2"), b"other")
        with patch.object(driver, "query", wraps=driver.query) as query:
            for path in ("/usr/local/bin/grep", "/usr/bin/wc", "/usr"):
                with pytest.raises(FileNotFoundError):
                    await vfs.stat(at(path))
            assert query.call_count == 1
        assert (await vfs.stat(at("/usr2"))).size == 5
        with pytest.raises(FileNotFoundError):
            await vfs.stat(at("/usr/bin/wc"))
        await vfs.mkdir(at("/usr/bin"), True)
        await vfs.write(at("/usr/bin/wc"), b"now")
        assert (await vfs.stat(at("/usr/bin/wc"))).size == 3
    finally:
        driver.close()


@pytest.mark.asyncio
async def test_sql_stat_groups_siblings_without_fetching_file_data():
    vfs = SqlVFS()
    ws = Workspace({"/work": vfs})
    try:
        for name in ("a", "bb", "ccc"):
            await vfs.write(at("/" + name), name.encode())
        with patch.object(
            vfs.accessor, "query", wraps=vfs.accessor.query
        ) as query:
            result = await ws.shell(
                "stat -c %s /work/ccc /work/a /work/bb /work/a"
            )
        assert (result.exit_code, result.stdout) == (0, b"3\n1\n2\n1\n")
        (call,) = query.call_args_list
        assert "d.name IN" in call.args[0] and "fs_data" not in call.args[0]
        assert set(call.args[1][1:]) == {"a", "bb", "ccc"}

        stat = vfs.stat
        seen = []

        async def counted(path: PathSpec):
            seen.append(path.virtual)
            return await stat(path)

        with patch.object(vfs, "stat", counted):
            assert vfs.read_many([at("/a"), at("/bb")], first_lines=0) is None
            result = await ws.shell("stat -c %s /work/a /work/bb")
            assert (result.exit_code, result.stdout) == (0, b"1\n2\n")
            assert seen == ["/work/a", "/work/bb"]
        with patch.object(vfs, "read", wraps=vfs.read):
            assert vfs.read_many([at("/a"), at("/bb")], first_lines=0) is None
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_sql_walks_skip_unobserved_directory_counts():
    vfs = SqlVFS()
    ws = Workspace({"/work": vfs})
    try:
        await vfs.mkdir(at("/d/sub"), parents=True)
        with patch.object(
            vfs.accessor, "query", wraps=vfs.accessor.query
        ) as query:
            short = await ws.shell("ls /work")
            assert (short.exit_code, short.stdout) == (0, b"d\n")
            found = await ws.shell("find /work -maxdepth 1 -type d")
            assert (found.exit_code, found.stdout) == (0, b"/work\n/work/d\n")
            tree = await ws.shell("tree -L 1 /work")
            assert tree.exit_code == 0 and b"d" in tree.stdout
            assert not any(
                "AS subdirs" in q.args[0] for q in query.call_args_list
            )
            long = await ws.shell("ls -l /work")
            assert long.exit_code == 0 and b" 3 root " in long.stdout
            assert any("AS subdirs" in q.args[0] for q in query.call_args_list)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_sql_stat_drops_a_batch_when_a_borrower_writes():
    vfs = SqlVFS()
    ws = Workspace({"/work": vfs})
    borrower = SqlVFS(driver=vfs.accessor.driver)
    query = vfs.accessor.query
    changed = False

    async def race(sql: str, params: Sequence[SqlValue] = ()) -> list[SqlRow]:
        nonlocal changed
        rows = await query(sql, params)
        if "d.name IN" in sql and not changed:
            changed = True
            await borrower.write(at("/a"), b"longer")
        return rows

    try:
        await vfs.write(at("/a"), b"x")
        await vfs.write(at("/b"), b"xx")
        assert borrower.read_many([at("/a"), at("/b")], first_lines=0) is None
        with patch.object(vfs.accessor, "query", race):
            result = await ws.shell("stat -c %s /work/a /work/b")
        assert changed
        assert (result.exit_code, result.stdout) == (0, b"6\n2\n")
    finally:
        await borrower.close()
        await ws.close()


@pytest.mark.asyncio
async def test_projected_sql_listings_skip_directory_counts(vfs: SqlVFS):
    await vfs.mkdir(at("/d/sub"), parents=True)
    options = ReadDirOptions(
        remaining_depth=2, metadata_fields=MetadataFields.BASIC
    )
    with patch.object(
        vfs.accessor, "query", wraps=vfs.accessor.query
    ) as query:
        directory = await vfs.stat(
            at("/d"), metadata_fields=MetadataFields.BASIC
        )
        listing = await vfs.readdir(at("/"), options=options)
    assert directory.nlink is None
    assert isinstance(listing, DirListing)
    assert listing.entries[0].nlink is None
    assert listing.seeds["d"][0].nlink is None
    assert not any("AS subdirs" in q.args[0] for q in query.call_args_list)
    assert (await vfs.stat(at("/d"))).nlink == 3
    assert (await vfs.readdir(at("/")))[0].nlink == 3


@pytest.mark.asyncio
async def test_a_shared_database_always_checks_the_path(tmp_path):
    path = str(tmp_path / "shared.db")
    first = SqlVFS(path=path)
    second = SqlVFS(path=path)
    try:
        await first.write(at("/f"), b"x")
        assert (await first.stat(at("/f"))).size == 1
        await second.write(at("/f"), b"new bytes")
        assert await whole(first, "/f") == b"new bytes"
    finally:
        await first.close()
        await second.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["file", "driver", "owner", "late-borrower"])
async def test_zero_ttl_walk_sees_another_sql_writer_after_listing(
    tmp_path, kind
):
    driver = SqliteDriver() if kind == "driver" else None
    path = str(tmp_path / "shared.db") if kind == "file" else None
    first = SqlVFS(path=path, driver=driver)
    shared = first.accessor.driver if path is None else None
    second = (
        None if kind == "late-borrower" else SqlVFS(path=path, driver=shared)
    )
    ws = Workspace({"/work": first}, index=IndexConfig(ttl=0))
    readdir = first.readdir

    async def list_then_write(path, *, options=None):
        nonlocal second
        rows = await readdir(path, options=options)
        if second is None:
            second = SqlVFS(driver=first.accessor.driver)
        await second.write(at("/f"), b"new bytes")
        return rows

    try:
        await first.write(at("/f"), b"x")
        with patch.object(first, "readdir", list_then_write):
            result = await ws.shell("find /work -maxdepth 1 -type f -size 9c")
        assert (result.exit_code, result.stdout) == (0, b"/work/f\n")
    finally:
        if second is not None:
            await second.close()
        await ws.close()
        if driver is not None:
            driver.close()


@pytest.mark.asyncio
async def test_a_sole_writer_walks_one_name_through_the_folder_it_just_walked():
    driver = SqliteDriver()
    assert driver.exclusive
    vfs = SqlVFS(driver=driver)
    await vfs.mkdir(at("/a/b/c"), parents=True)
    await vfs.write(at("/a/b/c/one"), b"1")
    asked: list[str] = []
    query = driver.query

    def counting(sql: str, params: Sequence[SqlValue] = ()):
        asked.append(sql)
        return query(sql, params)

    driver.query = counting  # type: ignore[method-assign]
    await vfs.write(at("/a/b/c/two"), b"2")
    assert [sql.count("LEFT JOIN fs_dentry") for sql in asked] == [1]
    assert await whole(vfs, "/a/b/c/one") == b"1"
    # A folder that moved is walked afresh: the old name misses, the new
    # one holds what was written.
    await vfs.rename(at("/a/b"), at("/a/z"))
    with pytest.raises(OSError) as raised:
        await vfs.write(at("/a/b/c/three"), b"3")
    assert raised.value.errno == errno.ENOENT
    assert await whole(vfs, "/a/z/c/two") == b"2"
    # One removed and made again is not the one remembered.
    await vfs.rm_r(at("/a/z/c"))
    await vfs.mkdir(at("/a/other"))
    with pytest.raises(OSError) as raised:
        await vfs.write(at("/a/z/c/four"), b"4")
    assert raised.value.errno == errno.ENOENT
    assert not await vfs.exists(at("/a/other/four"))
    await vfs.mkdir(at("/a/z/c"))
    await vfs.write(at("/a/z/c/five"), b"5")
    assert await whole(vfs, "/a/z/c/five") == b"5"
    await vfs.close()


SEARCHES = [
    "git grep -n needle",
    "git grep -in needle",
    "git grep -c needle",
    "git grep -l needle",
    "git grep -L needle",
    "git grep -vn needle -- b.txt",
    "git grep -n 'nee[d]le'",
    "git grep -n -e alpha -e beta",
    "git grep -n absent",
    "git grep -n needle -- src",
    "git grep -qi needle -- d src; echo quiet=$?",
    "git grep -in needle -- d src",
    "ast-grep run -p 'needle($A)' .",
    "ast-grep run -l ts -p 'needle($A)' .",
    "ast-grep run -p '$A($B)' src",
    "ast-grep run -p 'needle($A)' src/two.ts",
    "grep -rn needle .",
    "rg -n needle",
]


async def _searched(vfs: BaseVFS) -> tuple[Workspace, list[tuple]]:
    ws = Workspace({"/": RAMVFS(), "/w": vfs}, mode=MountMode.WRITE)
    ws.register_cli("git", GIT)
    ws.register_cli("ast-grep", AST_GREP)
    seeded = await ws.shell(
        "cd /w && git init repo >/dev/null && cd repo && mkdir d src"
        " && printf 'alpha needle\\n' > a.txt && printf 'beta\\n' > b.txt"
        " && printf 'x\\nNeedle two\\n' > d/c.txt"
        " && printf 'needle(1)\\n' > src/one.ts"
        " && printf 'other(2)\\n' > src/two.ts"
        " && printf 'needle(3)\\n' > src/three.py && git add -A"
    )
    assert seeded.exit_code == 0, seeded.stderr
    ws.create_session(
        "sealed",
        profile={
            "commands": {
                "*": [
                    "allow",
                    {
                        "decision": "deny",
                        "reason": "sealed",
                        "paths": ["/w/repo/b.txt"],
                    },
                ]
            }
        },
    )
    ws.create_session(
        "walled",
        profile={
            "commands": {
                "*": [
                    "allow",
                    {
                        "decision": "deny",
                        "reason": "walled",
                        "paths": ["/w/repo/src"],
                    },
                ]
            }
        },
    )
    answers = []
    for session in (None, "sealed", "walled"):
        for line in SEARCHES:
            ran = await ws.shell(
                f"cd /w/repo && {line}",
                **({} if session is None else {"session_id": session}),
            )
            answers.append((line, ran.stdout, ran.stderr, ran.exit_code))
    return ws, answers


@pytest.mark.asyncio
async def test_a_search_narrowed_by_the_database_answers_as_a_full_read():
    ram, read_all = await _searched(RAMVFS())
    sql, narrowed = await _searched(SqlVFS(":memory:"))
    try:
        assert narrowed == read_all
    finally:
        await ram.close()
        await sql.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, skipped, scope",
    [
        ("git grep -n needle", {"b.txt", "src/two.ts"}, "/w/repo"),
        ("git grep -n needle -- src", {"src/two.ts"}, "/w/repo/src"),
        ("git grep -n needle -- a.txt", {"b.txt"}, None),
        ("git grep -n alpha", {"b.txt", "d/c.txt", "src/one.ts"}, "/w/repo"),
        ("ast-grep run -p 'needle($A)' .", {"src/two.ts"}, "/w/repo"),
    ],
)
async def test_a_search_reads_only_the_files_the_database_names(
    line: str, skipped: set[str], scope: str | None
):
    # The database is asked about the folder the search covers, no wider,
    # and not at all for a file the line names; no file it rules out is
    # opened.
    vfs = SqlVFS(":memory:")
    ws, _ = await _searched(vfs)
    try:
        opened: list[str] = []
        asked: list[str] = []
        read, containing = vfs.read, vfs.files_containing

        @functools.wraps(read)
        async def reading(path: PathSpec, *args, **kwargs):
            opened.append(path.virtual)
            return await read(path, *args, **kwargs)

        @functools.wraps(containing)
        async def searching(path: PathSpec, *args, **kwargs):
            asked.append(path.virtual)
            return await containing(path, *args, **kwargs)

        vfs.read = reading  # type: ignore[method-assign]
        vfs.files_containing = searching  # type: ignore[method-assign]
        ran = await ws.shell(f"cd /w/repo && {line}")
        assert ran.exit_code == 0, ran.stderr
        assert ran.stdout
        assert set(asked) == ({scope} if scope else set())
        assert not {f"/w/repo/{name}" for name in skipped} & set(opened)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_mkdir_refuses_a_taken_name_itself():
    vfs = SqlVFS()
    assert vfs.refuses_taken
    await vfs.mkdir(at("/d"))
    await vfs.write(at("/f"), b"x")
    for taken in ("/d", "/f"):
        with pytest.raises(OSError) as raised:
            await vfs.mkdir(at(taken))
        assert raised.value.errno == errno.EEXIST
    await vfs.mkdir(at("/d"), parents=True)
    with pytest.raises(OSError) as raised:
        await vfs.mkdir(at("/f"), parents=True)
    assert raised.value.errno == errno.EEXIST
    await vfs.close()


@pytest.mark.asyncio
async def test_mounts_on_one_driver_count_against_one_capacity():
    driver = SqliteDriver()
    whole_db = SqlVFS(driver=driver, capacity=10)
    folder = SqlVFS(driver=driver, root="/w", capacity=10)
    assert folder.usage is whole_db.usage
    assert SqlVFS(driver=driver, capacity=20).usage is not whole_db.usage
    assert SqlVFS(capacity=10).usage is not whole_db.usage
    await whole_db.write(at("/x"), b"123456")
    with pytest.raises(OSError) as raised:
        await folder.write(at("/y"), b"123456")
    assert raised.value.errno == errno.EDQUOT
    await folder.write(at("/y"), b"1234")
    assert await folder.capacity() == await whole_db.capacity()
    report = await whole_db.capacity()
    assert (report.used, report.available) == (10, 0)
    driver.close()


@pytest.mark.asyncio
async def test_a_capped_batch_moves_room_between_files_through_a_folder():
    # A batch fills the database, counting it first; then a batch through
    # a mount on /w that fills one file and empties another fits, and is
    # counted as measured; one past the cap writes nothing.
    driver = SqliteDriver()
    whole_db = SqlVFS(driver=driver, capacity=10)
    folder = SqlVFS(driver=driver, root="/w", capacity=10)
    await folder.batch_write([(at("/a"), b"1234567890")])
    assert (await whole_db.capacity()).used == 10
    await folder.batch_write([(at("/b"), b"abcdefghij"), (at("/a"), b"")])
    assert await whole(folder, "/b") == b"abcdefghij"
    assert (await whole_db.capacity()).used == 10
    with pytest.raises(OSError) as raised:
        await folder.batch_write([(at("/a"), b"1"), (at("/c"), b"2")])
    assert raised.value.errno == errno.EDQUOT
    assert await whole(folder, "/a") == b""
    assert not await folder.exists(at("/c"))
    assert (await whole_db.capacity()).used == 10
    driver.close()


@pytest.mark.asyncio
async def test_a_folder_snapshots_and_restores_alone():
    driver = SqliteDriver()
    whole_db = SqlVFS(driver=driver)
    folder = SqlVFS(driver=driver, root="/w")
    await whole_db.write(at("/keep"), b"k")
    await folder.mkdir(at("/d"))
    await folder.write(at("/d/a"), b"a")
    state = folder.get_state()
    assert list(state["files"]) == ["/d/a"]
    assert state["dirs"] == ["/", "/d"]
    await folder.write(at("/b"), b"b")
    await folder.rm_r(at("/d"))
    folder.load_state(state)
    assert await names(folder) == ["d"]
    assert await whole(folder, "/d/a") == b"a"
    assert await names(whole_db) == ["keep", "w"]
    assert await whole(whole_db, "/keep") == b"k"
    # Every inode but the root has one entry naming it: the restore
    # stranded none, its own counting inode included.
    inodes = driver.query("SELECT COUNT(*) AS n FROM fs_inode")[0]["n"]
    entries = driver.query("SELECT COUNT(*) AS n FROM fs_dentry")[0]["n"]
    assert inodes == entries + 1
    driver.close()


@pytest.mark.asyncio
async def test_the_shell_gets_root_and_workspace_on_one_database():
    driver = SqliteDriver()
    ws = Workspace(
        {
            "/": SqlVFS(driver=driver, capacity=1000),
            "/workspace": SqlVFS(
                driver=driver, root="/workspace", capacity=1000
            ),
        },
        mode=MountMode.WRITE,
    )
    try:
        r = await ws.shell(
            "printf hi > /workspace/a.txt && printf yo > /b.txt"
            " && ls /workspace && cat /workspace/a.txt && du -s /workspace"
        )
        assert await r.stderr_str() == ""
        assert await r.stdout_str() == "a.txt\nhi8\t/workspace\n"
        assert await whole(SqlVFS(driver=driver), "/workspace/a.txt") == b"hi"
    finally:
        await ws.close()
        driver.close()


def test_only_a_database_in_memory_counts_as_written_by_the_workspace_alone(
    tmp_path,
):
    assert SqlVFS().sole_writer is True
    assert SqlVFS(path=str(tmp_path / "shared.db")).sole_writer is False
    assert SqlVFS(driver=SqliteDriver(":memory:")).sole_writer is True
    assert PostgresSqlDriver("postgresql://u@h/db").exclusive is False
