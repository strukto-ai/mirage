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

from collections.abc import AsyncIterator

import pytest
import pytest_asyncio

from mirage.vfs.notion import NotionVFS
from mirage.workspace import Workspace
from tests.fixtures.notion_workspace import NotionWorkspace
from tests.fixtures.vfs_io import vfs_over

DEMO = "dddd0001-0000-4000-8000-000000000001"


@pytest_asyncio.fixture
async def ws(notion_workspace: NotionWorkspace) -> AsyncIterator[Workspace]:
    accessor = notion_workspace.accessor()
    workspace = Workspace({"/notion/": vfs_over(NotionVFS, accessor)})
    yield workspace
    await workspace.close()


@pytest.mark.asyncio
async def test_mid_path_glob_expands_through_the_listings(ws):
    result = await ws.shell("echo /notion/pages/Demo_page__*/page.json")
    assert await result.stdout_str() == (
        f"/notion/pages/Demo_page__{DEMO}/page.json\n"
    )


@pytest.mark.asyncio
async def test_last_component_glob(ws):
    result = await ws.shell("echo /notion/pages/Demo*")
    assert await result.stdout_str() == f"/notion/pages/Demo_page__{DEMO}\n"
