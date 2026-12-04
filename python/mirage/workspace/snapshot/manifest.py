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

from collections.abc import Callable
from pathlib import Path
from typing import Any, cast

from mirage.types import VFSName
from mirage.workspace.snapshot.keys import (
    CacheKey,
    JobKey,
    MountKey,
    StateKey,
    VFSStateKey,
)
from mirage.workspace.snapshot.utils import BLOB_REF_KEY, is_safe_blob_path


class _BlobAllocator:
    """Collects archive members and returns their manifest references."""

    def __init__(self) -> None:
        self.blobs: dict[str, bytes | Path] = {}
        self._counters: dict[str, int] = {}

    def add(
        self, directory: str, data: bytes | Path, name: str | None = None
    ) -> dict[str, str]:
        if name is None:
            index = self._counters.get(directory, 0)
            self._counters[directory] = index + 1
            name = f"{index}.bin"
        path = f"{directory}/{name}"
        self.blobs[path] = data
        return {BLOB_REF_KEY: path}


def split_manifest_and_blobs(
    state: dict[str, Any],
) -> tuple[dict[str, Any], dict[str, bytes | Path]]:
    """The state as a JSON-safe manifest plus the bytes it referenced.

    Mount files, cache data and job output become archive members. Disk
    files are read from their host paths when the tar is written. All
    other state, including the observer's JSON history, passes through.

    Args:
        state (dict[str, Any]): the workspace state dict.
    """
    archive = _BlobAllocator()
    manifest: dict[str, Any] = dict(state)
    cache = state.get(StateKey.CACHE) or {}

    manifest.setdefault(StateKey.HISTORY, None)
    manifest[StateKey.MOUNTS] = [
        _mount_to_manifest(m, archive)
        for m in state.get(StateKey.MOUNTS) or []
    ]
    manifest[StateKey.CACHE] = {
        **cache,
        CacheKey.ENTRIES: [
            _cache_entry_to_manifest(e, archive)
            for e in cache.get(CacheKey.ENTRIES) or []
        ],
    }
    manifest[StateKey.JOBS] = [
        _job_to_manifest(j, archive) for j in state.get(StateKey.JOBS) or []
    ]

    return manifest, archive.blobs


def _cache_entry_to_manifest(
    entry: dict[str, Any], archive: _BlobAllocator
) -> dict[str, Any]:
    """One cache entry with its data stashed as a blob reference.

    Args:
        entry (dict[str, Any]): the captured cache entry.
        archive (_BlobAllocator): the archive's blob collector.
    """
    data = entry.get(CacheKey.DATA)
    fields = dict(entry)
    if isinstance(data, bytes):
        fields[CacheKey.DATA] = archive.add("cache/blobs/_cache", data)
    return fields


def _job_to_manifest(
    job: dict[str, Any], archive: _BlobAllocator
) -> dict[str, Any]:
    """One job with its streams stashed as blob references.

    Args:
        job (dict[str, Any]): the captured job.
        archive (_BlobAllocator): the archive's blob collector.
    """
    fields = dict(job)
    for channel in (JobKey.STDOUT, JobKey.STDERR):
        data = job.get(channel)
        if isinstance(data, bytes):
            fields[channel] = (
                archive.add("jobs/blobs/_jobs", data) if data else ""
            )
    return fields


def _mount_to_manifest(
    mount: dict[str, Any], archive: _BlobAllocator
) -> dict[str, Any]:
    fields = dict(mount)
    vfs = dict(fields.pop(MountKey.VFS_STATE))
    kind = vfs.get(VFSStateKey.TYPE)
    if kind in (VFSName.RAM, VFSName.DISK, VFSName.REDIS, VFSName.SQL):
        folder = "data" if kind == VFSName.REDIS else "files"
        directory = f"mounts/{mount[MountKey.INDEX]}/{folder}"
        vfs[VFSStateKey.FILES] = {
            key: archive.add(
                directory, data, key if kind == VFSName.DISK else None
            )
            for key, data in vfs.get(VFSStateKey.FILES, {}).items()
        }
    fields[MountKey.VFS_STATE] = vfs
    return fields


def resolve_manifest(
    manifest: dict[str, Any], blob_reader: Callable[[str], bytes]
) -> dict[str, Any]:
    return cast(dict[str, Any], _resolve(manifest, blob_reader))


def _resolve(node: Any, blob_reader: Callable[[str], bytes]) -> Any:
    if isinstance(node, dict):
        if set(node.keys()) == {BLOB_REF_KEY}:
            path = node[BLOB_REF_KEY]
            if not is_safe_blob_path(path):
                raise ValueError(f"Unsafe blob path in manifest: {path!r}")
            return blob_reader(path)
        return {k: _resolve(v, blob_reader) for k, v in node.items()}
    if isinstance(node, list):
        return [_resolve(v, blob_reader) for v in node]
    return node
