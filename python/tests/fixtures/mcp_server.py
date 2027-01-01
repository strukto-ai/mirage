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

import asyncio
import base64
import gzip
import json
import zlib
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any, Literal
from uuid import uuid4

import anyio
import uvicorn
from mcp import types
from mcp.server.context import ServerRequestContext
from mcp.server.lowlevel import Server
from mcp.shared.exceptions import MCPError
from mcp.types.version import MODERN_PROTOCOL_VERSIONS
from sse_starlette.sse import AppStatus
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from mirage.core.mcp.constants import MAX_REPLY, SKILLS_EXTENSION
from mirage.core.mcp.types import ListSkillsResult, Skill, SkillFile
from mirage.types import JsonValue

TOKEN = "fixture-token"
API_KEY = "fixture-key"
PAGE = 2
TITLE = "Fixture Tools"

TOOLS = [
    types.Tool(
        name="list_items",
        description="List the items.\nEvery item, oldest first.",
        input_schema={"type": "object", "properties": {}},
        annotations=types.ToolAnnotations(read_only_hint=True),
    ),
    types.Tool(
        name="add_item",
        description="Add an item.",
        input_schema={
            "type": "object",
            "properties": {"name": {"type": "string"}},
            "required": ["name"],
        },
    ),
    types.Tool(
        name="fail_always",
        description="Always fails.",
        input_schema={"type": "object"},
    ),
    types.Tool(
        name="wait_forever",
        description="Never answers.",
        input_schema={"type": "object"},
    ),
    types.Tool(
        name="echo_args",
        description="Echo the arguments back.",
        input_schema={"type": "object"},
    ),
]

# A tool whose structured answer, the ``value`` it is given, need not be an
# object, which only the newest protocol takes.
ECHO_VALUE = types.Tool(
    name="echo_value",
    description="Echo one value back.",
    input_schema={"type": "object", "properties": {"value": {}}},
    output_schema={
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "anyOf": [
            {"type": "array", "items": {"$ref": "#/$defs/item"}},
            {"type": "object"},
        ],
        "$defs": {"item": {"type": "number"}},
    },
)


@dataclass
class FakeMCP:
    """A running fixture server and what it saw.

    Args:
        url (str): the streamable-HTTP endpoint.
        requests (list[dict[str, str]]): one entry per HTTP request,
            with its method, path, MCP method, MCP session id, the auth
            headers it carried and the encodings it accepts.
        speaks (Literal["sessions", "stateless", "newest"]): the 2025
            handshake with a session per client, that protocol with no
            sessions and no heed to the version a request names, or the
            2026-07-28 protocol beside the handshake.
        results (dict[str, dict[str, Any]]): MCP methods answered in the
            newest protocol with just this result.
        templates (bool): it has a listing of resource templates where it
            serves resources.
        refused (dict[str, int]): MCP methods answered with a bare HTTP
            status, with a 400 that carries a JSON-RPC error under the
            request's id, for a negative code, or never, for 0.
        outside (int): the status a server with sessions refuses a
            request of the newest protocol with, which is in none.
        orphans (set[str] | None): the sessions it opened for such
            requests and nobody ended, as the Python SDK's servers before
            2026-07-28 open one for each; None opens none.
        header (str | None): a header without which the newest protocol
            has it refuse a call, having run nothing.
        started (list[str]): tools whose call began.
        cancelled (list[str]): tools whose call was abandoned.
        expired (set[str]): MCP session ids answered 404 from now on.
        pages (int | None): list the tools over exactly this many pages,
            empty past the last tool.
        repeating (bool): every tool page is the first, naming itself
            as the next.
        page_delay (float): seconds each tool page waits before it
            answers.
        hung_delete (bool): a DELETE, which ends an MCP session, is not
            answered until this is cleared.
        hung_rpc (str | None): a method whose POST is held until
            disconnect, setting ``received`` on arrival.
        down (bool): every request is answered 503.
        oversized (dict[str, str]): MCP methods answered with a body
            past the reply cap, of the content type each maps to.
        encoding (str | None): ``tools/call`` is answered with the
            text ``inflated``, gzip-compressed and labelled with this
            content encoding, whatever the client accepts.
        padding (int): bytes of ``_meta`` padding in that answer, which
            no rendering prints.
        issue (list[str]): access tokens ``/token`` hands out first, in
            order, before ``TOKEN``; one that is not ``TOKEN`` is refused.
        grants (list[str]): each token request's form body, as sent.
        grant_delay (float): seconds ``/token`` waits before it answers.
        damage (str | None): ``truncated``, ``garbled`` or ``trailing``
            (bytes after the end) spoils that answer's compressed body,
            sent as one chunk.
    """

    url: str
    requests: list[dict[str, str]] = field(default_factory=list)
    speaks: Literal["sessions", "stateless", "newest"] = "sessions"
    results: dict[str, dict[str, Any]] = field(default_factory=dict)
    templates: bool = True
    refused: dict[str, int] = field(default_factory=dict)
    outside: int = 400
    orphans: set[str] | None = None
    header: str | None = None
    started: list[str] = field(default_factory=list)
    cancelled: list[str] = field(default_factory=list)
    expired: set[str] = field(default_factory=set)
    pages: int | None = None
    repeating: bool = False
    page_delay: float = 0.0
    hung_delete: bool = False
    hung_rpc: str | None = None
    received: asyncio.Event = field(default_factory=asyncio.Event)
    down: bool = False
    oversized: dict[str, str] = field(default_factory=dict)
    encoding: str | None = None
    padding: int = 0
    damage: str | None = None
    issue: list[str] = field(default_factory=list)
    grants: list[str] = field(default_factory=list)
    grant_delay: float = 0.0

    def opens(self) -> int:
        """How many clients connected: each sends ``initialize`` once."""
        return sum(1 for r in self.requests if r["mcp"] == "initialize")

    def methods(self) -> list[str]:
        """The MCP methods it was sent, in order."""
        return [r["mcp"] for r in self.requests if r["method"] == "POST"]

    def bearer_config(self) -> dict[str, JsonValue]:
        """An MCP CLI config that reaches this server with its token."""
        return {"url": self.url, "auth": {"type": "bearer", "token": TOKEN}}

    def expire(self) -> None:
        """Answer 404 to every MCP session seen so far, as a server
        that restarted or timed them out does."""
        self.expired |= {r["session"] for r in self.requests if r["session"]}


