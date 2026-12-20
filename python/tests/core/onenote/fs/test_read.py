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

from mirage.core.onenote.fs.read import read
from mirage.types import PathSpec
from mirage.utils.key_prefix import mount_key
from mirage.vfs.onenote import OneNoteVFS
from tests.fixtures.mounted import mounted
from tests.fixtures.onenote_notebooks import CONTENT, OneNoteNotebooks

SECTION = "/Research Desk/Standards"
CONVENTIONS = f"{SECTION}/Build_Conventions__0-std-conventions!1-01.html"


@pytest.mark.asyncio
async def test_a_page_reads_as_its_html(notebooks: OneNoteNotebooks):
    at = mounted(OneNoteVFS, notebooks.accessor())
    await at.readdir(SECTION)
    await notebooks.run.record_requests()
    html = (await at.read(CONVENTIONS)).decode()
    assert html.startswith('<html lang="en-US">')
    assert "<title>Build Conventions</title>" in html
    assert "<td>Debt schedule</td><td>Marcus Webb</td>" in html
    assert '<a href="https://intranet.contoso.com/models">' in html
    assert await notebooks.routes() == [f"GET {CONTENT}"]


@pytest.mark.asyncio
async def test_a_page_id_with_a_double_underscore_reads(
    notebooks: OneNoteNotebooks,
):
    at = mounted(OneNoteVFS, notebooks.accessor())
    page = "/Project Falcon/Open Items/Open_items__0-falcon__open!1-09.html"
    await at.readdir("/Project Falcon/Open Items")
    assert b"Confirm the revolver size" in await at.read(page)


@pytest.mark.asyncio
async def test_a_page_no_listing_names_is_absent(notebooks: OneNoteNotebooks):
    path = PathSpec(
        virtual=f"/onenote{CONVENTIONS}",
        directory=f"/onenote{SECTION}",
        vfs_path=mount_key(f"/onenote{CONVENTIONS}", "/onenote"),
    )
    with pytest.raises(FileNotFoundError):
        await read(notebooks.accessor(), path, None)
