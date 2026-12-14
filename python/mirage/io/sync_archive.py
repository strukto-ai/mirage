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

import json
from collections.abc import (
    AsyncGenerator,
    AsyncIterable,
    AsyncIterator,
    Callable,
    Generator,
    Iterable,
    Sequence,
)
from contextlib import aclosing
from dataclasses import dataclass
from typing import Any, Literal

from mirage.io.cooperative import CHUNK_SIZE, chunks
from mirage.io.errors import SyncArchiveError
from mirage.io.stream import close_quietly, ensure_stream
from mirage.io.types import ByteSource
from mirage.io.yield_budget import YieldBudget
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import OpenStream, close_stream, open_stream

# The most entries one archive may hold.
ARCHIVE_ENTRY_LIMIT = 50_000
# The most header bytes one archive may hold, its end record's included.
ARCHIVE_HEADER_BYTES = 8 * 1024 * 1024
# The most UTF-8 bytes in a root-relative path (msync's PATH_BYTES).
ARCHIVE_PATH_BYTES = 4096
# The longest name, in UTF-8 bytes, a Linux replica holds (NAME_MAX).
_REPLICA_NAME_BYTES = 255
# The longest link target, in UTF-8 bytes, a Linux replica holds
# (PATH_MAX less its NUL).
_REPLICA_TARGET_BYTES = 4095

ArchivePurpose = Literal["hydrate", "apply", "capture", "image"]


def _utf8_bytes(text: str) -> int:
    return len(text.encode())


def fits_archive(names: Sequence[str]) -> bool:
    """Whether a sync archive and the replica it hydrates can carry the
    path ``names`` spell from the database's root: each name non-empty,
    not ``.`` or ``..``, free of NUL and at most 255 UTF-8 bytes, and the
    whole at most ``ARCHIVE_PATH_BYTES``. Mirrors TypeScript's
    ``fitsArchive``.

    Args:
        names (Sequence[str]): the path's names from the database's root.
    """
    return _utf8_bytes("/".join(names)) <= ARCHIVE_PATH_BYTES and all(
        name not in ("", ".", "..")
        and "\0" not in name
        and _utf8_bytes(name) <= _REPLICA_NAME_BYTES
        for name in names
    )


def fits_link_target(target: str) -> bool:
    """Whether a replica can hold a link to ``target``: one that is not
    empty and is at most 4095 UTF-8 bytes. Mirrors TypeScript's
    ``fitsLinkTarget``.

    Args:
        target (str): the link's target.
    """
    return target != "" and _utf8_bytes(target) <= _REPLICA_TARGET_BYTES


@dataclass(frozen=True)
class ArchiveControl:
    """An archive's first record. A hydrate sets only ``target``, an apply
    ``base`` and ``target``, a capture or an image ``epoch``, ``attempt``
    and ``base``."""

    purpose: ArchivePurpose
    root: str
    incarnation: str
    epoch: int | None = None
    attempt: str | None = None
    base: int | None = None
    target: int | None = None
    type: Literal["control"] = "control"


@dataclass(frozen=True)
class ArchiveDirectory:
    """A directory, by its permission bits and modification time."""

    path: str
    mode: int
    mtime_ns: int
    type: Literal["directory"] = "directory"


@dataclass(frozen=True)
class ArchiveFile:
    """A regular file; its body follows it."""

    path: str
    mode: int
    mtime_ns: int
    size: int
    sha256: str
    type: Literal["file"] = "file"


@dataclass(frozen=True)
class ArchiveSymlink:
    """A symbolic link and its literal target."""

    path: str
    target: str
    type: Literal["symlink"] = "symlink"


@dataclass(frozen=True)
class ArchiveRemove:
    """A path the receiver deletes."""

    path: str
    type: Literal["remove"] = "remove"


ArchiveEntry = ArchiveDirectory | ArchiveFile | ArchiveSymlink | ArchiveRemove


@dataclass(frozen=True)
class ArchiveEnd:
    """The end record: the entries and body bytes before it and the
    archive's digest."""

    count: int
    bytes: int
    sha256: str
    type: Literal["end"] = "end"


@dataclass(frozen=True)
class ArchiveBody:
    """The next bytes of the file entry before it."""

    data: bytes
    type: Literal["body"] = "body"


