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

from mirage.core.trello.normalize import SEARCHED_FIELDS, normalize_card
from mirage.core.trello.search import SEARCH_LIMIT, files_containing
from mirage.types import JsonValue, PathSpec
from mirage.utils.record_search import unsearched_text
from tests.fixtures.trello_account import DOING, TrelloAccount

WRITE_NOTES = {
    "id": "c2",
    "name": "Write notes",
    "desc": "",
    "idBoard": "b1",
    "idList": "l1",
    "url": "https://trello.test/c/c2/2-ship-it",
}


def _scope(vfs_path: str = "") -> PathSpec:
    virtual = "/trello/" + vfs_path if vfs_path else "/trello"
    return PathSpec(vfs_path=vfs_path, virtual=virtual, directory=virtual)


async def _ask(
    trello: TrelloAccount,
    text: str,
    under: list[PathSpec] | None = None,
    answers: "list[JsonValue | bytes] | None" = None,
):
    """The search's hits over a fresh mount, and each word it asked
    Trello for; ``answers`` are Trello's replies, in order, in place of
    the fake's own."""
    await trello.run.record_requests()
    await trello.answer_searches(*(answers or []))
    out = await files_containing(trello.accessor(), text, under or [_scope()])
    return out, await trello.searches()


def test_unsearched_text_leaves_out_name_and_description():
    kept = unsearched_text(
        normalize_card(WRITE_NOTES).items(), SEARCHED_FIELDS
    )
    assert "ship" in kept and "c2" in kept
    assert "notes" not in kept and "write" not in kept


# Trello names the card whose description holds the word; the other holds
# it inside a link, which Trello's search does not read.
@pytest.mark.asyncio
async def test_hits_are_what_trello_names_and_what_the_listing_kept(
    trello_account,
):
    out, asked = await _ask(trello_account, "ship")
    assert out is not None
    assert [p.vfs_path for p in out] == [
        f"{DOING}/cards/fix_bug__c1/card.json",
        f"{DOING}/cards/Write_notes__c2/card.json",
    ]
    assert asked == ["ship"]


# Trello's search misses a word inside a link, so the listing keeps it, and
# each word of a phrase is found in either place.
@pytest.mark.asyncio
async def test_a_word_in_a_link_is_kept_by_the_listing(trello_account):
    out, asked = await _ask(trello_account, "visit wombat")
    assert out is not None
    assert [p.vfs_path for p in out] == [f"{DOING}/cards/Docs__c3/card.json"]
    assert asked == ["visit", "wombat"]


@pytest.mark.asyncio
async def test_a_card_scope_names_its_own_card_json(trello_account):
    out, _ = await _ask(
        trello_account, "login", [_scope(f"{DOING}/cards/fix_bug__c1")]
    )
    assert out is not None
    assert [p.vfs_path for p in out] == [
        f"{DOING}/cards/fix_bug__c1/card.json"
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "text, named",
    [
        ("desc", ["c1"]),
        ("true", ["c1"]),
        ("q4", ["c1"]),
        ("login", []),
        ("login", [f"x{i}" for i in range(SEARCH_LIMIT)]),
    ],
)
async def test_an_unsure_answer_reads_every_file(trello_account, text, named):
    reply = {"cards": [{"id": i} for i in named]}
    out, _ = await _ask(trello_account, text, answers=[reply])
    assert out is None


# A reply that is not a list of cards, or not JSON, is a failed search:
# c2's link holds "ship", but Trello may have named c1 too.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reply",
    [
        {"cards": {}},
        {},
        {"cards": [{"name": "fix bug"}]},
        b"<html>",
    ],
)
async def test_a_garbled_reply_reads_every_file(trello_account, reply):
    out, _ = await _ask(trello_account, "ship", answers=[reply])
    assert out is None


# A read fetches the card as it is now, so the kept text is checked against
# listings made for the search, not the ones the command walked; a card
# gone since is not read.
@pytest.mark.asyncio
async def test_a_text_changed_since_the_listing_is_found(trello_account):
    named = [{"cards": [{"id": "c1"}]}]
    await _ask(trello_account, "numbat", answers=named)
    await trello_account.update_card("c2", desc="See numbat.io")
    out, _ = await _ask(trello_account, "numbat", answers=named)
    assert out is not None
    assert [p.vfs_path for p in out] == [
        f"{DOING}/cards/fix_bug__c1/card.json",
        f"{DOING}/cards/Write_notes__c2/card.json",
    ]
    await trello_account.run.execute(
        "DELETE FROM TrelloCard WHERE id IN ('c2', 'c3')"
    )
    out, _ = await _ask(trello_account, "numbat", answers=named)
    assert out is not None
    assert [p.vfs_path for p in out] == [
        f"{DOING}/cards/fix_bug__c1/card.json"
    ]
