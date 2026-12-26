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

from typing import Any

from mirage.core.trello.client import TrelloClient
from mirage.core.trello.transport import (
    get_board,
    list_workspace_boards,
    list_workspaces,
)


async def filtered_workspaces(
    client: TrelloClient,
) -> list[dict[str, Any]]:
    """List the member's workspaces allowed by ``workspace_id``.

    Args:
        client (TrelloClient): The account's client.
    """
    workspaces = await list_workspaces(client.transport)
    if client.config.workspace_id:
        workspaces = [
            w for w in workspaces if w.get("id") == client.config.workspace_id
        ]
    return workspaces


async def filtered_boards(
    client: TrelloClient, workspace_id: str
) -> list[dict[str, Any]]:
    """List the workspace's open boards allowed by ``board_ids``.

    Args:
        client (TrelloClient): The account's client.
        workspace_id (str): The workspace whose boards to list.
    """
    boards = await list_workspace_boards(client.transport, workspace_id)
    if client.config.board_ids:
        boards = [b for b in boards if b.get("id") in client.config.board_ids]
    return boards


def scope_is_narrowed(client: TrelloClient) -> bool:
    """Whether ``workspace_id`` or ``board_ids`` narrows the account scope.

    Args:
        client (TrelloClient): The account's client.
    """
    return bool(client.config.workspace_id or client.config.board_ids)


async def board_in_scope(client: TrelloClient, board_id: str) -> bool:
    """Apply the same visibility rules to direct board lookups and listings.

    Checking ``board_ids`` is local. Checking ``workspace_id`` requires
    one board fetch to verify membership.

    Args:
        client (TrelloClient): The account's client.
        board_id (str): The board's id.
    """
    config = client.config
    if not scope_is_narrowed(client):
        return True
    if not board_id:
        return False
    if config.board_ids and board_id not in config.board_ids:
        return False
    if not config.workspace_id:
        return True
    board = await get_board(client.transport, board_id)
    return board.get("idOrganization") == config.workspace_id
