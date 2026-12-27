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
from collections.abc import Container, Mapping, Sequence
from dataclasses import dataclass, replace
from stat import S_IFMT, S_IFREG, S_IXUSR

from dulwich.diff_tree import _similarity_score
from dulwich.index import ConflictedIndexEntry, IndexEntry
from dulwich.object_store import BaseObjectStore
from dulwich.objects import Blob, ObjectID
from dulwich.objectspec import parse_commit
from dulwich.repo import BaseRepo

from mirage.commands.builtin.utils.links import mount_view
from mirage.commands.cli.builtin.git.add import entry_mode
from mirage.commands.cli.builtin.git.constants import (
    GITLINK,
    HEAD_REF,
    IGNORE_ALL,
    IGNORE_DIRTY,
    IGNORE_NONE,
    IGNORE_UNTRACKED,
    SYMLINK,
)
from mirage.commands.cli.builtin.git.embedded import (
    embedded_head,
    embedded_location,
)
from mirage.commands.cli.builtin.git.errors import (
    GitError,
    UnhashableFileError,
)
from mirage.commands.cli.builtin.git.index_file import (
    assumed,
    intent_to_add,
    read_index,
    still_stats,
    unchanged,
    with_fingerprint,
)
from mirage.commands.cli.builtin.git.io import entry_bytes, lstat
from mirage.commands.cli.builtin.git.objects import VfsObjectStore
from mirage.commands.cli.builtin.git.pathspec import decoded, visible_entries
from mirage.commands.cli.builtin.git.repo import open_repo
from mirage.commands.cli.builtin.git.rows import entry_path
from mirage.commands.cli.builtin.git.seen import shown_entries
from mirage.commands.cli.builtin.git.tree import Tree, TreeEntry, tree_entries
from mirage.commands.cli.builtin.git.types import (
    IndexState,
    PathPattern,
    RepoLocation,
    StatusEntry,
    WorkTree,
)
from mirage.commands.cli.builtin.git.worktree import (
    UNTRACKED_NO,
    UNTRACKED_NORMAL,
    scan,
)
from mirage.commands.spec.flag_view import FlagView
from mirage.errors.constants import MISS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import FileStat, FileType, PathSpec
from mirage.view.types import MountView
from mirage.workspace.files import Files, reader_of

logger = logging.getLogger(__name__)

UNCHANGED = " "
# What git diff adds to the commit of a gitlink whose repository has
# changes of its own.
DIRTY = "-dirty"
MODIFIED = "M"
ADDED = "A"
DELETED = "D"
TYPE_CHANGED = "T"
RENAMED = "R"
UNTRACKED = "?"
IGNORED = "!"
# git's own two rename knobs: a pair counts as a rename at 60% shared
# content, and the search is abandoned entirely once the add-by-delete
# matrix would exceed 200 by 200. Matching both is what makes mirage
# give up exactly where git gives up rather than answer differently.
RENAME_THRESHOLD = 60
MAX_RENAME_FILES = 200

# git spells an unmerged path by which of the three index stages it kept,
# keyed here as (ancestor, ours, theirs). The pair is the porcelain XY,
# and the long format's label follows from it.
CONFLICT_CODES = {
    (True, True, True): "UU",
    (True, True, False): "UD",
    (True, False, True): "DU",
    (True, False, False): "DD",
    (False, True, True): "AA",
    (False, True, False): "AU",
    (False, False, True): "UA",
}

# One verdict of either column: its letter, the path it was renamed from, and
# how similar the two are (0 when it is no rename).
StagedRow = tuple[str, str | None, int]


def head_entries(repo: BaseRepo) -> Tree | None:
    """Every path HEAD's tree holds, with its mode and blob id.

    None rather than an empty mapping when HEAD resolves to nothing: a
    repository before its first commit is a different thing from one
    whose commit is empty, and git says so ("No commits yet").

    Resolved through dulwich's own committish parser so a HEAD detached
    onto a tag peels to the commit it names, rather than being read as a
    tree it does not have.

    Synchronous, and called on a worker thread: reading a tree pulls
    objects, and this store fetches them through the dispatcher.

    Args:
        repo (BaseRepo): the opened repository.
    """
    try:
        commit = parse_commit(repo, HEAD_REF)
    except KeyError:
        return None
    return tree_entries(repo, commit.tree)


