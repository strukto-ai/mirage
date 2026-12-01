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

from mirage.accessor.email import EmailAccessor
from mirage.commands.cli.builtin.himalaya import search_envelopes
from mirage.commands.cli.builtin.himalaya.query import QueryError
from mirage.commands.config import Context
from mirage.core.email.config import EmailConfig
from mirage.io.types import materialize

EMAIL = EmailAccessor(
    EmailConfig(imap_host="h", smtp_host="h", username="u", password="p")
)

HEADERS = {
    "1": {
        "uid": "1",
        "subject": "beta",
        "date": "Mon, 02 Feb 2026 10:00:00 +0000",
        "body_text": "beta body",
        "body_html": "<p>beta body</p>",
    },
    "2": {
        "uid": "2",
        "subject": "alpha",
        "date": "Tue, 03 Feb 2026 10:00:00 +0000",
        "body_text": "alpha body",
        "body_html": "<p>alpha body</p>",
    },
}


@pytest.fixture
def patched(monkeypatch):
    seen: dict = {}

    async def fake_uids(accessor, folder, criteria, budget=None):
        seen["folder"] = folder
        seen["criteria"] = criteria
        seen["budget"] = budget
        return ["1", "2"]

    async def fake_headers(accessor, folder, uids):
        return [HEADERS[uid] for uid in uids]

    monkeypatch.setitem(
        search_envelopes.__globals__, "list_message_uids", fake_uids
    )
    monkeypatch.setitem(
        search_envelopes.__globals__, "fetch_headers", fake_headers
    )
    return seen


@pytest.mark.asyncio
async def test_query_tokens_rejoin_before_parsing(patched):
    await search_envelopes(
        EMAIL,
        [],
        ["from", "alice", "and", "subject", "invoice"],
        Context(flags={"json": True}),
    )
    assert patched["criteria"] == '(FROM "alice" SUBJECT "invoice")'


@pytest.mark.asyncio
async def test_no_query_searches_everything(patched):
    await search_envelopes(EMAIL, [], [], Context(flags={"json": True}))
    assert patched["criteria"] == "ALL"


@pytest.mark.asyncio
async def test_sort_clause_orders_the_results_client_side(patched):
    out, io = await search_envelopes(
        EMAIL, [], ["order", "by", "subject"], Context(flags={"json": True})
    )
    assert io.exit_code == 0
    data = json.loads(await materialize(out))["envelopes"]
    assert [d["id"] for d in data] == ["2", "1"]


@pytest.mark.asyncio
async def test_mailbox_and_paging_flags_apply(patched):
    out, _ = await search_envelopes(
        EMAIL,
        [],
        [],
        Context(
            flags={
                "json": True,
                "mailbox": "Archive",
                "page": 2,
                "page_size": 1,
            }
        ),
    )
    assert patched["folder"] == "Archive"
    data = json.loads(await materialize(out))["envelopes"]
    assert [d["id"] for d in data] == ["1"]


@pytest.mark.asyncio
async def test_a_bad_query_never_reaches_the_server(patched):
    with pytest.raises(QueryError):
        await search_envelopes(
            EMAIL, [], ["sender", "alice"], Context(flags={"json": True})
        )
    assert "criteria" not in patched


@pytest.mark.asyncio
async def test_the_default_order_only_fetches_the_pages_asked_for(patched):
    await search_envelopes(
        EMAIL,
        [],
        ["subject", "alpha"],
        Context(flags={"json": True, "page": 2, "page_size": 10}),
    )
    assert patched["budget"] == 20


@pytest.mark.asyncio
async def test_an_explicit_sort_widens_the_fetch_to_the_account_window(
    patched,
):
    # `order by` is unrelated to arrival order, so the newest N is not
    # enough to know what belongs on page one.
    await search_envelopes(
        EMAIL, [], ["order", "by", "subject"], Context(flags={"json": True})
    )
    assert patched["budget"] == EMAIL.config.max_messages


@pytest.mark.asyncio
async def test_search_results_are_header_only_like_list(patched):
    out, _ = await search_envelopes(
        EMAIL, [], ["subject", "alpha"], Context(flags={"json": True})
    )
    data = json.loads(await materialize(out))["envelopes"]
    assert [d["subject"] for d in data] == ["alpha", "beta"]
    assert all("body_text" not in d and "body_html" not in d for d in data)


@pytest.mark.asyncio
async def test_nothing_matched_skips_the_header_fetch(patched, monkeypatch):
    async def no_uids(accessor, folder, criteria, budget=None):
        return []

    async def boom(accessor, folder, uids):
        raise AssertionError("fetch_headers must not run for zero uids")

    monkeypatch.setitem(
        search_envelopes.__globals__, "list_message_uids", no_uids
    )
    monkeypatch.setitem(search_envelopes.__globals__, "fetch_headers", boom)
    out, _ = await search_envelopes(
        EMAIL, [], ["subject", "nothing"], Context(flags={"json": True})
    )
    assert json.loads(await materialize(out))["envelopes"] == []
