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
from abc import abstractmethod
from collections.abc import Awaitable, Callable, Mapping, MutableMapping
from typing import Any
from urllib.parse import parse_qsl, quote, unquote

import anyio
import httpx
import uvicorn
from constants import LOAD_SECONDS
from mcp import McpError
from mocks.errors import Refused
from services import MOCK_PORT, PROXIED_PORT
from sqlalchemy.exc import SQLAlchemyError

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
Headers = list[tuple[str, str]]
# What a request passes first: its method, path and headers, for the
# headers it goes on with. It raises ``Refused`` to answer it instead.
Gate = Callable[[str, str, Headers, str], Awaitable[Headers]]
# What makes a CLI's write with one of the benchmark's tools: a request's
# method, path, headers, query and body, for its answer, None for a request
# that goes on. It raises ``Refused`` as a gate does.
Writes = Callable[
    [str, str, Headers, str, bytes], Awaitable[httpx.Response | None]
]
# What asking the mock, the shared database or the gateway can fail with.
UNCHECKED = (httpx.HTTPError, McpError, OSError, SQLAlchemyError)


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
    """The mock's address for its callers (an agent's CLI and mount, the
    Docs and Sheets envs, Drive's own tools): each request goes on to the
    mock unchanged, but for what ``gate`` makes of it, and a share the mock
    made is handed to ``on_share`` before its answer goes back.

    Args:
        upstream (httpx.AsyncClient): the mock, at its own address.
        on_share (OnShare | None): what a share is handed to.
        gate (Gate | None): what each request passes first.
        elsewhere (Mapping[str, httpx.AsyncClient] | None): the mocks that
            answer an API in this one's place, by the part of a path that
            names it. Their own gates admit the request.
        writes (Writes | None): what makes a write in the mock's place.
    """

    def __init__(
        self,
        upstream: httpx.AsyncClient,
        on_share: OnShare | None = None,
        gate: Gate | None = None,
        elsewhere: Mapping[str, httpx.AsyncClient] | None = None,
        writes: Writes | None = None,
    ) -> None:
        self.upstream = upstream
        self.elsewhere = elsewhere or {}
        self.on_share = on_share
        self.gate = gate
        self.writes = writes

    async def admitted(
        self,
        method: str,
        path: str,
        headers: Headers,
        query: str,
        body: bytes,
    ) -> Headers | httpx.Response:
        """The headers a request goes on with, or the answer that ends it.

        Args:
            method (str): its method.
            path (str): its path.
            headers (Headers): its headers.
            query (str): its query string.
            body (bytes): its body.
        """
        try:
            if self.writes is not None:
                made = await self.writes(method, path, headers, query, body)
                if made is not None:
                    return made
            if self.gate is None:
                return headers
            return await self.gate(method, path, headers, query)
        except Refused as exc:
            status, text = exc.status, str(exc)
        except UNCHECKED as exc:
            logger.warning("a request could not be passed on (%r)", exc)
            status, text = (
                503,
                json.dumps({"ok": False, "error": "fatal_error"}),
            )
        return httpx.Response(
            status, text=text, headers={"content-type": "application/json"}
        )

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
        other = next(
            (c for at, c in self.elsewhere.items() if at in path), None
        )
        passed = (
            await self.admitted(scope["method"], path, headers, query, sent)
            if other is None
            else [h for h in headers if h[0].lower() != "host"]
        )
        if isinstance(passed, httpx.Response):
            answer = passed
        else:
            answer = await (other or self.upstream).request(
                scope["method"],
                f"{path}?{query}" if query else path,
                headers=passed,
                content=sent,
            )
        shared = SHARE.match(path) if self.on_share else None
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


class Proxied:
    """A service whose mock listens on this env's own loopback, behind a
    proxy at the address every caller has for it."""

    @abstractmethod
    def proxy(self, upstream: httpx.AsyncClient) -> Proxy:
        """The mock's address for every caller.

        Args:
            upstream (httpx.AsyncClient): the mock, at its own address.
        """

    def serve(self, transport: str = "streamable-http") -> None:
        """Serve the tools, and at the mock's address the proxy every
        caller of the mock goes through.

        Args:
            transport (str): the tools' transport; streamable HTTP is
                the one agent-env serves an env on.
        """
        if transport != "streamable-http":
            raise ValueError(f"this env serves no {transport} transport")
        if self.mcp is None:
            self.create_app()
        anyio.run(self.serving)

    async def serving(self) -> None:
        """Run the proxy beside the tools' server until that server
        stops, as it does on SIGTERM."""
        upstream = httpx.AsyncClient(
            base_url=f"http://127.0.0.1:{PROXIED_PORT}", timeout=LOAD_SECONDS
        )
        server = QuietServer(
            uvicorn.Config(
                self.proxy(upstream),
                host="0.0.0.0",
                port=MOCK_PORT,
                lifespan="off",
                log_level="warning",
            )
        )
        async with upstream, anyio.create_task_group() as group:
            group.start_soon(server.serve)
            await self.mcp.run_streamable_http_async()
            server.should_exit = True
