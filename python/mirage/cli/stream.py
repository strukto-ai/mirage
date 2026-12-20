import asyncio
import base64
import json
import logging
import os
import ssl
import stat
import sys
import urllib.parse
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import TYPE_CHECKING, Any
from urllib.request import getproxies_environment, proxy_bypass

import httpx

from mirage.cli.client import DaemonClient, request_failed
from mirage.cli.output import error_message, exit_code_from_response
from mirage.cli.settings import is_local_url
from mirage.io.cooperative import CHUNK_SIZE
from mirage.shell.constants import INTERRUPTED_STATUS
from mirage.types import Matched, PolicyDecision
from mirage.workspace.agent.io_text import decision_line

if TYPE_CHECKING:
    from aiohttp import BasicAuth

logger = logging.getLogger(__name__)

MAX_RECORD_BYTES = 1024 * 1024
REMOTE_OPEN_TIMEOUT_SECONDS = 60


async def _ready(fd: int, writing: bool) -> None:
    loop = asyncio.get_running_loop()
    ready = loop.create_future()

    def wake() -> None:
        if not ready.done():
            ready.set_result(None)

    if writing:
        loop.add_writer(fd, wake)
    else:
        loop.add_reader(fd, wake)
    try:
        await ready
    finally:
        if writing:
            loop.remove_writer(fd)
        else:
            loop.remove_reader(fd)


async def _stdin_chunks() -> AsyncIterator[bytes]:
    fd = sys.stdin.fileno()
    regular = stat.S_ISREG(os.fstat(fd).st_mode)
    blocking = os.get_blocking(fd)
    os.set_blocking(fd, False)
    try:
        while True:
            try:
                data = (
                    await asyncio.to_thread(os.read, fd, CHUNK_SIZE)
                    if regular
                    else os.read(fd, CHUNK_SIZE)
                )
            except BlockingIOError:
                await _ready(fd, False)
                continue
            if not data:
                return
            yield data
    finally:
        os.set_blocking(fd, blocking)


async def _write(fd: int, data: bytes) -> None:
    regular = stat.S_ISREG(os.fstat(fd).st_mode)
    blocking = os.get_blocking(fd)
    os.set_blocking(fd, False)
    try:
        rest = memoryview(data)
        while rest:
            try:
                written = (
                    await asyncio.to_thread(os.write, fd, rest)
                    if regular
                    else os.write(fd, rest)
                )
            except BlockingIOError:
                await _ready(fd, True)
                continue
            rest = rest[written:]
    finally:
        os.set_blocking(fd, blocking)


async def consume_stream(
    source: AsyncIterable[bytes],
    stdout: Callable[[bytes], Awaitable[None]],
    stderr: Callable[[bytes], Awaitable[None]],
) -> dict[str, Any]:
    """Decode bounded NDJSON records and await each output write, up to
    the completion record. Nothing after it is read: the daemon keeps the
    body open until a stdin upload still running ends, and the caller
    ends that upload once the line has.

    Args:
        source (AsyncIterable[bytes]): The daemon's response body.
        stdout (Callable): The asynchronous stdout writer.
        stderr (Callable): The asynchronous stderr writer.
    """
    pending = bytearray()
    async for chunk in source:
        scanned = len(pending)
        pending.extend(chunk)
        start = 0
        while (end := pending.find(b"\n", scanned)) >= 0:
            line = pending[start:end]
            start = scanned = end + 1
            if len(line) > MAX_RECORD_BYTES:
                raise ValueError("daemon stream record is too large")
            record = json.loads(line)
            if not isinstance(record, dict):
                raise ValueError("invalid daemon stream record")
            stream = record.get("stream")
            if stream in ("stdout", "stderr"):
                data = record.get("data")
                if not isinstance(data, str):
                    raise ValueError("invalid daemon stream bytes")
                raw = base64.b64decode(data, validate=True)
                if base64.b64encode(raw).decode("ascii") != data:
                    raise ValueError("invalid daemon stream bytes")
                await (stdout(raw) if stream == "stdout" else stderr(raw))
            elif record.get("status") in ("done", "failed", "canceled"):
                if "result" not in record or "error" not in record:
                    raise ValueError("invalid daemon stream completion")
                if record["result"] is not None and not isinstance(
                    record["result"], dict
                ):
                    raise ValueError("invalid daemon stream completion")
                if record["error"] is not None and not isinstance(
                    record["error"], str
                ):
                    raise ValueError("invalid daemon stream completion")
                return record
            else:
                raise ValueError("invalid daemon stream record")
        del pending[:start]
        if len(pending) > MAX_RECORD_BYTES:
            raise ValueError("daemon stream record is too large")
    raise ValueError("daemon stream ended without a completion record")


