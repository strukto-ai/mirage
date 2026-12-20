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

from mirage.core.onenote.fs.stat import stat
from mirage.types import ContentType, FileType, PathSpec
from mirage.utils.key_prefix import mount_key
from mirage.vfs.onenote import OneNoteVFS
from tests.fixtures.mounted import mounted
from tests.fixtures.onenote_notebooks import OneNoteNotebooks


def spec(path: str) -> PathSpec:
    return PathSpec(
        vfs_path=mount_key(path, "/onenote"), virtual=path, directory=path
    )


@pytest.mark.asyncio
async def test_the_root_is_a_directory(notebooks: OneNoteNotebooks):
    row = await stat(notebooks.accessor(), spec("/onenote"))
    assert row.type is FileType.DIRECTORY


@pytest.mark.asyncio
async def test_a_listed_page_and_section_stat_as_listed(
    notebooks: OneNoteNotebooks,
):
    at = mounted(OneNoteVFS, notebooks.accessor())
    page = await at.stat(
        "/Research Desk/Standards/Naming__0-std-naming!1-02.html"
    )
    assert page.type is FileType.FILE
    assert page.content is ContentType.TEXT
    assert page.size is None
    assert page.modified == "2025-12-15T09:00:00Z"
    section = await at.stat("/Research Desk/Standards")
    assert section.type is FileType.DIRECTORY
    assert section.extra["folder_kind"] == "section"


@pytest.mark.asyncio
async def test_a_path_no_listing_names_is_absent(notebooks: OneNoteNotebooks):
    with pytest.raises(FileNotFoundError):
        await stat(notebooks.accessor(), spec("/onenote/Research Desk"))
    at = mounted(OneNoteVFS, notebooks.accessor())
    with pytest.raises(FileNotFoundError):
        await at.stat("/Research Desk/Standards/Gone__0-x!1-99.html")