def _text(text: str, error: bool = False) -> types.CallToolResult:
    return types.CallToolResult(
        content=[types.TextContent(type="text", text=text)], is_error=error
    )


# What a server served with ``catalog`` lists beside its tools: two
# resources (one text, one a PNG blob), a template, and one prompt.
RESOURCES = [
    types.Resource(
        uri="items://catalog/apple.txt",
        name="apple",
        mime_type="text/plain",
        size=6,
    ),
    types.Resource(uri="items://logo.png", name="logo", mime_type="image/png"),
]
TEMPLATES = [
    types.ResourceTemplate(
        uri_template="items://catalog/{name}.txt", name="item"
    )
]
LOGO = "iVBORw=="
# What a server served with ``skills`` answers to ``skills/list`` (SEP-2640),
# and reads: one skill with a supporting file that no resource listing
# names, one at a nested path whose files the server does not list.
SKILL_TEXTS = {
    "skill://triage/SKILL.md": "# triage\n",
    "skill://triage/notes/labels.md": "bug\n",
    "skill://acme/billing/refunds/SKILL.md": "# refunds\n",
}
SKILLS = [
    Skill(
        uri="skill://triage/SKILL.md",
        resources=[
            SkillFile(uri=uri, size=len(SKILL_TEXTS[uri]))
            for uri in (
                "skill://triage/SKILL.md",
                "skill://triage/notes/labels.md",
            )
        ],
    ),
    Skill(uri="skill://acme/billing/refunds/SKILL.md", resources="dynamic"),
]
PROMPTS = [
    types.Prompt(
        name="summarize",
        description="Summarize an item.",
        arguments=[
            types.PromptArgument(name="item", required=True),
            types.PromptArgument(name="tone"),
        ],
    )
]


