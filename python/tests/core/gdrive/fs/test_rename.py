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

import errno

import pytest

from mirage.core.gdrive.fs.readdir import readdir
from mirage.core.gdrive.fs.rename import rename
from mirage.types import FileStat, FileType, PathSpec
from tests.fixtures.handed import call, entry_at

DOC_MIME = "application/vnd.google-apps.document"
FILE = "/drive/v3/files/:id"
DENIED = "The user does not have sufficient permissions for this file."
REASON = "insufficientFilePermissions"


def spec(virtual: str) -> PathSpec:
    return PathSpec.from_str_path(virtual)


@pytest.mark.asyncio
async def test_rename_in_place(google_account):
    file_id = await google_account.upload("old.txt", b"x")
    before = await google_account.item(file_id)
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/old.txt"),
        dst=spec("/new.txt"),
    )
    item = await google_account.item(file_id)
    assert item["name"] == "new.txt"
    assert item["parents"] == [(await google_account.item("root"))["id"]]
    # A rename is no change to the file's bytes: its time stays.
    assert item["modifiedTime"] == before["modifiedTime"]


@pytest.mark.asyncio
async def test_rename_moves_between_folders(google_account):
    src_dir = await google_account.folder("a")
    dst_dir = await google_account.folder("b")
    file_id = await google_account.upload("f.txt", b"x", src_dir)
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/a/f.txt"),
        dst=spec("/b/g.txt"),
    )
    item = await google_account.item(file_id)
    assert item["name"] == "g.txt"
    assert item["parents"] == [dst_dir]


@pytest.mark.asyncio
async def test_rename_replaces_existing_file(google_account):
    src_id = await google_account.upload("src.txt", b"new")
    await google_account.upload("dst.txt", b"old")
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/dst.txt"),
    )
    assert await google_account.find("src.txt") is None
    assert (await google_account.item(src_id))["name"] == "dst.txt"
    assert len(await google_account.items()) == 1


@pytest.mark.asyncio
async def test_rename_over_nonempty_dir_raises(google_account):
    await google_account.upload("src.txt", b"x")
    folder = await google_account.folder("d")
    await google_account.upload("f.txt", b"y", folder)
    await google_account.upload("g.txt", b"z", folder)
    await google_account.run.record_requests()
    with pytest.raises(OSError) as exc_info:
        await call(
            rename,
            readdir,
            google_account.drive_client(),
            spec("/src.txt"),
            dst=spec("/d"),
        )
    assert exc_info.value.errno == errno.ENOTEMPTY
    # The conflict probe is bounded, not a full listing: a listing follows
    # every page token, so asking it with a small page size made one
    # request per child to answer a yes/no. Two children, so a probe that
    # walked every page would make two.
    probes = [
        listing
        for listing in await google_account.listings()
        if listing.folders == [folder]
    ]
    assert [listing.page_size for listing in probes] == [1]


@pytest.mark.asyncio
async def test_rename_replaces_empty_dir(google_account):
    src_id = await google_account.upload("src.txt", b"x")
    await google_account.folder("d")
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/d"),
    )
    assert (await google_account.item(src_id))["name"] == "d"
    assert len(await google_account.items()) == 1


@pytest.mark.asyncio
async def test_rename_missing_src_raises(google_account):
    with pytest.raises(FileNotFoundError):
        await call(
            rename,
            readdir,
            google_account.drive_client(),
            spec("/missing.txt"),
            dst=spec("/x.txt"),
        )


@pytest.mark.asyncio
async def test_rename_native_strips_suffix(google_account):
    doc_id = await google_account.create("Report", DOC_MIME)
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/Report.gdoc.json"),
        dst=spec("/Plan.gdoc.json"),
    )
    assert (await google_account.item(doc_id))["name"] == "Plan"


@pytest.mark.asyncio
async def test_rename_refused_keeps_the_destination(google_account):
    src_id = await google_account.upload("src.txt", b"new")
    dst_id = await google_account.upload("dst.txt", b"old")
    await google_account.refuse("PATCH", FILE, 403, DENIED, REASON)
    with pytest.raises(PermissionError):
        await call(
            rename,
            readdir,
            google_account.drive_client(),
            spec("/src.txt"),
            dst=spec("/dst.txt"),
        )
    assert (await google_account.item(src_id))["name"] == "src.txt"
    assert await google_account.content(dst_id) == b"old"


@pytest.mark.asyncio
async def test_rename_refused_delete_moves_the_item_back(google_account):
    folder = await google_account.folder("a")
    src_id = await google_account.upload("src.txt", b"new", folder)
    dst_id = await google_account.upload("dst.txt", b"old")
    before = await google_account.item(src_id)
    await google_account.refuse("DELETE", FILE, 403, DENIED, REASON)
    with pytest.raises(PermissionError):
        await call(
            rename,
            readdir,
            google_account.drive_client(),
            spec("/a/src.txt"),
            dst=spec("/dst.txt"),
        )
    item = await google_account.item(src_id)
    assert item["name"] == "src.txt"
    assert item["parents"] == [folder]
    assert item["modifiedTime"] == before["modifiedTime"]
    assert await google_account.content(dst_id) == b"old"


