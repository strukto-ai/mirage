import asyncio
import errno
import functools
import logging
import posixpath
import string
import sys
from collections import deque
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from contextlib import aclosing
from dataclasses import dataclass, field, replace

from mirage.commands.builtin.constants import OPERAND_CONCURRENCY
from mirage.commands.builtin.generic.sort import engine_config
from mirage.commands.builtin.utils import formatting
from mirage.commands.builtin.utils.constants import STAT_FAILED_KEY
from mirage.commands.builtin.utils.identity import Identity, identity_of
from mirage.commands.builtin.utils.links import (
    links_of,
    mounts_of,
    owed_names,
    stdin_link,
)
from mirage.commands.builtin.utils.operands import (
    at_offsets,
    each_operand,
    say,
)
from mirage.commands.builtin.utils.output import (
    format_optional_records,
    format_records,
)
from mirage.commands.builtin.utils.paths import vfs_stat_path
from mirage.commands.builtin.utils.tree import depth_first
from mirage.commands.builtin.utils.types import BlockSize, LsColumns, Nested
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.constants import REFUSED
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.types import Context
from mirage.errors.classify import is_entry_error
from mirage.errors.constants import MISS_ERRORS, WALK_ERRORS
from mirage.errors.fs import enoent, fs_strerror, strerror_of
from mirage.errors.posix import posix_phrase
from mirage.errors.types import (
    DotWalkError,
    DotWalkLoop,
    FsCondition,
    StoreError,
)
from mirage.io.types import ByteSource, IOResult
from mirage.rs import open_stream
from mirage.rs.scan import loop_refused, scan, scanned
from mirage.shell.bytes import (
    decode_text,
    encode_text,
    text_view,
    utf8_locale,
)
from mirage.types import (
    LINK_TARGET_KEY,
    FileStat,
    FileType,
    Follow,
    JsonValue,
    LineFacts,
    LsFormat,
    LsIndicator,
    LsLinkMode,
    LsSortBy,
    LsTimeKind,
    PathSpec,
    ReaddirFn,
    StatFn,
)
from mirage.utils.fnmatch import fnmatch
from mirage.utils.key_prefix import mount_prefix_of, rekey, under_path
from mirage.utils.path import respell_one
from mirage.utils.quote import quote_name
from mirage.utils.stat_view import content_size
from mirage.utils.timezone import zone_from_env
from mirage.view.namespace_view import followed_stat
from mirage.view.types import ChildMounts, LinkView, MountView, StatPath
from mirage.workspace.planner.walk import SiblingReads, WalkBudget

logger = logging.getLogger(__name__)

LS_OK = 0
LS_MINOR_PROBLEM = 1
LS_FAILURE = 2
# The width and tab stops a listing in columns takes when nothing names
# them.
LINE_WIDTH = 80
TAB_SIZE = 8
# How a name prints under the line's quoting style.
Quote = Callable[[str], str]
# The columns ls counts each name as, which --sort=width compares.
Widths = Callable[[Sequence[str]], list[int]]
# What a short row prints: what leads the name, the name and its mark.
ShortRow = tuple[str, str, str]


@dataclass(frozen=True, slots=True)
class LsFlags:
    layout: LsFormat = LsFormat.SINGLE_COLUMN
    all_files: bool = False
    show_dot_entries: bool = False
    human: bool = False
    sort_by: LsSortBy = LsSortBy.NAME
    reverse: bool = False
    recursive: bool = False
    list_dir: bool = False
    indicator: LsIndicator = LsIndicator.NONE
    deref: bool = False
    follow_args: bool = False
    time_kind: LsTimeKind = LsTimeKind.MTIME
    group_dirs_first: bool = False
    columns: LsColumns = formatting.DEFAULT_COLUMNS
    quoting: str = "literal"
    hide_control: bool = False
    hyperlink: bool = False
    width: int | None = LINE_WIDTH
    tabsize: int = TAB_SIZE
    ignore: tuple[str, ...] = ()
    notices: tuple[str, ...] = ()
    zero: bool = False
    dired: bool = False
    utf8: bool | None = True


# The three spellings of a command-line link policy; the last one wins.
_DEREF_DESTS = (
    "dereference",
    "dereference_command_line",
    "dereference_command_line_symlink_to_dir",
)
# The four spellings of an indicator style; the last one typed wins.
_INDICATOR_DESTS = ("classify", "file_type", "p", "indicator_style")
# The spellings of a format; the last one typed wins, but -1 leaves a long
# format long.
_FORMAT_DESTS = (
    "args_l",
    "dired",
    "g",
    "o",
    "numeric_uid_gid",
    "full_time",
    "args_1",
    "C",
    "x",
    "m",
    "format",
)
# What mirage-rs reads: every option that carries a word, a size or a
# style, in the order typed.
_SCANNED = (
    "sort",
    "t",
    "S",
    "X",
    "v",
    "U",
    "time",
    "c",
    "u",
    "hyperlink",
    "color",
    "classify",
    "indicator_style",
    "p",
    "file_type",
    "block_size",
    "human_readable",
    "si",
    "time_style",
    "f",
    *_FORMAT_DESTS,
    "quoting_style",
    "escape",
    "literal",
    "quote_name",
    "hide_control_chars",
    "show_control_chars",
    "zero",
    "width",
    "tabsize",
)
# The environment ls reads where no option gives the value, and the name
# the scan reads each one under.
_ENVIRONMENT = (("QUOTING_STYLE", "quoting_env"), ("COLUMNS", "columns_env"))
_DIRED_INDENT = 2
# The options dir and vdir list as when nothing else is typed: columns,
# and long, each with names quoted as -b does.
DEFAULT_FORMATS = {"dir": "C", "vdir": "args_l"}
ESCAPED = {"QUOTING_STYLE": "escape"}
# The quoting styles that leave some names bare, under which a bare name
# in columns or a long listing takes a space to line up with quoted ones.
_ALIGNED_STYLES = frozenset(("shell", "shell-escape", "c-maybe"))
_ALIGNED_LAYOUTS = frozenset(
    (LsFormat.VERBOSE, LsFormat.VERTICAL, LsFormat.HORIZONTAL)
)
# What -B leaves out.
_BACKUPS = ("*~", ".*~")
# GNU reads a bare --classify, --hyperlink or --color as `always`.
_BARE_ALWAYS = frozenset(("classify", "hyperlink", "color"))
# What a quoted name opens with.
_QUOTES = ("'", '"', "\u2018")

_FOLLOWS = {
    LsLinkMode.ALL: Follow.LAST,
    LsLinkMode.DIRECTORY: Follow.DIRECTORY,
    LsLinkMode.NONE: Follow.NONE,
}


@dataclass(frozen=True, slots=True)
class LsValues:
    """What mirage-rs read out of ls's typed options.

    Args:
        sort_by (LsSortBy | None): the last sort spelling, None when the
            line typed none.
        time_kind (LsTimeKind): the timestamp shown and sorted by.
        indicator (LsIndicator): the mark appended to a name.
        hyperlink (bool): whether ``--hyperlink`` asked for OSC 8 links.
        block_size (formatting.BlockSize | None): ``--block-size``, None
            for bytes or when ``-h`` came after it.
        time_style (str): ``locale``, ``full-iso``, ``long-iso``, ``iso``
            or ``+FORMAT``.
        layout (LsFormat): the format.
        quoting (str): the ``--quoting-style`` word.
        hide_control (bool): ``-q``, a control printed as ``?``.
        width (int | None): the line width, None for no limit.
        tabsize (int): the tab stops, 0 for spaces only.
        warnings (tuple[str, ...]): an environment value ls ignored, each
            in its words.
    """

    sort_by: LsSortBy | None
    time_kind: LsTimeKind
    indicator: LsIndicator
    hyperlink: bool
    block_size: BlockSize | None
    time_style: str
    layout: LsFormat
    quoting: str
    hide_control: bool
    width: int | None
    tabsize: int
    warnings: tuple[str, ...]


def _tape(
    occurrences: Sequence[tuple[str, FlagValue]],
) -> list[tuple[str, str]]:
    """The typed options as the scan reads them: a switch empty, except
    the bare spelling of an option that takes ``WHEN``, which is the word
    GNU reads it as and stays apart from an explicit empty value, and
    ``--dired``, which lists long.

    Args:
        occurrences (Sequence[tuple[str, FlagValue]]): the options read,
            in the order typed.
    """
    return [
        (
            "args_l" if dest == "dired" else dest,
            "always"
            if value is True and dest in _BARE_ALWAYS
            else (value if isinstance(value, str) else ""),
        )
        for dest, value in occurrences
        if value is not False
    ]


async def loop_refusal(
    ctx: Context, refusals: Sequence[tuple[int, str]]
) -> tuple[bytes, int] | None:
    """What ls refuses among the options typed before a refused word.

    GNU ls checks each word, width and size as its getopt loop takes it,
    and the loop stops at the first word getopt refuses, so `ls
    --sort=bogus --nope` refuses the word, exit 1, and `ls -w x --nope`
    the width, exit 2. ``--time-style`` is read once the loop is done, so
    `ls --time-style=bogus --nope` refuses only the option.

    Args:
        ctx (Context): the line's context, its flags as the loop reads
            them.
        refusals (Sequence[tuple[int, str]]): the parser's refusals, each
            as how many tape entries it read before it and the line getopt
            printed for it; ls's loop stops at the first.

    Returns:
        tuple[bytes, int] | None: ls's stderr and exit status, or None
            when nothing before the word is refused.
    """
    fl = FlagView(ctx.flags, spec=SPECS["ls"])
    typed = _tape(fl.occurrences_before(refusals[0][0], *_SCANNED))
    return loop_refused("ls", [*typed, (REFUSED, "")])


