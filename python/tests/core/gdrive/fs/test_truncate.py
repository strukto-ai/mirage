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

from mirage.core.gdrive.fs.readdir import readdir
from mirage.core.gdrive.fs.truncate import truncate
from mirage.types import PathSpec
from tests.fixtures.handed import call


def spec(virtual: str) -> PathSpec:
    return PathSpec.from_str_path(virtual)


@pytest.mark.asyncio
async def test_truncate_shrinks(google_account):
    file_id = await google_account.upload("f.txt", b"abcdef")
    await call(
        truncate, readdir, google_account.drive_accessor(), spec("/f.txt"), 3
    )
    assert await google_account.content(file_id) == b"abc"


@pytest.mark.asyncio
async def test_truncate_pads(google_account):
    file_id = await google_account.upload("f.txt", b"ab")
    await call(
        truncate, readdir, google_account.drive_accessor(), spec("/f.txt"), 4
    )
    assert await google_account.content(file_id) == b"ab\x00\x00"


@pytest.mark.asyncio
async def test_truncate_creates_missing(google_account):
    await call(
        truncate, readdir, google_account.drive_accessor(), spec("/new.txt"), 2
    )
    item = await google_account.find("new.txt")
    assert item is not None
    assert await google_account.content(item["id"]) == b"\x00\x00"


@pytest.mark.asyncio
async def test_truncate_folder_raises(google_account):
    await google_account.folder("d")
    with pytest.raises(IsADirectoryError):
        await call(
            truncate, readdir, google_account.drive_accessor(), spec("/d"), 0
        )
