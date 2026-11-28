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

from collections.abc import AsyncIterator

import pytest
import pytest_asyncio

from mirage.core.trello.events import TrelloEventHook
from mirage.types import FileChangeKind, PathSpec
from tests.fixtures.trello_account import TrelloAccount

C, U, D, M, X = (
    FileChangeKind.CREATE,
    FileChangeKind.UPDATE,
    FileChangeKind.DELETE,
    FileChangeKind.MOVE,
    FileChangeKind.UNKNOWN,
)
BOARD = {"id": "b1", "name": "Roadmap"}
TODO = {"id": "l1", "name": "To Do"}
DONE = {"id": "l2", "name": "Done"}
CARD = {"id": "c1", "name": "Ship it"}
BOARD_DIR = "/t/workspaces/Acme__w1/boards/Roadmap__b1"
TODO_CARD = f"{BOARD_DIR}/lists/To_Do__l1/cards/Ship_it__c1"
DONE_CARD = f"{BOARD_DIR}/lists/Done__l2/cards/Ship_it__c1"

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def trello(trello_origin: str) -> AsyncIterator[TrelloAccount]:
    """A Trello account seeded with the events world: Acme's Roadmap, its
    To Do holding Ship it and an empty Done."""
    account = TrelloAccount(trello_origin)
    await account.reset("events")
    yield account
    await account.close()


def _root() -> PathSpec:
    return PathSpec(virtual="/t", directory="/t", vfs_path="")


def _hook(trello: TrelloAccount, **config) -> TrelloEventHook:
    return TrelloEventHook(trello.accessor(**config))


def _body(kind: str, model: dict | None = None, **data) -> dict:
    return {
        "action": {"type": kind, "data": {"board": BOARD, **data}},
        "model": model
        or {"id": "b1", "name": "Roadmap", "idOrganization": "w1"},
    }


async def _map(hook, body) -> list[tuple[FileChangeKind, str]]:
    kind = body["action"]["type"]
    events = await hook.to_events(_root(), kind, body)
    return [(e.kind, e.path.virtual) for e in events]


async def _moves(hook, body) -> list[tuple[str, str]]:
    kind = body["action"]["type"]
    events = await hook.to_events(_root(), kind, body)
    assert all(e.kind is M for e in events)
    return [(e.previous_path.virtual, e.path.virtual) for e in events]


async def test_a_card_made_creates_both_files_from_the_board_model(trello):
    hook = _hook(trello)
    found = await _map(hook, _body("createCard", card=CARD, list=TODO))
    assert found == [
        (C, f"{TODO_CARD}/card.json"),
        (C, f"{TODO_CARD}/comments.jsonl"),
    ]
    assert await trello.lookups() == ["workspaces"]


async def test_a_card_moved_between_lists_moves_both_files(trello):
    hook = _hook(trello)
    body = _body(
        "updateCard",
        card={**CARD, "idList": "l2"},
        old={"idList": "l1"},
        listBefore=TODO,
        listAfter=DONE,
    )
    assert await _moves(hook, body) == [
        (f"{TODO_CARD}/card.json", f"{DONE_CARD}/card.json"),
        (f"{TODO_CARD}/comments.jsonl", f"{DONE_CARD}/comments.jsonl"),
    ]


async def test_a_card_renamed_moves_and_an_edit_updates(trello):
    hook = _hook(trello)
    renamed = _body("updateCard", card=CARD, old={"name": "Draft"}, list=TODO)
    draft = f"{BOARD_DIR}/lists/To_Do__l1/cards/Draft__c1"
    assert (await _moves(hook, renamed))[0] == (
        f"{draft}/card.json",
        f"{TODO_CARD}/card.json",
    )
    edited = _body("updateCard", card=CARD, old={"desc": ""}, list=TODO)
    assert await _map(hook, edited) == [(U, f"{TODO_CARD}/card.json")]
    labelled = _body("addLabelToCard", card=CARD, list=TODO)
    assert await _map(hook, labelled) == [(U, f"{TODO_CARD}/card.json")]


async def test_a_card_archived_leaves_and_a_comment_updates_its_thread(trello):
    hook = _hook(trello)
    archived = _body(
        "updateCard",
        card={**CARD, "closed": True},
        old={"closed": False},
        list=TODO,
    )
    assert await _map(hook, archived) == [(D, TODO_CARD)]
    restored = _body(
        "updateCard",
        card={**CARD, "closed": False},
        old={"closed": True},
        list=TODO,
    )
    assert [kind for kind, _ in await _map(hook, restored)] == [C, C]
    comment = _body("commentCard", card=CARD, list=TODO, text="hi")
    assert await _map(hook, comment) == [(U, f"{TODO_CARD}/comments.jsonl")]


