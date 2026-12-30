from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass

from mirage.commands.builtin.constants import OTHER_FILESYSTEM
from mirage.commands.builtin.generic.archive.types import Entry, MemberKind
from mirage.commands.builtin.generic.archive.walk import (
    DirProbe,
    OperandWalk,
    link_time,
    recorded_stamp,
    scan_operand,
    stat_operands,
)
from mirage.commands.builtin.generic.tar import constants
from mirage.commands.builtin.generic.tar.types import (
    CreateResult,
    Member,
    Notice,
)
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror, walk_refusal
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.types import PathSpec, StatFn
from mirage.utils.fnmatch import fnmatch
from mirage.utils.path import respell_one
from mirage.view.types import LinkView, MountView


def _refusal(notices: list[str]) -> CreateResult:
    return CreateResult(
        members=(),
        notices=tuple(Notice(line) for line in notices),
        exit_code=constants.CREATE_ERROR_EXIT,
        write=False,
    )


@dataclass(frozen=True, slots=True)
class Exclusion:
    """One ``--exclude`` or ``-X`` pattern and how it was asked to match.

    Args:
        pattern (str): the pattern.
        anchored (bool): only the whole name, not any suffix of it.
        wildcards (bool): its ``*``, ``?`` and ``[`` are wildcards.
    """

    pattern: str
    anchored: bool = False
    wildcards: bool = True


def excluded(name: str, rule: Exclusion) -> bool:
    """Whether GNU's ``--exclude`` pattern matches this member name.

    GNU's exclusion is unanchored: the pattern is tried against the whole
    name and against every suffix that starts at a path component, so
    ``a.txt``, ``d/a.txt`` and ``sub/b.txt`` all match entries under
    ``d``. Wildcards cross slashes (``*/b.txt`` matches ``d/sub/b.txt``),
    which is tar's default for exclusion patterns. A directory's
    trailing slash is not part of what the pattern sees. Info-ZIP's
    ``-x`` is the anchored counterpart, which is why the two are not
    shared.

    Args:
        name (str): the member name, with or without a trailing slash.
        rule (Exclusion): the pattern and how it matches.
    """

    def same(part: str) -> bool:
        if rule.wildcards:
            return fnmatch(part, rule.pattern)
        return part == rule.pattern

    bare = name.rstrip("/")
    if same(bare):
        return True
    if rule.anchored:
        return False
    cut = bare.find("/")
    while cut != -1:
        if same(bare[cut + 1 :]):
            return True
        cut = bare.find("/", cut + 1)
    return False


def pruned(names: list[str], rules: Sequence[Exclusion]) -> list[str]:
    """Drop excluded names and everything beneath an excluded directory.

    GNU does not walk into a directory it excluded, so ``--exclude sub``
    takes ``d/sub/`` and ``d/sub/b.txt`` together. Matching each name in
    isolation would keep the children of a pruned directory.

    Args:
        names (list[str]): member names in walk order.
        rules (Sequence[Exclusion]): the patterns, any of which excludes.
    """
    if not rules:
        return names
    kept: list[str] = []
    cut_dirs: list[str] = []
    for name in names:
        if any(name.startswith(cut) for cut in cut_dirs):
            continue
        if any(excluded(name, rule) for rule in rules):
            if name.endswith("/"):
                cut_dirs.append(name)
            continue
        kept.append(name)
    return kept


def out_of_reach(name: str, rules: Sequence[Exclusion]) -> bool:
    """Whether a name or a directory above it is excluded, so that GNU
    never gets to it and says nothing of what is wrong with it.

    Args:
        name (str): the member name.
        rules (Sequence[Exclusion]): the patterns, any of which excludes.
    """
    parts = name.split("/")
    return any(
        excluded("/".join(parts[:end]), rule)
        for end in range(1, len(parts) + 1)
        for rule in rules
    )


