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
from mirage.core.notion.fs.stat import stat
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key
from tests.fixtures.notion_workspace import TOP


def _spec(original: str, prefix: str = "") -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(original, prefix),
        virtual=original,
        directory=original,
    )


@pytest.mark.asyncio
async def test_stat_page_answers_the_listed_row(notion_accessor):
    rows = await readdir_mod.readdir(
        notion_accessor, _spec("/notion/pages", "/notion")
    )
    page = next(row for row in rows if row.name == f"Top1__{TOP}")
    spec = _spec(f"/notion/pages/Top1__{TOP}", "/notion")
    s = await stat(notion_accessor, spec, page)
    assert s.modified == "2026-01-02T00:00:00.000Z"
    assert s.extra["page_id"] == TOP


@pytest.mark.asyncio
async def test_stat_of_a_page_no_listing_names_is_enoent(notion_accessor):
    spec = _spec(f"/notion/pages/Top1__{TOP}", "/notion")
    with pytest.raises(FileNotFoundError):
        await stat(notion_accessor, spec)