def scan_values(
    fl: FlagView,
    names: Sequence[str] = _SCANNED,
    env: Mapping[str, str] | None = None,
    default_format: str | None = None,
) -> LsValues:
    """ls's option values, read by mirage-rs in one pass over the line.

    Args:
        fl (FlagView): the ls flag view.
        names (Sequence[str]): which options to read; the others keep
            their defaults.
        env (Mapping[str, str] | None): the environment, whose
            ``QUOTING_STYLE`` and ``COLUMNS`` stand in for an option the
            line did not type.
        default_format (str | None): the option that stands for the
            format of a line that types none (``vdir`` lists long).

    Raises:
        UsageError: the first value ls refuses, in its words and with its
            exit status.
    """
    tape = _tape(fl.occurrences(*names))
    if default_format is not None and not fl.typed_order(*_FORMAT_DESTS):
        tape.insert(0, (default_format, ""))
    if env is not None:
        tape += [(dest, env[var]) for var, dest in _ENVIRONMENT if var in env]
    values = scanned("ls", tape)
    sort = values["sort"]
    time = values["time"]
    indicator = values["indicator"]
    hyperlink = values["hyperlink"]
    style = values["time_style"]
    layout = values["format"]
    quoting = values["quoting"]
    hide_control = values["hide_control"]
    width = values["width"]
    tabsize = values["tabsize"]
    warnings = values["warnings"]
    if not (
        (sort is None or isinstance(sort, str))
        and isinstance(time, str)
        and isinstance(indicator, str)
        and isinstance(hyperlink, bool)
        and isinstance(style, str)
        and isinstance(layout, str)
        and isinstance(quoting, str)
        and isinstance(hide_control, bool)
        and (width is None or type(width) is int)
        and type(tabsize) is int
        and isinstance(warnings, list)
        and all(isinstance(w, str) for w in warnings)
    ):
        raise TypeError(f"ls: mirage-rs read the options as {values!r}")
    return LsValues(
        sort_by=None if sort is None else LsSortBy(sort),
        time_kind=LsTimeKind(time),
        indicator=LsIndicator(indicator),
        hyperlink=hyperlink,
        block_size=formatting.block_size_of(values["block_size"]),
        time_style=text_view(style),
        layout=LsFormat(layout),
        quoting=quoting,
        hide_control=hide_control,
        width=width,
        tabsize=tabsize,
        warnings=tuple(text_view(w) for w in warnings if isinstance(w, str)),
    )


def link_mode(
    fl: FlagView,
    values: LsValues | None = None,
    default_format: str | None = None,
) -> LsLinkMode:
    """Which command-line links ls resolves before it lists them.

    It is settled once: the last of ``-L``, ``-H`` and
    ``--dereference-command-line-symlink-to-dir`` wins, and with none of
    them ``-d``, a long format or the classify style resolve no link
    while anything else resolves one that leads to a directory
    (coreutils 9.7). A value the command refuses leaves the line neither
    long nor classified, since that line fails before it lists anything.

    Args:
        fl (FlagView): the ls flag view.
        values (LsValues | None): a scan of the whole line already read;
            None reads the format and indicator options here.
        default_format (str | None): as in ``scan_values``.
    """
    typed = fl.typed_order(*_DEREF_DESTS)
    if typed:
        return (
            LsLinkMode.DIRECTORY
            if typed[-1] == "dereference_command_line_symlink_to_dir"
            else LsLinkMode.ALL
        )
    try:
        read = (
            values
            if values is not None
            else scan_values(
                fl,
                (*_INDICATOR_DESTS, *_FORMAT_DESTS),
                default_format=default_format,
            )
        )
        long = read.layout is LsFormat.VERBOSE
        classify = read.indicator is LsIndicator.CLASSIFY
    except UsageError as exc:
        logger.debug("ls: the command refuses this line itself: %s", exc)
        long = classify = False
    if fl.as_bool("directory") or long or classify:
        return LsLinkMode.NONE
    return LsLinkMode.DIRECTORY


def facts(
    fl: FlagView,
    operands: Sequence[str | PathSpec],
    program: str = "ls",
) -> LineFacts:
    """An ls line resolves the command-line links ``link_mode`` says, and
    walks, and reads, below its operands under ``-R``.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
        program (str): the name the listing was run under.
    """
    recursive = fl.as_bool("recursive")
    return LineFacts(
        follows=_FOLLOWS[
            link_mode(fl, default_format=DEFAULT_FORMATS.get(program))
        ],
        walks=recursive,
        reads_subtree=recursive,
    )


def parse_flags(
    flags: Mapping[str, FlagValue],
    env: Mapping[str, str] | None = None,
    default_format: str | None = None,
) -> LsFlags:
    """Parse the ls flag bag once into a frozen struct.

    The rules that are easy to get wrong: ``-g``, ``-o``, ``-n`` and
    ``--full-time`` imply the long format, and ``-1`` never undoes it in
    either order; ``-n`` prints the same columns as ``-l``, because a
    mirage owner is already the id (an agent, a profile) and never a name
    looked up from one; ``-c`` or ``-u`` with no sort sorts by that time
    unless the format is long; ``-f`` lists every entry unsorted, and the
    last of ``-a``, ``-A`` and ``-f`` says which dot entries show;
    ``--hide`` leaves names out only where none of those three asked for
    them. The words, sizes and styles (the last sort, time, format,
    quoting and indicator spelling, the later of ``-h``, ``--si`` and
    ``--block-size``) are mirage-rs's, read in one pass. Raises
    ``UsageError`` for a value ls refuses, with its exit status for that
    option.

    Args:
        flags (Mapping[str, FlagValue]): flags for the shared ls spec.
        env (Mapping[str, str] | None): the environment, for
            ``QUOTING_STYLE`` and ``COLUMNS``.
        default_format (str | None): as in ``scan_values``.
    """
    fl = FlagView(flags, spec=SPECS["ls"])
    values = scan_values(fl, env=env, default_format=default_format)
    long = values.layout is LsFormat.VERBOSE
    sort_by = LsSortBy.NAME if values.sort_by is None else values.sort_by
    if (
        values.sort_by is None
        and values.time_kind is not LsTimeKind.MTIME
        and not long
    ):
        sort_by = LsSortBy.TIME
    if fl.as_bool("dired") and fl.as_bool("zero"):
        raise UsageError("ls: --dired and --zero are incompatible", 2)
    columns = LsColumns(
        owner=not fl.as_bool("g"),
        group=not (fl.as_bool("o") or fl.as_bool("no_group")),
        numeric=fl.as_bool("numeric_uid_gid"),
        author=fl.as_bool("author"),
        inode=fl.as_bool("inode"),
        blocks=fl.as_bool("size"),
        context=fl.as_bool("context"),
        time_kind=values.time_kind,
        time_style=values.time_style,
        block_size=values.block_size,
        zone=zone_from_env(env),
    )
    shown = fl.typed_order("all", "almost_all", "f")[-1:]
    all_files = bool(shown)
    ignore = tuple(fl.as_list("ignore"))
    if fl.as_bool("ignore_backups"):
        ignore += _BACKUPS
    if not all_files:
        ignore += tuple(fl.as_list("hide"))
    return LsFlags(
        layout=values.layout,
        all_files=all_files,
        show_dot_entries=shown != ["almost_all"] and all_files,
        human=fl.as_bool("human_readable"),
        sort_by=sort_by,
        reverse=fl.as_bool("reverse"),
        recursive=fl.as_bool("recursive"),
        list_dir=fl.as_bool("directory"),
        indicator=values.indicator,
        # -L alone dereferences what a listing finds; -H and its sibling
        # stop at the command line, and the last of the three wins.
        deref=fl.typed_order(*_DEREF_DESTS)[-1:] == ["dereference"],
        follow_args=link_mode(fl, values) is LsLinkMode.ALL,
        time_kind=values.time_kind,
        group_dirs_first=fl.as_bool("group_directories_first"),
        columns=columns,
        quoting=values.quoting,
        hide_control=values.hide_control,
        hyperlink=values.hyperlink,
        width=values.width,
        tabsize=values.tabsize,
        ignore=ignore,
        notices=values.warnings,
        zero=fl.as_bool("zero"),
        dired=fl.as_bool("dired"),
        utf8=utf8_locale(env, unset=None),
    )


def parse_program_flags(
    flags: Mapping[str, FlagValue],
    env: Mapping[str, str] | None = None,
    program: str = "ls",
) -> LsFlags:
    """``parse_flags`` for the name the listing was run under: ``dir`` and
    ``vdir`` start from their own format and quoting, and refuse a line
    in their own name.

    Args:
        flags (Mapping[str, FlagValue]): Flags for the shared ls spec.
        env (Mapping[str, str] | None): the environment, for
            ``QUOTING_STYLE`` and ``COLUMNS``.
        program (str): the name the listing was run under.
    """
    default_format = DEFAULT_FORMATS.get(program)
    if default_format is None:
        return parse_flags(flags, env)
    try:
        return parse_flags(flags, {**ESCAPED, **(env or {})}, default_format)
    except UsageError as exc:
        said = (
            str(exc)
            .replace("ls: ", f"{program}: ", 1)
            .replace("'ls --help'", f"'{program} --help'")
        )
        raise UsageError(said, exc.exit_code) from exc


@dataclass(frozen=True, slots=True)
class LsWarning:
    """One diagnostic plus how serious GNU ls considers it.

    Args:
        message (str): The rendered `ls: ...` stderr line.
        serious (bool): True when the failure was on a command-line operand
            (GNU exit 2); False for problems met while listing or
            recursing below an operand (GNU exit 1).
    """

    message: str
    serious: bool


@dataclass(frozen=True, slots=True)
class Operand:
    """One ls operand once its kind is known.

    ``row`` is set when the operand is not a directory: GNU prints those
    first, as one block with no header. ``groups`` holds the operand's own
    ``(dir, entries)`` listing; under ``-R`` what lies below is walked as
    it prints. Both empty means the operand could not be accessed.
    ``notes`` holds a directory the operand could not list, with the
    number of groups listed before it: GNU reports one where its listing
    would have printed.
    """

    path: PathSpec
    row: FileStat | None
    groups: list[tuple[PathSpec, list[FileStat]]]
    notes: tuple[tuple[int, LsWarning], ...] = ()


def _unopened(exc: BaseException) -> bool:
    """Whether a directory is refused whole: the session may not open it, or
    its store does not list it.

    Args:
        exc (BaseException): what listing it raised.
    """
    return isinstance(exc, (PermissionError, StoreError))


