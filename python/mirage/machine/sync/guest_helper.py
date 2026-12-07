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
import logging
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable
from dataclasses import asdict, dataclass
from hashlib import sha256
from importlib.resources import files
from posixpath import normpath
from typing import Annotated, Literal, Protocol, TypeAlias
from uuid import uuid4

from pydantic import (
    AfterValidator,
    Field,
    StrictBool,
    TypeAdapter,
    ValidationError,
)

from mirage.io.stream import close_quietly
from mirage.machine.constants import SYNC_PART_BYTES
from mirage.machine.sync.types import ScratchPolicy
from mirage.types import JsonObject, JsonValue

logger = logging.getLogger(__name__)

FRAME_BYTES = 65_536
_ATTEMPTS = 3

HELPER_BYTES = (
    files("mirage.machine.sync").joinpath("guest.py.txt").read_bytes()
)
HELPER_SHA256 = sha256(HELPER_BYTES).hexdigest()
HELPER_NAME = f"helper-{HELPER_SHA256[:16]}.py"


@dataclass(frozen=True, slots=True)
class GuestReach:
    state: Literal["running", "destroyed"]


class GuestSyncTransport(Protocol):
    """Control and file API access to one recorded sandbox."""

    async def reach(self) -> GuestReach: ...

    async def exchange(self, line: str) -> str: ...

    async def upload(self, id: str, part: int, data: bytes, /) -> None: ...

    async def download(self, id: str, part: int, /) -> bytes: ...

    async def pause(self) -> None: ...

    async def stop(self) -> None: ...


class GuestChannelLost(RuntimeError):
    """The dropped control stream will reopen on the next exchange."""


class GuestProtocolError(ValueError):
    """A control frame or transfer failed validation."""


_Identifier: TypeAlias = Annotated[
    str, Field(pattern=r"^[A-Za-z0-9_-]{1,64}$")
]
_Sha256: TypeAlias = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
_Counter: TypeAlias = Annotated[
    int, Field(strict=True, ge=0, le=(1 << 53) - 1)
]


@dataclass(frozen=True, slots=True)
class GuestTransfer:
    id: _Identifier
    parts: _Counter
    size: _Counter
    sha256: _Sha256

    def __post_init__(self) -> None:
        if self.size < 1:
            raise ValueError("guest transfer is empty")
        if self.parts != (self.size + SYNC_PART_BYTES - 1) // SYNC_PART_BYTES:
            raise ValueError("guest transfer has the wrong number of parts")


@dataclass(frozen=True, slots=True)
class _Admission:
    state: Literal["open", "closed"]
    generation: Annotated[_Counter, Field(ge=1)]


@dataclass(frozen=True, slots=True)
class _AdmissionReply:
    admission: _Admission


@dataclass(frozen=True, slots=True)
class _BlockingRun:
    tag: str
    run: str
    pids: tuple[Annotated[_Counter, Field(ge=1)], ...]


@dataclass(frozen=True, slots=True)
class _Group:
    populated: StrictBool | None
    frozen: StrictBool | None
    blocking: tuple[_BlockingRun, ...]


@dataclass(frozen=True, slots=True)
class _GroupReply:
    group: _Group


@dataclass(frozen=True, slots=True)
class _Sealed:
    attempt: _Identifier
    sha256: _Sha256


def _check_root_path(path: str) -> str:
    encoded = path.encode("utf-8")
    if (
        not encoded.startswith(b"/")
        or encoded.startswith(b"//")
        or b"\0" in encoded
        or normpath(path) != path
    ):
        raise ValueError("guest root path must be absolute and normalized")
    return path


@dataclass(frozen=True, slots=True)
class _Root:
    root: _Identifier
    path: Annotated[str, AfterValidator(_check_root_path)]
    incarnation: Annotated[str, Field(pattern=r"^[0-9a-f]{32}$")]
    cursor: _Counter | None
    pending: _Counter | None
    sealed: _Sealed | None
    scratch_reset: StrictBool


