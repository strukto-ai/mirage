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
from datetime import date

import pytest

from mirage.accessor.outlook import OutlookAccessor, OutlookConfig
from mirage.core.outlook.messages import (
    EPOCH_DAY,
    FIELDS,
    get_message,
    list_messages,
    received_day,
    render,
    span_filter,
)
from mirage.core.outlook.messages import (
    mailbox as mailbox_url,
)
from tests.fixtures.outlook_mailbox import (
    INBOX,
    MESSAGE,
    MESSAGES,
    OutlookMailbox,
)


def test_render_keeps_graph_fields_in_one_order():
    message = {
        "@odata.etag": 'W/"1"',
        "body": {"contentType": "text", "content": "hi"},
        "isRead": False,
        "subject": "Hi",
        "id": "m1",
        "attachments": [],
    }
    assert json.loads(render(message)) == {
        "id": "m1",
        "subject": "Hi",
        "body": {"contentType": "text", "content": "hi"},
    }
    assert list(json.loads(render(message))) == ["id", "subject", "body"]


def test_render_spells_every_field_it_holds():
    assert len(FIELDS) == len(set(FIELDS))
    assert "isRead" not in FIELDS
    assert "categories" not in FIELDS


def test_received_day_is_the_utc_date():
    assert received_day({"receivedDateTime": "2026-01-05T23:59:59Z"}) == (
        "2026-01-05"
    )
    assert received_day({}) == EPOCH_DAY


def test_span_filter_is_half_open():
    assert span_filter(date(2026, 1, 5), date(2026, 1, 6)) == (
        "receivedDateTime ge 2026-01-05T00:00:00Z"
        " and receivedDateTime lt 2026-01-06T00:00:00Z"
    )


def test_mailbox_is_the_signed_in_user_or_a_named_one():
    me = OutlookAccessor(OutlookConfig(access_token="t"))
    assert mailbox_url(me) == "https://graph.microsoft.com/v1.0/me"
    guest = OutlookAccessor(
        OutlookConfig(access_token="t", user_id="ann_x.com#EXT#@t.com")
    )
    assert mailbox_url(guest) == (
        "https://graph.microsoft.com/v1.0/users/ann_x.com%23EXT%23%40t.com"
    )


@pytest.mark.asyncio
async def test_a_listing_asks_graph_for_text_bodies_and_stable_ids(
    mailbox: OutlookMailbox,
):
    await mailbox.run.record_requests("prefer")
    found = await list_messages(mailbox.accessor(), INBOX, 2)
    assert [m["subject"] for m in found] == [
        "Invoice 4471",
        "Server alert: worker-3",
    ]
    assert found[0]["body"]["contentType"] == "text"
    [asked] = await mailbox.run.params("GET", MESSAGES)
    assert asked["$top"] == "2"
    assert asked["$orderby"] == "receivedDateTime desc"
    assert asked["$expand"].startswith("attachments($select=")
    assert "$filter" not in asked
    [sent] = await mailbox.run.headers("GET", MESSAGES)
    assert sent["prefer"] == (
        'IdType="ImmutableId", outlook.body-content-type="text"'
    )


@pytest.mark.asyncio
async def test_a_span_is_a_received_filter(mailbox: OutlookMailbox):
    await mailbox.run.record_requests()
    span = (date(2026, 1, 5), date(2026, 1, 6))
    found = await list_messages(mailbox.accessor(), INBOX, 50, span)
    assert sorted(m["subject"] for m in found) == [
        "Q2 Budget Review",
        "Standup notes",
    ]
    [asked] = await mailbox.run.params("GET", MESSAGES)
    assert asked["$filter"] == span_filter(*span)


@pytest.mark.asyncio
async def test_a_read_renders_what_the_listing_rendered(
    mailbox: OutlookMailbox,
):
    accessor = mailbox.accessor()
    [listed] = [
        m
        for m in await list_messages(accessor, INBOX, 50)
        if m["subject"] == "Q2 Budget Review"
    ]
    await mailbox.run.record_requests()
    read = await get_message(accessor, listed["id"])
    assert render(read) == render(listed)
    assert await mailbox.routes() == [f"GET {MESSAGE}"]
