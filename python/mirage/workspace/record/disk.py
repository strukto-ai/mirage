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
import logging
import os
import sys
import time
from collections.abc import Iterable, Mapping
from itertools import count
from pathlib import Path
from typing import Any
from urllib.parse import quote, unquote
from uuid import uuid4

from mirage.bridge.sync import run_host_io
from mirage.concurrency.limiter import bounded_map, settle
from mirage.workspace.record.types import (
    RecordEntry,
    RecordFields,
    generation_of,
)

if sys.platform == "darwin":
    import fcntl

logger = logging.getLogger(__name__)

# A .lock older than this is presumed abandoned by a crashed writer and
# reclaimed (loudly). Live CAS critical sections are milliseconds.
LOCK_STALE_SECONDS = 10.0
LOCK_RETRY_SLEEP_SECONDS = 0.005
LOCK_RETRY_LIMIT = 2000
RECORD_IO_WORKERS = 16
TEMP_RETRIES = 8


def _acquire_lock(lock_path: str) -> int | None:
    """Create the lockfile with O_CREAT|O_EXCL; fd on success, None when
    another writer holds it (filesystem-atomic mutex, the git protocol).
    Local filesystems only: O_EXCL is unreliable on ancient NFS, the
    same caveat git ships with."""
    try:
        fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
    except FileExistsError:
        return None
    try:
        os.write(fd, str(os.getpid()).encode())
    except BaseException:
        _release_lock(fd, lock_path)
        raise
    return fd


def _reclaim_stale_lock(lock_path: str) -> bool:
    """True when the lock is gone or was stale and removed; False when a
    live writer still holds it or another waiter is reclaiming it.

    Reclaimers serialize on a ``.reclaim`` guard, a lock of its own and
    reclaimed the same way, and re-check the age under it: no waiter
    creates a lock while the stale one exists, so the lock found stale
    is the one removed, unless a live holder outlived the stale window."""

    def age() -> float | None:
        try:
            return time.time() - os.stat(lock_path).st_mtime
        except FileNotFoundError:
            return None

    seen = age()
    if seen is None or seen <= LOCK_STALE_SECONDS:
        return seen is None
    guard = f"{lock_path}.reclaim"
    fd = _acquire_lock(guard)
    if fd is None:
        if not _reclaim_stale_lock(guard):
            return False
        fd = _acquire_lock(guard)
        if fd is None:
            return False
    try:
        seen = age()
        if seen is None or seen <= LOCK_STALE_SECONDS:
            return seen is None
        logger.warning("reclaiming stale lock %s (age %.1fs)", lock_path, seen)
        try:
            os.unlink(lock_path)
        except FileNotFoundError:
            # The holder released it between the stat and the unlink; the
            # lock is gone either way, which is all this function promises.
            pass
        return True
    finally:
        _release_lock(fd, guard)


def _owns(fd: int, lock_path: str) -> bool:
    """True while ``lock_path`` is still the lock ``fd`` holds."""
    try:
        return os.path.samestat(os.fstat(fd), os.stat(lock_path))
    except FileNotFoundError:
        return False


def _release_lock(fd: int, lock_path: str) -> None:
    # Unlink only after closing: Windows refuses to unlink an open file.
    try:
        owned = _owns(fd, lock_path)
    finally:
        os.close(fd)
    if owned:
        try:
            os.unlink(lock_path)
            return
        except FileNotFoundError:
            pass
    # The lock vanished or changed hands before release; nothing to undo.
    logger.warning("lock %s was gone or taken before release", lock_path)


async def _acquire_owned(lock_path: str) -> int | None:
    task = asyncio.create_task(run_host_io(_acquire_lock, lock_path))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        fd = await settle(task)
        if fd is not None:
            await _release_owned(fd, lock_path)
        raise


async def _release_owned(fd: int, lock_path: str) -> None:
    task = asyncio.create_task(run_host_io(_release_lock, fd, lock_path))
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        await settle(task)
        raise