@pytest.mark.asyncio
async def test_rename_keeps_a_folder_given_a_child_while_moving(
    google_account,
):
    src_id = await google_account.folder("src")
    dst_id = await google_account.folder("d")
    # Another client writes into the folder after the first emptiness
    # probe, while the move is on its way: the probe made just before the
    # delete sees it, so the folder stays and the move is undone.
    await google_account.run.before_next(
        [("PATCH", FILE)],
        lambda: google_account.upload("late.txt", b"x", dst_id),
    )
    with pytest.raises(OSError) as exc_info:
        await call(
            rename,
            readdir,
            google_account.drive_client(),
            spec("/src"),
            dst=spec("/d"),
        )
    assert exc_info.value.errno == errno.ENOTEMPTY
    assert (await google_account.item(src_id))["name"] == "src"
    late = await google_account.find("late.txt")
    assert late is not None and late["parents"] == [dst_id]


@pytest.mark.asyncio
async def test_rename_onto_the_same_item_does_nothing(google_account):
    file_id = await google_account.upload("f.txt", b"data")
    client = google_account.drive_client()
    entry = await entry_at(readdir, client, spec("/f.txt"))
    # Drive lists a legacy item under each of its parents, so another
    # folder's row can name this same id. A row naming no folder is taken
    # as listed, which stands in for that second listing.
    twin = FileStat(
        name="f.txt", type=FileType.FILE, extra={"file_id": file_id}
    )
    await google_account.run.record_requests()
    await rename(
        client,
        spec("/f.txt"),
        spec("/b/f.txt"),
        entry=entry,
        dst_entry=twin,
    )
    assert await google_account.asked("PATCH", FILE) == []
    assert await google_account.asked("DELETE", FILE) == []
    assert await google_account.content(file_id) == b"data"


@pytest.mark.asyncio
async def test_rename_whose_delete_went_through_keeps_the_move(google_account):
    # The delete lands, but its answer is an error: the file it named is
    # gone, so moving the item back would leave nothing at the name.
    src_id = await google_account.upload("src.txt", b"new")
    dst_id = await google_account.upload("dst.txt", b"old")
    await google_account.run.before_next(
        [("DELETE", FILE)], lambda: google_account.delete(dst_id), status=502
    )
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/dst.txt"),
    )
    items = await google_account.items()
    assert [(item["id"], item["name"]) for item in items] == [
        (src_id, "dst.txt")
    ]


@pytest.mark.asyncio
async def test_rename_whose_landing_went_through_is_finished(google_account):
    # The move lands, but its answer is a relay's 502: the item is found
    # under the name by its id, and the file it replaces is deleted.
    src_id = await google_account.upload("src.txt", b"new")
    await google_account.upload("dst.txt", b"old")
    await google_account.run.before_next(
        [("PATCH", FILE)],
        lambda: google_account.patch(src_id, name="dst.txt"),
        status=502,
    )
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/dst.txt"),
    )
    items = await google_account.items()
    assert [(item["id"], item["name"]) for item in items] == [
        (src_id, "dst.txt")
    ]


EARLY = "2020-01-01T00:00:00.000Z"
LATE = "2030-01-01T00:00:00.000Z"


@pytest.mark.asyncio
async def test_rename_onto_an_older_file_of_a_shared_name_replaces_it(
    google_account,
):
    # The older a.txt lists under its id; a move onto that path replaces
    # it, held by the name Drive gives it.
    old = await google_account.upload("a.txt", b"old")
    new = await google_account.upload("a.txt", b"new")
    await google_account.patch(old, modifiedTime=EARLY)
    await google_account.patch(new, modifiedTime=LATE)
    src_id = await google_account.upload("src.txt", b"src")
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec(f"/a__{old}.txt"),
    )
    assert sorted(
        item["id"] for item in await google_account.items()
    ) == sorted([new, src_id])
    assert (await google_account.item(src_id))["name"] == f"a__{old}.txt"


@pytest.mark.asyncio
async def test_rename_undone_gives_an_older_file_its_shared_name_back(
    google_account,
):
    old = await google_account.upload("a.txt", b"old")
    new = await google_account.upload("a.txt", b"new")
    await google_account.patch(old, modifiedTime=EARLY)
    await google_account.patch(new, modifiedTime=LATE)
    await google_account.upload("dst.txt", b"dst")
    await google_account.refuse("DELETE", FILE, 403, DENIED, REASON)
    with pytest.raises(PermissionError):
        await call(
            rename,
            readdir,
            google_account.drive_client(),
            spec(f"/a__{old}.txt"),
            dst=spec("/dst.txt"),
        )
    assert (await google_account.item(old))["name"] == "a.txt"


