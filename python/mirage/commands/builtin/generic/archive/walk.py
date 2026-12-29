import logging
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass

from mirage.commands.builtin.generic.archive.types import (
    Entry,
    MemberKind,
    Problem,
    Scan,
    Walked,
)
from mirage.commands.builtin.utils.links import link_location
from mirage.errors.classify import classify
from mirage.errors.constants import FS_ERRORS
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.io.yield_budget import YieldBudget
from mirage.types import LINK_TARGET_KEY, FileStat, FileType, PathSpec, StatFn
from mirage.utils.dates import stat_epoch
from mirage.utils.key_prefix import mount_key
from mirage.utils.path import CycleError
from mirage.utils.stat_view import posix_mode
from mirage.view.types import LinkView, MountView
from mirage.workspace.planner.walk import SiblingReads

# A mount boundary is a filesystem boundary, so both archivers stop at
# one and say so in GNU tar's --one-file-system wording. Descending would
# archive by accident exactly what the mount-root refusal forbids on
# purpose.
OTHER_FILESYSTEM = "file is on a different filesystem; not dumped"
logger = logging.getLogger(__name__)

WalkFn = Callable[[PathSpec, str], Awaitable[Walked]]
DirProbe = Callable[[PathSpec], Awaitable[bool]]


@dataclass(frozen=True, slots=True)
class OperandWalk:
    """How an archiver lists the operands of one line: ``subtree`` lists one,
    and ``reads`` holds the listings read ahead of it, which run on past its
    end into the operands after it. Whoever makes one closes ``reads`` once
    the last operand is scanned.
    """

    subtree: WalkFn
    reads: SiblingReads


def _link_target(stat: FileStat) -> str:
    target = stat.extra.get(LINK_TARGET_KEY)
    return target if isinstance(target, str) else ""


def _child_spec(virtual: str, root: PathSpec) -> PathSpec:
    """A PathSpec for a walked descendant of one operand.

    The walk reports absolute virtual paths; reading their bytes needs
    the backend key too, which is the virtual path with this mount's
    prefix removed.

    Args:
        virtual (str): the descendant's absolute virtual path.
        root (PathSpec): the operand it was walked from.
    """
    cut = len(root.virtual.rstrip("/")) - len(root.vfs_path.strip("/"))
    prefix = root.virtual[:cut].rstrip("/")
    return PathSpec(
        virtual=virtual,
        directory=virtual[: virtual.rfind("/") + 1] or "/",
        vfs_path=mount_key(virtual, prefix),
        raw_path=virtual,
    )


def _same_mount(mounts: MountView | None, one: str, other: str) -> bool:
    """Whether two virtual paths are served by the same mount.

    Args:
        mounts (MountView | None): where the mount boundaries are;
            None (outside a workspace) means there is only one mount.
        one (str): a virtual path.
        other (str): another virtual path.
    """
    if mounts is None:
        return True
    return mounts.root_of(one) == mounts.root_of(other)


