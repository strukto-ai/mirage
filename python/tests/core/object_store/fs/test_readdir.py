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
import errno
import logging
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from mirage.core.object_store.driver import TreeEntry
from mirage.core.object_store.fs.readdir import (
    make_read_tree,
    make_readdir,
    make_walk_tree,
    walk_key,
)
from mirage.errors.types import OperationNotSupportedError
from mirage.types import DirListing, FileStat, FileType
from tests.core.object_store.conftest import (
    FakeAccessor,
    FakeStore,
    make_driver,
    spec,
)


def test_readdir_lists_files_and_collapsed_dirs(accessor):
    store = FakeStore({"a.txt": b"hi", "dir/f.txt": b"x", "dir/sub/g": b"y"})
    readdir = make_readdir(make_driver(store))
    out = asyncio.run(readdir(accessor, spec("/")))
    assert [(row.name, row.type, row.size) for row in out] == [
        ("a.txt", FileType.FILE, 2),
        ("dir", FileType.DIRECTORY, None),
    ]


def test_readdir_lists_a_name_that_is_a_key_and_a_prefix_as_a_directory(
    accessor,
):
    store = FakeStore({"csv": b"file", "csv/inner.txt": b"x"})
    out = asyncio.run(make_readdir(make_driver(store))(accessor, spec("/")))
    assert [(row.name, row.type) for row in out] == [
        ("csv", FileType.DIRECTORY)
    ]


def test_readdir_marker_only_directory_is_empty_not_missing(accessor):
    store = FakeStore({"empty/": b""})
    readdir = make_readdir(make_driver(store))
    assert asyncio.run(readdir(accessor, spec("/empty"))) == []


def test_readdir_missing_path_is_enoent(accessor):
    store = FakeStore({"a.txt": b"hi"})
    readdir = make_readdir(make_driver(store))
    with pytest.raises(FileNotFoundError):
        asyncio.run(readdir(accessor, spec("/never")))


def test_readdir_on_a_file_is_enotdir(accessor):
    store = FakeStore({"a.txt": b"hi"})
    readdir = make_readdir(make_driver(store))
    with pytest.raises(NotADirectoryError):
        asyncio.run(readdir(accessor, spec("/a.txt")))


@pytest.mark.parametrize(
    "refused, path",
    [({"rd/b.txt"}, "/rd/b.txt/x"), ({"rd/"}, "/rd/x")],
    ids=["file-above", "prefix-above"],
)
def test_readdir_names_a_refused_probe_as_typed(accessor, refused, path):
    # The store's own error names the key, which carries the mount's prefix.
    store = FakeStore({"rd/b.txt": b"x"})
    store.refused.update(refused)
    readdir = make_readdir(make_driver(store))
    with pytest.raises(PermissionError) as caught:
        asyncio.run(readdir(accessor, spec(path)))
    assert caught.value.errno == errno.EACCES
    assert caught.value.filename == "/mnt" + path


def test_readdir_root_of_an_empty_store_does_not_raise(accessor):
    readdir = make_readdir(make_driver(FakeStore()))
    assert asyncio.run(readdir(accessor, spec("/"))) == []


def test_readdir_warns_past_the_listing_size_it_expects(accessor, caplog):
    store = FakeStore({"dir/a": b"x", "dir/b": b"x", "dir/c": b"x"})
    driver = replace(make_driver(store), scope_error=2)
    with caplog.at_level(
        logging.WARNING, logger="mirage.core.object_store.fs.readdir"
    ):
        rows = asyncio.run(make_readdir(driver)(accessor, spec("/dir")))
        assert len(rows) == 3
        assert [(r.levelno, r.getMessage()) for r in caplog.records] == [
            (
                logging.WARNING,
                f"{driver.vfs} readdir: /mnt/dir returned 3 entries (limit 2)",
            )
        ]
        caplog.clear()
        exact = replace(driver, scope_error=3)
        rows = asyncio.run(make_readdir(exact)(accessor, spec("/dir")))
        assert len(rows) == 3
        assert caplog.records == []


