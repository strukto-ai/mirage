import logging
import posixpath
from collections.abc import (
    Awaitable,
    Callable,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from dataclasses import dataclass, field, replace
from datetime import timezone, tzinfo
from functools import partial
from itertools import accumulate

from mirage.commands.builtin.generic.archive.extract import extract_dest
from mirage.commands.builtin.generic.archive.walk import DirProbe, OperandWalk
from mirage.commands.builtin.generic.tar import constants
from mirage.commands.builtin.generic.tar.create import (
    Exclusion,
    cannot,
    check_directories,
    plan_create,
)
from mirage.commands.builtin.generic.tar.types import Notice
from mirage.commands.builtin.utils.links import (
    dispatch_of,
    links_of,
    mount_view,
)
from mirage.commands.builtin.utils.output import format_records
from mirage.commands.builtin.utils.paths import virtual_key
from mirage.commands.builtin.utils.stream_host import (
    StreamHost,
    hosted_stream,
)
from mirage.commands.spec import SPECS
from mirage.commands.spec.constants import OPERAND
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.types import Context
from mirage.context import session_umask
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror, walk_refusal
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.rs.errors import StreamRefusal
from mirage.rs.scan import refused
from mirage.rs.stream import open_stream
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import byte_view, decode_text
from mirage.types import (
    Follow,
    JsonValue,
    LineFacts,
    PathSpec,
    ReadStreamFn,
    SetAttrFields,
    StatFn,
)
from mirage.utils.dates import parse_date_expr_async, stat_epoch
from mirage.utils.timezone import zone_from_env
from mirage.view.types import LinkView, MountView

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class TarFlags:
    create: bool = False
    list_only: bool = False
    codec: str | None = None
    verbose: int = 0
    deref: bool = False
    to_stdout: bool = False
    archive: PathSpec | None = None
    directories: tuple[PathSpec, ...] = ()
    typed: tuple[tuple[str, str], ...] = ()
    exclude: tuple["Exclusion | _ExcludeFile", ...] = ()
    lists_after: tuple[int, ...] = ()
    one_file_system: bool = False
    append: bool = False
    update: bool = False
    delete: bool = False
    # -d compares each member with what stands in its place.
    diff: bool = False
    # -A adds other archives' blocks to this one.
    catenate: bool = False
    auto_compress: bool = False
    absolute: bool = False
    preserve: bool = False
    touch: bool = False
    numeric: bool = False
    mtime: str | None = None
    files_from: tuple[PathSpec, ...] = ()
    null: bool = False
    wildcards: bool | None = None
    unanchored: bool = False
    recursion: tuple[bool, ...] = ()
    lists_recursion: tuple[bool, ...] = ()
    lists_at: tuple[int, ...] = ()
    # For each operand and each -T list, the list read after the last
    # --recursion or --no-recursion typed before it, whose own such lines
    # carry on to it; None where a typed one, or none, decides.
    carried: tuple[int | None, ...] = ()
    lists_carried: tuple[int | None, ...] = ()
    unused: tuple[str, ...] = ()

    @property
    def sources(self) -> bool:
        """Whether the operands are files to archive."""
        return self.create or self.append or self.update


@dataclass(frozen=True, slots=True)
class _ExcludeFile:
    """A ``-X`` list, and how its patterns match.

    Args:
        path (PathSpec): the list.
        anchored (bool): as ``Exclusion``.
        wildcards (bool): as ``Exclusion``.
    """

    path: PathSpec
    anchored: bool
    wildcards: bool


_MODES = (
    "create",
    "extract",
    "list",
    "append",
    "update",
    "delete",
    "diff",
    "catenate",
)
_CODECS = ("gzip", "bzip2", "xz")
_TYPED = (
    *_MODES,
    "strip_components",
    "file",
    *_CODECS,
    "keep_old_files",
    "overwrite",
    "skip_old_files",
    "sort",
    "owner",
    "group",
    "transform",
    "absolute_names",
)
_MATCHING = (
    "exclude",
    "exclude_from",
    "exclude_vcs",
    "wildcards",
    "no_wildcards",
    "anchored",
    "no_anchored",
)


def _typed_config(typed: tuple[tuple[str, str], ...]) -> list[JsonValue]:
    """The options the tar engine reads, each text as a byte view.

    Args:
        typed (tuple[tuple[str, str], ...]): ``[name, text]`` as typed.
    """
    return [[name, byte_view(text)] for name, text in typed]


def parse_flags(flags: Mapping[str, FlagValue]) -> TarFlags | IOResult:
    """tar's flags, refused by the tar engine as argp refuses them.

    Args:
        flags (Mapping[str, FlagValue]): the parsed flag bag.

    Returns:
        TarFlags | IOResult: the flags, or tar's refusal, exit 2.
    """
    fl = FlagView(flags, spec=SPECS["tar"])
    archive = fl.raw("file")
    typed = tuple(
        (
            name,
            archive.raw_path
            if name == "file" and isinstance(archive, PathSpec)
            else text,
        )
        for name, text in fl.texts(*_TYPED)
    )
    top = None
    for _, value in fl.occurrences("one_top_level"):
        top = "" if value is True else value or None
    if isinstance(top, str):
        typed += (("one_top_level", top),)
    try:
        open_stream("tar", {"typed": _typed_config(typed)})
    except StreamRefusal as refusal:
        return refused(refusal)
    rules: list[Exclusion | _ExcludeFile] = []
    lists = iter(fl.as_paths("exclude_from"))
    anchored, wildcards = False, True
    wildcards_typed: bool | None = None
    unanchored = False
    for name, text in fl.texts(*_MATCHING):
        if name == "exclude":
            rules.append(Exclusion(text, anchored, wildcards))
        elif name == "exclude_from":
            rules.append(_ExcludeFile(next(lists), anchored, wildcards))
        elif name == "exclude_vcs":
            rules.extend(
                Exclusion(vcs, False, False) for vcs in constants.VCS_NAMES
            )
        elif name in ("wildcards", "no_wildcards"):
            wildcards_typed = wildcards = name == "wildcards"
        else:
            anchored = name == "anchored"
            unanchored = name == "no_anchored"
    lists_after: list[int] = []
    changes = 0
    for name, _ in fl.texts("directory", "files_from"):
        if name == "directory":
            changes += 1
        else:
            lists_after.append(changes)
    recursion: list[bool] = []
    lists_recursion: list[bool] = []
    lists_at: list[int] = []
    # The positional options typed since the last name, which hold for
    # no name if the line ends there.
    unused: list[str] = []
    recursive = True
    carried: list[int | None] = []
    lists_carried: list[int | None] = []
    last_list: int | None = None
    entered = iter(fl.as_paths("directory"))
    for name, value in fl.occurrences(
        OPERAND,
        "recursion",
        "no_recursion",
        "files_from",
        "exclude",
        "directory",
    ):
        if name == OPERAND:
            recursion.append(recursive)
            carried.append(last_list)
            unused = []
        elif name == "files_from":
            lists_recursion.append(recursive)
            lists_at.append(len(recursion))
            lists_carried.append(last_list)
            last_list = len(lists_carried) - 1
            unused = []
        elif name == "exclude":
            unused.append(f"--exclude '{value}'")
        elif name == "directory":
            unused.append(f"-C '{next(entered).raw_path}'")
        elif value is True:
            recursive = name == "recursion"
            last_list = None
            unused.append("--recursion" if recursive else "--no-recursion")
    return TarFlags(
        create=fl.as_bool("create"),
        list_only=fl.as_bool("list"),
        codec=next((codec for codec in _CODECS if fl.as_bool(codec)), None),
        verbose=fl.as_int("verbose") or 0,
        deref=fl.as_bool("dereference"),
        to_stdout=fl.as_bool("to_stdout"),
        archive=archive if isinstance(archive, PathSpec) else None,
        directories=tuple(fl.as_paths("directory")),
        typed=typed,
        exclude=tuple(rules),
        lists_after=tuple(lists_after),
        one_file_system=fl.as_bool("one_file_system"),
        append=fl.as_bool("append"),
        update=fl.as_bool("update"),
        delete=fl.as_bool("delete"),
        diff=fl.as_bool("diff"),
        catenate=fl.as_bool("catenate"),
        auto_compress=fl.as_bool("auto_compress"),
        absolute=fl.as_bool("absolute_names"),
        preserve=fl.as_bool("preserve_permissions"),
        touch=fl.as_bool("touch"),
        numeric=fl.as_bool("numeric_owner"),
        mtime=fl.as_str("mtime"),
        files_from=tuple(fl.as_paths("files_from")),
        null=fl.as_bool("null"),
        wildcards=wildcards_typed,
        recursion=tuple(recursion),
        lists_recursion=tuple(lists_recursion),
        lists_at=tuple(lists_at),
        carried=tuple(carried),
        lists_carried=tuple(lists_carried),
        unused=tuple(unused),
        unanchored=unanchored,
    )


async def _whole(
    path: PathSpec, stream: ReadStreamFn, stdin: ByteSource | None
) -> bytes:
    """A list file's bytes, standard input for ``-``.

    Args:
        path (PathSpec): the list.
        stream (ReadStreamFn): reads a file.
        stdin (ByteSource | None): standard input.
    """
    if path.raw_path == "-":
        return await materialize(stdin)
    return await materialize(stream(path))


async def _exclusions(
    flags: TarFlags, stream: ReadStreamFn, stdin: ByteSource | None
) -> list[Exclusion] | str:
    """The patterns that leave members out, each ``-X`` list read, or
    the line a list that cannot be read ends the run with.

    Args:
        flags (TarFlags): the parsed flags.
        stream (ReadStreamFn): reads a list.
        stdin (ByteSource | None): standard input.
    """
    rules: list[Exclusion] = []
    for rule in flags.exclude:
        if isinstance(rule, Exclusion):
            rules.append(rule)
            continue
        try:
            data = await _whole(rule.path, stream, stdin)
        except FS_ERRORS as exc:
            return f"tar: {rule.path.raw_path}: {fs_strerror(exc)}"
        rules.extend(
            Exclusion(pattern, rule.anchored, rule.wildcards)
            for pattern in decode_text(data).split("\n")
            if pattern
        )
    return rules


@dataclass(frozen=True, slots=True)
class _Names:
    """What the ``-T`` lists named.

    Args:
        names (list[tuple[str, PathSpec]]): each name and the directory
            it is read in.
        recursion (list[bool]): for each name, whether it reaches what
            lies under it.
        at (list[int]): for each name, how many operands the line typed
            before its list.
        finals (list[bool]): for each list, whether a name reaches what
            lies under it once the list's own lines have been read.
        notices (list[str]): what reading them said.
        status (int): the status those lines came to.
        failure (str | None): the line a list that cannot be read ends the
            run with.
    """

    names: list[tuple[str, PathSpec]]
    notices: list[str]
    status: int
    failure: str | None = None
    recursion: list[bool] = field(default_factory=list)
    at: list[int] = field(default_factory=list)
    finals: list[bool] = field(default_factory=list)


async def _listed_names(
    flags: TarFlags,
    stream: ReadStreamFn,
    stdin: ByteSource | None,
    directories: list[PathSpec],
    cwd: PathSpec,
) -> _Names:
    """The names in every ``-T`` list: a line each, blank lines passed
    over, or one per NUL under ``--null``. A line that starts with a dash
    is an option, of which mirage reads ``-CDIR``, ``--directory=DIR``,
    ``--recursion`` and ``--no-recursion``; the last two hold for the
    names after them, and past the list until the line types another.

    Args:
        flags (TarFlags): the parsed flags.
        stream (ReadStreamFn): reads a list.
        stdin (ByteSource | None): standard input.
        directories (list[PathSpec]): each ``-C`` of the line, in order.
        cwd (PathSpec): the working directory.
    """
    names: list[tuple[str, PathSpec]] = []
    recursion: list[bool] = []
    at: list[int] = []
    notices: list[str] = []
    finals: list[bool] = []
    status = 0
    for source, changes, typed, typed_before, carried in zip(
        flags.files_from,
        flags.lists_after,
        flags.lists_recursion,
        flags.lists_at,
        flags.lists_carried,
        strict=True,
    ):
        recursive = typed if carried is None else finals[carried]
        try:
            data = await _whole(source, stream, stdin)
        except IsADirectoryError as exc:
            logger.debug("tar: -T %s: %s", source.raw_path, exc)
            finals.append(recursive)
            continue
        except FS_ERRORS as exc:
            failure = cannot(source.raw_path, "stat", fs_strerror(exc))
            return _Names([], [], 0, failure)
        base = directories[changes - 1] if changes else cwd
        separator = b"\0" if flags.null else b"\n"
        for number, raw in enumerate(data.split(separator), start=1):
            if not raw:
                continue
            line = decode_text(raw)
            if flags.null or not line.startswith("-"):
                names.append((line, base))
                recursion.append(recursive)
                at.append(typed_before)
            elif line.startswith("--directory="):
                base = PathSpec.from_str_path(
                    line[len("--directory=") :], cwd=base
                )
            elif line.startswith("-C") and len(line) > 2:
                base = PathSpec.from_str_path(line[2:].lstrip(), cwd=base)
            elif line in ("--recursion", "--no-recursion"):
                recursive = line == "--recursion"
            else:
                notices.append(
                    f"tar: {source.raw_path}:{number}: unrecognized option"
                )
                status = constants.CREATE_ERROR_EXIT
        finals.append(recursive)
    return _Names(
        names, notices, status, recursion=recursion, at=at, finals=finals
    )


def _reaches_of(listed: _Names, flags: TarFlags) -> list[bool]:
    """Whether each operand reaches what lies under it: as the options
    typed before it say, or as the ``-T`` list read after them left it.
    A list that could not be read ends the line, whatever it would have left.

    Args:
        listed (_Names): what the lists named.
        flags (TarFlags): the parsed flags.
    """
    if listed.failure is not None:
        return list(flags.recursion)
    reaches = []
    for at, typed in enumerate(flags.recursion):
        carried = flags.carried[at] if at < len(flags.carried) else None
        reaches.append(typed if carried is None else listed.finals[carried])
    return reaches


def _typed_order(
    listed: _Names,
    named: list[PathSpec],
    paths: list[PathSpec],
    flags: TarFlags,
) -> tuple[list[PathSpec], list[bool]]:
    """The names to archive in the order the line gave them, a ``-T``
    list's where the list was typed, and whether each reaches what lies
    under it.

    Args:
        listed (_Names): what the lists named.
        named (list[PathSpec]): each listed name as an operand.
        paths (list[PathSpec]): the operands.
        flags (TarFlags): the parsed flags.
    """
    operands: list[PathSpec] = []
    recursion: list[bool] = []
    reaches = _reaches_of(listed, flags)
    taken = 0
    for index in range(len(paths) + 1):
        while taken < len(named) and listed.at[taken] <= index:
            operands.append(named[taken])
            recursion.append(listed.recursion[taken])
            taken += 1
        if index < len(paths):
            operands.append(paths[index])
            recursion.append(index >= len(reaches) or reaches[index])
    return operands, recursion


def matched(flags: TarFlags, counts: Sequence[int]) -> TarFlags:
    """The flags once each typed operand has become the paths it matched,
    a glob's several: every match keeps the ``--no-recursion`` its word
    was typed under, and a ``-T`` list its place among them. Flags that
    hold another count of operands than the paths came from (the names
    ``-t``, ``-x`` and ``--delete`` take, which are no paths) stay as
    they are.

    Args:
        flags (TarFlags): the parsed flags, a recursion flag an operand.
        counts (Sequence[int]): how many paths each typed operand became.
    """
    if len(counts) != len(flags.recursion):
        return flags
    starts = [0, *accumulate(counts)]
    recursion = tuple(
        flags.recursion[at]
        for at, count in enumerate(counts)
        for _ in range(count)
    )
    carried = tuple(
        flags.carried[at] if at < len(flags.carried) else None
        for at, count in enumerate(counts)
        for _ in range(count)
    )
    lists_at = tuple(starts[min(at, len(counts))] for at in flags.lists_at)
    return replace(
        flags, recursion=recursion, carried=carried, lists_at=lists_at
    )


def _alone(listed: _Names, flags: TarFlags) -> list[JsonValue]:
    """Which selectors name a member alone, each typed after a
    ``--no-recursion``: the ``-T`` names, then the operands.

    Args:
        listed (_Names): what the lists named.
        flags (TarFlags): the parsed flags.
    """
    return [
        not reaches
        for reaches in [*listed.recursion, *_reaches_of(listed, flags)]
    ]


def _selector_views(listed: _Names, selectors: list[str]) -> list[JsonValue]:
    """The ``-T`` names and the operands, as the engine reads them.

    Args:
        listed (_Names): what the lists named.
        selectors (list[str]): the member operands.
    """
    return [
        byte_view(selector)
        for selector in [*(name for name, _ in listed.names), *selectors]
    ]


async def _make_archive(dispatch: DispatchFn, archive: PathSpec) -> None:
    """Open a new archive empty before the walk, as GNU does, so the walk
    meets it; one that will not open is left for the writer to report.

    Args:
        dispatch (DispatchFn): writes the run's files.
        archive (PathSpec): the ``-f`` target.
    """
    try:
        await dispatch("write", archive, data=b"")
    except FS_ERRORS as exc:
        logger.debug("archive %s not opened before the walk: %s", archive, exc)


def _codec_of(archive: PathSpec) -> tuple[str | None, str | None]:
    """What ``-a`` makes of an archive's name: the codec its suffix asks
    for, and the program it would take that mirage does not have.

    Args:
        archive (PathSpec): the archive.
    """
    name = posixpath.basename(archive.raw_path)
    suffix = posixpath.splitext(name)[1]
    return (
        constants.SUFFIX_CODECS.get(suffix),
        constants.SUFFIX_UNAVAILABLE.get(suffix),
    )


async def _stored_time(
    text: str, stat: StatFn, cwd: PathSpec, zone: tzinfo
) -> tuple[int, str | None] | IOResult:
    """What ``--mtime`` records: the time of the file it names when it
    starts with ``/`` or ``.``, otherwise the date it spells.

    Args:
        text (str): the option's value.
        stat (StatFn): backend stat.
        cwd (PathSpec): what a relative file resolves against.
        zone (tzinfo): the zone a date is read in.

    Returns:
        tuple[int, str | None] | IOResult: the time and a warning about
            it, or the refusal.
    """
    if text.startswith(("/", ".")):
        try:
            row = await stat(PathSpec.from_str_path(text, cwd=cwd))
        except FS_ERRORS as exc:
            return IOResult(
                exit_code=constants.CREATE_ERROR_EXIT,
                stderr=format_records(
                    [
                        cannot(text, "stat", fs_strerror(exc)),
                        "tar: Date sample file not found",
                        constants.USAGE_HINT,
                    ]
                ),
            )
        return (stat_epoch(row.modified) or 0), None
    placed = await parse_date_expr_async(text, zone)
    if placed is None:
        warning = (
            "tar: Substituting -9223372036854775807 for unknown date "
            f"format '{text}'"
        )
        return 0, warning
    return int(placed.timestamp()), None


async def tar(
    paths: list[PathSpec],
    selectors: list[str],
    flags: TarFlags,
    *,
    stream: ReadStreamFn,
    stat: StatFn,
    walk: OperandWalk,
    is_dir: DirProbe,
    dispatch: DispatchFn | None,
    cwd: PathSpec,
    stdin: ByteSource | None = None,
    links: LinkView | None = None,
    mounts: MountView | None = None,
    relay: bool = False,
    set_attrs: Callable[[PathSpec, SetAttrFields], Awaitable[None]]
    | None = None,
    zone: tzinfo = timezone.utc,
    umask: int | None = None,
    sized: Callable[[PathSpec], Awaitable[int | None]] | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Plan what the host decides and run mirage-rs's tar over it: ``-c``,
    ``-r`` and ``-u`` walk their operands and check every ``-C`` here,
    then the engine encodes; ``-A`` hands the engine the archives it
    adds; ``-t``, ``-x``, ``-d`` and ``--delete`` check every ``-C``
    here, and the engine reads the archive and writes what it extracts,
    or reads what it compares, where the last ``-C`` or the working
    directory says, on whichever mount owns it.

    Args:
        paths (list[PathSpec]): ``-c``'s operands, glob-resolved and
            already re-based by any ``-C``.
        selectors (list[str]): ``-t`` and ``-x``'s member operands.
        flags (TarFlags): the parsed flags.
        stream (ReadStreamFn): reads the archive and each member.
        stat (StatFn): backend stat, raising when nothing is there.
        walk (OperandWalk): lists the operands' subtrees, by find type.
        is_dir (DirProbe): whether a ``-C`` can be entered.
        dispatch (DispatchFn | None): stats, makes and writes what the
            run reaches.
        cwd (PathSpec): what relative names resolve against.
        stdin (ByteSource | None): the archive when it is ``-``.
        links (LinkView | None): the namespace's symlink facts.
        mounts (MountView | None): where the mount boundaries are.
        relay (bool): the reads route by full virtual path.
        set_attrs (Callable[[PathSpec, SetAttrFields], Awaitable[None]]
            | None): sets the mode ``-p`` restores, or ``-x`` gives under
            ``umask``, and each member's time.
        zone (tzinfo): the zone ``--mtime`` is read in.
        umask (int | None): the session's file creation mask: without
            ``-p`` an extracted entry takes its member's permission bits
            under it, as an ordinary user's tar sets them; None leaves it
            the mode it was made with.
        sized (Callable[[PathSpec], Awaitable[int | None]] | None): the
            archive's length where ``stream`` reads it a range at a time,
            so ``-t``, ``-x`` and ``-d`` open it past a member's data
            they pass over, as GNU's tar seeks; None reads it through.
        reads (Callable[[Iterable[PathSpec]], None] | None): told the
            files the archive takes, in order, before the first is read.
    """
    # With no -f the archive is standard input or output, which is GNU
    # tar's compiled-in default (no TAPE in the environment).
    archive = flags.archive or replace(
        PathSpec.from_str_path("/dev/stdin"), raw_path="-"
    )
    if relay:
        archive = virtual_key(archive)
    directories = list(flags.directories)
    listed = await _listed_names(flags, stream, stdin, directories, cwd)
    if listed.failure is not None and not flags.sources:
        return None, IOResult(
            exit_code=constants.CREATE_ERROR_EXIT,
            stderr=format_records([listed.failure, constants.FATAL_TRAILER]),
        )
    codec = flags.codec
    unavailable = None
    if flags.auto_compress and archive.raw_path != "-":
        suffix_codec, unavailable = _codec_of(archive)
        codec = suffix_codec or codec
    config: dict[str, JsonValue] = {
        "archive": byte_view(archive.raw_path),
        "codec": codec,
        "verbose": flags.verbose > 0,
        "long": flags.verbose > 1,
        "typed": _typed_config(flags.typed),
        "absolute": flags.absolute,
        "numeric": flags.numeric,
        "notices": [byte_view(line) for line in listed.notices],
        "status": listed.status,
    }
    rules = await _exclusions(flags, stream, stdin)
    if isinstance(rules, str) and not flags.sources:
        return None, IOResult(
            exit_code=constants.CREATE_ERROR_EXIT,
            stderr=format_records([rules, constants.FATAL_TRAILER]),
        )
    if flags.sources:
        unread = None if isinstance(rules, list) else rules
        leading = list(listed.notices)
        stored_time: int | None = None
        if flags.mtime is not None:
            found = await _stored_time(flags.mtime, stat, cwd, zone)
            if isinstance(found, IOResult):
                return None, found
            stored_time, warning = found
            if warning is not None:
                leading.append(warning)
        named = [_listed_operand(name, base) for name, base in listed.names]
        for operand in named:
            if (
                mounts is not None
                and operand.walk_error is None
                and mounts.is_root(operand.virtual)
            ):
                return None, IOResult(
                    exit_code=constants.CREATE_ERROR_EXIT,
                    stderr=format_records(
                        [
                            f"tar: {operand.raw_path}: Cannot open: "
                            "Device or resource busy",
                            constants.FATAL_TRAILER,
                        ]
                    ),
                )
        operands, reaches = _typed_order(listed, named, paths, flags)
        made = (
            partial(_make_archive, dispatch, archive)
            if flags.create
            and dispatch is not None
            and archive.raw_path != "-"
            and archive.walk_error is None
            else None
        )
        plan = await plan_create(
            operands,
            archive=archive,
            exclude=rules if isinstance(rules, list) else (),
            dereference=flags.deref,
            stat=stat,
            walk=walk,
            is_dir=is_dir,
            directories=directories,
            links=links,
            mounts=mounts,
            one_file_system=flags.one_file_system,
            absolute=flags.absolute,
            allow_empty=bool(flags.files_from) or not flags.create,
            leading=leading,
            leading_status=listed.status,
            compressed=codec is not None,
            make_archive=made,
            recursion=reaches,
        )
        if (
            flags.create
            and flags.unused
            and plan.write
            and len(flags.recursion) == len(paths)
        ):
            # tar still writes the archive, then fails for the options
            # that came too late to hold for any name. Only a line read
            # with its operands in place can say which those are.
            idle = [
                constants.POSITIONAL_UNUSED,
                *(f"tar: {option} has no effect" for option in flags.unused),
            ]
            plan = replace(
                plan,
                notices=(
                    *plan.notices,
                    *(Notice(line, len(plan.members)) for line in idle),
                ),
                exit_code=constants.CREATE_ERROR_EXIT,
            )
        if not plan.write:
            return None, IOResult(
                exit_code=plan.exit_code,
                stderr=format_records(
                    [notice.line for notice in plan.notices]
                ),
            )
        planned = plan.members
        # -u reads only the files newer than their members.
        if reads is not None and (flags.create or flags.append):
            reads(member.path for member in planned if member.path)
        opened = [archive]

        def members() -> Iterator[JsonValue]:
            # A member is described as the stream asks for its batch, and
            # the file it reads joins the host's operands then; each pass
            # over the plan starts them over.
            del opened[1:]
            for member in planned:
                item: dict[str, JsonValue] = {
                    "name": byte_view(member.name),
                    "kind": member.kind,
                    "target": byte_view(member.target),
                    "spelled": byte_view(member.spelled),
                    "size": member.size,
                    "mtime": member.mtime,
                    "mode": member.mode,
                }
                if member.path is not None:
                    opened.append(member.path)
                    item["path"] = byte_view(member.path.raw_path)
                    item["operand"] = len(opened)
                yield item

        if archive.walk_error is not None:
            refused = fs_strerror(walk_refusal(archive))
            config["unopened"] = byte_view(refused or "")
        mode = (
            "create"
            if flags.create
            else "append"
            if flags.append
            else "update"
        )
        notices: list[JsonValue] = [
            byte_view(notice.line) for notice in plan.notices
        ]
        placed: list[JsonValue] = [notice.before for notice in plan.notices]
        status = plan.exit_code
        failure = listed.failure or unread
        if failure is not None:
            notices = [byte_view(failure), byte_view(constants.FATAL_TRAILER)]
            placed = []
            status = constants.CREATE_ERROR_EXIT
            config["abandon"] = True
        config |= {
            "mode": mode,
            "output": byte_view(archive.virtual),
            "notices": notices,
            "placed": placed,
            "status": status,
            "probe": archive.walk_error is None,
            "mtime": stored_time,
            "unavailable": unavailable,
        }
        host = StreamHost(opened, stream, None, dispatch, cwd, dash=False)
        host.plan(members)
    elif flags.catenate:
        named = [_listed_operand(name, base) for name, base in listed.names]
        archives, _ = _typed_order(listed, named, paths, flags)
        # An empty name adds nothing, and tar says nothing of it.
        added = [path for path in archives if path.raw_path]
        config |= {
            "mode": "catenate",
            "output": byte_view(archive.virtual),
            "archives": [byte_view(path.raw_path) for path in added],
            "places": [byte_view(path.virtual) for path in added],
            "probe": archive.walk_error is None,
        }
        host = StreamHost(
            [archive, *added], stream, stdin, dispatch, cwd, dash=False
        )
    elif flags.delete:
        config |= {
            "mode": "delete",
            "output": byte_view(archive.virtual),
            "selectors": _selector_views(listed, selectors),
            "exact": _alone(listed, flags),
            "wildcards": flags.wildcards,
            "unanchored": flags.unanchored,
            "probe": archive.walk_error is None,
        }
        host = StreamHost([archive], stream, stdin, dispatch, cwd, dash=False)
    else:
        refusal = await check_directories(directories, is_dir, stat)
        dest = directories[-1] if directories else None
        exclusions: list[JsonValue] = [
            {
                "pattern": byte_view(rule.pattern),
                "anchored": rule.anchored,
                "wildcards": rule.wildcards,
            }
            for rule in (rules if isinstance(rules, list) else ())
        ]
        config |= {
            "mode": "list"
            if flags.list_only
            else "diff"
            if flags.diff
            else "extract",
            "probe": archive.walk_error is None,
            "exclusions": exclusions,
            "selectors": _selector_views(listed, selectors),
            "exact": _alone(listed, flags),
            "wildcards": flags.wildcards,
            "unanchored": flags.unanchored,
            "preserve": flags.preserve,
            "umask": umask if set_attrs is not None else None,
            "touch": flags.touch,
            "dereference": flags.deref,
            "to_stdout": flags.to_stdout,
            "base": byte_view(extract_dest(dest, cwd).rstrip("/")),
            "refusal": [byte_view(line) for line in refusal],
        }
        host = StreamHost(
            [archive],
            stream,
            stdin,
            dispatch,
            cwd,
            dash=False,
            set_attrs=set_attrs,
            links=links,
            sized=sized,
        )
    io = IOResult()
    return hosted_stream("tar", config, host, io), io


def _listed_operand(name: str, base: PathSpec) -> PathSpec:
    """A ``-T`` name as an operand, spelled as it was listed.

    Args:
        name (str): the name.
        base (PathSpec): the directory it is read in.
    """
    return replace(PathSpec.from_str_path(name, cwd=base), raw_path=name)


async def tar_generic(
    parsed: TarFlags,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
    stream: ReadStreamFn,
    stat: StatFn,
    walk: OperandWalk,
    is_dir: DirProbe,
    relay: bool = False,
    set_attrs: Callable[[PathSpec, SetAttrFields], Awaitable[None]]
    | None = None,
    sized: Callable[[PathSpec], Awaitable[int | None]] | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    return await tar(
        paths,
        texts,
        parsed,
        stream=stream,
        stat=stat,
        walk=walk,
        is_dir=is_dir,
        dispatch=dispatch_of(ctx),
        cwd=ctx.cwd,
        stdin=ctx.stdin,
        links=links_of(ctx),
        mounts=mount_view(ctx.vfs),
        relay=relay,
        set_attrs=set_attrs,
        zone=zone_from_env(ctx.env),
        umask=session_umask(
            ctx.session.access() if ctx.session is not None else None
        ),
        sized=sized,
        reads=reads,
    )


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A tar line hands a link operand to its planner as given, which
    reads ``-h`` itself, reads below what it archives under ``-c``, ``-r``
    and ``-u``, and writes to create, change or extract, not to list,
    compare or extract to stdout.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    sources = (
        fl.as_bool("create") or fl.as_bool("append") or fl.as_bool("update")
    )
    return LineFacts(
        follows=Follow.NONE,
        reads_subtree=sources,
        writes=sources
        or fl.as_bool("delete")
        or fl.as_bool("catenate")
        or (fl.as_bool("extract") and not fl.as_bool("to_stdout")),
    )
