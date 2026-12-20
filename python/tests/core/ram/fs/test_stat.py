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

from mirage.accessor.ram import RAMAccessor
from mirage.core.ram.fs.stat import stat
from mirage.types import ContentType, FileType, PathSpec
from mirage.utils.clock import ManualClock, ShiftedClock, run_with_system_clock
from mirage.vfs.ram.store import RAMStore


@pytest.fixture
def store():
    s = RAMStore()

    a = RAMAccessor(s)
    s.files["/hello.txt"] = b"hello world"
    s.dirs.add("/sub")
    s.files["/data.json"] = b'{"key": "value"}'
    s.files["/img.png"] = b"\x89PNG"
    return a


@pytest.fixture
def accessor(store):
    return store


@pytest.mark.asyncio
async def test_stat_root():
    s = RAMStore()

    a = RAMAccessor(s)
    result = await stat(a, PathSpec(vfs_path="", virtual="/", directory="/"))
    assert result.type == FileType.DIRECTORY
    assert result.name == "/"


@pytest.mark.asyncio
async def test_stat_file(accessor):
    result = await stat(
        accessor,
        PathSpec(
            vfs_path="hello.txt", virtual="/hello.txt", directory="/hello.txt"
        ),
    )
    assert result.name == "hello.txt"
    assert result.size == 11
    assert result.content == ContentType.TEXT


@pytest.mark.asyncio
async def test_stat_directory(accessor):
    result = await stat(
        accessor, PathSpec(vfs_path="sub", virtual="/sub", directory="/sub")
    )
    assert result.type == FileType.DIRECTORY
    assert result.name == "sub"
    assert result.size is None


@pytest.mark.asyncio
async def test_stat_not_found(accessor):
    with pytest.raises(FileNotFoundError):
        await stat(
            accessor,
            PathSpec(vfs_path="nope", virtual="/nope", directory="/nope"),
        )


@pytest.mark.asyncio
async def test_stat_json_file(accessor):
    result = await stat(
        accessor,
        PathSpec(
            vfs_path="data.json", virtual="/data.json", directory="/data.json"
        ),
    )
    assert result.content == ContentType.JSON
    assert result.size == 16


@pytest.mark.asyncio
async def test_stat_image_file(accessor):
    result = await stat(
        accessor,
        PathSpec(vfs_path="img.png", virtual="/img.png", directory="/img.png"),
    )
    assert result.content == ContentType.IMAGE_PNG


@pytest.mark.asyncio
async def test_a_dated_folder_leaves_the_stores_own_time_untaken():
    s = RAMStore()
    s.dirs.add("/sub")
    s.modified["/sub"] = "2020-01-02T03:04:05Z"
    a = RAMAccessor(s)
    sub = PathSpec(vfs_path="/sub", virtual="/sub", directory="/sub")
    root = PathSpec(vfs_path="", virtual="/", directory="/")
    first = ShiftedClock(ManualClock(0), 1_000)
    later = ShiftedClock(ManualClock(0), 2_000)
    dated = await run_with_system_clock(first, stat(a, sub))
    undated = await run_with_system_clock(later, stat(a, root))
    assert dated.modified == "2020-01-02T03:04:05Z"
    assert undated.modified == "1970-01-01T00:33:20Z"