def test_tree_answers_each_entry_and_implied_directory(accessor):
    store = FakeStore({"a.txt": b"hi", "dir/sub/f.txt": b"x", "/": b""})
    found = asyncio.run(
        make_read_tree(make_driver(store))(accessor, spec("/"))
    )
    assert found is not None
    assert sorted(found) == ["", "a.txt", "dir", "dir/sub", "dir/sub/f.txt"]
    assert found[""].type == FileType.DIRECTORY
    assert found["dir/sub/f.txt"].size == 1
    assert found["dir"].type == FileType.DIRECTORY


def test_tree_answers_a_nested_marker_as_its_directory(accessor):
    store = FakeStore({"dir/": b"", "dir/empty/": b""})
    found = asyncio.run(
        make_read_tree(make_driver(store))(accessor, spec("/dir"))
    )
    assert found is not None
    assert {rel: row.type for rel, row in found.items()} == {
        "": FileType.DIRECTORY,
        "empty": FileType.DIRECTORY,
    }


@pytest.mark.parametrize(
    "objects",
    [
        {"dir/a": b"f", "dir/a/b.txt": b"x"},
        {"dir/a//b.txt": b"x"},
    ],
    ids=["file-and-prefix", "empty-segment"],
)
def test_tree_declines_what_readdir_lists_its_own_way(accessor, objects):
    tree = make_read_tree(make_driver(FakeStore(objects)))
    assert asyncio.run(tree(accessor, spec("/dir"))) is None


def test_tree_declines_a_row_without_a_size(accessor):
    async def list_subtree(conn, pfx):
        yield TreeEntry(key="dir/a.txt", size=None)

    driver = replace(
        make_driver(FakeStore({"dir/a.txt": b"x"})), list_subtree=list_subtree
    )
    assert asyncio.run(make_read_tree(driver)(accessor, spec("/dir"))) is None


def test_readdir_stops_at_a_walks_limit_and_marks_the_listing_partial(
    accessor,
):
    store = FakeStore({f"f{i}.txt": b"x" for i in range(5)})
    pulled: list[str] = []
    driver = make_driver(store)

    async def counted(conn, pfx):
        async for child in driver.list_children(conn, pfx):
            pulled.append(child.key)
            yield child

    readdir = make_readdir(replace(driver, list_children=counted))
    out = asyncio.run(readdir(accessor, spec("/"), 2))
    assert isinstance(out, DirListing) and out.partial
    assert [row.name for row in out.entries] == ["f0.txt", "f1.txt"]
    assert pulled == ["f0.txt", "f1.txt", "f2.txt"]
    assert len(asyncio.run(readdir(accessor, spec("/"), 5))) == 5


def test_a_walks_limit_counts_a_name_both_key_and_prefix_once(accessor):
    keys = ("a", "a/x", "b", "b/x", "c", "d")
    store = FakeStore({k: b"x" for k in keys})
    out = asyncio.run(make_readdir(make_driver(store))(accessor, spec("/"), 3))
    assert [row.name for row in out.entries] == ["a", "b", "c"]


def test_a_cut_listing_stops_at_a_kept_directorys_next_row(accessor):
    store = FakeStore(
        {k: b"x" for k in ["a", "c"] + [f"b/{i}" for i in range(9)]}
    )
    pulled: list[str] = []
    driver = make_driver(store)

    async def counted(conn, pfx):
        async for child in driver.list_children(conn, pfx):
            pulled.append(child.key)
            yield child

    readdir = make_readdir(replace(driver, list_children=counted))
    out = asyncio.run(readdir(accessor, spec("/"), 2))
    assert [row.name for row in out.entries] == ["a", "b"]
    assert pulled == ["a", "b", "b"]


