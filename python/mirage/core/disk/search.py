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
import logging
import os
import stat
import threading
from collections.abc import AsyncIterator, Callable, Iterator

from mirage.accessor.disk import DiskAccessor
from mirage.core.disk.stat import stat_of
from mirage.core.disk.utils import (
    inside_path,
    resolve_inside_sync,
    shown_target,
)
from mirage.types import (
    FileEntry,
    FileSearchQuery,
    FileStat,
    FoldedSubstring,
    PathSpec,
    Requirement,
)
from mirage.utils.dates import wall_ns
from mirage.utils.file_search import literal_groups
from mirage.utils.key_prefix import mounted_path

logger = logging.getLogger(__name__)

# Past this many candidates the ordinary walk, which reads ahead in
# batches, costs no more than reading each candidate on its own.
MAX_CANDIDATES = 512
# The entries rg reads to decide which files it searches.
IGNORE_NAMES = frozenset({".git", ".gitignore", ".ignore", ".rgignore"})
CHUNK = 1 << 20
# Never through a link, and never waiting on a FIFO that replaced a file.
_OPEN_FILE = (
    os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
)


_Literal = tuple[bytes, bool]
_Groups = tuple[tuple[_Literal, ...], ...]


def _literals(requires: Requirement | None) -> _Groups | None:
    """Encode the bounded groups once for the byte scan."""
    groups = literal_groups(requires)
    if groups is None:
        return None
    return tuple(
        tuple(
            (_folded(leaf.text.encode()), True)
            if isinstance(leaf, FoldedSubstring)
            else (leaf.text.encode(), False)
            for leaf in group
        )
        for group in groups
    )


def _folded(data: bytes) -> bytes:
    """Lower ASCII letters, preserving every other byte."""
    return data.lower()


def _matches(window: bytes, groups: _Groups, found: set[_Literal]) -> bool:
    """Record this window's hits and check whether any group is complete."""
    missed: set[_Literal] = set()
    folded: bytes | None = None
    for group in groups:
        for literal in group:
            if literal in found or literal in missed:
                continue
            needle, fold = literal
            if fold:
                if folded is None:
                    folded = _folded(window)
                present = needle in folded
            else:
                present = needle in window
            (found if present else missed).add(literal)
        if all(literal in found for literal in group):
            return True
    return False


def _holds(
    fd: int,
    size: int,
    groups: _Groups,
    keep: int,
    stop: threading.Event,
) -> tuple[bool, bytes | None]:
    """Whether the open file may match, and its bytes when they come to
    no more than ``keep``. It may match when all literals in any group
    occur in the file, including across read boundaries, or when it starts
    with a UTF-16 byte order mark, which rg decodes before it matches.
    Reading stops once a group is complete unless the bytes are still
    wanted. Each read is sized from ``size``, so a small file costs no full
    chunk.

    The walk decides a file, which is then a candidate without its
    bytes, once it has grown past ``size``, once a read of a file longer
    than a chunk finds a NUL byte before any match (rg stops reading
    there, grep reads on), and once ``stop`` is set.

    Args:
        fd (int): the open file, at its start.
        size (int): its size when opened.
        groups (_Groups): alternative groups of literals.
        keep (int): the most bytes worth returning.
        stop (threading.Event): set when the search is abandoned.
    """
    overlap = max(len(needle) for group in groups for needle, _ in group) - 1
    found: set[_Literal] = set()
    parts: list[bytes] | None = []
    held = 0
    tail = b""
    chunk = os.read(fd, min(CHUNK, size + 1))
    hit = chunk[:1] in (b"\xfe", b"\xff")
    at = len(chunk)
    while chunk:
        if (
            at > size
            or stop.is_set()
            or (not hit and size > CHUNK and b"\0" in chunk)
        ):
            return True, None
        if parts is not None:
            held += len(chunk)
            if held <= keep:
                parts.append(chunk)
            else:
                parts = None
        if not hit:
            window = tail + chunk
            hit = _matches(window, groups, found)
            tail = window[-overlap:] if overlap else b""
        if hit and parts is None:
            break
        chunk = os.read(fd, min(CHUNK, size - at + 1))
        at += len(chunk)
    return hit, None if parts is None else b"".join(parts)


