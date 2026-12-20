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

from mirage.accessor.trello import TrelloAccessor
from mirage.core.render.json import json_bytes
from mirage.core.trello.fs.stat import stat
from mirage.core.trello.normalize import normalize_card
from mirage.types import ContentType, FileStat, FileType, PathSpec
from mirage.vfs.trello import TrelloVFS
from mirage.workspace import Workspace
from tests.fixtures.trello_account import ACME, FIX_BUG, ROADMAP
from tests.fixtures.vfs_io import vfs_over


async def _stat_at(accessor: TrelloAccessor, path: str) -> FileStat:
    ws = Workspace({"/trello/": vfs_over(TrelloVFS, accessor)})
    row, _ = await ws.dispatch(
        "stat", PathSpec.from_str_path("/trello/" + path)
    )
    return row


@pytest.mark.asyncio
async def test_stat_root(accessor):
    result = await stat(accessor, PathSpec.from_str_path("/"))
    assert result.type == FileType.DIRECTORY


@pytest.mark.asyncio
async def test_stat_workspaces(accessor):
    result = await stat(accessor, PathSpec.from_str_path("/workspaces"))
    assert result.type == FileType.DIRECTORY


@pytest.mark.asyncio
async def test_stat_workspace_entry(accessor):
    result = await _stat_at(accessor, ACME)
    assert result.type == FileType.DIRECTORY
    assert result.extra["workspace_id"] == "w1"


@pytest.mark.asyncio
async def test_stat_board_entry(accessor):
    result = await _stat_at(accessor, ROADMAP)
    assert result.type == FileType.DIRECTORY
    assert result.extra["board_id"] == "b1"
    assert result.modified == "2026-04-05T00:00:00.000Z"


@pytest.mark.asyncio
async def test_stat_card_json(trello_account, accessor):
    result = await _stat_at(accessor, FIX_BUG + "/card.json")
    assert result.content == ContentType.JSON
    card = await trello_account.card("c1")
    assert result.size == len(json_bytes(normalize_card(card)))
    assert result.extra["card_id"] == "c1"


@pytest.mark.asyncio
async def test_stat_comments_jsonl(accessor):
    result = await _stat_at(accessor, FIX_BUG + "/comments.jsonl")
    assert result.content == ContentType.TEXT
    assert result.size is None


@pytest.mark.asyncio
async def test_stat_missing_path(accessor):
    with pytest.raises(FileNotFoundError):
        await stat(accessor, PathSpec.from_str_path("/nonexistent/path"))
