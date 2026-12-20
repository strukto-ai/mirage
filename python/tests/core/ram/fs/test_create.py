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
from mirage.core.ram.fs.create import create
from mirage.observe.context import RecordingScope
from mirage.types import PathSpec
from mirage.vfs.ram.store import RAMStore
from tests.fixtures.ram_capacity import capped, ram_path, table_bytes


@pytest.mark.asyncio
async def test_create():
    s = RAMStore()

    a = RAMAccessor(s)
    await create(a, PathSpec.from_str_path("/new.txt"))
    assert s.files["/new.txt"] == b""
    assert "/new.txt" in s.modified


@pytest.mark.asyncio
async def test_create_overwrites_existing():
    s = RAMStore()

    a = RAMAccessor(s)
    s.files["/existing.txt"] = b"old data"
    await create(a, PathSpec.from_str_path("/existing.txt"))
    assert s.files["/existing.txt"] == b""


@pytest.mark.asyncio
async def test_create_normalizes_path():
    s = RAMStore()

    a = RAMAccessor(s)
    await create(a, PathSpec.from_str_path("file.txt"))
    assert "/file.txt" in s.files


@pytest.mark.asyncio
async def test_create_records_its_own_op():
    # A guest creating a file must land in the op log as 'create', not
    # as a zero-byte 'write' (the TS core's old shape) and not as
    # nothing at all (this core's old shape): anything keyed on op
    # names — policy, snapshots, integ truth — reads the same world in
    # both languages.
    s = RAMStore()
    a = RAMAccessor(s)
    scope = RecordingScope()
    await create(a, PathSpec.from_str_path("/new.txt"))
    scope.close()
    assert [r.op for r in scope.records] == ["create"]
    assert scope.records[0].bytes == 0
    assert scope.records[0].source == "ram"


@pytest.mark.asyncio
async def test_create_into_missing_parent_leaves_no_orphan():
    s = RAMStore()

    a = RAMAccessor(s)
    with pytest.raises(FileNotFoundError):
        await create(a, PathSpec.from_str_path("/missing/f.txt"))
    assert "/missing/f.txt" not in s.files


@pytest.mark.asyncio
async def test_create_under_a_missing_grandparent_is_not_found():
    s = RAMStore()

    a = RAMAccessor(s)
    with pytest.raises(FileNotFoundError):
        await create(a, PathSpec.from_str_path("/missing/sub/f.txt"))
    assert "/missing/sub/f.txt" not in s.files


@pytest.mark.asyncio
async def test_create_under_a_plain_file_is_not_a_directory():
    s = RAMStore()
    s.files["/plain"] = b"x"

    a = RAMAccessor(s)
    with pytest.raises(NotADirectoryError):
        await create(a, PathSpec.from_str_path("/plain/f.txt"))
    assert "/plain/f.txt" not in s.files


@pytest.mark.asyncio
async def test_create_deep_under_a_plain_file_is_not_a_directory():
    s = RAMStore()
    s.files["/plain"] = b"x"

    a = RAMAccessor(s)
    with pytest.raises(NotADirectoryError):
        await create(a, PathSpec.from_str_path("/plain/sub/f.txt"))


@pytest.mark.asyncio
async def test_create_into_an_existing_dir_is_allowed():
    s = RAMStore()
    s.dirs.add("/d")

    a = RAMAccessor(s)
    await create(a, PathSpec.from_str_path("/d/f.txt"))
    assert s.files["/d/f.txt"] == b""


@pytest.mark.asyncio
async def test_a_capped_create_takes_back_the_bytes_it_empties():
    accessor, usage = capped(5, {"/f": b"1234567890"})
    await create(accessor, ram_path("/f"))
    assert usage.used == table_bytes(accessor) == 0
