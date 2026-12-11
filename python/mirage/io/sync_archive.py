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
    Generator,
    Iterable,
)
from contextlib import aclosing
from dataclasses import dataclass
from typing import Any, Literal

from mirage.io.errors import SyncArchiveError
from mirage.io.stream import close_quietly
from mirage.io.types import ByteSource
from mirage.io.yield_budget import YieldBudget
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import run_stream

# The most entries one archive may hold.
ARCHIVE_ENTRY_LIMIT = 50_000
# The most header bytes one archive may hold, its end record's included.
ARCHIVE_HEADER_BYTES = 8 * 1024 * 1024
# The most UTF-8 bytes in a root-relative path (msync's PATH_BYTES).
ARCHIVE_PATH_BYTES = 4096

ArchivePurpose = Literal["hydrate", "apply", "capture", "image"]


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


async def decode_archive(source: ByteSource) -> AsyncIterator[ArchiveEvent]:
    """Decode an ``MSYNC1`` archive, checked by the guest's rules:
    canonical headers, path order, parents, limits and every digest.

    It yields the control record, each entry with a file's body as
    ``ArchiveBody`` chunks after it, then the end. A body's bytes are
    checked against its digest only once decoding finishes, so a reader
    keeps what it reads provisional until the end arrives and the
    generator returns. A refusal raises ``SyncArchiveError``.

    Args:
        source (ByteSource): The archive's bytes.
    """
    pending = b""
    body = 0
    first = True
    try:
        async with aclosing(run_stream("msync_decode", {}, source)) as output:
            async for chunk in output:
                at = 0
                while at < len(chunk):
                    if body > 0:
                        take = min(body, len(chunk) - at)
                        yield ArchiveBody(bytes(chunk[at : at + take]))
                        body -= take
                        at += take
                        continue
                    joined = pending + chunk[at:]
                    at = len(chunk)
                    used = 0
                    while body == 0 and len(joined) - used >= 4:
                        length = int.from_bytes(joined[used : used + 4], "big")
                        if len(joined) - used - 4 < length:
                            break
                        header = json.loads(
                            joined[used + 4 : used + 4 + length]
                        )
                        used += 4 + length
                        if first:
                            first = False
                            yield _control_of(header)
                        elif header["type"] == "end":
                            yield ArchiveEnd(
                                count=header["count"],
                                bytes=header["bytes"],
                                sha256=header["sha256"],
                            )
                        else:
                            entry = _entry_of(header)
                            yield entry
                            if isinstance(entry, ArchiveFile):
                                body = entry.size
                        if body > 0:
                            take = min(body, len(joined) - used)
                            if take > 0:
                                yield ArchiveBody(
                                    bytes(joined[used : used + take])
                                )
                            body -= take
                            used += take
                    pending = bytes(joined[used:])
    except StreamRefusal as err:
        raise _refusal_of(err) from err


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


def _framed(header: dict[str, Any]) -> bytes:
    try:
        text = json.dumps(
            header, ensure_ascii=False, separators=(",", ":"), allow_nan=False
        ).encode()
    except ValueError as err:
        raise SyncArchiveError("field") from err
    return len(text).to_bytes(4, "big") + text


async def _framing(
    control: ArchiveControl,
    records: Iterable[ArchiveRecord] | AsyncIterable[ArchiveRecord],
) -> AsyncIterator[bytes]:
    yield _framed(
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
    )
    if isinstance(records, AsyncIterable):
        async_records = aiter(records)
        try:
            async for record in async_records:
                async with aclosing(_record_bytes(record)) as chunks:
                    async for chunk in chunks:
                        yield chunk
        finally:
            await close_quietly(async_records)
    else:
        sync_records = iter(records)
        try:
            for record in sync_records:
                async with aclosing(_record_bytes(record)) as chunks:
                    async for chunk in chunks:
                        yield chunk
        finally:
            if isinstance(sync_records, Generator):
                sync_records.close()


async def _record_bytes(record: ArchiveRecord) -> AsyncGenerator[bytes, None]:
    yield _framed(_header_of(record.entry))
    remaining = (
        record.entry.size if isinstance(record.entry, ArchiveFile) else 0
    )
    body = record.body
    if isinstance(body, bytes):
        if len(body) != remaining:
            raise SyncArchiveError("size")
        if body:
            yield body
        return
    if body is not None:
        budget = YieldBudget()
        body_chunks = aiter(body)
        try:
            async for chunk in body_chunks:
                await budget.run()
                remaining -= len(chunk)
                if remaining < 0:
                    raise SyncArchiveError("size")
                if chunk:
                    yield chunk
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
    try:
        async with aclosing(
            run_stream("msync_encode", {}, _framing(control, records))
        ) as output:
            async for chunk in output:
                yield chunk
    except StreamRefusal as err:
        raise _refusal_of(err) from err
