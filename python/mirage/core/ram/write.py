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
from mirage.io.cooperative import chunks
from mirage.io.stream import materialize
from mirage.io.types import ByteSource
from mirage.observe.context import record, start_op
from mirage.types import PathSpec
from mirage.utils.dates import now_iso, stamp_iso
from mirage.utils.path import norm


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

    Every file is checked first (its parents, what is in its place),
    then all land under ``store.lock`` with no await between, their
    growth checked together against the store's capacity and the
    workspace's ``max_memory``, so a refusal leaves every file as it was
    and a reader sees all of them or none. A pipe or device among them
    has each file written on its own, as ``write`` writes it: its bytes
    go to a reader or nowhere, never into the store.

    Args:
        accessor (RAMAccessor): the RAM store.
        files (list[tuple[PathSpec, bytes]]): each file with its whole
            content; no path twice.
    """
    store = accessor.store
    timer = start_op()
    keys = [norm(spec.mount_path) for spec, _ in files]
    if any(
        active_pipe(accessor, p) is not None
        or active_device(accessor, p) is not None
        for p in keys
    ):
        for spec, data in files:
            await write(accessor, spec, data)
        return
    for (spec, _), p in zip(files, keys, strict=True):
        check_dest_parents(store, spec, p)
        check_write_target(store, spec, p)
    made = [p not in store.files for p in keys]
    with store.lock:
        growth = 0
        for (spec, data), p in zip(files, keys, strict=True):
            growth += len(data) - store.files.size(p)
            check_room(spec, growth)
            if store.usage is not None:
                store.usage.admit(spec, growth)
        for (_, data), p in zip(files, keys, strict=True):
            store.files[p] = data
    now = stamp_iso(accessor.stamped())
    for (spec, data), p, new in zip(files, keys, made, strict=True):
        store.modified[p] = now
        if new:
            touch_parent(store, p, now)
        record("write", spec.virtual, "ram", len(data), timer)