def _walk(
    fd: int,
    folder: str,
    stop: threading.Event,
    unread: bool = False,
    should_enter_directory: Callable[[str], bool] | None = None,
) -> Iterator[tuple[str, int, os.DirEntry[str], bool]]:
    """Every entry below the open folder ``fd``, each with its path from
    the folder the walk began in, the descriptor of the folder holding
    it and whether the search leaves it unread, in name order as a
    listing gives them, the order a tree is most often written in, so
    cold reads run along the disk. A folder is opened by its name in its
    parent's descriptor and never through a link, so a host folder
    swapped for one cannot lead the walk out of the tree.

    A hidden entry and all below it are left unread, and so is all
    below a folder holding one of rg's ignore files or a repository:
    rg may never search them, and grep reads them itself. A folder
    ``should_enter_directory`` answers False for is listed but not entered.
    Once ``stop`` is set the walk lists, yields and enters nothing more.

    Args:
        fd (int): the folder, open for reading.
        folder (str): its path from the folder the walk began in, with a
            trailing slash; empty for that folder.
        stop (threading.Event): set when the search is abandoned.
        unread (bool): whether the search leaves this folder unread.
        should_enter_directory (Callable[[str], bool] | None): whether
            the command's walk may enter a folder, by its path; None
            for every folder.

    Raises:
        OSError: a folder could not be opened or listed.
    """
    if stop.is_set():
        return
    with os.scandir(fd) as listing:
        entries = sorted(listing, key=lambda entry: entry.name)
    unread = unread or any(entry.name in IGNORE_NAMES for entry in entries)
    for entry in entries:
        if stop.is_set():
            return
        yield folder + entry.name, fd, entry, unread or entry.name[0] == "."
    for entry in entries:
        if stop.is_set():
            return
        if entry.is_dir(follow_symlinks=False) and (
            should_enter_directory is None
            or should_enter_directory(folder + entry.name)
        ):
            child = os.open(
                entry.name,
                os.O_RDONLY | os.O_DIRECTORY | getattr(os, "O_NOFOLLOW", 0),
                dir_fd=fd,
            )
            try:
                yield from _walk(
                    child,
                    f"{folder}{entry.name}/",
                    stop,
                    unread or entry.name[0] == ".",
                    should_enter_directory,
                )
            finally:
                os.close(child)


def _over(fd: int, limit: int, stop: threading.Event) -> bool:
    """Whether the open folder holds more than ``limit`` entries that
    are no folder, counted before any file is read, or ``stop`` was set
    before the count ended.

    Args:
        fd (int): the folder, open for reading.
        limit (int): the mount's walk limit.
        stop (threading.Event): set when the search is abandoned.
    """
    count = 0
    for _, _, entry, _ in _walk(fd, "", stop):
        if not entry.is_dir(follow_symlinks=False):
            count += 1
            if count > limit:
                return True
    return stop.is_set()


