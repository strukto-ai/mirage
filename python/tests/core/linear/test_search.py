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
from collections.abc import AsyncIterator
from unittest.mock import patch

import pytest
import pytest_asyncio

from mirage.core.linear import client
from mirage.core.linear.normalize import SEARCHED_FIELDS, normalize_issue
from mirage.core.linear.search import SEARCH_LIMIT, files_containing
from mirage.types import JsonValue, PathSpec
from mirage.utils.record_search import unsearched_text
from tests.fixtures.linear_account import LinearAccount

ISSUES_DIR = "teams/ENG__Engineering__T1/issues"
DOCS_DIR = "teams/ENG__Engineering__T1/documents"
ALL_ISSUES = ["ENG-1__I1", "ENG-2__I2", "ENG-3__I3"]
LOGIN = {
    "id": "I1",
    "identifier": "ENG-1",
    "title": "Fix the login page",
    "description": "",
    "team": {"id": "T1", "key": "ENG", "name": "Engineering"},
    "state": {"id": "S1", "name": "Todo"},
}


@pytest_asyncio.fixture
async def linear(linear_origin: str) -> AsyncIterator[LinearAccount]:
    """A Linear workspace seeded with the search world: Engineering's
    ENG-1 "Fix the login page" (Todo), ENG-2 "Write release notes"
    (Blocked), ENG-3 "Docs" with a link in its description, and documents
    Search plan and Runbook."""
    account = LinearAccount(linear_origin)
    await account.reset("search")
    yield account
    await account.close()


def _scope(vfs_path: str = "") -> PathSpec:
    virtual = "/linear/" + vfs_path if vfs_path else "/linear"
    return PathSpec(vfs_path=vfs_path, virtual=virtual, directory=virtual)


async def _ask(
    linear: LinearAccount,
    text: str,
    named: list[str] | dict[str, list[str]] | None = None,
    under: list[PathSpec] | None = None,
    reply: "JsonValue | Exception" = None,
    ask_linear: bool = True,
):
    """The search's hits over a fresh mount, and each word it asked
    Linear for. Every listing reaches the fake; what Linear's search names
    is the case under test, so ``named`` (for each word, or for any) or
    ``reply`` answers it in place of the fake when given."""
    accessor = linear.accessor()
    real = client.graphql_request
    asked: list[str] = []

    async def answering(handle, query, variables=None):
        if "query IssueSearch" not in query:
            return await real(handle, query, variables)
        term = variables["term"]
        asked.append(term)
        if isinstance(reply, Exception):
            raise reply
        if reply is not None:
            return reply
        if named is None:
            return await real(handle, query, variables)
        ids = named.get(term, []) if isinstance(named, dict) else named
        return {"searchIssues": {"nodes": [{"id": i} for i in ids]}}

    try:
        with patch("mirage.core.linear.client.graphql_request", answering):
            out = await files_containing(
                accessor, text, under or [_scope()], ask_linear=ask_linear
            )
    finally:
        await accessor.close()
    return out, asked


def _issues(out) -> list[str]:
    return sorted(
        p.vfs_path.rsplit("/", 2)[-2]
        for p in out
        if p.vfs_path.endswith("/issue.json")
    )


def _documents(out) -> list[str]:
    return sorted(
        p.vfs_path.rsplit("/", 1)[-1]
        for p in out
        if p.vfs_path.startswith(DOCS_DIR)
    )


def test_unsearched_text_leaves_out_title_and_description():
    kept = unsearched_text(normalize_issue(LOGIN).items(), SEARCHED_FIELDS)
    assert "todo" in kept and "engineering" in kept
    assert "login" not in kept


# Linear names the issue whose title holds the word; the other is named by
# its state, which Linear's search does not read.
@pytest.mark.asyncio
async def test_hits_are_what_linear_names_and_what_the_listing_kept(linear):
    out, asked = await _ask(linear, "Blocked", ["I1"])
    assert out is not None
    assert _issues(out) == ["ENG-1__I1", "ENG-2__I2"]
    assert asked == ["blocked", "locked"]


