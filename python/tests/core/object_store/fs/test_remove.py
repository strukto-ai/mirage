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
from dataclasses import replace

import pytest

from mirage.core.object_store.fs.remove import (
    make_remove_prefix,
    make_rmdir,
    make_unlink,
)
from mirage.observe.context import RecordingScope
from tests.core.object_store.conftest import (
    FakeStore,
    make_driver,
    spec,
)


def test_unlink_deletes_the_object(accessor):
    # Deleting the last key under a/b makes /a/b and /a disappear as
    # implied prefixes; the stale-ancestor eviction is the pinned fix.
    store = FakeStore({"a/b/c.txt": b"hi"})
    asyncio.run(make_unlink(make_driver(store))(accessor, spec("/a/b/c.txt")))
    assert store.objects == {}


def test_remove_prefix_deletes_the_subtree(accessor):
    store = FakeStore({"a/b/c.txt": b"hi", "a/b/d/e.txt": b"x"})
    asyncio.run(make_remove_prefix(make_driver(store))(accessor, spec("/a/b")))
    assert store.objects == {}
    # A subtree evict, not an unlink: every key below /a/b went with it,
    # and each one was cached under its own key.


@pytest.mark.parametrize(
    "late, refused",
    [("a/b/late.txt", True), ("a/b/d/late.txt", True), ("a/b/", False)],
    ids=["file", "nested", "marker"],
)
def test_remove_prefix_refuses_a_child_that_arrived_during_the_walk(
    accessor, late, refused
):
    # The walk lists once, so a key written after it stays, and the
    # removal is ENOTEMPTY as GNU rm's last rmdir is; a directory made
    # again is a later mkdir, not a child the walk missed.
    store = FakeStore({"a/b/": b"", "a/b/c.txt": b"hi"})
    driver = make_driver(store)

    async def racing_delete(conn, pfx):
        await driver.delete_prefix(conn, pfx)
        conn.objects[late] = b""

    remove = make_remove_prefix(replace(driver, delete_prefix=racing_delete))
    if refused:
        with pytest.raises(OSError) as exc:
            asyncio.run(remove(accessor, spec("/a/b")))
        assert exc.value.errno == errno.ENOTEMPTY
    else:
        asyncio.run(remove(accessor, spec("/a/b")))
    assert store.objects == {late: b""}


def test_rmdir_refuses_a_nonempty_prefix_and_keeps_every_key(accessor):
    """rmdir is not make_remove_prefix.

    On a keyed store an empty directory is its marker object, so a prefix
    delete removes an empty directory correctly and a non-empty one
    recursively -- which is ``rm -r``. The two slots shared one function,
    so every caller that does not pre-check emptiness itself (FUSE,
    ``ws.vfs``, the sandbox runtimes) destroyed the subtree.
    """
    store = FakeStore({"a/b/": b"", "a/b/c.txt": b"hi", "a/b/d/e.txt": b"x"})
    with pytest.raises(OSError) as excinfo:
        asyncio.run(make_rmdir(make_driver(store))(accessor, spec("/a/b")))
    assert excinfo.value.errno == errno.ENOTEMPTY
    assert store.objects == {
        "a/b/": b"",
        "a/b/c.txt": b"hi",
        "a/b/d/e.txt": b"x",
    }


def test_rmdir_refuses_a_prefix_whose_only_child_is_a_subdirectory(accessor):
    store = FakeStore({"a/b/": b"", "a/b/d/": b""})
    with pytest.raises(OSError) as excinfo:
        asyncio.run(make_rmdir(make_driver(store))(accessor, spec("/a/b")))
    assert excinfo.value.errno == errno.ENOTEMPTY
    assert store.objects == {"a/b/": b"", "a/b/d/": b""}


def test_rmdir_removes_the_marker_of_an_empty_prefix(accessor):
    store = FakeStore({"a/b/": b"", "keep.txt": b"k"})
    asyncio.run(make_rmdir(make_driver(store))(accessor, spec("/a/b")))
    assert store.objects == {"keep.txt": b"k"}


def test_rmdir_reports_enoent_for_a_prefix_holding_no_key(accessor):
    store = FakeStore({"keep.txt": b"k"})
    with pytest.raises(FileNotFoundError):
        asyncio.run(make_rmdir(make_driver(store))(accessor, spec("/a/b")))
    assert store.objects == {"keep.txt": b"k"}