def _exact_renames(
    adds: list[str],
    deletes: list[str],
    shas: dict[str, bytes],
    kinds: dict[str, int],
) -> list[tuple[str, str]]:
    """Pair an add with a delete holding byte-identical content.

    Costs a dictionary rather than a read, so it runs first and takes
    every pair it can before anything is fetched. Keyed by kind as well
    as content, because a symlink and a regular file that happen to
    share bytes are not a rename of each other, while a moved symlink
    is exactly one.

    Args:
        adds (list[str]): paths the index has and HEAD does not.
        deletes (list[str]): paths HEAD has and the index does not.
        shas (dict[str, bytes]): blob id of each, on whichever side it
            exists.
        kinds (dict[str, int]): the file-type bits of each.
    """
    sources: dict[tuple[int, bytes], str] = {}
    for path in deletes:
        sources.setdefault((kinds[path], shas[path]), path)
    taken: set[str] = set()
    pairs = []
    for path in adds:
        origin = sources.get((kinds[path], shas[path]))
        if origin is not None and origin not in taken:
            taken.add(origin)
            pairs.append((path, origin))
    return pairs


def _content_renames(
    store: BaseObjectStore,
    adds: list[str],
    deletes: list[str],
    shas: dict[str, bytes],
    threshold: int = RENAME_THRESHOLD,
) -> list[tuple[str, str, int]]:
    """Pair the rest by how much content they still have in common.

    This is what makes a move that also edited the file read as one
    rename instead of an add beside a delete. It costs a read of both
    sides of every candidate pair, which is why git bounds the matrix
    and stops trying rather than slow down on a large rewrite; the same
    bound is kept here so the answer agrees with git's on the trees
    where git gives up.

    Args:
        store (BaseObjectStore): the object database, read for blobs.
        adds (list[str]): unpaired paths the index has and HEAD does not.
        deletes (list[str]): unpaired paths HEAD has and the index does
            not.
        shas (dict[str, bytes]): blob id of each.
    """
    if (
        not adds
        or not deletes
        or len(adds) * len(deletes) > MAX_RENAME_FILES**2
    ):
        return []
    cache: dict[ObjectID, dict[int, int]] = {}
    candidates = []
    for old in deletes:
        source = store[ObjectID(shas[old])]
        for new in adds:
            score = _similarity_score(
                source, store[ObjectID(shas[new])], cache
            )
            if score >= threshold:
                # Negative score so the strongest pair sorts first while
                # paths still tie-break in ascending order, which is what
                # makes two equally similar candidates resolve the same
                # way on every run.
                candidates.append((-score, new, old))
    candidates.sort()
    taken_new: set[str] = set()
    taken_old: set[str] = set()
    pairs = []
    for score, new, old in candidates:
        if new in taken_new or old in taken_old:
            continue
        taken_new.add(new)
        taken_old.add(old)
        pairs.append((new, old, -score))
    return pairs


def pair_renames(
    store: BaseObjectStore,
    staged: dict[str, str],
    shas: dict[str, bytes],
    kinds: dict[str, int],
    threshold: int = RENAME_THRESHOLD,
) -> dict[str, StagedRow]:
    """Fold an add and a delete of the same file into one rename.

    Two passes, git's own order: identical content first, then what is
    merely similar enough. Both pair within one kind, and only the
    second is limited to regular files: a moved symlink is a rename git
    reports as one, but scoring a link against a file would pair two
    unrelated things by the bytes of a path. Each rename carries its
    similarity, 100 for identical content.

    Args:
        store (BaseObjectStore): the object database, read for blobs.
        staged (dict[str, str]): path to its one-letter staged status.
        shas (dict[str, bytes]): blob id on whichever side exists, for
            the added and deleted paths only.
        kinds (dict[str, int]): the file-type bits of each.
    """
    adds = sorted(
        path
        for path, letter in staged.items()
        if letter == ADDED and path in kinds
    )
    deletes = sorted(
        path
        for path, letter in staged.items()
        if letter == DELETED and path in kinds
    )
    pairs = [
        (new, old, 100)
        for new, old in _exact_renames(adds, deletes, shas, kinds)
    ]
    matched_new = {new for new, _old, _score in pairs}
    matched_old = {old for _new, old, _score in pairs}
    scored = [
        [p for p in side if kinds[p] == S_IFREG]
        for side in (
            [p for p in adds if p not in matched_new],
            [p for p in deletes if p not in matched_old],
        )
    ]
    pairs.extend(
        _content_renames(store, scored[0], scored[1], shas, threshold)
    )
    paired = {new: (RENAMED, old, score) for new, old, score in pairs}
    consumed = {old for _new, old, _score in pairs}
    return {
        path: paired.get(path, (letter, None, 0))
        for path, letter in staged.items()
        if path not in consumed
    }