def strip_prefix(spelled: str) -> tuple[str, str]:
    """Split a spelled path into the name tar stores and what it drops.

    tar stores no name that could climb out of the directory it is
    extracted into, so it removes everything through the *last* ``..``
    segment: ``x/../y/f3`` is stored as ``y/f3`` and
    ``/data/sub/../file`` as ``file``. Only when the path has no ``..``
    does the run of leading slashes become the thing removed. A ``.`` segment
    escapes nothing and survives, so ``./file`` is stored verbatim.
    Info-ZIP makes the opposite choice and keeps ``..`` in the member
    name, which is why `zip_cmd` does not share this.

    Args:
        spelled (str): the path as the operand spelled it.

    Returns:
        tuple[str, str]: the name to store, and the prefix removed to
        get it (empty when nothing was removed). Each distinct prefix
        earns one notice naming it.
    """
    segments = spelled.split("/")
    last = -1
    for i, segment in enumerate(segments):
        if segment == "..":
            last = i
    if last >= 0:
        rest = "/".join(segments[last + 1 :])
        prefix = "/".join(segments[: last + 1])
        return rest, prefix + "/" if rest else prefix
    if spelled.startswith("/"):
        name = spelled.lstrip("/")
        return name, spelled[: len(spelled) - len(name)]
    return spelled, ""


def removing_leading(prefix: str, what: str = "member names") -> str:
    """GNU's notice for a prefix it refused to store.

    Args:
        prefix (str): the prefix `strip_prefix` removed.
        what (str): what it was removed from: member names, or the hard
            link targets GNU records a file's name as.
    """
    return f"tar: Removing leading `{prefix}' from {what}"


def _walk_key(path: str) -> str:
    """Where a path falls in a walk that lists a directory before what it
    holds and siblings sorted: its components joined by NUL, which sorts
    below every byte a name holds, so they compare in turn.

    Args:
        path (str): a path under the operand.
    """
    return "\0".join(path.rstrip("/").split("/"))


def member_name(spelled: str, kind: MemberKind, absolute: bool = False) -> str:
    """The name tar records for a path spelled as the operand was typed.

    The traversal prefix is dropped (see `strip_prefix`) and a directory
    carries the trailing slash that tells an extractor it holds no
    content. An operand that is all traversal -- ``tar -cf a.tar ..`` --
    leaves nothing to name, and GNU stores that directory as ``./``.

    Args:
        spelled (str): the path as the operand spelled it.
        kind (MemberKind): what the entry is.
        absolute (bool): -P, the name is stored as it is spelled.
    """
    name = spelled if absolute else strip_prefix(spelled)[0]
    if kind == "dir":
        if not name:
            return "./"
        if not name.endswith("/"):
            return name + "/"
    return name


def cannot(name: str, verb: str, reason: str | None, who: str = "tar") -> str:
    """GNU tar's ``tar: NAME: Cannot VERB: REASON`` diagnostic.

    Args:
        name (str): the operand or member as tar names it.
        verb (str): what failed: ``open``, ``read``, ``stat`` or ``mkdir``.
        reason (str | None): the failure's strerror text.
        who (str): the program signing the line, tar or the compressor
            child it runs.
    """
    return f"{who}: {name}: Cannot {verb}: {reason}"


async def check_directories(
    directories: list[PathSpec], is_dir: DirProbe, stat: StatFn
) -> list[str]:
    """Check each chdir before writing or extracting members.

    Args:
        directories (list[PathSpec]): cumulative -C operands in line order.
        is_dir (DirProbe): directory probe, including implicit directories.
        stat (StatFn): distinguishes a regular file from a missing directory.
    """
    for directory in directories:
        try:
            if directory.walk_error is not None:
                raise walk_refusal(directory)
            if await is_dir(directory):
                continue
            await stat(directory)
            reason = posix_phrase(FsCondition.ENOTDIR)
        except FS_ERRORS as exc:
            reason = fs_strerror(exc) or str(exc)
        return [
            cannot(directory.raw_path, "open", reason),
            constants.FATAL_TRAILER,
        ]
    return []


