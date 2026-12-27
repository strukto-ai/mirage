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
import posixpath
from collections.abc import Sequence
from dataclasses import replace
from functools import partial

from dulwich.index import IndexEntry
from dulwich.objects import Commit, ObjectID
from dulwich.refs import Ref
from dulwich.repo import BaseRepo

from mirage.commands.cli.builtin.git.branch import (
    branch_upstream,
    head_commit,
    refuse_ambiguous,
    remote_branch,
    set_up_tracking,
    track_mode,
)
from mirage.commands.cli.builtin.git.changes import (
    ADDED,
    DELETED,
    MODIFIED,
    head_entries,
    work_changes,
)
from mirage.commands.cli.builtin.git.constants import GITLINK, HEAD
from mirage.commands.cli.builtin.git.errors import (
    BadStartPointError,
    BranchExistsError,
    CheckoutConflictError,
    DetachPathError,
    DetachWithCreateError,
    GitError,
    InvalidBranchNameError,
    InvalidPathError,
    InvalidReferenceError,
    PathsWithBranchError,
    RefLockError,
    RefReadOnlyError,
    UnknownPathspecError,
    UnresolvableSourceError,
)
from mirage.commands.cli.builtin.git.format import oneline
from mirage.commands.cli.builtin.git.index_file import (
    assumed,
    read_index,
    refuse_unresolved,
    with_fingerprint,
    write_index,
)
from mirage.commands.cli.builtin.git.io import (
    LeadingDirs,
    blocking_ancestor,
    drop_gitlink,
    keep_gitlink,
    lstat,
    refuse_replaced_mounts,
    remove_empty_parents,
    remove_file,
    remove_tree,
    restore_entry,
    uncreatable,
)
from mirage.commands.cli.builtin.git.objects import abbrev_for
from mirage.commands.cli.builtin.git.pathspec import (
    decoded,
    matched,
    pathspec_patterns,
    under,
    visible_entries,
    wildcard,
)
from mirage.commands.cli.builtin.git.reflog import (
    IDENTITY,
    ZERO,
    append,
    logged,
    record,
)
from mirage.commands.cli.builtin.git.reflog import entry as log_entry
from mirage.commands.cli.builtin.git.refs import (
    BRANCH_PREFIX,
    blocking_ref,
    detach_head,
    read_head,
    set_head,
    valid_branch_name,
    write_ref,
)
from mirage.commands.cli.builtin.git.render import (
    quote_path,
    tracking_lines,
)
from mirage.commands.cli.builtin.git.repo import (
    Abbreviator,
    Repo,
    config_bool,
    open_repo,
    read_blob_bytes,
    short_id,
)
from mirage.commands.cli.builtin.git.reset import restored
from mirage.commands.cli.builtin.git.restore import restore_paths, source_tree
from mirage.commands.cli.builtin.git.revparse import (
    note_ambiguity,
    refs_named,
    resolve_commit,
)
from mirage.commands.cli.builtin.git.session import index_locked, opened
from mirage.commands.cli.builtin.git.tree import (
    Tree,
    commit_entries,
    valid_path,
)
from mirage.commands.cli.builtin.git.types import (
    HeadRef,
    RepoLocation,
    Track,
    WorkTree,
)
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    require_vfs,
    split_marked,
    start_point,
)
from mirage.commands.cli.builtin.git.worktree import (
    UNTRACKED_ALL,
    UNTRACKED_NO,
    scan,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.errors.types import InvalidNameError
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import FileType, PathSpec
from mirage.utils.clock import system_now
from mirage.workspace.files import Files

# git's word-for-word warning when HEAD leaves a branch, kept verbatim.
# It is the only thing telling a caller that commits made from here
# become unreachable once HEAD moves again, and an agent that has read
# this text before should not have to read a paraphrase of it.
DETACHED_ADVICE = """You are in 'detached HEAD' state. You can look around, \
make experimental
changes and commit them, and you can discard any commits you make in this
state without impacting any branches by switching back to a branch.

If you want to create a new branch to retain commits you create, you may
do so (now or later) by using -c with the switch command. Example:

  git switch -c <new-branch-name>

Or undo this operation with:

  git switch -

Turn off this advice by setting config variable advice.detachedHead to false
"""


def _conflicts(before: Tree, after: Tree, dirty: set[str]) -> list[str]:
    """Which uncommitted changes the switch would overwrite.

    A file edited but not committed survives a branch switch when both
    branches record the same content for it: git carries the edit
    across rather than refusing, and only refuses when the target
    branch would have to write over it. Pinned against git 2.47.

    Deliberate divergence for a *staged* change to such a file: git
    carries that across too, applying its own two-way merge to the
    index, and mirage refuses instead. Refusing is the safe half of the
    trade. Getting the merge wrong loses staged work with no reflog to
    recover it from, and a refusal that names the file is something the
    caller can act on, where a silent clobber is not.

    Args:
        before (Tree): the tree HEAD records.
        after (Tree): the tree being switched to.
        dirty (set[str]): paths whose working tree or index differs from
            HEAD.
    """
    return sorted(
        path
        for path in dirty
        if before.get(encode_text(path)) != after.get(encode_text(path))
    )


def _written(before: Tree, after: Tree) -> Tree:
    """The entries a switch actually writes into the working tree.

    Every check that asks what is standing in the way has to ask about
    these rather than about the whole target tree. A path both trees
    record identically is never written, so an untracked file sitting on
    it is left exactly where it is; that file is one the index staged a
    deletion for, and git carries the staged deletion rather than
    refusing the switch over the copy left on disk. Content does not
    enter into it from the other side either: a path only the target
    records is refused even when the untracked copy already matches it
    byte for byte. Pinned against git 2.50.1.

    Args:
        before (Tree): the tree HEAD records.
        after (Tree): the tree being switched to.
    """
    return {
        path: entry
        for path, entry in after.items()
        if before.get(path) != entry
    }


def _overwritten(writing: Tree, untracked: list[str]) -> list[str]:
    """Which untracked files the entries being written would write over.

    An untracked file is in neither tree and neither index, so the
    comparison above cannot see it, and writing the target branch's blob
    over it destroys the only copy there is. git refuses and names each
    one. An ignored file is not in this list and git overwrites it
    silently, which is the same split. Pinned against git 2.50.

    Equality is not the whole test. An untracked file ``slot`` is also
    in the way of a target that records ``slot/child``, because the
    directory cannot be created without deleting it; git names the
    untracked file itself there, not the entry that needs the room.

    Args:
        writing (Tree): the entries the switch writes, from ``_written``.
        untracked (list[str]): every untracked path the walk found.
    """
    names = decoded(writing)
    return sorted(
        path
        for path in untracked
        if path in names or any(under(name, path) for name in names)
    )


def _blocked_ancestors(writing: Tree, dirty: set[str]) -> list[str]:
    """Which uncommitted paths stand where a written entry needs a directory.

    The same shape as the untracked check above, over the other set: an
    index entry at ``slot`` is in the way of a target recording
    ``slot/child``, because the directory cannot be created without
    removing the file. The exact-key comparison cannot see it, since
    ``slot`` is in neither tree.

    Deliberate divergence, and the same trade the staged case above
    makes. git allows this and discards the staged addition in silence:
    ``git switch`` onto a branch recording ``slot/child`` with ``slot``
    staged succeeds, replaces the file with the directory and leaves a
    clean status, with the staged blob reachable from nothing. Where the
    working tree *also* differs from the index git refuses instead,
    filed oddly under its untracked wording. mirage refuses both and
    names the path: there is no reflog here to recover a staged blob
    from, and a refusal the caller can act on beats a silent discard.
    Pinned against git 2.50.1.

    Args:
        writing (Tree): the entries the switch writes, from ``_written``.
        dirty (set[str]): paths whose working tree or index differs from
            HEAD.
    """
    names = decoded(writing)
    return sorted(
        path for path in dirty if any(under(name, path) for name in names)
    )


def _blocked_descendants(writing: Tree, dirty: set[str]) -> list[str]:
    """Which uncommitted paths a written file's directory would take with it.

    The other half of the check above, over the same set. A staged
    ``slot/child`` is in the way of a target recording the *file*
    ``slot``, because the file cannot be written without removing the
    directory, and the index entry for the child would survive the
    switch as one half of a shape git's index has no room for. The
    exact-key comparison misses it for the same reason as the ancestor
    case: ``slot/child`` is in neither tree.

    The same deliberate divergence, and named the same way. git allows
    it: switching onto a branch recording the file ``slot`` with
    ``slot/child`` staged succeeds, removes the directory, and drops
    the staged entry with nothing left pointing at its blob. mirage
    refuses and names the path instead. Pinned against git 2.50.1.

    Args:
        writing (Tree): the entries the switch writes, from ``_written``.
        dirty (set[str]): paths whose working tree or index differs from
            HEAD.
    """
    names = decoded(writing)
    return sorted(
        path for path in dirty if any(under(path, name) for name in names)
    )


def _hidden_in_the_way(writing: Tree, unseen: set[str]) -> list[str]:
    """Which written paths would take a hidden entry with them, named by
    the written path, since the hidden one cannot be.

    The move leaves an entry the session cannot see alone, but a target
    recording a file where a hidden entry sits inside a directory, or a
    directory where a hidden file stands, cannot be written without
    removing it. Refused as the descendant and ancestor cases above
    are, so hidden work is never destroyed, and the refusal names only
    the path the session sees.

    Args:
        writing (Tree): the entries the switch writes, from ``_written``.
        unseen (set[str]): the tracked paths the session cannot see.
    """
    return sorted(
        name
        for name in decoded(writing)
        if any(under(hidden, name) or under(name, hidden) for hidden in unseen)
    )


def _lost_directories(writing: Tree, untracked: list[str]) -> list[str]:
    """Which directories the switch would empty of untracked files.

    The mirror of the case above: the target records a *file* where the
    working tree has a directory, so writing it means removing the
    directory, and anything untracked inside it is gone. git words this
    one differently and names the directory rather than the files, since
    the directory is what the caller has to move. Pinned against git
    2.50.1.

    A gitlink is not one of those entries. It asks for a directory, not
    for a file, so an existing one is left standing with everything in
    it, and git takes this switch rather than refusing it. Pinned
    against git 2.50.1; an untracked *file* at the same name is still
    refused, by the check above, because the directory cannot be made
    without deleting it.

    Args:
        writing (Tree): the entries the switch writes, from ``_written``.
        untracked (list[str]): every untracked path the walk found.
    """
    replacing = decoded(
        {path: entry for path, entry in writing.items() if entry[0] != GITLINK}
    )
    return sorted(
        name
        for name in replacing
        if any(under(path, name) for path in untracked)
    )


async def switch_to(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    before: Tree,
    after: Tree,
    refreshed: dict[bytes, IndexEntry] | None = None,
) -> list[str]:
    """Make the working tree and index match the tree being switched to.

    Only paths the two trees disagree about are touched, so a file that
    is the same on both branches keeps whatever the working tree has,
    including an uncommitted edit, and keeps its index entry, which is
    what preserves a staged change both branches happen to agree about.
    Every path the trees do disagree about has already been refused by
    the caller if anything uncommitted stands on it, so the tree diff is
    the whole decision here.

    Each file written is statted after, as git does to fill its entry,
    and the entry keeps the mount's fingerprint, so the next status and
    checkout know it unchanged without reading it back.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        before (Tree): the tree HEAD records.
        after (Tree): the tree being switched to.
        refreshed (dict[bytes, IndexEntry] | None): entries the caller's
            comparison found unchanged and refreshed, kept where the move
            leaves the path's entry as it was.
    """
    state = await read_index(vfs, location.gitdir)
    state.conflicts.clear()
    changed = sorted(_written(before, after))
    # Every path git refuses to check out is named before anything is written.
    invalid = []
    for path in changed:
        name = decode_text(path)
        if not valid_path(name, after[path][0]):
            invalid.append(name)
    if invalid:
        raise InvalidPathError(invalid)
    # A gitlink is not written into the working tree at all, so it is
    # neither read as a blob nor allowed to clear what stands at the
    # name; keep_gitlink is the whole of what the entry asks for.
    replacing = [path for path in changed if after[path][0] != GITLINK]
    # Before the first removal, not at the entry that meets it: a
    # refusal halfway through leaves the entries already written
    # holding the target's content while HEAD and the index still name
    # the branch being left, which is the half-switch every other check
    # above exists to prevent.
    await refuse_replaced_mounts(
        vfs,
        location.worktree,
        [decode_text(path) for path in replacing],
    )
    # Removals first, and the emptied directories with them, because
    # the two sets name the same place whenever a branch records a file
    # where the other records a directory: writing ``slot/child`` while
    # the file ``slot`` is still there fails, and so does writing the
    # file while the directory is. Nothing is read back from the
    # working tree, so emptying it first is free. ``restore`` orders
    # its own pass the same way, for the same reason.
    notes: list[str] = []
    for path in sorted(set(before) - set(after)):
        name = decode_text(path)
        where = location.worktree.join(name)
        # A gitlink the target tree drops is a directory, not a file:
        # git rmdirs it and warns rather than failing when something is
        # still in it, where the unlink here died on it with the
        # removals ahead of it already applied.
        if before[path][0] == GITLINK:
            warned = await drop_gitlink(vfs, where, name)
            if warned is not None:
                notes.append(warned)
        else:
            await remove_file(vfs, where)
        await remove_empty_parents(vfs, where, location.worktree)
    # The leading directories, each looked at once for every entry below
    # it, and after the removals above, which change them.
    dirs = LeadingDirs()
    sizes: dict[bytes, int] = {}
    written: dict[bytes, IndexEntry] = {}
    for path in changed:
        name = decode_text(path)
        mode, sha = after[path]
        if mode == GITLINK:
            await keep_gitlink(vfs, location.worktree.join(name), dirs)
            continue
        # Read before anything standing in the entry's way is removed, so
        # a blob that cannot be read takes nothing of the working tree
        # with it.
        blob = await asyncio.to_thread(read_blob_bytes, repo, sha)
        # Whatever the removals above did not take, a component above
        # the entry may still not be a directory: an ignored file or
        # link is in neither tree and in no collision list, so it
        # reaches here. git replaces it with the directory the entry
        # needs rather than writing through it, which is what keeps a
        # link's target tree, a path no branch named, out of the way.
        above = await blocking_ancestor(vfs, location.worktree, name, dirs)
        if above is not None:
            await remove_file(vfs, above)
            dirs.missing(above)
        where = location.worktree.join(name)
        # And the same thing standing on the name itself rather than
        # above it: a directory holding only ignored files is in no
        # collision list either, since the check that refuses one is
        # about the untracked files it would lose. git updates ignored
        # files by default and takes the whole directory with it. A
        # link is left to restore_entry, which retargets it; following
        # one to a directory here would delete a tree no branch named.
        # Under a directory this pass made or found missing nothing
        # stands to look at.
        standing = await lstat(vfs, where) if dirs.may_hold(where) else None
        if standing is not None and standing.type is FileType.DIRECTORY:
            await remove_tree(vfs, where)
            dirs.missing(where)
            standing = None
        try:
            await restore_entry(vfs, where, mode, blob, standing, dirs)
        except InvalidNameError as exc:
            notes.append(uncreatable(location.worktree, name, exc))
            continue
        sizes[path] = len(blob)
    # A tree nothing was checked out in before (a clone) is walked once
    # for what was written, as one listing of it costs about what a stat
    # of one file does; otherwise each file written is statted.
    if before:
        stats = {
            path: await lstat(
                vfs,
                location.worktree.join(decode_text(path)),
                fresh=True,
            )
            for path in sizes
        }
    else:
        names = {decode_text(path) for path in sizes}
        found = await scan(vfs, location, names, UNTRACKED_NO)
        stats = {path: found.files.get(decode_text(path)) for path in sizes}
    for path, size in sizes.items():
        mode, sha = after[path]
        entry = restored(ObjectID(sha), mode, state.entries.get(path))
        info = stats[path]
        # A file that stats other than what was written is not the blob,
        # so its entry keeps nothing to trust.
        if info is not None and info.size == size:
            entry = with_fingerprint(replace(entry, size=size), info)
        written[path] = entry
    # The index is git's two-way merge, not a copy of the target tree:
    # only a path the two trees disagree about is decided by the
    # target, and where they agree the entry is left exactly as it
    # stands. That is what carries all three kinds of staged work
    # across. Rebuilding the index from the target alone dropped a
    # staged addition, which is in neither tree, and resurrected a
    # staged deletion, which is in both and in no entry, turning both
    # into unstaged changes a later commit would silently omit.
    for path, entry in (refreshed or {}).items():
        held = state.entries.get(path)
        if held is not None and held.sha == entry.sha:
            state.entries[path] = entry
    for path in changed:
        mode, sha = after[path]
        state.entries[path] = written.get(path) or restored(
            ObjectID(sha), mode, state.entries.get(path)
        )
    for path in set(before) - set(after):
        state.entries.pop(path, None)
    await write_index(vfs, location.gitdir, state)
    return notes


def previous_position(repo: BaseRepo, head: HeadRef) -> str:
    """git's line for leaving a detached HEAD, empty when it was on a branch.

    Printed before the line saying where HEAD went, because a commit made
    while detached is reachable from nothing once HEAD moves, and this is
    the one place its id is still written down for the caller.

    Args:
        repo (BaseRepo): the opened repository.
        head (HeadRef): what HEAD pointed at before the move.
    """
    if head.commit is None:
        return ""
    commit = repo.object_store[ObjectID(head.commit.encode())]
    if not isinstance(commit, Commit):
        return ""
    ids = Abbreviator(repo).learn_blocking([commit.id])
    shown = oneline(commit, partial(ids.cut, width=abbrev_for(repo)))
    return f"Previous HEAD position was {shown}\n"


async def _attach(
    vfs: Files,
    repo: BaseRepo,
    location: RepoLocation,
    head: HeadRef,
    commit: Commit,
    target: str,
    ref: Ref | None,
    creating: bool,
    start: str,
) -> None:
    """Point HEAD at a commit and write the reflog lines for the move.

    The half of a checkout that happens whatever the working tree
    holds: a branch created where HEAD already is does only this. The
    move is HEAD's alone to log, from the branch it left or the whole
    id it was detached at; a branch the line creates gets a log of its
    own saying where it came from. Pinned against git 2.50.1.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        head (HeadRef): what HEAD pointed at before the move.
        commit (Commit): the commit HEAD is moving to.
        target (str): the operand as the user spelled it, for the
            reflog.
        ref (Ref | None): the branch to attach HEAD to, None to detach
            it at the commit.
        creating (bool): whether ``ref`` is a new branch to write first.
        start (str): the start point a new branch was created from, as
            typed.
    """
    when = int(system_now())
    if creating and ref is not None:
        await write_ref(vfs, location.commondir, decode_text(ref), commit.id)
        log = location.commondir.join("logs", decode_text(ref))
        if await logged(vfs, location, decode_text(ref), log):
            line = log_entry(
                ZERO,
                commit.id,
                IDENTITY,
                when,
                f"branch: Created from {start}",
            )
            await append(
                vfs, location.commondir, f"logs/{decode_text(ref)}", line
            )
    if ref is not None:
        await set_head(vfs, location.gitdir, decode_text(ref))
    else:
        await detach_head(vfs, location.gitdir, commit.id)
    where = head.branch if head.branch is not None else head.commit or ""
    await record(
        vfs,
        location.gitdir,
        location.commondir,
        None,
        head_commit(repo, head),
        commit.id,
        IDENTITY,
        when,
        f"checkout: moving from {where} to {target}",
    )


def _stage_letters(
    before: Tree, entries: dict[bytes, IndexEntry]
) -> dict[str, str]:
    """How the index differs from HEAD, one status letter per path.

    The same three comparisons ``status`` makes against HEAD, kept
    here rather than borrowed from ``stage_changes`` because that one
    pairs renames and this list does not: git letters a carried change
    by what it is on its own, and an unmerged path cannot reach this
    (the caller refuses one before any tree is read).

    A path the index has no entry for is the one git's own reading gets
    right and a walk of the entries cannot see at all: a staged
    deletion is an absence, so it has to be read off HEAD's tree.

    Args:
        before (Tree): the tree HEAD records.
        entries (dict[bytes, IndexEntry]): the index as it stands.
    """
    letters: dict[str, str] = {}
    for path, entry in entries.items():
        name = decode_text(path)
        recorded = before.get(path)
        if recorded is None:
            letters[name] = ADDED
        elif recorded != (entry.mode, entry.sha):
            letters[name] = MODIFIED
    for path in before:
        if path not in entries:
            letters[decode_text(path)] = DELETED
    return letters


async def move_head(
    vfs: Files,
    repo: Repo,
    location: RepoLocation,
    head: HeadRef,
    commit: Commit,
    target: str,
    ref: Ref | None,
    creating: bool,
    start: str | None,
    mode: Track,
    advise: bool,
    quiet: bool,
) -> tuple[ByteSource | None, IOResult]:
    """Move HEAD, the index and the working tree to a commit, and say so.

    The one procedure ``checkout`` and ``switch`` share, since the two
    differ only in what they accept and how they word a miss. Refuses
    rather than overwriting when the move would destroy work that is
    not committed, whether that is an edit to a tracked file, an
    untracked file the target holds, or a conflict still being
    resolved. Those checks are the whole reason either verb is safe to
    offer: without them a branch switch silently throws away whatever
    was changed and not staged, and there is no reflog here to get it
    back from.

    The paths whose uncommitted change was carried across go to stdout
    with their status letters, then the upstream a branch tracks; a
    submodule directory the move could not remove is a warning on
    stderr above the line saying where HEAD went.

    Args:
        vfs (Files): the session's files.
        repo (Repo): the opened repository.
        location (RepoLocation): the discovered repository.
        head (HeadRef): what HEAD pointed at before the move.
        commit (Commit): the commit to move to.
        target (str): the operand as the user spelled it, for the
            reflog.
        ref (Ref | None): the branch to attach HEAD to, None to detach
            it at the commit.
        creating (bool): whether ``ref`` is a new branch to write first.
        start (str | None): the start point a new branch is created
            from, as typed; None when the line named none.
        mode (Track): ``branch.autoSetupMerge``, for a new branch's
            upstream.
        advise (bool): whether a detached HEAD gets git's advice on the
            state it is in.
        quiet (bool): ``-q``: only the warnings are printed.
    """
    carried: dict[str, str] = {}
    notes: list[str] = []
    # A branch created where HEAD already is moves nothing: git writes
    # the ref, points HEAD at it, and never touches the working tree or
    # the index, so an unmerged index survives ``git switch -c topic``
    # and is refused by ``git switch -c topic HEAD`` a word later. The
    # shape of the line is what decides it, which is git's own reading
    # rather than a comparison of the two trees. Pinned against git
    # 2.50.1.
    if not (creating and start is None):
        carried, notes = await _carry_across(vfs, repo, location, commit)
    await _attach(
        vfs, repo, location, head, commit, target, ref, creating, start or HEAD
    )
    tracking, warning = (
        await set_up_tracking(repo, target, start, mode, head)
        if creating
        else ("", "")
    )
    fully = await config_bool(vfs, location, b"core", b"quotepath", True)
    out = "".join(
        f"{letter}\t{quote_path(path, False, fully)}\n"
        for path, letter in sorted(carried.items())
    )
    out += tracking
    warnings = "".join(notes)
    # git writes the warning above everything it says about the move,
    # because the directory it could not remove is a fact about the
    # working tree rather than about where HEAD went.
    left = await asyncio.to_thread(previous_position, repo, head)
    note = warnings + left + warning
    if ref is not None:
        verb = "Switched to a new branch" if creating else "Switched to branch"
        note += f"{verb} '{target}'\n"
        if not creating:
            out += await tracking_report(vfs, location, target)
    else:
        # Asked for by name, a detached HEAD needs no advice on how it
        # happened.
        if advise:
            note += f"Note: switching to '{target}'.\n\n{DETACHED_ADVICE}\n"
        ids = await Abbreviator(repo).learn([commit.id])
        shown = oneline(commit, partial(ids.cut, width=abbrev_for(repo)))
        note += f"HEAD is now at {shown}\n"
    if quiet:
        return None, IOResult(stderr=encode_text(warnings + warning))
    return encode_text(out), IOResult(stderr=encode_text(note))


async def _carry_across(
    vfs: Files, repo: BaseRepo, location: RepoLocation, commit: Commit
) -> tuple[dict[str, str], list[str]]:
    """Move the index and the working tree to a commit's tree, refusing
    when that would destroy work that is not committed.

    Returns each path whose uncommitted change was carried across,
    against the status letter git prints for it, and the warnings the
    removals could not avoid.

    Args:
        vfs (Files): the session's files.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        commit (Commit): the commit to move to.
    """
    # A path the session cannot see is no part of the move: neither
    # tree names it, so it is never reported, rewritten or dropped, and
    # its index entry and working copy stay as they are.
    head = await asyncio.to_thread(head_entries, repo)
    before = visible_entries(location, head or {})
    after = visible_entries(
        location, await asyncio.to_thread(commit_entries, repo, commit.id)
    )
    state = await read_index(vfs, location.gitdir)
    # First, before either tree is compared and before the working tree
    # is walked, which is where git refuses it too. Every check below
    # reads stage 0, so a path held only as conflict stages is invisible
    # to all of them and the move would clear the stages and delete the
    # file, throwing away a resolution in progress.
    refuse_unresolved(state)
    tracked = decoded(state.entries)
    # UNTRACKED_ALL, not the mode status uses: "normal" collapses a
    # wholly untracked directory to one ``dir/`` entry, and a
    # collision has to be decided per file. git names the file
    # inside such a directory, so the list has to hold it, an embedded
    # repository's included.
    found = await scan(
        vfs, location, tracked, UNTRACKED_ALL, through_repos=True
    )
    seen = visible_entries(location, state.entries)
    unseen = decoded({*(head or {}), *state.entries}) - decoded(
        {*before, *seen}
    )
    refreshed: dict[bytes, IndexEntry] = {}
    unstaged = await work_changes(
        vfs, location.worktree, seen, found, refreshed=refreshed
    )
    staged = _stage_letters(before, seen)
    # Both kinds of uncommitted change count: an edit in the working
    # tree, and one already staged. Leaving the staged ones out is
    # what silently threw them away. The index column wins where a path
    # has both, which is how git's own short status reads a row and how
    # it letters this list, except that a file that is gone is deleted:
    # named where HEAD has it, unless the move brings it back or drops it
    # (git 2.50.1).
    carried = dict(unstaged) | staged
    for name, letter in unstaged.items():
        if letter == DELETED:
            del carried[name]
            recorded = before.get(encode_text(name))
            if recorded and recorded == after.get(encode_text(name)):
                carried[name] = DELETED
    dirty = set(staged) | await _in_the_way(
        vfs, location, before, after, seen, found, unstaged
    )
    writing = _written(before, after)
    blocked = sorted(
        set(_conflicts(before, after, dirty))
        | set(_blocked_ancestors(writing, dirty))
        | set(_blocked_descendants(writing, dirty))
        | set(_hidden_in_the_way(writing, unseen))
    )
    overwritten = _overwritten(writing, found.untracked)
    lost = _lost_directories(writing, found.untracked)
    if blocked or overwritten or lost:
        raise CheckoutConflictError(blocked, overwritten, lost)
    return carried, await switch_to(
        vfs, repo, location, before, after, refreshed
    )


async def _in_the_way(
    vfs: Files,
    location: RepoLocation,
    before: Tree,
    after: Tree,
    entries: dict[bytes, IndexEntry],
    found: WorkTree,
    unstaged: dict[str, str],
) -> set[str]:
    """The paths whose uncommitted change in the working tree a move could
    lose.

    A file that is gone has nothing to lose: git writes the one the target
    records, or leaves it gone. An entry git takes as it is counts as any
    other where the move changes it (git 2.50.1).

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        before (Tree): the tree HEAD records.
        after (Tree): the tree being switched to.
        entries (dict[bytes, IndexEntry]): the index as it stands.
        found (WorkTree): what the walk of the working tree found.
        unstaged (dict[str, str]): what the working tree changed.
    """
    moved = {path for path in entries if before.get(path) != after.get(path)}
    looked = {
        path: replace(entries[path], flags=0, extended_flags=0)
        for path in moved
        if assumed(entries[path])
    }
    marked = await work_changes(vfs, location.worktree, looked, found)
    return {
        name
        for name, letter in (unstaged | marked).items()
        if encode_text(name) in moved
        and (
            letter != DELETED
            or await lstat(vfs, location.worktree.join(name)) is not None
        )
    }


async def tracking_report(
    vfs: Files, location: RepoLocation, branch: str
) -> str:
    """What a switch onto a branch prints about its upstream, on stdout.

    Read from the repository as it stands after the move, so a branch
    created by the switch has its ref to count from.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        branch (str): the branch HEAD now names.
    """
    repo = await open_repo(vfs, location)
    upstream = await branch_upstream(
        repo, HeadRef(branch, f"refs/heads/{branch}", None), False
    )
    if upstream is None:
        return ""
    return "".join(f"{line}\n" for line in tracking_lines(upstream))


def _reads_as_commit(repo: BaseRepo, operand: str) -> bool:
    """Whether an operand reads as a commit, for checkout's choice
    between a tree-ish and a path.

    A name a ref answers to does, and so does an id or an expression
    that resolves to one.

    Args:
        repo (BaseRepo): the opened repository.
        operand (str): the operand as typed.
    """
    known = (decode_text(ref) for ref in repo.refs.allkeys())
    if refs_named(known, operand):
        return True
    try:
        resolve_commit(repo, operand)
    except GitError:
        return False
    return True


async def _names_path(
    vfs: Files, location: RepoLocation, start: str, operand: str
) -> bool:
    """Whether an operand is a pattern, or names a path the index holds,
    which makes it a pathspec.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        start (str): the directory the line runs in.
        operand (str): the operand as typed.
    """
    state = await read_index(vfs, location.gitdir)
    names = decoded([*state.entries, *state.conflicts])
    return wildcard(operand) or any(
        matched(names, pattern)
        for pattern in pathspec_patterns(location, start, [operand])
    )


async def _checkout_paths(
    ctx: Context,
    repo: BaseRepo,
    location: RepoLocation,
    fl: FlagView,
    treeish: str | None,
    paths: Sequence[str],
    counted: bool,
) -> tuple[ByteSource | None, IOResult]:
    """``git checkout [<tree-ish>] [--] <pathspec>...``.

    Put paths back from the index into the working tree, or from a
    tree-ish into both; a path only the index holds is left as it is.
    Without ``--`` git reports how many files it rewrote, from the index
    or from the tree's abbreviated id. Pinned against git 2.50.1.

    Args:
        ctx (Context): the line's context.
        repo (BaseRepo): the opened repository.
        location (RepoLocation): the discovered repository.
        fl (FlagView): the line's flags.
        treeish (str | None): the tree-ish named ahead of the paths,
            None for the index.
        paths (Sequence[str]): the pathspecs as typed.
        counted (bool): whether the line named its paths without ``--``.
    """
    tree = b""
    source: Tree | None = None
    if treeish is not None:
        try:
            tree, source = await asyncio.to_thread(source_tree, repo, treeish)
        except UnresolvableSourceError as exc:
            raise InvalidReferenceError(treeish) from exc
    notes, updated = await restore_paths(
        ctx,
        repo,
        location,
        paths,
        start_point(fl).virtual,
        source,
        treeish is not None,
        True,
        True,
    )
    told = "".join(notes)
    if counted and not fl.as_bool("quiet"):
        origin = (
            "the index"
            if treeish is None
            else await short_id(repo, tree, abbrev_for(repo))
        )
        told += f"Updated {updated} path{'' if updated == 1 else 's'} from {origin}\n"
    return None, IOResult(stderr=encode_text(told)) if told else IOResult()


async def checkout(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Switch the working tree to another branch or commit, or put
    paths back.

    Refuses rather than overwriting when the switch would destroy work
    that is not committed; see ``move_head``, which does the moving for
    ``switch`` as well. Paths after ``--``, or operands past a first one
    that reads as a commit, or a lone operand the index holds and no ref
    names, are put back instead; see ``_checkout_paths``.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context; git reads its repository
            through ``ctx.vfs``.
    """
    vfs = require_vfs(ctx)
    flags = ctx.flags
    fl = FlagView(flags)
    check_switches(ctx, texts)
    detach = fl.as_bool("detach")
    branch = fl.as_str("b")
    if detach and branch is not None:
        raise DetachWithCreateError()
    target = (
        branch
        if branch is not None
        else texts[0]
        if texts
        else (HEAD if detach else None)
    )
    if target is None:
        raise UnknownPathspecError("")
    if detach and len(texts) > 1:
        raise DetachPathError(texts[1])
    repo, location = await opened(ctx, fl, work_tree=True)
    mode = await track_mode(repo)
    head = await read_head(vfs, location.gitdir)
    creating = branch is not None
    ref = Ref(encode_text(f"{BRANCH_PREFIX}{target}"))
    known = repo.refs.allkeys()
    if creating and len(texts) > 1:
        raise PathsWithBranchError(target)
    if not creating and not detach:
        leading, marked = split_marked(tuple(texts), ctx.argv)
        if marked:
            return await _checkout_paths(
                ctx,
                repo,
                location,
                fl,
                leading[0] if leading else None,
                [*leading[1:], *marked],
                False,
            )
        if len(texts) > 1:
            treeish = (
                target
                if await asyncio.to_thread(_reads_as_commit, repo, target)
                else None
            )
            return await _checkout_paths(
                ctx,
                repo,
                location,
                fl,
                treeish,
                texts if treeish is None else texts[1:],
                True,
            )
    guessed = None
    # The commit a target names when it is no local branch: a branch
    # of that name wins over every other reading, as git's checkout
    # reads it.
    named: Commit | None = None
    if not creating and (
        detach or (ref not in known and target != head.branch)
    ):
        try:
            # A local branch of the name is what git detaches at, ahead
            # of what the name would resolve to otherwise (a root ref's
            # file, a tag).
            if detach and ref in known:
                note_ambiguity(repo, target)
                found = repo[repo.refs[ref]]
                assert isinstance(found, Commit)
                named = found
            else:
                named = resolve_commit(repo, target)
        except GitError as exc:
            if detach:
                raise DetachPathError(target) from exc
            if await _names_path(
                vfs, location, start_point(fl).virtual, target
            ):
                return await _checkout_paths(
                    ctx, repo, location, fl, None, list(texts), True
                )
            guessed = remote_branch(repo, target)
            if guessed is None:
                raise UnknownPathspecError(target) from exc
            creating = True
    if not creating and not detach and target == head.branch:
        note_ambiguity(repo, target)
        # The shortcut moves nothing, and that is exactly why it
        # has to read the index: git refuses the line over an
        # unresolved index rather than answering that there is
        # nothing to do, so a caller cannot read "Already on" as
        # proof the repository is in a state it can build on.
        refuse_unresolved(await read_index(vfs, location.gitdir))
        if fl.as_bool("quiet"):
            return None, IOResult()
        return None, IOResult(stderr=encode_text(f"Already on '{target}'\n"))
    # ``checkout -b <new> [<start>]`` branches from the start point
    # when one is given, HEAD otherwise. Forcing HEAD here put the new
    # branch on the current commit and dropped the operand without a
    # word, so every commit after it landed on the wrong history.
    start = guessed or (texts[0] if branch is not None and texts else None)
    commit: Commit | None = None
    if start is not None:
        try:
            commit = resolve_commit(repo, start)
        except GitError as exc:
            raise BadStartPointError(start, target) from exc
        if guessed is None:
            await refuse_ambiguous(repo, start, False)
    # After the start point and before HEAD is read, which is git's
    # own order: an unborn HEAD refuses the name, not the line. And
    # before it asks whether the branch exists, so a refs/heads/HEAD
    # already there is still refused as a name. A ref is a path
    # below .git, so an unchecked name reaches write_ref as one: -b
    # ../../config would land on the repository's own configuration
    # rather than on a branch.
    if creating and not valid_branch_name(target):
        raise InvalidBranchNameError(target)
    if creating and ref in known:
        raise BranchExistsError(target)
    if named is not None:
        commit = named
    elif not creating and ref in known:
        note_ambiguity(repo, target)
        commit = resolve_commit(repo, decode_text(ref))
    if commit is None:
        commit = resolve_commit(repo, target if not creating else HEAD)
    # Before the working tree moves, which is where git refuses it
    # too: the ref is locked first and nothing is checked out when
    # the lock cannot be taken.
    held = blocking_ref(known, decode_text(ref)) if creating else None
    if held is not None:
        raise RefLockError(decode_text(ref), held)
    attached = not detach and (creating or ref in known)
    return await move_head(
        vfs,
        repo,
        location,
        head,
        commit,
        target,
        ref if attached else None,
        creating,
        start,
        mode,
        not detach,
        fl.as_bool("quiet"),
    )


def checkout_read_only(
    texts: list[str], ctx: Context, location: RepoLocation | None
) -> GitError:
    """checkout's refusal by a read-only mount.

    git takes the new branch's ref lock first only for a bare ``-b NAME``:
    a start point or ``-q`` sends it through the index first.

    Args:
        texts (list[str]): the line's operands.
        ctx (Context): the line's context.
        location (RepoLocation | None): the repository it opened.
    """
    fl = FlagView(ctx.flags, ctx.spec)
    name = fl.as_str("b")
    if name is None or texts or fl.as_bool("quiet"):
        return index_locked(texts, ctx, location)
    ref = f"{BRANCH_PREFIX}{name}"
    root = location.commondir.virtual if location is not None else ".git"
    return RefReadOnlyError(ref, posixpath.join(root, ref))
