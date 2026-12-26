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

from collections.abc import Sequence
from dataclasses import dataclass, replace

from dulwich.index import IndexEntry
from dulwich.objects import ObjectID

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
    IgnoredPathsError,
    NothingSpecifiedError,
    PathspecError,
    SubmodulePathspecError,
    UnbornEmbeddedError,
    UnindexableFileError,
    UnknownPathspecError,
)
from mirage.commands.cli.builtin.git.ignore import IgnoreStack, load_ignores
from mirage.commands.cli.builtin.git.index_file import (
    read_index,
    still_stats,
    with_fingerprint,
    write_index,
)
from mirage.commands.cli.builtin.git.io import (
    entry_bytes,
    lstat,
    stat_of,
)
from mirage.commands.cli.builtin.git.objects import store_blob
from mirage.commands.cli.builtin.git.pathspec import (
    decoded,
    matched,
    pattern_roots,
    repo_relative,
    under,
    visible_entries,
)
from mirage.commands.cli.builtin.git.repo import config_values
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.types import (
    IndexState,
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
    """

    every: bool
    update: bool
    force: bool
    verbose: bool = False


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


def keep_addable(
    paths: set[str], tracked: set[str], ignores: IgnoreStack
) -> set[str]:
    """Drop the paths an ignore rule covers, keeping tracked ones.

    Ignore rules govern untracked files only, so a file already in the
    index stays stageable however the rules read.

    Args:
        paths (set[str]): candidate paths, repository-relative.
        tracked (set[str]): paths the index already holds.
        ignores (IgnoreStack): the repository's ignore rules.
    """
    return {
        path
        for path in paths
        if path in tracked or not ignores.is_ignored(path)
    }


def _update_scope(
    location: RepoLocation,
    start: str,
    tracked: set[str],
    present: set[str],
    operands: Sequence[str],
) -> set[str]:
    """Which tracked paths ``-u`` operands select.

    ``-u`` restages what the index already holds, so an operand narrows
    that set rather than adding to it: an untracked file under one is
    still not staged. git tells two misses apart and so does this. An
    operand naming nothing at all is a fatal about the pathspec, and one
    naming something the working tree has but the index does not is a
    fatal about git not knowing it. Pinned against git 2.50.1.

    Args:
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        tracked (set[str]): repository-relative paths the index holds.
        present (set[str]): repository-relative paths the walk found.
        operands (Sequence[str]): the pathspecs as typed.
    """
    selected: set[str] = set()
    for operand in operands:
        target = repo_relative(location, start, operand)
        hits = matched(tracked, target)
        if not hits and not matched(present, target):
            raise PathspecError(operand)
        if not hits:
            raise UnknownPathspecError(operand, fatal=True)
        selected |= hits
    return selected


async def _resolve(
    vfs: Files,
    location: RepoLocation,
    start: str,
    operands: Sequence[str],
    found: WorkTree,
    tracked: set[str],
    linked: set[str],
    ignores: IgnoreStack,
    force: bool,
) -> tuple[set[str], set[str]]:
    """Turn path operands into the paths to stage and to unstage.

    An operand that names nothing in either the working tree or the
    index is git's fatal. Naming an ignored file outright is a different
    refusal, and only applies when it is named outright: expanding a
    directory quietly leaves its ignored files alone, because asking for
    a directory is not asking for the things in it that were excluded.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        operands (Sequence[str]): the pathspecs as typed.
        found (WorkTree): what the walk of the working tree found.
        tracked (set[str]): repository-relative paths the index holds.
        linked (set[str]): the tracked paths that are gitlinks.
        ignores (IgnoreStack): the repository's ignore rules.
        force (bool): whether ``-f`` was given.
    """
    present = set(found.files)
    stage: set[str] = set()
    remove: set[str] = set()
    ignored: list[str] = []
    for operand in operands:
        target = repo_relative(location, start, operand)
        # A path inside an embedded repository is that repository's to
        # stage: git refuses it under a gitlink the index holds and
        # passes over it otherwise (git 2.47.3).
        holder = next((r for r in found.repos if under(target, r)), None)
        gitlink = next((p for p in linked if under(target, p)), None)
        if gitlink is not None:
            raise SubmodulePathspecError(operand, gitlink)
        if holder is not None:
            if holder in tracked:
                raise SubmodulePathspecError(operand, holder)
            continue
        # A gitlink with no repository there (a submodule never checked
        # out) has nothing to stage.
        if target in linked and target not in found.repos:
            continue
        repos = matched(set(found.repos), target)
        for repo in repos:
            if force or repo in tracked or f"{repo}/" in found.untracked:
                stage.add(repo)
            elif repo == target:
                ignored.append(target)
        gone = matched(tracked, target) - present - linked - repos
        if target in repos:
            continue
        if target in present:
            if force or target in tracked or not ignores.is_ignored(target):
                stage.add(target)
            else:
                ignored.append(target)
            continue
        hits = {
            path
            for path in matched(present, target)
            if not any(under(path, at) for at in linked)
        }
        if hits or gone or repos:
            stage |= hits if force else keep_addable(hits, tracked, ignores)
            remove |= gone
            continue
        info = await stat_of(vfs, location.worktree.join(target))
        if info is None or info.type is FileType.DIRECTORY:
            raise PathspecError(operand)
        found.files[target] = info
        stage.add(target)
    if ignored:
        raise IgnoredPathsError(ignored)
    return stage, remove


async def stage_changes(
    vfs: Files,
    location: RepoLocation,
    state: IndexState,
    found: WorkTree,
    stage: set[str],
    remove: set[str],
) -> list[str]:
    """Hash the staged paths into the index and drop the removed ones.

    Returns what ``-v`` prints, in git's order: first the paths the
    index already held whose content or mode changed, a removal among
    them, then the new paths, each group sorted. A path restaged
    unchanged is not named (pinned against git 2.50).

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index, updated in place.
        found (WorkTree): what the walk of the working tree found.
        stage (set[str]): repository-relative paths to stage.
        remove (set[str]): repository-relative paths to unstage.
    """
    changed: list[tuple[str, str]] = []
    added: list[str] = []
    mounts = mount_view(vfs)
    for path in sorted(stage):
        before = state.entries.get(encode_text(path))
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
        sha = await store_blob(vfs, location.commondir, data)
        info = found.files[path]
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
        changed.append((path, "remove"))
    return [f"{verb} '{path}'" for path, verb in sorted(changed)] + [
        f"add '{path}'" for path in added
    ]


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
    an untracked one stays untracked.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index, updated in place.
    """
    tracked = decoded(visible_entries(location, state.entries))
    found = await scan(vfs, location, tracked, UNTRACKED_NO)
    present = set(found.files) | set(found.repos)
    linked = await _standing_gitlinks(vfs, location, state, tracked)
    await stage_changes(
        vfs,
        location,
        state,
        found,
        tracked & present,
        tracked - present - linked,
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
    start = start_point(fl).virtual
    # ``-f`` walks ignored directories too, as git enters them for it.
    found = await scan(
        vfs,
        location,
        tracked,
        UNTRACKED_ALL,
        parsed.force,
        roots=pattern_roots(
            (repo_relative(location, start, text) for text in texts),
            literal=True,
        ),
        gitlinks=frozenset(
            path
            for path in tracked
            if (entry := state.entries.get(encode_text(path))) is not None
            and entry.mode == GITLINK
        ),
    )
    ignores = await load_ignores(vfs, location.commondir, location.worktree)
    present = set(found.files) | set(found.repos)
    linked = await _standing_gitlinks(vfs, location, state, tracked)
    if parsed.update:
        scope = (
            _update_scope(
                location,
                start,
                tracked,
                present,
                texts,
            )
            if texts
            else tracked
        )
        stage = scope & present
        remove = scope - present - linked
    elif parsed.every and not texts:
        # A file under a gitlink is its repository's, whatever stands there.
        own = {
            path
            for path in found.files
            if not any(under(path, at) for at in linked)
        }
        stage = (
            own | set(found.repos)
            if parsed.force
            else keep_addable(own, tracked, ignores)
        )
        stage |= {
            path
            for path in found.repos
            if parsed.force or path in tracked or f"{path}/" in found.untracked
        }
        remove = tracked - present - linked
    else:
        stage, remove = await _resolve(
            vfs,
            location,
            start,
            texts,
            found,
            tracked,
            linked,
            ignores,
            parsed.force,
        )
    held = set(state.entries)
    lines = await stage_changes(vfs, location, state, found, stage, remove)
    await write_index(vfs, location.gitdir, state)
    embedded = [
        path
        for path in sorted(stage)
        if path in found.repos and encode_text(path) not in held
    ]
    warned = await _embedded_warnings(vfs, location, embedded)
    out = "".join(f"{line}\n" for line in lines) if parsed.verbose else ""
    return (encode_text(out) if out else None), IOResult(
        stderr=encode_text(warned) if warned else None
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