def _err_text(exc: BaseException) -> str:
    if isinstance(exc, OSError) and exc.errno == errno.EIO:
        return strerror_of(exc)
    return fs_strerror(exc) or str(exc)


def exit_status_for(warnings: list[LsWarning]) -> int:
    """Collapse diagnostics into a GNU ls exit status.

    GNU ratchets the status upward: a serious problem (bad command-line
    operand) always wins, a minor one only upgrades a clean run.

    Args:
        warnings (list[LsWarning]): Diagnostics gathered over every operand.

    Returns:
        0 when clean, 1 for minor problems only, 2 if any was serious.
    """
    if any(w.serious for w in warnings):
        return LS_FAILURE
    return LS_MINOR_PROBLEM if warnings else LS_OK


def type_indicator(entry: FileStat | None, style: LsIndicator) -> str:
    """The mark GNU appends to a name for a style (coreutils 9.7).

    A directory is ``/`` in every style but none; ``slash`` marks nothing
    else. A link is ``@`` and a FIFO ``|``; an executable regular file is
    ``*``, but only under classify. The mark rides the row's own type and
    mode, so it needs no separate lookup.

    Args:
        entry (FileStat | None): the row, or None for an entry nothing
            could stat (a dangling link's target), which takes no mark.
        style (LsIndicator): the indicator style.
    """
    if entry is None or style is LsIndicator.NONE:
        return ""
    if entry.type == FileType.DIRECTORY:
        return "/"
    if style is LsIndicator.SLASH:
        return ""
    if entry.type == FileType.SYMLINK:
        return "@"
    if entry.type == FileType.FIFO:
        return "|"
    if (
        style is LsIndicator.CLASSIFY
        and entry.type == FileType.FILE
        and entry.mode is not None
        and entry.mode & 0o111
    ):
        return "*"
    return ""


def format_simple(
    entries: list[FileStat],
    *,
    indicator: LsIndicator = LsIndicator.NONE,
    columns: LsColumns = formatting.DEFAULT_COLUMNS,
    names: list[str] | None = None,
    human: bool = False,
    aligned: bool = True,
) -> list[ShortRow]:
    """Short rows: ``-i``/``-s``/``-Z``'s lead, the name, and the
    indicator style's mark.

    Args:
        entries (list[FileStat]): the rows.
        indicator (LsIndicator): the indicator style.
        columns (formatting.LsColumns): the requested columns.
        names (list[str] | None): the name per row when the caller
            decorated it (``--hyperlink``), else the row's own.
        human (bool): ``-h``, which scales the ``-s`` column.
        aligned (bool): whether the ``-s`` column lines up.
    """
    leads = formatting.ls_prefixes(
        entries, columns, human, context=True, aligned=aligned
    )
    return [
        (
            leads[i],
            names[i] if names is not None else e.name,
            type_indicator(e, indicator),
        )
        for i, e in enumerate(entries)
    ]


def long_names(
    entries: list[FileStat],
    names: list[str] | None,
    indicator: LsIndicator,
    targets: list[FileStat | None],
) -> list[str] | None:
    """The long format's name column with the indicator style's marks.

    GNU marks a row after its name, but a link after its target, with the
    target's own mark, and only under file-type and classify: ``dl ->
    sub/``, ``dang -> nowhere`` (coreutils 9.7). None when no mark is
    asked for, so the row's own column stands.

    Args:
        entries (list[FileStat]): the rows.
        names (list[str] | None): the decorated names, if any.
        indicator (LsIndicator): the indicator style.
        targets (list[FileStat | None]): what each link row leads to,
            None for a row that is no link or leads nowhere.
    """
    if indicator is LsIndicator.NONE:
        return names
    out: list[str] = []
    for i, e in enumerate(entries):
        name = names[i] if names is not None else formatting.ls_name(e)
        if e.type != FileType.SYMLINK:
            out.append(name + type_indicator(e, indicator))
        elif indicator is LsIndicator.SLASH:
            out.append(name)
        else:
            out.append(name + type_indicator(targets[i], indicator))
    return out


async def link_targets(
    entries: list[FileStat],
    virtuals: list[str],
    links: LinkView | None,
) -> list[FileStat | None]:
    """What each link row leads to, when the long format marks it.

    Args:
        entries (list[FileStat]): the rows.
        virtuals (list[str]): each row's virtual path.
        links (LinkView | None): the namespace's symlink facts, or None
            when the listing does not mark link targets.
    """
    if links is None:
        return []
    out: list[FileStat | None] = []
    for e, virtual in zip(entries, virtuals):
        if e.type == FileType.SYMLINK:
            out.append(await links.target_stat(virtual))
        else:
            out.append(None)
    return out


# GNU 9.7's `ls -v` lists names in the order `sort -zV` prints them, ties
# broken by bytes as sort's last resort does (1,500 random directories
# agreed), so the names go through mirage-rs's sort with one version key.
# A run holds every name, so the sort writes one run and never merges.
@functools.cache
def _version_sort() -> dict[str, JsonValue]:
    typed = (("version_sort", ""), ("zero_terminated", ""))
    config = engine_config(scan("sort", typed))
    return {**config, "mode": "sort", "run_bytes": sys.maxsize}


def sort_by_version(names: Sequence[str]) -> list[int]:
    """Indices of ``names`` in ``ls -v`` order.

    Args:
        names (Sequence[str]): the names, none holding a NUL.

    Returns:
        list[int]: each index once; equal names keep their input order.
    """
    places: dict[bytes, deque[int]] = {}
    records = bytearray()
    for index, name in enumerate(names):
        raw = name.encode("utf-8", "surrogateescape")
        places.setdefault(raw, deque()).append(index)
        records += raw + b"\0"
    stream = open_stream("sort", _version_sort())
    out = bytearray(stream.feed(bytes(records)))
    out += stream.finish()
    while stream.busy():
        out += stream.drain()
    return [places[raw].popleft() for raw in bytes(out).split(b"\0")[:-1]]


def listing_reads(
    flags: LsFlags, mounts: MountView | None
) -> SiblingReads | None:
    """The listings an ``-R`` walk reads ahead; None for a listing with no
    walk, or a walk that opens its folders in another order than their
    names', or through a link.

    Args:
        flags (LsFlags): the options.
        mounts (MountView | None): the mount boundaries.
    """
    if (
        mounts is None
        or not flags.recursive
        or flags.sort_by is not LsSortBy.NAME
        or flags.reverse
        or flags.deref
    ):
        return None
    return SiblingReads(
        mounts.concurrent_reads,
        enters=lambda virtual, row: lists_name(
            flags, virtual.rpartition("/")[2]
        ),
    )


def lists_name(flags: LsFlags, name: str) -> bool:
    """Whether a listing shows an entry, and ``-R`` opens it, by its name.

    Args:
        flags (LsFlags): the options.
        name (str): the entry's own name.
    """
    return (flags.all_files or not name.startswith(".")) and not ignored(
        flags.ignore, name
    )


def ignored(patterns: Sequence[str], name: str) -> bool:
    """Whether ``-I``, ``-B`` or ``--hide`` leaves a listed name out: a
    pattern matches it whole, a leading dot only where the pattern spells
    one.

    Args:
        patterns (Sequence[str]): the patterns.
        name (str): the entry's own name.
    """
    return any(fnmatch(name, pattern, period=True) for pattern in patterns)


def _column_lines(
    rows: list[ShortRow], config: dict[str, JsonValue]
) -> list[str]:
    """mirage-rs's answer over short rows, a line each.

    Args:
        rows (list[ShortRow]): the rendered rows.
        config (dict[str, JsonValue]): what it is asked of them.
    """
    stream = open_stream("ls_columns", config)
    parts = (encode_text(part) + b"\0" for row in rows for part in row)
    out = stream.feed(b"".join(parts)) + stream.finish()
    return decode_text(out).split("\n")[:-1]


def laid_out(
    rows: list[ShortRow],
    layout: LsFormat,
    width: int | None,
    tabsize: int,
    utf8: bool | None = True,
) -> list[str]:
    """Short rows as their format lays them out: in ``-C`` or ``-x``
    columns or ``-m``'s comma list by mirage-rs, else one to a line.

    Args:
        rows (list[ShortRow]): the rendered rows.
        layout (LsFormat): the format.
        width (int | None): the line width, None for no limit.
        tabsize (int): the tab stops, 0 for spaces only.
        utf8 (bool | None): whether the locale is a UTF-8 one, None where
            nothing names one.
    """
    if layout in (LsFormat.SINGLE_COLUMN, LsFormat.VERBOSE) or not rows:
        return ["".join(row) for row in rows]
    return _column_lines(
        rows,
        {
            "format": layout.value,
            "width": width,
            "tabsize": tabsize,
            "utf8": utf8,
        },
    )


def name_widths(
    names: Sequence[str],
    quote: Quote | None = None,
    utf8: bool | None = True,
) -> list[int]:
    """The columns ls counts each name as, which ``--sort=width`` compares.

    Args:
        names (Sequence[str]): the names.
        quote (Quote | None): how a name prints, None for as it is.
        utf8 (bool | None): whether the locale is a UTF-8 one, None where
            nothing names one.
    """
    shown = names if quote is None else [quote(name) for name in names]
    lines = _column_lines(
        [("", name, "") for name in shown], {"format": "widths", "utf8": utf8}
    )
    return [int(line) for line in lines]


def _extension_of(name: str) -> str:
    """The key ``ls -X`` compares first: the name from its last dot,
    empty for a name without one.

    Args:
        name (str): the entry name.
    """
    dot = name.rfind(".")
    return name[dot:] if dot >= 0 else ""


def _primary_value(
    entry: FileStat, sort_by: LsSortBy, time_kind: LsTimeKind
) -> str | int:
    if sort_by is LsSortBy.TIME:
        return formatting.time_of(entry, time_kind) or ""
    if sort_by is LsSortBy.SIZE:
        # A row whose stat failed sorts as 0, as GNU's zeroed stat does.
        if entry.extra.get(STAT_FAILED_KEY):
            return 0
        return content_size(entry)
    return entry.name