class DiskRecordClient:
    """One JSON-record-per-file client with lockfile CAS.

    The disk twin of ``S3RecordClient``: a record is one file at
    ``{root}/{prefix}{name}.json``, written atomically (tmp, synced,
    then rename(2)) so readers never see a torn record. The conditional
    write serializes on a ``{record}.lock`` created with O_CREAT|O_EXCL,
    so compare and write hit the same stored version. Record names are
    percent-encoded into filenames, so any id is safe.
    """

    def __init__(self, root: str, prefix: str) -> None:
        self._dir = os.path.join(root, prefix)

    def path(self, name: str) -> str:
        return os.path.join(self._dir, f"{quote(name, safe='')}.json")

    async def get(self, name: str) -> tuple[dict[str, Any] | None, str]:
        """Read one record; ``(fields, "")``, ``(None, "")`` when absent.

        The token slot mirrors the S3 client's ETag but stays empty:
        disk CAS anchors on the lockfile, not on a version token.
        """

        def read() -> tuple[RecordFields | None, str]:
            try:
                with open(self.path(name), "rb") as f:
                    return json.load(f), ""
            except FileNotFoundError:
                return None, ""

        return await run_host_io(read)

    async def get_all(self) -> dict[str, RecordEntry]:
        names = await self.list_names()
        entries = await bounded_map(names, self.get, RECORD_IO_WORKERS)
        return {
            name: (fields, token)
            for name, (fields, token) in zip(names, entries, strict=True)
            if fields is not None
        }

    async def put(self, name: str, fields: dict[str, Any]) -> None:
        await run_host_io(os.makedirs, self._dir, exist_ok=True)
        await self._write_record(self.path(name), fields)

    async def put_many(
        self, fields_by_name: Mapping[str, RecordFields]
    ) -> None:
        if not fields_by_name:
            return
        await run_host_io(os.makedirs, self._dir, exist_ok=True)
        items = list(fields_by_name.items())
        await bounded_map(
            items,
            lambda item: self._write_record(self.path(item[0]), item[1]),
            RECORD_IO_WORKERS,
        )

    async def cas_put(
        self, name: str, fields: dict[str, Any], expected_generation: int
    ) -> bool:
        """Write one record iff its stored generation matches.

        Take the record's lockfile as ``lock`` does, waiting out a live
        writer, re-read under the lock, check the generation, then
        tmp-write + rename. Only a moved generation returns False, as on
        every other store: a held lock is a write in progress, and the
        callers' few retries are for conflicts. The rename happens only
        while the lock is still this call's, so a holder stalled past
        the stale window, whose lock a waiter reclaimed, returns False
        instead of writing over the newer record.
        """
        fd = await self.lock(name)
        try:
            stored, _ = await self.get(name)
            if generation_of(stored) != expected_generation:
                return False
            return await self._write_record(self.path(name), fields, fd)
        finally:
            await self.unlock(name, fd)

    async def lock(self, name: str) -> int:
        """Block until this record's lockfile is held; fd to release.

        For ``cas_put`` and for callers doing a read-modify-write that is
        not generation-CAS (e.g. the single-file namespace plane); spins
        past contention and reclaims stale locks, raising only if a live
        writer holds the lock for the whole retry budget (~10s)."""
        await run_host_io(os.makedirs, self._dir, exist_ok=True)
        lock_path = self.path(name) + ".lock"
        for _ in range(LOCK_RETRY_LIMIT):
            fd = await _acquire_owned(lock_path)
            if fd is not None:
                return fd
            if await run_host_io(_reclaim_stale_lock, lock_path):
                continue
            await asyncio.sleep(LOCK_RETRY_SLEEP_SECONDS)
        raise RuntimeError(f"could not acquire lock {lock_path}")

    async def unlock(self, name: str, fd: int) -> None:
        await _release_owned(fd, self.path(name) + ".lock")

    async def _write_record(
        self, path: str, fields: dict[str, Any], lock: int | None = None
    ) -> bool:
        """Write one record atomically: tmp, synced, then rename(2).

        Args:
            path (str): the record's file.
            fields (dict[str, Any]): the record.
            lock (int | None): the fd of the record's lock this write
                must still hold when it renames; None for a plain put.

        Returns:
            bool: False when ``lock`` was lost and nothing was written.
        """
        tmp: Path
        staged = False

        def stage() -> None:
            nonlocal staged, tmp
            for attempt in count():
                tmp = Path(path).with_name(f".{uuid4()}.tmp")
                try:
                    file = tmp.open("xb")
                    break
                except FileExistsError:
                    if attempt >= TEMP_RETRIES:
                        raise
            with file as f:
                staged = True
                f.write(json.dumps(fields).encode())
                f.flush()
                fd = f.fileno()
                # Full sync on macOS; plain fsync where the volume refuses it.
                if sys.platform == "darwin":
                    try:
                        fcntl.fcntl(fd, fcntl.F_FULLFSYNC)
                        return
                    except OSError:
                        logger.debug(
                            "F_FULLFSYNC refused on %s", tmp, exc_info=True
                        )
                os.fsync(fd)

        def publish() -> bool:
            nonlocal staged
            if lock is not None and not _owns(lock, path + ".lock"):
                return False
            os.replace(tmp, path)
            staged = False
            return True

        try:
            await run_host_io(stage)
            return await run_host_io(publish)
        finally:
            if staged:
                await run_host_io(tmp.unlink, missing_ok=True)

    async def list_names(self) -> list[str]:
        def scan() -> list[str]:
            try:
                entries = os.scandir(self._dir)
            except (FileNotFoundError, NotADirectoryError):
                return []
            with entries:
                return [
                    unquote(entry.name.removesuffix(".json"))
                    for entry in entries
                    if entry.name.endswith(".json") and entry.is_file()
                ]

        return await run_host_io(scan)

    async def delete(self, names: Iterable[str]) -> None:
        for name in names:
            try:
                await run_host_io(os.remove, self.path(name))
            except FileNotFoundError:
                # Delete promises absence; already-absent is success
                # (mirrors S3 delete_objects on a missing key).
                pass

    async def clear(self) -> None:
        await self.delete(await self.list_names())

    async def close(self) -> None:
        return None
