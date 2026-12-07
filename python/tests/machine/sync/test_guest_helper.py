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

import asyncio
import json
import re
import tracemalloc
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from dataclasses import asdict, is_dataclass
from hashlib import sha256
from typing import cast
from unittest.mock import AsyncMock

import pytest

from mirage.machine.constants import SYNC_PART_BYTES
from mirage.machine.sync.guest_helper import (
    FRAME_BYTES,
    HELPER_BYTES,
    HELPER_NAME,
    HELPER_SHA256,
    GuestChannelLost,
    GuestHelper,
    GuestHelperError,
    GuestProtocolError,
    GuestReach,
    GuestTransfer,
)
from mirage.machine.sync.types import MountSyncConfig, ScratchPolicy
from mirage.types import JsonObject, JsonValue

INCARNATION = "1" * 32
SHA256 = sha256().hexdigest()
TRANSFER = GuestTransfer("xfer", 1, 1, SHA256)
EMPTY_TRANSFER: JsonObject = {
    "id": "empty",
    "parts": 0,
    "size": 0,
    "sha256": SHA256,
}
BLOCKING_RUN: JsonObject = {"tag": "tag", "run": "run", "pids": [10, 20]}
ADMISSION: JsonObject = {"state": "closed", "generation": 1}
GROUP: JsonObject = {
    "populated": True,
    "frozen": None,
    "blocking": [BLOCKING_RUN],
}
ROOT: JsonObject = {
    "root": "data",
    "path": "/data",
    "incarnation": INCARNATION,
    "cursor": 0,
    "pending": None,
    "sealed": {"attempt": "attempt", "sha256": SHA256},
    "scratch_reset": False,
}
STATE: JsonObject = {"admission": ADMISSION, "group": GROUP, "roots": [ROOT]}


def _reply(line: str, fields: JsonObject) -> str:
    return (
        json.dumps(
            {"v": 1, "id": json.loads(line)["id"], "ok": True, **fields},
            ensure_ascii=False,
            separators=(",", ":"),
        )
        + "\n"
    )


def _state(line: str) -> str:
    return _reply(line, STATE)


class _Transport:
    def __init__(self, exchange: Callable[[str], str] = _state) -> None:
        self.exchange = AsyncMock(side_effect=exchange)
        self.upload = AsyncMock()
        self.download = AsyncMock()
        self.reach = AsyncMock(return_value=GuestReach("running"))
        self.pause = AsyncMock()
        self.stop = AsyncMock()


async def _source(*chunks: bytes) -> AsyncIterator[bytes]:
    for chunk in chunks:
        yield chunk