def test_a_listing_that_skips_a_name_past_its_limit_is_partial(accessor):
    store = FakeStore({k: b"x" for k in ("a", "b", "b.conf")})
    out = asyncio.run(make_readdir(make_driver(store))(accessor, spec("/"), 2))
    assert isinstance(out, DirListing) and out.partial
    assert [row.name for row in out.entries] == ["a", "b"]


def test_a_cut_listing_reads_on_until_a_kept_file_proves_a_directory(
    accessor,
):
    store = FakeStore({k: b"x" for k in ("a", "b", "b/x", "c")})
    out = asyncio.run(make_readdir(make_driver(store))(accessor, spec("/"), 2))
    assert isinstance(out, DirListing) and out.partial
    assert [(row.name, row.type) for row in out.entries] == [
        ("a", FileType.FILE),
        ("b", FileType.DIRECTORY),
    ]


def test_tree_answers_none_past_a_walks_limit(accessor):
    store = FakeStore({f"dir/f{i}.txt": b"x" for i in range(5)})
    tree = make_read_tree(make_driver(store))
    assert asyncio.run(tree(accessor, spec("/dir"), 3)) is None
    assert len(asyncio.run(tree(accessor, spec("/dir"), 5))) == 6


async def _walked(walk, accessor, path):
    out = []
    async for batch in walk(accessor, spec(path)):
        out.extend(batch)
    return out


def test_walk_hands_on_entries_in_a_walks_order(accessor):
    names = ["a.txt", "a/b", "a-b/c", "a b", "dir/sub/f.txt", "dir.txt", "z"]
    store = FakeStore({name: b"x" for name in names})
    found = asyncio.run(
        _walked(make_walk_tree(make_driver(store)), accessor, "/")
    )
    *rows, (own, root) = found
    assert (own, root.type) == ("", FileType.DIRECTORY)
    rels = [rel for rel, _ in rows]
    assert rels == [
        "a",
        "a/b",
        "a b",
        "a-b",
        "a-b/c",
        "a.txt",
        "dir",
        "dir/sub",
        "dir/sub/f.txt",
        "dir.txt",
        "z",
    ]
    assert rels == sorted(rels, key=walk_key)
    kinds = {rel: row.type for rel, row in found}
    assert kinds["a"] == kinds["dir/sub"] == FileType.DIRECTORY
    assert kinds["a.txt"] == FileType.FILE
    assert dict(found)["dir/sub/f.txt"].size == 1


def test_walk_vouches_for_a_marker_only_directory(accessor):
    store = FakeStore({"dir/": b""})
    found = asyncio.run(
        _walked(make_walk_tree(make_driver(store)), accessor, "/dir")
    )
    assert [(rel, row.name, row.type) for rel, row in found] == [
        ("", "dir", FileType.DIRECTORY)
    ]


def test_walk_of_a_missing_directory_names_nothing(accessor):
    store = FakeStore({"other/a": b"x"})
    found = asyncio.run(
        _walked(make_walk_tree(make_driver(store)), accessor, "/dir")
    )
    assert found == []


def test_walk_lists_a_name_that_is_a_key_and_a_prefix_as_a_directory(
    accessor,
):
    store = FakeStore({"dir/a": b"f", "dir/a/b.txt": b"x", "dir/c": b"y"})
    found = asyncio.run(
        _walked(make_walk_tree(make_driver(store)), accessor, "/dir")
    )
    assert [(rel, row.type) for rel, row in found] == [
        ("a", FileType.DIRECTORY),
        ("a/b.txt", FileType.FILE),
        ("c", FileType.FILE),
    ]


def test_walk_lists_a_spaced_file_its_prefix_made_a_directory(accessor):
    store = FakeStore({"a b": b"f", "a b/c": b"x", "a b.txt": b"y"})
    found = asyncio.run(
        _walked(make_walk_tree(make_driver(store)), accessor, "/")
    )
    assert [(rel, row.type) for rel, row in found] == [
        ("a b", FileType.DIRECTORY),
        ("a b/c", FileType.FILE),
        ("a b.txt", FileType.FILE),
    ]