def staged_letters(
    head: Tree | None,
    entries: dict[bytes, IndexEntry],
    conflicts: set[bytes],
) -> tuple[dict[str, str], dict[str, bytes], dict[str, int]]:
    """Compare HEAD's tree with the index: what a commit would record,
    before an add and a delete pair into a rename.

    Conflicted paths are excluded rather than compared. An unmerged path
    holds no ordinary index entry, so comparing it against HEAD's tree
    would find the path on one side only and call it deleted, which is
    the opposite of what is happening to it. A path ``add -N`` put there
    is no part of a commit, so it reads as one the index does not hold.

    Args:
        head (dict | None): HEAD's tree, or None before the first commit.
        entries (dict[bytes, IndexEntry]): the index.
        conflicts (set[bytes]): paths left unmerged.

    Returns:
        tuple: each changed path's letter, then the blob id and the
            file-type bits of each added and deleted path, which is what
            ``pair_renames`` takes.
    """
    tree = head or {}
    entries = {
        path: entry
        for path, entry in entries.items()
        if not intent_to_add(entry)
    }
    staged: dict[str, str] = {}
    shas: dict[str, bytes] = {}
    kinds: dict[str, int] = {}
    for path, entry in entries.items():
        name = decode_text(path)
        recorded = tree.get(path)
        if recorded is None:
            staged[name] = ADDED
            shas[name] = entry.sha
            kinds[name] = S_IFMT(entry.mode)
        elif S_IFMT(recorded[0]) != S_IFMT(entry.mode):
            # A file, a link and a gitlink are kinds of entry; the
            # executable bit is not one.
            staged[name] = TYPE_CHANGED
        elif recorded[1] != entry.sha or recorded[0] != entry.mode:
            staged[name] = MODIFIED
    for path, (mode, sha) in tree.items():
        if path not in entries and path not in conflicts:
            name = decode_text(path)
            staged[name] = DELETED
            shas[name] = sha
            kinds[name] = S_IFMT(mode)
    return staged, shas, kinds


def conflict_codes(
    conflicts: dict[bytes, ConflictedIndexEntry],
) -> dict[str, str]:
    """The two-letter code for each unmerged path.

    Args:
        conflicts (dict[bytes, ConflictedIndexEntry]): unmerged entries.
    """
    codes: dict[str, str] = {}
    for path, entry in conflicts.items():
        name = decode_text(path)
        stages = (
            entry.ancestor is not None,
            entry.this is not None,
            entry.other is not None,
        )
        codes[name] = CONFLICT_CODES.get(stages, "UU")
    return codes


def _mode_differs(entry: IndexEntry, info: FileStat) -> bool:
    """Whether the executable bit moved since the path was staged.

    git tracks exactly one permission bit and only the owner's copy of
    it: ``chmod 744`` is a modification and ``chmod 645`` is not, pinned
    against git 2.47. Nothing is claimed when the mount reports no mode
    at all, which is most of them; a backend that has no permissions to
    report would otherwise make every executable file look changed.

    Args:
        entry (IndexEntry): what the index staged for the path.
        info (FileStat): what the mount says about it now.
    """
    if info.mode is None or S_IFMT(entry.mode) != S_IFREG:
        return False
    return bool(entry.mode & S_IXUSR) != bool(info.mode & S_IXUSR)


async def _current(
    vfs: Files, where: PathSpec, info: FileStat, mounts: MountView | None
) -> FileStat | None:
    """The row a kept fingerprint is judged by: the walk's own where the
    mount keeps no listings, since the backend answered it; the backend's
    own stat where it does, since a kept listing may be older than the
    file. None when the backend has none or refuses it.

    Args:
        vfs (Files): the session's files.
        where (PathSpec): absolute virtual path of the file.
        info (FileStat): what the walk found there.
        mounts (MountView | None): the session's mount boundaries.
    """
    if (
        mounts is None
        or mounts.keeps_listings is None
        or not mounts.keeps_listings(where.virtual)
    ):
        return info
    try:
        return await lstat(vfs, where, fresh=True)
    except PermissionError as exc:
        logger.debug("git: no fresh stat of %s: %s", where.virtual, exc)
        return None


def _sized_apart(entry: IndexEntry, info: FileStat) -> bool:
    """Whether a stated size settles the file as changed.

    Args:
        entry (IndexEntry): what the index staged for it.
        info (FileStat): what the mount says about it.
    """
    return (
        info.size is not None and bool(entry.size) and info.size != entry.size
    )


