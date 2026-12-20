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
import os
import threading

import pytest

from mirage.accessor.disk import DiskAccessor
from mirage.core.disk.fs import mkdir as mkdir_module
from mirage.core.disk.fs.mkdir import mkdir
from mirage.types import PathSpec


def spec(virtual: str) -> PathSpec:
    return PathSpec(
        vfs_path=virtual.lstrip("/"), virtual=virtual, directory=virtual
    )


@pytest.mark.asyncio
async def test_a_cancelled_mkdir_p_still_records_what_it_made(
    tmp_path, monkeypatch
):
    entered, release = threading.Event(), threading.Event()
    resolve = mkdir_module.resolve_inside_sync

    def held(root, path_spec, path=None):
        entered.set()
        release.wait(5)
        return resolve(root, path_spec, path)

    rows: list[str] = []
    monkeypatch.setattr(mkdir_module, "resolve_inside_sync", held)
    monkeypatch.setattr(
        mkdir_module, "record", lambda op, path, *_: rows.append(path)
    )
    making = asyncio.create_task(
        mkdir(DiskAccessor(tmp_path), spec("/a/b"), parents=True)
    )
    await asyncio.to_thread(entered.wait, 5)
    making.cancel()
    await asyncio.sleep(0)
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await making
    assert (tmp_path / "a" / "b").is_dir()
    assert rows == ["/a/b"]


@pytest.mark.asyncio
async def test_mkdir_creates_a_directory(tmp_path):
    accessor = DiskAccessor(tmp_path)
    await mkdir(accessor, spec("/d"))
    assert (tmp_path / "d").is_dir()


@pytest.mark.asyncio
async def test_mkdir_refuses_an_existing_directory(tmp_path):
    accessor = DiskAccessor(tmp_path)
    await mkdir(accessor, spec("/d"))
    # Only -p is idempotent; plain mkdir refuses an existing target (GNU).
    with pytest.raises(FileExistsError):
        await mkdir(accessor, spec("/d"))
    await mkdir(accessor, spec("/d"), parents=True)


@pytest.mark.asyncio
async def test_mkdir_refuses_an_existing_file(tmp_path):
    (tmp_path / "a.txt").write_bytes(b"hi")
    accessor = DiskAccessor(tmp_path)
    with pytest.raises(FileExistsError):
        await mkdir(accessor, spec("/a.txt"))
    assert (tmp_path / "a.txt").read_bytes() == b"hi"


@pytest.mark.asyncio
async def test_mkdir_p_across_a_file_names_the_component(tmp_path):
    (tmp_path / "a.txt").write_bytes(b"hi")
    accessor = DiskAccessor(tmp_path)
    with pytest.raises(NotADirectoryError) as excinfo:
        await mkdir(accessor, spec("/a.txt/sub"), parents=True)
    # The kernel names the whole path; GNU names the component it tripped
    # on, and the host root never appears.
    assert excinfo.value.filename == "/a.txt"
    assert str(tmp_path) not in str(excinfo.value)
    assert (tmp_path / "a.txt").read_bytes() == b"hi"


@pytest.mark.asyncio
async def test_mkdir_p_onto_a_file_target_is_eexist(tmp_path):
    (tmp_path / "a.txt").write_bytes(b"hi")
    accessor = DiskAccessor(tmp_path)
    with pytest.raises(FileExistsError) as excinfo:
        await mkdir(accessor, spec("/a.txt"), parents=True)
    assert str(tmp_path) not in str(excinfo.value)


@pytest.mark.asyncio
async def test_mkdir_p_builds_the_chain(tmp_path):
    accessor = DiskAccessor(tmp_path)
    await mkdir(accessor, spec("/a/b/c"), parents=True)
    assert (tmp_path / "a" / "b" / "c").is_dir()


@pytest.mark.asyncio
async def test_mkdir_missing_parent_reports_the_virtual_path(tmp_path):
    accessor = DiskAccessor(tmp_path)
    with pytest.raises(FileNotFoundError) as excinfo:
        await mkdir(accessor, spec("/nodir/sub"))
    assert str(tmp_path) not in str(excinfo.value)


@pytest.mark.skipif(
    os.geteuid() == 0, reason="root ignores the permission bits under test"
)
@pytest.mark.asyncio
async def test_mkdir_p_names_the_parent_it_could_not_make(tmp_path):
    # GNU mkdir -p quotes the component it could not create, not the
    # operand: `cannot create directory 'd/e'`.
    (tmp_path / "d").mkdir()
    (tmp_path / "d").chmod(0o555)
    operand = PathSpec(
        vfs_path="d/e/f", virtual="/data/d/e/f", directory="/data/d/e"
    )
    try:
        with pytest.raises(PermissionError) as caught:
            await mkdir(DiskAccessor(tmp_path), operand, parents=True)
    finally:
        (tmp_path / "d").chmod(0o755)
    assert caught.value.filename == "/data/d/e"
