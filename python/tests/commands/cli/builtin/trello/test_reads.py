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

from mirage.accessor.trello import TrelloAccessor
from mirage.commands.cli.builtin.trello import TRELLO
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.io.types import materialize
from tests.fixtures.trello_account import BOARDS

BOARD_READS = [
    "board show",
    "board members",
    "list list",
    "label list",
]


async def _run(path: str, accessor: TrelloAccessor, texts: list[str]) -> bytes:
    fn = TRELLO.handlers[path].fn
    assert fn is not None
    out, _io = await fn(accessor, [], texts, Context())
    return await materialize(out)


@pytest.mark.asyncio
async def test_a_read_refuses_bad_operands_before_the_first_request(
    trello_account,
):
    accessor = trello_account.accessor()
    for path in [*BOARD_READS, "card list", "card show", "card comments"]:
        for args in ([], [""], ["b1", "extra"]):
            with pytest.raises(UsageError, match="expected one"):
                await _run(path, accessor, args)
    with pytest.raises(UsageError, match="expected no arguments"):
        await _run("board list", accessor, ["extra"])
    assert await trello_account.run.requests() == []


@pytest.mark.asyncio
async def test_a_board_read_inside_the_scope_is_answered(trello_account):
    accessor = trello_account.accessor()
    board = json.loads(await _run("board show", accessor, ["b1"]))
    members = json.loads(await _run("board members", accessor, ["b1"]))
    lists = json.loads(await _run("list list", accessor, ["b1"]))
    labels = json.loads(await _run("label list", accessor, ["b1"]))
    cards = json.loads(await _run("card list", accessor, ["l1"]))
    comments = json.loads(await _run("card comments", accessor, ["c1"]))
    assert board["board_name"] == "Roadmap"
    assert len(members) == 2
    assert len(lists) == 2
    assert len(labels) == 1
    assert len(cards) == 3
    assert len(comments) == 2


@pytest.mark.asyncio
async def test_board_list_shows_only_the_boards_the_scope_covers(
    trello_account,
):
    accessor = trello_account.accessor(workspace_id="w1", board_ids=["b1"])
    out = await _run("board list", accessor, [])
    assert [b["board_name"] for b in json.loads(out)] == ["Roadmap"]
    assert await trello_account.paths(BOARDS) == ["/organizations/w1/boards"]


# The refusal comes before any read: the fake sees no request at all.
@pytest.mark.asyncio
@pytest.mark.parametrize("path", BOARD_READS)
async def test_a_board_read_refuses_a_board_outside_the_scope(
    trello_account, path
):
    with pytest.raises(
        ValueError, match="^board b3 is outside the configured scope$"
    ):
        await _run(path, trello_account.accessor(board_ids=["b1"]), ["b3"])
    assert await trello_account.run.requests() == []


@pytest.mark.asyncio
async def test_card_list_refuses_a_list_on_a_board_outside_the_scope(
    trello_account,
):
    with pytest.raises(
        ValueError, match="^list l9 is outside the configured scope$"
    ):
        await _run(
            "card list", trello_account.accessor(board_ids=["b1"]), ["l9"]
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["card show", "card comments"])
async def test_a_card_read_refuses_a_card_on_a_board_outside_the_scope(
    trello_account, path
):
    with pytest.raises(
        ValueError, match="^card c5 is outside the configured scope$"
    ):
        await _run(path, trello_account.accessor(workspace_id="w1"), ["c5"])


@pytest.mark.asyncio
async def test_a_card_read_inside_the_scope_is_answered(trello_account):
    out = await _run(
        "card show", trello_account.accessor(board_ids=["b1"]), ["c1"]
    )
    assert json.loads(out)["card_name"] == "fix bug"
