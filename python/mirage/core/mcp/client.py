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
import contextvars
import logging
import zlib
from collections import Counter
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from contextlib import AsyncExitStack, asynccontextmanager
from typing import Literal, TypeVar

import anyio
import httpx2
from anyio.abc import ObjectReceiveStream
from anyio.streams.memory import (
    MemoryObjectReceiveStream,
    MemoryObjectSendStream,
)
from mcp import Client, types
from mcp.client._transport import ReadStream, Transport, TransportStreams
from mcp.client.streamable_http import (
    MCP_SESSION_ID,
    streamable_http_client,
)
from mcp.shared.exceptions import MCPError
from mcp.shared.message import SessionMessage
from mcp.types.version import (
    LATEST_MODERN_VERSION,
    MODERN_PROTOCOL_VERSIONS,
)

from mirage.auth.http import auth_headers
from mirage.auth.oauth.grant import GrantTokenManager
from mirage.core.api.base import BackendClient
from mirage.core.mcp.config import MCPConfig
from mirage.core.mcp.constants import (
    CLOSE_TIMEOUT,
    CONNECT_TIMEOUT,
    INFLATE_CHUNK,
    INFLATED,
    MAX_PAGES,
    MAX_REPLY,
    REPLY_ENCODING,
    REPLY_TOO_LARGE,
    SKILLS_EXTENSION,
    TIMEOUT,
)
from mirage.core.mcp.types import ListSkillsRequest, ListSkillsResult, Skill
from mirage.io.gateway import live_egress
from mirage.io.network import NetworkRule, network_bound, run_with_network
from mirage.machine.constants import STREAM_LIMIT
from mirage.machine.handle import MachineHandle
from mirage.machine.mixin import PipeTransportMixin
from mirage.observe.trace import fail_operation, operation_span
from mirage.shell.join import shell_join
from mirage.types import JsonValue

logger = logging.getLogger(__name__)


_T = TypeVar("_T")
_Page = TypeVar("_Page", bound=types.PaginatedResult)


async def _every(
    fetch: Callable[[str | None], Awaitable[_Page]],
    items: Callable[[_Page], Sequence[_T]],
    noun: str,
) -> list[_T]:
    """Every item of a paged list, ending where a page names no next
    cursor, or repeats the page before it.

    Args:
        fetch (Callable[[str | None], Awaitable[_Page]]): one page, from
            a cursor; None for the first.
        items (Callable[[_Page], Sequence[_T]]): a page's items.
        noun (str): what the list holds, for the error.

    Raises:
        ValueError: the list did not end within ``MAX_PAGES`` pages.
    """
    page = await fetch(None)
    found = list(items(page))
    pages = 1
    while page.next_cursor:
        if pages == MAX_PAGES:
            raise ValueError(
                f"the {noun} list did not end within {MAX_PAGES} pages"
            )
        cursor = page.next_cursor
        previous, page = page, await fetch(cursor)
        if page.next_cursor == cursor and items(page) == items(previous):
            break
        found += items(page)
        pages += 1
    return found


def _offers(declared: types.ServerCapabilities | None) -> frozenset[str]:
    """What a server declares among ``tools``, ``resources`` and
    ``prompts``.

    Args:
        declared (types.ServerCapabilities | None): its capabilities.
    """
    return frozenset(
        name
        for name in ("tools", "resources", "prompts")
        if getattr(declared, name, None) is not None
    )


def _lists_tools(offers: frozenset[str]) -> bool:
    """Whether a server that declares ``offers`` is asked for its tools:
    one that declares nothing may still have some.

    Args:
        offers (frozenset[str]): what it declares, from ``_offers``.
    """
    return "tools" in offers or not offers


async def _resource_templates(client: Client) -> list[types.ResourceTemplate]:
    """Every resource template a connected client's server lists, page by
    page; none from a server that does not implement the listing."""
    try:
        return await _every(
            lambda cursor: client.list_resource_templates(cursor=cursor),
            lambda page: page.resource_templates,
            "resource template",
        )
    except MCPError as error:
        if error.code != types.METHOD_NOT_FOUND:
            raise
        logger.debug("the server lists no resource templates")
        return []


