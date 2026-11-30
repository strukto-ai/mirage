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
from contextlib import aclosing
from itertools import accumulate

from mirage.accessor.ram import RAMAccessor
from mirage.core.dev.device import active_device, active_pipe, refuse_tty
from mirage.core.ram.constants import STREAM_PUBLISH_SECONDS
from mirage.core.ram.dest import (
    check_capacity,
    check_dest_parents,
    check_room,
    check_write_target,
    touch_parent,
)
from mirage.errors.types import QuotaExceededError
from mirage.io.cooperative import chunks
from mirage.io.stream import materialize
from mirage.io.types import ByteSource
from mirage.observe.context import OpTimer, record, start_op
from mirage.types import PathSpec
from mirage.utils.dates import now_iso, stamp_iso
from mirage.utils.path import norm
from mirage.vfs.ram.store import RAMStore


async def write(
    accessor: RAMAccessor,
    path_spec: PathSpec,
    data: ByteSource,
    append: bool = False,
    atomic: bool = False,
) -> None:
    """Replace a file's bytes, or add them to its end.

    Bytes land at once, as does a stream under ``atomic``, staged until
    it ends. Any other stream lands as it arrives, so a reader watches
    the file grow: what has arrived lands within
    ``STREAM_PUBLISH_SECONDS``, a writer gone quiet included, and at the
    end, appended to what the file holds then, so another appender's
    bytes stay. A landing writes only the new bytes, in place.
    Appending nothing opens the file (``true >> f``): it creates a
    missing one and leaves an existing one as it was, modification time
    included. A device that discards writes (``/dev/null``) has its bytes
    counted as they arrive and kept nowhere.

    Args:
        accessor (RAMAccessor): the RAM store.
        path_spec (PathSpec): the destination.
        data (ByteSource): bytes consumed once.
        append (bool): append instead of replacing.
        atomic (bool): stage a stream until successful EOF.
    """
    path = path_spec.mount_path
    store = accessor.store
    timer = start_op()
    p = norm(path)
    op = "append" if append else "write"
    size = 0
    pipe = active_pipe(accessor, p)
    if pipe is not None:
        if isinstance(data, bytes):
            await pipe.write(data, path_spec)
            size = len(data)
        else:
            async with aclosing(chunks(data)) as source:
                async for chunk in source:
                    await pipe.write(chunk, path_spec)
                    size += len(chunk)
        record(op, path_spec.virtual, "ram", size, timer)
        return
    check_dest_parents(store, path_spec, p)
    check_write_target(store, path_spec, p)
    device = active_device(accessor, p)
    refuse_tty(device, path_spec.virtual)
    if device is not None:
        if isinstance(data, bytes):
            size = len(data)
        else:
            async with aclosing(chunks(data)) as source:
                async for chunk in source:
                    size += len(chunk)
        if size or not append:
            store.modified[p] = now_iso()
        record(op, path_spec.virtual, "ram", size, timer)
        return
    made = p not in store.files
    if isinstance(data, bytes) or atomic:
        whole = await materialize(data)
        with store.lock:
            if append and p in store.files:
                if not whole:
                    return
                end = store.files.size(p)
                check_capacity(store, path_spec, p, end + len(whole))
                store.files.splice(p, end, whole)
            else:
                check_capacity(store, path_spec, p, len(whole))
                store.files[p] = whole
        now = stamp_iso(accessor.stamped())
        store.modified[p] = now
        if made:
            touch_parent(store, p, now)
        record(op, path_spec.virtual, "ram", len(whole), timer)
        return
    if not append or p not in store.files:
        store.files[p] = b""
        now = stamp_iso(accessor.stamped())
        store.modified[p] = now
        if made:
            touch_parent(store, p, now)
    pending: list[bytes] = []
    position = 0
    loop = asyncio.get_running_loop()
    last = loop.time()
    later: asyncio.TimerHandle | None = None
    usage = store.usage
    held = 0
    queued = 0

    def publish() -> None:
        nonlocal position, last, later, held, queued
        if later is not None:
            later.cancel()
            later = None
        last = loop.time()
        if not pending:
            return
        try:
            arrived = b"".join(pending)
            with store.lock:
                current = store.files.size(p)
                position = current if append else position
                check_room(
                    path_spec, max(position + len(arrived) - current, 0)
                )
                store.files.splice(p, position, arrived)
                position += len(arrived)
            store.modified[p] = stamp_iso(accessor.stamped())
        finally:
            pending.clear()
            queued = 0
            if usage is not None:
                usage.land(held, 0)
            held = 0

    failure: Exception | None = None

    def publish_later() -> None:
        nonlocal failure
        try:
            publish()
        except Exception as exc:
            # A timer callback cannot raise to the write; the write raises it.
            failure = exc

    try:
        async with aclosing(chunks(data)) as source:
            async for chunk in source:
                if failure is not None:
                    raise failure
                check_room(path_spec, queued + len(chunk))
                if usage is not None:
                    # The whole chunk: bytes another writer put in its way count.
                    usage.hold(path_spec, len(chunk))
                    held += len(chunk)
                pending.append(chunk)
                queued += len(chunk)
                size += len(chunk)
                wait = STREAM_PUBLISH_SECONDS - (loop.time() - last)
                if wait <= 0:
                    publish()
                elif later is None:
                    later = loop.call_later(wait, publish_later)
    finally:
        publish()
    if failure is not None:
        raise failure
    record(op, path_spec.virtual, "ram", size, timer)