async def _differs(
    vfs: Files,
    worktree: PathSpec,
    path: str,
    entry: IndexEntry,
    info: FileStat,
    mounts: MountView | None,
) -> bool:
    """Whether a working-tree file differs from what the index staged.

    A size the mount already reported settles most of it for free, since
    an edit that keeps the byte count is the exception. When the sizes
    agree, the fingerprint the entry kept settles it if the mount still
    stats the same one: git skips the read the same way, trusting the
    stat data it cached. A mount that keeps listings may have answered
    the walk from one as old as the listing, so its stat is asked again
    of the backend first. Otherwise the file is read and hashed, because
    that is the only thing that actually answers the question.

    A recorded size of zero is read as "not stated" rather than "empty",
    because that is what mirage writes for an entry it restored from a
    tree without reading the blob. Trusting it would report every
    tracked file as modified the moment anything was unstaged, which is
    exactly what it did. Nothing is lost: a genuinely empty file falls
    through to the hash and compares equal there.

    Args:
        vfs (Files): the session's files.
        worktree (PathSpec): absolute virtual path of the working tree root.
        path (str): repository-relative path.
        entry (IndexEntry): what the index staged for it.
        info (FileStat): what the mount says about it now.
        mounts (MountView | None): the session's mount boundaries.
    """
    if _mode_differs(entry, info) or _sized_apart(entry, info):
        return True
    where = worktree.join(path)
    if unchanged(entry, info):
        current = await _current(vfs, where, info, mounts)
        if current is not None and (
            _mode_differs(entry, current) or _sized_apart(entry, current)
        ):
            return True
        if current is not None and unchanged(entry, current):
            return False
    try:
        data = await entry_bytes(vfs, where, info)
    except MISS_ERRORS:
        return True
    except PermissionError:
        # git counts a file it cannot read as changed; a command that
        # needs its bytes then refuses it (UnhashableFileError).
        return True
    return Blob.from_string(data).id != entry.sha


@dataclass(frozen=True, slots=True)
class EmbeddedChange:
    """What changed in the repository a gitlink records, and the commit
    it has out.

    Args:
        note (str): the long format's words for it: ``new commits,
            modified content``.
        head (str): the embedded repository's HEAD, the recorded commit on
            an unborn branch.
    """

    note: str
    head: str


def ignored_submodules(fl: FlagView, default: str) -> str:
    """What ``--ignore-submodules`` leaves out, all of it for a bare one.

    Args:
        fl (FlagView): parsed flags.
        default (str): the answer without the option.

    Raises:
        GitError: a value git gives no meaning.
    """
    spelled = fl.occurrences("ignore_submodules")
    if not spelled:
        return default
    _, value = spelled[-1]
    when = value if isinstance(value, str) else IGNORE_ALL
    if when not in (IGNORE_NONE, IGNORE_UNTRACKED, IGNORE_DIRTY, IGNORE_ALL):
        raise GitError(f"bad --ignore-submodules argument: {when}")
    return when


def submodule_paths(
    before: Mapping[bytes, TreeEntry],
    after: Mapping[bytes, TreeEntry],
) -> set[bytes]:
    """The paths that are a submodule wherever two sides hold them.

    One that is a file on the other side changed its type, which is no
    change of the submodule's own: ``--ignore-submodules`` keeps it
    (git 2.50.1).

    Args:
        before (Mapping[bytes, TreeEntry]): path to (mode, id).
        after (Mapping[bytes, TreeEntry]): path to (mode, id).
    """
    return {
        path
        for path in {*before, *after}
        if all(
            side[path][0] == GITLINK
            for side in (before, after)
            if path in side
        )
    }


async def embedded_change(
    vfs: Files, worktree: PathSpec, name: str, recorded: bytes, ignored: str
) -> EmbeddedChange | None:
    """What changed in the repository a gitlink records, as git's long
    format names it: commits past the recorded one, then modified and
    untracked content. None when nothing did, or no repository is there.

    Args:
        vfs (Files): the session's files.
        worktree (PathSpec): the outer working tree's root.
        name (str): the gitlink's repository-relative path.
        recorded (bytes): the commit the index records.
        ignored (str): what ``--ignore-submodules`` leaves out.
    """
    location = await embedded_location(vfs, worktree.join(name))
    if location is None:
        return None
    # On an unborn branch it has no commit to differ by (git 2.50.1).
    head = await embedded_head(vfs, location) or recorded.decode()
    moved = [] if head == recorded.decode() else ["new commits"]
    if ignored == IGNORE_DIRTY:
        return EmbeddedChange(", ".join(moved), head) if moved else None
    # Only what the session sees counts, and a repository nested in this
    # one reports its content as git's recursive status does.
    every, _, _ = await collect(
        vfs,
        await open_repo(vfs, location),
        location,
        UNTRACKED_NO if ignored == IGNORE_UNTRACKED else UNTRACKED_NORMAL,
        embedded={},
        ignored=ignored,
        renames=False,
    )
    rows = [r for r in every if reader_of(vfs).visible(r.path)]

    notes = [
        *moved,
        *(
            ["modified content"]
            if any(
                r.index_status != IGNORED and not _untracked(r) for r in rows
            )
            else []
        ),
        *(
            ["untracked content"]
            if any(
                _untracked(r) or "untracked content" in (r.embedded or "")
                for r in rows
            )
            else []
        ),
    ]
    return EmbeddedChange(", ".join(notes), head) if notes else None