ArchiveEvent = ArchiveControl | ArchiveEntry | ArchiveBody | ArchiveEnd


@dataclass(frozen=True)
class ArchiveRecord:
    """An entry to encode and, for a file, its body."""

    entry: ArchiveEntry
    body: bytes | AsyncIterable[bytes] | None = None


def _refusal_of(err: Exception) -> Exception:
    message = str(err)
    if isinstance(err, StreamRefusal) and message.startswith("msync: "):
        return SyncArchiveError(message[len("msync: ") :])
    return err


def _control_of(header: dict[str, Any]) -> ArchiveControl:
    return ArchiveControl(
        purpose=header["purpose"],
        root=header["root"],
        incarnation=header["incarnation"],
        epoch=header["epoch"],
        attempt=header["attempt"],
        base=header["base"],
        target=header["target"],
    )


def _entry_of(header: dict[str, Any]) -> ArchiveEntry:
    kind = header["type"]
    if kind == "directory":
        return ArchiveDirectory(
            path=header["path"],
            mode=header["mode"],
            mtime_ns=int(header["mtimeNs"]),
        )
    if kind == "file":
        return ArchiveFile(
            path=header["path"],
            mode=header["mode"],
            mtime_ns=int(header["mtimeNs"]),
            size=header["size"],
            sha256=header["sha256"],
        )
    if kind == "symlink":
        return ArchiveSymlink(path=header["path"], target=header["target"])
    return ArchiveRemove(path=header["path"])


def _events_in(stream: OpenStream, chunk: bytes) -> list[ArchiveEvent]:
    """Feed ``chunk`` to the decoder in one call and return its events,
    each body sliced out of ``chunk`` at the range the decoder named.
    Mirrors TypeScript's ``eventsIn``.

    Args:
        stream (OpenStream): The ``msync_decode`` stream.
        chunk (bytes): The archive's next bytes.
    """
    events: list[ArchiveEvent] = []
    for header in json.loads(stream.feed(chunk)):
        kind = header["type"]
        if kind == "control":
            events.append(_control_of(header))
        elif kind == "body":
            offset = header["offset"]
            events.append(
                ArchiveBody(chunk[offset : offset + header["length"]])
            )
        elif kind == "end":
            events.append(
                ArchiveEnd(
                    count=header["count"],
                    bytes=header["bytes"],
                    sha256=header["sha256"],
                )
            )
        else:
            events.append(_entry_of(header))
    return events


async def decode_archive(
    source: ByteSource, on_digest: Callable[[str], None] | None = None
) -> AsyncIterator[ArchiveEvent]:
    """Decode an ``MSYNC1`` archive, checked by the guest's rules:
    canonical headers, path order, parents, limits and every digest.

    It yields the control record, each entry with a file's body as
    ``ArchiveBody`` chunks after it, then the end. A body's bytes are
    checked against its digest only once decoding finishes, so a reader
    keeps what it reads provisional until the end arrives and the
    generator returns. A refusal raises ``SyncArchiveError``. Once the
    whole archive has passed, ``on_digest`` receives its SHA-256, the
    transfer digest, before the generator returns.

    Args:
        source (ByteSource): The archive's bytes.
        on_digest (Callable[[str], None] | None): Receives the archive's
            SHA-256 once it has decoded whole.
    """
    stream = open_stream("msync_decode", {})
    try:
        async with aclosing(chunks(source)) as bounded:
            async for chunk in bounded:
                for event in _events_in(stream, chunk):
                    yield event
        digest = stream.finish().decode("ascii")
        if on_digest is not None:
            on_digest(digest)
    except StreamRefusal as err:
        raise _refusal_of(err) from err
    finally:
        await close_stream(stream)


def _header_of(entry: ArchiveEntry) -> dict[str, Any]:
    if isinstance(entry, ArchiveDirectory):
        return {
            "type": "directory",
            "path": entry.path,
            "mode": entry.mode,
            "mtimeNs": str(entry.mtime_ns),
        }
    if isinstance(entry, ArchiveFile):
        return {
            "type": "file",
            "path": entry.path,
            "mode": entry.mode,
            "mtimeNs": str(entry.mtime_ns),
            "size": entry.size,
            "sha256": entry.sha256,
        }
    if isinstance(entry, ArchiveSymlink):
        return {"type": "symlink", "path": entry.path, "target": entry.target}
    return {"type": "remove", "path": entry.path}