def proxy_for(url: str) -> tuple[str | None, "BasicAuth | None"]:
    """The HTTP proxy the environment names for ``url`` and its
    credentials, or ``(None, None)`` to connect directly, so the line
    takes the route every other command takes through httpx: a proxy
    without a scheme is ``http://``, and a ``NO_PROXY`` entry may name a
    port or a bare IPv6 address. aiohttp's
    ``trust_env`` is not used: it also reads ``.netrc``, which clashes with
    the bearer header, and the macOS system proxies. A SOCKS proxy is not
    followed: aiohttp has none. The bearer header must go on the request,
    not the session: aiohttp 3.14.5 copies a session's ``Authorization``
    into ``Proxy-Authorization``, into the CONNECT too. The credentials go
    as the deprecated ``proxy_auth``: aiohttp drops ``proxy_headers`` for
    an ``http://`` URL.

    Args:
        url (str): the daemon URL the line goes to.
    """
    target = urllib.parse.urlsplit(url)
    proxies = getproxies_environment()
    named = proxies.get(target.scheme) or proxies.get("all")
    if not named:
        return None, None
    proxy = urllib.parse.urlsplit(
        named if "://" in named else f"http://{named}"
    )
    if proxy.scheme not in ("http", "https"):
        return None, None
    authority = target.netloc.rpartition("@")[2]
    if proxy_bypass(authority) or proxy_bypass(target.hostname or ""):
        return None, None
    bare = proxy._replace(netloc=proxy.netloc.rpartition("@")[2]).geturl()
    if proxy.username is None:
        return bare, None
    from aiohttp import BasicAuth  # noqa: PLC0415

    return bare, BasicAuth(
        urllib.parse.unquote(proxy.username),
        urllib.parse.unquote(proxy.password or ""),
    )


def decision_of(result: dict[str, Any] | None) -> PolicyDecision | None:
    """The decision record off a completion's result.

    Args:
        result (dict[str, Any] | None): the completion's result.
    """
    decision = (result or {}).get("decision")
    if not isinstance(decision, dict):
        return None
    matched = decision.get("matched")
    return PolicyDecision(
        **{
            **decision,
            "matched": Matched(
                tuple(matched["command"]),
                tuple(matched["flags"]),
                tuple(matched["keys"]),
            )
            if isinstance(matched, dict)
            else None,
        }
    )


def _url_origin(url: httpx.URL) -> tuple[str, str, int | None]:
    """Return the normalized ``(scheme, host, port)`` origin of ``url``.

    Args:
        url (httpx.URL): Parsed URL to normalize.
    """
    scheme = url.scheme.lower()
    port = url.port
    if port is None:
        if scheme == "http":
            port = 80
        elif scheme == "https":
            port = 443
    return (scheme, url.host.lower(), port)


