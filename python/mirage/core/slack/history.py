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

import sys
from collections.abc import AsyncGenerator
from contextlib import aclosing
from functools import partial
from typing import cast

from mirage.accessor.slack import SlackAccessor
from mirage.cache.index.scope import sole_command_started
from mirage.core.render.json import jsonl_bytes
from mirage.core.slack.client import slack_get
from mirage.core.slack.paginate import cursor_pages
from mirage.core.slack.types import SlackMessage
from mirage.core.time_range import TimeRange

# The most replies asked for at once, and a ts after every message.
MAX_REPLIES = 200
END_OF_TIME = "9999999999"


async def stream_messages_for_day(
    accessor: SlackAccessor,
    channel_id: str,
    date_str: str,
    scope: TimeRange,
    limit: int = 200,
    after: str | None = None,
    last_day: str | None = None,
) -> AsyncGenerator[list[SlackMessage], None]:
    """Page-streaming history for a channel-day, or a run of days.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        date_str (str): date in YYYY-MM-DD format.
        scope (TimeRange): the mount's time scope, clipping the day.
        limit (int): max per page.
        after (str | None): only the messages after this ``ts``.
        last_day (str | None): the last day of a run read as one, the
            day itself when None.

    Yields:
        list[dict]: messages in one Slack page (unsorted; the eager
        wrapper sorts at the end).
    """
    oldest, _ = scope.day_bounds(date_str)
    _, latest = scope.day_bounds(last_day or date_str)
    if oldest >= latest:
        return
    async for page in cursor_pages(
        accessor,
        "conversations.history",
        base_params={
            "channel": channel_id,
            "oldest": after if after is not None else f"{oldest:.6f}",
            "latest": f"{latest:.6f}",
            "limit": limit,
            "inclusive": "true",
        },
        items_key="messages",
    ):
        yield [
            message
            for message in page
            if oldest <= float(message["ts"]) < latest
            and (after is None or float(message["ts"]) > float(after))
        ]


async def fetch_messages_for_day(
    accessor: SlackAccessor,
    channel_id: str,
    date_str: str,
    scope: TimeRange,
    after: str | None = None,
) -> list[SlackMessage]:
    """Fetch all messages for a date as parsed dicts (eager).

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        date_str (str): date in YYYY-MM-DD format.
        scope (TimeRange): the mount's time scope, clipping the day.
        after (str | None): only the messages after this ``ts``.

    Returns:
        list[dict]: messages sorted by ts ascending.
    """
    messages: list[SlackMessage] = []
    async for page in stream_messages_for_day(
        accessor, channel_id, date_str, scope, after=after
    ):
        messages.extend(page)
    messages.sort(key=lambda m: float(m.get("ts", "0")))
    return messages


async def get_history_jsonl(
    accessor: SlackAccessor, channel_id: str, date_str: str, scope: TimeRange
) -> bytes:
    """Fetch channel messages for a specific date as JSONL.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        date_str (str): date in YYYY-MM-DD format.
        scope (TimeRange): the mount's time scope, clipping the day.

    Returns:
        bytes: JSONL-encoded messages.
    """
    messages = await fetch_messages_for_day(
        accessor, channel_id, date_str, scope
    )
    return jsonl_bytes(messages)


def _bounds(after: str | None, before: str | None) -> dict[str, str]:
    """The bounds of a read that starts from its newest message.

    With ``oldest`` alone Slack starts from the oldest instead, and a thread
    then loses a reply at each page's end, so ``latest`` always goes with it.
    """
    out = {"latest": before} if before else {}
    return {"latest": END_OF_TIME, **out, "oldest": after} if after else out


