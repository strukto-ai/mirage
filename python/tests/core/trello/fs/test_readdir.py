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
from mirage.core.trello.fs.readdir import readdir
from mirage.core.trello.normalize import normalize_card, normalize_workspace
from mirage.core.trello.scope import (
    board_in_scope,
    filtered_boards,
    filtered_workspaces,
)
from mirage.types import PathSpec
from mirage.vfs.trello import TrelloVFS
from mirage.workspace import Workspace
from tests.fixtures.trello_account import (
    ACME,
    BOARD,
    BOARDS,
    CARDS,
    DOING,
    FIX_BUG,
    LISTS,
    WORKSPACES,
)
from tests.fixtures.vfs_io import vfs_over


def _mounted(accessor: TrelloAccessor) -> Workspace:
    return Workspace({"/trello/": vfs_over(TrelloVFS, accessor)})


def _at(path: str) -> PathSpec:
    return PathSpec.from_str_path("/trello/" + path)


@pytest.mark.asyncio
async def test_readdir_root(accessor):
    result = await readdir(
        accessor, PathSpec(vfs_path="", virtual="/", directory="/")
    )
    assert [row.name for row in result] == ["workspaces"]


@pytest.mark.asyncio
async def test_readdir_workspace_dir_carries_sized_workspace_json(
    trello_account, accessor
):
    rows = await readdir(
        accessor,
        PathSpec(
            vfs_path="workspaces",
            virtual="/workspaces",
            directory="/workspaces",
        ),
    )
    row = next(r for r in rows if r.name == "Acme__w1")
    workspace_json, boards = await readdir(
        accessor,
        PathSpec(vfs_path=ACME, virtual=f"/{ACME}", directory=f"/{ACME}"),
        row,
    )
    assert (workspace_json.name, boards.name) == ("workspace.json", "boards")
    workspace = await trello_account.workspace("w1")
    assert workspace_json.size == len(
        json_bytes(normalize_workspace(workspace))
    )


@pytest.mark.asyncio
async def test_readdir_card_dir_carries_sized_card_json(
    trello_account, accessor
):
    listed, _ = await _mounted(accessor).dispatch("readdir", _at(FIX_BUG))
    card_json, _ = await _mounted(accessor).dispatch(
        "stat", _at(f"{FIX_BUG}/card.json")
    )
    comments, _ = await _mounted(accessor).dispatch(
        "stat", _at(f"{FIX_BUG}/comments.jsonl")
    )
    assert listed == [
        f"/trello/{FIX_BUG}/card.json",
        f"/trello/{FIX_BUG}/comments.jsonl",
    ]
    card = await trello_account.card("c1")
    assert card_json.size == len(json_bytes(normalize_card(card)))
    assert comments.size is None


@pytest.mark.asyncio
async def test_readdir_traversal_never_refetches_a_listing(
    trello_account, accessor
):
    # Entering a directory a traversal just listed is handed the row the
    # parent listing kept; the old find chain re-fetched every ancestor
    # listing per directory, which made a recursive walk quadratic in
    # listing payloads.
    ws = _mounted(accessor)
    listed, _ = await ws.dispatch("readdir", _at(f"{DOING}/cards"))
    assert len(listed) == 3
    for card_dir in listed:
        await ws.dispatch("readdir", PathSpec.from_str_path(card_dir))
    for route in (WORKSPACES, BOARDS, LISTS, CARDS):
        assert await trello_account.count(route) == 1, route


@pytest.mark.asyncio
async def test_readdir_unknown_workspace_raises(accessor):
    # No listed workspace carries the typed `label__id` dirname, so the
    # mount hands no row and the kit reports ENOENT.
    with pytest.raises(FileNotFoundError):
        await _mounted(accessor).dispatch(
            "readdir", _at("workspaces/Ghost__nope/boards")
        )


@pytest.mark.asyncio
async def test_readdir_unrecognized_path_raises(accessor):
    # Returning [] for an unknown path made `ls` and `tree` report a bogus path
    # as real-but-empty, and left `rg` without a message.
    with pytest.raises(FileNotFoundError):
        await readdir(
            accessor,
            PathSpec(
                vfs_path="__nf_missing__",
                virtual="/__nf_missing__",
                directory="/__nf_missing__",
            ),
        )


@pytest.mark.asyncio
async def test_readdir_unrecognized_nested_path_raises(accessor):
    with pytest.raises(FileNotFoundError):
        await readdir(
            accessor,
            PathSpec(
                vfs_path="workspaces/w/nope/deeper",
                virtual="/workspaces/w/nope/deeper",
                directory="/workspaces/w/nope/deeper",
            ),
        )


@pytest.mark.asyncio
async def test_board_in_scope_admits_every_id_on_an_unnarrowed_mount(
    trello_account,
):
    assert await board_in_scope(trello_account.accessor(), "b_any") is True
    assert await trello_account.count(BOARD) == 0


@pytest.mark.asyncio
async def test_board_in_scope_holds_an_id_to_board_ids_without_a_call(
    trello_account,
):
    accessor = trello_account.accessor(board_ids=["b1"])
    assert await board_in_scope(accessor, "b1") is True
    assert await board_in_scope(accessor, "b3") is False
    assert await board_in_scope(accessor, "") is False
    assert await trello_account.count(BOARD) == 0


@pytest.mark.asyncio
async def test_board_in_scope_holds_an_id_to_workspace_id(trello_account):
    accessor = trello_account.accessor(workspace_id="w1")
    assert await board_in_scope(accessor, "b1") is True
    assert await board_in_scope(accessor, "b3") is False


@pytest.mark.asyncio
async def test_filtered_boards_and_workspaces_apply_both_knobs(
    trello_account,
):
    accessor = trello_account.accessor(workspace_id="w1", board_ids=["b1"])
    assert [w["id"] for w in await filtered_workspaces(accessor)] == ["w1"]
    assert [b["id"] for b in await filtered_boards(accessor, "w1")] == ["b1"]