async def _skills(client: Client) -> list[Skill]:
    """Every skill a connected client's server lists with the skills
    extension, page by page; none from a server that does not declare
    it."""
    declared = client.server_capabilities
    if declared is None or SKILLS_EXTENSION not in (declared.extensions or {}):
        return []
    return await _every(
        lambda cursor: client.session.send_request(
            ListSkillsRequest(
                params=None
                if cursor is None
                else types.PaginatedRequestParams(cursor=cursor)
            ),
            ListSkillsResult,
        ),
        lambda page: page.skills,
        "skill",
    )


def answered(error: Exception) -> bool:
    """Whether the server read the request and refused it, which says
    nothing against the connection: a JSON-RPC error outside the codes
    the SDK spends on transport, timeout and session faults.

    Args:
        error (Exception): what the call raised.
    """
    if not isinstance(error, MCPError):
        return False
    return error.code in (
        types.INVALID_PARAMS,
        types.METHOD_NOT_FOUND,
    ) or not (-32768 <= error.code <= -32000)


def timed_out(error: BaseException) -> bool:
    """Whether the SDK gave up waiting for the server's answer, or a
    deadline ran out, found through any exception group the call raised.

    Args:
        error (BaseException): what the call raised.
    """
    if isinstance(error, BaseExceptionGroup):
        return any(timed_out(inner) for inner in error.exceptions)
    if isinstance(error, TimeoutError):
        return True
    return isinstance(error, MCPError) and error.code == types.REQUEST_TIMEOUT


# What a request raises on a connection that the server closed.
CUT_OFF = (
    httpx2.CloseError,
    httpx2.ReadError,
    httpx2.RemoteProtocolError,
    httpx2.WriteError,
)


def cut_off(error: BaseException) -> bool:
    """Whether the connection was closed on a request, as an older server
    may close it on one it does not know; found through any exception
    group the opening raised.

    Args:
        error (BaseException): what the opening raised.
    """
    if isinstance(error, BaseExceptionGroup):
        return any(cut_off(inner) for inner in error.exceptions)
    return isinstance(error, CUT_OFF)


def unreached(error: BaseException) -> bool:
    """Whether the server gave no answer, in time or at all, which says
    nothing of the protocol it speaks; found through any exception group
    the opening raised.

    Args:
        error (BaseException): what the opening raised.
    """
    if isinstance(error, BaseExceptionGroup):
        return any(unreached(inner) for inner in error.exceptions)
    return isinstance(error, httpx2.TransportError) or timed_out(error)


def refusal(error: BaseException) -> str | None:
    """Which reply refusal a call failed with, ``REPLY_TOO_LARGE`` or
    ``REPLY_ENCODING``, found through any exception group it raised;
    None for any other failure.

    Args:
        error (BaseException): what the call raised.
    """
    if isinstance(error, BaseExceptionGroup):
        found = (refusal(inner) for inner in error.exceptions)
        return next((reason for reason in found if reason), None)
    text = str(error)
    return next(
        (
            reason
            for reason in (REPLY_TOO_LARGE, REPLY_ENCODING)
            if reason in text
        ),
        None,
    )


class GrantAuth(httpx2.Auth):
    """A grant's access token on every request to the server, renewed and
    sent once more when the server answers 401.

    Args:
        grant (GrantTokenManager): where the tokens come from.
    """

    def __init__(self, grant: GrantTokenManager) -> None:
        self.grant = grant

    async def async_auth_flow(
        self, request: httpx2.Request
    ) -> AsyncGenerator[httpx2.Request, httpx2.Response]:
        bearer, generation = await self.grant.bearer()
        request.headers["Authorization"] = bearer
        response = yield request
        if response.status_code == 401:
            self.grant.expire(generation)
            renewed, _ = await self.grant.bearer()
            request.headers["Authorization"] = renewed
            yield request


