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

import functools
import inspect
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

from mirage.cache.context import publish_read
from mirage.cache.file.io import latest_fingerprint
from mirage.cache.index import NULL_INDEX
from mirage.cache.index.store import IndexCacheStore
from mirage.context import current_caller
from mirage.context.session_context import awaits_as, with_caller
from mirage.io.gateway import with_egress
from mirage.io.memory import check_memory, memory_room
from mirage.io.stream import OutputStream, close_quietly, slice_stream
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.observe.context import (
    RecordingScope,
    command_records,
    recording_active,
    with_mount_context,
)
from mirage.observe.record import OpRecord
from mirage.runtime.python.host.host_io import with_host_io
from mirage.types import FileStat, PathSpec
from mirage.utils.activity import Activity
from mirage.utils.clock import Clock
from mirage.utils.ranges import (
    ByteWindow,
    is_unsatisfiable_range,
    slice_window,
    window_for,
)
from mirage.workspace.mount.parameters import handed_of

ReadFn = Callable[..., Awaitable[ByteSource] | AsyncIterator[bytes]]


def wrap_mount_streams(
    result: tuple[ByteSource | None, IOResult],
    activity: Activity,
) -> tuple[ByteSource | None, IOResult]:
    """Keep the command's caller on the stream in ``result``, so the
    lazy backend body pulled after this frame exits records under the
    mount and reads the revisions its command bound.

    Args:
        result: ``(stream, io)`` as returned by a command handler, inside
            the mount's command scope.
        activity (Activity): the mount's activity, held until the stream
            ends.
    """
    stream, io = result
    if stream is None or isinstance(stream, (bytes, bytearray)):
        return stream, io
    return activity.hold(
        with_caller(with_host_io(stream), current_caller())
    ), io


def wrap_stream(result: Any, mount_id: str, activity: Activity) -> Any:
    """Hold the host-I/O bypass, and the op's caller and egress, around an
    op result that streams.

    An op that returns an async iterator has not run its body yet: the
    backend opens the file on the first ``__anext__``, after the frame
    that called it (and its ``host_io`` scope) is gone. Same reason
    ``wrap_mount_streams`` re-establishes the recorder state. A result
    may hold something open already (a follow that started its command
    to learn it can), and the wrappers are generators that close nothing
    until they are pulled, so closing the stream closes the result too,
    pulled or not.

    Args:
        result (Any): whatever the op returned.
        mount_id (str): identity of the serving mount.
    """
    if hasattr(result, "__aiter__"):
        caller = current_caller()
        # The close, a cleanup request it may send among it, runs as the
        # stream's own caller, whoever closes it and however late.
        return activity.hold(
            with_egress(
                OutputStream(
                    with_host_io(
                        with_caller(
                            with_mount_context(result, mount_id), caller
                        )
                    ),
                    functools.partial(
                        awaits_as(caller, close_quietly), result
                    ),
                )
            )
        )
    return result


async def as_stream(
    answer: Awaitable[ByteSource] | AsyncIterator[bytes],
) -> AsyncIterator[bytes]:
    """A backend read's answer as a stream: a coroutine awaited on the
    first pull, a stream passed through, bytes as one chunk.

    Args:
        answer (Awaitable[ByteSource] | AsyncIterator[bytes]): what
            calling ``read`` returned.
    """
    found = await answer if inspect.isawaitable(answer) else answer
    if isinstance(found, bytes):
        if found:
            yield found
        return
    try:
        async for chunk in found:
            yield chunk
    finally:
        await close_quietly(found)


def in_room(
    scopes: list[PathSpec],
    read: dict[str, bytes],
    held_bytes: int,
    total: int | None = None,
) -> dict[str, bytes]:
    """The files of a batch read that fit together, in ``scopes``' order,
    in what the workspace's ``max_memory`` has left beside ``held_bytes``
    now, and in ``total`` where given; one that does not fit is left out
    for its own read to meet, and a smaller one after it may still fit.

    Args:
        scopes (list[PathSpec]): the files the batch asked for, in order.
        read (dict[str, bytes]): what the batch read, by virtual path.
        held_bytes (int): the bytes the batch already holds.
        total (int | None): the most bytes the files kept may come to
            together, None for no bound but ``max_memory``.
    """
    room = memory_room()
    left = None if room is None else room - held_bytes
    if total is not None:
        left = total if left is None else min(left, total)
    if left is None:
        return read
    kept: dict[str, bytes] = {}
    for spec in scopes:
        data = read.get(spec.virtual)
        if data is None or spec.virtual in kept or len(data) > left:
            continue
        kept[spec.virtual] = data
        left -= len(data)
    return kept


