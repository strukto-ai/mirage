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

from mirage.commands.cli.builtin.trello.scope import (
    require_board,
    require_card,
    require_list,
)
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.core.render.json import json_bytes
from mirage.core.trello.client import TrelloClient
from mirage.core.trello.normalize import (
    normalize_board,
    normalize_card,
    normalize_comment,
    normalize_label,
    normalize_list,
    normalize_member,
)
from mirage.core.trello.scope import filtered_boards, filtered_workspaces
from mirage.core.trello.transport import (
    get_board,
    get_card,
    list_board_labels,
    list_board_lists,
    list_board_members,
    list_card_comments,
    list_list_cards,
)
from mirage.io.types import ByteSource, IOResult
from mirage.types import JsonValue, PathSpec


def _read_id(texts: list[str], label: str) -> str:
    if len(texts) != 1 or not texts[0]:
        raise UsageError(f"expected one {label}")
    return texts[0]


async def board_list(
    client: TrelloClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    if texts:
        raise UsageError("expected no arguments")
    boards: list[dict[str, JsonValue]] = []
    for workspace in await filtered_workspaces(client):
        for board in await filtered_boards(client, workspace["id"]):
            boards.append(normalize_board(board))
    return json_bytes(boards), IOResult()


async def board_show(
    client: TrelloClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    board_id = _read_id(texts, "board id")
    await require_board(client, board_id)
    board = await get_board(client.transport, board_id)
    return json_bytes(normalize_board(board)), IOResult()


async def board_members(
    client: TrelloClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    board_id = _read_id(texts, "board id")
    await require_board(client, board_id)
    members = await list_board_members(client.transport, board_id)
    return json_bytes(
        [normalize_member(member) for member in members]
    ), IOResult()


async def list_list(
    client: TrelloClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    board_id = _read_id(texts, "board id")
    await require_board(client, board_id)
    lists = await list_board_lists(client.transport, board_id)
    return json_bytes([normalize_list(lst) for lst in lists]), IOResult()


async def label_list(
    client: TrelloClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    board_id = _read_id(texts, "board id")
    await require_board(client, board_id)
    labels = await list_board_labels(client.transport, board_id)
    return json_bytes([normalize_label(label) for label in labels]), IOResult()


async def card_list(
    client: TrelloClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    list_id = _read_id(texts, "list id")
    await require_list(client, list_id)
    cards = await list_list_cards(client.transport, list_id)
    return json_bytes([normalize_card(card) for card in cards]), IOResult()


async def card_show(
    client: TrelloClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    card_id = _read_id(texts, "card id")
    await require_card(client, card_id)
    card = await get_card(client.transport, card_id)
    return json_bytes(normalize_card(card)), IOResult()


async def card_comments(
    client: TrelloClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    card_id = _read_id(texts, "card id")
    await require_card(client, card_id)
    comments = await list_card_comments(client.transport, card_id)
    return json_bytes(
        [normalize_comment(comment, card_id=card_id) for comment in comments]
    ), IOResult()
