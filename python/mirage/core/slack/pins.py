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

from mirage.core.slack.client import SlackClient
from mirage.core.slack.transport import slack_get, slack_post


async def pin_message(
    client: SlackClient, channel_id: str, timestamp: str
) -> dict[str, Any]:
    """Pin a message to its channel.

    Args:
        client (SlackClient): Slack client.
        channel_id (str): channel ID.
        timestamp (str): message ts.

    Returns:
        dict: API response.
    """
    return await slack_post(
        client,
        "pins.add",
        {"channel": channel_id, "timestamp": timestamp},
    )


async def unpin_message(
    client: SlackClient, channel_id: str, timestamp: str
) -> dict[str, Any]:
    """Remove a pin from a message.

    Args:
        client (SlackClient): Slack client.
        channel_id (str): channel ID.
        timestamp (str): message ts.

    Returns:
        dict: API response.
    """
    return await slack_post(
        client,
        "pins.remove",
        {"channel": channel_id, "timestamp": timestamp},
    )


async def list_pins(
    client: SlackClient, channel_id: str
) -> list[dict[str, Any]]:
    """List the pinned items of a channel.

    Args:
        client (SlackClient): Slack client.
        channel_id (str): channel ID.

    Returns:
        list[dict]: pinned items as the API reports them.
    """
    data = await slack_get(client, "pins.list", {"channel": channel_id})
    items = data.get("items")
    return items if isinstance(items, list) else []
