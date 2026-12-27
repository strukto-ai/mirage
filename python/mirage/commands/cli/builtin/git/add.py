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

import posixpath
from collections.abc import Sequence
from dataclasses import dataclass, replace

from dulwich.index import EXTENDED_FLAG_INTEND_TO_ADD, IndexEntry
from dulwich.objects import Blob, ObjectID

from mirage.commands.builtin.utils.links import mount_view
from mirage.commands.cli.builtin.git.constants import (
    EXECUTABLE,
    GITLINK,
    OWNER_EXECUTE,
    REGULAR,
    SYMLINK,
)
from mirage.commands.cli.builtin.git.embedded import (
    embedded_head,
    embedded_location,
)
from mirage.commands.cli.builtin.git.errors import (
    BeyondLinkError,
    GitError,
    IgnoredPathsError,
    NothingSpecifiedError,
    PathspecError,
    SparsePathsError,
    SubmodulePathspecError,
    UnbornEmbeddedError,
    UnindexableFileError,
    UnknownPathspecError,
)
from mirage.commands.cli.builtin.git.index_file import (
    assumed,
    intent_to_add,
    read_index,
    still_stats,
    with_fingerprint,
    write_index,
)
from mirage.commands.cli.builtin.git.io import (
    entry_bytes,
    is_link,
    lstat,
)
from mirage.commands.cli.builtin.git.objects import store_blob
from mirage.commands.cli.builtin.git.pathspec import (
    decoded,
    folder_pattern,
    left_out,
    matched,
    matches,
    pathspec_patterns,
    spelled_out,
    stem_of,
    under,
    unmet,
    visible_entries,
)
from mirage.commands.cli.builtin.git.repo import config_values
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.types import (
    IndexState,
    PathPattern,
    RepoLocation,
    WorkTree,
)
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    git_bool,
    require_vfs,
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
from mirage.errors.fs import fs_strerror
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import FileStat, FileType, PathSpec
from mirage.workspace.files import Files


@dataclass(frozen=True, slots=True)
class AddFlags:
    """The parsed shape of a ``git add`` invocation.

    Args:
        every (bool): ``-A``, stage every change in the working tree.
        update (bool): ``-u``, stage changes to tracked files only.
        force (bool): ``-f``, stage a path an ignore rule covers.
        verbose (bool): ``-v``, name each path as it is staged.
        intent (bool): ``-N``, record a new path without its content.
        sparse (bool): ``--sparse``, refuse no skip-worktree entry.
    """

    every: bool
    update: bool
    force: bool
    verbose: bool = False
    intent: bool = False
    sparse: bool = False