@pytest.mark.asyncio
async def test_decodes_every_control_operation_and_omits_optional_fields() -> (
    None
):
    digest = sha256(HELPER_BYTES).hexdigest()
    assert HELPER_SHA256 == digest
    assert HELPER_NAME == f"helper-{digest[:16]}.py"
    probe: JsonObject = {
        "version": 1,
        "sha256": digest,
        "cgroup": {
            "v2": True,
            "home": "/cgroup",
            "writable": True,
            "freezer": False,
            "reason": "denied",
        },
        "admission": ADMISSION,
        "roots": [ROOT],
    }
    capture: JsonObject = {
        "archive": asdict(TRANSFER),
        "entries": 1,
        "noop": False,
    }
    admit_open: JsonObject = {"state": "open", "generation": 2}
    wire = _Transport()
    helper = GuestHelper(wire)

    async def check[T](
        invoke: Callable[[], Awaitable[T]],
        request: JsonObject,
        response: JsonObject,
        expected: JsonValue,
    ) -> T:
        wire.exchange.reset_mock()

        def exchange(line: str) -> str:
            sent = json.loads(line)
            assert sent.pop("v") == 1
            assert re.fullmatch(r"[A-Za-z0-9_-]{1,64}", sent["id"])
            if "id" not in request:
                del sent["id"]
            assert sent == request
            return _reply(line, response)

        wire.exchange.side_effect = exchange
        result = await invoke()
        wire.exchange.assert_awaited_once()
        if result is None:
            assert expected is None
        else:
            assert is_dataclass(result)
            assert json.loads(json.dumps(asdict(result))) == expected
        return result

    capability = await check(helper.probe, {"op": "probe"}, probe, probe)
    assert capability.cgroup.freezer is False
    await check(helper.state, {"op": "state"}, STATE, STATE)
    await check(
        lambda: helper.state("data"),
        {"op": "state", "root": "data"},
        STATE,
        STATE,
    )
    await check(
        lambda: helper.close_admission(1),
        {"op": "close_admission", "generation": 1},
        {"admission": ADMISSION},
        ADMISSION,
    )
    await check(
        lambda: helper.open_admission(2),
        {"op": "open_admission", "generation": 2},
        {"admission": admit_open},
        admit_open,
    )
    await check(helper.freeze, {"op": "freeze"}, {"group": GROUP}, GROUP)
    await check(
        lambda: helper.freeze(123),
        {"op": "freeze", "timeout_ms": 123},
        {"group": GROUP},
        GROUP,
    )
    await check(helper.thaw, {"op": "thaw"}, {"group": GROUP}, GROUP)
    await check(
        lambda: helper.hydrate(
            root="data",
            incarnation=INCARNATION,
            path="/data",
            revision=0,
            archive=TRANSFER,
        ),
        {
            "op": "hydrate",
            "root": "data",
            "incarnation": INCARNATION,
            "path": "/data",
            "revision": 0,
            "archive": asdict(TRANSFER),
        },
        ROOT,
        ROOT,
    )
    await check(
        lambda: helper.apply(
            root="data",
            incarnation=INCARNATION,
            base=0,
            revision=1,
            archive=TRANSFER,
            tokens=TRANSFER,
        ),
        {
            "op": "apply",
            "root": "data",
            "incarnation": INCARNATION,
            "base": 0,
            "revision": 1,
            "archive": asdict(TRANSFER),
            "tokens": asdict(TRANSFER),
        },
        ROOT,
        ROOT,
    )
    await check(
        lambda: helper.capture(
            root="data",
            incarnation=INCARNATION,
            epoch=1,
            attempt="attempt",
            base=0,
            scratch=MountSyncConfig(
                mode="lifecycle", ignore=("*.tmp",), include=()
            ),
        ),
        {
            "op": "capture",
            "root": "data",
            "incarnation": INCARNATION,
            "epoch": 1,
            "attempt": "attempt",
            "base": 0,
            "scratch": {"ignore": ["*.tmp"], "include": []},
        },
        capture,
        capture,
    )
    await check(
        lambda: helper.ack(
            root="data",
            incarnation=INCARNATION,
            attempt="attempt",
            sha256=SHA256,
            revision=1,
        ),
        {
            "op": "ack",
            "root": "data",
            "incarnation": INCARNATION,
            "attempt": "attempt",
            "sha256": SHA256,
            "revision": 1,
        },
        ROOT,
        ROOT,
    )
    await check(
        lambda: helper.export_tokens("data", INCARNATION),
        {"op": "export_tokens", "root": "data", "incarnation": INCARNATION},
        {"tokens": asdict(TRANSFER)},
        asdict(TRANSFER),
    )
    await check(
        lambda: helper.export_tokens("data", INCARNATION),
        {"op": "export_tokens", "root": "data", "incarnation": INCARNATION},
        {"tokens": None},
        None,
    )
    await check(
        lambda: helper.drop_transfer("xfer"),
        {"op": "drop_transfer", "id": "xfer"},
        {},
        None,
    )


@pytest.mark.asyncio
async def test_replays_identical_request_and_bounds_attempts() -> None:
    wire = _Transport()
    helper = GuestHelper(wire)
    loss = GuestChannelLost("reply dropped")

    def exchange(line: str) -> str:
        if wire.exchange.await_count < 3:
            raise loss
        return _state(line)

    wire.exchange.side_effect = exchange
    await helper.state("data")
    lines = [call.args[0] for call in wire.exchange.await_args_list]
    assert len(lines) == 3
    assert len(set(lines)) == 1

    wire.exchange.reset_mock(side_effect=True)
    wire.exchange.side_effect = loss
    with pytest.raises(GuestChannelLost) as exc:
        await helper.state()
    assert exc.value is loss
    assert wire.exchange.await_count == 3