async def _subtree(
    root: PathSpec,
    base: str,
    name_base: str,
    walk: WalkFn,
    links: LinkView | None,
    mounts: MountView | None,
) -> tuple[list[Entry], list[str], list[str]]:
    """Every entry under one directory, named under ``name_base``.

    Three sources have to be merged because no single one can see them
    all: the backend walk (files and directories), the namespace (its
    symlinks, which a walk for either kind passes over), and the mount
    table (a nested mount, whose keys live in another VFS entirely).

    ``base`` and ``name_base`` differ only when a link is being followed:
    the walk runs over the target while the members keep the link's own
    name.

    Args:
        root (PathSpec): the operand, for backend keys.
        base (str): absolute virtual path actually walked.
        name_base (str): absolute virtual path the members are named
            under.
        walk (WalkFn): subtree listing, by find type.
        links (LinkView | None): the namespace's symlink facts.
        mounts (MountView | None): where the mount boundaries are.

    Returns:
        tuple: the entries, the virtual path of each mount root that
        stopped the walk, and the virtual path of each directory the
        walk could not open.
    """
    walked = _child_spec(base, root) if base != root.virtual else root
    found: dict[str, tuple[MemberKind, str]] = {}
    dirs = await walk(walked, "d")
    for virtual in dirs.paths:
        if virtual.rstrip("/") != base:
            found[virtual.rstrip("/")] = ("dir", "")
    files = await walk(walked, "f")
    for virtual in files.paths:
        found[virtual.rstrip("/")] = ("file", "")
    # Named under name_base like the entries, once each (both listings
    # meet the same refusal).
    unreadable = [
        name_base.rstrip("/") + u.rstrip("/")[len(base.rstrip("/")) :]
        for u in dict.fromkeys((*dirs.unreadable, *files.unreadable))
    ]
    if links is not None:
        for virtual, stat in links.subtree(base):
            found[virtual.rstrip("/")] = ("link", _link_target(stat))
    # Two lists, because pruning and naming are different questions. A
    # mount the session cannot see still shadows the parent backend's
    # keys, so every descendant prunes; only the ones it may be told
    # about become a member and a "different filesystem" warning, since
    # both hand back the name a hide exists to withhold.
    crossings = mounts.descendants(base) if mounts is not None else []
    visible_crossings = (
        mounts.visible_descendants(base) if mounts is not None else []
    )
    for crossing in visible_crossings:
        # The mountpoint itself is still an entry, exactly as GNU's
        # --one-file-system keeps the directory and drops its contents.
        found[crossing.rstrip("/")] = ("dir", "")
    below = [c.rstrip("/") + "/" for c in crossings]
    entries: list[Entry] = []
    for virtual, (kind, target) in found.items():
        if any(virtual.startswith(c) for c in below):
            continue
        named = name_base.rstrip("/") + virtual[len(base.rstrip("/")) :]
        entries.append(
            Entry(
                name_path=named,
                kind=kind,
                target=target,
                read=_child_spec(virtual, root) if kind == "file" else None,
                stamped=_child_spec(virtual, root) if kind == "dir" else None,
            )
        )
    entries.sort(key=lambda entry: entry.name_path)
    return entries, [c.rstrip("/") for c in visible_crossings], unreadable


def _stat_problem(exc: OSError | ValueError) -> str:
    """The phrase a member whose stat failed is reported with.

    A plain file in its chain or a refusal keeps its errno; anything else
    reads as missing. Mirrors TS ``statProblem``.

    Args:
        exc (OSError | ValueError): the failed stat's error.
    """
    return posix_phrase(classify(exc) or FsCondition.ENOENT)


def _leads_back(
    links: LinkView, root: PathSpec, virtual: str, target: str
) -> bool:
    """Whether a link leads to a directory its own name runs through.

    Args:
        links (LinkView): the namespace's symlink facts.
        root (PathSpec): the operand the name was walked from.
        virtual (str): the link's name, below or at the operand.
        target (str): the directory it resolves to.
    """
    base = root.virtual.rstrip("/") or "/"
    above = virtual
    while above != base:
        above = above.rpartition("/")[0] or "/"
        if links.resolve(above) == target:
            return True
    return False


