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

from mirage.core.notion.fs import readdir as readdir_mod
from mirage.core.notion.pathing import format_segment
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.constants import NAME_MAX_BYTES
from mirage.utils.key_prefix import mount_key
from mirage.utils.sanitize import byte_length
from tests.fixtures.notion_workspace import LONG, LONG_TITLE, TOP


def _spec(original: str, prefix: str = "") -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(original, prefix),
        virtual=original,
        directory=original,
    )


@pytest.mark.asyncio
async def test_root_lists_pages_and_databases(notion_client):
    out = await readdir_mod.readdir(notion_client, _spec("/notion", "/notion"))
    assert [row.name for row in out] == ["pages", "databases"]


@pytest.mark.asyncio
async def test_pages_listing_carries_each_page_id_and_time(notion_client):
    out = await readdir_mod.readdir(notion_client, _spec("/pages"))
    page = next(row for row in out if row.name == f"Top1__{TOP}")
    assert page.modified == "2026-01-02T00:00:00.000Z"
    assert page.extra == {"page_id": TOP}


@pytest.mark.asyncio
async def test_a_long_child_page_title_fits_name_max(notion_client):
    """The child rows composed the pair inline, skipping the budget."""
    out = await readdir_mod.readdir(
        notion_client,
        _spec(f"/pages/Top1__{TOP}"),
        FileStat(name=f"Top1__{TOP}", type=FileType.DIRECTORY),
    )
    names = [row.name for row in out if row.name != "page.json"]

    assert names == [format_segment(LONG_TITLE, LONG)]
    assert byte_length(names[0]) <= NAME_MAX_BYTES
