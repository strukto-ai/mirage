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

import json
import math
import re
import sqlite3
from collections.abc import AsyncIterator, Callable
from contextlib import closing
from dataclasses import FrozenInstanceError, replace
from pathlib import Path
from typing import Literal

import pytest

from mirage.cache.file.config import CacheConfig
from mirage.cache.index.store import IndexCacheStore
from mirage.errors.fs import enoent
from mirage.rs.stream import OpenStream
from mirage.types import (
    LINK_TARGET_KEY,
    FileEntry,
    FileSearchQuery,
    FileStat,
    FileType,
    Limit,
    PathSpec,
    SearchMode,
    SearchSyntax,
)
from mirage.utils.clock import ManualClock
from mirage.utils.key_prefix import mounted_path, normalize
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.types import FileSearchControls
from mirage.workspace import Workspace

pytestmark = pytest.mark.asyncio

FIXTURE = json.loads(
    (
        Path(__file__).resolve().parents[5]
        / "integ/fixtures/search/sqlite-bm25.json"
    ).read_text()
)
CASES = FIXTURE["commands"]
DIRECTORIES = {
    "": FileStat(name="/", type=FileType.DIRECTORY),
    "child": FileStat(name="child", type=FileType.DIRECTORY),
}


def _file_stat(key: str, size: int | None) -> FileStat:
    return FileStat(name=key.rsplit("/", 1)[-1], type=FileType.FILE, size=size)


def _fts_query(texts: tuple[str, ...]) -> str:
    return " OR ".join('"' + text.replace('"', '""') + '"' for text in texts)


class SQLiteVFS(VFS):
    name = "documents"
    walk_limit = -1

    def __init__(self, *, wide: bool = False, ignore: bool = False) -> None:
        super().__init__()
        self.db = sqlite3.connect(":memory:")
        documents = dict(FIXTURE["documents"])
        if wide:
            documents.update(
                (f"unrelated-{i}", FIXTURE["decoy"])
                for i in range(FIXTURE["unrelated"])
            )
        if ignore:
            documents[".rgignore"] = "child/\n"
        for sql in FIXTURE["setupSql"]:
            self.db.execute(sql)
        self.db.executemany(
            "INSERT INTO documents VALUES (?, ?)", documents.items()
        )
        self.db.execute(FIXTURE["indexSql"])
        self.selects: list[str] = []
        self.stats: list[str] = []
        self.listings: list[str] = []
        self.reads: list[str] = []
        self.unreadable: str | None = None

    def select(self, sql: str, *args: str | int) -> sqlite3.Cursor:
        self.selects.append(sql)
        return self.db.execute(sql, args)

    async def stat(self, path: PathSpec) -> FileStat:
        key = path.vfs_path
        self.stats.append(key)
        if key in DIRECTORIES:
            return DIRECTORIES[key]
        with closing(
            self.select(
                "SELECT length(CAST(body AS BLOB)) FROM documents WHERE path = ?",
                key,
            )
        ) as cursor:
            row = cursor.fetchone()
        if row is None:
            raise enoent(path)
        return _file_stat(key, row[0])

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        key = path.vfs_path
        self.listings.append(key)
        if key not in DIRECTORIES:
            raise enoent(path)
        entries = [DIRECTORIES["child"]] if not key else []
        with closing(
            self.select(
                "SELECT path, length(CAST(body AS BLOB)) FROM documents "
                "WHERE instr(path, ?1) = 1 "
                "AND instr(substr(path, length(?1) + 1), '/') = 0",
                normalize(key),
            )
        ) as cursor:
            entries.extend(_file_stat(k, size) for k, size in cursor)
        return sorted(entries, key=lambda entry: entry.name)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        key = path.vfs_path
        self.reads.append(key)
        if key == self.unreadable:
            raise enoent(path)
        with closing(
            self.select(
                "SELECT CAST(body AS BLOB) FROM documents WHERE path = ?", key
            )
        ) as cursor:
            row = cursor.fetchone()
        if row is None:
            raise enoent(path)
        data: bytes = row[0]
        return data[offset:] if size is None else data[offset : offset + size]


class IndexedSQLiteVFS(SQLiteVFS):
    def __init__(
        self,
        *,
        wide: bool = False,
        ignore: bool = False,
        decline: bool = False,
        refuse: bool = False,
        fail: bool = False,
        inline_cap: int | None = None,
        metadata: Literal[
            "known",
            "unknown",
            "omitted",
            "partial",
            "opaque",
            "opaque_revision",
        ] = "known",
    ) -> None:
        super().__init__(wide=wide, ignore=ignore)
        self.search_covers_tree = not ignore
        self.decline = decline
        self.refuse = refuse
        self.fail = fail
        self.inline_cap = inline_cap
        self.metadata = metadata
        self.searches: list[tuple[str, tuple[str, ...], bool, bool]] = []
        self.containing: list[str] = []
        self.yielded: list[str] = []
        self.active_cursors = 0

    async def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> AsyncIterator[FileEntry] | None:
        texts = query.texts
        self.searches.append(
            (scope.virtual, texts, query.ignore_case, query.whole_word)
        )
        if self.refuse and not texts:
            raise ValueError("search a word of 3 or more letters")
        if self.decline or not texts or any(len(text) < 3 for text in texts):
            return None
        remaining = (
            controls.inline_bytes
            if self.inline_cap is None
            else min(controls.inline_bytes, self.inline_cap)
        )
        return self._candidates(scope, texts, remaining)

    async def _candidates(
        self, scope: PathSpec, texts: tuple[str, ...], remaining: int
    ) -> AsyncIterator[FileEntry]:
        self.active_cursors += 1
        try:
            with closing(
                self.select(
                    FIXTURE["rankSql"],
                    remaining,
                    _fts_query(texts),
                    normalize(scope.vfs_path),
                )
            ) as cursor:
                parent_sent = False
                for at, (key, size, content) in enumerate(cursor):
                    if (
                        not parent_sent
                        and not scope.vfs_path
                        and key.startswith("child/")
                    ):
                        yield FileEntry(
                            mounted_path(scope, "/child"), DIRECTORIES["child"]
                        )
                        parent_sent = True
                    if self.fail and at == 1:
                        raise OSError("search cursor failed")
                    if content is not None and size <= remaining:
                        remaining -= size
                    else:
                        content = None
                    metadata = self.metadata if key == "a" else "known"
                    info = _file_stat(
                        key, None if metadata == "unknown" else size
                    )
                    if metadata in ("opaque", "opaque_revision"):
                        info.extra["id"] = b"document-a"
                        if metadata == "opaque_revision":
                            info = replace(info, revision="v1")
                    if metadata == "partial" and content is not None:
                        content = content[:2]
                    self.yielded.append(key)
                    yield FileEntry(
                        path=mounted_path(scope, f"/{key}"),
                        stat=None if metadata == "omitted" else info,
                        content=content,
                    )
        finally:
            self.active_cursors -= 1

    async def files_containing(
        self, path: PathSpec, text: str, *, whole_word: bool, ignore_case: bool
    ) -> list[PathSpec] | None:
        self.containing.append(text)
        if len(text) < 3:
            return None
        with closing(
            self.select(
                FIXTURE["rankSql"],
                0,
                _fts_query((text,)),
                normalize(path.vfs_path),
            )
        ) as cursor:
            return [mounted_path(path, f"/{key}") for key, _, _ in cursor]