# Linear's search misses a word inside a link, so the listing keeps it, and
# each word of a phrase is found in either place.
@pytest.mark.asyncio
async def test_a_word_in_a_link_is_kept_by_the_listing(linear):
    out, asked = await _ask(linear, "visit wombat")
    assert out is not None
    assert _issues(out) == ["ENG-3__I3"]
    assert asked == ["visit", "wombat"]


# A document's listing entry keeps its text, so a document is read only when
# that text holds the word in any case, whether Linear is asked or not.
@pytest.mark.asyncio
@pytest.mark.parametrize("ask_linear", [True, False])
async def test_a_document_is_read_when_its_text_holds_it(linear, ask_linear):
    out, _ = await _ask(linear, "WOMBAT", ["I3"], ask_linear=ask_linear)
    assert out is not None
    assert len(_documents(out)) == 1
    out, _ = await _ask(linear, "nowhere", [], [_scope(DOCS_DIR)])
    assert out == []


# A read fetches the record as it is now, so the kept text is checked
# against listings made for the search, not the ones the command walked;
# an issue gone since is not read.
@pytest.mark.asyncio
async def test_a_text_changed_since_the_listing_is_found(linear):
    await _ask(linear, "numbat", {"numbat": ["I1"]})
    await linear.run.execute(
        "UPDATE Issue SET description = 'See numbat.io' WHERE id = 'I2'"
    )
    await linear.run.execute(
        "UPDATE Document SET content = 'Numbat' WHERE id = 'D2'"
    )
    out, _ = await _ask(linear, "numbat", {"numbat": ["I1"]})
    assert out is not None
    assert _issues(out) == ["ENG-1__I1", "ENG-2__I2"]
    assert [name for name in _documents(out) if "D2" in name]
    await linear.run.execute("DELETE FROM Issue WHERE id IN ('I2', 'I3')")
    out, _ = await _ask(linear, "numbat", {"numbat": ["I1"]})
    assert out is not None
    assert _issues(out) == ["ENG-1__I1"]


# Without an answer from Linear every issue is read; a scope inside an issue
# and a text that is not ASCII read every file.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "text, named, ask_linear",
    [
        ("title", ["I1"], True),
        ("true", ["I1"], True),
        ("q4", ["I1"], True),
        ("login", [], True),
        ("login", [f"X{i}" for i in range(SEARCH_LIMIT)], True),
        ("login", ["I1"], False),
    ],
)
async def test_an_unsure_answer_reads_every_issue(
    linear, text, named, ask_linear
):
    out, _ = await _ask(
        linear, text, named, [_scope(ISSUES_DIR)], ask_linear=ask_linear
    )
    assert out is not None
    assert _issues(out) == ALL_ISSUES


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "text, under",
    [
        ("login", f"{ISSUES_DIR}/ENG-1__I1"),
        ("caf\u00e9", ""),
    ],
)
async def test_every_file_is_read_when_the_walk_cannot_answer(
    linear, text, under
):
    out, _ = await _ask(linear, text, ["I1"], [_scope(under)])
    assert out is None


# A reply that is not a list of issues, or not JSON, is a failed search:
# I2's state holds "Blocked", but Linear may have named I1 too.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reply",
    [
        {"searchIssues": {"nodes": {}}},
        {"searchIssues": None},
        {"searchIssues": {"nodes": [{"title": "Fix the login page"}]}},
        json.JSONDecodeError("Expecting value", "<html>", 0),
    ],
)
async def test_a_garbled_reply_reads_every_issue(linear, reply):
    out, _ = await _ask(
        linear, "Blocked", [], [_scope(ISSUES_DIR)], reply=reply
    )
    assert out is not None
    assert _issues(out) == ALL_ISSUES