def test_rmdir_on_a_populated_mount_root_destroys_nothing(accessor):
    """The whole-store case, which the shared prefix delete got wrong.

    A mount root resolves to the bare key prefix, so ``make_remove_prefix``
    in this slot emptied the entire store. ``MountRootPolicy`` refuses a
    mount root as an operand with EBUSY, but only on the command path;
    FUSE and ``ws.vfs`` reach the op. The root is also the one path that
    cannot report ENOENT -- it exists because it is mounted -- so the
    empty case below is a no-op rather than a refusal.
    """
    store = FakeStore({"a.txt": b"x", "d/f.txt": b"y"})
    with pytest.raises(OSError) as excinfo:
        asyncio.run(make_rmdir(make_driver(store))(accessor, spec("/")))
    assert excinfo.value.errno == errno.ENOTEMPTY
    assert store.objects == {"a.txt": b"x", "d/f.txt": b"y"}


def test_rmdir_on_an_empty_mount_root_is_a_no_op(accessor):
    store = FakeStore({})
    asyncio.run(make_rmdir(make_driver(store))(accessor, spec("/")))
    assert store.objects == {}


def test_rmdir_refuses_a_child_that_arrived_after_the_probe(accessor):
    """The delete is the marker, not the prefix, and a late child refuses it.

    A concurrent writer can create a child between the emptiness listing
    and the delete, and a prefix delete would take that child down with
    it -- the subtree loss this function exists to stop, in a smaller
    window. So rmdir deletes only the one key that spells "empty
    directory", then looks again: the child still holds the directory,
    so rmdir(2) is ENOTEMPTY and the marker goes back.
    """
    store = FakeStore({"a/b/": b""})
    driver = make_driver(store)

    async def racing_children(conn, pfx):
        async for child in driver.list_children(conn, pfx):
            yield child
        conn.objects["a/b/late.txt"] = b"new"

    rmdir = make_rmdir(replace(driver, list_children=racing_children))
    with pytest.raises(OSError) as refused:
        asyncio.run(rmdir(accessor, spec("/a/b")))
    assert refused.value.errno == errno.ENOTEMPTY
    assert store.objects == {"a/b/": b"", "a/b/late.txt": b"new"}
    assert store.deletes == ["a/b/"]


# ── the retraction records snapshot capture reads ────────────────────────


def _recorded(coro):
    scope = RecordingScope()
    try:
        asyncio.run(coro)
    finally:
        scope.close()
    return [(r.op, r.path) for r in scope.records]


def test_unlink_refuses_a_missing_name_and_a_directory(accessor):
    # unlink(2) answers ENOENT and EISDIR; a store's delete is silent for
    # both, so the op stats first and deletes nothing it refuses.
    store = FakeStore({"a/b/c.txt": b"hi"})
    with pytest.raises(FileNotFoundError):
        asyncio.run(
            make_unlink(make_driver(store))(accessor, spec("/a/nope.txt"))
        )
    with pytest.raises(IsADirectoryError):
        asyncio.run(make_unlink(make_driver(store))(accessor, spec("/a/b")))
    assert store.deletes == []


def test_unlink_records_a_retraction(accessor):
    store = FakeStore({"a/b.txt": b"x"})
    assert _recorded(
        make_unlink(make_driver(store))(accessor, spec("/a/b.txt"))
    ) == [("unlink", "/mnt/a/b.txt")]


def test_remove_prefix_records_a_retraction(accessor):
    store = FakeStore({"a/b.txt": b"x"})
    assert _recorded(
        make_remove_prefix(make_driver(store))(accessor, spec("/a"))
    ) == [("rm_r", "/mnt/a")]


def test_rmdir_records_a_retraction_when_it_deletes_the_marker(accessor):
    store = FakeStore({"a/": b""})
    assert _recorded(make_rmdir(make_driver(store))(accessor, spec("/a"))) == [
        ("rmdir", "/mnt/a")
    ]


def test_rmdir_on_a_keyless_root_records_nothing(accessor):
    """It deletes nothing and raises nothing, so a record there would
    retract a pin for an object no one touched."""
    assert (
        _recorded(make_rmdir(make_driver(FakeStore()))(accessor, spec("/")))
        == []
    )


def test_unlink_records_even_when_the_delete_raises(accessor):
    """A delete that fails part-way has already removed keys, so the pin
    must go regardless -- an over-drop costs a refetch, a surviving pin
    fails the next snapshot load."""

    async def run():
        driver = replace(
            make_driver(FakeStore({"a/b.txt": b"b"})), delete_file=_boom
        )
        with pytest.raises(RuntimeError):
            await make_unlink(driver)(accessor, spec("/a/b.txt"))

    assert _recorded(run()) == [("unlink", "/mnt/a/b.txt")]


async def _boom(conn: FakeStore, key: str) -> None:
    raise RuntimeError("store on fire")