async def test_a_deleted_card_is_found_where_it_was_seen(trello):
    hook = _hook(trello)
    await _map(hook, _body("createCard", card=CARD, list=TODO))
    gone = _body("deleteCard", card={"id": "c1", "idShort": 4}, list=TODO)
    assert await _map(hook, gone) == [(D, TODO_CARD)]
    unseen = _body("deleteCard", card={"id": "c9"}, list=TODO)
    assert await _map(hook, unseen) == [
        (X, f"{BOARD_DIR}/lists/To_Do__l1/cards")
    ]


async def test_a_list_or_board_renamed_is_unknown_on_both_places(trello):
    hook = _hook(trello)
    lst = _body("updateList", list=DONE, old={"name": "Doing"})
    assert await _map(hook, lst) == [
        (X, f"{BOARD_DIR}/lists/Doing__l2"),
        (X, f"{BOARD_DIR}/lists/Done__l2"),
    ]
    moved = _body("updateList", list=DONE, old={"pos": 1})
    assert await _map(hook, moved) == [
        (U, f"{BOARD_DIR}/lists/Done__l2/list.json")
    ]
    board = _body("updateBoard", old={"name": "Plans"})
    assert await _map(hook, board) == [
        (X, "/t/workspaces/Acme__w1/boards/Plans__b1"),
        (X, BOARD_DIR),
    ]
    closed = _body("updateBoard", old={"closed": False})
    closed["action"]["data"]["board"] = {**BOARD, "closed": True}
    assert await _map(hook, closed) == [(D, BOARD_DIR)]


async def test_labels_and_members_are_unknown_on_their_listing(trello):
    hook = _hook(trello)
    assert await _map(hook, _body("createLabel", label={"id": "x"})) == [
        (X, f"{BOARD_DIR}/labels")
    ]
    assert await _map(hook, _body("addMemberToBoard")) == [
        (X, f"{BOARD_DIR}/members")
    ]


async def test_a_board_outside_the_mount_maps_to_nothing(trello):
    hook = _hook(trello, board_ids=["b9"])
    assert await _map(hook, _body("createCard", card=CARD, list=TODO)) == []
    hook = _hook(trello, workspace_id="w2")
    card_model = {"id": "c1", "name": "Ship it"}
    body = _body("createCard", model=card_model, card=CARD, list=TODO)
    assert await _map(hook, body) == []
    assert await trello.lookups() == ["board b1"]


async def test_an_action_without_its_list_reads_the_card_once(trello):
    hook = _hook(trello)
    labelled = _body("addLabelToCard", card=CARD, label={"id": "x"})
    assert await _map(hook, labelled) == [(U, f"{TODO_CARD}/card.json")]
    assert await _map(hook, labelled) == [(U, f"{TODO_CARD}/card.json")]
    assert await trello.lookups() == ["workspaces", "card c1", "list l1"]


async def test_remembered_cards_move_with_a_renamed_list_or_board(trello):
    hook = _hook(trello)
    await _map(hook, _body("createCard", card=CARD, list=TODO))
    next_list = {"id": "l1", "name": "Next"}
    await _map(
        hook, _body("updateList", list=next_list, old={"name": "To Do"})
    )
    gone = _body("deleteCard", card={"id": "c1"}, list=next_list)
    moved = f"{BOARD_DIR}/lists/Next__l1/cards/Ship_it__c1"
    assert await _map(hook, gone) == [(D, moved)]
    await _map(hook, _body("createCard", card=CARD, list=TODO))
    renamed = _body("updateBoard", old={"name": "Roadmap"})
    renamed["action"]["data"]["board"] = {"id": "b1", "name": "Ideas"}
    await _map(hook, renamed)
    ideas = "/t/workspaces/Acme__w1/boards/Ideas__b1"
    assert await _map(hook, gone) == [
        (D, f"{ideas}/lists/To_Do__l1/cards/Ship_it__c1")
    ]


async def test_a_board_leaving_the_workspace_is_deleted_where_it_was(trello):
    hook = _hook(trello, workspace_id="w1")
    left = _body(
        "updateBoard",
        model={"id": "b1", "name": "Roadmap", "idOrganization": "w2"},
        old={"idOrganization": "w1"},
    )
    assert await _map(hook, left) == [(D, BOARD_DIR)]


async def test_a_late_delivery_for_a_deleted_card_is_unknown_on_its_board(
    trello,
):
    hook = _hook(trello)
    late = _body("commentCard", card={"id": "c9", "name": "Gone"})
    assert await _map(hook, late) == [(X, BOARD_DIR)]
