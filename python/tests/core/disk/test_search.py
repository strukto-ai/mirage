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

import os
import threading
from collections.abc import Callable, Iterator
from dataclasses import replace
from pathlib import Path

import pytest

from mirage.accessor.disk import DiskAccessor
from mirage.core.disk import search as disk_search
from mirage.core.disk.search import CHUNK, MAX_CANDIDATES, search_files
from mirage.core.disk.stat import stat
from mirage.types import (
    AllOf,
    AnyOf,
    FileEntry,
    FileSearchQuery,
    FoldedSubstring,
    PathSpec,
    Substring,
    SubstringFilter,
)

_NEEDLE_GROUPS: disk_search._Groups = (((b"NEEDLE", False),),)


def _tree(root: Path) -> None:
    """A folder of five files, some holding NEEDLE, beside one outside it:
    one holds it across the first read's end, and one is UTF-16 with a
    byte order mark, which rg decodes before it matches.

    Args:
        root (Path): the mount root on the host.
    """
    (root / "src" / "deep").mkdir(parents=True)
    (root / "src" / "a.txt").write_bytes(b"one NEEDLE here")
    (root / "src" / "deep" / "b.txt").write_bytes(b"needle")
    (root / "src" / "edge").write_bytes(b"." * (CHUNK - 3) + b"NEEDLE")
    (root / "src" / "wide").write_bytes("other".encode("utf-16"))
    (root / "src" / "miss").write_bytes(b"other")
    (root / "outside").write_bytes(b"NEEDLE")


async def _named(
    root: Path, text: str, ignore_case: bool = False, limit: int = -1
) -> list[str] | None:
    """The paths a search of ``/src`` for ``text`` names, sorted.

    Args:
        root (Path): the mount root on the host.
        text (str): the text searched for.
        ignore_case (bool): whether ASCII letters compare without case.
        limit (int): the mount's walk limit.
    """
    found = await search_files(
        DiskAccessor(root),
        PathSpec.from_str_path("/src"),
        FileSearchQuery(
            FoldedSubstring(text) if ignore_case else Substring(text)
        ),
        0,
        limit,
    )
    return (
        None
        if found is None
        else sorted([entry.path.virtual async for entry in found])
    )


def _unread(
    fd: int,
    size: int,
    groups: disk_search._Groups,
    keep: int,
    stop: threading.Event,
) -> tuple[bool, bytes | None]:
    """A ``_holds`` that fails the test: no file may be read.

    Args:
        fd (int): the open file.
        size (int): its size when opened.
        groups (disk_search._Groups): the alternative groups of literals.
        keep (int): the most bytes worth returning.
        stop (threading.Event): set when the search is abandoned.
    """
    raise AssertionError("a file was read past the walk limit")


@pytest.mark.asyncio
async def test_a_search_names_every_file_that_may_hold_the_text(tmp_path):
    _tree(tmp_path)
    assert await _named(tmp_path, "NEEDLE") == [
        "/src/a.txt",
        "/src/edge",
        "/src/wide",
    ]
    assert await _named(tmp_path, "needle", ignore_case=True) == [
        "/src/a.txt",
        "/src/deep/b.txt",
        "/src/edge",
        "/src/wide",
    ]


@pytest.mark.asyncio
async def test_search_without_a_requirement_declines_before_reading(
    tmp_path, monkeypatch
):
    _tree(tmp_path)
    monkeypatch.setattr(disk_search, "_holds", _unread)
    assert (
        await search_files(
            DiskAccessor(tmp_path),
            PathSpec.from_str_path("/src"),
            FileSearchQuery(None),
            0,
            -1,
        )
        is None
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["/missing", "/outside"])
async def test_a_scope_that_is_no_folder_reads_every_file(tmp_path, scope):
    _tree(tmp_path)
    found = await search_files(
        DiskAccessor(tmp_path),
        PathSpec.from_str_path(scope),
        FileSearchQuery(Substring("NEEDLE")),
        0,
        -1,
    )
    assert found is None


@pytest.mark.asyncio
async def test_a_case_sensitive_text_is_searched_as_utf8(tmp_path):
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "de").write_bytes("Frau Müller\tzahlt".encode())
    (tmp_path / "src" / "ascii").write_bytes(b"Frau Mueller zahlt")
    assert await _named(tmp_path, "Müller\tz") == ["/src/de"]


@pytest.mark.asyncio
async def test_folded_substring_compares_only_ascii_letters(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / "mixed").write_bytes("É\tSa".encode())
    (src / "lower").write_bytes("é\tsa".encode())
    (src / "long-s").write_bytes("É\tſa".encode())
    assert await _named(tmp_path, "É\tSA", ignore_case=True) == ["/src/mixed"]