# A key with an empty segment names no entry, but the segments before it
# are the directories a readdir lists, a file of that name included.
@pytest.mark.parametrize(
    ("objects", "rows"),
    [
        (
            {"dir/empty/": b"", "dir/x.txt": b"x", "dir/a//b.txt": b"y"},
            [
                ("a", FileType.DIRECTORY),
                ("empty", FileType.DIRECTORY),
                ("x.txt", FileType.FILE),
            ],
        ),
        ({"dir/a": b"f", "dir/a//b.txt": b"y"}, [("a", FileType.DIRECTORY)]),
        (
            {"dir/a/b//c.txt": b"y", "dir/a/z.txt": b"z"},
            [
                ("a", FileType.DIRECTORY),
                ("a/b", FileType.DIRECTORY),
                ("a/z.txt", FileType.FILE),
            ],
        ),
    ],
    ids=["marker", "file", "nested"],
)
def test_walk_names_the_directories_above_an_empty_segment(
    accessor, objects, rows
):
    store = FakeStore(objects)
    found = asyncio.run(
        _walked(make_walk_tree(make_driver(store)), accessor, "/dir")
    )
    assert [(rel, row.type) for rel, row in found] == rows


@pytest.mark.asyncio
@pytest.mark.parametrize("folder", ["a", "a!0"])
async def test_later_prefix_precedes_a_capped_run(
    accessor: FakeAccessor, folder: str
) -> None:
    keys = ["a!0-0", "a!0-1", "a!0-2", f"{folder}/x"]
    driver = make_driver(FakeStore({f"d/{k}": b"" for k in keys}))
    walk = make_walk_tree(driver)
    with pytest.raises(OperationNotSupportedError):
        await anext(walk(accessor, spec("/d"), 2))
    listed = await make_readdir(driver)(accessor, spec("/d"), 2)
    assert isinstance(listed, DirListing) and listed.partial
    assert [(row.name, row.type) for row in listed.entries] == [
        (folder, FileType.DIRECTORY),
        ("a!0-0", FileType.FILE),
    ]


@pytest.mark.asyncio
async def test_many_late_prefixes_share_one_listing(
    accessor: FakeAccessor,
) -> None:
    stem = "a" + "-" * 1000
    keys = [stem + str(n) for n in range(4)] + [stem[:900] + "/x", "a/x"]
    store = FakeStore({k: b"" for k in keys})
    probe = AsyncMock(side_effect=AssertionError)
    driver = replace(make_driver(store), probe_prefix=probe)
    listed = await make_readdir(driver)(accessor, spec("/"), 3)
    assert isinstance(listed, DirListing) and listed.partial
    assert [(row.name, row.type) for row in listed.entries] == [
        ("a", FileType.DIRECTORY),
        (stem[:900], FileType.DIRECTORY),
        (stem + "0", FileType.FILE),
    ]
    probe.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("present", [False, True])
async def test_denied_child_probe_keeps_the_parent_listing(accessor, present):
    keys = ["a-0", "a-1", "a-2", "b"]
    if present:
        keys.append("a/x")
    store = FakeStore({k: b"" for k in keys})
    store.refused.add("a/")
    listed = await make_readdir(make_driver(store))(accessor, spec("/"), 2)
    assert isinstance(listed, DirListing) and listed.partial
    assert [row.name for row in listed.entries] == (
        ["a", "a-0"] if present else ["a-0", "a-1"]
    )


@pytest.mark.asyncio
async def test_prefix_scan_stops_at_the_first_confirming_row(accessor):
    files = [f"a--{i}" for i in range(4)]
    keys = files + [f"a/x{i}" for i in range(100)]
    driver = make_driver(FakeStore({k: b"" for k in keys}))
    pulled = []

    async def counted(conn, pfx):
        async for child in driver.list_children(conn, pfx):
            pulled.append(child.key)
            yield child

    read = make_readdir(replace(driver, list_children=counted))
    listed = await read(accessor, spec("/"), 3)
    assert isinstance(listed, DirListing) and listed.partial
    assert [row.name for row in listed.entries] == ["a", "a--0", "a--1"]
    assert pulled == [*files, "a"]