def _scan(
    accessor: DiskAccessor,
    spec: PathSpec,
    groups: _Groups,
    query: FileSearchQuery,
    limit: int,
    keep: int,
    stop: threading.Event,
) -> list[tuple[str, FileStat | None, bytes | None]] | None:
    """The entries below the folder ``spec`` a search for ``groups`` may
    match, each with its path from that folder, or None when the search
    cannot answer for every file there.

    Every regular file is read but those ``_walk`` leaves unread and
    those the query excludes by name or size. A folder it excludes is
    skipped with its contents. A file left unread, a host
    link the mount shows, and an entry that is neither a regular file
    nor a folder, is a candidate unread, so the walk meets it as it
    would anyway; a link the mount hides is left out, as every listing
    leaves it out. rg's ignore files and repository markers are
    candidates whatever they hold, and each regular candidate it reads
    carries its stat and, while the bytes kept fit in ``keep``, its
    bytes; a file the room left cannot hold is read only to its first
    match. None when
    ``spec`` is no folder, a folder or file cannot be opened or read (the
    walk then meets it and reports it), the folder holds more than
    ``limit`` entries that are no folder, more than ``MAX_CANDIDATES``
    entries are candidates, or ``stop`` is set.

    Args:
        accessor (DiskAccessor): the mount's disk handle.
        spec (PathSpec): the folder searched.
        groups (_Groups): alternative groups of literals.
        query (FileSearchQuery): path and size checks.
        limit (int): the mount's walk limit; -1 for none.
        keep (int): the most bytes of candidates to return.
        stop (threading.Event): set when the search is abandoned.
    """
    if os.open not in os.supports_dir_fd or os.scandir not in os.supports_fd:
        return None
    root = accessor.root
    try:
        host = inside_path(root, spec)
        info = os.stat(host)
        if not stat.S_ISDIR(info.st_mode):
            return None
        resolve_inside_sync(root, spec)
        top = os.open(host, os.O_RDONLY | os.O_DIRECTORY)
    except (OSError, ValueError) as exc:
        logger.debug("search of %s reads every file: %s", spec.virtual, exc)
        return None
    try:
        if not os.path.samestat(os.fstat(top), info) or (
            limit >= 0 and _over(top, limit, stop)
        ):
            return None
        now_ns = wall_ns()
        room = keep
        maximum = query.max_filesize
        found: list[tuple[str, FileStat | None, bytes | None]] = []
        for rel, fd, entry, unread in _walk(
            top, "", stop, should_enter_directory=query.should_enter_directory
        ):
            if stop.is_set():
                return None
            marker = entry.name in IGNORE_NAMES
            if entry.is_dir(follow_symlinks=False):
                if marker:
                    found.append((rel, None, None))
            elif (
                not marker
                and entry.is_file(follow_symlinks=False)
                and not query.should_search_file(rel)
            ):
                continue
            elif unread or not entry.is_file(follow_symlinks=False):
                if (
                    not entry.is_symlink()
                    or shown_target(root, host / rel) is not None
                ):
                    found.append((rel, None, None))
            else:
                opened = os.open(entry.name, _OPEN_FILE, dir_fd=fd)
                try:
                    st = os.fstat(opened)
                    if not stat.S_ISREG(st.st_mode):
                        return None
                    if (
                        not marker
                        and maximum is not None
                        and st.st_size > maximum
                    ):
                        continue
                    hit, data = _holds(
                        opened,
                        st.st_size,
                        groups,
                        st.st_size if st.st_size <= room else 0,
                        stop,
                    )
                    if hit or marker:
                        st = os.fstat(opened)
                finally:
                    os.close(opened)
                if hit or marker:
                    row = stat_of(
                        entry.name,
                        st,
                        now_ns,
                        accessor.folder_versions,
                        str(host / rel),
                    )
                    found.append((rel, row, data))
                    room -= 0 if data is None else len(data)
            if len(found) > MAX_CANDIDATES:
                return None
        return None if stop.is_set() else found
    except (OSError, RecursionError) as exc:
        logger.debug("search of %s reads every file: %s", spec.virtual, exc)
        return None
    finally:
        os.close(top)


async def search_files(
    accessor: DiskAccessor,
    scope: PathSpec,
    query: FileSearchQuery,
    inline_bytes: int,
    limit: int,
) -> AsyncIterator[FileEntry] | None:
    """Return candidate paths with complete bodies that fit the inline budget."""
    groups = _literals(query.requires)
    if groups is None:
        return None
    stop = threading.Event()
    try:
        found = await asyncio.to_thread(
            _scan,
            accessor,
            scope,
            groups,
            query,
            limit,
            max(inline_bytes, 0),
            stop,
        )
    finally:
        stop.set()
    if found is None:
        return None
    base = scope.mount_path.rstrip("/")

    async def entries() -> AsyncIterator[FileEntry]:
        for rel, row, data in found:
            yield FileEntry(
                path=mounted_path(scope, f"{base}/{rel}"),
                stat=row,
                content=data,
            )

    return entries()
