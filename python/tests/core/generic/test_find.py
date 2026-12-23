import asyncio
import errno
from collections.abc import AsyncIterator
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from mirage.cache.file.ram import RAMFileCacheStore
from mirage.cache.index.ram import RAMIndexCacheStore
from mirage.cache.manager import CacheManager
from mirage.commands.builtin.generic.find import parse_find_args
from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.core.generic.find import (
    RUN_ROWS,
    TreeCursor,
    folder_test,
    walk_find,
)
from mirage.core.generic.types import Empty, FindArgs, Type
from mirage.io.yield_budget import YIELD_CALLS
from mirage.types import FileStat, FileType, PathSpec


async def _rows(*args, **kwargs):
    return [row async for run in walk_find(*args, **kwargs) for row in run]


async def _children(path: PathSpec) -> list[str]:
    return ["/entry"] if path.virtual == "/" else []


async def _file_or_root(path: PathSpec) -> FileStat:
    if path.virtual == "/":
        return FileStat(name="", type=FileType.DIRECTORY)
    return FileStat(name=path.virtual[1:], type=FileType.FILE, size=1)


async def _empty_file_or_root(path: PathSpec) -> FileStat:
    return replace(await _file_or_root(path), size=0)


async def _file_or_rate_limit(path: PathSpec) -> FileStat:
    if path.virtual == "/b":
        raise RuntimeError("rate limited")
    return await _file_or_root(path)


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

    async for run in walk_find(
        PathSpec.from_str_path("/"),
        readdir=readdir,
        stat=_empty_file_or_root,
        args=FindArgs(tree=Empty(), depth_first=depth_first),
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
            args=FindArgs(tree=Type("f")),
        )
    ]

    assert [len(run) for run in runs] == [RUN_ROWS, RUN_ROWS, 1]
    assert [row for run in runs for row in run] == names


@pytest.mark.asyncio
async def test_rows_found_before_a_failure_are_handed_over_first():
    rows: list[str] = []
    with pytest.raises(RuntimeError, match="rate limited"):
        async for run in walk_find(
            PathSpec.from_str_path("/"),
            readdir=AsyncMock(return_value=["/a", "/b"]),
            stat=_file_or_rate_limit,
            args=FindArgs(),
        ):
            rows.extend(run)

    assert rows == ["/", "/a"]


def _streamed(
    pulled: list[int], *batches: list[tuple[str, FileStat]]
) -> AsyncIterator[list[tuple[str, FileStat]]]:
    async def read() -> AsyncIterator[list[tuple[str, FileStat]]]:
        for n, batch in enumerate(batches):
            pulled.append(n)
            yield batch

    return read()


def _dir(name: str) -> FileStat:
    return FileStat(name=name, type=FileType.DIRECTORY)


def _file(name: str, size: int = 1) -> FileStat:
    return FileStat(name=name, type=FileType.FILE, size=size)


async def _unlisted(path: PathSpec) -> list[str]:
    raise AssertionError(f"listed {path.virtual}")


async def _unstatted(path: PathSpec) -> FileStat:
    raise AssertionError(f"statted {path.virtual}")


@pytest.mark.asyncio
async def test_streamed_levels_resume_after_a_parent_listing() -> None:
    cursor = TreeCursor(
        "/r/",
        _streamed(
            [],
            [("a", _dir("a")), ("a/x", _file("x"))],
            [("a/y", _file("y")), ("a.txt", _file("a.txt"))],
            [("b", _dir("b")), ("b/z", _file("z"))],
            [("", _dir("r"))],
        ),
    )
    fallback = AsyncMock(return_value=["/r/a/", "/r/a.txt", "/r/b/"])
    read = cursor.levels(fallback, 1)
    root = PathSpec.from_str_path("/r")
    assert await read(root, limit=10) == fallback.return_value
    assert await read(PathSpec.from_str_path("/r/a"), limit=7) == [
        "/r/a/x",
        "/r/a/y",
    ]
    assert await read(PathSpec.from_str_path("/r/b"), limit=5) == ["/r/b/z"]
    fallback.assert_awaited_once_with(root, limit=10)
    assert await cursor.stat(_unstatted)(
        PathSpec.from_str_path("/r/a/y")
    ) == _file("y")
    await cursor.close()


@pytest.mark.asyncio
async def test_consumed_batch_uses_no_lookahead() -> None:
    cursor = TreeCursor(
        "/r",
        _streamed(
            [],
            [
                ("a", _dir("a")),
                ("a/x", _file("x")),
                ("b", _file("b")),
                ("c", _file("c")),
            ],
            [("d", _file("d"))],
        ),
    )
    read = cursor.levels(AsyncMock(side_effect=AssertionError), 4)
    assert await read(PathSpec.from_str_path("/r")) == [
        "/r/a/",
        "/r/b",
        "/r/c",
        "/r/d",
    ]
    assert await read(PathSpec.from_str_path("/r/a")) == ["/r/a/x"]
    await cursor.close()


