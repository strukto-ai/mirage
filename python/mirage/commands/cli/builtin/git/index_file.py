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

import hashlib
import logging
from collections.abc import Collection
from dataclasses import replace

from dulwich.index import (
    EXTENDED_FLAG_INTEND_TO_ADD,
    FLAG_VALID,
    ConflictedIndexEntry,
    IndexEntry,
)

from mirage.commands.cli.builtin.git.errors import ResolveIndexError
from mirage.commands.cli.builtin.git.index_codec import (
    IndexRow,
    parse_index,
    render_index,
)
from mirage.commands.cli.builtin.git.io import (
    lstat,
    read_optional,
    write_file,
)
from mirage.commands.cli.builtin.git.pathspec import visible_path
from mirage.commands.cli.builtin.git.types import IndexState, RepoLocation
from mirage.errors.fs import eacces
from mirage.shell.bytes import decode_text
from mirage.types import FileStat, PathSpec
from mirage.view.types import MountView
from mirage.workspace.files import Files

logger = logging.getLogger(__name__)

MERGE_HEAD = "MERGE_HEAD"


def intent_to_add(entry: IndexEntry) -> bool:
    """Whether an entry is what ``add -N`` leaves: a path to be added, with
    no content yet.

    Args:
        entry (IndexEntry): what the index records for the path.
    """
    return bool(entry.extended_flags & EXTENDED_FLAG_INTEND_TO_ADD)


def assumed(entry: IndexEntry) -> bool:
    """Whether git takes the file to be as the entry has it and never
    looks: ``update-index --skip-worktree``, which a sparse checkout sets
    too, or ``--assume-unchanged``.

    Args:
        entry (IndexEntry): what the index records for the path.
    """
    return entry.skip_worktree or bool(entry.flags & FLAG_VALID)


def _kept(fingerprint: str) -> tuple[int, int]:
    """The ``dev`` and ``ino`` an entry keeps a fingerprint as: the first
    eight bytes of its SHA-1.

    Args:
        fingerprint (str): what the mount stats for the file.
    """
    digest = hashlib.sha1(fingerprint.encode()).digest()
    return int.from_bytes(digest[:4], "big"), int.from_bytes(
        digest[4:8], "big"
    )


def with_fingerprint(entry: IndexEntry, info: FileStat) -> IndexEntry:
    """``entry`` keeping what the mount says of the file it was read from
    or written to, so a later comparison can find it unchanged unread.

    git caches a file's stat (device, inode, times, size) in its entry to
    the same end. A mount has no inode or device a later stat could be
    held against, but it has a fingerprint that moves whenever the file's
    bytes change, so the entry keeps that in the two fields instead. A
    mount that answers none leaves them zero, which git reads as nothing
    cached, and the file is read next time.

    Args:
        entry (IndexEntry): the entry for the file's bytes.
        info (FileStat): the mount's stat of the file, taken before it
            was read or after it was written.
    """
    if not info.fingerprint:
        return replace(entry, dev=0, ino=0)
    dev, ino = _kept(info.fingerprint)
    return replace(entry, dev=dev, ino=ino)


async def still_stats(
    vfs: Files, path: PathSpec, info: FileStat, mounts: MountView | None
) -> FileStat | None:
    """The backend's own stat of a file just read, when it still gives the
    fingerprint ``info`` had before the read; None when it gives another,
    none, or refuses the stat, or when the read may not have asked it.

    A fingerprint kept with a blob has to describe the bytes hashed, and
    a stat from before the read may be older than they are: a kept
    listing's row, or a file another writer changed in between. One more
    stat after the read catches either; a file that changed and changed
    back within the read is the window that remains. A mount that keeps
    bodies may have answered the read from bytes older than either stat,
    so its fingerprints are not kept from a read at all.

    Args:
        vfs (Files): the session's files.
        path (PathSpec): absolute virtual path of the file.
        info (FileStat): the stat taken before the read.
        mounts (MountView | None): the session's mount boundaries.
    """
    if (
        mounts is not None
        and mounts.keeps_bodies is not None
        and mounts.keeps_bodies(path.virtual)
    ):
        return None
    try:
        after = await lstat(vfs, path, fresh=True)
    except PermissionError as exc:
        logger.debug("git: no fresh stat of %s: %s", path.virtual, exc)
        return None
    if after is None or not after.fingerprint:
        return None
    return after if after.fingerprint == info.fingerprint else None


def unchanged(entry: IndexEntry, info: FileStat) -> bool:
    """Whether the mount says the file is still the one ``entry`` kept,
    which settles it without reading the file.

    Args:
        entry (IndexEntry): what the index records for the path.
        info (FileStat): what the mount says about it now.
    """
    if not info.fingerprint or (entry.dev == 0 and entry.ino == 0):
        return False
    return _kept(info.fingerprint) == (entry.dev, entry.ino)