async def collected(
    answer: Awaitable[ByteSource] | AsyncIterator[bytes],
    path: PathSpec,
    window: ByteWindow | None,
    clock: Clock,
    counted: bool = False,
    ranged: bool = False,
) -> bytes:
    """A backend read's answer as bytes, a stream collected, which must
    fit in what the workspace's ``max_memory`` has left unless a store
    already counts it.

    A whole read's stream publishes the version it recorded for the bytes
    collected from it, as a whole read answering bytes publishes its own,
    so a read-modify-write still sends the version it read. Its records
    are its own, so a read running beside it never lends it a version,
    and reach the block around it too, so the write a rewrite makes still
    sees the read that proves the copy it extends.

    Args:
        answer (Awaitable[ByteSource] | AsyncIterator[bytes]): what
            calling ``read`` returned.
        path (PathSpec): the file read.
        window (ByteWindow | None): bytes requested, None for a whole read.
        clock (Clock): the workspace clock a read outside a line records
            on.
        counted (bool): whether bytes answered whole are what a RAM store
            holds, already counted against the workspace's ``max_memory``.
        ranged (bool): whether the backend already applied the window.
    """
    found = await answer if inspect.isawaitable(answer) else answer
    if isinstance(found, bytes):
        if not counted:
            check_memory(len(found))
        if window is not None and not ranged:
            return slice_window(found, window.offset, window.size)
        return found
    if window is not None:
        if not ranged:
            found = slice_stream(found, window.offset, window.size)
        return await materialize(found)
    data, records = await recorded(materialize(found), clock)
    publish_read(path.virtual, data, latest_fingerprint(records, path.virtual))
    return data


async def recorded[T](
    pull: Awaitable[T], clock: Clock
) -> tuple[T, list[OpRecord]]:
    """Run a whole read's pull with the records it makes its own, which
    reach the block around it too.

    Args:
        pull (Awaitable[T]): the pull of the read's stream.
        clock (Clock): the workspace clock a read outside a line records
            on.
    """
    held = current_caller().command_sink
    outer = held[1] if held is not None and held[1] is not held[0] else None
    scope = RecordingScope(active=not recording_active(), clock=clock)
    try:
        with command_records() as records:
            try:
                return await pull, records
            finally:
                if outer is not None:
                    outer.extend(records)
    finally:
        scope.close()


async def read_window(
    read: ReadFn,
    ranges: bool,
    counted: bool,
    path: PathSpec,
    index: IndexCacheStore = NULL_INDEX,
    offset: int = 0,
    size: int | None = None,
    entry: FileStat | None = None,
    parent: FileStat | None = None,
    version: str | None = None,
) -> bytes:
    """A read, honoring a byte window when one is asked for.

    A VFS that reads ranges natively fetches only the window, which is
    the whole point on an object store: one ranged GET instead of the
    whole file. Otherwise we slice the answer locally, stopping a stream
    as soon as the requested window is complete.
    A zero-length read is answered here without contacting the backend.
    A window starting at or past EOF answers empty, the POSIX answer,
    even where an HTTP store refuses with 416.

    Args:
        read (ReadFn):
            the VFS's read, or the renderer for the path's filetype.
        ranges (bool): whether the reader accepts a byte window.
        counted (bool): whether the RAM store already accounts for the bytes.
        path (PathSpec): the file.
        index (IndexCacheStore): the mount's index.
        offset (int): the window's first byte.
        size (int | None): the window's length, None through the end.
        entry (FileStat | None): what is at ``path``, for a ``read`` that
            declares it; None hands nothing.
        parent (FileStat | None): what is at the folder holding
            ``path``, for a ``read`` that declares it; None hands nothing.
        version (str | None): the token of the stat the reader sized the
            file by, for a ranged ``read`` that declares it; None pins
            nothing.
    """
    if size == 0:
        return b""
    window = window_for(offset, size)
    if ranges and window is not None:
        pinned = handed_of(
            read, index, entry=entry, parent=parent, version=version
        )
        try:
            return await collected(
                read(path, offset=offset, size=size, **pinned),
                path,
                window,
                index.clock,
                counted,
                ranged=True,
            )
        except Exception as exc:
            if not is_unsatisfiable_range(exc):
                raise
            return b""
    handed = handed_of(read, index, entry=entry, parent=parent)
    return await collected(
        read(path, **handed), path, window, index.clock, counted
    )