async def _follow(
    virtual: str,
    root: PathSpec,
    stat: StatFn,
    walk: WalkFn,
    links: LinkView | None,
    mounts: MountView | None,
    recurse: bool,
) -> tuple[list[Entry], list[str], str, list[str]]:
    """What dereferencing puts in the archive in place of one symlink.

    The member keeps the link's own name and takes the target's content,
    which is what dereferencing means. The entries can be links in turn,
    for the caller to follow. Two links resolving to the same file are not
    a loop and both are archived. A chain ``resolve`` refuses is ELOOP,
    and so is a link back to a directory its own name runs through, which
    is where the real tools diverge: GNU tar follows one until its disk or
    its stack is full, and Info-ZIP until the kernel stops it 40 links
    down. Both archivers stop at the first turn here, as ``find -L`` does,
    with everything the loop holds already archived once.

    Args:
        virtual (str): the link's absolute virtual path, under the names
            of the links followed to it.
        root (PathSpec): the operand, for backend keys.
        stat (StatFn): backend stat.
        walk (WalkFn): subtree listing, by find type.
        links (LinkView | None): the namespace's symlink facts.
        mounts (MountView | None): where the mount boundaries are.
        recurse (bool): whether a target directory contributes its
            contents as well as itself.

    Returns:
        tuple: the entries, why anything was skipped, why the link was
        unreachable at all (empty when it was reached), and the
        directories below the target the walk could not open.
    """
    if links is None:
        return [], [], "", []
    try:
        target = links.resolve(virtual)
    except CycleError:
        return [], [], posix_phrase(FsCondition.ELOOP), []
    if not _same_mount(mounts, virtual, target):
        return [], [OTHER_FILESYSTEM], "", []
    spec = _child_spec(target, root)
    try:
        target_stat = await stat(spec)
    except (
        FileNotFoundError,
        NotADirectoryError,
        PermissionError,
        ValueError,
    ) as exc:
        return [], [], _stat_problem(exc), []
    if target_stat.type != FileType.DIRECTORY:
        return (
            [
                Entry(
                    name_path=virtual,
                    kind="file",
                    read=spec,
                    size=target_stat.size,
                )
            ],
            [],
            "",
            [],
        )
    if not recurse:
        return [Entry(name_path=virtual, kind="dir", stamped=spec)], [], "", []
    if _leads_back(links, root, virtual, target):
        return [], [], posix_phrase(FsCondition.ELOOP), []
    entries, crossings, unreadable = await _subtree(
        root, target, virtual, walk, links, mounts
    )
    reasons = [OTHER_FILESYSTEM] * len(crossings)
    return (
        [Entry(name_path=virtual, kind="dir", stamped=spec), *entries],
        reasons,
        "",
        unreadable,
    )


def _unreadable_problems(closed: list[str]) -> list[Problem]:
    """The problems for directories a walk could not open.

    A rule refused each one. tar prints the reason after "Cannot open: "
    and fails the run; Info-ZIP stores the directory and is silent.

    Args:
        closed (list[str]): their absolute virtual paths, walk order.
    """
    return [
        Problem(
            path=virtual,
            reason=posix_phrase(FsCondition.EACCES),
            unreadable=True,
        )
        for virtual in closed
    ]


def stat_operands(
    stat: StatFn,
    paths: Sequence[PathSpec],
    links: LinkView | None,
    mounts: MountView | None,
    reads: SiblingReads,
    descends: Callable[[PathSpec], bool],
) -> StatFn:
    """``stat`` for a line's operands, asked together as the first is, as
    many at a time as their mount takes. A link's own row is the
    namespace's, so no mount is asked for one. The directories among them
    are the ones ``reads`` lists ahead.

    Args:
        stat (StatFn): backend stat, raising when nothing is there.
        paths (Sequence[PathSpec]): the operands, in the order scanned.
        links (LinkView | None): the namespace's symlink facts.
        mounts (MountView | None): where the mount boundaries are.
        reads (SiblingReads): the listings the walk reads ahead.
        descends (Callable[[PathSpec], bool]): whether a directory operand
            contributes its contents as well as itself.
    """
    if mounts is None:
        return stat
    alone = {path.virtual for path in paths if not descends(path)}
    return reads.stats(
        stat,
        [
            path
            for path in paths
            if path.walk_error is None
            and (links is None or links.stat_at(path.virtual) is None)
        ],
        opens=lambda virtual, _: virtual not in alone,
        root_of=mounts.root_of,
    )