def _order_rows(
    rows: list[FileStat],
    sort_by: LsSortBy,
    reverse: bool,
    *,
    time_kind: LsTimeKind = LsTimeKind.MTIME,
    group_dirs_first: bool = False,
    widths: Widths = name_widths,
) -> list[int]:
    """Indices of ``rows`` in GNU ls order.

    GNU's `-t`/`-S` comparators fall back to the name when the timestamps or
    sizes tie, and `-r` negates the whole comparison, tie-break included. A
    stable name sort followed by the primary key reproduces the first half;
    reversing the finished order reproduces the second. `-X` and
    `--sort=width` are stable sorts over the name order too; `-v` is
    ``sort -V``'s order; `-U` keeps the listing order, and `-r` does
    not reverse it (GNU's `-r` reverses while sorting, and `-U` does not
    sort). `--group-directories-first` partitions the finished
    order, so the directories come first in every sort but `-U`, where
    GNU ignores it.

    Args:
        rows (list[FileStat]): The stats to order.
        sort_by (LsSortBy): The active sort key.
        reverse (bool): Whether `-r` is in effect.
        time_kind (LsTimeKind): Which timestamp `-t` compares.
        group_dirs_first (bool): `--group-directories-first`.
        widths (Widths): what `--sort=width` compares.
    """
    if sort_by is LsSortBy.NONE:
        order = list(range(len(rows)))
    elif sort_by is LsSortBy.VERSION:
        order = sort_by_version([row.name for row in rows])
    else:
        order = sorted(range(len(rows)), key=lambda i: rows[i].name)
        if sort_by is LsSortBy.EXTENSION:
            order.sort(key=lambda i: _extension_of(rows[i].name))
        elif sort_by is LsSortBy.WIDTH:
            order.sort(key=widths([row.name for row in rows]).__getitem__)
        elif sort_by is not LsSortBy.NAME:
            # -t and -S list newest/largest first.
            order.sort(
                key=lambda i: _primary_value(rows[i], sort_by, time_kind),
                reverse=True,
            )
    if reverse and sort_by is not LsSortBy.NONE:
        order.reverse()
    if group_dirs_first and sort_by is not LsSortBy.NONE:
        order = [i for i in order if rows[i].type is FileType.DIRECTORY] + [
            i for i in order if rows[i].type is not FileType.DIRECTORY
        ]
    return order


def sort_stats(
    entries: list[FileStat],
    sort_by: LsSortBy,
    reverse: bool,
    *,
    time_kind: LsTimeKind = LsTimeKind.MTIME,
    group_dirs_first: bool = False,
    widths: Widths = name_widths,
) -> list[FileStat]:
    if sort_by is LsSortBy.NONE:
        return entries.copy()
    return [
        entries[i]
        for i in _order_rows(
            entries,
            sort_by,
            reverse,
            time_kind=time_kind,
            group_dirs_first=group_dirs_first,
            widths=widths,
        )
    ]


async def _operand_stat(
    path: PathSpec, stat: StatFn, deref: bool = False
) -> FileStat | None:
    """An operand's stat, None for a path nothing is at.

    Args:
        path (PathSpec): the operand.
        stat (StatFn): the stat it is asked through.
        deref (bool): -L; the namespace has followed its own links
            already, so a link row left is one its store reports, which
            is never followed and answers as nothing there.

    Raises:
        OSError: when its stat fails other than by absence.
    """
    try:
        found = await stat(path)
    except MISS_ERRORS:
        return None
    return None if deref and found.type is FileType.SYMLINK else found


async def _file_entry(
    path: PathSpec,
    stat: StatFn,
) -> FileStat | None:
    """The row of an operand that is no directory, None for a directory
    or a path nothing is at.

    Args:
        path (PathSpec): the operand.
        stat (StatFn): the stat it is asked through.

    Raises:
        OSError: when its stat fails other than by absence.
    """
    s = await _operand_stat(path, stat)
    if s is None or s.type == FileType.DIRECTORY:
        return None
    return _as_operand(s, path)


def _as_operand(s: FileStat, path: PathSpec) -> FileStat:
    """GNU ls prints a file operand as given (`ls sub/x.txt` shows
    sub/x.txt, not x.txt); the row carries the operand spelling.

    Args:
        s (FileStat): the operand's stat.
        path (PathSpec): the operand.
    """
    return replace(s, name=path.raw_path)


def _link_row(
    path: PathSpec, links: LinkView | None, stdin: ByteSource | None
) -> FileStat | None:
    """The row for an operand that is itself a symlink, else None, named
    with the operand's own spelling like every other ls row.

    Args:
        path (PathSpec): the operand being listed.
        links (LinkView | None): the namespace's symlink facts.
        stdin (ByteSource | None): standard input, which the links
            naming it lead to.
    """
    standing = stdin_link(path, stdin)
    if standing is not None:
        return standing
    if links is None:
        return None
    row = links.stat_at(path.virtual)
    if row is None:
        return None
    return replace(row, name=path.raw_path)


def _child_spec(path: PathSpec, name: str) -> PathSpec:
    child = path.child(name)
    return PathSpec(
        virtual=child,
        directory=child,
        resolved=False,
        vfs_path=rekey(path.virtual, path.vfs_path, child),
    )


async def _mount_row(
    directory: PathSpec,
    name: str,
    stat_path: StatPath | None,
) -> FileStat:
    """The row for a child mount, carrying its real type.

    No backend can supply it: the parent's cannot see into the child
    mount, and the child's own answers its root with that mount's name
    for itself (``/``), which is why the row is renamed here the way the
    relay renames one. So the fact comes through the dispatcher, which
    routes to whichever mount owns the path.

    A mount root is not always a directory -- every workspace mounts
    ``/.bash_history`` as a whole mount serving one file -- and calling
    one a directory suffixes it with ``/`` under ``-F``, renders it
    ``drwxr-xr-x`` under ``-l``, and offers it to ``-R`` as something to
    descend. GNU lists a file that happens to be a mountpoint as an
    ordinary file row (pinned on coreutils 9.7 over a ``mount --bind``
    of one file onto another). A names-only listing or a caller with no
    dispatcher uses a synthetic directory row.

    Args:
        directory (PathSpec): the directory being listed.
        name (str): the child's own name.
        stat_path (StatPath | None): dispatcher-backed stat of one path.
    """
    if stat_path is not None:
        row = await stat_path(directory.child(name))
        if row is not None:
            return replace(row, name=name)
    return FileStat(name=name, type=FileType.DIRECTORY)


def _entry_row(
    name: str, *, directory: bool = False, stat_failed: bool = False
) -> FileStat:
    """Build a row using the name and optional slash from a listing.

    If stat failed, GNU keeps the name and uses ``?`` for metadata.

    Args:
        name (str): the entry's name.
        directory (bool): readdir marked the entry with a trailing slash.
        stat_failed (bool): stat was attempted and failed.
    """
    return FileStat(
        name=name,
        type=FileType.DIRECTORY if directory else FileType.FILE,
        extra={STAT_FAILED_KEY: True} if stat_failed else {},
    )


async def _stat_entries(
    path: PathSpec,
    names: list[str],
    *,
    stat: StatFn,
    all_files: bool,
    links: LinkView | None = None,
    deref: bool = False,
    child_mounts: ChildMounts | None = None,
    stat_path: StatPath | None = None,
    stat_needed: bool = True,
    spell: Callable[[str], str] = str,
    ignore: Sequence[str] = (),
) -> tuple[list[FileStat], list[LsWarning]]:
    """Build a row for each visible name, including child mounts.

    Stat entries one at a time, as GNU does. A failed entry stat never
    fails the whole directory. The entry keeps its row and yields a
    minor warning.

    Args:
        path (PathSpec): the directory being listed.
        names (list[str]): entry paths from the backend readdir.
        stat (StatFn): backend stat.
        all_files (bool): keep dotfiles.
        links (LinkView | None): the namespace's symlink facts. The
            table's readdir names the links among the entries and its stat
            answers each with its own row.
        deref (bool): -L, report the target's stat under the link's own
            name instead of the link row. A dereferenced directory link
            then carries FileType.DIRECTORY, which is what makes -R
            descend it.
        child_mounts (ChildMounts | None): session-filtered child-mount
            names under a directory. A nested mount is namespace
            structure the backend readdir cannot name, merged here. GNU
            lists a mountpoint as an ordinary entry of
            its parent, so the merge is unconditional: withholding it
            under ``-R`` dropped the row whenever the parent's backend
            held no key of that name.
        stat_path (StatPath | None): dispatcher-backed stat, which is
            the only way to learn a child mount's real type. See
            ``_mount_row``.
        stat_needed (bool): the listing uses entry metadata. See
            ``stat_needed``.
        spell (Callable[[str], str]): an entry's path as the operand
            spelled it, for a diagnostic.
        ignore (Sequence[str]): the patterns of ``-I``, ``-B`` and
            ``--hide``; a name one matches is left out unstatted.
    """
    stats: list[FileStat] = []
    warnings: list[LsWarning] = []
    entry_stat = functools.partial(
        followed_stat, stat, links if deref else None
    )
    for entry in names:
        trimmed = entry.rstrip("/")
        name = trimmed.rsplit("/", 1)[-1]
        if (not all_files and name.startswith(".")) or ignored(ignore, name):
            continue
        directory = entry.endswith("/")
        if not stat_needed:
            stats.append(_entry_row(name, directory=directory))
            continue
        entry_spec = PathSpec(
            virtual=entry,
            directory=entry,
            resolved=False,
            vfs_path=rekey(path.virtual, path.vfs_path, entry),
        )
        try:
            s = await entry_stat(entry_spec)
        except Exception as exc:
            if not is_entry_error(exc):
                raise
            stats.append(
                _entry_row(name, directory=directory, stat_failed=True)
            )
            # An entry below an operand is never a command-line arg, so
            # GNU treats it as a minor problem (exit 1).
            warnings.append(
                LsWarning(
                    f"ls: cannot access '{spell(trimmed)}': "
                    f"{strerror_of(exc)}",
                    False,
                )
            )
            continue
        if not all_files and s.name.startswith("."):
            continue
        if deref and s.type is FileType.SYMLINK:
            # -L reports what each link leads to; one leading nowhere is
            # listed by name and reported, a minor problem (exit 1), where
            # the listing stats an entry at all.
            warnings.append(
                LsWarning(
                    f"ls: cannot access '{spell(trimmed)}': "
                    f"{posix_phrase(FsCondition.ENOENT)}",
                    False,
                )
            )
        stats.append(s)
    seen = {s.name for s in stats}
    for name in child_mounts(path.virtual) if child_mounts is not None else []:
        if name in seen:
            continue
        if not all_files and name.startswith("."):
            continue
        if ignored(ignore, name):
            continue
        seen.add(name)
        stats.append(
            await _mount_row(path, name, stat_path if stat_needed else None)
        )
    return stats, warnings