@pytest.mark.asyncio
async def test_groups_match_in_any_order_and_across_reads(tmp_path):
    src = tmp_path / "src"
    src.mkdir()
    (src / "split").write_bytes(b"Prefix" + b"." * (CHUNK - 8) + b"sUfFiX")
    (src / "reversed").write_bytes(b"suffix Prefix")
    (src / "first-only").write_bytes(b"Prefix")
    (src / "second-only").write_bytes(b"other SUFFIX")
    (src / "wrong-case").write_bytes(b"prefix suffix")
    (src / "alternate").write_bytes(b"Alternate")
    (src / "wide").write_bytes("Suffix".encode("utf-16"))
    found = await search_files(
        DiskAccessor(tmp_path),
        PathSpec.from_str_path("/src"),
        FileSearchQuery(
            AnyOf(
                (
                    AllOf((Substring("Prefix"), FoldedSubstring("Suffix"))),
                    Substring("Alternate"),
                )
            )
        ),
        0,
        -1,
    )
    assert found is not None
    assert sorted([entry.path.virtual async for entry in found]) == [
        "/src/alternate",
        "/src/reversed",
        "/src/split",
        "/src/wide",
    ]


@pytest.mark.asyncio
async def test_a_folder_past_the_walk_limit_is_left_to_the_walk_unread(
    tmp_path, monkeypatch
):
    _tree(tmp_path)
    assert await _named(tmp_path, "NEEDLE", limit=5) is not None
    monkeypatch.setattr(disk_search, "_holds", _unread)
    assert await _named(tmp_path, "NEEDLE", limit=4) is None


@pytest.mark.asyncio
async def test_more_candidates_than_the_search_names_are_left_to_the_walk(
    tmp_path,
):
    (tmp_path / "src").mkdir()
    for i in range(MAX_CANDIDATES):
        (tmp_path / "src" / f"f{i}").write_bytes(b"NEEDLE")
    assert len(await _named(tmp_path, "NEEDLE") or []) == MAX_CANDIDATES
    (tmp_path / "src" / "one-more").write_bytes(b"NEEDLE")
    assert await _named(tmp_path, "NEEDLE") is None


def test_a_file_grown_past_its_opened_size_is_left_to_the_walk(
    tmp_path, monkeypatch
):
    path = tmp_path / "grown"
    path.write_bytes(b"x" * 10 + b"." * (2 * CHUNK) + b"NEEDLE")
    asked: list[int] = []
    read = os.read

    def counting(fd: int, length: int) -> bytes:
        asked.append(length)
        return read(fd, length)

    fd = os.open(path, os.O_RDONLY)
    try:
        monkeypatch.setattr(os, "read", counting)
        found = disk_search._holds(
            fd, 10, (((b"absent", False),),), 1 << 30, threading.Event()
        )
    finally:
        monkeypatch.undo()
        os.close(fd)
    assert (found, asked) == ((True, None), [11])


@pytest.mark.parametrize(
    ("size", "found"), [(100, (False, None)), (CHUNK + 1, (True, None))]
)
def test_a_large_file_reaching_a_nul_before_a_match_is_left_to_the_walk(
    tmp_path, size, found
):
    path = tmp_path / "blob"
    path.write_bytes(b"\0" + b"." * (size - 1))
    fd = os.open(path, os.O_RDONLY)
    try:
        assert (
            disk_search._holds(fd, size, _NEEDLE_GROUPS, 0, threading.Event())
            == found
        )
    finally:
        os.close(fd)


@pytest.mark.asyncio
async def test_a_binary_extension_is_read_as_any_file(tmp_path):
    # A file's name never keeps the search from reading it: one holding
    # the text is a candidate and one without it is not.
    _tree(tmp_path)
    (tmp_path / "src" / "w.npy").write_bytes(b"NEEDLE in an array")
    (tmp_path / "src" / "x.npy").write_bytes(b"x" * 7777)
    named = await _named(tmp_path, "NEEDLE") or []
    assert "/src/w.npy" in named
    assert "/src/x.npy" not in named


def test_a_scan_told_to_stop_answers_nothing(tmp_path):
    _tree(tmp_path)
    stop = threading.Event()
    stop.set()
    assert (
        disk_search._scan(
            DiskAccessor(tmp_path),
            PathSpec.from_str_path("/src"),
            _NEEDLE_GROUPS,
            FileSearchQuery(Substring("NEEDLE")),
            -1,
            0,
            stop,
        )
        is None
    )


