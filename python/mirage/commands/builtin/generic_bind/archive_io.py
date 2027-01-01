import logging
from functools import partial

from mirage.commands.builtin.generic.archive.types import Walked
from mirage.commands.builtin.generic.archive.walk import (
    DirProbe,
    OperandWalk,
)
from mirage.commands.builtin.generic_bind.files import (
    CommandFiles,
    dispatched_call,
)
from mirage.commands.builtin.utils.tree import before_full_walk
from mirage.core.generic.find import walk_find
from mirage.core.generic.types import FindArgs, Type
from mirage.runtime.types import DispatchFn
from mirage.types import FileType, PathSpec, ReaddirFn, StatFn
from mirage.view.types import ChildMounts, MountView
from mirage.workspace.planner.types import FirstRead, ReadTree, WalkCall
from mirage.workspace.planner.walk import (
    SiblingReads,
    first_read,
    tree_walk,
)

logger = logging.getLogger(__name__)


async def _walk_with(
    readdir: ReaddirFn,
    stat: StatFn,
    dispatch: DispatchFn | None,
    command: str,
    path: PathSpec,
    find_type: str,
) -> Walked:
    """One subtree listing, filtered to files or to directories.

    Reuses find's walk so an archiver classifies an entry exactly the
    way find does (through stat, never by name). The two calls a
    directory operand makes share one readdir cache, so the second is
    answered from the index instead of the backend. A directory the
    walk could not open rides along, so the archiver can report it the
    way GNU does instead of silently leaving its contents out. The
    files listed are every file the archiver reads, so the mount that
    owns ``path`` may refuse the walk before they are listed.

    Args:
        readdir (ReaddirFn): the walk's readdir.
        stat (StatFn): the walk's stat.
        dispatch (DispatchFn | None): the command's dispatcher, which
            asks the mount's ``before_full_walk``.
        command (str): tar or zip.
        path (PathSpec): the operand to walk.
        find_type (str): "d" or "f".
    """
    if find_type == "f":
        await before_full_walk(dispatch, path, command, directory=True)
    unreadable: list[str] = []
    rows = walk_find(
        path,
        readdir=readdir,
        stat=stat,
        args=FindArgs(tree=Type(find_type)),
        unreadable=unreadable,
    )
    paths = sorted([row async for run in rows for row in run])
    return Walked(paths=tuple(paths), unreadable=tuple(unreadable))


async def _is_dir_with(
    stat: StatFn, readdir: ReaddirFn, path: PathSpec
) -> bool:
    """Whether a path is a directory an archiver could chdir into.

    Two channels, because a stat miss alone is not absence: on a prefix
    store a directory is the set of keys under it and nothing answers
    stat for it, so a readdir that returns anything is the second and
    deciding opinion.

    Args:
        stat (StatFn): the probe's stat.
        readdir (ReaddirFn): the probe's readdir.
        path (PathSpec): the candidate directory.
    """
    try:
        return (await stat(path)).type == FileType.DIRECTORY
    except (FileNotFoundError, NotADirectoryError, ValueError):
        logger.debug("archive: %s does not stat; asking readdir", path.virtual)
    try:
        return bool(await readdir(path))
    except (FileNotFoundError, NotADirectoryError, ValueError) as exc:
        logger.debug(
            "archive: %s is not a directory on either channel: %r",
            path.virtual,
            exc,
        )
        return False


def _listings(
    mounts: MountView | None, read_tree: ReadTree | None
) -> SiblingReads:
    """The listings an archiver's walk reads ahead: one after another on a
    mount that lists from its own store.

    Args:
        mounts (MountView | None): the mount boundaries.
        read_tree (ReadTree | None): what the walk asks for each operand as
            one subtree with, listing a level at a time below one whose
            mount declines; a lone operand's goes out beside its stat,
            unless its mount is asked before any walk. None for a walk a
            level at a time.
    """
    width = None if mounts is None else mounts.concurrent_reads
    local = None if mounts is None else mounts.local

    def paced(virtual: str) -> int:
        if width is None or (local is not None and local(virtual)):
            return 1
        return width(virtual)

    at_once = None if width is None else paced
    levels = SiblingReads(at_once)
    if read_tree is None:
        return levels
    ahead = first_read(read_tree, mounts)

    async def known(path: PathSpec) -> bool:
        return (
            mounts is None
            or mounts.answers is None
            or mounts.answers(path.virtual, "before_full_walk")
            or await ahead.known(path)
        )

    return SiblingReads(
        at_once,
        whole=True,
        levels=levels,
        first=FirstRead(read_tree, lambda path: -1, known),
    )


