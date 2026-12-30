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

import pytest

from mirage.core.gdrive.fs.copy import copy
from mirage.core.gdrive.fs.readdir import readdir
from mirage.core.google.errors import GoogleApiError
from mirage.types import FileStat, FileType, PathSpec
from tests.fixtures.handed import call, entry_at

FILE = "/drive/v3/files/:id"
COPY = "/drive/v3/files/:id/copy"
REASON = "insufficientFilePermissions"


def spec(virtual: str) -> PathSpec:
    return PathSpec.from_str_path(virtual)


@pytest.mark.asyncio
async def test_copy_file(google_account):
    await google_account.upload("src.txt", b"data")
    await call(
        copy,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/dst.txt"),
    )
    dst = await google_account.find("dst.txt")
    assert dst is not None
    assert await google_account.content(dst["id"]) == b"data"
    assert await google_account.find("src.txt") is not None


@pytest.mark.asyncio
async def test_a_copy_keeps_the_slashes_in_drive_names(google_account):
    src = await google_account.folder("Q3/Q4")
    await google_account.upload("Lease 7/1.txt", b"data", src)
    await google_account.folder("out")
    client = google_account.drive_client()
    await call(copy, readdir, client, spec("/Q3∕Q4"), dst=spec("/out/Q3∕Q4"))
    await call(
        copy,
        readdir,
        client,
        spec("/Q3∕Q4/Lease 7∕1.txt"),
        dst=spec("/out/Lease 7∕1.txt"),
    )
    names = [item["name"] for item in await google_account.items()]
    assert sorted(names) == [
        "Lease 7/1.txt",
        "Lease 7/1.txt",
        "Lease 7/1.txt",
        "Q3/Q4",
        "Q3/Q4",
        "out",
    ]


@pytest.mark.asyncio
async def test_copy_overwrites_existing_file(google_account):
    await google_account.upload("src.txt", b"new")
    await google_account.upload("dst.txt", b"old")
    await call(
        copy,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/dst.txt"),
    )
    dst = await google_account.find("dst.txt")
    assert dst is not None
    assert await google_account.content(dst["id"]) == b"new"
    assert len(await google_account.items()) == 2


@pytest.mark.asyncio
async def test_copy_file_onto_dir_raises(google_account):
    await google_account.upload("src.txt", b"x")
    await google_account.folder("d")
    with pytest.raises(IsADirectoryError):
        await call(
            copy,
            readdir,
            google_account.drive_client(),
            spec("/src.txt"),
            dst=spec("/d"),
        )


@pytest.mark.asyncio
async def test_copy_tree_creates_missing_dir(google_account):
    src = await google_account.folder("src")
    sub = await google_account.folder("sub", src)
    await google_account.upload("f.txt", b"deep", sub)
    await google_account.upload("top.txt", b"top", src)
    await call(
        copy,
        readdir,
        google_account.drive_client(),
        spec("/src"),
        dst=spec("/dst"),
    )
    assert await google_account.find("dst") is not None
    items = await google_account.items()
    for name in ("sub", "f.txt", "top.txt"):
        copies = [i for i in items if i["name"] == name]
        assert len(copies) == 2
    deep = [i for i in items if i["name"] == "f.txt"]
    assert {await google_account.content(i["id"]) for i in deep} == {b"deep"}


@pytest.mark.asyncio
async def test_copy_tree_merges_existing_dir(google_account):
    src = await google_account.folder("src")
    await google_account.upload("f.txt", b"x", src)
    dst = await google_account.folder("dst")
    await google_account.upload("keep.txt", b"k", dst)
    await call(
        copy,
        readdir,
        google_account.drive_client(),
        spec("/src"),
        dst=spec("/dst"),
    )
    dst_children = [
        i for i in await google_account.items() if dst in i["parents"]
    ]
    assert {i["name"] for i in dst_children} == {"keep.txt", "f.txt"}


@pytest.mark.asyncio
async def test_copy_dir_onto_file_raises(google_account):
    await google_account.folder("src")
    await google_account.upload("f.txt", b"x")
    with pytest.raises(NotADirectoryError):
        await call(
            copy,
            readdir,
            google_account.drive_client(),
            spec("/src"),
            dst=spec("/f.txt"),
        )