async def work_changes(
    vfs: Files,
    worktree: PathSpec,
    entries: dict[bytes, IndexEntry],
    found: WorkTree,
    embedded: dict[str, EmbeddedChange] | None = None,
    ignored: str = IGNORE_NONE,
    refreshed: dict[bytes, IndexEntry] | None = None,
) -> dict[str, str]:
    """Compare the index with the working tree: what is not staged yet.

    A 160000 entry records another repository's HEAD, and what stands at
    the name is a directory. With ``embedded``, a gitlink whose
    repository is there reads modified when that repository moved past
    the recorded commit or has changes of its own, as git's status says,
    and what changed is kept there; without it, or with no repository
    there (a submodule never checked out), a gitlink reads unchanged,
    which keeps a branch switch from being refused over a file that was
    never missing.

    An entry git takes as it is (``assumed``) reads unchanged, whatever
    stands there. One ``add -N`` made reads added while anything stands
    there, a repository of its own too, whose HEAD is all a diff shows.

    With ``refreshed``, a file that had to be read and matched its entry
    gets an entry keeping its fingerprint there, as git refreshes a stat
    it had to look behind; a caller that writes the index keeps them, so
    the next comparison skips the read.

    Args:
        vfs (Files): the session's files.
        worktree (PathSpec): absolute virtual path of the working tree root.
        entries (dict[bytes, IndexEntry]): the index.
        found (WorkTree): what the walk of the working tree found.
        embedded (dict[str, EmbeddedChange] | None): where to keep what
            changed in each gitlink's repository; None reads gitlinks
            unchanged.
        ignored (str): what ``--ignore-submodules`` leaves out; for all
            of it no gitlink's repository is read.
        refreshed (dict[bytes, IndexEntry] | None): where to keep the
            entries of files read and found unchanged; None keeps none.
    """
    changes: dict[str, str] = {}
    mounts = mount_view(vfs)
    for path, entry in entries.items():
        if assumed(entry):
            continue
        name = decode_text(path)
        if intent_to_add(entry):
            linked = entry.mode == GITLINK
            if linked and ignored == IGNORE_ALL:
                continue
            there = name in found.files or (
                linked and await lstat(vfs, worktree.join(name)) is not None
            )
            changes[name] = ADDED if there else DELETED
            if linked and embedded is not None and name in found.repos:
                change = await embedded_change(
                    vfs, worktree, name, entry.sha, IGNORE_DIRTY
                )
                if change is not None:
                    embedded[name] = replace(change, note="")
            continue
        if entry.mode == GITLINK:
            if embedded is None or ignored == IGNORE_ALL:
                continue
            if name in found.files:
                changes[name] = TYPE_CHANGED
            if name not in found.repos:
                continue
            change = await embedded_change(
                vfs, worktree, name, entry.sha, ignored
            )
            if change is not None:
                changes[name] = MODIFIED
                embedded[name] = change
            continue
        if name not in found.files:
            changes[name] = DELETED
        elif (found.files[name].type is FileType.SYMLINK) != (
            S_IFMT(entry.mode) == SYMLINK
        ):
            # A symlink and a file holding its target text hash alike.
            changes[name] = TYPE_CHANGED
        elif await _differs(
            vfs, worktree, name, entry, found.files[name], mounts
        ):
            changes[name] = MODIFIED
        elif (
            refreshed is not None
            and found.files[name].fingerprint
            and not unchanged(entry, found.files[name])
        ):
            # Kept only when the backend still gives the walk's fingerprint
            # once the bytes are read, so it describes the bytes hashed.
            after = await still_stats(
                vfs, worktree.join(name), found.files[name], mounts
            )
            if after is not None:
                refreshed[path] = with_fingerprint(entry, after)
    return changes


def gitlinks(state: IndexState) -> frozenset[str]:
    """The submodules the index holds.

    Args:
        state (IndexState): the index as read.
    """
    return frozenset(
        decode_text(path)
        for path, entry in state.entries.items()
        if entry.mode == GITLINK
    )


