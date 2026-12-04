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

from typing import Any

from mirage.accessor.slack import SlackAccessor
from mirage.core.slack.client import slack_post


async def schedule_message(
    accessor: SlackAccessor,
    channel_id: str,
    text: str,
    post_at: int,
    thread_ts: str | None = None,
) -> dict[str, Any]:
    """Post a message later.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID, or a user's for their DM.
        text (str): message text.
        post_at (int): when, in Unix seconds.
        thread_ts (str | None): parent message ts, to reply in its thread.

    Returns:
        dict: API response.
    """
    body: dict[str, Any] = {
        "channel": channel_id,
        "text": text,
        "post_at": post_at,
    }
    if thread_ts:
        body["thread_ts"] = thread_ts
    return await slack_post(accessor, "chat.scheduleMessage", body)


async def list_scheduled_messages(
    accessor: SlackAccessor, channel_id: str | None = None
) -> list[dict[str, Any]]:
    """The messages waiting to be posted.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str | None): only this channel's.
    """
    body: dict[str, Any] = {"channel": channel_id} if channel_id else {}
    found: list[dict[str, Any]] = []
    while True:
        data = await slack_post(accessor, "chat.scheduledMessages.list", body)
        found.extend(data.get("scheduled_messages") or [])
        cursor = (data.get("response_metadata") or {}).get("next_cursor")
        if not cursor:
            return found
        body = {**body, "cursor": cursor}


async def delete_scheduled_message(
    accessor: SlackAccessor, channel_id: str, scheduled_id: str
) -> dict[str, Any]:
    """Cancel a message waiting to be posted.

    Args:
        accessor (SlackAccessor): Slack accessor.
        channel_id (str): channel ID.
        scheduled_id (str): the message's id, as scheduling it answered.

    Returns:
        dict: API response.
    """
    return await slack_post(
        accessor,
        "chat.deleteScheduledMessage",
        {"channel": channel_id, "scheduled_message_id": scheduled_id},
    )