def parse_flags(fl: FlagView) -> AddFlags:
    """Read the raw add flag kwargs into a frozen struct.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    return AddFlags(
        every=fl.as_bool("all"),
        update=fl.as_bool("update"),
        force=fl.as_bool("force"),
        verbose=fl.as_bool("verbose"),
        intent=fl.as_bool("intent_to_add"),
        sparse=fl.as_bool("sparse"),
    )


def entry_mode(info: FileStat) -> int:
    """The mode git would record for a working-tree file.

    Args:
        info (FileStat): what the mount says about the file.
    """
    if info.type is FileType.SYMLINK:
        return SYMLINK
    if info.mode is not None and info.mode & OWNER_EXECUTE:
        return EXECUTABLE
    return REGULAR


def staged_entry(sha: ObjectID, info: FileStat, size: int) -> IndexEntry:
    """An index entry for a file just written into the object database.

    The entry keeps the mount's fingerprint of the file, taken before it
    was read, where git caches the stat it hashes past next time
    (``with_fingerprint``). Times stay zero, because a mount serves none
    git could hold a later stat against; that is not a corrupt entry but
    what git calls a smudged one, which it re-hashes rather than trusts.

    Args:
        sha (bytes): the blob id that was written.
        info (FileStat): what the mount says about the file.
        size (int): the byte length actually staged.
    """
    return with_fingerprint(
        IndexEntry(
            ctime=0,
            mtime=0,
            dev=0,
            ino=0,
            mode=entry_mode(info),
            uid=0,
            gid=0,
            size=size,
            sha=sha,
        ),
        info,
    )


async def _standing(
    vfs: Files, location: RepoLocation, pattern: PathPattern
) -> FileStat | None:
    """What stands at the path a pathspec spells out, None for a pattern
    and for a rooted path after the top magic, which names nothing here.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        pattern (PathPattern): the pathspec.
    """
    if not spelled_out(pattern) or pattern.path.startswith("/"):
        return None
    info = await lstat(vfs, location.worktree.join(pattern.path))
    if info is None or info.type is FileType.DIRECTORY:
        return info
    return None if pattern.path.endswith("/") else info


async def _through_link(vfs: Files, location: RepoLocation, path: str) -> bool:
    """Whether a path goes through a symlink, which git tracks as itself.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        path (str): repository-relative path.
    """
    at = posixpath.dirname(path)
    while at:
        if await is_link(vfs, location.worktree.join(at)):
            return True
        at = posixpath.dirname(at)
    return False


async def _update_scope(
    vfs: Files,
    location: RepoLocation,
    tracked: set[str],
    skipped: set[str],
    patterns: Sequence[PathPattern],
) -> tuple[set[str], list[str]]:
    """Which tracked paths ``-u`` operands select, and the operands that
    match only skip-worktree entries.

    ``-u`` restages what the index already holds, so an operand narrows
    that set rather than adding to it: an untracked file under one is
    still not staged. git tells two misses apart and so does this. An
    operand naming nothing at all is a fatal about the pathspec, and one
    naming something the working tree has but the index does not is a
    fatal about git not knowing it. Pinned against git 2.50.1.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        tracked (set[str]): repository-relative paths the index holds.
        skipped (set[str]): the ones with a skip-worktree entry.
        patterns (Sequence[PathPattern]): the pathspecs.
    """
    met: list[PathPattern] = []
    selected: set[str] = set()
    sparse: list[str] = []
    for pattern in patterns:
        if pattern.exclude:
            continue
        hits = matched(tracked, pattern)
        if hits:
            met.append(pattern)
        elif await _standing(vfs, location, pattern) is None:
            raise PathspecError(pattern.typed)
        if hits and hits <= skipped:
            sparse.append(pattern.typed)
        selected |= hits
    unknown = unmet(patterns, met)
    if unknown:
        raise UnknownPathspecError(*unknown, fatal=True)
    chosen = {path for path in selected if not left_out(path, patterns)}
    return chosen, sparse


async def _resolve(
    vfs: Files,
    location: RepoLocation,
    patterns: Sequence[PathPattern],
    found: WorkTree,
    tracked: set[str],
    skipped: set[str],
    linked: set[str],
    force: bool,
) -> tuple[set[str], set[str], list[str], list[str]]:
    """The paths some pathspecs stage, the ones they unstage, the ones
    git refuses because an ignore rule covers them, and the pathspecs that
    match only skip-worktree entries.

    A pathspec that names nothing in either the working tree or the
    index is git's fatal, and so is a pattern with only ignored files to
    match. Naming an ignored file outright is a different refusal, which
    leaves the rest of the line staged: expanding a directory quietly
    leaves its ignored files alone, because asking for a directory is
    not asking for the things in it that were excluded (git 2.50.1).

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        patterns (Sequence[PathPattern]): the pathspecs.
        found (WorkTree): what the walk of the working tree found.
        tracked (set[str]): repository-relative paths the index holds.
        skipped (set[str]): the ones with a skip-worktree entry.
        linked (set[str]): the tracked paths that are gitlinks.
        force (bool): whether ``-f`` was given.
    """
    repos = set(found.repos)
    wanted = tracked | {stem_of(path) for path in found.untracked}
    addable = {
        path
        for path in (*found.files, *found.repos)
        if (force or path in wanted)
        and not any(under(path, at) for at in linked)
    }
    lost = tracked - set(found.files) - linked - repos
    stage: set[str] = set()
    remove: set[str] = set()
    ignored: list[str] = []
    sparse: list[str] = []

    def listed(path: str) -> str:
        # A repository of its own is matched as the directory git lists.
        return f"{path}/" if path in repos else path

    for pattern in patterns:
        if pattern.exclude:
            continue
        operand, target = pattern.typed, stem_of(pattern.path)
        stopped: list[str] = []
        if spelled_out(pattern):
            # A path inside an embedded repository is that repository's to
            # stage: git refuses it under a gitlink the index holds and
            # passes over it otherwise (git 2.47.3).
            gitlink = next(
                (
                    at
                    for at in (*linked, *repos & tracked)
                    if under(target, at)
                ),
                None,
            )
            if gitlink is not None:
                raise SubmodulePathspecError(operand, gitlink)
            stopped = [
                at
                for at in (() if force else found.caught)
                if at == target or under(target, at)
            ]
        hits = {path for path in addable if matches(listed(path), pattern)}
        gone = matched(lost, pattern)
        if hits | gone and hits | gone <= skipped:
            sparse.append(operand)
        stage |= hits
        remove |= gone
        # A path that stands with nothing to stage is no mistake: an empty
        # folder, a submodule never checked out, what ``.git`` holds.
        if not (hits or gone):
            if await _standing(vfs, location, pattern) is None:
                raise PathspecError(operand)
            if not stopped and await _through_link(vfs, location, target):
                raise BeyondLinkError(operand)
        ignored += stopped

    def kept(paths: set[str]) -> set[str]:
        return {path for path in paths if not left_out(listed(path), patterns)}

    return kept(stage), kept(remove), ignored, sparse


async def stage_changes(
    vfs: Files,
    location: RepoLocation,
    state: IndexState,
    found: WorkTree,
    stage: set[str],
    remove: set[str],
    intent: bool = False,
) -> list[str]:
    """Hash the staged paths into the index and drop the removed ones.

    Returns what ``-v`` prints, in git's order: first the paths the
    index already held whose content or mode changed, a removal among
    them, then the new paths, each group sorted. A path restaged
    unchanged is not named (pinned against git 2.50).

    With ``intent`` a new path is recorded with no content, and one the
    index holds keeps what it has, though a changed one is named (git
    2.50.1).

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index, updated in place.
        found (WorkTree): what the walk of the working tree found.
        stage (set[str]): repository-relative paths to stage.
        remove (set[str]): repository-relative paths to unstage.
        intent (bool): ``-N``.
    """
    changed: list[tuple[str, str]] = []
    added: list[str] = []
    mounts = mount_view(vfs)
    for path in sorted(stage):
        before = state.entries.get(encode_text(path))
        # Staging a path is what settles its conflict, and a path is not
        # both a file and a folder.
        state.conflicts.pop(encode_text(path), None)
        above = posixpath.dirname(path)
        while before is None and above:
            state.entries.pop(encode_text(above), None)
            above = posixpath.dirname(above)
        if path in found.repos:
            # git records an embedded repository as a gitlink to the
            # commit it has out, and adds nothing when it has none.
            location_ = await embedded_location(
                vfs, location.worktree.join(path)
            )
            head = (
                None
                if location_ is None
                else await embedded_head(vfs, location_)
            )
            if head is None:
                raise UnbornEmbeddedError(path)
            if intent:
                if before is None:
                    added.append(path)
                    state.entries[encode_text(path)] = await _intended(
                        vfs, location, GITLINK
                    )
                continue
            sha = ObjectID(head.encode())
            if before is None:
                added.append(path)
            elif (before.sha, before.mode) != (sha, GITLINK):
                changed.append((path, "add"))
            state.entries[encode_text(path)] = IndexEntry(
                ctime=0,
                mtime=0,
                dev=0,
                ino=0,
                mode=GITLINK,
                uid=0,
                gid=0,
                size=0,
                sha=sha,
            )
            continue
        if intent and before is None:
            added.append(path)
            state.entries[encode_text(path)] = await _intended(
                vfs, location, entry_mode(found.files[path])
            )
            continue
        try:
            data = await entry_bytes(
                vfs, location.worktree.join(path), found.files[path]
            )
        except PermissionError as exc:
            raise UnindexableFileError(
                path,
                fs_strerror(exc) or "Permission denied",
                before is not None,
            ) from exc
        info = found.files[path]
        if intent and before is not None:
            staged = Blob.from_string(data).id, entry_mode(info)
            if staged != (before.sha, before.mode):
                changed.append((path, "add"))
            continue
        sha = await store_blob(vfs, location.commondir, data)
        if info.fingerprint and (
            await still_stats(vfs, location.worktree.join(path), info, mounts)
            is None
        ):
            info = replace(info, fingerprint=None)
        entry = staged_entry(sha, info, len(data))
        if before is None:
            added.append(path)
        elif (before.sha, before.mode) != (entry.sha, entry.mode):
            changed.append((path, "add"))
        state.entries[encode_text(path)] = entry
    for path in remove:
        state.entries.pop(encode_text(path), None)
        state.conflicts.pop(encode_text(path), None)
        changed.append((path, "remove"))
    return [f"{verb} '{path}'" for path, verb in sorted(changed)] + [
        f"add '{path}'" for path in added
    ]


async def _intended(
    vfs: Files, location: RepoLocation, mode: int
) -> IndexEntry:
    """The entry ``-N`` records: the empty blob, marked as no content yet.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        mode (int): the mode git would record for what stands there.
    """
    return IndexEntry(
        ctime=0,
        mtime=0,
        dev=0,
        ino=0,
        mode=mode,
        uid=0,
        gid=0,
        size=0,
        sha=await store_blob(vfs, location.commondir, b""),
        extended_flags=EXTENDED_FLAG_INTEND_TO_ADD,
    )


async def _standing_gitlinks(
    vfs: Files, location: RepoLocation, state: IndexState, tracked: set[str]
) -> set[str]:
    """The gitlinks the index holds whose directory still stands: one with
    no repository there (a submodule never checked out) stays as the index
    has it, and one whose directory is gone is staged as deleted, as git
    does. Mirrors TS ``standingGitlinks``.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index.
        tracked (set[str]): repository-relative paths the index holds.
    """
    standing = set()
    for path in tracked:
        entry = state.entries.get(encode_text(path))
        if entry is None or entry.mode != GITLINK:
            continue
        # lstat: a link or a file put in its place is a change to stage.
        info = await lstat(vfs, location.worktree.join(path))
        if info is not None and info.type is FileType.DIRECTORY:
            standing.add(path)
    return standing


async def stage_tracked(
    vfs: Files,
    location: RepoLocation,
    state: IndexState,
) -> None:
    """Restage every path the index holds from the working tree.

    What ``add -u`` does with no pathspec and ``commit -a`` does first:
    a modified file is hashed again, a deleted one leaves the index, and
    an untracked one stays untracked, as does an entry git takes as it is.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index, updated in place.
    """
    tracked = decoded(visible_entries(location, state.entries))
    found = await scan(vfs, location, tracked, UNTRACKED_NO)
    present = set(found.files) | set(found.repos)
    linked = await _standing_gitlinks(vfs, location, state, tracked)
    settled = _settled(state)
    await stage_changes(
        vfs,
        location,
        state,
        found,
        tracked & present - settled,
        tracked - present - linked - settled,
    )


def _settled(state: IndexState) -> set[str]:
    """The paths whose entry git takes as it is, which nothing restages.

    Args:
        state (IndexState): the index.
    """
    return decoded(
        path for path, entry in state.entries.items() if assumed(entry)
    )


async def add(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Stage working-tree content into the index.

    Every path is hashed and written as a loose object, then recorded in
    the index. Staging a path that is gone records the removal instead,
    which is what makes ``git add <deleted>`` and ``git add -A`` stage a
    deletion without a separate verb.

    ``-A`` and ``-u`` both narrow to the pathspecs when any are given,
    and differ in what they will stage: ``-A`` takes untracked files
    too, ``-u`` only what the index already holds.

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
    parsed = parse_flags(fl)
    if not texts and not parsed.every and not parsed.update:
        raise NothingSpecifiedError()
    _repo, location = await opened(ctx, fl, work_tree=True)
    state = await read_index(vfs, location.gitdir)
    tracked = decoded(visible_entries(location, state.entries))
    tracked |= decoded(visible_entries(location, state.conflicts))
    skipped = decoded(
        path for path, entry in state.entries.items() if entry.skip_worktree
    )
    patterns = pathspec_patterns(location, start_point(fl).virtual, texts) or (
        folder_pattern(""),
    )
    # ``-f`` walks ignored directories too, as git enters them for it.
    found = await scan(
        vfs,
        location,
        tracked,
        UNTRACKED_ALL,
        parsed.force,
        patterns=patterns,
        gitlinks=frozenset(
            path
            for path in tracked
            if (entry := state.entries.get(encode_text(path))) is not None
            and entry.mode == GITLINK
        ),
    )
    present = set(found.files) | set(found.repos)
    linked = await _standing_gitlinks(vfs, location, state, tracked)
    if parsed.sparse:
        # Only what stands there is then matched (git 2.50.1).
        tracked -= skipped - present
        skipped = set()
    ignored: list[str] = []
    sparse: list[str] = []
    if parsed.update:
        scope = tracked
        if texts:
            scope, sparse = await _update_scope(
                vfs, location, tracked, skipped, patterns
            )
        stage = scope & present
        remove = scope - present - linked
    else:
        stage, remove, ignored, sparse = await _resolve(
            vfs,
            location,
            patterns,
            found,
            tracked,
            skipped,
            linked,
            parsed.force,
        )
    settled = _settled(state)
    if parsed.intent:
        # Read only where ``-v`` has a changed one to name.
        settled |= (
            decoded(
                path
                for path, entry in state.entries.items()
                if intent_to_add(entry) or not parsed.verbose
            )
            & present
        )
    stage, remove = stage - settled, remove - settled
    held = set(state.entries)
    lines = await stage_changes(
        vfs, location, state, found, stage, remove, parsed.intent
    )
    await write_index(vfs, location.gitdir, state)
    embedded = [
        path
        for path in sorted(stage)
        if path in found.repos and encode_text(path) not in held
    ]
    refused: list[GitError] = []
    if sparse and texts:
        refused.append(SparsePathsError(sparse))
    if ignored:
        refused.append(IgnoredPathsError(ignored))
    warned = "".join(f"{refusal}\n" for refusal in refused)
    warned += await _embedded_warnings(vfs, location, embedded)
    out = "".join(f"{line}\n" for line in lines) if parsed.verbose else ""
    return (encode_text(out) if out else None), IOResult(
        exit_code=1 if refused else 0,
        stderr=encode_text(warned) if warned else None,
    )


async def _embedded_warnings(
    vfs: Files, location: RepoLocation, paths: list[str]
) -> str:
    """git's warning for each embedded repository ``add`` records anew,
    with the advice after the first unless ``advice.addEmbeddedRepo``
    turns it off, and the line saying how to turn it off unless that is
    already set (git 2.47.3). Mirrors TS ``embeddedWarnings``.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        paths (list[str]): the embedded repositories added, in order.
    """
    if not paths:
        return ""
    values = await config_values(vfs, location, b"advice", b"addEmbeddedRepo")
    advise = git_bool(values, "advice.addembeddedrepo", True)
    out = []
    for i, path in enumerate(paths):
        out.append(f"warning: adding embedded git repository: {path}\n")
        if i > 0 or not advise:
            continue
        hint = [
            "You've added another git repository inside your current "
            "repository.",
            "Clones of the outer repository will not contain the contents of",
            "the embedded repository and will not know how to obtain it.",
            "If you meant to add a submodule, use:",
            "",
            f"\tgit submodule add <url> {path}",
            "",
            "If you added this path by mistake, you can remove it from the",
            "index with:",
            "",
            f"\tgit rm --cached {path}",
            "",
            'See "git help submodule" for more information.',
            *(
                []
                if values
                else [
                    'Disable this message with "git config '
                    'advice.addEmbeddedRepo false"'
                ]
            ),
        ]
        out.extend(
            "hint:\n" if not line else f"hint: {line}\n" for line in hint
        )
    return "".join(out)
