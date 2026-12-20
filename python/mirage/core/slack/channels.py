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
from typing import Any

from mirage.accessor.slack import SlackAccessor
from mirage.core.hierarchy.fs.readdir import held_pages
from mirage.core.slack.client import slack_post
from mirage.core.slack.paginate import cursor_pages
from mirage.core.slack.types import SlackChannel


def _channel_base_params(types: str, limit: int) -> dict[str, Any]:
    return {"types": types, "limit": limit, "exclude_archived": "true"}


def list_channels_stream(
    accessor: SlackAccessor,
    types: str = "public_channel,private_channel",
    limit: int = 200,
) -> AsyncIterator[list[SlackChannel]]:
    """Page-streaming variant: yields one Slack page per HTTP round-trip.

    Args:
        accessor (SlackAccessor): Slack accessor.
        types (str): channel types to list.
        limit (int): max per page.

    Yields:
        list[dict]: channels in one Slack page.
    """
    return cursor_pages(
        accessor,
        "conversations.list",
        base_params=_channel_base_params(types, limit),
        items_key="channels",
    )


async def list_channels(
    accessor: SlackAccessor,
    types: str = "public_channel,private_channel",
    limit: int = 200,
    stop_at: int | None = None,
) -> list[SlackChannel]:
    """List channels via conversations.list (eager; collects all pages,
    and none past the one that brings ``stop_at``).

    Args:
        accessor (SlackAccessor): Slack accessor.
        types (str): channel types to list.
        limit (int): max per page.
        stop_at (int | None): the most channels a walk can still keep.

    Returns:
        list[dict]: channel metadata dicts.
    """
    return await held_pages(
        list_channels_stream(accessor, types=types, limit=limit), stop_at
    )


async def list_dms(
    accessor: SlackAccessor, limit: int = 200
) -> list[SlackChannel]:
    """List direct messages via conversations.list (eager).

    Args:
        accessor (SlackAccessor): Slack accessor.
        limit (int): max per page.

    Returns:
        list[dict]: DM channel dicts.
    """
    return await list_channels(accessor, types="im,mpim", limit=limit)


async def conversation_id(accessor: SlackAccessor, target: str) -> str:
    """The conversation a read names: a channel or DM by its own id, or a
    person by theirs, whose DM is looked up.

    Args:
        accessor (SlackAccessor): Slack accessor.
        target (str): a conversation ID, or a user ID.
    """
    if not target.startswith(("U", "W")):
        return target
    async for page in list_channels_stream(accessor, types="im", limit=1000):
        for dm in page:
            if dm.get("user") == target:
                return dm["id"]
    raise ValueError(f"no direct message with {target}")


async def open_conversation(
    accessor: SlackAccessor, users: str
) -> dict[str, Any]:
    """Open a DM, or a group DM, with the people named.

    Args:
        accessor (SlackAccessor): Slack accessor.
        users (str): user IDs, comma-separated.

    Returns:
        dict: API response, whose ``channel`` holds the conversation's id.
    """
    return await slack_post(accessor, "conversations.open", {"users": users})
