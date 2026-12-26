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
from typing import cast

from mirage.core.hierarchy.fs.readdir import held_pages
from mirage.core.render.json import compact_json_bytes
from mirage.core.slack.client import SlackClient
from mirage.core.slack.paginate import cursor_pages
from mirage.core.slack.transport import slack_get
from mirage.core.slack.types import SlackUser


def _is_real_user(m: SlackUser) -> bool:
    return (
        not m.get("deleted")
        and not m.get("is_bot")
        and m.get("id") != "USLACKBOT"
    )


async def list_users_stream(
    client: SlackClient, limit: int = 200
) -> AsyncIterator[list[SlackUser]]:
    """Page-streaming user list; yields filtered humans per page.

    Args:
        client (SlackClient): Slack client.
        limit (int): max per page.

    Yields:
        list[dict]: real users in one Slack page (bots, deleted, and
        slackbot are filtered out before yielding).
    """
    async for page in cursor_pages(
        client,
        "users.list",
        base_params={"limit": limit},
        items_key="members",
    ):
        yield [m for m in page if _is_real_user(m)]


async def list_users(
    client: SlackClient, limit: int = 200, stop_at: int | None = None
) -> list[SlackUser]:
    """List workspace users (eager; collects all pages, and none past the
    one that brings ``stop_at``).

    Args:
        client (SlackClient): Slack client.
        limit (int): max per page.
        stop_at (int | None): the most users a walk can still keep.

    Returns:
        list[dict]: user dicts.
    """
    return await held_pages(list_users_stream(client, limit=limit), stop_at)


def user_json_bytes(user: SlackUser) -> bytes:
    """Render one user object as its .json byte content.

    The single renderer behind both read and the readdir-time size.
    readdir sizes a user from the users.list member; read renders the
    users.info response. Sizing is exact only while those two payloads
    encode identically, which was verified live on 2026-08-01: every real
    user in a live workspace matched byte for byte, key order included.

    The integ battery cannot catch a regression here. The fake server
    builds users.list and users.info from one row through one helper, so
    they agree by construction; only a live call tests the assumption.

    Args:
        user (dict): user object from users.list or users.info.

    Returns:
        bytes: compact JSON encoding.
    """
    return compact_json_bytes(user)


async def get_user_profile(client: SlackClient, user_id: str) -> SlackUser:
    """Get a single user's profile.

    Args:
        client (SlackClient): Slack client.
        user_id (str): user ID.

    Returns:
        dict: user info.
    """
    data = await slack_get(client, "users.info", params={"user": user_id})
    return cast(SlackUser, data.get("user", {}))


async def list_channel_members(
    client: SlackClient, channel: str
) -> list[SlackUser]:
    """List the people in a channel.

    Args:
        client (SlackClient): Slack client.
        channel (str): channel ID.

    Returns:
        list[dict]: user dicts.
    """
    ids: set[str] = set()
    async for page in cursor_pages(
        client,
        "conversations.members",
        base_params={"channel": channel, "limit": 200},
        items_key="members",
    ):
        ids.update(cast(list[str], page))
    found: list[SlackUser] = []
    async for page in cursor_pages(
        client,
        "users.list",
        base_params={"limit": 200},
        items_key="members",
    ):
        found += [m for m in page if m.get("id") in ids]
    # users.list leaves out a member from another workspace, whom a
    # shared channel still counts.
    for outside in sorted(ids - {str(m.get("id")) for m in found}):
        found.append(await get_user_profile(client, outside))
    return [m for m in found if _is_real_user(m)]
