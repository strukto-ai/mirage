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

from typing import Any, cast
from urllib.parse import quote

from mirage.core.discord.client import DiscordClient
from mirage.core.discord.transport import discord_request
from mirage.shell.bytes import lossy_text


async def add_reaction(
    client: DiscordClient, channel_id: str, message_id: str, emoji: str
) -> None:
    """Add a reaction to a message.

    Args:
        client (DiscordClient): Discord client.
        channel_id (str): channel ID.
        message_id (str): message ID.
        emoji (str): emoji name or unicode.
    """
    encoded = quote(lossy_text(emoji), safe="")
    await discord_request(
        client,
        "PUT",
        f"/channels/{channel_id}/messages"
        f"/{message_id}/reactions/{encoded}/@me",
    )


async def message_reactions(
    client: DiscordClient, channel_id: str, message_id: str
) -> list[dict[str, Any]]:
    """The reactions on a message; Discord leaves the field out when none.

    Args:
        client (DiscordClient): Discord client.
        channel_id (str): channel ID.
        message_id (str): message ID.
    """
    message = cast(
        dict[str, Any],
        await discord_request(
            client, "GET", f"/channels/{channel_id}/messages/{message_id}"
        ),
    )
    return cast(list[dict[str, Any]], message.get("reactions", []))
