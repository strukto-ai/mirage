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
from dataclasses import dataclass, field

from mirage.commands.cli.builtin.git.constants import GIT_DIR, GITLINK
from mirage.commands.cli.builtin.git.errors import (
    GitError,
    MoveOverlapError,
    MoveRefusedError,
    NotADirectoryDestinationError,
    RenameFailedError,
    SparsePathsError,
    UsageError,
)
from mirage.commands.cli.builtin.git.index_file import (
    displaced,
    read_index,
    write_index,
)
from mirage.commands.cli.builtin.git.io import (
    LeadingDirs,
    blocking_ancestor,
    is_directory,
    is_link,
    lstat,
    read_names,
    remove_file,
    rename_path,
    stat_of,
)
from mirage.commands.cli.builtin.git.pathspec import (
    repo_relative,
    under,
    visible_path,
)
from mirage.commands.cli.builtin.git.seen import check_rules, refuse_escapes
from mirage.commands.cli.builtin.git.session import opened
from mirage.commands.cli.builtin.git.submodules import (
    check_modules,
    edit_section,
    pointers,
    stage_modules,
    tie,
)
from mirage.commands.cli.builtin.git.types import IndexState, RepoLocation
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    require_vfs,
    start_point,
    verb_usage,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.context.session_context import session_visibility
from mirage.core.api.base import BackendClient
from mirage.errors.classify import classify
from mirage.errors.fs import eacces
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import decode_text, encode_text
from mirage.types import FileType, PathSpec
from mirage.utils.hidden import move_reveals
from mirage.workspace.files import Files

# git's own wording for each way a source can be refused, in the shape
# ``fatal: <reason>, source=<src>, destination=<dst>``.
BAD_SOURCE = "bad source"
INTO_ITSELF = "can not move directory into itself"
DESTINATION_EXISTS = "destination exists"
DESTINATION_ALREADY_EXISTS = "destination already exists"
NO_DESTINATION_DIRECTORY = "destination directory does not exist"
DESTINATION_NOT_A_DIRECTORY = "destination is not a directory"
BEYOND_A_LINK = "destination is beyond a symbolic link"
CANNOT_OVERWRITE = "Cannot overwrite"
SOURCE_DIRECTORY_EMPTY = "source directory is empty"
NOT_UNDER_VERSION_CONTROL = "not under version control"
MULTIPLE_SOURCES = "multiple sources for the same target"
CONFLICTED = "conflicted"
# Not wording but a case of its own: a skip-worktree file that is not there,
# which git answers with advice.
SKIPPED = "skipped"
UNSTAGED_MODULES = (
    "Please stage your changes to .gitmodules or stash them to proceed"
)


@dataclass(frozen=True, slots=True)
class MvFlags:
    """The parsed shape of a ``git mv`` invocation.

    Args:
        force (bool): ``-f``, overwrite an existing destination file.
        skip (bool): ``-k``, skip a source that cannot move rather than
            refusing the line.
        dry_run (bool): ``-n``, report what would move and move nothing.
        verbose (bool): ``-v``, print one line per move, as ``-n`` does,
            and say what ``-f`` overwrites.
        sparse (bool): ``--sparse``, move skip-worktree entries whose file
            is not there.
    """

    force: bool
    skip: bool
    dry_run: bool
    verbose: bool
    sparse: bool = False