class CappedStream(httpx2.AsyncByteStream):
    """A response body, inflated when ``encoding`` asks for it, that
    raises ``error`` once its inflated bytes run past ``left``.

    Args:
        stream (httpx2.AsyncByteStream): the body as received.
        left (list[int]): bytes left to read, one cell shared by every
            body that counts against the same cap.
        error (type[httpx2.SSEError] | type[httpx2.StreamError]): what
            the SDK turns into an answer to the request at once.
        encoding (str): the body's content encoding; one outside
            ``INFLATED`` and identity is refused.
    """

    def __init__(
        self,
        stream: httpx2.AsyncByteStream,
        left: list[int],
        error: type[httpx2.SSEError] | type[httpx2.StreamError],
        encoding: str = "",
    ) -> None:
        self._stream = stream
        self._left = left
        self._error = error
        self._encoding = encoding

    def _counted(self, chunk: bytes) -> bytes:
        self._left[0] -= len(chunk)
        if self._left[0] < 0:
            raise self._error(REPLY_TOO_LARGE)
        return chunk

    async def __aiter__(self) -> AsyncIterator[bytes]:
        if self._encoding in ("", "identity"):
            async for chunk in self._stream:
                yield self._counted(chunk)
            return
        if self._encoding not in INFLATED:
            raise self._error(REPLY_ENCODING)
        inflate = zlib.decompressobj(zlib.MAX_WBITS | 32)
        try:
            async for data in self._stream:
                while data:
                    # Bytes past the body's end would otherwise be fed back forever.
                    if inflate.eof:
                        raise self._error(REPLY_ENCODING)
                    chunk = inflate.decompress(data, INFLATE_CHUNK)
                    if inflate.unused_data:
                        raise self._error(REPLY_ENCODING)
                    data = inflate.unconsumed_tail
                    yield self._counted(chunk)
            tail = inflate.flush()
        except zlib.error as error:
            raise self._error(REPLY_ENCODING) from error
        if not inflate.eof or inflate.unused_data:
            raise self._error(REPLY_ENCODING)
        yield self._counted(tail)

    async def aclose(self) -> None:
        await self._stream.aclose()


def reply_cap(
    shared: bool,
    authenticated: bool,
) -> Callable[[httpx2.Response], Awaitable[None]]:
    """An httpx2 response hook that cuts each body at ``MAX_REPLY``
    bytes, or every body together when ``shared``.

    The client asks for no content encoding; a body a server gzips or
    deflates anyway is inflated here, so the cap counts inflated bytes
    and httpx2 does not inflate it again.

    Args:
        shared (bool): one cap across every response, as a listing's
            pages share one.
        authenticated (bool): keep credentials at the configured endpoint.
    """
    left = [MAX_REPLY]

    async def cap(response: httpx2.Response) -> None:
        # The MCP SDK follows same-origin redirects itself, past httpx2.
        if authenticated and 300 <= response.status_code < 400:
            raise httpx2.StreamError("MCP redirect not followed")
        assert isinstance(response.stream, httpx2.AsyncByteStream)
        encoding = response.headers.pop("content-encoding", "")
        sse = response.headers.get("content-type", "").lower()
        response.stream = CappedStream(
            response.stream,
            left if shared else [MAX_REPLY],
            httpx2.SSEError
            if sse.startswith("text/event-stream")
            else httpx2.StreamError,
            encoding.strip().lower(),
        )

    return cap


# How a client opens: on the answer in ``discover`` where there is one, by
# asking the server for it anew, or with the handshake of an older server.
Opens = Literal["known", "asked", "handshake"]

# What the newest protocol has a server say how long to keep.
KEPT_RESULTS = frozenset(
    {"tools", "prompts", "resources", "resourceTemplates", "contents"}
)

# What a tool's result may have beside its ``content``.
TOOL_RESULT = frozenset(
    {"structuredContent", "isError", "resultType", "_meta"}
)

# In the ``_meta`` of a tool's result, until ``call_tool`` has it: it has no
# ``resultType``, as an older protocol's has none, in which the server itself
# puts under ``result`` what is no object.
OLDER_RESULT = "mirage/older-result"


class CompletedReplies(ObjectReceiveStream[SessionMessage | Exception]):
    """A transport's replies, each result given what only the newest
    protocol has in one where it is left out: as complete, which the
    protocol asks of a client and the SDK does not do, and as not to be
    kept. A server that has gone back to an older protocol and keeps no
    session ran the call and answers so, and one on the newest may leave
    them out.

    Args:
        replies (ReadStream[SessionMessage | Exception]): the transport's
            own.
    """

    def __init__(
        self, replies: ReadStream[SessionMessage | Exception]
    ) -> None:
        self._replies = replies

    async def receive(self) -> SessionMessage | Exception:
        reply = await self._replies.receive()
        if isinstance(reply, SessionMessage) and isinstance(
            reply.message, types.JSONRPCResponse
        ):
            result = reply.message.result
            if "structuredContent" in result and "resultType" not in result:
                result["_meta"] = {
                    **(result.get("_meta") or {}),
                    OLDER_RESULT: True,
                }
            result.setdefault("resultType", "complete")
            if not KEPT_RESULTS.isdisjoint(result):
                result.setdefault("ttlMs", 0)
                result.setdefault("cacheScope", "private")
            if TOOL_RESULT.issuperset(result):
                result.setdefault("content", [])
        return reply

    async def aclose(self) -> None:
        await self._replies.aclose()