def _catalog(fake: FakeMCP) -> dict[str, Any]:
    """The resource and prompt hooks of a server served with ``catalog``."""

    async def list_resources(
        ctx: ServerRequestContext[Any],
        params: types.PaginatedRequestParams | None,
    ) -> types.ListResourcesResult:
        return types.ListResourcesResult(resources=RESOURCES)

    async def list_templates(
        ctx: ServerRequestContext[Any],
        params: types.PaginatedRequestParams | None,
    ) -> types.ListResourceTemplatesResult:
        if not fake.templates:
            raise MCPError(types.METHOD_NOT_FOUND, "Method not found")
        return types.ListResourceTemplatesResult(resource_templates=TEMPLATES)

    async def read_resource(
        ctx: ServerRequestContext[Any], params: types.ReadResourceRequestParams
    ) -> types.ReadResourceResult:
        uri = str(params.uri)
        if uri == "items://logo.png":
            contents: list[
                types.TextResourceContents | types.BlobResourceContents
            ] = [
                types.BlobResourceContents(
                    uri=uri, mime_type="image/png", blob=LOGO
                )
            ]
        elif uri in SKILL_TEXTS:
            contents = [
                types.TextResourceContents(
                    uri=uri, mime_type="text/markdown", text=SKILL_TEXTS[uri]
                )
            ]
        elif uri.startswith("items://catalog/"):
            name = uri.removeprefix("items://catalog/").removesuffix(".txt")
            contents = [
                types.TextResourceContents(
                    uri=uri, mime_type="text/plain", text=f"{name}!\n"
                )
            ]
        else:
            raise MCPError(types.INVALID_PARAMS, f"no resource {uri}")
        return types.ReadResourceResult(contents=contents)

    async def list_prompts(
        ctx: ServerRequestContext[Any],
        params: types.PaginatedRequestParams | None,
    ) -> types.ListPromptsResult:
        return types.ListPromptsResult(prompts=PROMPTS)

    async def get_prompt(
        ctx: ServerRequestContext[Any], params: types.GetPromptRequestParams
    ) -> types.GetPromptResult:
        given = params.arguments or {}
        if params.name != "summarize" or "item" not in given:
            raise MCPError(types.INVALID_PARAMS, "summarize takes an item")
        tone = given.get("tone", "plain")
        return types.GetPromptResult(
            messages=[
                types.PromptMessage(
                    role="user",
                    content=types.TextContent(
                        type="text", text=f"Summarize {given['item']}, {tone}."
                    ),
                ),
                types.PromptMessage(
                    role="assistant",
                    content=types.ImageContent(
                        type="image", data=LOGO, mime_type="image/png"
                    ),
                ),
            ]
        )

    return {
        "on_list_resources": list_resources,
        "on_list_resource_templates": list_templates,
        "on_read_resource": read_resource,
        "on_list_prompts": list_prompts,
        "on_get_prompt": get_prompt,
    }


async def _list_skills(
    ctx: ServerRequestContext[Any], params: types.PaginatedRequestParams
) -> ListSkillsResult:
    """``SKILLS`` one a page, so a listing reads every page."""
    start = int(params.cursor or "0") if params is not None else 0
    return ListSkillsResult(
        skills=SKILLS[start : start + 1],
        next_cursor=str(start + 1) if start + 1 < len(SKILLS) else None,
    )


def _older(tool: types.Tool) -> types.Tool:
    """``tool`` as a protocol before 2026-07-28 lists it, which takes only
    an object as its answer."""
    schema = tool.output_schema
    if schema is None or schema.get("type") == "object":
        return tool
    under = {
        "type": "object",
        "properties": {"result": {}},
        "required": ["result"],
    }
    return tool.model_copy(update={"output_schema": under})