async def scan_operand(
    path: PathSpec,
    *,
    stat: StatFn,
    walk: WalkFn,
    links: LinkView | None = None,
    mounts: MountView | None = None,
    dereference: bool = False,
    recurse: bool = True,
) -> Scan:
    """Everything one operand contributes to an archive.

    This is the whole of what tar and zip share: which paths go in, what
    each one is, and which of them could not be reached. The two formats
    disagree about the defaults, not the traversal, so both are
    parameters: tar stores a symlink unless ``-h`` says to follow it and
    always descends, zip follows unless ``-y`` says otherwise and only
    descends under ``-r``.

    Args:
        path (PathSpec): the operand, glob-resolved and already re-based
            by any directory option.
        stat (StatFn): backend stat, raising when nothing is there.
        walk (WalkFn): subtree listing, by find type.
        links (LinkView | None): the namespace's symlink facts.
        mounts (MountView | None): where the mount boundaries are.
        dereference (bool): archive what a symlink points at rather than
            the link.
        recurse (bool): whether a directory contributes its contents as
            well as itself.
    """
    base = path.virtual.rstrip("/") or "/"
    entries: list[Entry] = []
    crossings: list[str] = []
    problems: list[Problem] = []
    link_stat = links.stat_at(path.virtual) if links is not None else None
    if link_stat is not None and not dereference:
        entries.append(
            Entry(name_path=base, kind="link", target=_link_target(link_stat))
        )
    elif link_stat is not None:
        followed, why, unreachable, closed = await _follow(
            base, path, stat, walk, links, mounts, recurse
        )
        if unreachable:
            return Scan(
                problems=(Problem(path=base, reason=unreachable, fatal=True),),
                missing=True,
            )
        entries.extend(followed)
        problems.extend(Problem(path=base, reason=reason) for reason in why)
        problems.extend(_unreadable_problems(closed))
    else:
        try:
            root_stat = await stat(path)
        except (
            FileNotFoundError,
            NotADirectoryError,
            PermissionError,
            ValueError,
        ) as exc:
            reason = _stat_problem(exc)
            return Scan(
                problems=(Problem(path=base, reason=reason, fatal=True),),
                missing=True,
            )
        if root_stat.type != FileType.DIRECTORY:
            entries.append(
                Entry(
                    name_path=base,
                    kind="file",
                    read=path,
                    size=root_stat.size,
                    found=root_stat,
                )
            )
        else:
            entries.append(
                Entry(
                    name_path=base, kind="dir", stamped=path, found=root_stat
                )
            )
            if recurse:
                try:
                    below, crossings, closed = await _subtree(
                        path, base, base, walk, links, mounts
                    )
                except FS_ERRORS as exc:
                    # The operand itself would not open: it is reported
                    # as a directory below it would be.
                    below, crossings, closed = [], [], []
                    problems.append(
                        Problem(
                            path=base,
                            reason=posix_phrase(
                                classify(exc) or FsCondition.EACCES
                            ),
                            unreadable=True,
                        )
                    )
                entries.extend(below)
                problems.extend(_unreadable_problems(closed))
    if dereference and links is not None:
        expanded: list[Entry] = []
        budget = YieldBudget()
        # What a link leads to takes its place, links of its own included.
        left = entries[::-1]
        while left:
            await budget.run()
            entry = left.pop()
            if entry.kind != "link":
                expanded.append(entry)
                continue
            followed, why, unreachable, closed = await _follow(
                entry.name_path, path, stat, walk, links, mounts, recurse
            )
            if unreachable:
                problems.append(
                    Problem(
                        path=entry.name_path, reason=unreachable, fatal=True
                    )
                )
                continue
            left.extend(reversed(followed))
            problems.extend(
                Problem(path=entry.name_path, reason=reason) for reason in why
            )
            problems.extend(_unreadable_problems(closed))
        entries = expanded
    return Scan(
        entries=tuple(entries),
        crossings=tuple(crossings),
        problems=tuple(problems),
    )


def link_time(links: LinkView | None, name: str) -> int | None:
    """When a link itself last changed; None where no time is kept.

    Args:
        links (LinkView | None): the namespace's symlink facts.
        name (str): the link's absolute virtual path.
    """
    link = None if links is None else links.stat_at(link_location(links, name))
    return None if link is None else stat_epoch(link.modified)


async def recorded_stamp(
    stat: StatFn, path: PathSpec | None, row: FileStat | None = None
) -> tuple[int | None, int | None, int | None]:
    """What an archive records of a file or a directory from its stat:
    its modification time, permission bits and size, none where the
    backend keeps them not.

    Args:
        stat (StatFn): backend stat.
        path (PathSpec | None): the file or directory; None for a link.
        row (FileStat | None): its stat, where the scan kept one.
    """
    if path is None:
        return None, None, None
    if row is None:
        try:
            row = await stat(path)
        except FS_ERRORS as exc:
            logger.debug("no stamp for %s: %s", path.virtual, exc)
            return None, None, None
    return stat_epoch(row.modified), posix_mode(row) & 0o7777, row.size