@pytest.mark.asyncio
async def test_rename_onto_a_shared_name_keeps_the_moved_file_at_the_path(
    google_account,
):
    # Two a.txt from 2020 and 2030; a 2010 file moved onto a.txt replaces
    # the 2030 one, which held the name. Kept at 2010 it would hand a.txt
    # to the 2020 file, so it lands a millisecond past that one.
    older = await google_account.upload("a.txt", b"2020")
    newest = await google_account.upload("a.txt", b"2030")
    await google_account.patch(older, modifiedTime="2020-01-01T00:00:00.000Z")
    await google_account.patch(newest, modifiedTime="2030-01-01T00:00:00.000Z")
    src_id = await google_account.upload("src.txt", b"2010")
    await google_account.patch(src_id, modifiedTime="2010-01-01T00:00:00.000Z")
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/a.txt"),
    )
    rows = {
        row.name: row.extra["file_id"]
        for row in await readdir(google_account.drive_client(), spec("/"))
    }
    assert rows["a.txt"] == src_id
    assert rows[f"a__{older}.txt"] == older
    moved = await google_account.item(src_id)
    assert moved["modifiedTime"] == "2020-01-01T00:00:00.001Z"


@pytest.mark.asyncio
async def test_rename_of_an_older_twin_onto_its_name_keeps_its_time(
    google_account,
):
    # The 2020 a.txt, listed by its id, moved onto the 2030 a.txt: it is
    # the only a.txt left, so it holds the name at its own time.
    older = await google_account.upload("a.txt", b"2020")
    newest = await google_account.upload("a.txt", b"2030")
    await google_account.patch(older, modifiedTime="2020-01-01T00:00:00.000Z")
    await google_account.patch(newest, modifiedTime="2030-01-01T00:00:00.000Z")
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec(f"/a__{older}.txt"),
        dst=spec("/a.txt"),
    )
    rows = {
        row.name: row.extra["file_id"]
        for row in await readdir(google_account.drive_client(), spec("/"))
    }
    assert rows == {"a.txt": older}
    moved = await google_account.item(older)
    assert moved["modifiedTime"] == "2020-01-01T00:00:00.000Z"


@pytest.mark.asyncio
async def test_a_move_keeps_the_slash_in_a_drive_name(google_account):
    folder = await google_account.folder("out")
    file_id = await google_account.upload("Lease 7/1.txt", b"x")
    await call(
        rename,
        readdir,
        google_account.drive_client(),
        spec("/Lease 7∕1.txt"),
        dst=spec("/out/Lease 7∕1.txt"),
    )
    item = await google_account.item(file_id)
    assert item["name"] == "Lease 7/1.txt"
    assert item["parents"] == [folder]


@pytest.mark.asyncio
@pytest.mark.parametrize("twin", [False, True])
@pytest.mark.parametrize("name", ["a/b.txt", "a∕b.txt"])
async def test_a_move_undone_gives_the_drive_name_back(
    google_account, name, twin
):
    src_id = await google_account.upload(name, b"new")
    path = "/a∕b.txt"
    if twin:
        newer = await google_account.upload("a/b.txt", b"newer")
        await google_account.patch(src_id, modifiedTime=EARLY)
        await google_account.patch(newer, modifiedTime=LATE)
        path = f"/a∕b__{src_id}.txt"
    await google_account.upload("dst.txt", b"old")
    await google_account.refuse("DELETE", FILE, 403, DENIED, REASON)
    with pytest.raises(PermissionError):
        await call(
            rename,
            readdir,
            google_account.drive_client(),
            spec(path),
            dst=spec("/dst.txt"),
        )
    assert (await google_account.item(src_id))["name"] == name


@pytest.mark.asyncio
async def test_a_move_onto_a_stand_in_keeps_the_path_from_a_slash(
    google_account,
):
    # The replaced file is named with the stand-in and an older one with a
    # slash: both hold a∕b.txt, so the moved file lands newer than the
    # older one, which would otherwise take the path.
    older = await google_account.upload("a/b.txt", b"2020")
    newest = await google_account.upload("a∕b.txt", b"2030")
    await google_account.patch(older, modifiedTime="2020-01-01T00:00:00.000Z")
    await google_account.patch(newest, modifiedTime="2030-01-01T00:00:00.000Z")
    src_id = await google_account.upload("src.txt", b"2010")
    await google_account.patch(src_id, modifiedTime="2010-01-01T00:00:00.000Z")
    client = google_account.drive_client()
    await call(rename, readdir, client, spec("/src.txt"), dst=spec("/a∕b.txt"))
    found = await entry_at(readdir, client, spec("/a∕b.txt"))
    assert found is not None
    assert found.extra["file_id"] == src_id
