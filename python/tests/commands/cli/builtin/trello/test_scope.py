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

from mirage.commands.cli.builtin.trello.scope import (
    require_board,
    require_card,
    require_list,
)
from tests.fixtures.trello_account import CARD, LIST


@pytest.mark.asyncio
async def test_an_unnarrowed_install_admits_every_id_without_a_call(
    trello_account,
):
    accessor = trello_account.accessor()
    await require_board(accessor, "b_any")
    await require_list(accessor, "l_any")
    await require_card(accessor, "c_any")
    assert await trello_account.run.requests() == []


@pytest.mark.asyncio
async def test_an_id_on_a_board_in_scope_is_admitted(trello_account):
    accessor = trello_account.accessor(board_ids=["b1"])
    await require_board(accessor, "b1")
    await require_list(accessor, "l1")
    await require_card(accessor, "c1")
    assert await trello_account.count(LIST) == 1
    assert await trello_account.count(CARD) == 1


# Trello names every card's board; an answer without one is refused
# rather than taken for a card in scope.
@pytest.mark.asyncio
async def test_a_record_without_a_board_is_refused(trello_account):
    await trello_account.run.answer_next("GET", CARD, 200, {"id": "c1"})
    with pytest.raises(
        ValueError, match="^card c1 is outside the configured scope$"
    ):
        await require_card(trello_account.accessor(board_ids=["b1"]), "c1")
