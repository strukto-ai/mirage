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
from mirage.types import FileEntry, FileStat, PathSpec, SearchFilter
from mirage.utils.dates import wall_ns
from mirage.utils.filetype import BINARY_EXTENSIONS, get_extension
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


# The letters whose case folds reach ASCII, as UTF-8, with the letter each
# counts as when case is ignored: grep and rg fold ı to i, ſ to s and the
# Kelvin sign to k, and İ lowers to i.
_FOLDS = (
    (b"\xc4\xb0", b"i"),
    (b"\xc4\xb1", b"i"),
    (b"\xc5\xbf", b"s"),
    (b"\xe2\x84\xaa", b"k"),
)


def _literals(texts: tuple[str, ...], ignore_case: bool) -> list[bytes] | None:
    """The bytes a file holds when it may match one of ``texts``: each
    text as UTF-8, or under ``ignore_case`` printable ASCII lowered. None
    when a text yields no such bytes.

    Args:
        texts (tuple[str, ...]): the alternative texts.
        ignore_case (bool): whether ASCII letters compare without case.
    """
    found: dict[bytes, None] = {}
    for text in texts:
        if not text:
            return None
        if not ignore_case:
            found[text.encode("utf-8", "surrogateescape")] = None
        elif text.isascii() and text.isprintable():
            found[text.lower().encode("ascii")] = None
        else:
            return None
    return list(found) or None


def _folded(data: bytes) -> bytes:
    """``data`` as a search ignoring case compares it: each letter whose
    case folds reach ASCII rewritten as that letter, then lowered.

    Args:
        data (bytes): raw file bytes.
    """
    for letter, ascii_letter in _FOLDS:
        data = data.replace(letter, ascii_letter)
    return data.lower()


def _holds(
    fd: int,
    size: int,
    literals: list[bytes],
    ignore_case: bool,
    keep: int,
    stop: threading.Event,
) -> tuple[bool, bytes | None]:
    """Whether the open file may match, and its bytes when they come to
    no more than ``keep``. It may match when it holds one of ``literals``,
    a match across two reads included, or starts with a UTF-16 byte order
    mark, which rg decodes before it matches. Under ``ignore_case`` a
    match may take up to three bytes a letter (``_folded``). Reading stops
    at the first match unless the bytes are still wanted, and each read is
    sized from ``size``, so a small file costs no full chunk.

    The walk decides a file, which is then a candidate without its
    bytes, once it has grown past ``size``, once a read of a file longer
    than a chunk finds a NUL byte before any match (rg stops reading
    there, grep reads on), and once ``stop`` is set.

    Args:
        fd (int): the open file, at its start.
        size (int): its size when opened.
        literals (list[bytes]): the bytes one of which a match holds,
            lowered under ``ignore_case``.
        ignore_case (bool): whether the file's bytes are folded
            (``_folded``) before they are compared.
        keep (int): the most bytes worth returning.
        stop (threading.Event): set when the search is abandoned.
    """
    overlap = (3 if ignore_case else 1) * max(map(len, literals)) - 1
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
            seen = _folded(window) if ignore_case else window
            hit = any(literal in seen for literal in literals)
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
    admits: Callable[[str, bool], bool] | None = None,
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
    ``admits`` answers False for is listed but not entered. Once
    ``stop`` is set the walk lists, yields and enters nothing more.

    Args:
        fd (int): the folder, open for reading.
        folder (str): its path from the folder the walk began in, with a
            trailing slash; empty for that folder.
        stop (threading.Event): set when the search is abandoned.
        unread (bool): whether the search leaves this folder unread.
        admits (Callable[[str, bool], bool] | None): whether the
            command's walk may search an entry, by its path and whether
            it is a folder; None for every entry.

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
            admits is None or admits(folder + entry.name, True)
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
                    admits,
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
    literals: list[bytes],
    ignore_case: bool,
    limit: int,
    keep: int,
    admits: Callable[[str, bool], bool] | None,
    stop: threading.Event,
) -> list[tuple[str, FileStat | None, bytes | None]] | None:
    """The entries below the folder ``spec`` a search for ``literals`` may
    match, each with its path from that folder, or None when the search
    cannot answer for every file there.

    Every regular file is read but those ``_walk`` leaves unread, those
    with a binary extension, which the walk reads only under -a, and
    those ``admits`` excludes by name or size. A folder it excludes is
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
        literals (list[bytes]): the bytes one of which a match holds.
        ignore_case (bool): whether ASCII letters compare without case.
        limit (int): the mount's walk limit; -1 for none.
        keep (int): the most bytes of candidates to return.
        admits (Callable[[str, bool], bool] | None): whether the
            command's walk may search an entry, by its path and whether
            it is a folder; None for every entry.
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
        maximum = (
            admits.max_filesize if isinstance(admits, SearchFilter) else None
        )
        found: list[tuple[str, FileStat | None, bytes | None]] = []
        for rel, fd, entry, unread in _walk(top, "", stop, admits=admits):
            if stop.is_set():
                return None
            marker = entry.name in IGNORE_NAMES
            if entry.is_dir(follow_symlinks=False):
                if marker:
                    found.append((rel, None, None))
            elif (
                not marker
                and admits is not None
                and entry.is_file(follow_symlinks=False)
                and not admits(rel, False)
            ):
                continue
            elif (
                unread
                or not entry.is_file(follow_symlinks=False)
                or get_extension(entry.name) in BINARY_EXTENSIONS
            ):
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
                        literals,
                        ignore_case,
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
    texts: tuple[str, ...],
    ignore_case: bool,
    inline_bytes: int,
    limit: int,
    admits: Callable[[str, bool], bool] | None = None,
) -> AsyncIterator[FileEntry] | None:
    """The candidates below ``scope`` for any of ``texts``, from one read
    of every file the command's walk may search (``_scan``), each regular
    one with its stat and, while they fit in ``inline_bytes`` together,
    its bytes. A search cancelled while the scan runs stops it. Mirrors
    TypeScript's ``searchFiles``.

    Args:
        accessor (DiskAccessor): the mount's disk handle.
        scope (PathSpec): the folder searched.
        texts (tuple[str, ...]): alternative literals.
        ignore_case (bool): whether ASCII letters compare without case.
        inline_bytes (int): the most bytes of contents to return.
        limit (int): the mount's walk limit; -1 for none.
        admits (Callable[[str, bool], bool] | None): whether the
            command's walk may search an entry, by its path from
            ``scope`` and whether it is a folder; None for every entry.
    """
    literals = _literals(texts, ignore_case)
    if literals is None:
        return None
    stop = threading.Event()
    try:
        found = await asyncio.to_thread(
            _scan,
            accessor,
            scope,
            literals,
            ignore_case,
            limit,
            max(inline_bytes, 0),
            admits,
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