@pytest.mark.asyncio
async def test_cutoff_checks_an_unseen_directory(
    accessor: FakeAccessor,
) -> None:
    keys = ["a!0", "a!1", "a.0", "a/z"]
    walk = make_walk_tree(make_driver(FakeStore({k: b"" for k in keys})))
    with pytest.raises(OperationNotSupportedError):
        await anext(walk(accessor, spec("/"), 2))


@pytest.mark.asyncio
async def test_capped_batches_stay_bounded_on_final_settlement(
    accessor: FakeAccessor,
) -> None:
    store = FakeStore({f"a/!{n:04}": b"" for n in range(9999)})
    walk = make_walk_tree(make_driver(store))
    sizes = [len(batch) async for batch in walk(accessor, spec("/"), 10000)]
    assert max(sizes) == 128
    assert sum(sizes) == 10001


def test_walk_bounds_unsettled_keys_without_proving_a_partial_tree(
    accessor: FakeAccessor,
) -> None:
    store = FakeStore({f"many/item-{n:04d}": b"x" for n in range(5)})
    walk = make_walk_tree(make_driver(store))

    found: list[str] = []

    async def read(limit: int) -> None:
        async for batch in walk(accessor, spec("/many"), limit):
            found.extend(key for key, _ in batch)

    with pytest.raises(OperationNotSupportedError):
        asyncio.run(read(4))
    assert found == [f"item-{n:04d}" for n in range(4)]
    found.clear()
    asyncio.run(read(5))
    assert found == [*(f"item-{n:04d}" for n in range(5)), ""]


@pytest.mark.asyncio
async def test_walk_cutoff_does_not_promote_a_possible_directory_to_file(
    accessor: FakeAccessor,
) -> None:
    store = FakeStore({"d/a": b"", "d/a.b": b"", "d/a/x": b""})
    walk = make_walk_tree(make_driver(store))
    with pytest.raises(OperationNotSupportedError):
        await anext(walk(accessor, spec("/d"), 2))


@pytest.mark.parametrize("prefix", ["", ".cache/", "src/.cache/"])
def test_walk_lists_no_further_than_its_reader_reads(accessor, prefix):
    store = FakeStore(
        {f"many/{prefix}f{n:04d}.txt": b"x" for n in range(2000)}
    )
    pulled: list[str] = []
    base = make_driver(store)

    async def list_subtree(conn, pfx):
        async for entry in base.list_subtree(conn, pfx):
            pulled.append(entry.key)
            yield entry

    walk = make_walk_tree(replace(base, list_subtree=list_subtree))

    async def first() -> list[tuple[str, FileStat]]:
        batches = walk(accessor, spec("/many"))
        try:
            return await anext(batches)
        finally:
            await batches.aclose()

    batch = asyncio.run(first())
    assert batch[0][0] == (prefix.split("/")[0] or "f0000.txt")
    assert len(pulled) < 10


# Keys under an empty segment name no entry, but the directory above them
# still takes its place as soon as the listing passes it.
def test_walk_hands_on_a_directory_above_empty_segments_early(accessor):
    store = FakeStore({f"dir/a//f{n:04d}": b"x" for n in range(2000)})
    pulled: list[str] = []
    base = make_driver(store)

    async def list_subtree(conn, pfx):
        async for entry in base.list_subtree(conn, pfx):
            pulled.append(entry.key)
            yield entry

    walk = make_walk_tree(replace(base, list_subtree=list_subtree))

    async def first() -> list[tuple[str, FileStat]]:
        batches = walk(accessor, spec("/dir"))
        try:
            return await anext(batches)
        finally:
            await batches.aclose()

    batch = asyncio.run(first())
    assert [(rel, row.type) for rel, row in batch] == [
        ("a", FileType.DIRECTORY)
    ]
    assert len(pulled) < 10