@asynccontextmanager
async def complete_results(
    transport: Transport,
) -> AsyncIterator[TransportStreams]:
    """``transport`` with its replies as ``CompletedReplies``.

    Args:
        transport (Transport): the way to the server.
    """
    async with transport as (replies, requests):
        yield CompletedReplies(replies), requests


_STOPS: set[asyncio.Task[None]] = set()


@asynccontextmanager
async def stdio(
    machine: PipeTransportMixin,
    argv: tuple[str, ...],
    env: Mapping[str, str] | None = None,
    cwd: str | None = None,
    shared: bool = False,
    deadline: float | None = None,
) -> AsyncIterator[
    tuple[
        MemoryObjectReceiveStream[SessionMessage | Exception],
        MemoryObjectSendStream[SessionMessage],
    ]
]:
    """MCP's stdio transport over a command a machine runs: one JSON-RPC
    message a line each way, each line held to ``MAX_REPLY`` bytes. Past
    that, every request still unanswered fails with ``REPLY_TOO_LARGE``
    and the transport ends. The command starts when the block opens and
    stops when it ends. Wait at most ``CLOSE_TIMEOUT`` and never past
    ``deadline``. A late stop runs on in ``_STOPS`` so the provider
    can still reach its final kill.

    Args:
        machine (PipeTransportMixin): the machine that runs it.
        argv (tuple[str, ...]): the program and its arguments, quoted
            with ``exec`` only at the machine pipe's shell boundary.
        env (Mapping[str, str] | None): its merged environment.
        cwd (str | None): the folder it starts in; None for where the
            machine starts a command.
        shared (bool): hold every line together to one ``MAX_REPLY``
            cap, as a listing's pages share one.
        deadline (float | None): the loop time past which waiting for
            the command to stop gives up.
    """
    pipe = await machine.open_pipe(shell_join(["exec", *argv]), env, cwd)
    received, read_stream = anyio.create_memory_object_stream[
        SessionMessage | Exception
    ](0)
    write_stream, sent = anyio.create_memory_object_stream[SessionMessage](0)
    asked: set[types.RequestId] = set()

    async def refuse() -> None:
        refused = types.ErrorData(
            code=types.INTERNAL_ERROR, message=REPLY_TOO_LARGE
        )
        while asked:
            answer = types.JSONRPCError(
                jsonrpc="2.0", id=asked.pop(), error=refused
            )
            await received.send(SessionMessage(answer))

    async def reading() -> None:
        held, spent = b"", 0
        async with received:
            while chunk := await pipe.reader.read(STREAM_LIMIT):
                *lines, held = (held + chunk).split(b"\n")
                for line in lines:
                    if spent + len(line) > MAX_REPLY:
                        await refuse()
                        return
                    if shared:
                        spent += len(line) + 1
                    if not line.strip():
                        continue
                    try:
                        message = types.jsonrpc_message_adapter.validate_json(
                            line, by_name=False
                        )
                    except ValueError as error:
                        logger.debug(
                            "MCP server wrote a line that is not JSON-RPC"
                        )
                        await received.send(error)
                        continue
                    if isinstance(
                        message, types.JSONRPCResponse | types.JSONRPCError
                    ):
                        asked.discard(message.id)
                    await received.send(SessionMessage(message))
                if spent + len(held) > MAX_REPLY:
                    await refuse()
                    return

    async def stop() -> None:
        try:
            await pipe.stop()
        except Exception as error:
            logger.debug("MCP server did not stop: %s", error)

    async def writing() -> None:
        async with sent:
            async for message in sent:
                if isinstance(message.message, types.JSONRPCRequest):
                    asked.add(message.message.id)
                text = message.message.model_dump_json(
                    by_alias=True, exclude_unset=True
                )
                pipe.writer.write(text.encode() + b"\n")
                await pipe.writer.drain()

    async with anyio.create_task_group() as group:
        group.start_soon(reading)
        group.start_soon(writing)
        try:
            yield read_stream, write_stream
        finally:
            stopping = asyncio.create_task(stop())
            _STOPS.add(stopping)
            stopping.add_done_callback(_STOPS.discard)
            end = anyio.current_time() + CLOSE_TIMEOUT
            if deadline is not None:
                end = min(end, deadline)
            with anyio.CancelScope(deadline=end, shield=True) as bounded:
                await asyncio.shield(stopping)
            if bounded.cancelled_caught:
                logger.debug("MCP server did not stop in time")
            group.cancel_scope.cancel()


