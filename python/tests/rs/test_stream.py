import asyncio
import base64
import hashlib
import json
import sys
import threading
from collections.abc import Mapping

import pytest

from mirage._rs import Stream, StreamError
from mirage.concurrency.worker import Worker
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.spool import ByteSpool
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import (
    OpenStream,
    Served,
    close_stream,
    open_stream,
    reduce_stream,
    run_stream,
    serve_requests,
)
from mirage.types import JsonValue

DECODE = {"mode": "decode", "ignore_garbage": False}


@pytest.mark.asyncio
async def test_reduction_batches_small_reads_and_preserves_full_chunks(
    monkeypatch,
):
    first = b"x" * CHUNK_SIZE
    last = b"y" * (CHUNK_SIZE + 2)
    sizes = []
    feed = OpenStream.feed

    def record(stream, chunk):
        sizes.append(len(chunk))
        return feed(stream, chunk)

    async def fragments():
        for offset in range(0, len(first), 16):
            yield first[offset : offset + 16]
        yield b""
        yield b"abc"
        yield last

    monkeypatch.setattr(OpenStream, "feed", record)
    digest = await reduce_stream(
        "digest", {"algorithm": "sha256", "encoding": "hex"}, fragments()
    )
    assert digest == hashlib.sha256(first + b"abc" + last).hexdigest().encode()
    assert sizes == [CHUNK_SIZE, 3, CHUNK_SIZE, 2]


def test_a_bad_config_refuses_with_no_output():
    with pytest.raises(StreamRefusal) as refused:
        open_stream("base64", {"mode": "nope"})
    assert refused.value.message.startswith("bad stream config")
    assert refused.value.output == b""


@pytest.mark.asyncio
async def test_a_refusal_keeps_the_output_before_it():
    data = bytes(range(256)) * 1024
    out = b""
    with pytest.raises(StreamRefusal) as refused:
        async for part in run_stream(
            "base64", DECODE, base64.b64encode(data) + b"*"
        ):
            out += part
    assert out + refused.value.output == data


def test_one_stream_reads_one_input_after_another():
    stream = open_stream(
        "grep", {"patterns": ["*a"], "syntax": "extended", "count": True}
    )
    assert stream.take_stderr() == (
        b"grep: warning: * at start of expression\n"
    )
    for data, count, status in ((b"a\nb\n", b"1\n", 0), (b"b\n", b"0\n", 1)):
        stream.begin({"label": "in"})
        assert stream.feed(data) == b""
        assert not stream.done()
        assert stream.finish() == count
        assert stream.status() == status


@pytest.mark.asyncio
async def test_closed_wrapper_keeps_terminal_results_without_native_owner():
    stream = open_stream(
        "grep", {"patterns": ["*a"], "syntax": "extended", "count": True}
    )
    stream.begin({"label": "in"})
    stream.feed(b"b\n")
    assert stream.finish() == b"0\n"
    await close_stream(stream)
    await close_stream(stream)
    assert not stream.live
    assert stream.status() == 1
    assert stream.take_stderr() == b"grep: warning: * at start of expression\n"
    assert stream.take_stderr() == b""
    with pytest.raises(RuntimeError, match="stream is closed"):
        stream.feed(b"a\n")


@pytest.mark.asyncio
async def test_close_settles_retirement_despite_repeated_cancellation(
    monkeypatch,
):
    stream = open_stream("base64", DECODE)
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = []

    async def retirement(*_):
        entered.set()
        await release.wait()
        assert stream.live
        calls.append("drained")
        yield b""

    monkeypatch.setattr(stream, "cancel", lambda: True)
    monkeypatch.setattr("mirage.rs.stream.drained", retirement)
    closing = asyncio.create_task(close_stream(stream))
    await entered.wait()
    closing.cancel()
    await asyncio.sleep(0)
    closing.cancel()
    again = asyncio.create_task(close_stream(stream))
    release.set()
    await asyncio.gather(closing, again)
    assert calls == ["drained"]
    assert not stream.live


def test_a_stream_of_one_input_refuses_another():
    with pytest.raises(StreamRefusal):
        open_stream("base64", DECODE).begin({})


def test_a_stream_that_answers_no_test_refuses_one():
    with pytest.raises(StreamError, match="answers no test"):
        Stream("base64", json.dumps(DECODE).encode()).test(b"")


def test_a_stream_may_be_freed_on_another_thread(monkeypatch):
    # Python's cycle collector frees objects on whichever thread it runs.
    raised = []
    monkeypatch.setattr(sys, "unraisablehook", raised.append)
    held = [open_stream("grep", {"patterns": ["a"], "syntax": "basic"})]
    thread = threading.Thread(target=held.clear)
    thread.start()
    thread.join()
    assert held == [] and raised == []


@pytest.mark.asyncio
async def test_native_refusal_keeps_message_and_partial_output_through_worker():
    worker = Worker()
    try:
        with pytest.raises(StreamRefusal) as refused:
            await worker.call(
                exec,
                "from mirage.rs.stream import open_stream\n"
                "stream = open_stream('base64', "
                "{'mode': 'decode', 'ignore_garbage': False})\n"
                "stream.feed(b'YQ==*')",
            )
        assert refused.value.message == "base64: invalid input"
        assert str(refused.value) == "base64: invalid input"
        assert refused.value.output == b"a"
        assert await worker.call(len, b"healthy") == 7
    finally:
        await worker.close()


class _Errors(ByteSpool):
    def __init__(self) -> None:
        super().__init__()
        self.sizes: list[int] = []

    async def append(self, data: bytes) -> None:
        self.sizes.append(len(data))
        await super().append(data)


class _NoRequests:
    def __init__(self) -> None:
        self.errors = _Errors()

    async def serve(
        self, request: Mapping[str, JsonValue], data: bytes
    ) -> Served:
        raise AssertionError(f"unexpected request {request!r}")


class _Files:
    def __init__(self, rows: list[bytes]) -> None:
        self.errors = _Errors()
        self.rows = iter(rows)
        self.writes: list[bytes] = []

    async def serve(
        self, request: Mapping[str, JsonValue], data: bytes
    ) -> Served:
        if request["op"] == "read":
            row = next(self.rows, None)
            if row is None:
                return Served({"end": True})
            return Served({}, [row[:1], b"", row[1:]])
        assert request["path"] == 'out"ÿ'
        if request["op"] == "write":
            self.writes.append(data)
        else:
            assert request["op"] == "flush"
        return Served({})


@pytest.mark.asyncio
async def test_multipart_replies_preserve_binary_writes() -> None:
    window = 96 * 1024
    rows = [
        b"\0" + b"\xff" * (size - 2) + b"\n"
        for size in (window - 2, window - 1, 8)
    ]
    host = _Files(rows)
    stream = open_stream("sed", {"pieces": [{"text": 'w out"ÿ'}]})
    try:
        output = b"".join(
            [part async for part in serve_requests(stream, host)]
        )
        assert output == b"".join(rows) == b"".join(host.writes)
        assert host.errors.sizes == []
        assert stream.status() == 0
    finally:
        await host.errors.close()
        await close_stream(stream)


@pytest.mark.asyncio
async def test_stderr_leaves_the_stream_after_each_drain() -> None:
    program = (
        'BEGIN { for (i = 0; i < 100000; i++) print "line" > "/dev/stderr" }'
    )
    stream = open_stream("awk", {"program": program})
    host = _NoRequests()
    async for _ in serve_requests(stream, host):
        pass
    await host.errors.close()
    assert sum(host.errors.sizes) == 500000
    assert min(host.errors.sizes) > 0
    assert max(host.errors.sizes) < 70000
