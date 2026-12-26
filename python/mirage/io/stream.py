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
import logging
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Generator,
    Iterable,
)
from functools import partial
from io import BytesIO
from typing import Any, Generic, TypeVar, cast

from mirage.concurrency.limiter import owned_task, settle
from mirage.io import IOResult
from mirage.io.async_line_iterator import SharedInput
from mirage.io.types import ByteSource
from mirage.io.yield_budget import YieldBudget

logger = logging.getLogger(__name__)
_T = TypeVar("_T")


class SharedStdin(SharedInput):
    """One lazy cursor shared by the commands inheriting an input
    descriptor (xargs's and find's children).

    Pulls are serialized, so concurrent consumers neither replay bytes
    nor pull the source at once. Each pull hands over a whole chunk, and
    a command that stops early gives back what it left, as off a file
    (``seekable``), so its successor reads on from there; one that fails
    leaves the input to the next.

    Args:
        source (ByteSource): the inherited input, still unread.
    """

    def __init__(self, source: ByteSource) -> None:
        super().__init__(source, seekable=True)
        self._lock = asyncio.Lock()

    async def __anext__(self) -> bytes:
        async with self._lock:
            return await super().__anext__()

    async def discard(self) -> None:
        """Leave the input to the next command, however this one ended."""


async def drain(stream: ByteSource | None) -> None:
    if stream is None or isinstance(stream, bytes):
        return
    async for _ in stream:
        pass


async def close_quietly(stream: bytes | AsyncIterator[_T] | None) -> None:
    """Best-effort close on an async generator stream.

    Calls the underlying Python `aclose()` protocol. Ensures VFS
    cleanup (HTTP connections, file handles) fires promptly instead of
    waiting for GC. Harmless on exhausted streams and on bytes/None.
    """
    if stream is None or isinstance(stream, bytes):
        return
    closer = getattr(stream, "aclose", None)
    if closer is None:
        return
    try:
        await closer()
    except Exception as exc:
        # closing a drained stream is cleanup; failures must not mask the
        # consumer's own result
        logger.debug("stream closer failed: %s", exc)


async def counted(
    source: AsyncIterator[bytes], count: list[int]
) -> AsyncGenerator[bytes, None]:
    """``source`` passed on, its bytes added up, and closed with this.

    Args:
        source (AsyncIterator[bytes]): the bytes.
        count (list[int]): one slot, a part's bytes added before the
            part goes on.
    """
    try:
        async for part in source:
            count[0] += len(part)
            yield part
    finally:
        await close_quietly(source)


class InlineAwait(Generic[_T]):
    """Await an awaitable inside the awaiting task.

    asyncio runs a coroutine in another context, or lets another task
    cancel it, only through a task of its own, and a task costs two turns
    of the event loop: on a command's output that is most of what one
    write costs. This drives the awaitable's own steps instead and hands
    the event loop each future a step waits on, so the awaiting task waits
    on it directly. ``cancel`` does what cancelling such a task would: it
    cancels the future the step waits on, or throws CancelledError into
    the next step.

    Args:
        awaitable (Awaitable[_T]): what to await, once.
    """

    def __init__(self, awaitable: Awaitable[_T]) -> None:
        self._awaitable = awaitable
        self._waiting: Any = None
        self._cancelling = False
        self._finished = False
        self._ended: asyncio.Future[None] | None = None

    def cancel(self) -> None:
        """Cancel the step in flight, or the next one to run."""
        waiting = self._waiting
        if isinstance(waiting, asyncio.Future) and waiting.cancel():
            return
        self._cancelling = True

    def ended(self) -> asyncio.Future[None]:
        """A future that resolves once the last step has run."""
        if self._ended is None:
            self._ended = asyncio.get_running_loop().create_future()
            if self._finished:
                self._ended.set_result(None)
        return self._ended

    def _step(
        self, steps: Any, value: Any, error: BaseException | None
    ) -> Any:
        if error is not None:
            return steps.throw(error)
        return steps.send(value)

    def __await__(self) -> Generator[Any, None, _T]:
        steps = self._awaitable.__await__()
        value: Any = None
        error: BaseException | None = None
        try:
            while True:
                if self._cancelling and error is None:
                    self._cancelling = False
                    error = asyncio.CancelledError()
                try:
                    yielded = self._step(steps, value, error)
                except StopIteration as stop:
                    return cast(_T, stop.value)
                self._waiting = yielded
                try:
                    value, error = (yield yielded), None
                except GeneratorExit:
                    steps.close()
                    raise
                except BaseException as exc:
                    value, error = None, exc
                finally:
                    self._waiting = None
        finally:
            self._finished = True
            if self._ended is not None and not self._ended.done():
                self._ended.set_result(None)