# msync_encode's input for one JSON header per call, the control record first.
_HEADER_INPUT = 0
# msync_encode's input for the next bytes of the current file's body.
_BODY_INPUT = 1


def _header_bytes(header: dict[str, Any]) -> bytes:
    try:
        return json.dumps(
            header, ensure_ascii=False, separators=(",", ":"), allow_nan=False
        ).encode()
    except ValueError as err:
        raise SyncArchiveError("field") from err


async def _each_record(
    records: Iterable[ArchiveRecord] | AsyncIterable[ArchiveRecord],
) -> AsyncGenerator[ArchiveRecord, None]:
    """Each of ``records``, closing their source however encoding ends.

    Args:
        records (Iterable[ArchiveRecord] | AsyncIterable[ArchiveRecord]):
            The entries to encode.
    """
    if isinstance(records, AsyncIterable):
        async_records = aiter(records)
        try:
            async for record in async_records:
                yield record
        finally:
            await close_quietly(async_records)
    else:
        sync_records = iter(records)
        try:
            for record in sync_records:
                yield record
        finally:
            if isinstance(sync_records, Generator):
                sync_records.close()


async def _record_bytes(
    stream: OpenStream, record: ArchiveRecord, budget: YieldBudget
) -> AsyncGenerator[bytes, None]:
    """A record's header, then its body a piece at a time, each piece
    checked by the encoder before it is yielded. Mirrors TypeScript's
    ``recordBytes``.

    Args:
        stream (OpenStream): The ``msync_encode`` stream.
        record (ArchiveRecord): The entry and, for a file, its body.
        budget (YieldBudget): The encode's cooperative yield budget.
    """
    yield stream.feed_input(
        _HEADER_INPUT, _header_bytes(_header_of(record.entry))
    )
    remaining = (
        record.entry.size if isinstance(record.entry, ArchiveFile) else 0
    )
    body = record.body
    if isinstance(body, bytes) and len(body) != remaining:
        raise SyncArchiveError("size")
    if body is not None:
        body_chunks = (
            ensure_stream(body) if isinstance(body, bytes) else aiter(body)
        )
        try:
            async for chunk in body_chunks:
                await budget.run()
                remaining -= len(chunk)
                if remaining < 0:
                    raise SyncArchiveError("size")
                for offset in range(0, len(chunk), CHUNK_SIZE):
                    await budget.run()
                    piece = chunk[offset : offset + CHUNK_SIZE]
                    stream.feed_input(_BODY_INPUT, piece)
                    yield piece
        finally:
            await close_quietly(body_chunks)
    if remaining != 0:
        raise SyncArchiveError("size")


async def encode_archive(
    control: ArchiveControl,
    records: Iterable[ArchiveRecord] | AsyncIterable[ArchiveRecord],
) -> AsyncIterator[bytes]:
    """Encode an ``MSYNC1`` archive from its control record and entries,
    in path order, each file's body after it, held to the same rules a
    decoder checks. A refusal raises ``SyncArchiveError``.

    Args:
        control (ArchiveControl): The archive's first record.
        records (Iterable[ArchiveRecord] | AsyncIterable[ArchiveRecord]):
            Its entries, each file's with its body.
    """
    stream = open_stream("msync_encode", {})
    budget = YieldBudget()
    try:
        yield stream.feed_input(
            _HEADER_INPUT,
            _header_bytes(
                {
                    "type": "control",
                    "purpose": control.purpose,
                    "root": control.root,
                    "incarnation": control.incarnation,
                    "epoch": control.epoch,
                    "attempt": control.attempt,
                    "base": control.base,
                    "target": control.target,
                }
            ),
        )
        async with aclosing(_each_record(records)) as each:
            async for record in each:
                await budget.run()
                async with aclosing(
                    _record_bytes(stream, record, budget)
                ) as pieces:
                    async for piece in pieces:
                        yield piece
        yield stream.finish()
    except StreamRefusal as err:
        raise _refusal_of(err) from err
    finally:
        await close_stream(stream)