class DotRows:
    """The rows of the ``.`` and ``..`` that top a listing under ``-a``.

    Their stats go out beside the listing where its mount takes all three
    calls at once, else once the listing is in.

    Args:
        flags (LsFlags): the line's options.
        stat (StatFn): the listing's stat.
        stat_path (StatPath | None): the workspace's stat of a path.
        mounts (MountView | None): the mount boundaries.
    """

    def __init__(
        self,
        flags: LsFlags,
        stat: StatFn,
        stat_path: StatPath | None,
        mounts: MountView | None,
    ) -> None:
        self._names = [
            name for name in (".", "..") if not ignored(flags.ignore, name)
        ]
        self._stat = stat
        self._stat_path = stat_path
        self._mounts = mounts
        # How many calls a listing makes together, its rows' among them.
        self.calls = 3 if stat_needed(flags) else 1
        # The answers that came beside a listing, a failure kept for where
        # its row prints.
        self._asked: dict[
            tuple[str, str], FileStat | None | BaseException
        ] = {}

    async def beside(
        self, listing: Awaitable[list[str]], directory: PathSpec, operand: bool
    ) -> list[str]:
        """``listing``, its rows' stats asked for beside it where they may
        be: all are in once it answers or fails.

        Args:
            listing (Awaitable[list[str]]): the directory's listing.
            directory (PathSpec): the directory.
            operand (bool): whether the line names it.
        """
        if not self._goes_beside(directory.virtual, operand):
            return await listing
        names, _ = await asyncio.gather(
            listing, self._ask(directory), return_exceptions=True
        )
        if isinstance(names, BaseException):
            raise names
        return names

    def own(self, directory: PathSpec) -> FileStat | None:
        """A directory's own row, which its ``.`` is, or that one's failure
        raised; None where it was not asked for beside the listing.

        Args:
            directory (PathSpec): the directory.
        """
        asked = (directory.virtual, ".")
        if asked not in self._asked:
            return None
        row = self._asked[asked]
        if row is None:
            raise enoent(directory)
        if isinstance(row, BaseException):
            raise row
        return row

    async def rows(
        self, directory: PathSpec, found: list[LsWarning]
    ) -> list[FileStat]:
        """The rows of a listing that is in.

        Args:
            directory (PathSpec): the directory listed.
            found (list[LsWarning]): takes what ls says of a row whose stat
                failed.
        """
        rows = []
        for name in self._names:
            try:
                row = await self._answer(directory, name)
            except (OSError, ValueError) as exc:
                logger.debug(
                    "ls: stat %s/%s: %r", directory.virtual, name, exc
                )
                rows.append(_entry_row(name, stat_failed=True))
                found.append(
                    LsWarning(
                        f"ls: cannot access '{name}': {_err_text(exc)}", False
                    )
                )
                continue
            if row is None:
                row = FileStat(name=name, type=FileType.DIRECTORY)
            rows.append(replace(row, name=name))
        return rows

    def _goes_beside(self, virtual: str, operand: bool) -> bool:
        mounts = self._mounts
        if (
            self.calls == 1
            or mounts is None
            or mounts.concurrent_reads is None
            or mounts.concurrent_reads(virtual) < self.calls
        ):
            return False
        # Below an operand, the listings the walk came through hold both.
        return (
            operand
            or mounts.keeps_listings is None
            or not mounts.keeps_listings(virtual)
        )

    async def _ask(self, directory: PathSpec) -> None:
        rows = await asyncio.gather(
            *(self._look(directory, name) for name in self._names),
            return_exceptions=True,
        )
        for name, row in zip(self._names, rows, strict=True):
            self._asked[directory.virtual, name] = row

    async def _answer(self, directory: PathSpec, name: str) -> FileStat | None:
        if self.calls == 1:
            return None
        asked = (directory.virtual, name)
        if asked not in self._asked:
            return await self._look(directory, name)
        row = self._asked.pop(asked)
        if isinstance(row, BaseException):
            raise row
        return row

    async def _look(self, directory: PathSpec, name: str) -> FileStat | None:
        """The stat of a directory's ``.`` or ``..``, None for one another
        mount holds.

        GNU stats a parent across mounts. Here the synthetic row avoids
        contacting another backend to list this directory.

        Args:
            directory (PathSpec): the directory being listed.
            name (str): ``.`` or ``..``.
        """
        mounts = self._mounts
        target = posixpath.normpath(posixpath.join(directory.virtual, name))
        prefix = mount_prefix_of(directory.virtual, directory.vfs_path)
        if not (
            mounts.root_of(directory.virtual) == mounts.root_of(target)
            if mounts is not None
            else self._stat_path is not None or under_path(target, prefix)
        ):
            return None
        if self._stat_path is not None:
            return await self._stat_path(target)
        return await self._stat(
            PathSpec(
                virtual=target,
                directory=target,
                vfs_path=rekey(directory.virtual, directory.vfs_path, target),
            )
        )


async def probe_operand(
    path: PathSpec,
    *,
    readdir: ReaddirFn,
    stat: StatFn,
    all_files: bool = False,
    sort_by: LsSortBy = LsSortBy.NAME,
    reverse: bool = False,
    command_line_arg: bool = True,
    links: LinkView | None = None,
    deref: bool = False,
    follow_args: bool = False,
    child_mounts: ChildMounts | None = None,
    stat_path: StatPath | None = None,
    time_kind: LsTimeKind = LsTimeKind.MTIME,
    group_dirs_first: bool = False,
    stat_needed: bool = True,
    widths: Widths = name_widths,
    spell: Callable[[str], str] | None = None,
    budget: WalkBudget | None = None,
    ignore: Sequence[str] = (),
    stdin: ByteSource | None = None,
    batch_stat: Callable[[PathSpec], Awaitable[FileStat | None]] | None = None,
    dots: DotRows | None = None,
) -> tuple[Operand, list[LsWarning]]:
    """List one directory and report whether it turned out to be one.

    Args:
        path (PathSpec): the operand to list.
        readdir (ReaddirFn): backend directory lister.
        stat (StatFn): backend stat.
        all_files (bool): keep dotfiles.
        sort_by (LsSortBy): active sort key.
        reverse (bool): reverse the sort.
        command_line_arg (bool): False below an operand, where GNU downgrades
            a failure to a minor problem (exit 1).
        links (LinkView | None): the namespace's symlink facts.
        deref (bool): ``-L``, report what a listed link leads to.
        follow_args (bool): the command line's links were resolved on
            request (``-L``, ``-H``), so one that loops is an error
            rather than a link to list.
        child_mounts (ChildMounts | None): session-filtered child-mount
            names, merged into every listing: a mountpoint is an
            ordinary directory entry of its parent, ``-R`` or not.
        stat_path (StatPath | None): dispatcher-backed stat, for the
            child-mount rows no backend can supply.
        time_kind (LsTimeKind): which timestamp ``-t`` compares.
        group_dirs_first (bool): ``--group-directories-first``.
        stat_needed (bool): the listing uses entry metadata. See
            ``stat_needed``.
        widths (Widths): what ``--sort=width`` compares.
        spell (Callable[[str], str] | None): a path below the operand as
            the operand spelled it; None at the operand itself.
        budget (WalkBudget | None): under ``-R``, the entries the walk
            may still list; a directory past it is listed in its parent
            but not opened.
        ignore (Sequence[str]): the patterns a listed name is left out
            by.
        stdin (ByteSource | None): standard input, which the links
            naming it lead to.
        batch_stat (Callable | None): the stat the command's batch read
            holds for an operand, asked before its listing: a file there
            needs none, and a path the batch found missing fails as the
            listing would. A directory below an operand is not asked for.
        dots (DotRows | None): the ``.`` and ``..`` the listing shows, None
            for none.
    """
    # The operand is quoted as typed; a directory below it as the operand
    # spelled it.
    shown = path.raw_path if spell is None else spell(path.virtual)
    if spell is None:
        spell = functools.partial(
            respell_one, original=path.virtual, raw=path.raw_path
        )

    async def own_stat(p: PathSpec) -> FileStat:
        row = None if deref or dots is None else dots.own(p)
        if row is not None:
            return row
        return await followed_stat(stat, links if deref else None, p)

    warnings: list[LsWarning] = []
    structure_only = False
    if path.walk_error is None and (command_line_arg or not deref):
        # The table's readdir opens what a link leads to, as opendir(3)
        # does, so a link the line left unresolved is asked first: the
        # router already resolved every one this ls follows.
        link_row = _link_row(path, links, stdin)
        if link_row is not None:
            return Operand(path, link_row, []), warnings
    limit = None if budget is None else budget.listing_limit(path.virtual)
    try:
        held = (
            await batch_stat(path)
            if command_line_arg and batch_stat is not None
            else None
        )
        if held is not None:
            return Operand(path, _as_operand(held, path), []), warnings
        listing = (
            readdir(path) if limit is None else readdir(path, limit=limit)
        )
        names = await (
            listing
            if dots is None
            else dots.beside(listing, path, command_line_arg)
        )
    except (OSError, ValueError) as exc:
        if isinstance(exc, DotWalkError):
            # The operand did not resolve, so neither the path it
            # simplifies to nor the names the namespace owes it answer.
            # A command-line link whose stat loops is the exception: GNU
            # lstats it then and lists the link itself, unless -L or -H
            # asked for the target (coreutils 9.7).
            if (
                isinstance(exc, DotWalkLoop)
                and command_line_arg
                and not follow_args
            ):
                link_row = _link_row(path, links, stdin)
                if link_row is not None:
                    return Operand(path, link_row, []), warnings
            refusal = LsWarning(
                f"ls: cannot access '{shown}': {fs_strerror(exc)}",
                command_line_arg,
            )
            if command_line_arg:
                warnings.append(refusal)
                return Operand(path, None, []), warnings
            return Operand(path, None, [], ((0, refusal),)), warnings
        found: FileStat | None = None
        refused: str | None = None
        try:
            found = await _operand_stat(path, own_stat, deref)
        except OSError as stat_exc:
            refused = _err_text(stat_exc)
        if found is not None and found.type != FileType.DIRECTORY:
            return Operand(path, _as_operand(found, path), []), warnings
        unopened = _unopened(exc)
        if (
            # A directory the session may not open, or its store does not
            # list, is refused whole: the names the namespace owes it (a
            # link in it, a mount below it) are as much its listing as the
            # backend's are.
            not isinstance(exc, WALK_ERRORS)
            or unopened
            or child_mounts is None
            or not child_mounts(path.virtual)
        ):
            # GNU 9.7 stats an operand before it opens one: a stat that
            # fails is what it names, and a directory it may not read is
            # worded apart, the entry being there.
            reason = _err_text(exc) if refused is None else refused
            verb = (
                "cannot open directory"
                if found is not None and unopened
                else "cannot access"
            )
            refusal = LsWarning(
                f"ls: {verb} '{shown}': {reason}",
                command_line_arg,
            )
            if command_line_arg and verb == "cannot access":
                warnings.append(refusal)
                return Operand(path, None, []), warnings
            # A directory that is there but will not open is reported
            # where its listing would have printed (GNU 9.7).
            return Operand(path, None, [], ((0, refusal),)), warnings
        # No backend serves it, but the namespace owes it children (a
        # nested mount, a link's ancestors), so the dispatcher lists it as a
        # directory and ls must agree: the merge below renders those
        # rows from an empty backend listing.
        names = []
        structure_only = True

    if not names and not structure_only:
        try:
            row = await _file_entry(path, own_stat)
        except OSError as refusal:
            logger.debug(
                "ls: %s listed empty, its stat refused: %s",
                path.virtual,
                refusal,
            )
            row = None
        if row is not None:
            return Operand(path, row, []), warnings

    if budget is not None:
        names = [name for name in names if budget.spend(path.virtual)]
    entries, entry_ws = await _stat_entries(
        path,
        names,
        stat=stat,
        all_files=all_files,
        links=links,
        deref=deref,
        child_mounts=child_mounts,
        stat_path=stat_path,
        stat_needed=stat_needed,
        spell=spell,
        ignore=ignore,
    )
    warnings.extend(entry_ws)
    entries = sort_stats(
        entries,
        sort_by,
        reverse,
        time_kind=time_kind,
        group_dirs_first=group_dirs_first,
        widths=widths,
    )
    return Operand(path, None, [(path, entries)]), warnings


