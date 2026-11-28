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

import json

import pytest

from mirage.core.trello.read import read
from mirage.types import FileStat, FileType, PathSpec
from mirage.vfs.trello import TrelloVFS
from mirage.workspace import Workspace
from tests.fixtures.trello_account import (
    ACME,
    BOARD,
    CARD,
    FIX_BUG,
    ROADMAP,
    TrelloAccount,
)
from tests.fixtures.vfs_io import vfs_over

# The directory a read is under, as the mount hands its row: a read
# proves the file's directory exists through it before fetching by the
# ids in the path.
DIR = FileStat(name="dir", type=FileType.DIRECTORY)


def _mounted(accessor) -> Workspace:
    return Workspace({"/trello/": vfs_over(TrelloVFS, accessor)})


def _at(path: str) -> PathSpec:
    return PathSpec.from_str_path("/trello/" + path)


@pytest.mark.asyncio
async def test_read_workspace_json(accessor):
    result = await read(
        accessor,
        PathSpec.from_str_path(f"/{ACME}/workspace.json"),
        parent=DIR,
    )
    payload = json.loads(result)
    assert payload["workspace_id"] == "w1"
    assert payload["workspace_name"] == "Acme"


@pytest.mark.asyncio
async def test_read_card_json(accessor):
    result = await read(
        accessor,
        PathSpec.from_str_path(f"/{FIX_BUG}/card.json"),
        parent=DIR,
    )
    payload = json.loads(result)
    assert payload["card_id"] == "c1"
    assert payload["card_name"] == "fix bug"


@pytest.mark.asyncio
async def test_read_comments_jsonl(accessor):
    # Trello answers a card's comments newest first; the file keeps them
    # oldest first.
    result = await read(
        accessor,
        PathSpec.from_str_path(f"/{FIX_BUG}/comments.jsonl"),
        parent=DIR,
    )
    lines = [json.loads(line) for line in result.decode().splitlines()]
    assert [line["comment_id"] for line in lines] == ["a1", "a2"]
    assert {line["card_id"] for line in lines} == {"c1"}


@pytest.mark.asyncio
async def test_read_missing_path(accessor):
    with pytest.raises(FileNotFoundError):
        await read(accessor, PathSpec.from_str_path("/nonexistent/path"))


SECRET = f"{ACME}/boards/Secret__b2"


@pytest.mark.asyncio
async def test_a_board_outside_board_ids_is_absent_on_every_surface(
    trello_account: TrelloAccount,
):
    """The listing drops a board ``board_ids`` leaves out, and the read
    used to go straight to the id in the path: ``cat`` served a board
    ``ls`` and ``stat`` both reported absent."""
    ws = _mounted(trello_account.accessor(board_ids=["b1"]))
    board_json = _at(SECRET + "/board.json")
    for op in ("read", "stat"):
        with pytest.raises(FileNotFoundError):
            await ws.dispatch(op, board_json)
    with pytest.raises(FileNotFoundError):
        await ws.dispatch("readdir", _at(SECRET))
    with pytest.raises(FileNotFoundError):
        await ws.dispatch(
            "read", _at(SECRET + "/lists/Todo__l9/cards/Payroll__c9/card.json")
        )
    assert await trello_account.count(BOARD) == 0
    assert await trello_account.count(CARD) == 0
    scoped, _ = await ws.dispatch("read", _at(f"{ROADMAP}/board.json"))
    assert json.loads(scoped)["board_id"] == "b1"


@pytest.mark.asyncio
async def test_a_workspace_outside_workspace_id_is_absent_to_read(
    trello_account: TrelloAccount,
):
    ws = _mounted(trello_account.accessor(workspace_id="w1"))
    with pytest.raises(FileNotFoundError):
        await ws.dispatch("read", _at("workspaces/Beta__w2/workspace.json"))
    scoped, _ = await ws.dispatch("read", _at(f"{ACME}/workspace.json"))
    assert json.loads(scoped)["workspace_id"] == "w1"


@pytest.mark.asyncio
async def test_a_dot_led_board_title_is_listed_and_addressable(
    trello_account: TrelloAccount,
):
    """``sanitize_name`` kept a leading dot, so a board titled ``.plan``
    rendered ``.plan__b1``: the kit drops a dot-led name from the listing
    and classifies it as hidden, so the board was neither listed nor
    readable, with no error anywhere."""
    await trello_account.run.execute(
        "UPDATE TrelloBoard SET name = '.plan' WHERE id = 'b1'"
    )
    ws = _mounted(trello_account.accessor())
    listed, _ = await ws.dispatch("readdir", _at(f"{ACME}/boards"))
    assert listed == [
        f"/trello/{ACME}/boards/plan__b1",
        f"/trello/{ACME}/boards/Secret__b2",
    ]
    board_json = PathSpec.from_str_path(listed[0] + "/board.json")
    row, _ = await ws.dispatch("stat", board_json)
    assert row.name == "board.json"
    data, _ = await ws.dispatch("read", board_json)
    assert json.loads(data)["board_name"] == ".plan"
