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
import os
import threading

import pytest

from mirage.core.disk.client import DiskState
from mirage.core.disk.fs import rename as rename_module
from mirage.core.disk.fs.rename import rename
from mirage.errors.constants import FS_ERRORS
from mirage.types import PathSpec


def _spec(path: str) -> PathSpec:
    return PathSpec(vfs_path=path.lstrip("/"), virtual=path, directory="/")


@pytest.mark.asyncio
async def test_rename_moves_file(tmp_path):
    (tmp_path / "a.txt").write_bytes(b"A")
    client = DiskState(tmp_path)
    await rename(client, _spec("/a.txt"), _spec("/b.txt"))
    assert not (tmp_path / "a.txt").exists()
    assert (tmp_path / "b.txt").read_bytes() == b"A"


@pytest.mark.asyncio
async def test_a_cancelled_folder_move_is_recorded_as_one(
    tmp_path, monkeypatch
):
    (tmp_path / "d").mkdir()
    entered, release = threading.Event(), threading.Event()
    resolve = rename_module.resolve_inside_sync

    def held(root, spec, path=None):
        entered.set()
        release.wait(5)
        return resolve(root, spec, path)

    rows: list[tuple[str, str]] = []
    monkeypatch.setattr(rename_module, "resolve_inside_sync", held)
    monkeypatch.setattr(
        rename_module, "record", lambda op, path, *_: rows.append((op, path))
    )
    moving = asyncio.create_task(
        rename(DiskState(tmp_path), _spec("/d"), _spec("/e"))
    )
    await asyncio.to_thread(entered.wait, 5)
    moving.cancel()
    await asyncio.sleep(0)
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await moving
    assert (tmp_path / "e").is_dir()
    assert rows == [("rename_prefix", "/d"), ("rename_prefix", "/e")]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("src", "dst", "why", "named"),
    [
        ("/missing", "/b", errno.ENOENT, "/missing"),
        ("/a.txt", "/full", errno.EISDIR, "/full"),
        ("/d", "/a.txt", errno.ENOTDIR, "/a.txt"),
        ("/a.txt", "/full/x/y", errno.ENOTDIR, "/full/x/y"),
        ("/a.txt/y", "/b", errno.ENOTDIR, "/a.txt/y"),
        ("/d", "/full", errno.ENOTEMPTY, "/full"),
    ],
)
async def test_a_refused_move_names_the_path_that_refused_it(
    tmp_path, src, dst, why, named
):
    (tmp_path / "a.txt").write_bytes(b"A")
    (tmp_path / "d").mkdir()
    (tmp_path / "full").mkdir()
    (tmp_path / "full" / "x").write_bytes(b"x")
    with pytest.raises(FS_ERRORS) as caught:
        await rename(DiskState(tmp_path), _spec(src), _spec(dst))
    assert (caught.value.errno, caught.value.filename) == (why, named)


@pytest.mark.asyncio
@pytest.mark.parametrize("why", [errno.EBUSY, errno.EXDEV, errno.EROFS])
async def test_a_move_off_a_mount_point_names_its_source(
    tmp_path, monkeypatch, why
):
    def refuse(src, dst):
        raise OSError(why, os.strerror(why), src, None, dst)

    (tmp_path / "a.txt").write_bytes(b"A")
    monkeypatch.setattr(rename_module.os, "rename", refuse)
    with pytest.raises(FS_ERRORS) as caught:
        await rename(DiskState(tmp_path), _spec("/a.txt"), _spec("/b.txt"))
    assert (caught.value.errno, caught.value.filename) == (why, "/a.txt")