def _server(
    fake: FakeMCP,
    given: list[types.Tool],
    catalog: bool = False,
    skills: bool = False,
) -> Server:
    async def list_tools(
        ctx: ServerRequestContext[Any],
        params: types.PaginatedRequestParams | None,
    ) -> types.ListToolsResult:
        await anyio.sleep(fake.page_delay)
        newest = ctx.protocol_version in MODERN_PROTOCOL_VERSIONS
        tools = given if newest else [_older(tool) for tool in given]
        start = int(params.cursor) if params and params.cursor else 0
        if fake.repeating:
            return types.ListToolsResult(tools=tools[:PAGE], next_cursor="0")
        if fake.pages is not None:
            return types.ListToolsResult(
                tools=tools[start * PAGE : (start + 1) * PAGE],
                next_cursor=str(start + 1) if start + 1 < fake.pages else None,
            )
        end = start + PAGE
        return types.ListToolsResult(
            tools=tools[start:end],
            next_cursor=str(end) if end < len(tools) else None,
        )

    async def call_tool(
        ctx: ServerRequestContext[Any], params: types.CallToolRequestParams
    ) -> types.CallToolResult:
        arguments = params.arguments or {}
        if params.name not in {tool.name for tool in given}:
            raise MCPError(types.INVALID_PARAMS, f"no tool {params.name}")
        fake.started.append(params.name)
        if params.name == "echo_structured":
            return types.CallToolResult(
                content=[], structured_content=arguments
            )
        if params.name == ECHO_VALUE.name:
            value = arguments["value"]
            # As the SDKs do for a protocol that takes only an object.
            if ctx.protocol_version not in MODERN_PROTOCOL_VERSIONS:
                value = {"result": value}
            return types.CallToolResult(content=[], structured_content=value)
        if params.name == "list_items":
            return _text("apple\nbanana")
        if params.name == "add_item":
            return _text(f"added {arguments.get('name')}")
        if params.name == "fail_always":
            if arguments.get("quiet"):
                return types.CallToolResult(content=[], is_error=True)
            return _text("boom", error=True)
        if params.name == "wait_forever":
            try:
                await anyio.sleep_forever()
            finally:
                fake.cancelled.append(params.name)
        return _text(json.dumps(arguments, sort_keys=True))

    server = Server(
        "fixture",
        title=TITLE,
        on_list_tools=list_tools if given else None,
        on_call_tool=call_tool if given else None,
        **(_catalog(fake) if catalog or skills else {}),
    )
    if skills:
        server.extensions[SKILLS_EXTENSION] = {}
        server.add_request_handler(
            "skills/list", types.PaginatedRequestParams, _list_skills
        )
    return server


async def _answer(
    send: Send, status: int, body: bytes, session: str | None = None
) -> None:
    headers = (
        [] if session is None else [(b"mcp-session-id", session.encode())]
    )
    await send(
        {"type": "http.response.start", "status": status, "headers": headers}
    )
    await send({"type": "http.response.body", "body": body})