@dataclass(frozen=True, slots=True)
class _Cgroup:
    v2: StrictBool
    home: str
    writable: StrictBool
    freezer: StrictBool
    reason: str | None


@dataclass(frozen=True, slots=True)
class _Probe:
    version: _Counter
    sha256: _Sha256
    cgroup: _Cgroup
    admission: _Admission
    roots: tuple[_Root, ...]


@dataclass(frozen=True, slots=True)
class _State:
    admission: _Admission
    group: _Group
    roots: tuple[_Root, ...]


@dataclass(frozen=True, slots=True)
class _Capture:
    archive: GuestTransfer
    entries: _Counter
    noop: StrictBool


@dataclass(frozen=True, slots=True)
class _Tokens:
    tokens: GuestTransfer | None


@dataclass(frozen=True, slots=True)
class _Empty:
    pass


@dataclass(frozen=True, slots=True)
class _ErrorDetail:
    code: Literal[
        "bad_request",
        "version",
        "fence",
        "unexpected_tree",
        "admission_open",
        "pending_apply",
        "group_unknown",
        "freezer_unavailable",
        "thaw_uncertain",
        "transfer",
        "limit",
        "swapped_root",
        "device_crossing",
        "io",
    ]
    message: str


@dataclass(frozen=True, slots=True)
class _BlockingFailure:
    code: Literal["busy", "freeze_timeout"]
    message: str
    blocking: tuple[_BlockingRun, ...]


@dataclass(frozen=True, slots=True)
class _ArchiveFailure:
    code: Literal["archive"]
    message: str
    reason: str


@dataclass(frozen=True, slots=True)
class _SealedPending:
    code: Literal["sealed_pending"]
    message: str
    attempt: _Identifier


@dataclass(frozen=True, slots=True)
class _PathFailure:
    code: Literal["special_replaced", "capture_ambiguous"]
    message: str
    path: str


_Failure: TypeAlias = Annotated[
    _ErrorDetail
    | _BlockingFailure
    | _ArchiveFailure
    | _SealedPending
    | _PathFailure,
    Field(discriminator="code"),
]


class GuestHelperError(RuntimeError):
    """A typed refusal from the guest helper."""

    def __init__(self, detail: _Failure) -> None:
        self.detail = detail
        super().__init__(detail.message)

    @property
    def code(self) -> str:
        return self.detail.code


@dataclass(frozen=True, slots=True)
class _Reply:
    v: _Counter
    id: _Identifier
    ok: StrictBool


_reply = TypeAdapter(_Reply)
_failure: TypeAdapter[_Failure] = TypeAdapter(_Failure)


def valid_frame(line: str) -> bool:
    if not line or len(line) > FRAME_BYTES or line.find("\n") != len(line) - 1:
        return False
    try:
        return len(line.encode("utf-8")) <= FRAME_BYTES
    except UnicodeEncodeError:
        return False


def _check_frame(line: str) -> None:
    if not valid_frame(line):
        raise GuestProtocolError(
            "guest control frame must be one line of at most 65536 UTF-8 bytes"
        )


def _decode[T](shape: TypeAdapter[T], value: JsonValue) -> T:
    try:
        return shape.validate_python(value)
    except ValidationError as exc:
        raise GuestProtocolError("invalid guest control reply") from exc


def _decode_reply(line: str, id: str) -> JsonObject:
    _check_frame(line)
    try:
        value: JsonValue = json.loads(line, parse_constant=int)
    except (ValueError, RecursionError) as exc:
        raise GuestProtocolError("invalid guest control JSON") from exc
    if not isinstance(value, dict):
        raise GuestProtocolError("invalid guest control reply")
    reply = _decode(_reply, value)
    if reply.id != id or reply.v != 1:
        raise GuestProtocolError(
            "guest control reply has the wrong id or version"
        )
    if not reply.ok:
        raise GuestHelperError(_decode(_failure, value.get("error")))
    return value