async def batch_write(
    accessor: RAMAccessor, files: list[tuple[PathSpec, bytes]]
) -> None:
    """Replace several whole files in one step.

    Every file is checked first (its parents, what is in its place, a
    terminal refused), then the files land under ``store.lock`` with no
    await between, their growth checked together against the store's
    capacity and the workspace's ``max_memory``, so a refusal leaves
    every file as it was and a reader sees all of them or none. A pipe
    or device among them is written after, as ``write`` writes it: its
    bytes go to a reader or nowhere, never into the store, and a reader
    that fails then leaves the files landed.

    Args:
        accessor (RAMAccessor): the RAM store.
        files (list[tuple[PathSpec, bytes]]): each file with its whole
            content; no path twice.
    """
    store = accessor.store
    timer = start_op()
    landing: list[tuple[PathSpec, bytes, str]] = []
    others: list[tuple[PathSpec, bytes]] = []
    for spec, data in files:
        p = norm(spec.mount_path)
        if active_pipe(accessor, p) is not None:
            others.append((spec, data))
            continue
        check_dest_parents(store, spec, p)
        check_write_target(store, spec, p)
        device = active_device(accessor, p)
        refuse_tty(device, spec.virtual)
        if device is None:
            landing.append((spec, data, p))
        else:
            others.append((spec, data))
    if landing:
        _land(accessor, landing, timer)
    for spec, data in others:
        await write(accessor, spec, data)


def _admit(store: RAMStore, spec: PathSpec, growth: int) -> None:
    check_room(spec, growth)
    if store.usage is not None:
        store.usage.admit(spec, growth)


def _land(
    accessor: RAMAccessor,
    files: list[tuple[PathSpec, bytes, str]],
    timer: OpTimer,
) -> None:
    """Land checked files in one step, their growth admitted together.

    A batch that would pass the room is refused naming the file whose
    write would pass it, were the files written one by one in order.

    Args:
        accessor (RAMAccessor): the RAM store.
        files (list[tuple[PathSpec, bytes, str]]): each file with its
            whole content and its store key.
        timer (OpTimer): the batch's stopwatch.
    """
    store = accessor.store
    made = [p not in store.files for _, _, p in files]
    with store.lock:
        growths = list(
            accumulate(len(data) - store.files.size(p) for _, data, p in files)
        )
        try:
            _admit(store, files[-1][0], growths[-1])
        except QuotaExceededError:
            for (spec, _, _), upto in zip(files, growths, strict=True):
                _admit(store, spec, upto)
            raise
        for _, data, p in files:
            store.files[p] = data
    now = stamp_iso(accessor.stamped())
    for (spec, data, p), new in zip(files, made, strict=True):
        store.modified[p] = now
        if new:
            touch_parent(store, p, now)
        record("write", spec.virtual, "ram", len(data), timer)
