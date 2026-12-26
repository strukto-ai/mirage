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

from mirage.core.hierarchy.fs.read import make_read
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.core.render.json import json_bytes, jsonl_bytes_by_created_at
from mirage.core.trello.client import TrelloClient
from mirage.core.trello.normalize import (
    normalize_board,
    normalize_card,
    normalize_comment,
    normalize_label,
    normalize_list,
    normalize_member,
    normalize_workspace,
)
from mirage.core.trello.scope import detect_scope
from mirage.core.trello.transport import (
    get_board,
    get_card,
    list_board_labels,
    list_board_lists,
    list_board_members,
    list_card_comments,
    list_workspaces,
)
from mirage.errors.fs import enoent
from mirage.types import FileStat, PathSpec


async def _read_workspace_json(
    client: TrelloClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    workspace_id = match.slots["workspace_id"]
    for workspace in await list_workspaces(client):
        if workspace.get("id") == workspace_id:
            return json_bytes(normalize_workspace(workspace))
    raise enoent(path.virtual)


async def _read_board_json(
    client: TrelloClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    board = await get_board(client, match.slots["board_id"])
    return json_bytes(normalize_board(board))


async def _read_member(
    client: TrelloClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    member_id = match.slots["member_id"]
    members = await list_board_members(client, match.slots["board_id"])
    for member in members:
        if member.get("id") == member_id:
            return json_bytes(normalize_member(member))
    raise enoent(path.virtual)


async def _read_label(
    client: TrelloClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    label_id = match.slots["label_id"]
    labels = await list_board_labels(client, match.slots["board_id"])
    for label in labels:
        if label.get("id") == label_id:
            return json_bytes(normalize_label(label))
    raise enoent(path.virtual)


async def _read_list_json(
    client: TrelloClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    list_id = match.slots["list_id"]
    lists = await list_board_lists(client, match.slots["board_id"])
    for lst in lists:
        if lst.get("id") == list_id:
            return json_bytes(normalize_list(lst))
    raise enoent(path.virtual)


async def _read_card_json(
    client: TrelloClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    body = client.bodies.find(match.vfs_path)
    if body is not None:
        return body
    card = await get_card(client, match.slots["card_id"])
    return json_bytes(normalize_card(card))


async def _read_comments(
    client: TrelloClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    card_id = match.slots["card_id"]
    comments = await list_card_comments(client, card_id)
    rows = [
        normalize_comment(comment, card_id=card_id) for comment in comments
    ]
    return jsonl_bytes_by_created_at(rows)


read = make_read(
    detect_scope,
    readers={
        "workspace_json": _read_workspace_json,
        "board_json": _read_board_json,
        "member": _read_member,
        "label": _read_label,
        "list_json": _read_list_json,
        "card_json": _read_card_json,
        "comments_jsonl": _read_comments,
    },
    parented=True,
)
