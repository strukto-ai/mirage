import errno
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from mirage.cache.file.ram import RAMFileCacheStore
from mirage.cache.index.ram import RAMIndexCacheStore
from mirage.cache.manager import CacheManager
from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.core.generic.find import RUN_ROWS, walk_find
from mirage.core.generic.types import FindArgs
from mirage.types import FileStat, FileType, PathSpec


async def _rows(*args, **kwargs):
    return [row async for run in walk_find(*args, **kwargs) for row in run]


async def _children(path: PathSpec) -> list[str]:
    return ["/entry"] if path.virtual == "/" else []


async def _file_or_root(path: PathSpec) -> FileStat:
    if path.virtual == "/":
        return FileStat(name="", type=FileType.DIRECTORY)
    return FileStat(name=path.virtual[1:], type=FileType.FILE, size=1)


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", [FileType.DIRECTORY, FileType.SYMLINK])
async def test_walk_does_not_read_cached_bytes_for_non_files(
    kind, monkeypatch
):
    cache = RAMFileCacheStore()
    sizes = AsyncMock(wraps=cache.sizes)
    monkeypatch.setattr(cache, "sizes", sizes)
    manager = CacheManager(cache, RAMIndexCacheStore(), "", True)
    stats = {
        "/": FileStat(name="", type=FileType.DIRECTORY, size=0),
        "/entry": FileStat(name="entry", type=kind),
    }

    async def stat(path: PathSpec) -> FileStat:
        return stats[path.virtual]

    previous = bind_caller(replace(current_caller(), cache_manager=manager))
    try:
        result = await _rows(
            PathSpec.from_str_path("/"),
            readdir=_children,
            stat=stat,
            args=FindArgs(),
        )
    finally:
        reset_caller(previous)

    assert result == ["/", "/entry"]
    sizes.assert_not_awaited()


@pytest.mark.asyncio
async def test_walk_backfills_an_unknown_file_size_from_cached_bytes(
    monkeypatch,
):
    cache = RAMFileCacheStore()
    await cache.set("/entry", b"cached")
    sizes = AsyncMock(wraps=cache.sizes)
    monkeypatch.setattr(cache, "sizes", sizes)
    manager = CacheManager(cache, RAMIndexCacheStore(), "", True)
    stats = {
        "/": FileStat(name="", type=FileType.DIRECTORY, size=0),
        "/entry": FileStat(name="entry", type=FileType.FILE),
    }

    async def stat(path: PathSpec) -> FileStat:
        return stats[path.virtual]

    previous = bind_caller(replace(current_caller(), cache_manager=manager))
    try:
        result = await _rows(
            PathSpec.from_str_path("/"),
            readdir=_children,
            stat=stat,
            args=FindArgs(min_size=6, max_size=6),
        )
    finally:
        reset_caller(previous)

    assert result == ["/entry"]
    assert sizes.await_count > 0


# A reader gets what the walk found before it lists a directory, which can take
# a while, and before it hears of a failure.
@pytest.mark.asyncio
async def test_a_run_ends_before_a_listing_and_at_a_failure():
    tree = {"/": ["/a", "/b/", "/c"]}
    unreadable: list[str] = []
    seen: list[tuple[list[str], int]] = []

    async def readdir(path: PathSpec) -> list[str]:
        if path.virtual not in tree:
            raise PermissionError(errno.EACCES, "denied", path.virtual)
        return tree[path.virtual]

    async for run in walk_find(
        PathSpec.from_str_path("/"),
        readdir=readdir,
        stat=_file_or_root,
        args=FindArgs(),
        unreadable=unreadable,
    ):
        seen.append((run, len(unreadable)))

    assert seen == [(["/"], 0), (["/a", "/b"], 0), ([], 1), (["/c"], 1)]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "depth_first,expected",
    [
        (False, [(["/b/a"], ["/", "/b"]), (["/b/c"], ["/", "/b", "/b/c"])]),
        (
            True,
            [
                (["/b/a"], ["/", "/b"]),
                (["/b/c", "/b/d"], ["/", "/b", "/b/c"]),
            ],
        ),
    ],
)
async def test_a_run_ends_before_empty_lists_a_directory(
    depth_first, expected
):
    tree = {"/": ["/b/"], "/b": ["/b/a", "/b/c/", "/b/d"], "/b/c": []}
    listed: list[str] = []
    seen: list[tuple[list[str], list[str]]] = []

    async def readdir(path: PathSpec) -> list[str]:
        listed.append(path.virtual)
        return tree[path.virtual]

    async def stat(path: PathSpec) -> FileStat:
        if path.virtual == "/":
            return FileStat(name="", type=FileType.DIRECTORY)
        return FileStat(name=path.virtual, type=FileType.FILE, size=0)

    async for run in walk_find(
        PathSpec.from_str_path("/"),
        readdir=readdir,
        stat=stat,
        args=FindArgs(empty=True, depth_first=depth_first),
    ):
        seen.append((run, list(listed)))

    assert seen[: len(expected)] == expected


@pytest.mark.asyncio
async def test_a_run_holds_at_most_run_rows():
    names = [f"/{i:04}" for i in range(RUN_ROWS * 2 + 1)]

    async def readdir(path: PathSpec) -> list[str]:
        return names

    runs = [
        run
        async for run in walk_find(
            PathSpec.from_str_path("/"),
            readdir=readdir,
            stat=_file_or_root,
            args=FindArgs(type="f"),
        )
    ]

    assert [len(run) for run in runs] == [RUN_ROWS, RUN_ROWS, 1]
    assert [row for run in runs for row in run] == names


@pytest.mark.asyncio
async def test_rows_found_before_a_failure_are_handed_over_first():
    async def readdir(path: PathSpec) -> list[str]:
        return ["/a", "/b"]

    async def stat(path: PathSpec) -> FileStat:
        if path.virtual == "/b":
            raise RuntimeError("rate limited")
        return await _file_or_root(path)

    rows: list[str] = []
    with pytest.raises(RuntimeError, match="rate limited"):
        async for run in walk_find(
            PathSpec.from_str_path("/"),
            readdir=readdir,
            stat=stat,
            args=FindArgs(),
        ):
            rows.extend(run)

    assert rows == ["/", "/a"]