def staged_entries(state: IndexState) -> Tree:
    """What a commit would record, path to (mode, id): the index without
    its conflict stages and what ``add -N`` put there.

    Args:
        state (IndexState): the index as read.
    """
    return {
        path: (entry.mode, entry.sha)
        for path, entry in state.entries.items()
        if not intent_to_add(entry)
    }


def index_entries(state: IndexState, work: Container[bytes] = ()) -> Tree:
    """The index as the side the work tree is compared with.

    An ``add -N`` entry stands for nothing there, so its file reads as
    added. With the file gone git shows the entry itself, an empty blob,
    as deleted (git 2.50.1).

    Args:
        state (IndexState): the index as read.
        work (Container[bytes]): the paths the work tree holds, none for
            the index alone.
    """
    return {
        path: (entry.mode, entry.sha)
        for path, entry in state.entries.items()
        if path not in work or assumed(entry) or not intent_to_add(entry)
    }


async def _hashed(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    name: str,
    info: FileStat,
) -> TreeEntry:
    """A working-tree file as an entry, its blob held in the store for this
    invocation only, as git writes nothing to compare one.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        name (str): repository-relative path.
        info (FileStat): what the walk found there.

    Raises:
        UnhashableFileError: the file cannot be read.
    """
    try:
        data = await entry_bytes(vfs, location.worktree.join(name), info)
    except PermissionError as exc:
        raise UnhashableFileError(
            name, fs_strerror(exc) or "Permission denied"
        ) from exc
    blob = Blob.from_string(data)
    store = repo.object_store
    assert isinstance(store, VfsObjectStore)
    store.hold(blob)
    return entry_mode(info), blob.id


async def work_entries(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    state: IndexState,
    patterns: Sequence[PathPattern] = (),
    ignored: str = IGNORE_UNTRACKED,
) -> Tree:
    """The working tree as entries, for the side ``git diff`` compares.

    The index stands for every file the walk found unchanged; a modified
    file is hashed. Untracked files are not part of it. A path the index
    holds only as conflict stages is the file standing there, if any: what
    a revision is compared with, while the index side leaves it out (git
    shows a combined diff there, which is not offered).

    The sides are noted as ``shown_entries`` notes a tree's, so a blob
    an allowed file holds reads there whatever else stores those bytes.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository, whose store holds the
            hashed blobs.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index as read.
        patterns (Sequence[PathPattern]): the pathspecs the walk is
            narrowed to; an entry it did not go to reads as gone, for the
            caller to drop. None of them walks the whole tree.
        ignored (str): what ``--ignore-submodules`` leaves out, untracked
            files in one by default (git 2.50.1).
    """
    tracked = {
        decode_text(path)
        for path in (set(state.entries) | set(state.conflicts))
    }
    found = await scan(
        vfs,
        location,
        tracked,
        UNTRACKED_NO,
        patterns=patterns,
        gitlinks=gitlinks(state),
        closed=ignored == IGNORE_ALL,
    )
    embedded: dict[str, EmbeddedChange] = {}
    changes = await work_changes(
        vfs, location.worktree, state.entries, found, embedded, ignored
    )
    entries = index_entries(state)
    for path in [*state.entries, *state.conflicts]:
        name = decode_text(path)
        # A gitlink reads as the commit its repository has out, marked
        # dirty when that repository has changes of its own, as git diff
        # shows it.
        moved = embedded.get(name)
        if moved is not None:
            dirty = DIRTY if "content" in moved.note else ""
            entries[path] = (GITLINK, encode_text(f"{moved.head}{dirty}"))
            continue
        info = found.files.get(name)
        if path in state.conflicts:
            code = None if info is None else MODIFIED
        else:
            code = changes.get(name)
        if code is None:
            continue
        if info is None:
            # An added folder that holds no commit stays as the index has it.
            if code != ADDED:
                entries.pop(path, None)
            continue
        entries[path] = await _hashed(vfs, repo, location, name, info)
    return shown_entries(repo, entries)


async def _work_ends(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    state: IndexState,
    found: WorkTree,
    unstaged: dict[str, str],
) -> dict[str, tuple[int, bytes]]:
    """The file-type bits and blob id of each path the work tree added and
    each it lost, which a rename there pairs by. None unless it did both,
    which takes an ``add -N``: any other new file is untracked. A gitlink
    pairs with nothing, since what ``add -N`` records is no commit, nor does
    a file that cannot be read.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index as read.
        found (WorkTree): what the walk of the working tree found.
        unstaged (dict[str, str]): what the work tree changed.
    """
    ends: dict[str, tuple[int, bytes]] = {}
    if not {ADDED, DELETED} <= set(unstaged.values()):
        return ends
    for name, letter in unstaged.items():
        entry = state.entries[encode_text(name)]
        mode, sha = entry.mode, bytes(entry.sha)
        if letter == ADDED and name in found.files:
            try:
                mode, sha = await _hashed(
                    vfs, repo, location, name, found.files[name]
                )
            except UnhashableFileError as exc:
                logger.debug("git: %s is paired with nothing: %s", name, exc)
                continue
        if mode != GITLINK:
            ends[name] = S_IFMT(mode), sha
    return ends


