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
import inspect
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import TypeVar

from mirage.errors.types import CommandTimeoutError
from mirage.io.stream import close_quietly, ensure_stream
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.types import Limit, OnExceed

logger = logging.getLogger(__name__)

TRUNCATION_NOTICE = "output truncated at limit"
T = TypeVar("T")


async def run_with_timeout(
    coro: Awaitable[T],
    seconds: float | None,
    name: str,
    start: float | None = None,
    reached: Callable[[], None] | None = None,
) -> T:
    """Wrap a coroutine with a deadline, mapping overrun to a timeout error.

    Used by eager builtins, dry-run, and VFS ops. Returns the coroutine
    result unchanged when seconds is falsy or non-positive. Its timers
    hold no context: a cancelled one stays on the loop until its time,
    and would keep what the call's context holds alive that long.

    Args:
        coro (Awaitable[T]): the awaitable to run.
        seconds (float | None): timeout budget, or None to disable.
        name (str): command/op name for the timeout message.
        start (float | None): the loop time the budget began, when work
            before this call already spent part of it; None for now.
        reached (Callable[[], None] | None): told as the deadline passes,
            before what runs is cancelled.
    """
    if not seconds or seconds <= 0:
        return await coro
    loop = asyncio.get_running_loop()
    if start is not None and loop.time() >= start + seconds:
        # Spent before the call: a deadline already past fires only at
        # the call's first suspension, which a quick call never reaches.
        if inspect.iscoroutine(coro):
            coro.close()
        raise CommandTimeoutError(name or "?", seconds)
    when = (loop.time() if start is None else start) + seconds
    deadline = asyncio.timeout(None)
    timer = (
        None
        if reached is None
        else loop.call_at(
            when,
            contextvars.copy_context().run,
            reached,
            context=contextvars.Context(),
        )
    )
    try:
        async with deadline:
            contextvars.Context().run(deadline.reschedule, when)
            return await coro
    except TimeoutError as exc:
        if not deadline.expired():
            raise
        raise CommandTimeoutError(name or "?", seconds) from exc
    finally:
        if timer is not None:
            timer.cancel()


def _build_notice(limit: Limit) -> bytes:
    parts: list[str] = []
    if limit.max_lines is not None:
        parts.append(f"{limit.max_lines} lines")
    if limit.max_bytes is not None:
        parts.append(f"{limit.max_bytes} bytes")
    detail = " / ".join(parts)
    return (
        f"{TRUNCATION_NOTICE} ({detail}); "
        "narrow the selection or raise command_limits for this command\n"
    ).encode()


async def _bounded_stream(
    src: ByteSource, io: IOResult, limit: Limit, command: str = ""
) -> AsyncIterator[bytes]:
    """Pass ``src`` on up to ``limit``, noting on ``io`` where it cut.

    A source that is cut ends before the notice is added: what it says as
    it ends comes first, and one that sets its whole stderr then does not
    drop the notice.

    A chunk is cut at the line limit by finding its lines one at a time
    when fewer are left than one per 2 KiB of it, about what a find
    costs against counting, and by counting them first
    otherwise, so neither a short limit over a long chunk nor a long one
    over many short lines reads much past what it keeps.

    Args:
        src (ByteSource): The output to pass on.
        io (IOResult): Where the notice and the exit code go.
        limit (Limit): The bytes and lines kept.
        command (str): The command the notice names.
    """
    total = lines = 0
    cut = False
    src_stream = ensure_stream(src)
    try:
        async for chunk in src_stream:
            end = len(chunk)
            if limit.max_bytes is not None:
                end = min(end, max(0, limit.max_bytes - total))
            if limit.max_lines is not None:
                remaining = limit.max_lines - lines
                if remaining <= 0:
                    end = 0
                elif (
                    remaining * 2048 <= end
                    or chunk.count(b"\n", 0, end) >= remaining
                ):
                    at = 0
                    for _ in range(remaining):
                        newline = chunk.find(b"\n", at, end)
                        if newline < 0:
                            break
                        at = newline + 1
                    else:
                        end = at
            kept = chunk[:end]
            total += end
            lines += kept.count(b"\n")
            if kept:
                yield kept
            if end < len(chunk):
                cut = True
                break
    finally:
        await close_quietly(src_stream)
        await close_quietly(src)
    if not cut:
        return
    prefix = f"{command}: ".encode() if command else b""
    io.stderr = await materialize(io.stderr) + prefix + _build_notice(limit)
    if limit.on_exceed is OnExceed.ERROR:
        io.exit_code = 1
    elif io.limit_exit_code is not None:
        io.exit_code = io.limit_exit_code


async def truncate_stream(
    src: ByteSource,
    io: IOResult,
    limit: Limit,
) -> AsyncIterator[bytes]:
    """Lazily truncate a byte stream and attach the outcome to ``io``.

    Unlike :func:`guard_output`, this never gathers the stream. Sources that
    may be endless use it before any VALUE barrier can materialize them.
    """
    max_bytes = limit.max_bytes
    if max_bytes is None:
        async for chunk in ensure_stream(src):
            yield chunk
        return

    emitted = 0
    async for chunk in ensure_stream(src):
        remaining = max_bytes - emitted
        if len(chunk) <= remaining:
            yield chunk
            emitted += len(chunk)
            continue
        if remaining > 0:
            yield chunk[:remaining]
        notice = _build_notice(limit)
        existing = await materialize(io.stderr)
        io.stderr = existing + notice
        if limit.on_exceed is OnExceed.ERROR:
            io.exit_code = 1
        return


async def _error_stream(
    src: ByteSource, io: IOResult, limit: Limit, command: str
) -> AsyncIterator[bytes]:
    outcome = IOResult()
    data = await materialize(_bounded_stream(src, outcome, limit, command))
    if outcome.stderr is not None:
        io.stderr = await materialize(io.stderr) + await materialize(
            outcome.stderr
        )
    if outcome.exit_code:
        io.exit_code = outcome.exit_code
    elif data:
        yield data


def guard_io(
    stdout: ByteSource | None,
    io: IOResult,
    limit: Limit | None,
    command: str = "",
) -> ByteSource | None:
    """Bound a terminal stream and settle its outcome as its owner consumes it.

    Args:
        stdout (ByteSource | None): the command's output stream.
        io (IOResult): mutable outcome settled while stdout is consumed.
        limit (Limit | None): resolved output bound.
        command (str): command to identify in a truncation notice.
    """
    if (
        stdout is None
        or limit is None
        or (limit.max_lines is None and limit.max_bytes is None)
    ):
        return stdout
    if limit.on_exceed is OnExceed.ERROR:
        return _error_stream(stdout, io, limit, command)
    return _bounded_stream(stdout, io, limit, command)


async def guard_output(
    stdout: ByteSource | None,
    stderr: ByteSource | None,
    exit_code: int,
    limit: Limit | None,
) -> tuple[ByteSource | None, ByteSource | None, int]:
    """Apply output caps at a boundary and merge the outcome.

    The one boundary rule, shared by the command tree and the
    whole-line runtimes: cap stdout, append the truncation notice to
    stderr, and let an ERROR-mode guard override the exit code.

    Args:
        stdout (ByteSource | None): the output to cap.
        stderr (ByteSource | None): the error stream to carry the
            notice.
        exit_code (int): the run's exit code.
        limit (Limit | None): resolved limit.
    """
    io = IOResult(stderr=stderr, exit_code=exit_code)
    guarded = guard_io(stdout, io, limit)
    data = await materialize(guarded) if guarded is not None else None
    return data, io.stderr, io.exit_code