async def _retry[T](
    run: Callable[[], Awaitable[T]],
    retry_on: type[Exception] = Exception,
) -> T:
    for attempt in range(1, _ATTEMPTS):
        try:
            return await run()
        except retry_on:
            logger.debug(
                "retrying guest operation after attempt %d",
                attempt,
                exc_info=True,
            )
    return await run()


class GuestHelper:
    """Typed control and verified streaming transfers over a guest transport."""

    _probe = TypeAdapter(_Probe)
    _state = TypeAdapter(_State)
    _admission = TypeAdapter(_AdmissionReply)
    _group = TypeAdapter(_GroupReply)
    _root = TypeAdapter(_Root)
    _capture = TypeAdapter(_Capture)
    _tokens = TypeAdapter(_Tokens)
    _empty = TypeAdapter(_Empty)
    _transfer = TypeAdapter(GuestTransfer)
    _identifier: TypeAdapter[_Identifier] = TypeAdapter(_Identifier)

    def __init__(self, transport: GuestSyncTransport) -> None:
        self._transport = transport
        self._control = asyncio.Lock()

    async def _request[T](
        self,
        op: str,
        shape: TypeAdapter[T],
        fields: JsonObject | None = None,
        *,
        id: str | None = None,
    ) -> T:
        if id is None:
            id = str(uuid4())
        line = (
            json.dumps(
                {**(fields or {}), "v": 1, "id": id, "op": op},
                ensure_ascii=False,
                allow_nan=False,
                separators=(",", ":"),
            )
            + "\n"
        )
        _check_frame(line)
        async with self._control:
            reply = await _retry(
                lambda: self._transport.exchange(line), GuestChannelLost
            )
            return _decode(shape, _decode_reply(reply, id))

    async def probe(self) -> _Probe:
        result = await self._request("probe", self._probe)
        if result.version != 1 or result.sha256 != HELPER_SHA256:
            raise GuestProtocolError(
                "unexpected guest helper version or digest"
            )
        return result

    async def state(self, root: str | None = None) -> _State:
        return await self._request(
            "state", self._state, {"root": root} if root is not None else None
        )

    async def close_admission(self, generation: int) -> _Admission:
        return (
            await self._request(
                "close_admission", self._admission, {"generation": generation}
            )
        ).admission

    async def open_admission(self, generation: int) -> _Admission:
        return (
            await self._request(
                "open_admission", self._admission, {"generation": generation}
            )
        ).admission

    async def freeze(self, timeout_ms: int | None = None) -> _Group:
        return (
            await self._request(
                "freeze",
                self._group,
                {"timeout_ms": timeout_ms} if timeout_ms is not None else None,
            )
        ).group

    async def thaw(self) -> _Group:
        return (await self._request("thaw", self._group)).group

    async def hydrate(
        self,
        *,
        root: str,
        path: str,
        incarnation: str,
        revision: int,
        archive: GuestTransfer,
        tokens: GuestTransfer | None = None,
    ) -> _Root:
        fields: JsonObject = {
            "root": root,
            "path": path,
            "incarnation": incarnation,
            "revision": revision,
            "archive": asdict(archive),
        }
        if tokens is not None:
            fields["tokens"] = asdict(tokens)
        return await self._request("hydrate", self._root, fields)

    async def apply(
        self,
        *,
        root: str,
        incarnation: str,
        base: int,
        revision: int,
        archive: GuestTransfer,
        tokens: GuestTransfer | None = None,
    ) -> _Root:
        fields: JsonObject = {
            "root": root,
            "incarnation": incarnation,
            "base": base,
            "revision": revision,
            "archive": asdict(archive),
        }
        if tokens is not None:
            fields["tokens"] = asdict(tokens)
        return await self._request("apply", self._root, fields)

    async def capture(
        self,
        *,
        root: str,
        incarnation: str,
        epoch: int,
        attempt: str,
        base: int,
        scratch: ScratchPolicy,
    ) -> _Capture:
        return await self._request(
            "capture",
            self._capture,
            {
                "root": root,
                "incarnation": incarnation,
                "epoch": epoch,
                "attempt": attempt,
                "base": base,
                "scratch": {
                    "ignore": list(scratch.ignore),
                    "include": list(scratch.include),
                },
            },
        )

    async def ack(
        self,
        *,
        root: str,
        incarnation: str,
        attempt: str,
        sha256: str,
        revision: int,
    ) -> _Root:
        return await self._request(
            "ack",
            self._root,
            {
                "root": root,
                "incarnation": incarnation,
                "attempt": attempt,
                "sha256": sha256,
                "revision": revision,
            },
        )

    async def export_tokens(
        self, root: str, incarnation: str
    ) -> GuestTransfer | None:
        return (
            await self._request(
                "export_tokens",
                self._tokens,
                {"root": root, "incarnation": incarnation},
            )
        ).tokens

    async def drop_transfer(self, id: str) -> None:
        """Drop the transfer identified by this operation's request ID."""
        _decode(self._identifier, id)
        await self._request("drop_transfer", self._empty, id=id)

    async def upload(self, source: AsyncIterable[bytes]) -> GuestTransfer:
        id = str(uuid4())
        digest = sha256()
        buffer = bytearray()
        parts = 0
        size = 0
        staged = False
        source_close_started = False

        async def send() -> None:
            nonlocal parts, staged
            data = bytes(buffer)
            buffer.clear()
            digest.update(data)
            staged = True
            await _retry(lambda: self._transport.upload(id, parts, data))
            parts += 1

        iterator = aiter(source)
        task = asyncio.current_task()
        cancellations = task.cancelling() if task is not None else 0
        try:
            while True:
                try:
                    chunk = await anext(iterator)
                except StopAsyncIteration:
                    break
                size += len(chunk)
                if size >= 1 << 53:
                    raise GuestProtocolError("guest transfer is too large")
                with memoryview(chunk) as view:
                    offset = 0
                    while offset < len(view):
                        end = offset + min(
                            SYNC_PART_BYTES - len(buffer), len(view) - offset
                        )
                        buffer.extend(view[offset:end])
                        offset = end
                        if len(buffer) == SYNC_PART_BYTES:
                            await send()
                del chunk

            source_close_started = True
            await close_quietly(iterator)
            # A source can defer cancellation while settling its own close.
            if task is not None and task.cancelling() > cancellations:
                raise asyncio.CancelledError
            if size == 0:
                raise GuestProtocolError("guest transfer is empty")
            if buffer:
                await send()
        except (Exception, asyncio.CancelledError):
            if not source_close_started:
                try:
                    await close_quietly(iterator)
                except asyncio.CancelledError:
                    logger.debug(
                        "could not close guest transfer source %s",
                        id,
                        exc_info=True,
                    )
            if staged:
                try:
                    await self.drop_transfer(id)
                except (Exception, asyncio.CancelledError):
                    logger.debug(
                        "could not drop guest transfer %s", id, exc_info=True
                    )
            raise
        return GuestTransfer(id, parts, size, digest.hexdigest())

    async def download(self, transfer: GuestTransfer) -> AsyncIterator[bytes]:
        """Consume through EOF to verify the transfer digest."""
        transfer = _decode(self._transfer, asdict(transfer))
        digest = sha256()
        for part in range(transfer.parts):
            data = await _retry(
                lambda: self._transport.download(transfer.id, part)
            )
            if len(data) != min(
                SYNC_PART_BYTES, transfer.size - part * SYNC_PART_BYTES
            ):
                raise GuestProtocolError(
                    "guest transfer part has the wrong size"
                )
            digest.update(data)
            yield data
            del data
        if digest.hexdigest() != transfer.sha256:
            raise GuestProtocolError("guest transfer digest mismatch")
