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
import json
from collections.abc import (
    AsyncGenerator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from contextlib import aclosing
from typing import NamedTuple, Protocol

from mirage._rs import Stream, StreamError
from mirage.concurrency.limiter import owned_task, settle
from mirage.io.constants import CHUNK_SIZE
from mirage.io.cooperative import chunks
from mirage.io.spool import ByteSpool
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource
from mirage.io.yield_budget import YieldBudget
from mirage.rs.errors import StreamRefusal
from mirage.types import JsonValue

EMPTY_REPLY = "{}"


class OpenStream:
    """One mirage-rs stream: chunks go in, the bytes they produce come out.

    Args:
        kind (str): The stream to open, e.g. ``"base64"``.
        config (Mapping[str, JsonValue]): Its configuration.
    """

    def __init__(self, kind: str, config: Mapping[str, JsonValue]) -> None:
        try:
            self._active: Stream | None = Stream(
                kind, json.dumps(config).encode()
            )
        except StreamError as exc:
            raise StreamRefusal(*exc.args) from exc
        self._closing: asyncio.Task[None] | None = None
        self._status = 0
        self._stderr = b""

    @property
    def _stream(self) -> Stream:
        if self._active is None:
            raise RuntimeError("stream is closed")
        return self._active

    @property
    def live(self) -> bool:
        """Whether the stream still owns its native engine."""
        return self._active is not None

    def close(self) -> None:
        """Release the native engine, keeping its terminal diagnostics."""
        if self._active is None:
            return
        try:
            self._status = self._active.status()
            self._stderr = self._active.take_stderr()
        finally:
            self._active = None

    def feed(self, chunk: bytes) -> bytes:
        """Push one chunk.

        Args:
            chunk (bytes): The next bytes of input.
        """
        try:
            return self._stream.feed(chunk)
        except StreamError as exc:
            raise StreamRefusal(*exc.args) from exc

    def finish(self) -> bytes:
        """End the input and return what the stream held back."""
        try:
            return self._stream.finish()
        except StreamError as exc:
            raise StreamRefusal(*exc.args) from exc

    def busy(self) -> bool:
        """Whether ``drain`` has work or output left."""
        return self._stream.busy()

    def cancel(self) -> bool:
        """Stop processing and report whether bounded retirement is available."""
        return self._stream.cancel()

    def drain(self) -> bytes:
        """Bounded steps of the work ``busy`` reports, up to a piece of
        output, and that output."""
        try:
            return self._stream.drain()
        except StreamError as exc:
            raise StreamRefusal(*exc.args) from exc

    def wants(self) -> int | None:
        """The input a multi-input stream needs next, None for none."""
        return self._stream.wants()

    def feed_input(self, index: int, chunk: bytes) -> bytes:
        """Push one chunk of input *index* to a multi-input stream.

        Args:
            index (int): The input, from 0.
            chunk (bytes): Its next bytes.
        """
        try:
            return self._stream.feed_input(index, chunk)
        except StreamError as exc:
            raise StreamRefusal(*exc.args) from exc

    def end_input(self, index: int) -> bytes:
        """End input *index* of a multi-input stream.

        Args:
            index (int): The input, from 0.
        """
        try:
            return self._stream.end_input(index)
        except StreamError as exc:
            raise StreamRefusal(*exc.args) from exc

    def begin(self, config: Mapping[str, JsonValue]) -> None:
        """Start the next input of a stream that reads one after another.

        Args:
            config (Mapping[str, JsonValue]): That input's configuration.
        """
        try:
            self._stream.begin(json.dumps(config).encode())
        except StreamError as exc:
            raise StreamRefusal(*exc.args) from exc

    def done(self) -> bool:
        """Whether the stream wants no more of the current input."""
        return self._stream.done()

    def status(self) -> int:
        """The command's exit status for the input so far."""
        if self._active is None:
            return self._status
        return self._stream.status()

    def metadata(self) -> bytes:
        """The stream's current progress as its typed JSON record."""
        return self._stream.metadata()

    def take_stderr(self) -> bytes:
        """What the stream wrote to stderr since the last call."""
        if self._active is None:
            stderr, self._stderr = self._stderr, b""
            return stderr
        return self._stream.take_stderr()

    def request(self) -> tuple[dict[str, JsonValue], bytes] | None:
        """The host operation the stream waits on and the bytes it
        carries, or None while it waits on none."""
        taken = self._stream.request()
        if taken is None:
            return None
        header, data = taken
        return json.loads(header), data

    def respond(
        self, reply: Mapping[str, JsonValue], data: bytes | Sequence[bytes]
    ) -> bytes:
        """Answer the request taken last.

        Args:
            reply (Mapping[str, JsonValue]): The host's answer.
            data (bytes | Sequence[bytes]): The bytes or parts it carries.
        """
        try:
            header = json.dumps(reply) if reply else EMPTY_REPLY
            if isinstance(data, bytes):
                return self._stream.respond(header, data)
            return self._stream.respond_parts(header, data)
        except StreamError as exc:
            raise StreamRefusal(*exc.args) from exc


class Served(NamedTuple):
    """What a host made of one request.

    Args:
        reply (dict[str, JsonValue]): The answer the stream reads.
        data (bytes | Sequence[bytes]): The bytes or parts the answer carries.
        output (ByteSource | None): What the host wrote to the output
            doing it, which goes out before the stream's next output.
    """

    reply: dict[str, JsonValue]
    data: bytes | Sequence[bytes] = b""
    output: ByteSource | None = None


class RequestHost(Protocol):
    """Serves the requests of a stream that reaches files and commands;
    ``errors`` gathers its stderr and theirs, in order."""

    @property
    def errors(self) -> ByteSpool: ...

    async def serve(
        self, request: Mapping[str, JsonValue], data: bytes
    ) -> Served:
        """Do one request.

        Args:
            request (Mapping[str, JsonValue]): What the stream asks.
            data (bytes): The bytes it carries.
        """
        ...


async def serve_requests(
    stream: OpenStream, host: RequestHost
) -> AsyncGenerator[bytes, None]:
    """Run a stream until it waits on neither work nor its host, a bounded
    call at a time, serving each request it makes. What a step says on
    stderr goes to ``host.errors`` after the output it wrote, as its order
    within the step is unknown, and still goes when a reader closes on
    that output, unless closing it closed the host first; a stream pauses
    around a diagnostic that must come before the output that follows
    it.

    Args:
        stream (OpenStream): The command engine.
        host (RequestHost): Serves its requests.
    """
    budget = YieldBudget()
    finished = False
    while not finished:
        if stream.busy():
            await budget.run()
            output = stream.drain()
        elif (taken := stream.request()) is not None:
            await budget.run()
            served = await host.serve(*taken)
            del taken
            if served.output is not None:
                async with aclosing(chunks(served.output)) as pulled:
                    async for chunk in pulled:
                        yield chunk
            output = stream.respond(served.reply, served.data)
            del served
        else:
            output = stream.finish()
            finished = True
        said = stream.take_stderr()
        try:
            if output:
                yield output
        finally:
            if said and not host.errors.closed:
                await host.errors.append(said)


def open_stream(kind: str, config: Mapping[str, JsonValue]) -> OpenStream:
    """Open the mirage-rs stream *kind*.

    Args:
        kind (str): The stream to open.
        config (Mapping[str, JsonValue]): Its configuration.
    """
    return OpenStream(kind, config)


async def run_stream(
    kind: str, config: Mapping[str, JsonValue], source: ByteSource
) -> AsyncGenerator[bytes, None]:
    """Stream *source* through *kind*, one bounded chunk at a time.

    A refusal raises ``StreamRefusal`` holding the output written before
    it, so the caller records the failure before it passes that output on:
    a reader that stops at the output would otherwise never see it.

    Args:
        kind (str): The stream to open.
        config (Mapping[str, JsonValue]): Its configuration.
        source (ByteSource): The input bytes.
    """
    stream = open_stream(kind, config)
    async with aclosing(stream_output_chunks(stream, source)) as output:
        async for chunk in output:
            yield chunk


async def _batches(source: ByteSource) -> AsyncGenerator[bytes, None]:
    """Join short reads up to one chunk without retaining the fragments."""
    pending = bytearray()
    async with aclosing(chunks(source)) as bounded:
        async for part in bounded:
            if pending and len(pending) + len(part) > CHUNK_SIZE:
                yield bytes(pending)
                pending.clear()
            if len(part) == CHUNK_SIZE:
                yield part
            else:
                pending.extend(part)
                if len(pending) == CHUNK_SIZE:
                    yield bytes(pending)
                    pending.clear()
    if pending:
        yield bytes(pending)


async def reduce_stream(
    kind: str, config: Mapping[str, JsonValue], source: ByteSource
) -> bytes:
    """Batch input only for commands that read through EOF for one result.

    Args:
        kind (str): The stream to open.
        config (Mapping[str, JsonValue]): Its configuration.
        source (ByteSource): Input whose read boundaries do not affect the result.
    """
    bounded = chunks(source) if isinstance(source, bytes) else _batches(source)
    async with aclosing(
        _feed_stream(open_stream(kind, config), bounded)
    ) as output:
        return b"".join([part async for part in output])


async def drained(
    stream: OpenStream,
    budget: YieldBudget,
    first: bytes | None = None,
    *,
    every_step: bool = False,
) -> AsyncGenerator[bytes, None]:
    """Yield one step and its bounded drains before another input is read.

    Args:
        stream (OpenStream): The command engine.
        budget (YieldBudget): Checks for cancellation between calls.
        first (bytes | None): Output already written by feed or finish.
        every_step (bool): Include silent steps for immediate diagnostics.
    """
    if first is not None and (first or every_step):
        yield first
    while stream.busy():
        await budget.run()
        output = stream.drain()
        if output or every_step:
            yield output


async def merge_output(
    stream: OpenStream, read: Callable[[int], Awaitable[bytes | None]]
) -> AsyncGenerator[bytes, None]:
    """Feed a multi-input stream the input its ``wants`` names until it
    wants none, handing on its output a bounded call at a time.

    Args:
        stream (OpenStream): The command engine.
        read (Callable[[int], Awaitable[bytes | None]]): An input's next
            chunk, None at its end.
    """
    budget = YieldBudget()
    output = b""
    while True:
        if output:
            yield output
        if stream.busy():
            async for out in drained(stream, budget):
                yield out
        index = stream.wants()
        if index is None:
            break
        await budget.run()
        chunk = await read(index)
        output = (
            stream.end_input(index)
            if chunk is None
            else stream.feed_input(index, bytes(chunk))
        )
    async for out in drained(stream, budget, stream.finish()):
        yield out


async def chain_output(
    stream: OpenStream, sources: Sequence[ByteSource]
) -> AsyncGenerator[bytes, None]:
    """Feed a stream that reads its inputs one after another each source in
    turn, through ``merge_output``, and close the sources.

    Args:
        stream (OpenStream): The command engine.
        sources (Sequence[ByteSource]): Its inputs, in order.
    """
    inputs = [chunks(source) for source in sources]

    async def read(index: int) -> bytes | None:
        return await anext(inputs[index], None)

    try:
        async with aclosing(merge_output(stream, read)) as output:
            async for chunk in output:
                yield chunk
    finally:
        await close_stream(stream)
        for each, source in zip(inputs, sources):
            await each.aclose()
            await close_quietly(source)


def stream_output_chunks(
    stream: OpenStream, source: ByteSource, *, owns_stream: bool = True
) -> AsyncGenerator[bytes, None]:
    return _feed_stream(stream, chunks(source), owns_stream=owns_stream)


async def _feed_stream(
    stream: OpenStream,
    bounded: AsyncGenerator[bytes, None],
    *,
    owns_stream: bool = True,
) -> AsyncGenerator[bytes, None]:
    budget = YieldBudget()
    try:
        async with aclosing(bounded):
            async for chunk in bounded:
                if output := stream.feed(chunk):
                    yield output
                if stream.busy():
                    async for out in drained(stream, budget):
                        yield out
                if stream.done():
                    break
        async for out in drained(stream, budget, stream.finish()):
            yield out
    finally:
        if owns_stream:
            await close_stream(stream)


async def close_stream(stream: OpenStream) -> None:
    """Retire cancelled records through bounded calls before native release.

    Args:
        stream (OpenStream): The owned command engine.
    """
    if not stream.live:
        return
    if stream._closing is None:

        async def retire() -> None:
            try:
                if stream.cancel():
                    async for _ in drained(stream, YieldBudget()):
                        pass
            finally:
                stream.close()

        stream._closing = owned_task(retire())
    await settle(stream._closing)
