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

import contextlib
import json
import logging
import re
from collections.abc import Awaitable, Callable, MutableMapping
from typing import Any
from urllib.parse import parse_qsl, quote, unquote

import httpx
import uvicorn

logger = logging.getLogger(__name__)

# Drive's ``permissions.create``.
SHARE = re.compile(r"^/drive/v3/files/([^/?]+)/permissions$")
# What is the connection's own, and what httpx already decoded.
DROPPED = frozenset(
    {
        b"connection",
        b"content-encoding",
        b"content-length",
        b"keep-alive",
        b"transfer-encoding",
    }
)

# The statuses whose answer carries no Content-Length.
BODILESS = frozenset({204, 304})

Scope = MutableMapping[str, Any]
Message = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[Message]]
Send = Callable[[Message], Awaitable[None]]
# What a share is handed to: the request's Authorization, the file's ID,
# the permission the mock answered and the request's query.
OnShare = Callable[[str, str, dict, dict[str, str]], Awaitable[None]]


async def received(receive: Receive) -> bytes | None:
    """A request's whole body, None when its client went away first.

    Args:
        receive (Receive): the body's messages.
    """
    chunks = []
    while True:
        message = await receive()
        if message["type"] == "http.disconnect":
            return None
        chunks.append(message.get("body", b""))
        if not message.get("more_body", False):
            return b"".join(chunks)


class Proxy:
    """The mock's address for every caller (an agent's CLI and mount, the
    Docs and Sheets envs, this env's own tools): each request goes on to
    the mock unchanged, and a share the mock made is handed to
    ``on_share`` before its answer goes back.

    Args:
        upstream (httpx.AsyncClient): the mock, at its own address.
        on_share (OnShare): what a share is handed to.
    """

    def __init__(self, upstream: httpx.AsyncClient, on_share: OnShare) -> None:
        self.upstream = upstream
        self.on_share = on_share

    async def __call__(
        self, scope: Scope, receive: Receive, send: Send
    ) -> None:
        """Answer one HTTP request with the mock's answer.

        Args:
            scope (Scope): the request.
            receive (Receive): its body's messages.
            send (Send): where the answer goes.
        """
        if scope["type"] != "http":
            return
        sent = await received(receive)
        if sent is None:
            return
        raw = scope.get("raw_path") or quote(scope["path"]).encode()
        path = raw.split(b"?", 1)[0].decode("latin-1")
        query = scope["query_string"].decode("latin-1")
        headers = [
            (k.decode("latin-1"), v.decode("latin-1"))
            for k, v in scope["headers"]
            if k.lower() not in DROPPED
        ]
        answer = await self.upstream.request(
            scope["method"],
            f"{path}?{query}" if query else path,
            headers=headers,
            content=sent,
        )
        shared = SHARE.match(path)
        if scope["method"] == "POST" and shared and answer.is_success:
            await self.tell(shared.group(1), headers, query, sent, answer)
        content = answer.content
        kept = [
            (k, v) for k, v in answer.headers.raw if k.lower() not in DROPPED
        ]
        size = str(len(content))
        if scope["method"] == "HEAD":
            size = answer.headers.get("content-length", size)
        if answer.status_code not in BODILESS:
            kept.append((b"content-length", size.encode()))
        await send(
            {
                "type": "http.response.start",
                "status": answer.status_code,
                "headers": kept,
            }
        )
        await send({"type": "http.response.body", "body": content})

    async def tell(
        self,
        file_id: str,
        headers: list[tuple[str, str]],
        query: str,
        sent: bytes,
        answer: httpx.Response,
    ) -> None:
        """Hand the share ``answer`` made to ``on_share``: the permission
        the request asked for, with what the answer says over it, since
        Drive answers only the fields asked for and by default no
        address. A share whose email fails is logged and stays made.

        Args:
            file_id (str): the shared file, as the path spells it.
            headers (list[tuple[str, str]]): the request's headers.
            query (str): the request's query string.
            sent (bytes): the request's body.
            answer (httpx.Response): the mock's answer.
        """
        authorization = next(
            (v for k, v in headers if k.lower() == "authorization"), ""
        )
        try:
            asked = json.loads(sent) if sent else {}
            made = answer.json()
            await self.on_share(
                authorization,
                unquote(file_id),
                {**asked, **made} if isinstance(asked, dict) else made,
                dict(parse_qsl(query)),
            )
        except (httpx.HTTPError, json.JSONDecodeError, LookupError) as exc:
            logger.debug("no email for a share of %s (%r)", file_id, exc)


class QuietServer(uvicorn.Server):
    """A server that leaves the process's signals to the one beside it,
    and stops when that one does."""

    def capture_signals(self) -> contextlib.AbstractContextManager[None]:
        """No signal handlers of its own."""
        return contextlib.nullcontext()