@pytest.mark.asyncio
async def test_a_wide_folder_leaves_the_stream_to_the_folders_after_it():
    # No batch ends where the lookahead does, and `a` alone overfills it.
    names = [f"a/{n}" for n in range(10)]
    rows = [
        ("a", _dir("a")),
        *((name, _file(name[2:])) for name in names),
        ("b", _dir("b")),
        ("b/x", _file("x")),
        ("c", _file("c")),
    ]
    cursor = TreeCursor(
        "/r", _streamed([], *(rows[at : at + 3] for at in range(0, 14, 3)))
    )
    fallback = AsyncMock(return_value=["/r/a/", "/r/b/", "/r/c"])
    read = cursor.levels(fallback, 4)
    root = PathSpec.from_str_path("/r")
    assert await read(root) == fallback.return_value
    assert await read(PathSpec.from_str_path("/r/a")) == [
        f"/r/{name}" for name in names
    ]
    assert await read(PathSpec.from_str_path("/r/b")) == ["/r/b/x"]
    fallback.assert_awaited_once_with(root, limit=None)
    await cursor.close()


@pytest.mark.asyncio
async def test_failed_stream_discards_partial_levels() -> None:
    async def batches() -> AsyncIterator[list[tuple[str, FileStat]]]:
        yield [("a", _dir("a")), ("a/stale", _file("stale"))]
        raise PermissionError("/r")

    cursor = TreeCursor("/r", batches())
    fallback = AsyncMock(side_effect=[["/r/a/"], ["/r/a/current"]])
    read = cursor.levels(fallback, 8)
    assert await read(PathSpec.from_str_path("/r")) == ["/r/a/"]
    assert await read(PathSpec.from_str_path("/r/a")) == ["/r/a/current"]
    assert fallback.await_count == 2
    await cursor.close()


@pytest.mark.asyncio
async def test_a_streamed_walk_takes_each_directory_from_the_read():
    cursor = TreeCursor(
        "/r/",
        _streamed(
            [],
            [("a", _dir("a")), ("a/x.txt", _file("x.txt"))],
            [("a/y", _dir("y")), ("b.txt", _file("b.txt", 2))],
            [("", _dir("r"))],
        ),
    )

    rows = await _rows(
        PathSpec.from_str_path("/r"),
        readdir=_unlisted,
        stat=cursor.stat(_unstatted),
        args=FindArgs(),
        root=_dir("r"),
        walked=cursor.children,
    )

    assert rows == ["/r", "/r/a", "/r/a/x.txt", "/r/a/y", "/r/b.txt"]


# A streamed read that fails as a listing would (a refusal, a prefix gone)
# hands the walk over to the listing: what it handed on stays, the rest of
# the directory it was reading is listed, and so is every directory after,
# where a refusal is named for the directory it meets.
@pytest.mark.asyncio
async def test_a_streamed_walk_that_fails_lists_the_rest():
    async def batches() -> AsyncIterator[list[tuple[str, FileStat]]]:
        yield [("a", _dir("a")), ("a/x.txt", _file("x.txt"))]
        raise PermissionError(errno.EACCES, "Permission denied", "/r")

    cursor = TreeCursor("/r/", batches())
    listing = {
        "/r": ["/r/a/", "/r/b.txt"],
        "/r/a": ["/r/a/x.txt", "/r/a/y/"],
        "/r/a/y": [],
    }

    async def readdir(path: PathSpec, **kwargs) -> list[str]:
        return listing[path.virtual.rstrip("/")]

    async def stat(path: PathSpec) -> FileStat:
        name = path.virtual.rsplit("/", 1)[-1]
        return _file(name) if name.endswith(".txt") else _dir(name)

    rows = await _rows(
        PathSpec.from_str_path("/r"),
        readdir=readdir,
        stat=cursor.stat(stat),
        args=FindArgs(),
        root=_dir("r"),
        walked=cursor.children,
    )

    assert rows == ["/r", "/r/a", "/r/a/x.txt", "/r/a/y", "/r/b.txt"]


@pytest.mark.asyncio
async def test_a_streamed_walk_passes_over_a_directory_it_does_not_enter():
    cursor = TreeCursor(
        "/r",
        _streamed(
            [],
            [("a", _dir("a")), ("a/x.txt", _file("x.txt"))],
            [("a/y/z.txt", _file("z.txt")), ("b.txt", _file("b.txt"))],
        ),
    )

    rows = await _rows(
        PathSpec.from_str_path("/r"),
        readdir=_unlisted,
        stat=cursor.stat(_unstatted),
        args=FindArgs(),
        root=_dir("r"),
        enters=lambda virtual: virtual != "/r/a",
        walked=cursor.children,
    )

    assert rows == ["/r", "/r/a", "/r/b.txt"]