async def _operand_row(
    path: PathSpec,
    stat: StatFn,
    links: LinkView | None,
    child_mounts: ChildMounts | None,
    stdin: ByteSource | None = None,
    deref: bool = False,
) -> FileStat | LsWarning:
    """The row ``ls -d`` prints for one operand, or why it cannot.

    Args:
        path (PathSpec): the operand to stat.
        stat (StatFn): backend stat.
        links (LinkView | None): the namespace's symlink facts.
        child_mounts (ChildMounts | None): session-filtered child-mount
            names, which make a path no backend serves a directory.
        stdin (ByteSource | None): standard input, which the links
            naming it lead to.
        deref (bool): -L; the namespace has followed its own links
            already, so a link row left is one its store reports, which
            is never followed and answers as nothing there.
    """
    link_row = _link_row(path, links, stdin)
    if link_row is not None:
        return link_row
    try:
        listed = await stat(path)
    except (OSError, ValueError) as exc:
        if (
            isinstance(exc, WALK_ERRORS)
            and not isinstance(exc, (DotWalkError, StoreError))
            and child_mounts is not None
            and child_mounts(path.virtual)
        ):
            # No backend serves it, but the namespace owes it
            # children, so the dispatcher stats it as a directory and -d
            # must print the same row.
            return FileStat(name=path.raw_path, type=FileType.DIRECTORY)
        return LsWarning(
            f"ls: cannot access '{path.raw_path}': {_err_text(exc)}", True
        )
    if deref and listed.type is FileType.SYMLINK:
        return LsWarning(
            f"ls: cannot access '{path.raw_path}': {strerror_of(enoent(path))}",
            True,
        )
    # GNU ls -d prints the operand as given.
    return replace(listed, name=path.raw_path)


async def _operand_key(
    operand: Operand,
    *,
    sort_by: LsSortBy,
    stat: StatFn,
) -> FileStat:
    """Sort row for one operand, named with the operand's own spelling."""
    if operand.row is not None:
        return operand.row
    if sort_by not in (LsSortBy.TIME, LsSortBy.SIZE):
        return FileStat(name=operand.path.raw_path, type=FileType.DIRECTORY)
    try:
        s = await stat(operand.path)
    except (OSError, ValueError):
        # The stat only supplies a sort key; an operand that cannot be
        # statted sorts as if it had none rather than failing the listing.
        return FileStat(name=operand.path.raw_path, type=FileType.DIRECTORY)
    return replace(s, name=operand.path.raw_path)


async def _sort_operands(
    operands: list[Operand],
    *,
    sort_by: LsSortBy,
    reverse: bool,
    stat: StatFn,
    time_kind: LsTimeKind = LsTimeKind.MTIME,
    widths: Widths = name_widths,
) -> list[Operand]:
    keys = await each_operand(
        operands, functools.partial(_operand_key, sort_by=sort_by, stat=stat)
    )
    return [
        operands[i]
        for i in _order_rows(
            keys, sort_by, reverse, time_kind=time_kind, widths=widths
        )
    ]


def _canonical(links: LinkView | None, virtual: str) -> str:
    """The path GNU's ``--hyperlink`` points an entry at: its own with
    every link on the way resolved, a missing target included.

    Args:
        links (LinkView | None): the namespace's symlink facts.
        virtual (str): the entry's absolute virtual path.
    """
    return links.resolve(virtual) if links is not None else virtual


def _hyperlinked(name: str, virtual: str) -> str:
    """A name wrapped in the OSC 8 hyperlink GNU emits under
    ``--hyperlink``, pointing at the entry's virtual path.

    Args:
        name (str): the name as rendered.
        virtual (str): the entry's absolute virtual path.
    """
    return f"\x1b]8;;file://{uri_escape(virtual)}\x07{name}\x1b]8;;\x07"


URI_SAFE = frozenset(string.ascii_letters + string.digits + "~_-./")


def uri_escape(path: str) -> str:
    """Percent-encode a path for a ``file:`` URI the way GNU ls does:
    every byte outside the unreserved set and ``/`` is ``%xx`` in
    lowercase hex, so a space, ``?`` or ``#`` cannot end the path.

    Args:
        path (str): the absolute virtual path.
    """
    return "".join(
        c if c in URI_SAFE else "".join(f"%{b:02x}" for b in encode_text(c))
        for c in path
    )


def _decorated_names(
    entries: list[FileStat],
    hrefs: list[str] | None,
    long: bool,
    quote: Quote | None,
    align: bool,
) -> list[str] | None:
    """The name column quoted, lined up and hyperlinked, None when every
    name prints as it is.

    Where ``align`` asks and a name of the group is quoted, every bare one
    takes a space before it, so the names line up past the opening
    quotes. A lined-up name keeps its quotes outside its hyperlink;
    any other name is linked whole, quotes and all.

    Args:
        entries (list[FileStat]): the rows.
        hrefs (list[str] | None): each row's virtual path, when linking.
        long (bool): whether the long format's ``-> target`` applies.
        quote (Quote | None): how a name or a link target
            prints; None for as it is.
        align (bool): the quoting style and format line bare names up.
    """
    if hrefs is None and quote is None:
        return None
    quoted = [e.name if quote is None else quote(e.name) for e in entries]
    opened = [quote is not None and q.startswith(_QUOTES) for q in quoted]
    spaced = align and any(opened)
    out: list[str] = []
    for i, e in enumerate(entries):
        name = quoted[i]
        if hrefs is not None:
            name = (
                name[0] + _hyperlinked(name[1:-1], hrefs[i]) + name[-1]
                if spaced and opened[i]
                else _hyperlinked(name, hrefs[i])
            )
        if spaced and not opened[i]:
            name = " " + name
        target = e.extra.get(LINK_TARGET_KEY)
        if long and e.type is FileType.SYMLINK and isinstance(target, str):
            shown = target if quote is None else quote(target)
            if hrefs is not None:
                shown = _hyperlinked(shown, hrefs[i])
            name += " -> " + shown
        out.append(name)
    return out


def stat_needed(flags: LsFlags) -> bool:
    """Stat entries only when the listing needs metadata.

    A plain listing prints the names from readdir. This also decides
    whether a failed entry stat reaches stderr. The long format, time
    and size sorts, ``-i``, ``-s``, ``-Z`` and ``--hyperlink`` read metadata.
    ``-R``, indicators such as ``-F``, and
    ``--group-directories-first`` need the actual entry type.
    Mirrors TS ``statNeeded``.

    Args:
        flags (LsFlags): the parsed listing options.
    """
    return (
        flags.layout is LsFormat.VERBOSE
        or flags.sort_by in (LsSortBy.TIME, LsSortBy.SIZE)
        or flags.columns.inode
        or flags.columns.blocks
        or flags.columns.context
        or flags.hyperlink
        or flags.recursive
        or flags.indicator is not LsIndicator.NONE
        or flags.group_dirs_first
    )


def reads_types_only(flags: LsFlags) -> bool:
    """Whether a listing reads no more of an entry than its name and type,
    which a directory listing holds. Mirrors TS ``readsTypesOnly``.

    Args:
        flags (LsFlags): the parsed listing options.
    """
    return flags.indicator is not LsIndicator.CLASSIFY and not stat_needed(
        replace(
            flags,
            recursive=False,
            indicator=LsIndicator.NONE,
            group_dirs_first=False,
        )
    )


