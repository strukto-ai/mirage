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
from collections.abc import Iterable, Mapping
from typing import Any, Protocol
from urllib.parse import unquote

from mocks.errors import Refused

API = "/api/"
DOWNLOADS = "/files/download/"
# The Slack methods that change nothing.
READS = frozenset(
    {
        "api.test",
        "auth.test",
        "chat.getPermalink",
        "chat.scheduledMessages.list",
        "conversations.history",
        "conversations.info",
        "conversations.list",
        "conversations.members",
        "conversations.replies",
        "emoji.list",
        "files.list",
        "reactions.get",
        "search.all",
        "search.files",
        "search.messages",
        "users.info",
        "users.list",
        "users.lookupByEmail",
    }
)
Row = Mapping[str, Any]


def channel_row(channel: Row) -> dict[str, Any]:
    """A conversation as the mock keeps it. The mock's bot is in none: a
    person's token reads what they are a member of.

    Args:
        channel (Row): the published one.
    """
    members = channel["members"]
    kind = "channel"
    if channel["is_im"]:
        kind = "im"
    elif channel["is_mpim"]:
        kind = "mpim"
    row = {
        "id": channel["id"],
        "name": "" if kind == "im" else channel["name"] or channel["id"],
        "kind": kind,
        "created": int(float(channel["created"])),
        "isPrivate": channel["is_private"],
        "isArchived": channel["is_archived"],
        "topic": channel["topic"] or "",
        "purpose": channel["purpose"] or "",
        "membersJson": members,
        "isMember": False,
    }
    if kind != "channel" and members:
        # Mirage names a DM's folder after this member, a group's too.
        row["dmUserId"] = members[-1]
    return row


def slack_rows(
    users: Iterable[Row], channels: Iterable[Row], messages: Iterable[Row]
) -> dict[str, list[dict[str, Any]]]:
    """The mock's rows of a workspace, from the published ones.

    Args:
        users (Iterable[Row]): its people.
        channels (Iterable[Row]): its channels, DMs and group DMs.
        messages (Iterable[Row]): their messages.
    """
    return {
        "users": [
            {
                "id": u["id"],
                "name": u["name"] or u["id"],
                "realName": u["real_name"] or u["name"] or u["id"],
                "displayName": u["display_name"],
                "email": u["email"] or "",
                "tz": u["timezone"],
                "isAdmin": u["is_admin"],
                "isBot": u["is_bot"],
                "deleted": u["deleted"],
            }
            for u in users
        ],
        "channels": [channel_row(c) for c in channels],
        "messages": [
            {
                "channelId": m["channel"],
                "ts": m["ts"],
                "userId": m["user"] or m.get("bot_id") or "",
                "text": m["text"],
                "subtype": m["subtype"],
                "threadTs": m["thread_ts"],
                "reactionsJson": m["reactions"],
            }
            for m in sorted(messages, key=lambda m: float(m["ts"]))
        ],
        "files": [],
        "shares": [],
    }


class Workspace(Protocol):
    """A workspace's people, each ID by their email."""

    people: dict[str, str]


class Reads:
    """What the Slack mock's proxy lets through: a read, as the person whose
    email the token names. What the CLI writes goes to the gateway before
    this (``SlackWrites``).

    Args:
        workspace (Workspace): the workspace.
    """

    def __init__(self, workspace: Workspace) -> None:
        self.workspace = workspace

    async def __call__(
        self,
        method: str,
        path: str,
        headers: list[tuple[str, str]],
        query: str = "",
    ) -> list[tuple[str, str]]:
        """The headers a read goes on with.

        Args:
            method (str): the request's method.
            path (str): its path.
            headers (list[tuple[str, str]]): its headers.
            query (str): unused.

        Raises:
            Refused: it is no read, or its token names no one.
        """
        download = method == "GET" and path.startswith(DOWNLOADS)
        if path.removeprefix(API) not in READS and not (
            download and ".." not in unquote(path)
        ):
            raise refusal("missing_scope")
        kept = [h for h in headers if h[0].lower() != "authorization"]
        _, user = sender(self.workspace, headers)
        return [*kept, ("authorization", f"Bearer xoxp-default.{user}")]


def sender(
    workspace: Workspace, headers: list[tuple[str, str]]
) -> tuple[str, str]:
    """Who a request's token names: their email, as it spells it, and ID.

    Args:
        workspace (Workspace): the workspace.
        headers (list[tuple[str, str]]): the request's headers.

    Raises:
        Refused: it names no one.
    """
    token = next((v for k, v in headers if k.lower() == "authorization"), "")
    email = token.removeprefix("Bearer xoxp-")
    if email.lower() not in workspace.people:
        raise refusal("invalid_auth")
    return email, workspace.people[email.lower()]


def refusal(error: str) -> Refused:
    """A refusal as Slack answers one, with a 200.

    Args:
        error (str): Slack's error code.
    """
    return Refused(200, json.dumps({"ok": False, "error": error}))