@pytest.mark.asyncio
async def test_copy_missing_src_raises(google_account):
    with pytest.raises(FileNotFoundError):
        await call(
            copy,
            readdir,
            google_account.drive_client(),
            spec("/missing.txt"),
            dst=spec("/dst.txt"),
        )


@pytest.mark.asyncio
async def test_copy_refused_keeps_the_destination(google_account):
    await google_account.upload("src.txt", b"new")
    dst_id = await google_account.upload("dst.txt", b"old")
    await google_account.refuse(
        "POST", COPY, 403, "This file cannot be copied by the user.", REASON
    )
    with pytest.raises(PermissionError) as refused:
        await call(
            copy,
            readdir,
            google_account.drive_client(),
            spec("/src.txt"),
            dst=spec("/dst.txt"),
        )
    assert refused.value.filename == spec("/src.txt").virtual
    assert await google_account.content(dst_id) == b"old"
    assert len(await google_account.items()) == 2


@pytest.mark.asyncio
async def test_copy_refused_delete_drops_the_copy(google_account):
    await google_account.upload("src.txt", b"new")
    dst_id = await google_account.upload("dst.txt", b"old")
    await google_account.refuse(
        "DELETE",
        FILE,
        403,
        "The user does not have sufficient permissions for this file.",
        REASON,
        path=f"/drive/v3/files/{dst_id}",
    )
    with pytest.raises(PermissionError) as refused:
        await call(
            copy,
            readdir,
            google_account.drive_client(),
            spec("/src.txt"),
            dst=spec("/dst.txt"),
        )
    assert refused.value.filename == spec("/dst.txt").virtual
    assert await google_account.content(dst_id) == b"old"
    assert len(await google_account.items()) == 2


@pytest.mark.asyncio
async def test_copy_onto_the_same_item_does_nothing(google_account):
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
    await copy(client, spec("/f.txt"), spec("/b/f.txt"), entry, dst_entry=twin)
    assert await google_account.asked("POST", COPY) == []
    assert await google_account.asked("DELETE", FILE) == []
    assert len(await google_account.items()) == 1


@pytest.mark.asyncio
async def test_copy_leaves_a_destination_another_client_renamed(
    google_account,
):
    # The file is renamed away while the copy lands: it no longer holds the
    # destination, and Drive deletes by id wherever an item went, so the
    # copy takes the name and that file is left as it is.
    await google_account.upload("src.txt", b"new")
    dst_id = await google_account.upload("dst.txt", b"old")
    await google_account.run.before_next(
        [("POST", COPY)], lambda: google_account.patch(dst_id, name="kept.txt")
    )
    await call(
        copy,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/dst.txt"),
    )
    names = sorted(item["name"] for item in await google_account.items())
    assert names == ["dst.txt", "kept.txt", "src.txt"]
    assert await google_account.content(dst_id) == b"old"


@pytest.mark.asyncio
async def test_copy_whose_delete_went_through_keeps_the_copy(google_account):
    # The delete lands, but its answer is an error (a relay's 502, say):
    # the file it named is gone, so dropping the copy would leave nothing.
    await google_account.upload("src.txt", b"new")
    dst_id = await google_account.upload("dst.txt", b"old")
    await google_account.run.before_next(
        [("DELETE", FILE)], lambda: google_account.delete(dst_id), status=502
    )
    await call(
        copy,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/dst.txt"),
    )
    items = await google_account.items()
    assert sorted(item["name"] for item in items) == ["dst.txt", "src.txt"]
    (made,) = (item for item in items if item["name"] == "dst.txt")
    assert await google_account.content(made["id"]) == b"new"


@pytest.mark.asyncio
async def test_copy_whose_landing_went_through_is_finished(google_account):
    # The copy lands beside the destination, but its answer is a relay's
    # 502: it is found there by its md5, and the file it replaces is
    # deleted, so one copy holds the name.
    src_id = await google_account.upload("src.txt", b"new")
    await google_account.upload("dst.txt", b"old")
    await google_account.run.before_next(
        [("POST", COPY)],
        lambda: google_account.run.call(
            "POST", f"/drive/v3/files/{src_id}/copy", json={"name": "dst.txt"}
        ),
        status=502,
    )
    await call(
        copy,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/dst.txt"),
    )
    items = await google_account.items()
    assert sorted(item["name"] for item in items) == ["dst.txt", "src.txt"]
    (made,) = (item for item in items if item["name"] == "dst.txt")
    assert await google_account.content(made["id"]) == b"new"