def test_only_files_that_fit_the_room_left_keep_their_bytes(
    tmp_path, monkeypatch
):
    (tmp_path / "src").mkdir()
    for name in ("f0", "f1"):
        (tmp_path / "src" / name).write_bytes(b"NEEDLE" + b"." * (2 * CHUNK))
    handed: list[int] = []
    holds = disk_search._holds

    def recording(
        fd: int,
        size: int,
        groups: disk_search._Groups,
        keep: int,
        stop: threading.Event,
    ) -> tuple[bool, bytes | None]:
        handed.append(keep)
        return holds(fd, size, groups, keep, stop)

    monkeypatch.setattr(disk_search, "_holds", recording)
    found = disk_search._scan(
        DiskAccessor(tmp_path),
        PathSpec.from_str_path("/src"),
        _NEEDLE_GROUPS,
        FileSearchQuery(Substring("NEEDLE")),
        -1,
        3 * CHUNK,
        threading.Event(),
    )
    assert found is not None
    assert handed == [2 * CHUNK + 6, 0]
    assert [rel for rel, _, data in found if data is not None] == ["f0"]


def test_a_file_that_does_not_match_leaves_its_room_to_the_next(tmp_path):
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "a").write_bytes(b"x" * 100)
    (tmp_path / "src" / "b").write_bytes(b"NEEDLE" + b"x" * 94)
    (tmp_path / "src" / "c").write_bytes(b"NEEDLE" + b"x" * 94)
    found = disk_search._scan(
        DiskAccessor(tmp_path),
        PathSpec.from_str_path("/src"),
        _NEEDLE_GROUPS,
        FileSearchQuery(Substring("NEEDLE")),
        -1,
        100,
        threading.Event(),
    )
    assert found is not None
    assert [rel for rel, _, data in found if data is not None] == ["b"]