@pytest.mark.asyncio
async def test_queued_freeze_waits_for_thaw_replay() -> None:
    wire = _Transport()
    helper = GuestHelper(wire)
    channel = asyncio.Lock()
    thaw_applied = asyncio.Event()
    freeze_started = asyncio.Event()
    drop_reply = asyncio.Event()
    lines: list[str] = []
    operations: list[str] = []
    frozen = True

    async def exchange(line: str) -> str:
        nonlocal frozen
        async with channel:
            op = json.loads(line)["op"]
            lines.append(line)
            operations.append(op)
            frozen = op == "freeze"
            if len(lines) == 1:
                thaw_applied.set()
                await drop_reply.wait()
                raise GuestChannelLost("thaw reply dropped")
            return _reply(line, {"group": {**GROUP, "frozen": frozen}})

    async def freeze() -> bool | None:
        freeze_started.set()
        return (await helper.freeze()).frozen

    wire.exchange.side_effect = exchange
    async with asyncio.TaskGroup() as group:
        thaw = group.create_task(helper.thaw())
        await thaw_applied.wait()
        freeze_result = group.create_task(freeze())
        await freeze_started.wait()
        drop_reply.set()

    assert operations == ["thaw", "thaw", "freeze"]
    assert lines[0] == lines[1]
    assert thaw.result().frozen is False
    assert freeze_result.result() is True
    assert frozen is True


@pytest.mark.asyncio
async def test_regular_exchange_errors_and_busy_replies_are_not_replayed() -> (
    None
):
    wire = _Transport()
    helper = GuestHelper(wire)
    failure = RuntimeError("provider refused")
    wire.exchange.side_effect = failure
    with pytest.raises(RuntimeError) as exc:
        await helper.thaw()
    assert exc.value is failure
    detail: JsonObject = {
        "code": "busy",
        "message": "writers are still active",
        "blocking": [BLOCKING_RUN],
    }

    def busy(line: str) -> str:
        return _reply(line, {"ok": False, "error": detail})

    wire.exchange.side_effect = busy
    with pytest.raises(
        GuestHelperError, match="writers are still active"
    ) as exc:
        await helper.thaw()
    assert exc.value.code == "busy"
    assert json.loads(json.dumps(asdict(exc.value.detail))) == detail
    assert wire.exchange.await_count == 2


@pytest.mark.asyncio
async def test_freeze_timeout_keeps_blocking_processes() -> None:
    detail: JsonObject = {
        "code": "freeze_timeout",
        "message": "Run groups did not freeze before the deadline",
        "blocking": [BLOCKING_RUN],
    }
    wire = _Transport(
        lambda line: _reply(line, {"ok": False, "error": detail})
    )
    with pytest.raises(GuestHelperError) as exc:
        await GuestHelper(wire).freeze()
    assert exc.value.detail.code == "freeze_timeout"
    assert [asdict(run) for run in exc.value.detail.blocking] == [
        {**BLOCKING_RUN, "pids": (10, 20)}
    ]
    wire.exchange.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "fields",
    [
        {"id": "other"},
        {"v": 2},
        {"ok": 1},
        {"admission": {"state": "closed", "generation": 2**53}},
        {"admission": {"state": "closed", "generation": True}},
        {"group": {**GROUP, "frozen": "false"}},
        {"roots": [{**ROOT, "sealed": {"attempt": "attempt"}}]},
        {"roots": [{**ROOT, "path": "relative/root"}]},
        {"roots": [{**ROOT, "path": "/data/../other"}]},
        {"roots": [{**ROOT, "path": "/data/."}]},
        {"roots": [{**ROOT, "path": "/data/"}]},
        {"roots": [{**ROOT, "path": "//data"}]},
        {"roots": [{**ROOT, "path": "/data//other"}]},
        {"roots": [{**ROOT, "path": "/data\0other"}]},
        {"ok": False, "error": {"code": "unexpected", "message": "error"}},
        {"ok": False, "error": {"code": "busy", "message": "error"}},
        {"ok": False, "error": {"code": "freeze_timeout", "message": "error"}},
        {
            "ok": False,
            "error": {
                "code": "busy",
                "message": "error",
                "blocking": [{**BLOCKING_RUN, "pids": [True]}],
            },
        },
    ],
)
async def test_malformed_reply_is_rejected_without_retry(
    fields: JsonObject,
) -> None:
    wire = _Transport(lambda line: _reply(line, {**STATE, **fields}))
    with pytest.raises(GuestProtocolError):
        await GuestHelper(wire).state()
    wire.exchange.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "corrupt",
    [
        lambda line: line.rstrip("\n"),
        lambda line: line + line,
        lambda _: "[\n",
        lambda _: "[]\n",
        lambda _: '{"v":NaN}\n',
        lambda _: "\ud800\n",
    ],
)
async def test_malformed_frames_are_rejected_without_retry(
    corrupt: Callable[[str], str],
) -> None:
    wire = _Transport(lambda line: corrupt(_state(line)))
    with pytest.raises(GuestProtocolError):
        await GuestHelper(wire).state()
    wire.exchange.assert_awaited_once()


