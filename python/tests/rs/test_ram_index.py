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

from mirage.rs.ram_index import RAW, RAMIndex, Stored
from mirage.types import FileStat, FileType


def _row(name: str, kind: FileType = FileType.FILE) -> FileStat:
    return FileStat(name=name, type=kind)


def _store() -> tuple[RAMIndex, dict[str, FileStat]]:
    rows = {
        "d": _row("d", FileType.DIRECTORY),
        "f": _row("f"),
        "n": _row("n", FileType.DIRECTORY),
    }
    store = RAMIndex(60, FileType.DIRECTORY)
    store.set_dir(
        "/m", list(rows.items()), None, False, True, (), None, None, 0.0
    )
    return store, rows


def test_a_row_comes_back_as_the_object_the_host_kept():
    store, rows = _store()
    assert store.get("/m/f") is rows["f"]
    assert store.stored_stat("/m/f", *RAW, [], 1.0) == (Stored.ROW, rows["f"])
    assert store.stored_stat("/m/zz", *RAW, [], 1.0) == (Stored.ABSENT, None)
    assert store.stored_stat("/m/f", *RAW, [], 61.0) == (Stored.PASS, None)


def test_lone_surrogates_key_a_row_whole():
    store = RAMIndex(60, FileType.DIRECTORY)
    name = "\ud800-\udcff-😀"
    row = _row(name)
    store.set_dir("/d", [(name, row)], None, False, True, (), None, None, 0.0)
    assert store.list_dir("/d", None, 1.0, 0)[1] == [f"/d/{name}"]
    assert store.get(f"/d/{name}") is row
    assert store.stored_tree("/d", *RAW, [], 1.0) == (Stored.ROW, {name: row})
    assert not store.invalidate_missing([f"/d/{name}"], 1.0)
    assert store.invalidate_missing([f"/d/{name}", "/d/other"], 1.0)
    assert store.stored_tree("/d", *RAW, [], 1.0) == (Stored.PASS, None)


def test_a_mount_owns_nothing_below_a_nested_mount_nor_once_retired():
    store, rows = _store()
    nested = ("/m/n",)
    listing = store.stored_listing(
        "/m", False, "/m", True, nested, False, False, 0, [], 1.0
    )
    assert listing == (Stored.ROW, ["/m/d", "/m/f"])
    gone = store.stored_stat("/m/f", "/m", False, (), False, False, 0, [], 1.0)
    assert gone == (Stored.PASS, None)


def test_a_gated_listing_asks_then_serves_or_refuses():
    store, rows = _store()
    terms = ("/m", True, (), False, True, 0)
    tag, (folder, version, stamp) = store.stored_stat("/m/f", *terms, [], 1.0)
    assert (tag, folder, version) == (Stored.ASK, "/m", None)
    served = store.stored_stat("/m/f", *terms, [("/m", stamp, True)], 1.0)
    assert served == (Stored.ROW, rows["f"])
    refused = store.stored_stat("/m/f", *terms, [("/m", stamp, False)], 1.0)
    assert refused == (Stored.PASS, None)


def test_a_verdict_lapses_once_its_listing_is_replaced():
    store, rows = _store()
    terms = ("/m", True, (), False, True, 0)
    _, (_, _, stamp) = store.stored_stat("/m/f", *terms, [], 1.0)
    store.set_dir(
        "/m", [("f", rows["f"])], None, False, True, (), None, None, 1.0
    )
    tag, (_, _, fresh) = store.stored_stat(
        "/m/f", *terms, [("/m", stamp, True)], 1.0
    )
    assert (tag, fresh != stamp) == (Stored.ASK, True)


def test_a_tree_reads_rows_by_their_path_below_it():
    store, rows = _store()
    assert store.stored_tree("/m", *RAW, [], 1.0) == (Stored.PASS, None)
    store.set_dir("/m/d", [], None, False, True, (), None, None, 0.0)
    store.set_dir("/m/n", [], None, False, True, (), None, None, 0.0)
    tag, tree = store.stored_tree("/m", *RAW, [], 1.0)
    assert tag == Stored.ROW
    assert tree == {"d": rows["d"], "f": rows["f"], "n": rows["n"]}


def test_a_relist_names_the_gone_and_a_retired_token_writes_nothing():
    store, rows = _store()
    token = str(store.refill_token())
    gone = store.set_dir(
        "/m", [("f", rows["f"])], None, False, True, (), None, None, 1.0
    )
    assert gone == [("/m/d", True), ("/m/n", True)]
    assert store.invalidate_missing(["/m/new"], 1.0)
    stale = store.set_dir("/m", [], None, False, True, (), None, token, 1.0)
    assert stale is None


def test_an_outdated_listing_serves_only_who_was_there_before():
    store, rows = _store()
    token = str(store.refill_token())
    since = store.outdate()
    after = (None, True, (), False, False, since)
    assert store.stored_listing("/m", False, *RAW, [], 1.0)[0] == Stored.ROW
    assert store.stored_listing("/m", False, *after, [], 1.0) == (
        Stored.PASS,
        None,
    )
    assert store.stored_stat("/m/f", *RAW, [], 1.0) == (Stored.ROW, rows["f"])
    assert store.stored_stat("/m/f", *after, [], 1.0) == (Stored.PASS, None)
    assert store.stored_tree("/m", *after, [], 1.0, 9, True) == (
        Stored.PASS,
        None,
    )
    assert store.list_dir("/m", None, 1.0, 0)[0] == 2
    assert store.list_dir("/m", None, 1.0, since)[0] == 1
    # A fetch that was in flight lands as one from before.
    store.set_dir(
        "/e", [("x", rows["f"])], None, False, True, (), None, token, 1.0
    )
    assert store.stored_stat("/e/x", *RAW, [], 1.0) == (Stored.ROW, rows["f"])
    assert store.stored_stat("/e/x", *after, [], 1.0) == (Stored.PASS, None)
    store.add_entry("/m/new", rows["f"], None, 1.0, since)
    assert store.stored_stat("/m/new", *after, [], 1.0) == (
        Stored.ROW,
        rows["f"],
    )