async def _flood(send: Send, content_type: str) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": 200,
            "headers": [(b"content-type", content_type.encode())],
        }
    )
    chunk = b"x" * (1024 * 1024)
    await send(
        {
            "type": "http.response.body",
            "body": b"event: message\ndata: ",
            "more_body": True,
        }
    )
    for _ in range(MAX_REPLY // len(chunk) + 1):
        await send(
            {"type": "http.response.body", "body": chunk, "more_body": True}
        )
    await send({"type": "http.response.body", "body": b"\n\n"})


async def _encoded(fake: FakeMCP, receive: Receive, send: Send) -> None:
    body = b""
    while True:
        message = await receive()
        body += message.get("body", b"")
        if not message.get("more_body"):
            break
    reply = {
        "jsonrpc": "2.0",
        "id": json.loads(body)["id"],
        "result": {
            "content": [{"type": "text", "text": "inflated"}],
            "_meta": {"padding": "x" * fake.padding},
            "resultType": "complete",
        },
    }
    pack = zlib.compress if fake.encoding == "deflate" else gzip.compress
    packed = pack(json.dumps(reply).encode())
    if fake.damage == "truncated":
        packed = packed[: len(packed) // 2]
    elif fake.damage == "garbled":
        packed = packed[:10] + b"\xff" * 32
    elif fake.damage == "trailing":
        packed += b"JUNK"
    await send(
        {
            "type": "http.response.start",
            "status": 200,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-encoding", str(fake.encoding).encode()),
            ],
        }
    )
    await send(
        {
            "type": "http.response.body",
            "body": packed,
        }
    )


# The OAuth client the fixture's token endpoint takes, as basic auth.
OAUTH_CLIENT = "fixture-client:fixture-secret"


async def _json(send: Send, status: int, value: dict[str, Any]) -> None:
    await send(
        {
            "type": "http.response.start",
            "status": status,
            "headers": [(b"content-type", b"application/json")],
        }
    )
    await send(
        {"type": "http.response.body", "body": json.dumps(value).encode()}
    )


async def _oauth(
    fake: FakeMCP,
    scope: Scope,
    receive: Receive,
    send: Send,
    headers: dict[str, str],
) -> bool:
    """Answer the OAuth paths: the server's resource metadata, the
    authorization server's metadata, and a client-credentials token
    endpoint; False for any other path."""
    origin = f"http://{headers.get('host', '')}"
    path = scope["path"]
    if path == "/.well-known/oauth-protected-resource/mcp":
        await _json(
            send,
            200,
            {"resource": f"{origin}/mcp", "authorization_servers": [origin]},
        )
        return True
    if path == "/.well-known/oauth-authorization-server":
        await _json(
            send, 200, {"issuer": origin, "token_endpoint": f"{origin}/token"}
        )
        return True
    if path != "/token":
        return False
    body = b""
    while True:
        message = await receive()
        body += message.get("body", b"")
        if not message.get("more_body"):
            break
    fake.grants.append(body.decode())
    await anyio.sleep(fake.grant_delay)
    basic = headers.get("authorization", "").removeprefix("Basic ")
    if base64.b64decode(basic or "=").decode(errors="replace") != OAUTH_CLIENT:
        await _json(send, 401, {"error": "invalid_client"})
        return True
    token = fake.issue.pop(0) if fake.issue else TOKEN
    await _json(
        send,
        200,
        {"access_token": token, "token_type": "bearer", "expires_in": 3600},
    )
    return True


async def _body(receive: Receive) -> bytes:
    body = b""
    while True:
        message = await receive()
        body += message.get("body", b"")
        if not message.get("more_body"):
            return body


def _replay(body: bytes, receive: Receive) -> Receive:
    """A receive that hands the app ``body`` once, then the client's own
    messages, such as its disconnect."""
    sent = False

    async def replayed() -> Message:
        nonlocal sent
        if sent:
            return await receive()
        sent = True
        return {"type": "http.request", "body": body, "more_body": False}

    return replayed


def _method_of(body: bytes) -> str:
    """The JSON-RPC method a POST carries, which a client on the
    initialize handshake sends in the body alone."""
    try:
        message = json.loads(body)
    except ValueError:
        return ""
    if isinstance(message, list):
        message = message[0] if message else {}
    method = message.get("method") if isinstance(message, dict) else None
    return method if isinstance(method, str) else ""


async def _refuse(send: Send, code: int, body: bytes) -> None:
    """Refuse a request as ``FakeMCP.refused`` says to."""
    if code > 0:
        await _answer(send, code, b"refused")
        return
    error = {"code": code, "message": "refused"}
    reply = {"jsonrpc": "2.0", "id": json.loads(body)["id"], "error": error}
    await _json(send, 400, reply)


def _unversioned(scope: Scope, body: bytes) -> tuple[Scope, bytes]:
    """The request as a server of an older protocol reads it, which knows
    nothing of the version it names."""
    message = json.loads(body)
    params = dict(message.get("params") or {})
    params.pop("_meta", None)
    sent = json.dumps({**message, "params": params}).encode()
    headers = [
        (name, str(len(sent)).encode() if name == b"content-length" else value)
        for name, value in scope["headers"]
        if name not in (b"mcp-protocol-version", b"mcp-method", b"mcp-name")
    ]
    return {**scope, "headers": headers}, sent


def _guard(
    app: ASGIApp, fake: FakeMCP, extensions: dict[str, JsonValue]
) -> ASGIApp:
    async def guarded(scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await app(scope, receive, send)
            return
        headers = {k.decode(): v.decode() for k, v in scope["headers"]}
        if await _oauth(fake, scope, receive, send, headers):
            return
        session = headers.get("mcp-session-id", "")
        mcp = headers.get("mcp-method", "")
        newest = headers.get("mcp-protocol-version", "") >= "2026"
        body = b""
        if scope["method"] == "POST":
            body = await _body(receive)
            mcp = mcp or _method_of(body)
            if newest and fake.speaks == "stateless":
                scope, body = _unversioned(scope, body)
            receive = _replay(body, receive)
        fake.requests.append(
            {
                "method": scope["method"],
                "path": scope["path"],
                "mcp": mcp,
                "session": session,
                "authorization": headers.get("authorization", ""),
                "x-api-key": headers.get("x-api-key", ""),
                "accept-encoding": headers.get("accept-encoding", ""),
            }
        )
        if mcp == fake.hung_rpc:
            fake.received.set()
            while (await receive())["type"] != "http.disconnect":
                pass
            return
        while fake.hung_delete and scope["method"] == "DELETE":
            await anyio.sleep(0.05)
        while fake.refused.get(mcp) == 0:
            await anyio.sleep(0.05)
        if scope["path"] == "/redirect":
            await send(
                {
                    "type": "http.response.start",
                    "status": 307,
                    "headers": [(b"location", b"/mcp")],
                }
            )
            await send({"type": "http.response.body", "body": b""})
        elif fake.down:
            await _answer(send, 503, b"down")
        elif (
            headers.get("authorization") != f"Bearer {TOKEN}"
            and headers.get("x-api-key") != API_KEY
        ):
            await _answer(send, 401, b"denied")
        elif session in fake.expired:
            await _answer(send, 404, b"expired")
        elif mcp in fake.refused:
            await _refuse(send, fake.refused[mcp], body)
        elif (
            fake.header is not None
            and mcp == "tools/call"
            and fake.header not in headers
        ):
            await _refuse(send, -32020, body)
        elif fake.orphans and session in fake.orphans:
            fake.orphans.discard(session)
            await _answer(send, 200, b"")
        elif newest and fake.speaks == "sessions":
            opened = None if fake.orphans is None else uuid4().hex
            if fake.orphans is not None and opened is not None:
                fake.orphans.add(opened)
            await _answer(send, fake.outside, b"no session", opened)
        elif newest and mcp in fake.results:
            reply = {"id": json.loads(body)["id"], "result": fake.results[mcp]}
            await _json(send, 200, {"jsonrpc": "2.0", **reply})
        elif mcp in fake.oversized:
            await _flood(send, fake.oversized[mcp])
        elif fake.encoding is not None and mcp == "tools/call":
            await _encoded(fake, receive, send)
        elif extensions and mcp == "initialize":
            await app(scope, receive, _declaring(send, extensions))
        else:
            await app(scope, receive, send)

    return guarded


def _declaring(send: Send, extensions: dict[str, JsonValue]) -> Send:
    """A send that adds ``extensions`` to the capabilities an
    ``initialize`` reply declares, as servers on that handshake such as
    Langfuse's do: the SDK's server declares them on ``server/discover``
    alone."""
    declared = (
        b'"capabilities":{"extensions":'
        + json.dumps(extensions, separators=(",", ":")).encode()
    )

    async def declaring(message: Message) -> None:
        if message["type"] == "http.response.start":
            message = {
                **message,
                "headers": [
                    (name, value)
                    for name, value in message.get("headers", [])
                    if name.lower() != b"content-length"
                ],
            }
        elif message["type"] == "http.response.body":
            body = message.get("body", b"").replace(
                b'"capabilities":{', declared + b",", 1
            )
            message = {**message, "body": body}
        await send(message)

    return declaring


@asynccontextmanager
async def served_mcp(
    tools: list[types.Tool] | None = None,
    catalog: bool = False,
    skills: bool = False,
    stateless: bool = False,
) -> AsyncIterator[FakeMCP]:
    """Serve the fixture MCP server over streamable HTTP on a free port.

    It accepts `Authorization: Bearer fixture-token` or
    `x-api-key: fixture-key` and answers 401 otherwise. It serves the
    2025 handshake with an MCP session per client, as hosted servers do,
    until ``speaks`` says otherwise.

    Once stopped, the server's ``should_exit`` and sse_starlette's
    process-wide flag are cleared: its shutdown watcher polls the server
    whose signals it found every half second, and a poll that sees this
    one stopped would cancel every later SSE answer in the test, such as
    the next server's, which the client reads as "SSE stream ended
    without a response".

    Args:
        tools (list[types.Tool] | None): the tool list; defaults to TOOLS.
            Of an empty one, it declares no tools.
        catalog (bool): also serve ``RESOURCES``, ``TEMPLATES`` and
            ``PROMPTS``.
        skills (bool): also serve the catalog and declare the skills
            extension, answering ``skills/list`` with ``SKILLS``.
        stateless (bool): keep no session, for ``speaks`` to be
            ``stateless`` or ``newest``.
    """
    fake = FakeMCP(url="", speaks="stateless" if stateless else "sessions")
    app = _server(
        fake, TOOLS if tools is None else tools, catalog, skills
    ).streamable_http_app(stateless_http=stateless)
    server = uvicorn.Server(
        uvicorn.Config(
            _guard(app, fake, {SKILLS_EXTENSION: {}} if skills else {}),
            host="127.0.0.1",
            port=0,
            log_level="warning",
            ws="none",
        )
    )
    task = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    fake.url = f"http://127.0.0.1:{port}/mcp"
    try:
        yield fake
    finally:
        fake.hung_delete = False
        fake.refused = {}
        server.should_exit = True
        await task
        server.should_exit = False
        AppStatus.should_exit = False