@pytest.mark.asyncio
async def test_frame_byte_cap_includes_utf8_and_newline() -> None:
    baseline = {
        "root": "data",
        "incarnation": INCARNATION,
        "epoch": 1,
        "attempt": "attempt",
        "base": 0,
        "scratch": {"ignore": [""], "include": []},
        "v": 1,
        "id": "x" * 36,
        "op": "capture",
    }
    available = (
        FRAME_BYTES
        - len(json.dumps(baseline, separators=(",", ":")).encode())
        - 1
    )
    filler = "é" * (available // 2) + "x" * (available % 2)

    def exchange(line: str) -> str:
        assert len(line.encode()) == FRAME_BYTES
        return _reply(
            line, {"archive": asdict(TRANSFER), "entries": 0, "noop": True}
        )

    wire = _Transport(exchange)
    helper = GuestHelper(wire)

    async def capture(ignore: str) -> bool:
        return (
            await helper.capture(
                root="data",
                incarnation=INCARNATION,
                epoch=1,
                attempt="attempt",
                base=0,
                scratch=ScratchPolicy(ignore=(ignore,), include=()),
            )
        ).noop

    assert await capture(filler)
    with pytest.raises(GuestProtocolError):
        await capture(filler + "x")
    wire.exchange.assert_awaited_once()

    def padded(line: str, excess: int) -> str:
        value = _reply(line, {**STATE, "ignored": "é" * 100})
        return (
            value[:-1]
            + " " * (FRAME_BYTES - len(value.encode()) + excess)
            + "\n"
        )

    wire.exchange.side_effect = lambda line: padded(line, 0)
    await helper.state()
    wire.exchange.side_effect = lambda line: padded(line, 1)
    with pytest.raises(GuestProtocolError):
        await helper.state()


@pytest.mark.asyncio
async def test_rejects_unexpected_helper_and_bad_transfer_reference() -> None:
    probe: JsonObject = {
        "version": 1,
        "sha256": HELPER_SHA256,
        "cgroup": {
            "v2": False,
            "home": "/cgroup",
            "writable": False,
            "freezer": False,
            "reason": None,
        },
        "admission": ADMISSION,
        "roots": [],
    }
    fields: Iterator[JsonObject] = iter(
        [
            {**probe, "version": 2},
            {**probe, "sha256": "0" * 64},
            {"tokens": {**asdict(TRANSFER), "parts": 2}},
            {"tokens": EMPTY_TRANSFER},
        ]
    )
    helper = GuestHelper(_Transport(lambda line: _reply(line, next(fields))))
    for _ in range(2):
        with pytest.raises(
            GuestProtocolError,
            match="unexpected guest helper version or digest",
        ):
            await helper.probe()
    for _ in range(2):
        with pytest.raises(GuestProtocolError):
            await helper.export_tokens("data", INCARNATION)


@pytest.mark.asyncio
async def test_splits_source_and_retries_individual_parts() -> None:
    wire = _Transport()
    helper = GuestHelper(wire)
    stored = {}

    def upload(id: str, part: int, data: bytes) -> None:
        stored[part] = data
        if wire.upload.await_count == 1:
            raise RuntimeError("write reply dropped")

    def download(id: str, part: int) -> bytes:
        if wire.download.await_count == 1:
            raise RuntimeError("read interrupted")
        return stored[part]

    wire.upload.side_effect = upload
    wire.download.side_effect = download
    data = b"m" * (SYNC_PART_BYTES + 2)
    transfer = await helper.upload(_source(b"H", b"", data))
    assert re.fullmatch(r"[A-Za-z0-9_-]{1,64}", transfer.id)
    assert transfer.parts == 2
    assert transfer.size == SYNC_PART_BYTES + 3
    assert transfer.sha256 == sha256(b"H" + data).hexdigest()
    assert len(stored[0]) == SYNC_PART_BYTES
    assert stored[0][:1] == b"H"
    assert stored[1] == b"mmm"
    assert [call.args[:2] for call in wire.upload.await_args_list] == [
        (transfer.id, 0),
        (transfer.id, 0),
        (transfer.id, 1),
    ]
    assert [part async for part in helper.download(transfer)] == list(
        stored.values()
    )
    assert [call.args for call in wire.download.await_args_list] == [
        (transfer.id, 0),
        (transfer.id, 0),
        (transfer.id, 1),
    ]


@pytest.mark.asyncio
async def test_upload_copies_a_reused_producer_buffer() -> None:
    wire = _Transport()

    async def chunks() -> AsyncIterator[bytearray]:
        buffer = bytearray(b"ab")
        yield buffer
        buffer[:] = b"cd"
        yield buffer
        buffer[:] = b"ef"

    transfer = await GuestHelper(wire).upload(
        cast(AsyncIterator[bytes], chunks())
    )
    wire.upload.assert_awaited_once_with(transfer.id, 0, b"abcd")
    assert transfer.sha256 == sha256(b"abcd").hexdigest()


@pytest.mark.asyncio
async def test_upload_slices_large_chunk_with_part_bounded_allocation(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    wire = _Transport()
    sizes: list[int] = []

    async def upload(id: str, part: int, data: bytes) -> None:
        sizes.append(len(data))

    monkeypatch.setattr(wire, "upload", upload)
    data = bytes(64 * 1024 * 1024)
    tracemalloc.start()
    try:
        transfer = await GuestHelper(wire).upload(_source(data))
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    assert transfer.parts == len(data) // SYNC_PART_BYTES
    assert transfer.size == len(data)
    assert sizes == [SYNC_PART_BYTES] * transfer.parts
    assert peak < 3 * SYNC_PART_BYTES


@pytest.mark.asyncio
@pytest.mark.parametrize("deferred", [False, True], ids=["direct", "deferred"])
async def test_upload_propagates_cancellation_during_eof_close(
    deferred: bool,
) -> None:
    closing = asyncio.Event()
    release = asyncio.Event()
    closes = 0

    class Source:
        sent = False

        def __aiter__(self) -> "Source":
            return self

        async def __anext__(self) -> bytes:
            if self.sent:
                raise StopAsyncIteration
            self.sent = True
            return bytes(SYNC_PART_BYTES)

        async def aclose(self) -> None:
            nonlocal closes
            closes += 1
            closing.set()
            try:
                await release.wait()
            except asyncio.CancelledError:
                if not deferred:
                    raise
                await release.wait()

    wire = _Transport(lambda line: _reply(line, {}))
    task = asyncio.create_task(GuestHelper(wire).upload(Source()))
    await asyncio.wait_for(closing.wait(), timeout=2)
    task.cancel("stop at EOF")
    release.set()

    with pytest.raises(
        asyncio.CancelledError, match=None if deferred else "stop at EOF"
    ):
        await task
    assert closes == 1
    wire.exchange.assert_awaited_once()


@pytest.mark.asyncio
async def test_drops_partial_upload_after_a_later_part_exhausts_retries() -> (
    None
):
    wire = _Transport(lambda line: _reply(line, {}))
    helper = GuestHelper(wire)
    failure = RuntimeError("file transport failed")
    wire.upload.side_effect = [None, failure, failure, failure]
    wire.download.side_effect = failure
    with pytest.raises(RuntimeError) as exc:
        await helper.upload(_source(b"a" * (SYNC_PART_BYTES + 1)))
    assert exc.value is failure
    calls = [call.args[:2] for call in wire.upload.await_args_list]
    transfer_id = calls[0][0]
    assert calls == [(transfer_id, part) for part in [0, 1, 1, 1]]
    wire.exchange.assert_awaited_once()
    assert json.loads(wire.exchange.await_args_list[0].args[0]) == {
        "v": 1,
        "id": transfer_id,
        "op": "drop_transfer",
    }
    with pytest.raises(RuntimeError) as exc:
        await anext(helper.download(TRANSFER))
    assert exc.value is failure
    assert wire.download.await_count == 3


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cancel", [False, True], ids=["failed-write", "cancelled"]
)
@pytest.mark.parametrize(
    "cleanup_error", [RuntimeError, asyncio.CancelledError]
)
async def test_closes_the_owned_iterator_after_upload_stops(
    cancel: bool, cleanup_error: type[RuntimeError | asyncio.CancelledError]
) -> None:
    wire = _Transport()
    helper = GuestHelper(wire)
    failure = RuntimeError("file transport failed")
    uploading = asyncio.Event()
    closed = asyncio.Event()

    async def chunks() -> AsyncIterator[bytes]:
        try:
            yield bytes(SYNC_PART_BYTES)
        finally:
            closed.set()
            raise cleanup_error("source cleanup failed")

    iterator = chunks()

    class Source:
        def __aiter__(self) -> AsyncIterator[bytes]:
            return iterator

    async def stalled_upload(*_: str | int | bytes) -> None:
        uploading.set()
        await asyncio.Event().wait()

    wire.exchange.side_effect = cleanup_error("drop failed")
    if cancel:
        wire.upload.side_effect = stalled_upload
        task = asyncio.create_task(helper.upload(Source()))
        await uploading.wait()
        task.cancel("stop upload")
        with pytest.raises(asyncio.CancelledError, match="stop upload"):
            await task
        wire.upload.assert_awaited_once()
    else:
        wire.upload.side_effect = failure
        with pytest.raises(RuntimeError) as exc:
            await helper.upload(Source())
        assert exc.value is failure
        assert wire.upload.await_count == 3

    assert closed.is_set()
    wire.exchange.assert_awaited_once()
    assert json.loads(wire.exchange.await_args_list[0].args[0]) == {
        "v": 1,
        "id": wire.upload.await_args_list[0].args[0],
        "op": "drop_transfer",
    }


@pytest.mark.asyncio
async def test_preserves_a_source_failure_when_cleanup_fails() -> None:
    wire = _Transport()
    failure = RuntimeError("source failed")
    wire.exchange.side_effect = RuntimeError("cleanup failed")

    async def broken_source() -> AsyncIterator[bytes]:
        yield bytes(SYNC_PART_BYTES)
        raise failure

    with pytest.raises(RuntimeError) as exc:
        await GuestHelper(wire).upload(broken_source())
    assert exc.value is failure
    wire.upload.assert_awaited_once()
    wire.exchange.assert_awaited_once()
    assert json.loads(wire.exchange.await_args_list[0].args[0]) == {
        "v": 1,
        "id": wire.upload.await_args_list[0].args[0],
        "op": "drop_transfer",
    }


@pytest.mark.asyncio
async def test_rejects_empty_upload_without_staging() -> None:
    wire = _Transport()
    with pytest.raises(GuestProtocolError, match="empty"):
        await GuestHelper(wire).upload(_source(b""))
    wire.upload.assert_not_awaited()
    wire.exchange.assert_not_awaited()


def test_cannot_construct_empty_transfer_reference() -> None:
    with pytest.raises(ValueError, match="empty"):
        GuestTransfer("empty", 0, 0, SHA256)


@pytest.mark.asyncio
async def test_validates_part_size_and_digest() -> None:
    wire = _Transport()
    helper = GuestHelper(wire)
    wire.download.side_effect = [b"ab", b"a"]
    with pytest.raises(GuestProtocolError, match="wrong size"):
        await anext(helper.download(TRANSFER))
    body = helper.download(TRANSFER)
    assert await anext(body) == b"a"
    with pytest.raises(GuestProtocolError, match="digest mismatch"):
        await anext(body)
    assert wire.download.await_count == 2