@dataclass(slots=True)
class _Lines:
    """How a listing's lines go out: as text, under ``--zero`` an entry
    ended by a NUL, and under ``--dired`` each indented, with the byte
    offsets of its names kept for the lines that close the listing.

    Args:
        zero (bool): ``--zero``.
        dired (bool): ``--dired`` on a long listing.
        quoting (str): the ``--quoting-style`` word.
    """

    zero: bool = False
    dired: bool = False
    quoting: str = "literal"
    headers: set[int] = field(default_factory=set)
    extents: dict[int, tuple[int, int]] = field(default_factory=dict)
    offset: int = 0
    names: list[int] = field(default_factory=list)
    subdirectories: list[int] = field(default_factory=list)

    def _indented(self, lines: list[str]) -> bytes:
        out = bytearray()
        for i, line in enumerate(lines):
            raw = encode_text(line)
            if not raw:
                out += b"\n"
                continue
            at = self.offset + len(out) + _DIRED_INDENT
            if i in self.headers:
                self.subdirectories += [at, at + len(raw) - 1]
            elif i in self.extents:
                start, size = self.extents[i]
                self.names += [at + start, at + start + size]
            out += b"  " + raw + b"\n"
        self.offset += len(out)
        return bytes(out)

    def written(self, lines: list[str]) -> bytes:
        """A block of lines as they go out; ``lines`` is left empty.

        Args:
            lines (list[str]): the block.
        """
        if self.dired:
            out = self._indented(lines)
        elif self.zero:
            out = b"".join(
                encode_text(line)
                + (b"\n" if i in self.headers or not line else b"\0")
                for i, line in enumerate(lines)
            )
        else:
            out = format_records(lines)
        lines.clear()
        self.headers.clear()
        self.extents.clear()
        return out

    def closing(self) -> bytes:
        """What ends a ``--dired`` listing, nothing for any other."""
        if not self.dired:
            return b""
        lines = []
        if self.names:
            lines.append(f"//DIRED// {' '.join(map(str, self.names))}")
        if self.subdirectories:
            spans = " ".join(map(str, self.subdirectories))
            lines.append(f"//SUBDIRED// {spans}")
        lines.append(f"//DIRED-OPTIONS// --quoting-style={self.quoting}")
        return format_records(lines)


@dataclass(frozen=True, slots=True)
class RenderOpts:
    flags: LsFlags
    lines: _Lines
    quote: Quote | None
    identity: Identity | None
    align: bool


def _render_group(
    entries: list[FileStat],
    render: RenderOpts,
    results: list[str],
    *,
    hrefs: list[str] | None = None,
    targets: list[FileStat | None] | None = None,
) -> None:
    flags = render.flags
    long = flags.layout is LsFormat.VERBOSE
    names = _decorated_names(entries, hrefs, long, render.quote, render.align)
    if long:
        marked = long_names(
            entries, names, flags.indicator, targets or [None] * len(entries)
        )
        first = len(results)
        results.extend(
            formatting.format_ls_long(
                entries,
                human=flags.human,
                identity=render.identity,
                columns=flags.columns,
                names=marked,
            )
        )
        if render.lines.dired:
            for i, entry in enumerate(entries):
                column = (
                    marked[i]
                    if marked is not None
                    else formatting.ls_name(entry)
                )
                name = (
                    entry.name
                    if render.quote is None
                    else render.quote(entry.name)
                )
                start = len(encode_text(results[first + i])) - len(
                    encode_text(column)
                )
                skipped = len(encode_text(column[: column.find(name)]))
                render.lines.extents[first + i] = (
                    start + skipped,
                    len(encode_text(name)),
                )
    else:
        rows = format_simple(
            entries,
            indicator=flags.indicator,
            columns=flags.columns,
            names=names,
            human=flags.human,
            aligned=flags.layout is not LsFormat.COMMAS,
        )
        results.extend(
            laid_out(
                rows, flags.layout, flags.width, flags.tabsize, flags.utf8
            )
        )


def _spoken(line: str, program: str) -> str:
    """A line ls said, in the words of the name it was run under.

    Args:
        line (str): the line.
        program (str): that name.
    """
    return program + line[2:] if line.startswith("ls:") else line


def _finish(
    out: bytes,
    warnings: list[LsWarning],
    notices: Sequence[str],
    program: str = "ls",
) -> tuple[ByteSource, IOResult]:
    """The listing, with what GNU reports before it said on ``io`` first.

    Args:
        out (bytes): the listing.
        warnings (list[LsWarning]): reported before the listing.
        notices (Sequence[str]): stderr lines that come first of all.
        program (str): the name the listing was run under.
    """
    io = IOResult(exit_code=exit_status_for(warnings))
    lines = [
        _spoken(line, program)
        for line in (*notices, *(w.message for w in warnings))
    ]
    if not out:
        io.stderr = format_optional_records(lines)
        return out, io
    notes = [(0, format_records(lines))] if lines else []
    return at_offsets(out, notes, io), io


def quote_of(flags: LsFlags) -> Quote | None:
    """How a listing prints a name, None as it is.

    Args:
        flags (LsFlags): the parsed flags.
    """
    if flags.quoting == "literal" and not flags.hide_control:
        return None
    return functools.partial(
        quote_name, style=flags.quoting, hide=flags.hide_control
    )


def heading(
    name: str, virtual: str, flags: LsFlags, links: LinkView | None
) -> str:
    """The line above what a directory holds, where a listing has more than
    one.

    Args:
        name (str): the directory, as the line spells it.
        virtual (str): its virtual path.
        flags (LsFlags): the parsed flags.
        links (LinkView | None): the namespace's links.
    """
    quote = quote_of(flags)
    shown = name if quote is None else quote(name)
    if flags.hyperlink:
        shown = _hyperlinked(shown, _canonical(links, virtual))
    return f"{shown}:"