class OutputStream:
    """Own producer cleanup even when its byte iterator was never started.

    Args:
        source (AsyncIterator[bytes]): the bytes.
        close (Callable[[], Awaitable[None]]): releases what the producer
            holds.
        eager (bool): pulling ahead reads nothing (a command with no
            input or file operands, ``seq``), so a pipe takes what fits
            in its buffer as a writer's own process would write it.
        paced (bool): its bytes come on their own time (an interpreter, a
            network body, a followed file), so the runner never marks it
            ``steady``.
        steady (bool): a pull waits on nothing but storage and the
            command's input, so once its reader leaves a pipe goes on
            pulling it into the room the pipe's buffer had, as a writer
            process goes on writing (``pump``). Set by the handler runner
            for a stream that is not ``paced``.
        runs_on (bool): its program goes on once its reader left (``find
            -exec``, ``xargs``), so closing it waits for the rest of that
            program, which a cancel of who closes it stops.
    """

    def __init__(
        self,
        source: AsyncIterator[bytes],
        close: Callable[[], Awaitable[None]],
        eager: bool = False,
        paced: bool = False,
        steady: bool = False,
        runs_on: bool = False,
    ) -> None:
        self._source = source
        self._close = close
        self.eager = eager
        self.paced = paced
        self.steady = steady
        self.runs_on = runs_on
        self._pull: InlineAwait[bytes] | None = None
        self._closing: asyncio.Task[None] | None = None

    def __aiter__(self) -> "OutputStream":
        return self

    async def __anext__(self) -> bytes:
        if self._closing is not None:
            raise StopAsyncIteration
        # In the consumer's own task, which a close from another task can
        # still cancel: a task per pull would cost as much as the write.
        pull = InlineAwait(anext(self._source))
        self._pull = pull
        try:
            return await pull
        except BaseException:
            if self._pull is pull:
                self._pull = None
            await self.aclose()
            raise
        finally:
            if self._pull is pull:
                self._pull = None

    async def _finish(self) -> None:
        pull = self._pull
        if pull is not None:
            pull.cancel()
            await settle(pull.ended())
        close = getattr(self._source, "aclose", None)
        try:
            if close is not None:
                await close()
        finally:
            await self._close()

    async def aclose(self) -> None:
        if self._closing is None:
            self._closing = owned_task(self._finish())
        current = asyncio.current_task()
        if self.runs_on and not (current and current.cancelling()):
            # A cancel ends the program once, and its cleanup is let finish.
            # A caller cancelled before had it end as this began.
            try:
                await asyncio.shield(self._closing)
            except asyncio.CancelledError:
                self._closing.cancel()
                await settle(self._closing)
                raise
        await settle(self._closing)


def is_steady(stream: ByteSource | None) -> bool:
    """Whether pulling ``stream`` waits on no clock or program: output
    already made, or a stream marked so (``OutputStream.steady``).

    Args:
        stream (ByteSource | None): a command's output.
    """
    return (
        stream is None
        or isinstance(stream, bytes)
        or (isinstance(stream, OutputStream) and stream.steady)
    )


def with_flags_of(
    stream: ByteSource | None, source: AsyncIterator[bytes]
) -> AsyncIterator[bytes]:
    """``source``, which passes ``stream`` on, with the flags ``stream``
    carries (``OutputStream.eager``, ``paced``, ``steady``, ``runs_on``),
    since it writes as what it passes on does.

    Args:
        stream (ByteSource | None): what ``source`` passes on.
        source (AsyncIterator[bytes]): the bytes; closing the result
            closes it.
    """
    if not isinstance(stream, OutputStream) or not (
        stream.eager or stream.paced or stream.steady or stream.runs_on
    ):
        return source
    return OutputStream(
        source,
        partial(close_quietly, source),
        eager=stream.eager,
        paced=stream.paced,
        steady=stream.steady,
        runs_on=stream.runs_on,
    )


async def discard_streams(*streams: ByteSource | None) -> None:
    """Discard failed reads without changing normal early-close behavior."""
    for stream in streams:
        if isinstance(stream, SharedInput):
            await stream.discard()
        else:
            await close_quietly(stream)


async def discard_io(io: IOResult) -> None:
    await discard_streams(io.stdout, io.stderr)


def async_chain(streams: Iterable[ByteSource | None]) -> AsyncIterator[bytes]:
    """The streams one after another, ``paced`` if any of them is and
    ``steady`` if they all are.

    Args:
        streams (Iterable[ByteSource | None]): the parts; None is skipped.
    """
    sources = list(streams)

    async def output() -> AsyncIterator[bytes]:
        for source in sources:
            if source is None:
                continue
            async for part in ensure_stream(source):
                yield part

    async def close() -> None:
        for source in sources:
            await close_quietly(source)

    return OutputStream(
        output(),
        close,
        paced=any(
            isinstance(source, OutputStream) and source.paced
            for source in sources
        ),
        steady=all(map(is_steady, sources)),
    )


