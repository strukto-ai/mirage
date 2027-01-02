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

from unittest.mock import AsyncMock

import pytest

from mirage.workspace.agent.parents import ensure_parents
from mirage.workspace.files import Files


@pytest.mark.asyncio
async def test_creates_only_missing_directories(write_ws):
    vfs = write_ws.vfs
    path = "/tmp/a/b/file.txt"
    await ensure_parents(vfs, path)
    await ensure_parents(vfs, path)

    assert await vfs.is_dir("/tmp/a/b")
    assert not await vfs.exists(path)


@pytest.mark.asyncio
async def test_accepts_a_parent_created_by_another_writer():
    vfs = AsyncMock(spec=Files)
    vfs.exists.side_effect = [False, True]
    vfs.mkdir.side_effect = FileExistsError("/shared")

    await ensure_parents(vfs, "/shared/file.txt")

    vfs.mkdir.assert_awaited_once_with("/shared")


@pytest.mark.asyncio
async def test_propagates_mkdir_failure_when_parent_is_still_missing():
    vfs = AsyncMock(spec=Files)
    vfs.exists.return_value = False
    vfs.mkdir.side_effect = PermissionError("/private")

    with pytest.raises(PermissionError, match="/private"):
        await ensure_parents(vfs, "/private/file.txt")