def _operands_at_once(
    paths: Sequence[PathSpec], mounts: MountView | None, calls: int
) -> int:
    """How many operands are probed at once, each with ``calls`` calls: as
    many as every mount that holds one takes.

    Args:
        paths (Sequence[PathSpec]): the operands.
        mounts (MountView | None): the mount boundaries.
        calls (int): the calls one probe makes together.
    """
    if not paths or mounts is None or mounts.concurrent_reads is None:
        return OPERAND_CONCURRENCY
    most = min(mounts.concurrent_reads(path.virtual) for path in paths)
    return max(1, most // calls)


async def ls(
    paths: list[PathSpec],
    *,
    readdir: ReaddirFn,
    stat: StatFn,
    flags: LsFlags = LsFlags(),
    links: LinkView | None = None,
    child_mounts: ChildMounts | None = None,
    mounts: MountView | None = None,
    stat_path: StatPath | None = None,
    identity: Identity | None = None,
    program: str = "ls",
    stdin: ByteSource | None = None,
    batch_stat: Callable[[PathSpec], Awaitable[FileStat | None]] | None = None,
) -> tuple[ByteSource, IOResult]:
    results: list[str] = []
    warnings: list[LsWarning] = []
    long = flags.layout is LsFormat.VERBOSE
    target_links = (
        links
        if long
        and flags.indicator in (LsIndicator.FILE_TYPE, LsIndicator.CLASSIFY)
        else None
    )
    quote = quote_of(flags)
    widths = functools.partial(name_widths, quote=quote, utf8=flags.utf8)
    lines = _Lines(
        flags.zero, flags.dired and long and not flags.hyperlink, flags.quoting
    )
    render = RenderOpts(
        flags=flags,
        lines=lines,
        quote=quote,
        identity=identity,
        align=flags.quoting in _ALIGNED_STYLES
        and flags.layout in _ALIGNED_LAYOUTS,
    )

    if flags.list_dir:
        # -d turns every operand into a plain row, sorted together and
        # printed with no headers.
        rows: list[FileStat] = []
        row_hrefs: list[str] = []
        found_rows = await each_operand(
            paths,
            functools.partial(
                _operand_row,
                stat=stat,
                links=links,
                child_mounts=child_mounts,
                stdin=stdin,
                deref=flags.deref,
            ),
        )
        for p, row in zip(paths, found_rows, strict=True):
            if isinstance(row, LsWarning):
                warnings.append(row)
                continue
            rows.append(row)
            row_hrefs.append(p.virtual)
        if len(rows) > 1 and flags.sort_by is not LsSortBy.NONE:
            order = _order_rows(
                rows,
                flags.sort_by,
                flags.reverse,
                time_kind=flags.time_kind,
                group_dirs_first=flags.group_dirs_first,
                widths=widths,
            )
            rows = [rows[i] for i in order]
            row_hrefs = [row_hrefs[i] for i in order]
        _render_group(
            rows,
            render,
            results,
            hrefs=(
                [_canonical(links, p) for p in row_hrefs]
                if flags.hyperlink
                else None
            ),
            targets=await link_targets(rows, row_hrefs, target_links),
        )
        return _finish(
            lines.written(results) + lines.closing(),
            warnings,
            flags.notices,
            program,
        )

    needed = stat_needed(flags)
    dots = (
        DotRows(flags, stat, stat_path, mounts)
        if flags.show_dot_entries
        else None
    )
    # For names-only -a, all rows are sorted together once `.` and `..` are
    # among them. A recursive walk needs the original rows sorted for descent.
    probe = functools.partial(
        probe_operand,
        readdir=readdir,
        stat=stat,
        all_files=flags.all_files,
        sort_by=LsSortBy.NONE
        if flags.show_dot_entries and not needed
        else flags.sort_by,
        reverse=flags.reverse,
        links=links,
        deref=flags.deref,
        follow_args=flags.follow_args,
        child_mounts=child_mounts,
        stat_path=stat_path,
        time_kind=flags.time_kind,
        group_dirs_first=flags.group_dirs_first,
        stat_needed=needed,
        widths=widths,
        ignore=flags.ignore,
        stdin=stdin,
        batch_stat=batch_stat,
        dots=dots,
    )
    operands: list[Operand] = []
    budgets: dict[int, WalkBudget] = {}

    async def probed(
        p: PathSpec,
    ) -> tuple[Operand, list[LsWarning], WalkBudget | None]:
        budget = WalkBudget(p, mounts) if flags.recursive else None
        operand, p_ws = await probe(p, budget=budget)
        return operand, p_ws, budget

    # The operands are probed together, as many as their mounts take at
    # once, and reported in operand order. Under -R a probe may read its
    # operand's whole subtree into the walk's cache, which keeps only the
    # subtree a depth-first walk is in, so there the operands go one at a
    # time.
    for operand, p_ws, budget in await each_operand(
        paths,
        probed,
        1
        if flags.recursive
        else _operands_at_once(
            paths, mounts, 1 if dots is None else dots.calls
        ),
    ):
        warnings.extend(p_ws)
        if budget is not None:
            budgets[id(operand)] = budget
        operands.append(operand)
    if len(operands) > 1 and flags.sort_by is not LsSortBy.NONE:
        operands = await _sort_operands(
            operands,
            sort_by=flags.sort_by,
            reverse=flags.reverse,
            stat=stat,
            time_kind=flags.time_kind,
            widths=widths,
        )

    async def below(
        path: PathSpec,
        entries: list[FileStat],
        chain: tuple[str, ...],
        spell: Callable[[str], str],
        budget: WalkBudget | None,
    ) -> Nested[tuple[PathSpec, list[FileStat]] | LsWarning]:
        # -R lists each directory below an operand as the walk reaches it,
        # in pre-order, so a reader that stops early stops the walk; what
        # the walk reports goes out where the walk meets it.
        real = links.resolve if flags.deref and links is not None else None
        if real is not None and not chain:
            chain = (real(path.virtual),)
        for entry in entries:
            if entry.type != FileType.DIRECTORY:
                continue
            child_path = _child_spec(path, entry.name)
            if mounts is not None and mounts.is_root(child_path.virtual):
                # A nested mount's root. Its row belongs here, but its
                # listing is another backend's, which this walk cannot
                # read: the cross-mount fan-out renders that group.
                continue
            if budget is not None and not budget.opens(child_path.virtual):
                continue
            under = chain
            if real is not None:
                # Under -L a directory is the one it resolves to, and one
                # open above this one is never listed again (exit 2).
                here = real(child_path.virtual)
                if here in chain:
                    yield LsWarning(
                        f"ls: {spell(child_path.virtual)}: "
                        "not listing already-listed directory",
                        True,
                    )
                    continue
                under = (*chain, here)
            child, child_ws = await probe(
                child_path,
                command_line_arg=False,
                spell=spell,
                budget=budget,
            )
            for warning in (*child_ws, *(note for _, note in child.notes)):
                yield warning
            for dir_spec, listed in child.groups:
                yield dir_spec, listed
                yield below(dir_spec, listed, under, spell, budget)

    finished: set[int] = set()

    async def groups(
        operand: Operand,
    ) -> AsyncIterator[tuple[PathSpec, list[FileStat]] | LsWarning]:
        spell = functools.partial(
            respell_one,
            original=operand.path.virtual,
            raw=operand.path.raw_path,
        )
        budget = budgets.get(id(operand))
        for _, note in operand.notes:
            yield note
        for dir_spec, entries in operand.groups:
            yield dir_spec, entries
            if flags.recursive:
                walked: AsyncIterator[
                    tuple[PathSpec, list[FileStat]] | LsWarning
                ] = depth_first(below(dir_spec, entries, (), spell, budget))
                async for item in walked:
                    yield item
        if budget is not None:
            for line in budget.stopped:
                yield LsWarning(f"ls: {line}", False)
        finished.add(id(operand))

    async def pieces() -> AsyncGenerator[bytes | LsWarning, None]:
        # The listing a block at a time, each warning the walk meets
        # between the blocks it falls between.
        # ls names every listed directory once there is more than one
        # operand (or under -R); a lone directory operand is listed bare.
        headed = flags.recursive or len(paths) > 1
        rows = [o.row for o in operands if o.row is not None]
        row_paths = [o.path.virtual for o in operands if o.row is not None]
        _render_group(
            rows,
            render,
            results,
            hrefs=(
                [_canonical(links, p) for p in row_paths]
                if flags.hyperlink
                else None
            ),
            targets=await link_targets(rows, row_paths, target_links),
        )
        printed = bool(rows)
        if results:
            yield lines.written(results)
        for operand in operands:
            async for item in groups(operand):
                if isinstance(item, LsWarning):
                    yield item
                    continue
                dir_spec, entries = item
                if dots is not None:
                    found: list[LsWarning] = []
                    entries = sort_stats(
                        [*await dots.rows(dir_spec, found), *entries],
                        flags.sort_by,
                        flags.reverse,
                        time_kind=flags.time_kind,
                        group_dirs_first=flags.group_dirs_first,
                        widths=widths,
                    )
                    for warning in found:
                        yield warning
                if headed:
                    if printed:
                        results.append("")
                    header = respell_one(
                        dir_spec.virtual,
                        operand.path.virtual,
                        operand.path.raw_path,
                    )
                    lines.headers.add(len(results))
                    results.append(
                        heading(header, dir_spec.virtual, flags, links)
                    )
                if long or flags.columns.blocks:
                    results.append(
                        formatting.ls_total(
                            entries, flags.columns, flags.human
                        )
                    )
                entry_paths = (
                    [posixpath.join(dir_spec.virtual, e.name) for e in entries]
                    if flags.hyperlink or target_links is not None
                    else []
                )
                _render_group(
                    entries,
                    render,
                    results,
                    hrefs=(
                        [_canonical(links, p) for p in entry_paths]
                        if flags.hyperlink
                        else None
                    ),
                    targets=await link_targets(
                        entries, entry_paths, target_links
                    ),
                )
                printed = True
                if results:
                    yield lines.written(results)
        if lines.dired:
            yield lines.closing()

    # GNU looks at every operand before it lists one, so what that found
    # goes first; the rest goes where the walk met it.
    reported = list(warnings)
    pending = [
        _spoken(line, program)
        for line in (*flags.notices, *(w.message for w in warnings))
    ]
    if flags.recursive:
        io = IOResult()

        async def stream() -> AsyncIterator[bytes]:
            try:
                async with aclosing(pieces()) as walked:
                    async for piece in walked:
                        if isinstance(piece, LsWarning):
                            reported.append(piece)
                            pending.append(_spoken(piece.message, program))
                            continue
                        if pending:
                            await say(io, format_records(pending))
                            pending.clear()
                        yield piece
            finally:
                # A reader that stops early still gets what was found for
                # the operands it never finished, after what it read.
                seen = {id(warning) for warning in reported}
                for operand in operands:
                    if id(operand) in finished:
                        continue
                    budget = budgets.get(id(operand))
                    stopped = budget.stopped if budget is not None else ()
                    for warning in (
                        *(note for _, note in operand.notes),
                        *(LsWarning(f"ls: {line}", False) for line in stopped),
                    ):
                        if id(warning) not in seen:
                            seen.add(id(warning))
                            reported.append(warning)
                            pending.append(_spoken(warning.message, program))
                if pending:
                    await say(io, format_records(pending))
                io.exit_code = exit_status_for(reported)

        return stream(), io
    body: list[bytes] = []
    notes: list[tuple[int, bytes]] = []
    offset = 0
    async for piece in pieces():
        if isinstance(piece, LsWarning):
            reported.append(piece)
            pending.append(_spoken(piece.message, program))
            continue
        if pending:
            notes.append((offset, format_records(pending)))
            pending.clear()
        body.append(piece)
        offset += len(piece)
    out = b"".join(body)
    io = IOResult(exit_code=exit_status_for(reported))
    if not out:
        io.stderr = format_optional_records(pending)
        return out, io
    if pending:
        notes.append((offset, format_records(pending)))
    return at_offsets(out, notes, io), io


async def ls_generic(
    paths: list[PathSpec],
    ctx: Context,
    readdir: ReaddirFn,
    stat: StatFn,
    *,
    flags: LsFlags,
    program: str = "ls",
    batch_stat: Callable[[PathSpec], Awaitable[FileStat | None]] | None = None,
) -> tuple[ByteSource, IOResult]:
    """Run ls over resolved operands, GNU semantics; mirrors lsGeneric.

    The wiring resolves globs, defaults the operands from the cwd, and
    binds the backend ops (including the stat overlay); flag semantics
    live here, and the namespace facts (links, child mounts) and the
    identity the owner columns render ride ``ctx``. GNU looks at
    every operand before it lists one, so what it reports comes before
    what it lists (``ls d missing 2>&1``), all but a directory it does
    not list (one that will not open, one ``-L`` already listed),
    reported where that listing would have printed.

    Args:
        paths (list[PathSpec]): Glob-resolved operands, cwd-defaulted.
        ctx (Context): Flags and namespace facts from the
            dispatcher.
        readdir (ReaddirFn): Bound readdir called as ``readdir(p)``.
        stat (StatFn): Bound (overlaid) stat called as ``stat(p)``.
        flags (LsFlags): The options parsed before operand resolution.
        program (str): the name it was run under (``dir``, ``vdir``).
        batch_stat (Callable | None): the stat the command's batch read
            holds for an operand, asked before its listing.
    """
    return await ls(
        paths,
        readdir=readdir,
        stat=stat,
        links=links_of(ctx),
        child_mounts=(
            functools.partial(owed_names, ctx.vfs)
            if ctx.vfs is not None
            else None
        ),
        mounts=mounts_of(ctx),
        stat_path=vfs_stat_path(ctx.vfs),
        identity=identity_of(ctx),
        program=program,
        stdin=ctx.stdin,
        batch_stat=batch_stat,
        flags=flags,
    )


__all__ = [
    "LS_FAILURE",
    "LS_MINOR_PROBLEM",
    "LS_OK",
    "LsWarning",
    "Operand",
    "exit_status_for",
    "facts",
    "format_simple",
    "ignored",
    "laid_out",
    "ls",
    "ls_generic",
    "probe_operand",
    "sort_stats",
]
