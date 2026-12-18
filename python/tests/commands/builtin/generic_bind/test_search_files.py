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
import sqlite3
from collections.abc import AsyncIterator
from contextlib import closing
from dataclasses import FrozenInstanceError, replace
from pathlib import Path
from typing import Literal

import pytest

from mirage.cache.index.store import IndexCacheStore
from mirage.errors.fs import enoent
from mirage.rs.stream import OpenStream
from mirage.types import (
    AllOf,
    AnyOf,
    FileEntry,
    FileSearchQuery,
    FileStat,
    FileType,
    FoldedSubstring,
    Limit,
    PathSpec,
    Requirement,
    Substring,
)
from mirage.utils.clock import ManualClock
from mirage.utils.file_search import literal_groups
from mirage.utils.key_prefix import mounted_path, normalize
from mirage.vfs.base import BaseVFS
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
FOLDED_TRANSCRIPT = AllOf((FoldedSubstring("tran"), FoldedSubstring("cript")))
FOLDED_RECONCILIATION = FoldedSubstring("reconciliation")
REQUIREMENTS = {
    "rg": AnyOf((FOLDED_TRANSCRIPT, FOLDED_RECONCILIATION)),
    "grep": FoldedSubstring("transcript"),
    "grepAlternatives": AnyOf(
        (FoldedSubstring("transcript"), FOLDED_RECONCILIATION)
    ),
    "column": Substring("transcript"),
    "word": FOLDED_TRANSCRIPT,
}
DIRECTORIES = {
    "": FileStat(name="/", type=FileType.DIRECTORY),
    "child": FileStat(name="child", type=FileType.DIRECTORY),
}


def _file_stat(key: str, size: int | None) -> FileStat:
    return FileStat(name=key.rsplit("/", 1)[-1], type=FileType.FILE, size=size)


def _fts_query(groups: tuple[tuple[str, ...], ...]) -> str:
    return " OR ".join(
        "("
        + " AND ".join('"' + text.replace('"', '""') + '"' for text in group)
        + ")"
        for group in groups
    )