def test_a_walk_told_to_stop_lists_nothing(tmp_path, monkeypatch):
    (tmp_path / "a").mkdir()
    listed: list[int] = []
    scandir = os.scandir

    def listing(fd: int) -> Iterator[os.DirEntry[str]]:
        listed.append(fd)
        return scandir(fd)

    stop = threading.Event()
    stop.set()
    fd = os.open(tmp_path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        monkeypatch.setattr(os, "scandir", listing)
        assert list(disk_search._walk(fd, "", stop)) == []
    finally:
        monkeypatch.undo()
        os.close(fd)
    assert listed == []


def test_a_count_told_to_stop_takes_no_further_entry(tmp_path, monkeypatch):
    (tmp_path / "src").mkdir()
    for name in ("f0", "f1", "f2"):
        (tmp_path / "src" / name).write_bytes(b"other")
    stop = threading.Event()
    taken: list[str] = []
    walk = disk_search._walk

    def taking(
        fd: int,
        folder: str,
        stopped: threading.Event,
        unread: bool = False,
        should_enter_directory: Callable[[str], bool] | None = None,
    ) -> Iterator[tuple[str, int, os.DirEntry[str], bool]]:
        for row in walk(fd, folder, stopped, unread, should_enter_directory):
            taken.append(row[0])
            stop.set()
            yield row

    monkeypatch.setattr(disk_search, "_walk", taking)
    assert (
        disk_search._scan(
            DiskAccessor(tmp_path),
            PathSpec.from_str_path("/src"),
            _NEEDLE_GROUPS,
            FileSearchQuery(Substring("NEEDLE")),
            10,
            0,
            stop,
        )
        is None
    )
    assert taken == ["f0"]


@pytest.mark.parametrize("limit", [-1, 10])
def test_a_scan_told_to_stop_mid_walk_enters_no_further_folder(
    tmp_path, monkeypatch, limit
):
    (tmp_path / "src" / "a").mkdir(parents=True)
    (tmp_path / "src" / "b").mkdir()
    (tmp_path / "src" / "b" / "x.txt").write_bytes(b"NEEDLE")
    stop = threading.Event()
    listed: list[str] = []
    walk = disk_search._walk

    def listing(
        fd: int,
        folder: str,
        stopped: threading.Event,
        unread: bool = False,
        should_enter_directory: Callable[[str], bool] | None = None,
    ) -> Iterator[tuple[str, int, os.DirEntry[str], bool]]:
        listed.append(folder)
        if folder == "a/":
            stop.set()
        return walk(fd, folder, stopped, unread, should_enter_directory)

    monkeypatch.setattr(disk_search, "_walk", listing)
    assert (
        disk_search._scan(
            DiskAccessor(tmp_path),
            PathSpec.from_str_path("/src"),
            _NEEDLE_GROUPS,
            FileSearchQuery(Substring("NEEDLE")),
            limit,
            0,
            stop,
        )
        is None
    )
    assert listed == ["", "a/"]


@pytest.mark.asyncio
async def test_a_tree_too_deep_to_walk_is_left_to_the_walk(
    tmp_path, monkeypatch
):
    _tree(tmp_path)

    def too_deep(*args, **kwargs):
        raise RecursionError("maximum recursion depth exceeded")

    monkeypatch.setattr(disk_search, "_walk", too_deep)
    assert await _named(tmp_path, "NEEDLE") is None


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", [0, 6])
async def test_size_limit_skips_body_reads_but_keeps_ignore_files(
    tmp_path, monkeypatch, limit
):
    src = tmp_path / "src"
    (src / "child").mkdir(parents=True)
    (src / "child" / ".rgignore").write_bytes(b"ignored.txt\n")
    (src / "equal").write_bytes(b"NEEDLE")
    (src / "over").write_bytes(b"NEEDLE!")
    (src / "excluded").write_bytes(b"short")
    sizes: set[int] = set()
    holds = disk_search._holds

    def counted(fd, size, *args):
        sizes.add(size)
        return holds(fd, size, *args)

    monkeypatch.setattr(disk_search, "_holds", counted)
    found = await search_files(
        DiskAccessor(tmp_path),
        PathSpec.from_str_path("/src"),
        FileSearchQuery(
            Substring("NEEDLE"),
            should_search_file=lambda key: key != "excluded",
            max_filesize=limit,
        ),
        6,
        -1,
    )
    assert found is not None
    hits = sorted([entry.path.virtual async for entry in found])
    assert sizes == ({6} if limit else set())
    assert hits == ["/src/child/.rgignore"] + (["/src/equal"] if limit else [])


@pytest.mark.asyncio
async def test_entries_the_walk_never_searches_are_left_out_unread(
    tmp_path, monkeypatch
):
    _tree(tmp_path)
    src = tmp_path / "src"
    (src / "skip").mkdir()
    for i in range(MAX_CANDIDATES + 1):
        (src / "skip" / f"f{i}").write_bytes(b"NEEDLE")
    (src / "a.pdf").write_bytes(b"x" * 7777)
    (src / "vendor").mkdir()
    (src / "vendor" / ".gitignore").write_bytes(b"*\n")
    (src / "vendor" / "lib.txt").write_bytes(b"NEEDLE")
    assert await _named(tmp_path, "NEEDLE") is None
    holds = disk_search._holds

    def refusing(
        fd: int,
        size: int,
        groups: disk_search._Groups,
        keep: int,
        stop: threading.Event,
    ) -> tuple[bool, bytes | None]:
        assert size != 7777, "a file the walk never searches was read"
        return holds(fd, size, groups, keep, stop)

    monkeypatch.setattr(disk_search, "_holds", refusing)
    asked: list[tuple[str, bool]] = []

    def admits(key: str, is_dir: bool) -> bool:
        asked.append((key, is_dir))
        if is_dir:
            return key != "skip"
        return not key.endswith(".pdf") and not key.startswith("vendor/")

    found = await search_files(
        DiskAccessor(tmp_path),
        PathSpec.from_str_path("/src"),
        FileSearchQuery(
            Substring("NEEDLE"),
            should_search_file=lambda key: admits(key, False),
            should_enter_directory=lambda key: admits(key, True),
        ),
        0,
        -1,
    )
    assert found is not None
    assert sorted([entry.path.virtual async for entry in found]) == [
        "/src/a.txt",
        "/src/edge",
        "/src/vendor/.gitignore",
        "/src/wide",
    ]
    assert ("deep", True) in asked and ("skip", True) in asked
    assert not any(key.startswith("skip/") for key, _ in asked)


@pytest.mark.asyncio
@pytest.mark.skipif(
    os.geteuid() == 0, reason="root ignores the permission bits under test"
)
@pytest.mark.parametrize("name", ["src/miss", "src/deep"])
async def test_a_file_or_folder_the_search_cannot_open_is_left_to_the_walk(
    tmp_path, name
):
    _tree(tmp_path)
    (tmp_path / name).chmod(0)
    try:
        assert await _named(tmp_path, "NEEDLE") is None
    finally:
        (tmp_path / name).chmod(0o755)


@pytest.mark.asyncio
async def test_links_and_fifos_are_candidates_unread_and_hidden_links_left_out(
    tmp_path,
):
    root = tmp_path / "root"
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    (elsewhere / "x").write_bytes(b"NEEDLE")
    _tree(root)
    src = root / "src"
    (src / "shown").symlink_to("miss")
    (src / "hidden").symlink_to(elsewhere / "x")
    (src / "climbs").symlink_to("../../elsewhere")
    os.mkfifo(src / "pipe")
    assert await _named(root, "NEEDLE") == [
        "/src/a.txt",
        "/src/edge",
        "/src/pipe",
        "/src/shown",
        "/src/wide",
    ]


@pytest.mark.asyncio
async def test_a_folder_swapped_for_a_link_mid_search_is_refused(
    tmp_path, monkeypatch
):
    root = tmp_path / "root"
    elsewhere = tmp_path / "elsewhere"
    (root / "src" / "sub").mkdir(parents=True)
    (root / "src" / "first").write_bytes(b"first")
    elsewhere.mkdir()
    (elsewhere / "secret").write_bytes(b"NEEDLE")
    holds = disk_search._holds

    def swapping(
        fd: int,
        size: int,
        groups: disk_search._Groups,
        keep: int,
        stop: threading.Event,
    ) -> tuple[bool, bytes | None]:
        sub = root / "src" / "sub"
        if not sub.is_symlink():
            sub.rename(root / "src" / "moved")
            sub.symlink_to(elsewhere)
        return holds(fd, size, groups, keep, stop)

    monkeypatch.setattr(disk_search, "_holds", swapping)
    assert await _named(root, "NEEDLE") is None


@pytest.mark.asyncio
async def test_hidden_entries_and_folders_holding_ignore_files_are_left_unread(
    tmp_path, monkeypatch
):
    _tree(tmp_path)
    src = tmp_path / "src"
    (src / ".cache").mkdir()
    (src / ".cache" / "big").write_bytes(b"x" * 7777)
    (src / "vendor").mkdir()
    (src / "vendor" / ".gitignore").write_bytes(b"*\n")
    (src / "vendor" / "lib").write_bytes(b"x" * 7777)
    holds = disk_search._holds

    def refusing(
        fd: int,
        size: int,
        groups: disk_search._Groups,
        keep: int,
        stop: threading.Event,
    ) -> tuple[bool, bytes | None]:
        assert size != 7777, "a hidden or ignored file was read"
        return holds(fd, size, groups, keep, stop)

    monkeypatch.setattr(disk_search, "_holds", refusing)
    assert await _named(tmp_path, "NEEDLE") == [
        "/src/.cache/big",
        "/src/a.txt",
        "/src/edge",
        "/src/vendor/.gitignore",
        "/src/vendor/lib",
        "/src/wide",
    ]


@pytest.mark.asyncio
async def test_grouped_search_keeps_small_bytes_with_stats_and_markers(
    tmp_path,
):
    _tree(tmp_path)
    src = tmp_path / "src"
    (src / ".hidden").write_bytes(b"NEEDLE")
    (src / "repo" / ".git").mkdir(parents=True)
    (src / "repo" / ".gitignore").write_bytes(b"miss\n")
    (src / "repo" / "kept.txt").write_bytes(b"other")
    (src / "deep" / ".ignore").write_bytes(b"")
    accessor = DiskAccessor(tmp_path)

    async def search(
        inline_bytes: int, prefilter: SubstringFilter = Substring("NEEDLE")
    ) -> dict[str, FileEntry]:
        found = await search_files(
            accessor,
            PathSpec.from_str_path("/src"),
            FileSearchQuery(prefilter),
            inline_bytes,
            -1,
        )
        assert found is not None
        return {entry.path.virtual: entry async for entry in found}

    full = await search(2 * CHUNK)
    unread = {
        "/src/.hidden",
        "/src/deep/.ignore",
        "/src/deep/b.txt",
        "/src/repo/.git",
        "/src/repo/.gitignore",
        "/src/repo/kept.txt",
    }
    assert sorted(full) == sorted(
        unread | {"/src/a.txt", "/src/edge", "/src/wide"}
    )
    for name in unread:
        assert full[name].stat is None
        assert full[name].content is None
    assert full["/src/a.txt"].content == b"one NEEDLE here"
    assert full["/src/edge"].content == (src / "edge").read_bytes()
    for name, entry in full.items():
        if name not in unread:
            assert entry.stat is not None
            want = replace(await stat(accessor, entry.path), fingerprint=None)
            assert replace(entry.stat, fingerprint=None) == want
    small = await search(100)
    assert small["/src/a.txt"].content == b"one NEEDLE here"
    assert small["/src/edge"].content is None
    assert "/src/miss" in await search(
        100, AnyOf((Substring("NEEDLE"), Substring("other")))
    )