def parse_flags(fl: FlagView) -> MvFlags:
    """Read the raw mv flag kwargs into a frozen struct.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    return MvFlags(
        force=fl.as_bool("force"),
        skip=fl.as_bool("k"),
        dry_run=fl.as_bool("dry_run"),
        verbose=fl.as_bool("verbose"),
        sparse=fl.as_bool("sparse"),
    )


@dataclass(slots=True)
class Move:
    """One path to move and where it goes.

    A folder is one, and so is each entry in it, which git checks as if it
    had been named itself.

    Args:
        source (str): repository-relative path being moved.
        destination (str): repository-relative path it moves to, ending in
            a slash where the line asks for a folder that is not there.
        parent (Move | None): the folder it goes with, None for a path the
            line names.
        folder (bool): a folder, which has no entry of its own.
        absent (bool): a skip-worktree entry whose file is not there, so
            that only the entry moves.
        submodule (bool): another repository's folder.
        beyond (bool): a folder that lands beyond a symlink, where git
            moves no file.
        pointers (list[tuple[str, PathSpec]]): the git directories that
            name a submodule's folder (``pointers``).
        failed (bool): a rename that failed, which ``-k`` goes on past.
    """

    source: str
    destination: str
    parent: "Move | None" = None
    folder: bool = False
    absent: bool = False
    submodule: bool = False
    beyond: bool = False
    pointers: list[tuple[str, PathSpec]] = field(default_factory=list)
    failed: bool = False


def spanning(vfs: Files, path: PathSpec, landing: PathSpec) -> bool:
    """Whether renaming a path would leave a mount behind.

    A mount nested in the repository is served by another VFS, and
    the rename op reaches only the backend holding the parent path: that
    backend cannot see the child's keys, so it moves everything except
    them and the index is then re-keyed onto files that never moved. The
    mount root itself is the same problem one level up, since the table
    still points at the old prefix. Neither is something the verb can
    repair afterwards, so both are refused before anything moves.

    The destination is the same fault read from the other end, and it
    catches an ordinary file the first two questions pass: the op is
    bound to the backend serving the source, so a landing another mount
    serves is written into the source's backend at a path it does not
    own. The file is then hidden behind the other mount while the index
    names the new path, which is the same broken pair one level down.

    Args:
        vfs (Files): the session's files.
        path (PathSpec): absolute virtual path of the source.
        landing (PathSpec): absolute virtual path the source moves to.
    """
    if vfs.is_mount(path) or bool(vfs.submounts(path)):
        return True
    there = vfs.mount_of(landing)
    return there is not None and vfs.mount_of(path) != there


def entries_below(
    location: RepoLocation, state: IndexState, folder: Move
) -> list[Move] | None:
    """What moves with a folder: each path the index holds in it, or None
    where the session does not see one of them, before or after.

    The rename takes every file along, so leaving such an entry out would
    leave it at a path that no longer exists.

    Args:
        location (RepoLocation): the discovered repository.
        state (IndexState): the index.
        folder (Move): the folder.
    """
    prefix = encode_text(folder.source) + b"/"
    found = []
    held = {*state.entries, *state.conflicts}
    for path in sorted(path for path in held if path.startswith(prefix)):
        source = decode_text(path)
        landing = folder.destination + source[len(folder.source) :]
        if not visible_path(location, source) or not visible_path(
            location, landing
        ):
            return None
        found.append(Move(source, landing, folder))
    return found


async def unreachable(
    vfs: Files, location: RepoLocation, destination: str, dirs: LeadingDirs
) -> str | None:
    """Why git would put no file at a free name, or None: a symlink stands
    above it, or no folder does (git 2.56).

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        destination (str): the name, repository-relative.
        dirs (LeadingDirs): the folders the line has looked at.
    """
    landing = location.worktree.join(destination)
    above = await blocking_ancestor(vfs, location.worktree, destination, dirs)
    if above is None:
        return None if dirs.may_hold(landing) else NO_DESTINATION_DIRECTORY
    if await is_link(vfs, above):
        return BEYOND_A_LINK
    if above.virtual == landing.parent.virtual:
        return DESTINATION_NOT_A_DIRECTORY
    return NO_DESTINATION_DIRECTORY


async def check(
    vfs: Files,
    location: RepoLocation,
    state: IndexState,
    move: Move,
    claimed: set[str],
    dirs: LeadingDirs,
    flags: MvFlags,
    warned: list[str],
) -> str | None:
    """Why a path cannot move, in git's own order of refusals, or None.

    What it learns about the path on the way is noted on the move. Pinned
    against git 2.56.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index.
        move (Move): the move, filled in.
        claimed (set[str]): where the files before this one land.
        dirs (LeadingDirs): the folders the line has looked at.
        flags (MvFlags): the parsed flags.
        warned (list[str]): what the verb says on stderr, added to.

    Raises:
        GitError: a refusal ``-k`` does not go on past.
    """
    source = location.worktree.join(move.source)
    entry = state.entries.get(encode_text(move.source))
    info = await lstat(vfs, source) if move.source else None
    if info is None:
        if entry is None or not entry.skip_worktree:
            return BAD_SOURCE
        if not visible_path(location, move.source):
            return BAD_SOURCE
        move.absent = True
        if move.parent is None and not flags.sparse:
            return SKIPPED
    if move.destination == move.source or under(move.destination, move.source):
        return INTO_ITSELF
    slashed = move.destination.endswith("/")
    # Nothing is below a folder's new name, which was found to be free.
    target = None
    if move.destination and move.parent is None:
        landing = location.worktree.join(move.destination.rstrip("/"))
        target = await lstat(vfs, landing)
    if info is not None and info.type is FileType.DIRECTORY:
        if target is not None:
            return DESTINATION_ALREADY_EXISTS
        if entry is None:
            move.folder = True
            reason = await unreachable(vfs, location, move.destination, dirs)
            move.beyond = reason == BEYOND_A_LINK
            return None
        if entry.mode != GITLINK:
            raise GitError(
                f"Directory {move.source} is in index and no submodule?"
            )
        await check_modules(vfs, location, state, UNSTAGED_MODULES)
        move.submodule = True
        move.pointers = await pointers(vfs, source, move.source)
        return None
    if entry is None:
        if encode_text(move.source) in state.conflicts:
            return CONFLICTED
        return NOT_UNDER_VERSION_CONTROL
    if move.absent:
        # An entry moved alone is in the way of no file, but of another
        # entry.
        if (
            flags.sparse
            and not flags.force
            and encode_text(move.destination) in state.entries
            and visible_path(location, move.destination)
        ):
            return DESTINATION_EXISTS
    elif target is not None and not slashed:
        if not flags.force:
            return DESTINATION_EXISTS
        if target.type is FileType.DIRECTORY:
            return CANNOT_OVERWRITE
        if flags.verbose:
            warned.append(f"warning: overwriting '{move.destination}'\n")
    elif move.parent is not None and move.parent.beyond:
        return BEYOND_A_LINK
    elif move.parent is None and not slashed:
        reason = await unreachable(vfs, location, move.destination, dirs)
        if reason is not None:
            return reason
    if move.destination in claimed:
        return MULTIPLE_SOURCES
    return NO_DESTINATION_DIRECTORY if slashed else None


def overlapping(moves: list[Move]) -> tuple[str, str] | None:
    """The first path a line names that sits inside a folder it names too.

    git reads this off the whole line once every path has passed its own
    checks, which is why a path with a fault of its own is still refused
    for that fault first, and why ``-k`` passing over one takes it out of
    this comparison too. The pair reported is the first folder in operand
    order and the first path under it, named child first whatever order the
    line put them in.

    Args:
        moves (list[Move]): the moves planned.

    Returns:
        tuple: the path inside the other and the folder holding it, or None
        when no path sits inside another.
    """
    named = [move for move in moves if move.parent is None]
    for move in named:
        if not move.folder:
            continue
        for other in named:
            if under(other.source, move.source):
                return other.source, move.source
    return None


def operand_path(
    location: RepoLocation, start: str, operand: str, kept: str = ""
) -> str:
    """An operand relative to the repository.

    One that ends in a dot (``.``, ``p/q/..``) keeps a slash after the
    folder it comes to. The index holds nothing by such a name, so git
    never moves the folder a line stands in (git 2.50.1).

    Args:
        location (RepoLocation): the discovered repository.
        start (str): absolute virtual path git is running in.
        operand (str): the operand as typed.
        kept (str): the slash, where a typed one is kept too.
    """
    path = repo_relative(location, start, operand)
    dotted = posixpath.basename(operand.rstrip("/")) in (".", "..")
    slashed = dotted or bool(kept) and operand.endswith(kept)
    return f"{path}/" if path and slashed else path


async def plan(
    vfs: Files,
    location: RepoLocation,
    state: IndexState,
    start: str,
    operands: Sequence[str],
    flags: MvFlags,
    lines: list[str],
    warned: list[str],
) -> list[Move]:
    """Decide every move before making any, which is git's order too.

    The last operand is the destination. With several sources it has to be
    a directory that exists; with one, an existing directory takes the
    source under its own name and anything else is the new name.

    The entries of a folder join the end of the list, so a path the line
    names later is refused before one in a folder it named first. ``-k``
    passes over the paths that cannot move, one in a folder keeping its
    entry where it is while the folder goes.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index.
        start (str): absolute virtual path git is running in.
        operands (Sequence[str]): the operands as typed.
        flags (MvFlags): the parsed flags.
        lines (list[str]): what the verb prints, added to.
        warned (list[str]): what the verb says on stderr, added to.

    Raises:
        SparsePathsError: a skip-worktree file is not there, and neither
            ``--sparse`` nor ``-k`` was given.
    """
    destination = repo_relative(location, start, operands[-1])
    sources = [
        operand_path(location, start, operand) for operand in operands[:-1]
    ]
    # A slash after a link stands for the folder the link leads to.
    look = stat_of if operands[-1].endswith("/") else lstat
    target = await look(vfs, location.worktree.join(destination))
    into = destination == "" or (
        target is not None and target.type is FileType.DIRECTORY
    )
    # Only a folder takes a new name with a slash after it.
    if not into and not (
        len(sources) == 1
        and await is_directory(vfs, location.worktree.join(sources[0]))
    ):
        destination = operand_path(location, start, operands[-1], "/")
    if len(sources) > 1 and not into:
        raise NotADirectoryDestinationError(destination)
    listed = [
        Move(
            source,
            posixpath.join(destination, posixpath.basename(source))
            if into
            else destination,
        )
        for source in sources
    ]
    moves: list[Move] = []
    outside: list[str] = []
    claimed: set[str] = set()
    dirs = LeadingDirs()
    for move in listed:
        if flags.dry_run:
            lines.append(
                f"Checking rename of '{move.source}' to '{move.destination}'\n"
            )
        reason = await check(
            vfs, location, state, move, claimed, dirs, flags, warned
        )
        if move.absent and not flags.sparse and reason in (None, SKIPPED):
            outside.append(move.source)
        if reason == SKIPPED:
            continue
        below: list[Move] | None = []
        if reason is None and move.folder:
            below = entries_below(location, state, move)
            if below is None:
                reason = posix_phrase(FsCondition.EACCES)
            elif not below:
                reason = SOURCE_DIRECTORY_EMPTY
        if (
            reason is None
            and (move.folder or move.submodule)
            and move_reveals(
                session_visibility(),
                location.worktree.join(move.source).virtual,
                location.worktree.join(move.destination).virtual,
            )
        ):
            reason = posix_phrase(FsCondition.EACCES)
        if (
            reason is None
            and move.parent is None
            and spanning(
                vfs,
                location.worktree.join(move.source),
                location.worktree.join(move.destination),
            )
        ):
            # Last, after every check git itself makes, so a source git
            # would refuse anyway is refused in git's own words. git has no
            # word for a mount, mirage's own boundary, so the refusal
            # borrows the kernel's EBUSY for a rename it will not perform.
            if flags.skip:
                continue
            raise RenameFailedError(
                move.source, move.destination, FsCondition.EBUSY
            )
        if reason is not None:
            if flags.skip:
                continue
            raise MoveRefusedError(reason, move.source, move.destination)
        if not move.folder and not move.submodule:
            claimed.add(move.destination)
        # One listing answers for every file in a folder, where a mount
        # may have to be asked about each.
        for parent in sorted(
            {posixpath.dirname(m.source) for m in below or []}
        ):
            await read_names(vfs, location.worktree.join(parent))
        listed += below or []
        moves.append(move)
    # After the per-source loop rather than inside it, which is git's
    # order. ``-k`` does not reach it, since an overlap is not a rename
    # this source could survive being skipped for: moving the directory
    # first is what makes the other source disappear.
    overlap = overlapping(moves)
    if overlap is not None:
        raise MoveOverlapError(overlap[0], overlap[1])
    if outside:
        refused = SparsePathsError(outside)
        if not flags.skip:
            raise refused
        warned.append(f"{refused}\n")
    return moves


async def admit(
    vfs: Files,
    location: RepoLocation,
    state: IndexState,
    moves: Sequence[Move],
) -> None:
    """Refuse moves of a path kept from the session, or to one.

    Asked before the first file moves, so a refusal leaves nothing half
    moved and no file taken away for ``-f``. A new name takes the place of
    no hidden entry (``displaced``).

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index as read.
        moves (Sequence[Move]): the moves planned.
    """
    for move in moves:
        if move.parent is not None and not move.absent:
            continue
        for name in (move.source, move.destination):
            check_rules(location, name)
            if not visible_path(location, name):
                raise eacces(location.worktree.join(name))
        if move.folder or move.submodule:
            await refuse_escapes(
                vfs,
                location.worktree.join(move.source),
                location.worktree.join(move.destination),
            )
        for below, gitdir in move.pointers:
            # Both are written once the folder has moved.
            pointer = posixpath.join(move.destination, below, GIT_DIR)
            check_rules(location, pointer)
            config = gitdir.join("config").virtual
            check_rules(
                location, posixpath.relpath(config, location.worktree.virtual)
            )
    displaced(
        location,
        state.entries,
        [encode_text(move.destination) for move in moves if not move.folder],
    )


async def rename(
    vfs: Files, location: RepoLocation, move: Move, force: bool
) -> None:
    """Move a file or a folder in the working tree.

    Through the mount's own rename, so a folder carries its untracked files
    along.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        move (Move): the move to make.
        force (bool): whether ``-f`` was given, which removes a file
            already at the destination first.

    Raises:
        RenameFailedError: the mount could not do it.
    """
    source = location.worktree.join(move.source)
    destination = location.worktree.join(move.destination)
    if force and not move.folder and not move.submodule:
        await remove_file(vfs, destination)
    try:
        await rename_path(vfs, source, destination)
    except PermissionError:
        raise
    except (OSError, ValueError) as exc:
        reason = classify(exc)
        if reason is None and isinstance(exc, OSError):
            raise
        raise RenameFailedError(
            move.source, move.destination, reason or FsCondition.ENOENT
        ) from exc


async def apply(
    vfs: Files,
    location: RepoLocation,
    state: IndexState,
    moves: Sequence[Move],
    flags: MvFlags,
    lines: list[str],
    warned: list[str],
) -> None:
    """Make the moves in the working tree and the index.

    The entries are re-keyed with their blob ids and modes untouched. That
    is what lets ``status`` read the result as a rename rather than a
    delete beside an add.

    A rename that fails ends the line, and with ``-k`` only what it would
    have moved stays. git 2.50.1 deletes a folder whose rename failed under
    ``-k``, untracked files and all, and moves its entries; here the folder
    and its entries stay as they were.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.
        state (IndexState): the index, updated in place.
        moves (Sequence[Move]): the moves planned.
        flags (MvFlags): the parsed flags.
        lines (list[str]): what the verb prints, added to.
        warned (list[str]): what the verb says on stderr, added to.
    """
    edited = False
    for move in moves:
        if move.parent is not None and move.parent.failed:
            continue
        if flags.verbose or flags.dry_run:
            lines.append(f"Renaming {move.source} to {move.destination}\n")
        if flags.dry_run:
            continue
        if move.parent is None and not move.absent:
            try:
                await rename(vfs, location, move, flags.force)
            except RenameFailedError:
                if not flags.skip:
                    raise
                move.failed = True
                continue
        if move.submodule:
            if await edit_section(
                vfs, location, state, move.source, move.destination, warned
            ):
                edited = True
            folder = location.worktree.join(move.destination)
            for below, gitdir in move.pointers:
                at = folder.join(below) if below else folder
                await tie(vfs, at, gitdir, warned)
        if move.folder:
            continue
        landing = encode_text(move.destination)
        state.entries[landing] = state.entries.pop(encode_text(move.source))
        # The stages of whatever was standing at the destination go with
        # it: git's own answer is one stage-0 entry holding the source, and
        # write_index would lay the stages back over it.
        state.conflicts.pop(landing, None)
    if edited:
        await stage_modules(vfs, location, state)


async def mv(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Move or rename a file or directory, and stage the move.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the operands.
        ctx (Context): the line's context; git reads its repository
            through ``ctx.vfs``.
    """
    vfs = require_vfs(ctx)
    fl = FlagView(ctx.flags)
    check_switches(ctx, texts)
    flags = parse_flags(fl)
    if len(texts) < 2:
        raise UsageError("", verb_usage(ctx))
    repo, location = await opened(ctx, fl, work_tree=True)
    state = await read_index(vfs, location.gitdir)
    lines: list[str] = []
    warned: list[str] = []
    try:
        moves = await plan(
            vfs,
            location,
            state,
            start_point(fl).virtual,
            texts,
            flags,
            lines,
            warned,
        )
        if not flags.dry_run:
            await admit(vfs, location, state, moves)
        await apply(vfs, location, state, moves, flags, lines, warned)
    except GitError as exc:
        exc.report, exc.warned = "".join(lines), "".join(warned)
        raise
    if not flags.dry_run:
        await write_index(vfs, location, state)
    return encode_text("".join(lines)) or None, IOResult(
        stderr=encode_text("".join(warned)) or None
    )