class SQLiteVFS(BaseVFS):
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
        self.fail = fail
        self.inline_cap = inline_cap
        self.metadata = metadata
        self.searches: list[tuple[str, Requirement | None]] = []
        self.legacy: list[str] = []
        self.yielded: list[str] = []
        self.active_cursors = 0

    async def search_files(
        self,
        scope: PathSpec,
        query: FileSearchQuery,
        *,
        controls: FileSearchControls,
    ) -> AsyncIterator[FileEntry] | None:
        self.searches.append((scope.virtual, query.requires))
        groups = literal_groups(query.requires)
        if self.decline or groups is None:
            return None
        indexable = tuple(
            tuple(leaf.text for leaf in group if len(leaf.text) >= 3)
            for group in groups
        )
        if any(not group for group in indexable):
            return None
        remaining = (
            controls.inline_bytes
            if self.inline_cap is None
            else min(controls.inline_bytes, self.inline_cap)
        )
        return self._candidates(scope, _fts_query(indexable), remaining)

    async def _candidates(
        self, scope: PathSpec, match: str, remaining: int
    ) -> AsyncIterator[FileEntry]:
        self.active_cursors += 1
        try:
            with closing(
                self.select(
                    FIXTURE["rankSql"],
                    remaining,
                    match,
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
        self.legacy.append(text)
        if len(text) < 3:
            return None
        with closing(
            self.select(
                FIXTURE["rankSql"],
                0,
                _fts_query(((text,),)),
                normalize(path.vfs_path),
            )
        ) as cursor:
            return [mounted_path(path, f"/{key}") for key, _, _ in cursor]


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
    assert (code != 0) == fail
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
    assert db.searches == [("/db", REQUIREMENTS[name])]
    assert db.selects == [FIXTURE["rankSql"]]
    assert not db.listings and not db.reads and not db.legacy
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
            assert len(db.searches) == 1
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


@pytest.mark.parametrize(
    ("case", "requires"),
    zip(
        FIXTURE["literals"],
        (
            FoldedSubstring("needle"),
            FoldedSubstring("itten"),
            FOLDED_TRANSCRIPT,
            AnyOf(
                (FOLDED_TRANSCRIPT, FOLDED_RECONCILIATION, FOLDED_TRANSCRIPT)
            ),
            AllOf((FoldedSubstring("next|relea"), FoldedSubstring("e"))),
        ),
        strict=True,
    ),
)
async def test_grouped_rg_uses_safe_literal_requirements(
    case: tuple[str, list[str]], requires: Requirement
) -> None:
    command, _ = case
    db = IndexedSQLiteVFS()
    result = await _shell(db, command)
    assert result == await _shell(SQLiteVFS(), command)
    assert result[0] and result[2] == 0
    assert db.searches == [("/db", requires)]
    assert db.selects == [FIXTURE["rankSql"]]
    assert not db.legacy and not db.listings and not db.reads


def _seed_regex_documents(vfs: SQLiteVFS) -> None:
    documents = FIXTURE["regexDocuments"]
    vfs.db.executemany(
        "INSERT INTO documents VALUES (?, ?)", documents.items()
    )
    vfs.db.execute(FIXTURE["indexSql"])


@pytest.mark.parametrize(
    ("command", "dispatched", "stdout", "code", "reads"),
    [
        (command, texts is not None, stdout, code, reads)
        for command, texts, _, stdout, code, reads in FIXTURE["regexCases"]
    ],
)
async def test_grouped_regex_fragments_match_the_same_scan(
    command: str,
    dispatched: bool,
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
    assert not indexed.legacy
    if not dispatched:
        assert not indexed.searches and indexed.listings
    else:
        [(scope, requires)] = indexed.searches
        assert scope == "/db" and requires is not None
        if command == "rg --sort path -c 'no.show|needle.xy' /db":
            assert requires == AnyOf(
                (
                    AllOf((Substring("no"), Substring("show"))),
                    AllOf((Substring("needle"), Substring("xy"))),
                )
            )
        assert indexed.selects.count(FIXTURE["rankSql"]) == 1
        assert not indexed.listings
        assert indexed.reads == reads


async def test_declined_regex_search_narrows_through_legacy_index() -> None:
    db = IndexedSQLiteVFS(decline=True)
    _seed_regex_documents(db)
    command, texts, _, stdout, code, _ = FIXTURE["regexCases"][0]
    assert await _shell(db, command) == (stdout, "", code)
    assert db.searches == [
        (
            "/db",
            AnyOf(
                (
                    AllOf((Substring("no"), Substring("show"))),
                    Substring("needle"),
                )
            ),
        )
    ]
    assert db.legacy == texts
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
    assert db.searches == [("/db", Substring("NEEDLE"))]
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
        assert db.searches == [("/db", Substring("Transcript"))]
        # FTS also returns child/b, whose lowercase transcript fails rg.
        assert sorted(db.yielded) == ["a", "child/b", "nul-hit"]
        assert db.reads == ["payload.bin"]
    else:
        assert not db.searches and not db.legacy
        assert "nul-miss" in db.reads


async def test_decline_falls_back_to_legacy_but_empty_results_do_not() -> None:
    db = IndexedSQLiteVFS(decline=True)
    assert await _shell(db, CASES["rg"]) == await _shell(
        SQLiteVFS(), CASES["rg"]
    )
    assert db.searches == [("/db", REQUIREMENTS["rg"])]
    assert db.legacy == ["cript", "reconciliation"]
    assert db.selects.count(FIXTURE["rankSql"]) == len(db.legacy)

    empty = IndexedSQLiteVFS()
    assert await _shell(empty, "grep -rin absent /db") == ("", "", 1)
    assert empty.selects == [FIXTURE["rankSql"]]
    assert not empty.legacy and not empty.listings and not empty.reads


@pytest.mark.parametrize(
    "command, stdout",
    [
        ("grep -rc signed /db/child /db/a", "/db/child/b:0\n/db/a:1\n"),
        ("rg signed /db/a /db/child", "/db/a:Transcript signed\n"),
    ],
)
async def test_decline_falls_back_to_legacy_without_walk_budget(
    command: str, stdout: str
) -> None:
    db = IndexedSQLiteVFS(decline=True)
    db.walk_limit = 0
    db.search_limit = 4
    assert await _shell(db, command) == (stdout, "", 0)
    assert db.legacy == ["signed"]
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
    assert db.legacy == ["it"]
    assert not db.listings and db.reads == ["other"]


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
    assert db.searches == [("/db", FoldedSubstring(hint))]
    assert db.legacy == [hint]
    assert db.reads == reads


async def test_grep_keeps_unicode_hints_off_the_legacy_index() -> None:
    db = IndexedSQLiteVFS(decline=True)
    result = await _shell(db, "LC_ALL=C.UTF-8 grep -ril kit /db")
    assert result == ("/db/other\n", "", 0)
    assert db.searches == [("/db", FoldedSubstring("it"))]
    assert not db.legacy
    assert db.reads == ["a", "child/b", "other"]


async def test_search_bounds_candidate_metadata_across_scopes() -> None:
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
            assert not await result.stdout_str() and result.exit_code != 0
            assert len(db.searches) == 2
            assert len(db.yielded) < 2 * 140
            assert db.active_cursors == 0 and not db.legacy
        finally:
            await ws.close()


async def test_a_failed_cursor_does_not_publish_or_retry_hits() -> None:
    db = IndexedSQLiteVFS(fail=True)
    stdout, stderr, code = await _shell(db, CASES["rg"])
    assert not stdout and code != 0 and "search cursor failed" in stderr
    assert db.yielded == ["child/b"] and db.active_cursors == 0
    assert db.selects == [FIXTURE["rankSql"]]
    assert not db.legacy and not db.listings and not db.reads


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


async def test_search_builds_one_query_per_distinct_scope_with_a_shared_tree() -> (
    None
):
    db = AdmittingSQLiteVFS()
    command = (
        "rg -l --max-depth 1 --max-filesize 100 'transcript|needle.zzz' "
        "/db /db/child /db/child"
    )
    assert await _shell(db, command) == await _shell(SQLiteVFS(), command)
    assert [scope for scope, _ in db.searches] == ["/db", "/db/child"]
    root, child = db.admitted
    assert root is not child
    assert root.max_filesize == child.max_filesize == 100
    assert root.should_search_file("child/b")
    assert not child.should_search_file("child/b")
    assert root.should_enter_directory("child")
    assert not child.should_enter_directory("child")

    tree = root.requires
    assert child.requires is tree
    assert isinstance(tree, AnyOf)
    assert isinstance(tree.parts, tuple)
    leaf, branch = tree.parts
    assert isinstance(leaf, Substring)
    assert isinstance(branch, AllOf)
    assert isinstance(branch.parts, tuple)
    with pytest.raises(FrozenInstanceError):
        root.requires = None
    with pytest.raises(FrozenInstanceError):
        tree.parts = ()
    with pytest.raises(FrozenInstanceError):
        leaf.text = "changed"
    with pytest.raises(FrozenInstanceError):
        branch.parts = ()


@pytest.mark.parametrize(
    "command",
    [
        "grep -rl -m0 transcript /db",
        "rg -l -m0 --max-filesize 1 transcript /db",
    ],
)
async def test_search_keeps_directory_checks_when_max_count_is_zero(
    command: str,
) -> None:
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
    assert not db.admitted
