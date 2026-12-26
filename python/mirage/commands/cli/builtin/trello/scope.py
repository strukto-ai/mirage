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

from mirage.core.trello.client import TrelloClient
from mirage.core.trello.scope import board_in_scope, scope_is_narrowed
from mirage.core.trello.transport import get_card, get_list


def _outside(kind: str, ident: str) -> ValueError:
    return ValueError(f"{kind} {ident} is outside the configured scope")


async def require_board(client: TrelloClient, board_id: str) -> None:
    """Refuse a board the install's scope leaves out.

    A verb reaches the API by the id it is handed, not through a
    listing, so without this the config's ``workspace_id`` and
    ``board_ids`` would narrow nothing the CLI does.

    Args:
        client (TrelloClient): The install's client, built from
            its config.
        board_id (str): The board's id.
    """
    if not await board_in_scope(client, board_id):
        raise _outside("board", board_id)


async def require_list(client: TrelloClient, list_id: str) -> None:
    """Refuse a list on a board the install's scope leaves out.

    Args:
        client (TrelloClient): The install's client.
        list_id (str): The list's id.
    """
    if not scope_is_narrowed(client):
        return
    lst = await get_list(client.transport, list_id)
    if not await board_in_scope(client, str(lst.get("idBoard") or "")):
        raise _outside("list", list_id)


async def require_card(client: TrelloClient, card_id: str) -> None:
    """Refuse a card on a board the install's scope leaves out.

    Args:
        client (TrelloClient): The install's client.
        card_id (str): The card's id.
    """
    if not scope_is_narrowed(client):
        return
    card = await get_card(client.transport, card_id)
    if not await board_in_scope(client, str(card.get("idBoard") or "")):
        raise _outside("card", card_id)