async def plan_create(
    paths: list[PathSpec],
    *,
    archive: PathSpec,
    exclude: Sequence[Exclusion],
    dereference: bool,
    stat: StatFn,
    walk: OperandWalk,
    is_dir: DirProbe,
    directories: list[PathSpec] | None = None,
    links: LinkView | None = None,
    mounts: MountView | None = None,
    one_file_system: bool = False,
    absolute: bool = False,
    allow_empty: bool = False,
    leading: Sequence[str] = (),
    leading_status: int = 0,
    compressed: bool = False,
    make_archive: Callable[[], Awaitable[None]] | None = None,
    recursion: Sequence[bool] = (),
) -> CreateResult:
    """Decide every member of a new archive, before writing any of it.

    One pass per operand, in the order they were typed, each
    contributing itself and then its subtree. GNU walks a directory
    operand rather than refusing it, and mirage now does too; the one
    deliberate divergence is ordering, since GNU emits siblings in
    readdir order (filesystem-dependent) and this sorts them, the same
    choice ``du`` already documents. Each notice goes where the walk met
    its cause, among the members' names.

    Args:
        paths (list[PathSpec]): the operands, glob-resolved and already
            re-based by any ``-C``.
        archive (PathSpec): the ``-f`` target, so it can be left out of
            itself.
        exclude (Sequence[Exclusion]): the patterns that leave members
            out.
        dereference (bool): ``-h``, archive what a symlink points at.
        stat (StatFn): backend stat, raising when nothing is there.
        walk (OperandWalk): lists the operands' subtrees, by find type.
        is_dir (DirProbe): whether a ``-C`` can be entered.
        directories (list[PathSpec] | None): every ``-C`` the operands
            were based on, in order, checked here because GNU chdirs at
            each one before reading anything.
        links (LinkView | None): the namespace's symlink facts.
        mounts (MountView | None): where the mount boundaries are.
        one_file_system (bool): --one-file-system, asked for, so a mount
            left out goes unreported, as in GNU.
        absolute (bool): -P, names are stored as spelled and no prefix is
            removed from them.
        allow_empty (bool): an archive of no members is what was asked
            for (-r, -u, or a -T list).
        leading (Sequence[str]): what reading the -T lists already said.
        leading_status (int): the status those lines came to.
        compressed (bool): the archive goes through a compressor, which
            hides it from the walk's check that it is not its own member.
        make_archive (Callable[[], Awaitable[None]] | None): opens the
            archive empty before the walk, as GNU does, so the walk meets
            it; None for one that already stands.
        recursion (Sequence[bool]): for each operand, whether its subtree
            goes in with it; one typed after ``--no-recursion`` goes in
            alone. An operand past the end takes its subtree.
    """
    if not paths and not allow_empty:
        return _refusal([constants.EMPTY_ARCHIVE, constants.USAGE_HINT])
    directory_errors = await check_directories(directories or [], is_dir, stat)
    if directory_errors:
        return _refusal(directory_errors)
    if make_archive is not None:
        await make_archive()
    members: list[Member] = []
    notices = [Notice(line) for line in leading]
    dropped: list[str] = []
    exit_code = leading_status
    # GNU records the name a file goes by, the first time it meets the file,
    # for a run that may meet it twice: one naming more than one operand or
    # following links. It says once for each prefix such a name lost.
    linking = len(paths) > 1 or dereference
    linked: list[str] = []
    known: set[str] = set()

    def say(line: str) -> None:
        notices.append(Notice(line, len(members)))

    def announce(spelled: str) -> None:
        prefix = "" if absolute else strip_prefix(spelled)[1]
        if prefix and prefix not in dropped:
            dropped.append(prefix)
            say(removing_leading(prefix))

    alone = {id(path) for path, below in zip(paths, recursion) if not below}
    stat_operand = stat_operands(
        stat,
        paths,
        links,
        mounts,
        walk.reads,
        lambda path: id(path) not in alone,
    )
    for index, path in enumerate(paths):
        if path.walk_error is not None:
            # The walk refused the operand before tar ran (the empty
            # name, a link loop), so nothing is there to scan; the prefix
            # it would strip is still announced first, as for any operand
            # it cannot stat.
            if path.raw_path == "":
                say(constants.EMPTY_MEMBER)
            announce(path.raw_path.rstrip("/") or path.raw_path)
            say(cannot(path.raw_path, "stat", fs_strerror(walk_refusal(path))))
            exit_code = constants.CREATE_ERROR_EXIT
            continue
        # GNU strips a trailing slash off the operand before naming the
        # member, and re-adds one only for a member that really is a
        # directory: `tar -cf a.tar dlink/` stores `dlink`, the symlink,
        # exactly as `tar -cf a.tar dlink` does.
        raw = path.raw_path.rstrip("/") or path.raw_path
        base = path.virtual.rstrip("/") or "/"
        scan = await scan_operand(
            path,
            stat=stat_operand,
            walk=walk.subtree,
            links=links,
            mounts=mounts,
            dereference=dereference,
            recurse=index >= len(recursion) or recursion[index],
        )
        # GNU announces the prefix it refuses to store before it reports
        # what it could not read, and keeps both in operand order -- a
        # later operand's notice must not jump ahead of an earlier
        # operand's error. The operand's own spelling carries the prefix
        # even when nothing under it can be archived, which is why
        # `tar -cf a.tar sub/../missing` still announces `sub/../`.
        announce(raw)
        # Each name is then stripped on its own, so one operand can owe
        # two notices: `tar -cf a.tar ..` drops `..` from the directory
        # and `../` from everything under it.
        named: list[tuple[str, str, Entry]] = []
        closed = {
            problem.path for problem in scan.problems if problem.unreadable
        }
        for entry in scan.entries:
            if entry.kind == "dir" and entry.name_path in closed:
                continue
            spelled = respell_one(entry.name_path, base, raw)
            named.append(
                (member_name(spelled, entry.kind, absolute), spelled, entry)
            )
        heard: list[tuple[str, str]] = []
        for problem in scan.problems:
            shown = respell_one(problem.path, base, raw)
            # A link followed onto another mount is a crossing too, which
            # --one-file-system leaves unreported, as in GNU.
            if one_file_system and problem.reason == OTHER_FILESYSTEM:
                continue
            if out_of_reach(member_name(shown, "file", absolute), exclude):
                continue
            if problem.unreadable:
                # A directory the walk could not open: GNU names it,
                # leaves it out of the archive, and fails the run.
                line = cannot(shown, "open", problem.reason)
                exit_code = constants.CREATE_ERROR_EXIT
            elif not problem.fatal:
                line = f"tar: {shown}: {problem.reason}"
            elif not scan.missing and problem.reason == posix_phrase(
                FsCondition.ENOENT
            ):
                line = f"tar: {shown}: {constants.VANISHED}"
                exit_code = max(exit_code, constants.VANISHED_EXIT)
            else:
                line = cannot(shown, "stat", problem.reason)
                exit_code = constants.CREATE_ERROR_EXIT
            heard.append((_walk_key(problem.path), line))
        if scan.missing:
            for _, line in heard:
                say(line)
            continue
        for crossing in [] if one_file_system else scan.crossings:
            shown = member_name(
                respell_one(crossing, base, raw), "dir", absolute
            )
            heard.append(
                (_walk_key(crossing), f"tar: {shown}: {OTHER_FILESYSTEM}")
            )
        heard.sort(key=lambda item: item[0])
        told = 0
        keep = set(pruned([name for name, _, _ in named], exclude))
        for name, spelled, entry in named:
            key = _walk_key(entry.name_path)
            while told < len(heard) and heard[told][0] < key:
                say(heard[told][1])
                told += 1
            announce(spelled)
            if name not in keep:
                continue
            read = entry.read
            if (
                not compressed
                and archive.raw_path != "-"
                and read is not None
                and read.virtual == archive.virtual
            ):
                say(f"tar: {spelled}: {constants.SELF_DUMP}")
                continue
            mtime, mode, _ = await recorded_stamp(
                stat, read or entry.stamped, entry.found
            )
            if entry.kind == "link":
                mtime = link_time(links, entry.name_path)
            members.append(
                Member(
                    name=name,
                    kind=entry.kind,
                    path=entry.read,
                    target=entry.target,
                    spelled=spelled,
                    size=entry.size,
                    mtime=mtime,
                    mode=mode,
                )
            )
            source = read.virtual if read is not None else entry.name_path
            if linking and entry.kind == "file" and source not in known:
                known.add(source)
                lost = "" if absolute else strip_prefix(spelled)[1]
                if lost and lost not in linked:
                    linked.append(lost)
                    say(removing_leading(lost, "hard link targets"))
        for _, line in heard[told:]:
            say(line)
    return CreateResult(
        members=tuple(members), notices=tuple(notices), exit_code=exit_code
    )