async def read_index(vfs: Files, gitdir: PathSpec) -> IndexState:
    """Read ``.git/index`` through the dispatcher.

    The index is the third thing ``status`` compares, and the only one
    that is a single file: HEAD's tree is assembled from objects and the
    working tree is walked, but staged content is one binary blob. That
    makes it the cheapest of the three and the reason it is read whole
    rather than windowed.

    An absent index is not an error. ``git init`` writes none until the
    first ``git add``, and every path is then untracked, which is what an
    empty table already says.

    The index lives in ``gitdir``, never ``commondir``: a linked
    worktree stages its own content, and pointing this at the shared
    directory would show one checkout's staged changes in another.

    Args:
        vfs (Files): the session's files.
        gitdir (PathSpec): absolute virtual path of this checkout's git
            directory.
    """
    data = await read_optional(vfs, gitdir.join("index"))
    merging = await read_optional(vfs, gitdir.join(MERGE_HEAD))
    if data is None:
        return IndexState(
            entries={}, conflicts={}, merging=merging is not None
        )
    version, rows = parse_index(data)
    entries: dict[bytes, IndexEntry] = {}
    conflicts: dict[bytes, ConflictedIndexEntry] = {}
    for path, stage, entry in rows:
        if stage == 0:
            entries[path] = entry
            continue
        sides = conflicts.setdefault(path, ConflictedIndexEntry())
        if stage == 1:
            sides.ancestor = entry
        elif stage == 2:
            sides.this = entry
        else:
            sides.other = entry
    return IndexState(
        entries, conflicts, merging is not None, version, frozenset(entries)
    )


def _folders(path: bytes) -> list[bytes]:
    """Every folder above a path, the nearest first.

    Args:
        path (bytes): a repository-relative path.
    """
    found: list[bytes] = []
    while (cut := path.rfind(b"/")) > 0:
        path = path[:cut]
        found.append(path)
    return found


def displaced(
    location: RepoLocation, held: Collection[bytes], staged: Collection[bytes]
) -> set[bytes]:
    """The paths that give way to new ones.

    A path is not both a file and a folder, so a new one takes the place of
    an entry above or below it, and of another new one above it: ``mv
    --sparse`` may bring a file and a folder to one name. A path the index
    held already takes none, and the stages of a conflict stay (git 2.50.1).

    An entry the session cannot see is not dropped. The new path is refused
    instead, and named, since the entry cannot be.

    Args:
        location (RepoLocation): the discovered repository.
        held (Collection[bytes]): the paths the index had an entry for.
        staged (Collection[bytes]): the paths it is to have one for.

    Raises:
        PermissionError: a new path would take the place of a hidden entry.
    """
    new = {path for path in staged if path not in held}
    if not new:
        return set()
    taken = [
        (folder, path)
        for path in new
        for folder in _folders(path)
        if folder in held or folder in new
    ]
    taken += [
        (path, folder)
        for path in held
        for folder in _folders(path)
        if folder in new
    ]
    refused = [
        path
        for entry, path in taken
        if not visible_path(location, decode_text(entry))
    ]
    if refused:
        raise eacces(location.worktree.join(decode_text(min(refused))))
    return {entry for entry, _ in taken}


async def write_index(
    vfs: Files, location: RepoLocation, state: IndexState
) -> None:
    """Write ``.git/index`` back through the dispatcher.

    Written whole, because that is what the format is: a header, every
    entry in path order, then a checksum over all of it. git writes a
    temporary file and renames it so a reader never sees half an index;
    that cannot be reproduced here, since a mount offers no atomic rename
    across every backend, and a torn write would leave the repository
    unreadable. What bounds the risk instead is that the index is small
    and written in one call.

    The paths that give way to new ones (``displaced``) leave the state as
    well as the file.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): what the index should now say.
    """
    for path in displaced(location, state.held, state.entries):
        state.entries.pop(path, None)
    rows = [
        IndexRow(path, 0, entry)
        for path, entry in state.entries.items()
        if path not in state.conflicts
    ]
    for path, sides in state.conflicts.items():
        rows.extend(
            IndexRow(path, stage, entry)
            for stage, entry in enumerate(
                (sides.ancestor, sides.this, sides.other), 1
            )
            if entry is not None
        )
    await write_file(
        vfs, location.gitdir.join("index"), render_index(state.version, rows)
    )


def refuse_unresolved(state: IndexState) -> None:
    """Refuse a branch move while the index still records conflict stages.

    Every collision check a checkout makes reads stage 0, so a path held
    only as stages 1-3 is invisible to all of them, and git refuses
    before it reads either tree. The refusal is not the moving side's
    alone: ``git switch <current>`` and ``git checkout <current>`` move
    nothing and still die on it, so a line that answers "Already on" out
    of a shortcut has to ask the index first. Pinned against git 2.50.1,
    where ``git switch -c <new>`` is the one line that survives an
    unresolved index, because it writes a ref and nothing else.

    Args:
        state (IndexState): the index as read, entries and stages.
    """
    if not state.conflicts:
        return
    raise ResolveIndexError([decode_text(path) for path in state.conflicts])