async def feed(
    stdin: ByteSource | None,
    write: Callable[[bytes], Awaitable[None]],
    end: Callable[[], Awaitable[None]],
    exited: Callable[[], bool],
    closed: Callable[[Exception], bool] | None = None,
) -> None:
    """Write a program's input as it is read, then end it: a finite
    command waits for that end. A program that ended first, or closed
    its input (a broken pipe, or what ``closed`` says means that), has
    taken what it wanted, so neither fails the run; an input that fails
    as it is read does. Mirrors TypeScript's ``feed``.

    Args:
        stdin (ByteSource | None): the input; None ends it at once.
        write (Callable[[bytes], Awaitable[None]]): sends one chunk,
            waiting while the program is behind.
        end (Callable[[], Awaitable[None]]): ends the input.
        exited (Callable[[], bool]): whether the program has ended, for
            a cancel that lands after it.
        closed (Callable[[Exception], bool] | None): which other errors
            mean the program closed its input.
    """
    try:
        async for chunk in async_chain([stdin] if stdin is not None else []):
            if not await _delivered(write(chunk), closed):
                return
        await _delivered(end(), closed)
    except asyncio.CancelledError:
        if not exited():
            raise
        logger.debug("a program ended before consuming its input")


async def _delivered(
    step: Awaitable[None], closed: Callable[[Exception], bool] | None
) -> bool:
    """Whether one step of a program's input landed; False when the
    program had closed its input.

    Args:
        step (Awaitable[None]): a write or the end.
        closed (Callable[[Exception], bool] | None): which other errors
            than a broken pipe mean the program closed its input.
    """
    try:
        await step
    except Exception as exc:
        if not isinstance(exc, (BrokenPipeError, ConnectionResetError)) and (
            closed is None or not closed(exc)
        ):
            raise
        logger.debug("a program closed its input: %s", exc)
        return False
    return True


async def yield_bytes(data: bytes) -> AsyncIterator[bytes]:
    yield data


def ensure_stream(src: ByteSource) -> AsyncIterator[bytes]:
    """Present a byte source as a stream.

    An iterator is returned as itself, so closing the consumer closes
    its source; bytes become a one-chunk stream.

    Args:
        src (ByteSource): Bytes or an async byte iterator.

    Returns:
        AsyncIterator[bytes]: ``src`` itself, or ``yield_bytes(src)``.
    """
    return yield_bytes(src) if isinstance(src, bytes) else src


async def prime_stream(
    source: AsyncIterator[bytes],
    failed: Callable[[Exception], None] | None = None,
) -> ByteSource:
    """Open a reader before creating its destination.

    Args:
        source (AsyncIterator[bytes]): the owned reader.
        failed (Callable | None): observes a failure after the first pull.
    """
    try:
        first = await anext(source, b"")
    except BaseException:
        await close_quietly(source)
        raise

    async def rest() -> AsyncIterator[bytes]:
        try:
            if first:
                yield first
            async for chunk in source:
                yield chunk
        except Exception as exc:
            if failed is not None:
                failed(exc)
            raise
        finally:
            await close_quietly(source)

    return OutputStream(rest(), lambda: close_quietly(source))


def slice_stream(
    source: ByteSource, offset: int = 0, size: int | None = None
) -> OutputStream:
    """Take a byte window without materializing its prefix or suffix.

    Args:
        source (ByteSource): input owned by this window.
        offset (int): bytes to skip.
        size (int | None): maximum bytes to yield, None for the remainder.
    """
    if offset < 0 or (size is not None and size < 0):
        raise ValueError("stream window must be nonnegative")

    async def window() -> AsyncIterator[bytes]:
        skipped, remaining = offset, size
        if remaining == 0:
            return
        budget = YieldBudget()
        async for part in ensure_stream(source):
            # Skipped and empty chunks never reach the consumer's budget.
            if len(part) <= skipped:
                skipped -= len(part)
                await budget.run()
                continue
            if skipped:
                part = part[skipped:]
                skipped = 0
            if remaining is not None:
                part = part[:remaining]
                remaining -= len(part)
            yield part
            if remaining == 0:
                return

    return OutputStream(window(), partial(close_quietly, source))


async def _rechunk_parts(
    source: ByteSource, size: int
) -> AsyncIterator[bytes]:
    pending = BytesIO()
    async for part in ensure_stream(source):
        start = 0
        if held := pending.tell():
            start = size - held
            pending.write(part[:start])
            if len(part) < start:
                continue
            yield pending.getvalue()
            pending = BytesIO()
        while start + size <= len(part):
            yield part[start : start + size]
            start += size
        if start < len(part):
            pending.write(part[start:])
    if pending.tell():
        yield pending.getvalue()


def rechunk(source: ByteSource, size: int) -> OutputStream:
    """Re-cut a stream into parts of up to ``size`` bytes, joining short
    ones, so a consumer pays once per block rather than once per record.

    Args:
        source (ByteSource): input owned by the result.
        size (int): the largest part.
    """

    if size <= 0:
        raise ValueError("chunk size must be positive")
    return OutputStream(
        _rechunk_parts(source, size), partial(close_quietly, source)
    )