async def fetch_thread_messages(
    accessor: SlackAccessor,
    channel_id: str,
    thread_ts: str,
    limit: int = 20,
    after: str | None = None,
    before: str | None = None,
) -> list[SlackMessage]:
    """Fetch the most recent messages of a thread, its parent among them.

    Slack opens every page with the parent, whatever the bounds.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        thread_ts (str): parent message ts.
        limit (int): maximum number of messages.
        after (str | None): only messages after this ts.
        before (str | None): only messages before this ts.

    Returns:
        list[dict]: messages sorted by ts ascending.
    """
    within = _bounds(after, before)
    found: dict[str, SlackMessage] = {}
    pages = cursor_pages(
        accessor,
        "conversations.replies",
        base_params={
            "channel": channel_id,
            "ts": thread_ts,
            "limit": min(max(limit, 1), MAX_REPLIES),
            **within,
        },
        items_key="messages",
    )
    async with aclosing(pages):
        async for page in pages:
            found.update({message["ts"]: message for message in page})
            if len(found) > limit:
                break
    first = float(within.get("oldest", 0))
    last = float(within.get("latest", END_OF_TIME))
    messages = [m for m in found.values() if first < float(m["ts"]) < last]
    messages.sort(key=lambda m: float(m["ts"]))
    return messages[max(len(messages) - limit, 0) :]


async def get_thread_jsonl(
    accessor: SlackAccessor, channel_id: str, thread_ts: str, scope: TimeRange
) -> bytes:
    """A whole thread as JSONL, its parent first.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        thread_ts (str): parent message ts.
        scope (TimeRange): the mount's time scope, clipping the replies.
    """
    start, end = scope.clip(0, float(END_OF_TIME))
    messages = await fetch_thread_messages(
        accessor,
        channel_id,
        thread_ts,
        limit=sys.maxsize,
        before=f"{end:.6f}" if end < float(END_OF_TIME) else None,
    )
    return jsonl_bytes([m for m in messages if start <= float(m["ts"]) < end])


async def _kept_thread(
    accessor: SlackAccessor, channel_id: str, thread_ts: str
) -> bytes:
    """A thread as JSONL: the one the running command already read, else
    read now and kept for that command. Outside any command nothing is
    kept, since no command bounds how long the thread would be served.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        thread_ts (str): parent message ts.
    """
    fetch = partial(
        get_thread_jsonl, accessor, channel_id, thread_ts, accessor.time_range
    )
    started = sole_command_started()
    if started is None:
        return await fetch()
    key = (started, channel_id, thread_ts)
    if accessor.sized_thread_key != key:
        accessor.sized_thread.clear()
        accessor.sized_thread_key = key
    return await accessor.sized_thread.get(key, fetch)


async def sized_thread_jsonl(
    accessor: SlackAccessor, channel_id: str, thread_ts: str
) -> bytes:
    """A thread as JSONL for the size its stat reports, kept for the read
    of it that follows in the same command.

    A command stats a file, often more than once, and then reads it, so
    only the last thread sized is kept, only for the command that sized
    it, and for at most ``LISTING_TRUST_WINDOW`` seconds (none under
    ``fresh``). That command's later stats and its read take it instead
    of reading the thread again.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        thread_ts (str): parent message ts.
    """
    return await _kept_thread(accessor, channel_id, thread_ts)


async def read_thread_jsonl(
    accessor: SlackAccessor, channel_id: str, thread_ts: str
) -> bytes:
    """A thread as JSONL for its read: the one the running command's stat
    just read (``sized_thread_jsonl``), else read now. Either way the
    thread is no longer kept.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        thread_ts (str): parent message ts.
    """
    body = await _kept_thread(accessor, channel_id, thread_ts)
    accessor.sized_thread.clear()
    return body


async def fetch_recent_messages(
    accessor: SlackAccessor,
    channel_id: str,
    limit: int = 20,
    after: str | None = None,
    before: str | None = None,
) -> list[SlackMessage]:
    """Fetch the most recent messages of a channel (one API page).

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        limit (int): maximum number of messages.
        after (str | None): only messages after this ts.
        before (str | None): only messages before this ts.

    Returns:
        list[dict]: messages sorted by ts ascending.
    """
    data = await slack_get(
        accessor,
        "conversations.history",
        {"channel": channel_id, "limit": limit, **_bounds(after, before)},
    )
    messages = data.get("messages")
    items: list[SlackMessage] = (
        [cast(SlackMessage, m) for m in messages if isinstance(m, dict)]
        if isinstance(messages, list)
        else []
    )
    items.sort(key=lambda m: float(m.get("ts", "0")))
    return items