def merge(
    staged: dict[str, StagedRow],
    unstaged: dict[str, StagedRow],
    conflicts: dict[str, str],
    untracked: list[str],
) -> list[StatusEntry]:
    """Assemble one row per path from the three comparisons.

    A path can appear in both the staged and unstaged mappings, and that
    is the point of carrying two columns: it is one row reading ``MM``,
    not two rows.

    Sorting is per group, not overall, which is git's own order:
    everything tracked sorts together (an unmerged path among the rest,
    verified against git 2.47), and untracked paths follow as their own
    sorted block however they collate against the tracked ones.

    Args:
        staged (dict[str, StagedRow]): HEAD against the index.
        unstaged (dict[str, StagedRow]): the index against the working
            tree.
        conflicts (dict[str, str]): unmerged paths and their codes.
        untracked (list[str]): paths the working tree holds and the
            index does not.
    """
    rows: list[StatusEntry] = []
    for path in sorted(set(staged) | set(unstaged) | set(conflicts)):
        code = conflicts.get(path)
        if code is not None:
            rows.append(StatusEntry(path, code[0], code[1], unmerged=True))
            continue
        letter, origin, _ = staged.get(path, (UNCHANGED, None, 0))
        tree, moved, _ = unstaged.get(path, (UNCHANGED, None, 0))
        rows.append(StatusEntry(path, letter, tree, origin or moved))
    for path in sorted(untracked):
        rows.append(StatusEntry(path, UNTRACKED, UNTRACKED))
    return rows


@dataclass(frozen=True, slots=True)
class StatusRow:
    """One path's status before renames pair, as the row ``status``
    hands over.

    An added and a deleted path stay two rows, so a hide drops either
    alone and the renderer pairs only the renames the session sees.

    Args:
        path (PathSpec): where it sits in the session's tree.
        name (str): Git's repository-relative name; a collapsed
            untracked directory ends in ``/``.
        index_status (str): HEAD against the index, ``?`` untracked and
            ``!`` ignored.
        tree_status (str): the index against the working tree.
        end (tuple[int, bytes] | None): the file-type bits and blob id
            of a staged add or delete, which a rename pairs by.
        unmerged (bool): whether the two letters are a conflict code.
        embedded (str | None): what changed in the repository a gitlink
            records, as ``EmbeddedChange.note``.
        tree_end (tuple[int, bytes] | None): ``end`` for the working
            tree's own add or delete.
    """

    path: PathSpec
    name: str
    index_status: str
    tree_status: str
    end: tuple[int, bytes] | None = None
    unmerged: bool = False
    embedded: str | None = None
    tree_end: tuple[int, bytes] | None = None


def _untracked(row: StatusRow) -> bool:
    """Whether a row of an embedded repository's status is untracked
    content: an untracked path, or a gitlink of its own whose repository
    has only that.

    Args:
        row (StatusRow): the row.
    """
    return row.index_status == UNTRACKED or row.embedded == "untracked content"


def assembled(
    store: BaseObjectStore,
    shown: list[StatusRow],
    threshold: int | None = RENAME_THRESHOLD,
) -> list[StatusEntry]:
    """The status entries the rows a session sees make, renames paired.

    Synchronous, for a worker thread: scoring a rename reads blobs.

    Args:
        store (BaseObjectStore): the object database, read for blobs.
        shown (list[StatusRow]): the rows the command boundary kept.
        threshold (int | None): the similarity a rename needs, None to
            pair none.
    """
    staged: dict[str, str] = {}
    unstaged: dict[str, str] = {}
    conflicts: dict[str, str] = {}
    untracked: list[str] = []
    ignored: list[str] = []
    for row in shown:
        if row.index_status == UNTRACKED:
            untracked.append(row.name)
        elif row.index_status == IGNORED:
            ignored.append(row.name)
        elif row.unmerged:
            conflicts[row.name] = row.index_status + row.tree_status
        else:
            if row.index_status != UNCHANGED:
                staged[row.name] = row.index_status
            if row.tree_status != UNCHANGED:
                unstaged[row.name] = row.tree_status

    def paired(
        letters: dict[str, str], ends: dict[str, tuple[int, bytes]]
    ) -> dict[str, StagedRow]:
        if threshold is None:
            return {path: (code, None, 0) for path, code in letters.items()}
        shas = {path: sha for path, (_, sha) in ends.items()}
        kinds = {path: kind for path, (kind, _) in ends.items()}
        return pair_renames(store, letters, shas, kinds, threshold)

    notes = {row.name: row.embedded for row in shown if row.embedded}
    rows = [
        replace(row, embedded=notes[row.path]) if row.path in notes else row
        for row in merge(
            paired(staged, {row.name: row.end for row in shown if row.end}),
            paired(
                unstaged,
                {row.name: row.tree_end for row in shown if row.tree_end},
            ),
            conflicts,
            untracked,
        )
    ]
    rows.extend(
        StatusEntry(path, IGNORED, IGNORED) for path in sorted(ignored)
    )
    return rows