class MCPClient(BackendClient):
    """A streamable-HTTP MCP server, or a command a machine runs that
    serves MCP over stdio, one client kept per install. A stdio server's
    kept client is one running command, whatever network rule a call is
    under, since the machine's network, not the workspace's, carries it.

    An owner task opens the client under the network rule of the call
    that opened it and waits inside its ``async with``, since the SDK
    closes a client only from the task that opened it. A call whose
    session a network policy listens to, or that is held to another
    rule, opens a client of its own, so its connection is judged as its
    own. A call that fails drops the kept client, unless the server
    answered it with an error: the next call reopens one, and the dropped
    one closes once the calls running on it end.

    A server on the 2026-07-28 protocol says, as its tools are listed,
    that it speaks it, and a client that is handed that answer opens
    without a handshake. Any other server gets the initialize handshake,
    and so does one that has gone back to an older protocol since. The
    TypeScript client does the same: a server lists its tools by the
    protocol a client speaks, so both hosts see the same ones.
    """

    def __init__(
        self,
        config: MCPConfig,
        machine: MachineHandle | None = None,
        discover: Mapping[str, JsonValue] | None = None,
    ) -> None:
        """Args:
        config (MCPConfig): the server's URL and auth, or its command.
        machine (MachineHandle | None): the machine that runs
            ``config.command``, in its own ``env`` under the server's.
        discover (Mapping[str, JsonValue] | None): the versions and
            capabilities the server answered ``server/discover`` with,
            if it did before; ``list_tools`` asks for them.
        """
        self.config = config
        self.machine = machine
        self.discover = discover
        self.grant = (
            GrantTokenManager(config.oauth, resource=config.url)
            if config.oauth is not None and config.url is not None
            else None
        )
        self._owner: asyncio.Task[None] | None = None
        self._opened: asyncio.Future[Client] | None = None
        self._stop = asyncio.Event()
        self._rule: NetworkRule | None = None
        self._owners: set[asyncio.Task[None]] = set()
        self._calls: Counter[asyncio.Event] = Counter()
        self._dropped: set[asyncio.Event] = set()

    def headers(self) -> dict[str, str]:
        """The configured headers with the server credential applied."""
        return auth_headers(self.config.headers, self.config.auth)

    @asynccontextmanager
    async def session(
        self,
        shared: bool = False,
        deadline: float | None = None,
        opens: Opens = "known",
    ) -> AsyncIterator[Client]:
        """An initialized client, closed when the block ends.

        The session's DELETE gets at most ``CLOSE_TIMEOUT`` per HTTP
        phase, capped by the time left when the request hook runs.
        OAuth refresh precedes the hook and has its own 30-second
        token request timeout.

        Args:
            shared (bool): hold every reply to one ``MAX_REPLY`` cap.
            deadline (float | None): the loop time past which a
                request, such as the one ending the session, gives up at
                once.
            opens (Opens): how it opens. A server that doesn't clearly
                answer what it speaks gets the handshake, as a command's
                always does.
        """
        command = self.config.command
        if command is not None:
            if not isinstance(self.machine, PipeTransportMixin):
                raise ValueError(
                    f"machine {self.config.machine!r} cannot run an MCP "
                    "server's command"
                )
            await self.machine.ensure_connected()
            argv = (command, *(self.config.args or []))
            env = {
                **self.machine.config.env,
                **{
                    key: value.get_secret_value()
                    for key, value in (self.config.env or {}).items()
                },
            }
            async with Client(
                stdio(
                    self.machine, argv, env, self.config.cwd, shared, deadline
                ),
                read_timeout_seconds=TIMEOUT,
                mode="legacy",
            ) as client:
                yield client
            return
        async with AsyncExitStack() as stack:
            yield await self._open(stack, shared, deadline, opens)

    async def _open(
        self,
        stack: AsyncExitStack,
        shared: bool,
        deadline: float | None,
        opens: Opens,
    ) -> Client:
        """The client ``session`` yields for a server's URL.

        Args:
            stack (AsyncExitStack): closes it.
            shared (bool): hold every reply to one ``MAX_REPLY`` cap.
            deadline (float | None): the loop time past which a request
                gives up at once.
            opens (Opens): how it opens.
        """
        if opens == "asked":
            try:
                client = await stack.enter_async_context(
                    self._reach(shared, deadline, "auto")
                )
            except Exception as error:
                # The SDK has an older server shake hands on the connection
                # it was asked on, which such a server may have closed.
                if not cut_off(error):
                    raise
                logger.debug(
                    "MCP server closed the connection when asked: %r", error
                )
            else:
                answer = client.session.discover_result
                # The rest of it may differ each time it is asked, as a time
                # to live does.
                self.discover = (
                    None
                    if answer is None
                    else answer.model_dump(
                        mode="json",
                        by_alias=True,
                        exclude_none=True,
                        include={"supported_versions", "capabilities"},
                    )
                )
                return client
        if opens == "known" and self.discover is not None:
            try:
                prior = types.DiscoverResult.model_validate(self.discover)
                return await stack.enter_async_context(
                    self._reach(shared, deadline, LATEST_MODERN_VERSION, prior)
                )
            except Exception as error:
                if unreached(error):
                    raise
                logger.debug(
                    "MCP client did not open without a handshake: %r", error
                )
        client = await stack.enter_async_context(
            self._reach(shared, deadline, "legacy")
        )
        # Only a handshake that worked says so: a server that is down may
        # still speak the newest.
        self.discover = None
        return client

    @asynccontextmanager
    async def _reach(
        self,
        shared: bool,
        deadline: float | None,
        mode: str,
        prior: types.DiscoverResult | None = None,
    ) -> AsyncIterator[Client]:
        """A client of the server's URL, closed when the block ends.

        Args:
            shared (bool): hold every reply to one ``MAX_REPLY`` cap.
            deadline (float | None): the loop time past which a request
                gives up at once.
            mode (str): how the SDK settles on a protocol.
            prior (types.DiscoverResult | None): the earlier answer the
                client opens on. Its tools are listed at once, which the
                SDK does in any case to check what a call answers, or,
                where it has none, it is asked again what it speaks: so a
                server that has gone back to an older protocol by then
                fails here and not in a call.
        """
        url = self.config.url
        assert url is not None
        headers = self.headers()

        async def bounded(request: httpx2.Request) -> None:
            remaining = (
                float("inf")
                if deadline is None
                else deadline - asyncio.get_running_loop().time()
            )
            if remaining <= 0:
                timeout = 0.0
            elif request.method == "DELETE":
                timeout = min(CLOSE_TIMEOUT, remaining)
            else:
                return
            request.extensions["timeout"] = httpx2.Timeout(timeout).as_dict()

        async def end_refused(response: httpx2.Response) -> None:
            # Some older servers open a session for a request in none, which
            # they then refuse: no client is told of it, and the server may
            # keep it for as long as it runs.
            opened = response.headers.get(MCP_SESSION_ID)
            inside = MCP_SESSION_ID in response.request.headers
            if response.status_code < 400 or opened is None or inside:
                return
            try:
                await http.delete(url, headers={MCP_SESSION_ID: opened})
            except httpx2.HTTPError as error:
                logger.debug("MCP session end failed: %r", error)

        hooks: dict[str, list[Callable[..., Awaitable[None]]]] = {
            "request": [bounded],
            "response": [
                end_refused,
                reply_cap(shared, bool(headers) or self.grant is not None),
            ],
        }
        async with httpx2.AsyncClient(
            headers={"Accept-Encoding": "identity", **headers},
            auth=None if self.grant is None else GrantAuth(self.grant),
            event_hooks=hooks,
            # Outlasts a request, so a stall ends as the SDK's timeout.
            timeout=httpx2.Timeout(CONNECT_TIMEOUT, read=TIMEOUT + 1),
        ) as http:
            transport: Transport = streamable_http_client(
                url,
                http_client=http,
                max_sse_event_size=MAX_REPLY,
            )
            async with Client(
                transport if mode == "legacy" else complete_results(transport),
                read_timeout_seconds=TIMEOUT,
                mode=mode,
                prior_discover=prior,
            ) as client:
                if prior is not None:
                    if _lists_tools(_offers(prior.capabilities)):
                        await client.list_tools()
                    else:
                        await client.session.send_discover(mode)
                yield client

    async def list_tools(
        self,
    ) -> tuple[str, list[types.Tool], frozenset[str]]:
        """The server's title, every tool it lists, page by page, and the
        capabilities it declares among ``tools``, ``resources`` and
        ``prompts``; a server that declares resources or prompts but no
        tools lists none. All its
        pages are held to one reply cap and one ``TIMEOUT``, which also
        bounds ending the session. It asks for ``discover`` first, so the
        tools are those the server lists in the protocol they are called
        in; where the server then fails to list them in it, it gets the
        handshake instead."""
        deadline = asyncio.get_running_loop().time() + TIMEOUT
        async with asyncio.timeout_at(deadline):
            try:
                return await self._listed(deadline, "asked")
            except Exception as error:
                if self.discover is None or unreached(error):
                    raise
                logger.debug(
                    "MCP server did not list its tools without a "
                    "handshake: %r",
                    error,
                )
            return await self._listed(deadline, "handshake")

    async def _listed(
        self, deadline: float, opens: Opens
    ) -> tuple[str, list[types.Tool], frozenset[str]]:
        """What ``list_tools`` answers, over a session of its own.

        Args:
            deadline (float): the loop time past which a request gives up
                at once.
            opens (Opens): how the session opens.
        """
        async with self.session(
            shared=True, deadline=deadline, opens=opens
        ) as client:
            offers = _offers(client.server_capabilities)
            tools: list[types.Tool] = []
            if _lists_tools(offers):
                tools = await _every(
                    lambda cursor: client.list_tools(cursor=cursor),
                    lambda page: page.tools,
                    "tool",
                )
            info = client.server_info
            title = (info.title or info.name) if info is not None else ""
            return title, tools, offers

    async def list_resources(self) -> list[types.Resource]:
        """Every resource the server lists, page by page."""
        return await self._use(
            lambda client: _every(
                lambda cursor: client.list_resources(cursor=cursor),
                lambda page: page.resources,
                "resource",
            )
        )

    async def list_resource_templates(self) -> list[types.ResourceTemplate]:
        """Every resource template the server lists, page by page; none
        from a server that does not implement the listing."""
        return await self._use(_resource_templates)

    async def list_skills(self) -> list[Skill]:
        """Every skill the server lists with the skills extension
        (SEP-2640), page by page; none from a server that does not
        declare it."""
        return await self._use(_skills)

    async def read_resource(self, uri: str) -> types.ReadResourceResult:
        """Read one resource by its URI.

        Args:
            uri (str): the resource's URI.
        """
        return await self._use(lambda client: client.read_resource(uri))

    async def list_prompts(self) -> list[types.Prompt]:
        """Every prompt the server lists, page by page."""
        return await self._use(
            lambda client: _every(
                lambda cursor: client.list_prompts(cursor=cursor),
                lambda page: page.prompts,
                "prompt",
            )
        )

    async def get_prompt(
        self, name: str, arguments: dict[str, str]
    ) -> types.GetPromptResult:
        """Fill one prompt with its arguments.

        Args:
            name (str): the prompt's name.
            arguments (dict[str, str]): its arguments, each a string.
        """
        return await self._use(
            lambda client: client.get_prompt(name, arguments)
        )

    async def _own(
        self,
        rule: NetworkRule | None,
        opened: "asyncio.Future[Client]",
        stop: asyncio.Event,
    ) -> None:
        await run_with_network(rule, self._hold(opened, stop))

    async def _hold(
        self, opened: "asyncio.Future[Client]", stop: asyncio.Event
    ) -> None:
        try:
            async with self.session() as client:
                opened.set_result(client)
                await stop.wait()
        except Exception as error:
            if opened.done():
                logger.debug("MCP client close failed: %r", error)
            else:
                opened.set_exception(error)
        finally:
            if not opened.done():
                opened.cancel()

    def _kept(
        self, rule: NetworkRule | None
    ) -> "asyncio.Future[Client] | None":
        """The kept client's opening, started when there is none; None
        when it was opened under another rule than ``rule``.

        Args:
            rule (NetworkRule | None): the calling line's network rule.
        """
        if self._owner is not None and not (
            self._owner.done()
            or self._stop.is_set()
            or self._stop in self._dropped
        ):
            return self._opened if self._rule is rule else None
        self._rule, self._stop = rule, asyncio.Event()
        self._opened = asyncio.get_running_loop().create_future()
        self._owner = asyncio.create_task(
            self._own(rule, self._opened, self._stop),
            context=contextvars.Context(),
        )
        self._owners.add(self._owner)
        self._owner.add_done_callback(self._owners.discard)
        return self._opened

    async def call_tool(
        self,
        name: str,
        arguments: dict[str, JsonValue],
        schema: JsonValue = None,
    ) -> types.CallToolResult:
        """Call one tool, on the kept client unless a network policy
        listens to the calling session or it is held to another rule. Its
        result is the same in any protocol: what the newest has a server
        say of itself in each is left out of it, and an answer that is no
        object is under ``result``, as is any answer of a tool whose
        ``schema`` says it need not be one. A null from any other tool is
        no answer, and is left out too.

        Args:
            name (str): the tool's MCP name.
            arguments (dict[str, JsonValue]): its arguments object.
            schema (JsonValue): what it declares it answers, None for
                nothing.
        """

        async def call(client: Client) -> types.CallToolResult:
            with operation_span("mcp.call", {}) as span:
                result = await client.call_tool(name, arguments)
                if result.is_error:
                    fail_operation(span)
                meta = result.meta or {}
                said = meta.pop(types.SERVER_INFO_META_KEY, None)
                older = meta.pop(OLDER_RESULT, None)
                value = result.structured_content
                other = (
                    client.protocol_version in MODERN_PROTOCOL_VERSIONS
                    and isinstance(schema, dict)
                    and schema.get("type") != "object"
                )
                there = (
                    older
                    and isinstance(value, dict)
                    and [*value] == ["result"]
                )
                # Unset rather than None, so a dump of it leaves them out.
                unset = {"result_type"}
                if value is None and not other:
                    unset.add("structured_content")
                elif (
                    "structured_content" in result.model_fields_set
                    and not there
                    and (other or not isinstance(value, dict))
                ):
                    result.structured_content = {"result": value}
                if (said or older) and not meta:
                    unset.add("meta")
                result.model_fields_set.difference_update(unset)
                return result

        return await self._use(call)

    async def _use(self, use: Callable[[Client], Awaitable[_T]]) -> _T:
        """Run ``use`` on the kept client, unless a network policy listens
        to the calling session or it is held to another rule, when on a
        session of its own."""
        opened = None
        if self.config.command is not None:
            opened = self._kept(None)
        elif not any(egress.hooked for egress in live_egress()):
            opened = self._kept(network_bound())
        if opened is None:
            async with self.session() as client:
                return await use(client)
        stop = self._stop
        self._calls[stop] += 1
        newest = False
        try:
            client = await asyncio.shield(opened)
            newest = client.protocol_version in MODERN_PROTOCOL_VERSIONS
            return await use(client)
        except Exception as error:
            # The next client finds out as it opens whether the server still
            # speaks the newest protocol.
            if newest or not answered(error):
                self._dropped.add(stop)
            raise
        finally:
            self._calls[stop] -= 1
            if not self._calls[stop]:
                del self._calls[stop]
                if stop in self._dropped:
                    self._dropped.discard(stop)
                    stop.set()

    async def close(self) -> None:
        """Close the kept client and any dropped one, waiting for their
        owners to let go, then the grant's pool."""
        if (
            self._owner is not None
            and self._opened is not None
            and not self._opened.done()
        ):
            self._opened.set_exception(
                ConnectionError("the MCP client closed")
            )
            self._opened.exception()
            self._owner.cancel()
        for stop in (self._stop, *self._dropped):
            stop.set()
        self._dropped.clear()
        results = await asyncio.gather(*self._owners, return_exceptions=True)
        for result in results:
            if isinstance(result, BaseException) and not isinstance(
                result, asyncio.CancelledError
            ):
                logger.debug("MCP client close failed: %r", result)
        if self.grant is not None:
            await self.grant.close()