class NativeLinkSQLiteVFS(IndexedSQLiteVFS):
    link = FileStat(
        name="a", type=FileType.SYMLINK, extra={LINK_TARGET_KEY: "target"}
    )

    async def stat(self, path: PathSpec) -> FileStat:
        if path.vfs_path == self.link.name:
            return self.link
        return await super().stat(path)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        return [
            self.link
            if not path.vfs_path and row.name == self.link.name
            else row
            for row in await super().readdir(path)
        ]


async def _shell(vfs: SQLiteVFS, command: str) -> tuple[str, str, int]:
    with closing(vfs.db):
        workspace = Workspace({"/db": vfs})
        try:
            result = await workspace.shell(command)
            return (
                await result.stdout_str(),
                await result.stderr_str(),
                result.exit_code,
            )
        finally:
            await workspace.close()


@pytest.mark.parametrize("name", ["grep", "rg"])
@pytest.mark.parametrize("fail", [False, True])
async def test_index_lookup_and_matching_share_one_engine(
    name: str, fail: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    opened: list[OpenStream] = []
    initialize = OpenStream.__init__

    def track(stream, kind, config):
        initialize(stream, kind, config)
        if kind == name:
            opened.append(stream)

    monkeypatch.setattr(OpenStream, "__init__", track)
    db = IndexedSQLiteVFS(fail=fail)
    _, _, code = await _shell(db, CASES[name])
    assert code == (2 if fail else 0)
    assert len(db.searches) == 1
    assert len(opened) == 1 and not opened[0].live


@pytest.mark.parametrize("name", list(CASES))
async def test_grouped_search_matches_the_shell_with_one_select(
    name: str,
) -> None:
    command = CASES[name]
    db = IndexedSQLiteVFS(wide=True)
    ordinary = SQLiteVFS(wide=True)
    stdout, stderr, code = await _shell(db, command)
    assert (stdout, stderr, code) == await _shell(ordinary, command)
    assert code == 0 and not stderr
    expected_paths = (
        {"/db/child/b"} if name == "column" else {"/db/a", "/db/child/b"}
    )
    assert {
        line.split(":", 1)[0] for line in stdout.splitlines()
    } == expected_paths
    [(scope, terms, ignore_case, whole_word)] = db.searches
    assert scope == "/db" and ignore_case == (name != "column")
    assert whole_word == (name in {"column", "word"})
    assert terms == (
        ("transcript", "reconciliation")
        if name in {"rg", "grepAlternatives"}
        else ("transcript",)
    )
    assert db.selects == [FIXTURE["rankSql"]]
    assert not db.listings and not db.reads and not db.containing
    assert set(db.stats) <= {""}
    assert db.active_cursors == 0
    if name == "rg":
        assert db.yielded == ["child/b", "a"]
        assert stdout.startswith("/db/a:")
        assert (
            len(ordinary.reads)
            == len(FIXTURE["documents"]) + FIXTURE["unrelated"]
        )


@pytest.mark.parametrize("overflow", [False, True])
async def test_search_keeps_aged_unrelated_writes_precise(
    overflow: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    clock = ManualClock()
    db = IndexedSQLiteVFS()
    with closing(db.db):
        workspace = Workspace({"/db": db}, clock=clock)
        original = db.search_files

        async def search(
            scope: PathSpec,
            query: FileSearchQuery,
            *,
            controls: FileSearchControls,
        ):
            redirect = await workspace.shell("echo discarded > /dev/null")
            assert redirect.exit_code == 0
            if overflow:
                for index in range(128):
                    workspace.registry.changes.note(f"/elsewhere{index}")
            clock.advance(1)
            return await original(scope, query, controls=controls)

        monkeypatch.setattr(db, "search_files", search)
        try:
            result = await workspace.shell(CASES["rg"])
            assert (
                await result.stdout_str(),
                await result.stderr_str(),
                result.exit_code,
            ) == await _shell(SQLiteVFS(), CASES["rg"])
            # Past the change log's bound every path counts as changed, so
            # the search is asked once more before the walk.
            assert len(db.searches) == (2 if overflow else 1)
            assert bool(db.listings) is overflow
            assert set(db.reads) == (
                set(FIXTURE["documents"]) if overflow else set()
            )
        finally:
            await workspace.close()


@pytest.mark.parametrize("override", [True, False])
async def test_search_limit_keeps_explicit_walk_bounds(override: bool) -> None:
    db = IndexedSQLiteVFS()
    db.search_limit = 5 if override else 1
    limits = {"rg": Limit(walk_limit=1)} if override else {}
    with closing(db.db):
        workspace = Workspace({"/db": db}, command_limits=limits)
        try:
            result = await workspace.shell(CASES["rg"])
            assert result.exit_code == 2
            assert (await result.stdout_str()).startswith("/db/a:")
            assert "stopped after 1 files" in await result.stderr_str()
            assert not db.reads and not db.listings
        finally:
            await workspace.close()


@pytest.mark.parametrize("command, texts", FIXTURE["literals"])
async def test_grouped_rg_uses_complete_literals(
    command: str, texts: list[str]
) -> None:
    db = IndexedSQLiteVFS()
    result = await _shell(db, command)
    assert result == await _shell(SQLiteVFS(), command)
    assert result[0] and result[2] == 0
    assert db.searches == [("/db", tuple(texts), True, False)]
    assert db.selects == [FIXTURE["rankSql"]]
    assert not db.containing and not db.listings and not db.reads


def _seed_regex_documents(vfs: SQLiteVFS) -> None:
    documents = FIXTURE["regexDocuments"]
    vfs.db.executemany(
        "INSERT INTO documents VALUES (?, ?)", documents.items()
    )
    vfs.db.execute(FIXTURE["indexSql"])


@pytest.mark.parametrize(
    "command,texts,ignore_case,stdout,code,reads", FIXTURE["regexCases"]
)
async def test_grouped_regex_fragments_match_the_same_scan(
    command: str,
    texts: list[str] | None,
    ignore_case: bool,
    stdout: str,
    code: int,
    reads: list[str],
) -> None:
    indexed = IndexedSQLiteVFS()
    ordinary = SQLiteVFS()
    _seed_regex_documents(indexed)
    _seed_regex_documents(ordinary)
    result = await _shell(indexed, command)
    assert result == await _shell(ordinary, command)
    assert result == (stdout, "", code)
    assert not indexed.containing
    if texts is None:
        assert indexed.searches == [("/db", (), False, False)]
        assert indexed.listings
        assert FIXTURE["rankSql"] not in indexed.selects
    else:
        assert indexed.searches == [("/db", tuple(texts), ignore_case, False)]
        assert indexed.selects.count(FIXTURE["rankSql"]) == 1
        assert not indexed.listings
        assert indexed.reads == reads


async def test_declined_regex_search_narrows_by_containing() -> None:
    db = IndexedSQLiteVFS(decline=True)
    _seed_regex_documents(db)
    command, texts, _, stdout, code, _ = FIXTURE["regexCases"][0]
    assert await _shell(db, command) == (stdout, "", code)
    assert db.searches == [("/db", tuple(texts), False, False)]
    assert db.containing == texts
    assert sorted(db.reads) == [
        "other",
        "regex-a",
        "regex-b",
        "regex-both",
        "regex-decoy",
        "regex-fold",
    ]


@pytest.mark.parametrize("pattern", ["NEEDLE", "(NEEDLE)"])
async def test_rg_ascii_word_boundary_uses_substrings(pattern: str) -> None:
    db = IndexedSQLiteVFS()
    command = f"rg --no-unicode -wl '{pattern}' /db"
    assert await _shell(db, command) == ("/db/other\n", "", 0)
    assert db.searches == [("/db", ("NEEDLE",), False, False)]
    assert not db.listings and not db.reads


@pytest.mark.parametrize(
    "command",
    [
        "grep -rc transcript /db",
        "grep -rL transcript /db",
        "grep -rv transcript /db",
        "rg --files-without-match transcript /db",
    ],
)
async def test_search_keeps_files_without_matches_when_needed(
    command: str,
) -> None:
    db = IndexedSQLiteVFS()
    result = await _shell(db, command)
    assert result == await _shell(SQLiteVFS(), command)
    assert "/db/other" in result[0]
    assert db.listings


@pytest.mark.parametrize(
    "flags, use_index",
    [
        ("-a --files-without-match", True),
        ("-a -c --include-zero", True),
        ("--text --count-matches --include-zero", True),
        ("-a --no-text --files-without-match", False),
        ("-a --binary -c --include-zero", False),
        ("-a -v -c --include-zero", False),
    ],
)
async def test_rg_text_mode_keeps_misses_without_reading_them(
    flags: str, use_index: bool
) -> None:
    db = IndexedSQLiteVFS()
    ordinary = SQLiteVFS()
    for vfs in (db, ordinary):
        vfs.db.executemany(
            "INSERT INTO documents VALUES (?, ?)",
            [
                ("nul-hit", "Transcript\0Transcript\n"),
                ("nul-miss", "\0nothing\n"),
                ("empty", ""),
            ],
        )
        vfs.db.execute(FIXTURE["indexSql"])
        # Binary extensions need a real read even when the index omits them.
        vfs.db.execute(
            "INSERT INTO documents VALUES ('payload.bin', 'Transcript')"
        )
    command = f"rg --sort path {flags} Transcript /db"
    result = await _shell(db, command)
    assert result == await _shell(ordinary, command)
    assert result[1:] == ("", 0)
    assert db.listings == ["", "child"]
    if use_index:
        assert db.searches == [("/db", ("Transcript",), False, False)]
        # FTS also returns child/b, whose lowercase transcript fails rg.
        assert sorted(db.yielded) == ["a", "child/b", "nul-hit"]
        assert db.reads == ["payload.bin"]
    else:
        assert db.searches == [("/db", (), False, False)]
        assert not db.containing
        assert "nul-miss" in db.reads


async def test_decline_falls_back_to_containing_but_empty_does_not() -> None:
    db = IndexedSQLiteVFS(decline=True)
    assert await _shell(db, CASES["rg"]) == await _shell(
        SQLiteVFS(), CASES["rg"]
    )
    [(_, terms, _, _)] = db.searches
    assert terms == ("transcript", "reconciliation")
    assert db.containing == ["cript", "reconciliation"]
    assert db.selects.count(FIXTURE["rankSql"]) == len(db.containing)

    empty = IndexedSQLiteVFS()
    assert await _shell(empty, "grep -rin absent /db") == ("", "", 1)
    assert empty.selects == [FIXTURE["rankSql"]]
    assert not empty.containing and not empty.listings and not empty.reads


@pytest.mark.parametrize(
    "command", ["grep -rl signed /db", "rg --no-ignore -q signed /db"]
)
async def test_containing_candidates_skip_native_symlinks(
    command: str,
) -> None:
    db = NativeLinkSQLiteVFS(decline=True)
    assert await _shell(db, command) == ("", "", 1)
    assert db.containing == ["signed"]
    assert not db.reads


@pytest.mark.parametrize(
    "command, stdout",
    [
        ("grep -rc signed /db/child /db/a", "/db/child/b:0\n/db/a:1\n"),
        ("rg signed /db/a /db/child", "/db/a:Transcript signed\n"),
    ],
)
async def test_decline_falls_back_to_containing_without_walk_budget(
    command: str, stdout: str
) -> None:
    db = IndexedSQLiteVFS(decline=True)
    db.walk_limit = 0
    db.search_limit = 4
    assert await _shell(db, command) == (stdout, "", 0)
    assert db.containing == ["signed"]
    assert db.reads == ["a"]


async def test_both_indexes_decline_without_walk_budget() -> None:
    db = IndexedSQLiteVFS(decline=True)
    db.walk_limit = 0
    db.search_limit = 4
    assert await _shell(db, "rg -il kit /db/child /db/other") == (
        "/db/other\n",
        "rg: /db/child: stopped after 0 files (walk_limit); narrow the path\n",
        2,
    )
    assert db.containing == ["it"]
    assert not db.listings and db.reads == ["other"]


async def test_a_refused_folder_gets_no_other_search() -> None:
    db = IndexedSQLiteVFS(refuse=True)
    assert await _shell(db, "grep -rlF no /db") == (
        "",
        "grep: /db: search a word of 3 or more letters\n",
        2,
    )
    assert db.containing == [] and db.reads == []


@pytest.mark.parametrize(
    "line",
    [
        "grep -rl ne /db",
        "rg -l ne /db",
        "grep -rlv needle /db",
        "rg -lv needle /db",
    ],
)
async def test_a_refusal_keeps_its_message_without_walk_budget(
    line: str,
) -> None:
    # A folder only the index may search is still asked first, so the
    # mount's message, not the walk limit, tells the agent what to narrow.
    db = IndexedSQLiteVFS(refuse=True)
    db.walk_limit = 0
    db.search_limit = 4
    assert await _shell(db, line) == (
        "",
        f"{line.split()[0]}: /db: search a word of 3 or more letters\n",
        2,
    )
    assert not db.listings and db.reads == []


@pytest.mark.parametrize(
    "term, hint, reads",
    [
        ("needles", "needle", ["other"]),
        ("kit", "it", ["a", "child/b", "other"]),
    ],
)
async def test_declined_search_keeps_unicode_matches(
    term: str, hint: str, reads: list[str]
) -> None:
    db = IndexedSQLiteVFS(decline=True)
    assert await _shell(db, f"rg -il {term} /db") == ("/db/other\n", "", 0)
    assert db.searches == [("/db", (term,), True, False)]
    assert db.containing == [hint]
    # The read-ahead may fetch a folder's files before the walk enters the
    # next folder, so the backend sees them in its own order.
    assert sorted(db.reads) == reads


async def test_grep_keeps_unicode_hints_off_the_containing_index() -> None:
    db = IndexedSQLiteVFS(decline=True)
    result = await _shell(db, "LC_ALL=C.UTF-8 grep -ril kit /db")
    assert result == ("/db/other\n", "", 0)
    assert db.searches == [("/db", ("kit",), True, False)]
    assert not db.containing
    assert sorted(db.reads) == ["a", "child/b", "other"]


async def test_search_bounds_candidate_metadata_across_scopes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # On the clock, how many rows each folder's search has read when the
    # memory they share runs out depends on the host's speed.
    monkeypatch.setattr("mirage.io.yield_budget.YIELD_SWITCHES", math.inf)
    db = IndexedSQLiteVFS(inline_cap=0)
    with closing(db.db):
        db.db.executemany(
            "INSERT INTO documents VALUES (?, ?)",
            [(f"child/doc-{i}", "transcript") for i in range(140)],
        )
        db.db.execute(FIXTURE["indexSql"])
        ws = Workspace({"/db": db}, max_memory=64 * 1024)
        try:
            result = await ws.shell("grep -rq transcript /db /db/child")
            assert "memory exhausted" in await result.stderr_str()
            assert not await result.stdout_str() and result.exit_code == 2
            assert len(db.searches) == 2
            assert len(db.yielded) < 2 * 140
            assert db.active_cursors == 0 and not db.containing
        finally:
            await ws.close()


async def test_a_failed_cursor_does_not_publish_or_retry_hits() -> None:
    db = IndexedSQLiteVFS(fail=True)
    stdout, stderr, code = await _shell(db, CASES["rg"])
    assert not stdout and code == 2 and "search cursor failed" in stderr
    assert db.yielded == ["child/b"] and db.active_cursors == 0
    assert db.selects == [FIXTURE["rankSql"]]
    assert not db.containing and not db.listings and not db.reads


async def test_rg_respects_ignore_files_when_the_index_has_no_tree_coverage() -> (
    None
):
    db = IndexedSQLiteVFS(ignore=True)
    result = await _shell(db, CASES["rg"])
    assert result == await _shell(SQLiteVFS(ignore=True), CASES["rg"])
    assert result[0].startswith("/db/a:") and "/db/child/b:" not in result[0]
    assert db.listings


@pytest.mark.parametrize("name", ["grep", "rg"])
async def test_search_preserves_read_errors_without_tree_coverage(
    name: str,
) -> None:
    db = IndexedSQLiteVFS(ignore=True)
    ordinary = SQLiteVFS(ignore=True)
    db.unreadable = ordinary.unreadable = "other"
    result = await _shell(db, CASES[name])
    assert result == await _shell(ordinary, CASES[name])
    assert "/db/other" in result[1] and result[2] == 2
    assert db.searches and "a" not in db.reads


@pytest.mark.parametrize(
    "metadata", ["unknown", "omitted", "partial", "opaque", "opaque_revision"]
)
async def test_incomplete_candidate_rows_preserve_the_result(
    metadata: Literal[
        "unknown", "omitted", "partial", "opaque", "opaque_revision"
    ],
) -> None:
    db = IndexedSQLiteVFS(metadata=metadata)
    assert await _shell(db, CASES["grep"]) == await _shell(
        SQLiteVFS(), CASES["grep"]
    )
    assert db.selects.count(FIXTURE["rankSql"]) == 1
    if metadata in ("partial", "opaque_revision"):
        assert db.reads == ["a"]
    if metadata in ("omitted", "opaque"):
        assert "a" in db.stats
        assert not db.reads


@pytest.mark.parametrize("inline_cap", [1024, 0])
async def test_rg_checks_unknown_candidate_sizes_for_max_filesize(
    inline_cap: int,
) -> None:
    command = "rg --max-filesize 10 transcript /db"
    db = IndexedSQLiteVFS(metadata="unknown", inline_cap=inline_cap)
    assert await _shell(db, command) == await _shell(SQLiteVFS(), command)
    assert "a" in db.stats and "child/b" not in db.stats
    assert not db.reads and not db.listings


async def test_contents_over_the_inline_budget_are_read_individually() -> None:
    cap = len(FIXTURE["documents"]["child/b"].encode())
    db = IndexedSQLiteVFS(inline_cap=cap)
    assert await _shell(db, CASES["rg"]) == await _shell(
        SQLiteVFS(), CASES["rg"]
    )
    assert db.yielded == ["child/b", "a"] and db.reads == ["a"]
    assert not db.listings


@pytest.mark.parametrize("name", ["grep", "rg"])
@pytest.mark.parametrize("inline", [True, False])
async def test_candidate_reads_charge_the_walk_limit_once(
    name: str, inline: bool
) -> None:
    indexed = IndexedSQLiteVFS(inline_cap=None if inline else 0)
    ordinary = SQLiteVFS()
    indexed.walk_limit = ordinary.walk_limit = 1
    result = await _shell(indexed, CASES[name])
    assert result == await _shell(ordinary, CASES[name])
    assert "walk_limit" in result[1] and "/db/child/b:" not in result[0]
    assert indexed.reads == ([] if inline else ["a"])
    assert indexed.selects.count(FIXTURE["rankSql"]) == 1
    assert not indexed.listings


@pytest.mark.parametrize("operands", ["/db/child", "/db/child /db"])
async def test_search_hits_stay_within_each_operand(operands: str) -> None:
    command = f"grep -rin transcript {operands}"
    db = IndexedSQLiteVFS()
    result = await _shell(db, command)
    assert result == await _shell(SQLiteVFS(), command)
    if operands == "/db/child":
        assert result == (
            "/db/child/b:1:reconciliation and transcript complete\n",
            "",
            0,
        )
        assert db.yielded == ["child/b"]


class AdmittingSQLiteVFS(IndexedSQLiteVFS):
    def __init__(self) -> None:
        super().__init__()
        self.admitted: list[FileSearchQuery] = []

    async def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
        index: IndexCacheStore | None = None,
    ) -> AsyncIterator[FileEntry] | None:
        self.admitted.append(query)
        self.index = index
        return await super().search_files(scope, query, controls=controls)


class AnyKeywordSQLiteVFS(IndexedSQLiteVFS):
    def __init__(self) -> None:
        super().__init__()
        self.handed: list[str] = []

    async def search_files(
        self, scope: PathSpec, query: FileSearchQuery, **kwargs
    ) -> AsyncIterator[FileEntry] | None:
        self.handed = sorted(kwargs)
        return await super().search_files(scope, query, **kwargs)


@pytest.mark.parametrize(
    ("command", "kept", "dropped"),
    [
        (
            "grep -rl --include=b --exclude-dir=skip transcript /db",
            [("child/b", False), ("child", True)],
            [("a", False), ("skip", True)],
        ),
        (
            "rg -l -g '!child/' -g '!*.gguf' transcript /db",
            [("a", False), ("other", True)],
            [("child", True), ("m.gguf", False)],
        ),
    ],
)
async def test_search_query_exposes_path_checks_and_opt_in_index(
    command: str,
    kept: list[tuple[str, bool]],
    dropped: list[tuple[str, bool]],
) -> None:
    db = AdmittingSQLiteVFS()
    assert await _shell(db, command) == await _shell(SQLiteVFS(), command)
    [query] = db.admitted
    assert isinstance(db.index, IndexCacheStore)
    checks = {
        False: query.should_search_file,
        True: query.should_enter_directory,
    }
    assert all(checks[is_dir](key) for key, is_dir in kept)
    assert not any(checks[is_dir](key) for key, is_dir in dropped)
    other = AnyKeywordSQLiteVFS()
    assert await _shell(other, command) == await _shell(SQLiteVFS(), command)
    assert other.handed == ["controls"]


async def test_search_builds_one_query_per_distinct_scope_with_shared_terms() -> (
    None
):
    db = AdmittingSQLiteVFS()
    command = (
        "rg -l --max-depth 1 --max-filesize 100 'transcript|needle.zzz' "
        "/db /db/child /db/child"
    )
    assert await _shell(db, command) == await _shell(SQLiteVFS(), command)
    assert [row[0] for row in db.searches] == ["/db", "/db/child"]
    root, child = db.admitted
    assert root is not child
    assert root.max_filesize == child.max_filesize == 100
    assert root.should_search_file("child/b")
    assert not child.should_search_file("child/b")
    assert root.should_enter_directory("child")
    assert not child.should_enter_directory("child")

    assert root.texts is child.texts
    assert root.patterns is child.patterns
    with pytest.raises(FrozenInstanceError):
        root.patterns = None


async def test_rg_keeps_directory_checks_when_max_count_is_zero() -> None:
    command = "rg -l -m0 --max-filesize 1 transcript /db"
    db = AdmittingSQLiteVFS()
    assert await _shell(db, command) == ("", "", 1)
    [query] = db.admitted
    assert query.max_filesize is None
    assert query.should_enter_directory("child")
    assert not query.should_search_file("a")
    assert not query.should_search_file("child/b")


async def test_grep_lists_files_without_matches_at_max_count_zero() -> None:
    command = "grep -rL -m0 transcript /db"
    db = AdmittingSQLiteVFS()
    result = await _shell(db, command)
    assert result == await _shell(SQLiteVFS(), command)
    assert set(result[0].splitlines()) == {"/db/a", "/db/child/b", "/db/other"}
    # Without -L, grep looks at no operand.
    idle = AdmittingSQLiteVFS()
    assert await _shell(idle, "grep -rl -m0 transcript /db") == ("", "", 1)
    assert not idle.admitted


class PatternSQLiteVFS(SQLiteVFS):
    search_covers_tree = True

    def __init__(
        self,
        documents: dict[str, str],
        plan: Callable[[PathSpec, FileSearchQuery], list[str] | None]
        | None = None,
        *,
        inline: bool = False,
    ) -> None:
        super().__init__()
        self.db.execute("DELETE FROM documents")
        self.db.executemany(
            "INSERT INTO documents VALUES (?, ?)", documents.items()
        )
        self.db.execute(FIXTURE["indexSql"])
        self.documents = documents
        self.plan = plan
        self.inline = inline
        self.queries: list[tuple[str, FileSearchQuery]] = []
        self.candidate_counts: list[int | None] = []
        self.bytes_inlined = 0

    async def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> AsyncIterator[FileEntry] | None:
        self.queries.append((scope.virtual, query))
        keys = None if self.plan is None else self.plan(scope, query)
        self.candidate_counts.append(None if keys is None else len(keys))
        if keys is None:
            return None
        return self.entries(scope, keys, controls.inline_bytes)

    async def entries(
        self, scope: PathSpec, keys: list[str], room: int
    ) -> AsyncIterator[FileEntry]:
        for key in keys:
            data = self.documents[key].encode()
            content = data if self.inline and len(data) <= room else None
            if content is not None:
                room -= len(content)
                self.bytes_inlined += len(content)
            yield FileEntry(
                mounted_path(scope, f"/{key}"),
                _file_stat(key, len(data)),
                content,
            )


@pytest.mark.parametrize("command", ["rg -qw", "grep -rqw"])
@pytest.mark.parametrize(
    "ordered,first,expected",
    [(True, "needle\n", 1), (True, "needlework\n", 2), (False, "needle\n", 3)],
)
async def test_quiet_search_checks_inline_candidates_before_stopping(
    command: str, ordered: bool, first: str, expected: int
) -> None:
    docs = {"a": first, "b": "needle\n", "c": "needle\n"}
    db = PatternSQLiteVFS(docs, lambda *_: list(docs), inline=True)
    db.search_in_walk_order = ordered
    assert await _shell(db, f"{command} needle /db") == ("", "", 0)
    assert db.bytes_inlined == sum(
        len(s) for s in list(docs.values())[:expected]
    )


@pytest.mark.parametrize("command", ["rg -q", "grep -rq"])
async def test_quiet_search_keeps_the_cursor_when_a_listing_is_required(
    command: str,
) -> None:
    docs = {"a.md": "needle\n", "b.md": "needle\n"}
    db = PatternSQLiteVFS(docs, lambda *_: list(docs), inline=True)
    db.search_in_walk_order = True
    db.searchable = ("*.md",)
    assert await _shell(db, f"{command} needle /db") == ("", "", 0)
    assert db.bytes_inlined == sum(map(len, docs.values()))
    assert db.listings and not db.reads


@pytest.mark.parametrize("command", ["rg -q", "grep -rq"])
async def test_quiet_search_bounds_false_positive_probes(command: str) -> None:
    docs = {f"a{i:02}": "x" for i in range(64)}
    docs.update({"b": "needle\n", "c": "needle\n"})
    db = PatternSQLiteVFS(docs, lambda *_: list(docs), inline=True)
    db.search_in_walk_order = True
    assert await _shell(db, f"{command} needle /db") == ("", "", 0)
    assert db.bytes_inlined == sum(map(len, docs.values()))


@pytest.mark.parametrize("command,code", [("rg -q", 1), ("grep -rq", 0)])
async def test_quiet_rg_sees_the_rules_that_sort_after_a_match(
    command: str, code: int
) -> None:
    docs = {"+a": "needle\n", ".ignore": "+a\n", "b": "other\n"}
    db = PatternSQLiteVFS(docs, lambda *_: list(docs), inline=True)
    db.search_in_walk_order = True
    assert await _shell(db, f"{command} needle /db") == ("", "", code)


class NamingSQLiteVFS(PatternSQLiteVFS):
    """An index that names the files holding a text and hands out none."""

    search_covers_tree = True

    async def files_containing(
        self, path: PathSpec, text: str, *, whole_word: bool, ignore_case: bool
    ) -> list[PathSpec] | None:
        return [
            mounted_path(path, f"/{key}")
            for key, body in self.documents.items()
            if text in body
        ]


@pytest.mark.parametrize("name", ["grep -rl", "rg -l"])
@pytest.mark.parametrize("beside", ["", "/db/n00 "])
async def test_a_named_file_keeps_the_limit_of_its_folders_search(
    name: str, beside: str
) -> None:
    docs = {f"n{n:02}": "needle\n" for n in range(40)}
    db = NamingSQLiteVFS(docs)
    db.search_limit = 3
    out, err, code = await _shell(db, f"{name} needle {beside}/db")
    # The named file costs nothing, there or in its folder.
    found = ["/db/n00", "/db/n01", "/db/n02", "/db/n03"]
    assert sorted(set(out.split())) == (found if beside else found[:3])
    assert "/db: stopped after 3 files (search_limit)" in err
    assert code == 2 and len(set(db.reads)) <= 4


@pytest.mark.parametrize("name", ["grep -rl", "rg -l"])
@pytest.mark.parametrize("body,listed", [("other\n", "b"), ("needle\n", "a")])
async def test_a_cached_file_counts_as_a_hit_only_where_the_index_names_it(
    name: str, body: str, listed: str
) -> None:
    db = NamingSQLiteVFS({"a": body, "b": "needle\n"})
    db.caches_reads = True
    db.search_limit = 1
    with closing(db.db):
        workspace = Workspace({"/db": db}, cache=CacheConfig())
        try:
            await workspace.shell("cat /db/a")
            result = await workspace.shell(f"{name} needle /db")
            assert await result.stdout_str() == f"/db/{listed}\n"
            stopped = "search_limit" in await result.stderr_str()
            assert (stopped, result.exit_code) == (
                (True, 2) if listed == "a" else (False, 0)
            )
            assert db.reads.count("a") == 1
        finally:
            await workspace.close()


@pytest.mark.parametrize("rule", [".ignore", ".rgignore", ".gitignore"])
@pytest.mark.parametrize("inline", [True, False])
async def test_rg_reads_grouped_ignore_rules_once(
    rule: str, inline: bool
) -> None:
    docs = {"a": "needle\n", "b": "needle\n", rule: "b\n"}
    db = PatternSQLiteVFS(docs, lambda *_: list(docs), inline=inline)
    db.search_limit = 1
    result = await _shell(db, "rg --no-require-git -il needle /db")
    assert result == ("/db/a\n", "", 0)
    assert db.reads == ([] if inline else [rule, "a"])
    assert not db.listings


class RenderedIgnoreVFS(PatternSQLiteVFS):
    renderers = {".ignore": "read_ignore"}

    async def read_ignore(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        return b"a\n"


async def test_rg_prefers_rendered_ignore_rules_to_inline_bytes() -> None:
    docs = {"a": "needle\n", "b": "needle\n", ".ignore": "b\n"}
    db = RenderedIgnoreVFS(docs, lambda *_: list(docs), inline=True)
    assert await _shell(db, "rg -il needle /db") == ("/db/b\n", "", 0)


@pytest.mark.parametrize(
    ("line", "patterns", "syntax", "modes"),
    [
        (
            "rg -ilw -e foo -e bar -e foo",
            ("foo", "bar", "foo"),
            SearchSyntax.RIPGREP,
            (SearchMode.INSENSITIVE, SearchMode.WORD),
        ),
        (
            "rg -lS -e needle -e OTHER",
            ("needle", "OTHER"),
            SearchSyntax.RIPGREP,
            (),
        ),
        (
            "rg -lS -e needle -e other",
            ("needle", "other"),
            SearchSyntax.RIPGREP,
            (SearchMode.INSENSITIVE,),
        ),
        (
            "rg -l -e '(?i)other' -e needle",
            ("(?i)other", "needle"),
            SearchSyntax.RIPGREP,
            (),
        ),
        (
            "rg -lU --multiline-dotall 'a.b'",
            ("a.b",),
            SearchSyntax.RIPGREP,
            (SearchMode.DOTALL, SearchMode.MULTILINE),
        ),
        (
            "rg -l -E none --crlf '^needle$'",
            ("^needle$",),
            SearchSyntax.RIPGREP,
            (SearchMode.CRLF, SearchMode.NO_BOM),
        ),
        (
            "rg -lxw needle",
            ("needle",),
            SearchSyntax.RIPGREP,
            (SearchMode.WORD,),
        ),
        (
            "rg -l --no-unicode --binary needle",
            ("needle",),
            SearchSyntax.RIPGREP,
            (SearchMode.BINARY, SearchMode.BYTES),
        ),
        (
            "rg -l --null-data -a needle",
            ("needle",),
            SearchSyntax.RIPGREP,
            (SearchMode.NUL_RECORDS,),
        ),
        ("rg -l --engine auto needle", ("needle",), SearchSyntax.RIPGREP, ()),
        (
            "rg -lUF -e 'needle\n' -e ''",
            ("needle\n", ""),
            SearchSyntax.RIPGREP_FIXED,
            (SearchMode.MULTILINE,),
        ),
        (
            "LC_ALL=C grep -rl 'a+b'",
            ("a+b",),
            SearchSyntax.GREP_BASIC,
            (SearchMode.BYTES,),
        ),
        (
            "LC_ALL=C grep -rlExw 'a+b'",
            ("a+b",),
            SearchSyntax.GREP_EXTENDED,
            (SearchMode.BYTES, SearchMode.LINE),
        ),
        (
            "LC_ALL=C grep -rlF 'a+b'",
            ("a+b",),
            SearchSyntax.GREP_FIXED,
            (SearchMode.BYTES,),
        ),
        (
            "LC_ALL=C.UTF-8 grep -rlI needle",
            ("needle",),
            SearchSyntax.GREP_BASIC,
            (SearchMode.SKIP_BINARY,),
        ),
    ],
)
async def test_search_query_names_the_effective_matcher(
    line: str,
    patterns: tuple[str, ...],
    syntax: SearchSyntax,
    modes: tuple[SearchMode, ...],
) -> None:
    command = f"{line} /db"
    db = PatternSQLiteVFS(FIXTURE["documents"])
    assert await _shell(db, command) == await _shell(SQLiteVFS(), command)
    [(scope, query)] = db.queries
    assert scope == "/db"
    assert (query.patterns, query.syntax, query.modes) == (
        patterns,
        syntax,
        modes,
    )
    assert isinstance(query.patterns, tuple) and isinstance(query.modes, tuple)


DIGIT_PATTERN = "[0-9]{3}-[0-9]{4}"


def _digit_candidates(
    scope: PathSpec, query: FileSearchQuery
) -> list[str] | None:
    if (query.patterns, query.syntax, query.modes) != (
        (DIGIT_PATTERN,),
        SearchSyntax.RIPGREP,
        (),
    ):
        return None
    assert not query.texts
    return (
        ["a"]
        if scope.virtual == "/db" and query.should_search_file("a")
        else None
    )


async def test_original_only_search_keeps_inline_bodies_and_declined_scopes() -> (
    None
):
    documents = {"a": "123-4567\n", "child/b": "987-6543\n", "other": "miss\n"}
    command = f"rg --sort path -l -d 1 '{DIGIT_PATTERN}' /db /db/child"

    def child_index(
        scope: PathSpec, query: FileSearchQuery
    ) -> list[str] | None:
        if scope.virtual != "/db/child":
            return None
        assert query.patterns == (DIGIT_PATTERN,) and not query.texts
        return ["child/b"] if query.should_search_file("b") else []

    indexed = PatternSQLiteVFS(documents, child_index, inline=True)
    walk = PatternSQLiteVFS(documents)
    assert (
        await _shell(indexed, command)
        == await _shell(walk, command)
        == ("/db/a\n/db/child/b\n", "", 0)
    )
    (root_scope, root), (child_scope, child) = indexed.queries
    assert (root_scope, child_scope) == ("/db", "/db/child")
    assert root is not child
    assert root.patterns is child.patterns and root.modes is child.modes
    assert indexed.candidate_counts == [None, 1]
    assert indexed.bytes_inlined == len(documents["child/b"])
    assert sorted(indexed.reads) == ["a", "other"]


@pytest.mark.parametrize("indexed", [False, True])
async def test_original_only_search_on_a_mount_with_no_walk_budget(
    indexed: bool,
) -> None:
    vfs = PatternSQLiteVFS(
        {"a": "123-4567\n"},
        _digit_candidates if indexed else None,
        inline=True,
    )
    vfs.walk_limit = 0
    vfs.search_limit = 10
    stdout, stderr, status = await _shell(vfs, f"rg -l '{DIGIT_PATTERN}' /db")
    if indexed:
        assert (stdout, stderr, status) == ("/db/a\n", "", 0)
    else:
        assert (stdout, status) == ("", 2)
        assert "stopped after 0 files (walk_limit)" in stderr
    assert vfs.candidate_counts == [1 if indexed else None]
    assert not vfs.reads


@pytest.mark.parametrize(
    "line",
    [
        "rg -l -f /db/.literal /db",
        "grep -rlF -f /db/.literal /db",
        "rg -l -f /db/.patterns -e needle /db",
        "rg -l -e needle -f /db/.patterns /db",
        f"printf '%s\\n' '{DIGIT_PATTERN}' | rg -l -f - /db",
        f"printf '%s\\n' '{DIGIT_PATTERN}' | rg -l -f - -e needle /db",
        "rg -lP '(?<!un)supported' /db",
        "rg -l --engine auto '(?<!un)supported' /db",
        "rg -l '[' /db",
    ],
)
async def test_search_withholds_originals_when_provenance_or_matcher_is_uncertain(
    line: str,
) -> None:
    docs = {
        ".literal": "needle\n",
        ".patterns": f"{DIGIT_PATTERN}\n",
        "a": "needle\n123-4567\nsupported\n",
    }
    db = PatternSQLiteVFS(docs)
    result = await _shell(db, line)
    assert result == await _shell(PatternSQLiteVFS(docs), line)
    if line == "rg -l '[' /db":
        assert result[2] == 2 and result[1] and not db.queries
    elif ".patterns" in line or "-f -" in line:
        assert result == ("/db/a\n", "", 0)
        assert db.queries
        assert all(
            (query.texts, query.patterns) == ((), None)
            for _, query in db.queries
        )
    else:
        expected = (
            "/db/.literal\n/db/a\n" if line.startswith("grep") else "/db/a\n"
        )
        assert result == (expected, "", 0)
        assert all(
            (query.patterns, query.syntax, query.modes) == (None, None, None)
            for _, query in db.queries
        )


@pytest.mark.parametrize(
    ("tool", "syntax"),
    [
        ("rg --sort path -l", SearchSyntax.RIPGREP),
        ("LC_ALL=C.UTF-8 grep -rlE", SearchSyntax.GREP_EXTENDED),
    ],
)
async def test_original_regex_rejects_reversed_decoys_before_the_candidate_cap(
    tool: str, syntax: SearchSyntax
) -> None:
    source = "needle|filler.zzz"
    rows = {
        f"f{i:03}": (
            "zzz!filler" if i < 150 else "needle" if i < 155 else "filler!zzz"
        )
        + "\n"
        for i in range(160)
    }
    command = f"{tool} '{source}' /db"
    walk = PatternSQLiteVFS(rows)
    expected = await _shell(walk, command)
    assert expected == (
        "".join(f"/db/f{i:03}\n" for i in range(150, 160)),
        "",
        0,
    )
    assert walk.candidate_counts == [None] and len(walk.reads) == 160

    for strategy, candidates in (
        ("literals", 160),
        ("capped literals", None),
        ("regex", 10),
        ("extra", 11),
    ):

        def plan(scope: PathSpec, query: FileSearchQuery) -> list[str] | None:
            assert scope.virtual == "/db"
            assert (query.patterns, query.syntax, query.modes) == (
                (source,),
                syntax,
                (),
            )
            assert query.texts == ("needle", "filler")
            assert not query.whole_word and not query.ignore_case
            keys = [
                key
                for key, body in rows.items()
                if query.should_search_file(key)
                and any(text in body for text in query.texts)
            ]
            # The fixture interprets one known expression over ASCII LF records.
            if strategy in {"regex", "extra"}:
                assert query.patterns is not None
                regex = re.compile(query.patterns[0])
                keys = [key for key in keys if regex.search(rows[key])]
            if strategy != "literals" and len(keys) > 10:
                return None
            return [*keys, "f010"] if strategy == "extra" else keys

        db = PatternSQLiteVFS(rows, plan)
        assert await _shell(db, command) == expected
        assert db.candidate_counts == [candidates]
        assert len(db.reads) == (160 if candidates is None else candidates)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "raised,max_memory,line,handed",
    [
        (None, None, "rg -l apple /m", [1 << 20]),
        (8 << 20, None, "rg -l apple /m", [8 << 20]),
        (8 << 20, None, "grep -rl apple /m", [8 << 20]),
        (0, None, "rg -l apple /m", [0]),
        # Shared among the folders of a mount a line names, and by no other
        # mount's.
        (8 << 20, None, "rg -l apple /m/a /m/b", [4 << 20, 4 << 20]),
        (8 << 20, None, "rg -l apple /m/a /usual", [8 << 20, 1 << 20]),
        # Never more than the workspace may hold.
        (8 << 20, 2 << 20, "rg -l apple /m", None),
    ],
)
async def test_a_mount_raises_what_its_searches_may_carry(
    raised, max_memory, line, handed
) -> None:
    budgets: list[int] = []

    class Budgeted(RAMVFS):
        async def search_files(self, scope, query, *, controls):
            budgets.append(controls.inline_bytes)
            return None

    mount = Budgeted()
    mount.search_inline_bytes = raised
    mount._store.dirs.update({"/a", "/b"})
    limits = {} if max_memory is None else {"max_memory": max_memory}
    with Workspace({"/m": mount, "/usual": Budgeted()}, **limits) as ws:
        await ws.shell(line)
    if handed is None:
        assert len(budgets) == 1
        assert 1 << 20 < budgets[0] <= max_memory
    else:
        assert budgets == handed
