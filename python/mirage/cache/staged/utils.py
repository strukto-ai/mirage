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

import dataclasses

from mirage.cache.staged.constants import KEPT_KEY
from mirage.types import FileStat, FileType, PathSpec


def rewritten(name: str, current: bytes, data: bytes, at: int) -> bytes:
    """The whole content a write leaves a file holding ``current``.

    As the syscalls do: an append adds ``data`` at the end, a pwrite lays
    it over the bytes at ``at`` with zeros filling any gap past the end
    (one of no bytes leaves the file as it is), a truncate cuts the file
    to ``at`` bytes or pads it with zeros, and a create leaves what is
    there.

    Args:
        name (str): the write: ``append``, ``pwrite``, ``truncate`` or
            ``create``.
        current (bytes): the file's content before it, empty for none.
        data (bytes): the bytes it writes; empty for a truncate.
        at (int): a pwrite's offset or a truncate's length.
    """
    if name == "append":
        return current + data
    if name == "pwrite":
        if not data:
            return current
        padded = current.ljust(at, b"\0")
        return padded[:at] + data + padded[at + len(data) :]
    if name == "truncate":
        return current[:at].ljust(at, b"\0")
    return current


def rewritten_size(name: str, current: int, data: int, at: int) -> int:
    """The length ``rewritten`` leaves a file of ``current`` bytes, known
    before its bytes are made; with ``current`` 0 for a length not known,
    the least it can leave.

    Args:
        name (str): the write: ``append``, ``pwrite``, ``truncate`` or
            ``create``.
        current (int): the file's length before it, 0 when not known.
        data (int): the length of the bytes it writes.
        at (int): a pwrite's offset or a truncate's length.
    """
    if name == "append":
        return current + data
    if name == "pwrite":
        return max(current, at + data) if data else current
    if name == "truncate":
        return at
    return current


def held_stat(
    path: PathSpec, size: int, stat: FileStat | None, modified: str
) -> FileStat:
    """The stat of a file a unit holds, as the unit sees it: the store's
    row with the held size and the time it was written, or a new file's.

    The store's version is left off: the held bytes are no version the
    store has, so nothing may take them for one.

    Args:
        path (PathSpec): the file.
        size (int): its held length.
        stat (FileStat | None): what the store holds there, None for no
            file yet.
        modified (str): when the unit wrote it, ISO 8601.
    """
    if stat is None:
        name = path.virtual.rstrip("/").rsplit("/", 1)[-1]
        return FileStat(
            name=name, size=size, modified=modified, type=FileType.FILE
        )
    return dataclasses.replace(
        stat, size=size, modified=modified, fingerprint=None, revision=None
    )


def kept_key(unit: str, at: int) -> str:
    """The cache key a landing keeps one file's bytes under.

    Args:
        unit (str): the landing's id.
        at (int): the file's place in the landing.
    """
    return f"{KEPT_KEY}{unit}/{at}"