@pytest.mark.asyncio
async def test_a_streamed_walk_reads_no_further_than_its_reader():
    pulled: list[int] = []
    cursor = TreeCursor(
        "/r",
        _streamed(
            pulled,
            [("a", _dir("a"))],
            [("a/x.txt", _file("x.txt"))],
            [("b", _dir("b"))],
        ),
    )
    runs = walk_find(
        PathSpec.from_str_path("/r"),
        readdir=_unlisted,
        stat=cursor.stat(_unstatted),
        args=FindArgs(),
        root=_dir("r"),
        walked=cursor.children,
    )
    try:
        assert await anext(runs) == ["/r"]
        assert await anext(runs) == ["/r/a"]
    finally:
        await runs.aclose()
        await cursor.close()

    assert pulled == [0]


@pytest.mark.asyncio
async def test_a_streamed_walk_lets_other_work_in_while_it_passes_rows_over():
    """Rows answered from storage come back at once and print nothing
    while the walk passes them over, so the cursor itself must let other
    tasks (and a cancellation) in."""
    passed = [
        (f"a/f{n:05d}", _file(f"f{n:05d}")) for n in range(YIELD_CALLS + 1)
    ]
    cursor = TreeCursor(
        "/r",
        _streamed([], [("a", _dir("a")), *passed, ("b.txt", _file("b.txt"))]),
    )
    order: list[str] = []

    async def other() -> None:
        order.append("other")

    task = asyncio.get_running_loop().create_task(other())
    rows = await _rows(
        PathSpec.from_str_path("/r"),
        readdir=_unlisted,
        stat=cursor.stat(_unstatted),
        args=FindArgs(),
        root=_dir("r"),
        enters=lambda virtual: virtual != "/r/a",
        walked=cursor.children,
    )
    order.append("walked")
    await task

    assert rows == ["/r", "/r/a", "/r/b.txt"]
    assert order == ["other", "walked"]


@pytest.mark.parametrize(
    ("expression", "opened"),
    [
        ("-name node_modules -prune -o -print", ["/m/a", "/m/a/b"]),
        ("-path /m/a/b -prune -o -print", ["/m/a", "/m/node_modules"]),
        (
            "-maxdepth 3 -name b -prune",
            ["/m/a", "/m/node_modules"],
        ),
        ("-type f -name a", ["/m/a", "/m/a/b", "/m/node_modules"]),
        ("-empty -prune -o -print", None),
        ("-regex .*/a -prune -o -print", None),
    ],
)
def test_folder_test_opens_what_no_prune_holds_for(expression, opened):
    opens = folder_test(
        [PathSpec.from_str_path("/m")], parse_find_args(expression.split())
    )
    folders = ["/m/a", "/m/a/b", "/m/node_modules"]
    found = opens and [
        folder
        for folder in folders
        if opens(
            folder,
            FileStat(name=folder.rpartition("/")[2], type=FileType.DIRECTORY),
        )
    ]
    assert found == opened


@pytest.mark.parametrize(
    ("typed", "expression", "opened"),
    [
        # Each start point prints a folder under the name it was typed with.
        (("/m/d", "./d"), "-path /m/d/b -prune", ["/m/d", "/m/d/a"]),
        (("./d", "/m/d"), "-path /m/d/b -prune", ["/m/d", "/m/d/a"]),
        (("/m", "./d"), "-path ./d/b -prune", ["/m/d", "/m/d/a"]),
        # A start point is judged at depth 0, like any folder below it.
        (("/m/d", "/m/d/b/"), "-name b -prune", ["/m/d", "/m/d/a"]),
        (
            ("/m/d",),
            "-mindepth 1 -name d -prune",
            ["/m/d", "/m/d/a", "/m/d/b"],
        ),
        (
            ("/m/d",),
            "-mindepth 2 -name b -prune",
            ["/m/d", "/m/d/a", "/m/d/b"],
        ),
        (("/",), "-path /m/d -prune", ["/m/d/a", "/m/d/b"]),
    ],
)
def test_a_folder_opens_only_where_every_walk_opens_it(
    typed, expression, opened
):
    searches = [
        PathSpec(
            virtual=name.replace("./", "/m/"),
            directory=name.replace("./", "/m/"),
            vfs_path=name.strip("./"),
            raw_path=name,
        )
        for name in typed
    ]
    opens = folder_test(searches, parse_find_args(expression.split()))
    assert opened == [
        folder
        for folder in ("/m/d", "/m/d/a", "/m/d/b")
        if opens(
            folder,
            FileStat(name=folder.rpartition("/")[2], type=FileType.DIRECTORY),
        )
    ]
