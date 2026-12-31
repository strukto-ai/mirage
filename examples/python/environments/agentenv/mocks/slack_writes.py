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

import hashlib
import json
import logging
from collections.abc import Callable
from typing import Any
from urllib.parse import parse_qsl

import httpx
from mocks.errors import ToolRefusal
from mocks.gateway import CallTool
from mocks.slack import API, Workspace, refusal, sender

logger = logging.getLogger(__name__)

# The longest name of a conversation.
NAME = 80
# Whether a message's links get previews: the mock shows none.
PREVIEWS = {"unfurl_links": None, "unfurl_media": None}
# Each write that is one tool's call: the tool, the argument each field of
# the request's body is (None for one that changes nothing here), and what of
# the tool's answer the API answers.
CALLS: dict[str, tuple[str, dict[str, str | None], tuple[str, ...]]] = {
    "chat.postMessage": (
        "slack_send_message",
        {
            "channel": "channel_id",
            "text": "message",
            "thread_ts": "thread_ts",
            "reply_broadcast": "reply_broadcast",
            **PREVIEWS,
        },
        ("channel", "ts", "message"),
    ),
    "chat.scheduleMessage": (
        "slack_schedule_message",
        {
            "channel": "channel_id",
            "text": "message",
            "post_at": "post_at",
            "thread_ts": "thread_ts",
            **PREVIEWS,
        },
        ("channel", "scheduled_message_id", "post_at"),
    ),
    "reactions.add": (
        "slack_add_reaction",
        {
            "channel": "channel_id",
            "timestamp": "message_ts",
            "name": "emoji",
        },
        (),
    ),
    "reactions.remove": (
        "slack_remove_reaction",
        {"channel": "channel", "timestamp": "ts", "name": "name"},
        (),
    ),
}
# The fields of a form that are no text to a tool.
FORM: dict[str, Callable[[str], int | bool]] = {
    "post_at": int,
    "reply_broadcast": {"true": True, "false": False}.__getitem__,
}


class SlackWrites:
    """The Slack CLI's writes, each made with the benchmark's tool that
    does it, at the gateway and as the person whose email the token names.

    Args:
        workspace (Workspace): the workspace.
        call (CallTool): the gateway's tools.
        mock (httpx.AsyncClient): the mock.
    """

    def __init__(
        self, workspace: Workspace, call: CallTool, mock: httpx.AsyncClient
    ) -> None:
        self.workspace = workspace
        self.call = call
        self.mock = mock

    async def __call__(
        self,
        method: str,
        path: str,
        headers: list[tuple[str, str]],
        query: str,
        body: bytes,
    ) -> httpx.Response | None:
        """The answer to a write, None for a request that is not one a tool
        does.

        Args:
            method (str): the request's method.
            path (str): its path.
            headers (list[tuple[str, str]]): its headers.
            query (str): its query string.
            body (bytes): its body.

        Raises:
            Refused: its token names no one, or it asks for what the tool
                can't do.
        """
        name = path.removeprefix(API)
        opens = name == "conversations.open"
        if method != "POST" or not (opens or name in CALLS):
            return None
        email, user = sender(self.workspace, headers)
        sent = fields_of(headers, body)
        try:
            if opens:
                said = await self.opened(email, user, sent)
            else:
                tool, fields, kept = CALLS[name]
                made = await self.call(email, tool, renamed(sent, fields))
                said = {k: made[k] for k in kept if k in made}
        except ToolRefusal as exc:
            return httpx.Response(200, json=refused(exc))
        return httpx.Response(200, json={"ok": True, **said})

    async def opened(
        self, email: str, user: str, sent: dict[str, Any]
    ) -> dict[str, Any]:
        """Open the DM, or the group DM, with some people.

        Args:
            email (str): who opens it.
            user (str): their ID.
            sent (dict[str, Any]): the request's body.
        """
        users = str(renamed(sent, {"users": "users"}).get("users", ""))
        others = {u.strip() for u in users.split(",")} - {"", user}
        if len(others) < 2:
            args = {"name": "", "is_im": True, "user_ids": [*others] or [user]}
        else:
            people = sorted({*others, user})
            name = f"mpdm-{'--'.join(people)}".lower()
            if len(name) > NAME:
                name = f"mpdm-{hashlib.sha256(name.encode()).hexdigest()}"
            args = {"name": name, "user_ids": people}
        try:
            made = await self.call(email, "slack_create_conversation", args)
        except ToolRefusal as exc:
            if refused(exc)["error"] != "name_taken":
                raise
            # The name is these people's own, so their group DM is there.
            held = await self.mock.post(
                f"{API}conversations.open",
                json={"users": ",".join(sorted(others))},
                headers={"authorization": f"Bearer xoxp-default.{user}"},
            )
            made = held.raise_for_status().json()
            if not made["ok"]:
                raise refusal(made["error"]) from exc
        return {"channel": {"id": made["channel"]["id"]}}


def fields_of(headers: list[tuple[str, str]], body: bytes) -> dict[str, Any]:
    """A request's fields. A form's are all text, so those a tool takes as
    another kind are read as it.

    Args:
        headers (list[tuple[str, str]]): the request's headers.
        body (bytes): its body, a form or JSON.

    Raises:
        Refused: they can't be read.
    """
    kind = next((v for k, v in headers if k.lower() == "content-type"), "")
    if kind.startswith("application/x-www-form-urlencoded"):
        try:
            form = dict(parse_qsl(body.decode(), keep_blank_values=True))
            return {k: FORM.get(k, str)(v) for k, v in form.items()}
        except (ValueError, KeyError) as exc:
            raise refusal("invalid_arguments") from exc
    try:
        sent = json.loads(body)
    except ValueError as exc:
        raise refusal("invalid_json") from exc
    if not isinstance(sent, dict):
        raise refusal("invalid_arguments")
    return sent


def renamed(
    sent: dict[str, Any], fields: dict[str, str | None]
) -> dict[str, Any]:
    """A request's body as a tool's arguments.

    Args:
        sent (dict[str, Any]): the body.
        fields (dict[str, str | None]): the argument each field is, None
            for one to leave out.

    Raises:
        Refused: it has a field the tool has no argument for.
    """
    if not sent.keys() <= fields.keys():
        raise refusal("invalid_arguments")
    return {name: v for k, v in sent.items() if (name := fields[k])}


def refused(exc: ToolRefusal) -> dict[str, Any]:
    """A tool's refusal as Slack answers it.

    Args:
        exc (ToolRefusal): the refusal.
    """
    try:
        said = json.loads(str(exc))
    except ValueError:
        said = None
    if isinstance(said, dict) and isinstance(said.get("error"), str):
        return {"ok": False, **said}
    logger.debug("the gateway refused a Slack write (%s)", exc)
    return {"ok": False, "error": "restricted_action"}