@pytest.mark.asyncio
async def test_copy_leaves_a_destination_respelled_meanwhile(google_account):
    # Both spellings list as one path, yet the file was renamed.
    await google_account.upload("src.txt", b"new")
    dst_id = await google_account.upload("a∕b.txt", b"old")
    await google_account.run.before_next(
        [("POST", COPY)], lambda: google_account.patch(dst_id, name="a/b.txt")
    )
    await call(
        copy,
        readdir,
        google_account.drive_client(),
        spec("/src.txt"),
        dst=spec("/a∕b.txt"),
    )
    assert await google_account.content(dst_id) == b"old"


@pytest.mark.asyncio
async def test_a_failed_copy_is_not_found_in_its_own_source(google_account):
    # The older of two files that list as one path is copied onto the newer,
    # and no copy lands: the source holds the name and md5 looked for.
    src_id = await google_account.upload("a/b.txt", b"source")
    await google_account.patch(src_id, modifiedTime="2020-01-01T00:00:00.000Z")
    dst_id = await google_account.upload("a∕b.txt", b"old")
    await google_account.refuse("POST", COPY, 502, "Bad Gateway", "relay")
    with pytest.raises(GoogleApiError):
        await call(
            copy,
            readdir,
            google_account.drive_client(),
            spec(f"/a∕b__{src_id}.txt"),
            dst=spec("/a∕b.txt"),
        )
    assert await google_account.content(src_id) == b"source"
    assert await google_account.content(dst_id) == b"old"


@pytest.mark.asyncio
@pytest.mark.parametrize("landed", [False, True])
async def test_a_copy_is_not_mistaken_for_a_file_already_there(
    google_account, landed
):
    # An older file shares the destination's name and the source's bytes,
    # so md5 alone cannot tell it from the copy whose answer was lost.
    src_id = await google_account.upload("src.txt", b"new")
    twin_id = await google_account.upload("dst.txt", b"new")
    await google_account.patch(
        twin_id, modifiedTime="2020-01-01T00:00:00.000Z"
    )
    dst_id = await google_account.upload("dst.txt", b"old")
    client = google_account.drive_client()
    copying = (copy, readdir, client, spec("/src.txt"))
    if landed:
        await google_account.run.before_next(
            [("POST", COPY)],
            lambda: google_account.run.call(
                "POST",
                f"/drive/v3/files/{src_id}/copy",
                json={"name": "dst.txt"},
            ),
            status=502,
        )
        made = await call(*copying, dst=spec("/dst.txt"))
        ids = {item["id"] for item in await google_account.items()}
        assert made.extra["file_id"] not in {src_id, twin_id, dst_id}
        assert ids == {src_id, twin_id, made.extra["file_id"]}
        return
    await google_account.refuse("POST", COPY, 502, "Bad Gateway", "relay")
    with pytest.raises(GoogleApiError):
        await call(*copying, dst=spec("/dst.txt"))
    ids = {item["id"] for item in await google_account.items()}
    assert ids == {src_id, twin_id, dst_id}


@pytest.mark.asyncio
async def test_a_failed_copy_is_not_found_in_a_source_moved_beside_it(
    google_account,
):
    # Another client files the source under the copy's name meanwhile.
    src_folder = await google_account.folder("s")
    dst_folder = await google_account.folder("d")
    src_id = await google_account.upload("f.txt", b"new", src_folder)
    dst_id = await google_account.upload("a∕b.txt", b"old", dst_folder)
    await google_account.run.before_next(
        [("POST", COPY)],
        lambda: google_account.run.call(
            "PATCH",
            f"/drive/v3/files/{src_id}",
            params={"addParents": dst_folder, "removeParents": src_folder},
            json={"name": "a/b.txt"},
        ),
        status=502,
    )
    with pytest.raises(GoogleApiError):
        await call(
            copy,
            readdir,
            google_account.drive_client(),
            spec("/s/f.txt"),
            dst=spec("/d/a∕b.txt"),
        )
    assert (await google_account.item(src_id))["parents"] == [dst_folder]
    assert await google_account.content(dst_id) == b"old"