def walk_of(
    files: CommandFiles,
    dispatch: DispatchFn | None,
    command: str,
    mounts: MountView | None = None,
) -> OperandWalk:
    """The subtree listing tar and zip both walk with.

    Args:
        files (CommandFiles): the command's files.
        dispatch (DispatchFn | None): the command's dispatcher, which
            asks the mount's ``before_full_walk``.
        command (str): tar or zip.
        mounts (MountView | None): the mount boundaries.
    """
    whole = files.answers("read_tree")
    reads = _listings(mounts, files.read_tree if whole else None)
    # tar and zip read their files once the walk has planned the archive,
    # so the walk keeps every subtree whole for the read-ahead to follow.
    readdir, stat = tree_walk(
        files.read_tree,
        files.readdir,
        files.stat,
        whole,
        subtree_limit=-1,
        reads=reads,
    )
    return OperandWalk(
        partial(_walk_with, readdir, stat, dispatch, command), reads
    )


def is_dir_of(files: CommandFiles) -> DirProbe:
    """The directory probe tar's ``-C`` check uses.

    Args:
        files (CommandFiles): the command's files.
    """
    return partial(_is_dir_with, files.stat, files.readdir)


async def _own_listing(
    readdir: WalkCall, owed: ChildMounts | None, path: PathSpec
) -> list[str]:
    """One directory as its own backend lists it, through the dispatcher.

    The dispatcher adds the names the namespace owes a directory (nested
    mount roots and symlinks) to every listing. The archive scan adds
    those itself, from the same tables, and a walk that followed one
    would descend into a link's target under the link's name or into a
    mount the scan must not cross, so they are left to the scan.

    Args:
        readdir (WalkCall): the relay's listing.
        owed (ChildMounts | None): the names the namespace owes a
            directory; None lists everything the dispatcher does.
        path (PathSpec): the directory to list.
    """
    entries = await readdir(path)
    if owed is None:
        return list(entries)
    names = set(owed(path.virtual))
    return [
        entry
        for entry in entries
        if entry.rstrip("/").rsplit("/", 1)[-1] not in names
    ]


def relay_walk_of(
    dispatch: DispatchFn,
    owed: ChildMounts | None,
    command: str,
    read_tree: ReadTree | None = None,
    mounts: MountView | None = None,
) -> OperandWalk:
    """The subtree listing tar and zip walk with when a line spans mounts.

    Every directory is listed on the mount that owns it, so operands
    from several mounts go into one archive, and find's walk classifies
    what it lists exactly as it does on one backend.

    Args:
        dispatch (DispatchFn): the workspace op dispatcher.
        owed (ChildMounts | None): the names the namespace owes a
            directory, which the scan merges itself.
        command (str): tar or zip.
        read_tree (ReadTree | None): the walk's subtree read
            (``dispatched_read_tree``); None lists every directory.
        mounts (MountView | None): the mount boundaries.
    """
    reads = _listings(mounts, read_tree)
    readdir, stat = tree_walk(
        read_tree,
        partial(dispatched_call, dispatch, "readdir"),
        partial(dispatched_call, dispatch, "stat"),
        subtree_limit=-1,
        reads=reads,
    )
    return OperandWalk(
        partial(
            _walk_with,
            partial(_own_listing, readdir, owed),
            stat,
            dispatch,
            command,
        ),
        reads,
    )


def relay_is_dir_of(dispatch: DispatchFn) -> DirProbe:
    """The directory probe tar's ``-C`` check uses when a line spans mounts.

    Args:
        dispatch (DispatchFn): the workspace op dispatcher.
    """
    return partial(
        _is_dir_with,
        partial(dispatched_call, dispatch, "stat"),
        partial(dispatched_call, dispatch, "readdir"),
    )
