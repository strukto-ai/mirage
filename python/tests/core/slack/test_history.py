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

from mirage.core.slack.history import (
    fetch_messages_for_day,
    fetch_recent_messages,
    fetch_thread_messages,
    get_history_jsonl,
    get_thread_jsonl,
)
from mirage.core.slack.post import reply_to_thread
from mirage.core.time_range import TimeRange
from tests.fixtures.slack_workspace import HISTORY, REPLIES

# general's first day: the deploy at 00:01, then ben's coffee at 01:00.
FIRST = "1762128060.000001"


@pytest.mark.asyncio
async def test_get_history_jsonl(slack_workspace):
    # Slack answers newest first; the day's lines run oldest first.
    result = await get_history_jsonl(
        slack_workspace.accessor(), "C1", "2025-11-03", TimeRange()
    )
    lines = [json.loads(line) for line in result.decode().splitlines()]
    assert [m["text"] for m in lines] == [
        "the deploy is done at acme",
        "coffee is ready",
    ]


@pytest.mark.asyncio
async def test_get_history_empty(slack_workspace):
    result = await get_history_jsonl(
        slack_workspace.accessor(), "C1", "2025-11-10", TimeRange()
    )
    assert result == b""


@pytest.mark.asyncio
async def test_messages_after_a_ts_start_past_it(slack_workspace):
    found = await fetch_messages_for_day(
        slack_workspace.accessor(),
        "C1",
        "2025-11-03",
        TimeRange(),
        after=FIRST,
    )
    assert [m["text"] for m in found] == ["coffee is ready"]
    [params] = await slack_workspace.run.params("GET", HISTORY)
    assert params["oldest"] == FIRST


@pytest.mark.asyncio
async def test_a_thread_reads_its_parent_and_newest_replies(slack_workspace):
    accessor = slack_workspace.accessor()
    for text in ("one", "two"):
        await reply_to_thread(accessor, "C1", FIRST, text)
    thread = await fetch_thread_messages(accessor, "C1", FIRST)
    assert [m["text"] for m in thread] == [
        "the deploy is done at acme",
        "one",
        "two",
    ]
    [newest] = await fetch_thread_messages(accessor, "C1", FIRST, limit=1)
    assert newest["text"] == "two"


@pytest.mark.asyncio
async def test_a_thread_asks_for_nothing_past_the_mounts_end(slack_workspace):
    # A reply sent now is past a mount that ends with 2025.
    accessor = slack_workspace.accessor()
    await reply_to_thread(accessor, "C1", FIRST, "late")
    body = await get_thread_jsonl(
        accessor, "C1", FIRST, TimeRange(end=1767225600.0)
    )
    assert [json.loads(line)["text"] for line in body.splitlines()] == [
        "the deploy is done at acme"
    ]
    [params] = await slack_workspace.run.params("GET", REPLIES)
    assert params["latest"] == "1767225600.000000"


@pytest.mark.asyncio
async def test_a_thread_past_one_page_is_whole(slack_workspace):
    # Slack opens every page with the parent, and loses a reply at a page's
    # end when only ``oldest`` bounds it.
    accessor = slack_workspace.accessor()
    sent = [
        (await reply_to_thread(accessor, "C1", FIRST, f"reply {n}"))["ts"]
        for n in range(205)
    ]
    thread = await fetch_thread_messages(accessor, "C1", FIRST, limit=300)
    assert [m["ts"] for m in thread] == [FIRST, *sent]
    later = await fetch_thread_messages(
        accessor, "C1", FIRST, limit=300, after=sent[0]
    )
    assert [m["ts"] for m in later] == sent[1:]


@pytest.mark.asyncio
async def test_recent_messages_stay_within_their_bounds(slack_workspace):
    accessor = slack_workspace.accessor()
    found = await fetch_recent_messages(accessor, "C1", 100)
    after, before = found[0]["ts"], found[2]["ts"]
    between = await fetch_recent_messages(accessor, "C1", 100, after, before)
    assert [m["ts"] for m in between] == [found[1]["ts"]]