@asynccontextmanager
async def _shell_response(
    url: str, headers: dict[str, str], payload: dict[str, Any], piped: bool
) -> AsyncIterator[
    tuple[int, Callable[[], Awaitable[str]], AsyncIterator[bytes]]
]:
    """Open the response and keep the transport alive while it is read."""
    remote = not is_local_url(url)
    proxy, proxy_auth = proxy_for(url)
    if (
        not remote
        and not piped
        and proxy is None
        and url.startswith("http://")
    ):
        origin = _url_origin(httpx.URL(url))

        async def strip_cross_origin_auth(request: httpx.Request) -> None:
            if _url_origin(request.url) != origin:
                request.headers.pop("authorization", None)

        try:
            async with (
                httpx.AsyncClient(
                    timeout=None,
                    trust_env=False,
                    verify=ssl.create_default_context(),
                    follow_redirects=True,
                    max_redirects=9,
                    event_hooks={"request": [strip_cross_origin_auth]},
                ) as local_client,
                local_client.stream(
                    "POST",
                    url,
                    headers={"Content-Type": "application/json", **headers},
                    content=json.dumps(payload).encode(),
                ) as response,
            ):

                async def response_text() -> str:
                    await response.aread()
                    return response.text

                yield (
                    response.status_code,
                    response_text,
                    response.aiter_bytes(),
                )
        except httpx.RequestError as exc:
            raise RuntimeError(f"daemon stream failed: {exc}") from exc
        return

    from aiohttp import (  # noqa: PLC0415
        ClientError,
        ClientSession,
        ClientTimeout,
        FormData,
    )

    body = None
    if piped:
        body = FormData()
        body.add_field(
            "request",
            json.dumps(payload),
            filename="request.json",
            content_type="application/json",
        )
        body.add_field(
            "stdin",
            _stdin_chunks(),
            filename="stdin.bin",
            content_type="application/octet-stream",
        )
    try:
        async with ClientSession(timeout=ClientTimeout(total=None)) as session:
            async with asyncio.timeout(
                REMOTE_OPEN_TIMEOUT_SECONDS if remote else None
            ):
                reply = await session.post(
                    url,
                    headers=headers,
                    data=body,
                    proxy=proxy,
                    proxy_auth=proxy_auth,
                    json=payload if body is None else None,
                )
            async with reply:
                yield (
                    reply.status,
                    reply.text,
                    reply.content.iter_chunked(CHUNK_SIZE),
                )
    except (ClientError, TimeoutError) as exc:
        if remote:
            raise request_failed(url) from exc
        raise RuntimeError(f"daemon stream failed: {exc}") from exc


async def stream_shell(
    client: DaemonClient,
    path: str,
    payload: dict[str, Any],
    piped: bool,
    *,
    json_output: bool = False,
) -> int:
    """Run a shell line while uploading stdin and draining output together.

    When a policy refused part of the line, its reason follows the output
    as one line on stderr, as the SSH door prints it.

    Args:
        client (DaemonClient): The configured daemon client.
        path (str): The shell endpoint, including query parameters.
        payload (dict): The shell request.
        piped (bool): Whether to stream standard input.
        json_output (bool): Collect bytes into one JSON result at completion.
    """
    headers = client.headers()
    stdout_fd = sys.stdout.fileno()
    stderr_fd = sys.stderr.fileno()

    captured_stdout = bytearray()
    captured_stderr = bytearray()

    async def stdout(data: bytes) -> None:
        if json_output:
            captured_stdout.extend(data)
        else:
            await _write(stdout_fd, data)

    async def stderr(data: bytes) -> None:
        if json_output:
            captured_stderr.extend(data)
        else:
            await _write(stderr_fd, data)

    url = client.settings.url.rstrip("/") + path
    async with _shell_response(url, headers, payload, piped) as (
        status,
        response_text,
        chunks,
    ):
        if status == 499:
            return INTERRUPTED_STATUS
        if status >= 400:
            detail = error_message(await response_text())
            raise RuntimeError(f"error {status}: {detail}")
        terminal = await consume_stream(chunks, stdout, stderr)
    if terminal["status"] == "failed":
        raise RuntimeError(f"shell failed: {terminal['error']}")
    if terminal["status"] == "canceled":
        return INTERRUPTED_STATUS
    line = (
        "" if json_output else decision_line(decision_of(terminal["result"]))
    )
    if line:
        await _write(stderr_fd, line.encode())
    if json_output:
        result = {
            **(terminal["result"] or {}),
            "stdout": captured_stdout.decode(errors="replace"),
            "stderr": captured_stderr.decode(errors="replace"),
        }
        await _write(
            stdout_fd,
            (json.dumps(result, indent=2, ensure_ascii=False) + "\n").encode(),
        )
    return exit_code_from_response(terminal["result"])