async def collect(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    mode: str,
    show_ignored: bool = False,
    patterns: Sequence[PathPattern] = (),
    embedded: dict[str, EmbeddedChange] | None = None,
    ignored: str = IGNORE_NONE,
    state: IndexState | None = None,
    renames: bool = True,
) -> tuple[list[StatusRow], IndexState, bool]:
    """Everything ``status`` reports, in one pass over the three sources.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        mode (str): which untracked files to report.
        show_ignored (bool): whether to report ignored files too.
        patterns (Sequence[PathPattern]): the pathspecs the walk is
            narrowed to, a tracked file it did not go to reading as gone,
            for the caller to drop. None of them walks it all.
        embedded (dict[str, EmbeddedChange] | None): where to keep what
            changed in each gitlink's repository, which the rows name;
            None reads gitlinks unchanged.
        ignored (str): what ``--ignore-submodules`` leaves out. Without
            the option, untracked files that are not reported are not in a
            gitlink's repository either (git 2.47.3).
        state (IndexState | None): the index, None to read the file.
        renames (bool): whether to read each new file where one is gone, so
            that ``assembled`` can pair the two.
    """
    state = state or await read_index(vfs, location.gitdir)
    # HEAD's tree is read on a worker thread: it fetches objects through a
    # store that goes over the dispatcher, which a blocking read on the
    # loop that has to serve it would never get.
    head = await asyncio.to_thread(head_entries, repo)
    staged, shas, kinds = staged_letters(
        head, state.entries, set(state.conflicts)
    )
    # The walk collapses a directory holding nothing tracked into
    # ``dir/``, and which directories those are is the session's view of
    # the index: one whose only tracked file is hidden reads as
    # untracked, as it would in a checkout of what the session sees.
    tracked = decoded(visible_entries(location, state.entries))
    tracked |= decoded(visible_entries(location, state.conflicts))
    found = await scan(
        vfs,
        location,
        tracked,
        mode,
        show_ignored,
        patterns,
        gitlinks=gitlinks(state),
        closed=ignored == IGNORE_ALL,
    )
    unstaged = await work_changes(
        vfs,
        location.worktree,
        state.entries,
        found,
        embedded,
        ignored,
    )
    if ignored == IGNORE_ALL:
        for raw in submodule_paths(head or {}, staged_entries(state)):
            staged.pop(decode_text(raw), None)
    conflicts = conflict_codes(state.conflicts)
    ends: dict[str, tuple[int, bytes]] = {}
    if renames:
        ends = await _work_ends(vfs, repo, location, state, found, unstaged)

    # The verdicts name a path as text with its undecodable bytes
    # replaced; a row names the path itself, which is what a hide is
    # written against.
    originals = {
        decode_text(raw): raw
        for raw in (*state.entries, *state.conflicts, *(head or {}))
    }

    def path(name: str) -> PathSpec:
        raw = originals.get(name)
        if raw is not None:
            return entry_path(location, raw)
        return location.worktree.join(name.rstrip("/"))

    rows = [
        StatusRow(path(name), name, code[0], code[1], unmerged=True)
        for name, code in conflicts.items()
    ]
    rows.extend(
        StatusRow(
            path(name),
            name,
            staged.get(name, UNCHANGED),
            unstaged.get(name, UNCHANGED),
            (kinds[name], shas[name]) if name in shas else None,
            embedded=(
                embedded[name].note
                if embedded is not None and name in embedded
                else None
            ),
            tree_end=ends.get(name),
        )
        for name in sorted(set(staged) | set(unstaged))
    )
    rows.extend(
        StatusRow(path(name), name, UNTRACKED, UNTRACKED)
        for name in found.untracked
    )
    rows.extend(
        StatusRow(path(name), name, IGNORED, IGNORED) for name in found.ignored
    )
    return rows, state, head is None
