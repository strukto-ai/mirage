import json
import logging
from collections import deque
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Iterable,
    Iterator,
    Mapping,
    Sequence,
)
from dataclasses import dataclass, field, replace
from datetime import tzinfo
from functools import partial

from mirage.commands.builtin.utils.formatting import (
    context_time,
    full_iso_time,
)
from mirage.commands.builtin.utils.links import dispatch_of, links_of
from mirage.commands.builtin.utils.paths import vfs_stat_path
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    stdin_stat,
    stdin_stream,
)
from mirage.commands.builtin.utils.tree import before_full_walk, depth_first
from mirage.commands.builtin.utils.types import Nested
from mirage.commands.spec import SPECS
from mirage.commands.spec.compile import compile_spec
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import Argument, CommandName, FlagValue
from mirage.commands.spec.usage import (
    extra_operand_error,
    missing_operand_error,
)
from mirage.commands.types import Context
from mirage.concurrency.limiter import owned_task, settle
from mirage.core.api.errors import ApiError
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.errors.posix import posix_phrase
from mirage.errors.render import format_fs_error
from mirage.errors.types import FsCondition
from mirage.io.cooperative import chunks
from mirage.io.stream import OutputStream, close_quietly, ensure_stream
from mirage.io.types import (
    ByteSource,
    DirectoryInput,
    IOResult,
    materialize,
)
from mirage.rs.diff import compare_pair
from mirage.rs.diff_types import (
    DiffMode,
    DiffOptions,
    PairResult,
)
from mirage.rs.errors import StreamRefusal
from mirage.rs.scan import refused
from mirage.rs.stream import open_stream
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import (
    byte_view,
    decode_text,
    encode_text,
    from_byte_view,
    utf8_locale,
)
from mirage.types import (
    LINK_TARGET_KEY,
    FileStat,
    FileType,
    Follow,
    JsonValue,
    LineFacts,
    PathSpec,
    ReadStreamFn,
    StatFn,
)
from mirage.utils.ascii import lower_ascii
from mirage.utils.clock import system_date
from mirage.utils.errors import MirageAbortError
from mirage.utils.fnmatch import fnmatch
from mirage.utils.glob_walk import glob_level
from mirage.utils.key_prefix import rekey
from mirage.utils.path import gnu_basename
from mirage.utils.quote import shell_quote
from mirage.utils.timezone import zone_from_env
from mirage.view.namespace_view import followed_stat
from mirage.view.types import LinkView, StatPath

logger = logging.getLogger(__name__)


@dataclass(frozen=True, slots=True)
class DiffFlags:
    """diff's line, parsed: one output style, what the comparison sets
    aside, and how lines are written; patterns and widths are spelled one
    character per byte, as the engine reads them."""

    options: DiffOptions = DiffOptions()
    labels: tuple[str, ...] = ()
    recursive: bool = False
    # -N reads a file missing on either side as empty, and
    # --unidirectional-new-file only one missing from the first.
    new_file: bool = False
    new_first: bool = False
    identical: bool = False
    # Each -x pattern and each -X file, with whether it was typed where
    # --ignore-file-name-case held: such a pattern matches without case.
    exclude: tuple[tuple[str, bool], ...] = ()
    exclude_from: tuple[tuple[PathSpec, bool], ...] = ()
    # -S starts a comparison of two directories at this name.
    starting_file: str | None = None
    # --ignore-file-name-case pairs names that differ only by case.
    ignore_name_case: bool = False
    # --no-dereference compares a link as itself: by the path it holds.
    no_dereference: bool = False
    # --from-file compares it with each operand, --to-file each with it.
    from_file: PathSpec | None = None
    to_file: PathSpec | None = None


class _Fatal(Exception):
    """What diff says as it gives up on a comparison and on every one
    after it."""

    def __init__(self, stderr: bytes) -> None:
        super().__init__(stderr)
        self.stderr = stderr


@dataclass(slots=True)
class _Walk:
    stream: ReadStreamFn
    readdir_fn: Callable[..., Awaitable[list[str]]]
    stat_fn: Callable[..., Awaitable[FileStat]]
    flags: DiffFlags
    excluded: tuple[tuple[str, bool], ...]
    switches: str
    stat_path: StatPath | None = None
    zone: tzinfo | None = None
    # An entry diff could not compare, reported as it goes on (exit 2).
    trouble: list[bytes] = field(default_factory=list)
    status: int = 0
    # The directory a path resolves to, where diff follows links.
    real: Callable[[str], str] | None = None
    # A regular file's size, None when unknown, for -q to answer unread.
    size_of: Callable[[PathSpec], Awaitable[int | None]] | None = None
    # The namespace's links, which --no-dereference reads as themselves.
    links: LinkView | None = None
    # What standard input held, read once, when it is named on both sides.
    held: bytes | None = None
    # Told the files the comparison is about to read, in order.
    reads: Callable[[Iterable[PathSpec]], None] | None = None
    # How many entries the mount serving a path is asked for together.
    concurrent_reads: Callable[[str], int] | None = None


Absent = tuple[bool, bool]

PRESENT: Absent = (False, False)

# How diff names each type but a regular file, which it calls a regular
# file or a regular empty file by its size (diffutils 3.10).
TYPE_NAMES = {
    FileType.DIRECTORY: "directory",
    FileType.SYMLINK: "symbolic link",
    FileType.CHAR_DEVICE: "character special file",
    FileType.BLOCK_DEVICE: "block special file",
    FileType.FIFO: "fifo",
    FileType.SOCKET: "socket",
}

# The characters GNU diff spells as a C escape in a header name. Any
# other control character is three octal digits.
HEADER_ESCAPES = {
    "\a": "a",
    "\b": "b",
    "\t": "t",
    "\n": "n",
    "\v": "v",
    "\f": "f",
    "\r": "r",
    '"': '"',
    "\\": "\\",
}


def _child_spec(parent: PathSpec, name: str) -> PathSpec:
    child = parent.virtual.rstrip("/") + "/" + name
    return PathSpec(
        virtual=child,
        directory=child,
        vfs_path=rekey(parent.virtual, parent.vfs_path, child),
        raw_path=parent.raw_path.rstrip("/") + "/" + name,
    )


def _stdin_directory(path: PathSpec, stdin: ByteSource | None) -> PathSpec:
    """An operand naming standard input by its device path, as the
    directory a ``< dir`` opened, which Linux's ``/dev/stdin`` leads to
    by that spelling; ``-`` stays standard input.

    Args:
        path (PathSpec): the operand.
        stdin (ByteSource | None): the command's input.
    """
    if (
        not isinstance(stdin, DirectoryInput)
        or stdin.path is None
        or path.raw_path == "-"
        or not is_stdin(path)
    ):
        return path
    return replace(PathSpec.from_str_path(stdin.path), raw_path=path.raw_path)


def quote_header_name(name: str) -> str:
    """A file name as GNU diff writes it in a header line.

    GNU diff double-quotes a name holding a space, a double quote, a
    backslash or a control character, and writes each of those but the
    space as a C escape (``"sp ace"``, ``"t\\tab"``); any other name,
    bytes above ASCII included, is written as it is. The ``---`` and
    ``+++`` lines and the ``diff -r`` line use it; the ``Only in`` and
    ``Files ... differ`` lines do not.

    Args:
        name (str): the name as typed or walked.
    """
    if not any(ch == " " or ch in HEADER_ESCAPES or ch < " " for ch in name):
        return name
    out: list[str] = []
    for ch in name:
        if ch in HEADER_ESCAPES:
            out.append("\\" + HEADER_ESCAPES[ch])
        elif ch < " ":
            out.append(f"\\{ord(ch):03o}")
        else:
            out.append(ch)
    return '"' + "".join(out) + '"'


async def _both_sides[T](
    walk: _Walk,
    paths: Sequence[PathSpec],
    ask: Callable[[int], Awaitable[T]],
) -> tuple[T, T]:
    """What each side answers, the two asked together where their mounts
    take two calls at once, and the first side's failure raised first.

    Args:
        walk (_Walk): the comparison's reads.
        paths (Sequence[PathSpec]): the two sides.
        ask (Callable[[int], Awaitable[T]]): asks for a side, 0 or 1.
    """
    width = walk.concurrent_reads
    one, two = [
        answer
        async for answer in glob_level(
            (0, 1),
            ask,
            None if width is None else lambda side: width(paths[side].virtual),
        )
    ]
    return one, two


def _reported(exc: Exception) -> bool:
    """Whether diff reports a failure as trouble of its own, where any
    other ends the command.

    Args:
        exc (Exception): the failure.
    """
    return isinstance(
        exc, (*FS_ERRORS, ApiError, RuntimeError)
    ) and not isinstance(exc, MirageAbortError)


async def _header_time(walk: _Walk, path: PathSpec, absent: bool) -> str:
    """The time a unified or context header gives one side, as diffutils
    prints it.

    The modification time as ``%Y-%m-%d %H:%M:%S.%N %z`` for a unified
    header and ``%a %b %e %T %Y`` for a context one, in the zone ``TZ``
    names, read through the dispatcher as ``stat`` reads it, so a time
    ``touch`` keeps in the namespace shows; the epoch for a side -N
    reads as absent; and the present moment for standard input, as
    POSIX asks and diffutils does.

    Args:
        walk (_Walk): the reads and the parsed line.
        path (PathSpec): the side.
        absent (bool): whether -N reads it as absent.
    """
    layout = (
        context_time if walk.flags.options.mode == "context" else full_iso_time
    )
    if absent:
        return layout(None, walk.zone)
    if is_stdin(path):
        now = system_date().isoformat()
        return layout(now, walk.zone)
    info = await walk.stat_path(path) if walk.stat_path is not None else None
    if info is None:
        info = await walk.stat_fn(path)
    return layout(info.modified, walk.zone)


def _labelled(walk: _Walk, path: PathSpec, side: int) -> str:
    """A side's name, or the --label given for it.

    Args:
        walk (_Walk): the parsed line.
        path (PathSpec): the side.
        side (int): 0 for the first file, 1 for the second.
    """
    labels = walk.flags.labels
    return labels[side] if side < len(labels) else path.raw_path


def _takes_value(option: Argument) -> bool:
    return (
        option.action not in ("store_true", "count")
        and not option.nargs == "?"
    )


def switch_words(argv: Sequence[str]) -> list[str]:
    """The option words of a diff line, as GNU echoes them.

    GNU diff permutes its options in front of its operands and prints
    them, word for word and in order, on each ``diff -r`` header line:
    an option's detached value is its own word, ``--`` is kept, and
    every operand is left out.

    Args:
        argv (Sequence[str]): the words after ``diff``.
    """
    options = compile_spec(SPECS[CommandName.DIFF]).options
    shorts = {
        name[1:]: o
        for o in options
        for name in o.names
        if not name.startswith("--")
    }
    longs = {
        name[2:]: o
        for o in options
        for name in o.names
        if name.startswith("--")
    }
    words: list[str] = []
    i = 0
    while i < len(argv):
        word = argv[i]
        i += 1
        if word == "--":
            words.append(word)
            break
        if not word.startswith("-") or word == "-":
            continue
        words.append(word)
        if word.startswith("--"):
            name = word[2:].partition("=")[0]
            found = longs.get(name)
            matches = (
                [found]
                if found is not None
                else [o for n, o in longs.items() if n.startswith(name)]
            )
            if (
                "=" not in word
                and len(matches) == 1
                and _takes_value(matches[0])
                and i < len(argv)
            ):
                words.append(argv[i])
                i += 1
            continue
        for at, letter in enumerate(word[1:], 1):
            option = shorts.get(letter)
            if option is not None and _takes_value(option):
                if at == len(word) - 1 and i < len(argv):
                    words.append(argv[i])
                    i += 1
                break
    return words


async def _side(walk: _Walk, path: PathSpec, absent: bool) -> ByteSource:
    if absent:
        return b""
    if walk.held is not None and is_stdin(path):
        return walk.held
    return walk.stream(path)


def _shows_common(options: DiffOptions) -> bool:
    """Whether the style may write the lines two files share, so that GNU
    reads even one file named twice, -q or not, which it otherwise never
    opens: side by side unless the common lines are suppressed, and a
    merged output unless its unchanged group format is empty, or is
    ``%=`` over an empty unchanged line format.

    Args:
        options (DiffOptions): the comparison's options.
    """
    if options.mode == "sides":
        return not options.suppress_common
    if options.mode != "merged":
        return False
    group, line = options.group_formats[2], options.line_formats[2]
    return group != "" and (group != "%=" or line != "")


async def _sizes_differ(
    walk: _Walk, paths: tuple[PathSpec, PathSpec], absent: Absent
) -> bool:
    """Whether -q knows the pair differs from its sizes alone: with no
    option that sets bytes aside it compares bytes, so two known sizes that
    differ answer it before either file is read. A stdin operand, a size not known, or a
    stat that fails leaves it to the read, which reports the failure.

    Args:
        walk (_Walk): the comparison's flags and sizes.
        paths (tuple[PathSpec, PathSpec]): the pair.
        absent (Absent): which side -N reads as empty.
    """
    flags = walk.flags.options
    if walk.size_of is None or (
        flags.ignore_case
        or flags.ignore_all_space
        or flags.ignore_space_change
        or flags.ignore_tab_expansion
        or flags.ignore_trailing_space
        or flags.strip_trailing_cr
        or flags.ignore_blank_lines
        or flags.ignore_lines
    ):
        return False
    sizes: list[int] = []
    for path, gone in zip(paths, absent, strict=True):
        if gone:
            sizes.append(0)
            continue
        if is_stdin(path):
            return False
        try:
            size = await walk.size_of(path)
        except FS_ERRORS as exc:
            logger.debug("diff: no size for %s: %s", path.virtual, exc)
            return False
        if size is None:
            return False
        sizes.append(size)
    return sizes[0] != sizes[1]


def same_file(
    real: Callable[[str], str] | None, path1: PathSpec, path2: PathSpec
) -> bool:
    """Whether two operands name one file, which GNU never reads.

    It is equal to itself whatever it holds, a directory's listing too.

    Args:
        real (Callable[[str], str] | None): what a link leads to; None
            where there are none.
        path1 (PathSpec): one operand.
        path2 (PathSpec): the other.
    """
    if is_stdin(path1) or is_stdin(path2):
        return False
    one, two = path1.virtual, path2.virtual
    if real is not None:
        one, two = real(one), real(two)
    return (one.rstrip("/") or "/") == (two.rstrip("/") or "/")


async def _diff_pair(
    path1: PathSpec,
    path2: PathSpec,
    walk: _Walk,
    absent: Absent = PRESENT,
) -> PairResult:
    flags = walk.flags
    name1 = _labelled(walk, path1, 0)
    name2 = _labelled(walk, path2, 1)
    headed = flags.options.mode in ("unified", "context")

    async def header(side: int) -> str:
        path = (path1, path2)[side]
        if not headed:
            return ""
        if side < len(flags.labels):
            return flags.labels[side]
        return (
            quote_header_name(path.raw_path)
            + "\t"
            + await _header_time(walk, path, absent[side])
        )

    headers = await _both_sides(walk, (path1, path2), header)
    options = replace(
        flags.options,
        old_label=byte_view(name1),
        new_label=byte_view(name2),
        old_header=byte_view(headers[0]),
        new_header=byte_view(headers[1]),
    )
    if (
        not any(absent)
        and same_file(walk.real, path1, path2)
        and not _shows_common(flags.options)
    ):
        # Two names for one file are one file, which GNU never reads.
        result = PairResult("equal", (), 0, ())
    elif flags.options.brief and await _sizes_differ(
        walk, (path1, path2), absent
    ):
        result = PairResult("different", (), 1, ())
    else:
        result = await compare_pair(
            options,
            partial(_side, walk, path1, absent[0]),
            partial(_side, walk, path2, absent[1]),
        )
    if result.outcome == "different" and options.brief:
        return PairResult(
            result.outcome,
            (encode_text(f"Files {name1} and {name2} differ\n"),),
            result.status,
            result.stderr,
        )
    if result.outcome == "equal" and flags.identical and result.status == 0:
        return PairResult(
            result.outcome,
            (
                *result.output,
                encode_text(f"Files {name1} and {name2} are identical\n"),
            ),
            result.status,
            result.stderr,
        )
    return result


async def _entries(
    walk: _Walk, path: PathSpec, absent: bool, start: str | None = None
) -> set[str]:
    """A directory's names that no pattern excludes, from ``start`` on.

    Args:
        walk (_Walk): the reads and the patterns.
        path (PathSpec): the directory.
        absent (bool): whether -N reads it as empty.
        start (str | None): the -S name, which every name before it in
            diff's order is left out for.
    """
    if absent:
        return set()
    fold = walk.flags.ignore_name_case
    return {
        name
        for name in {
            gnu_basename(entry) for entry in await walk.readdir_fn(path)
        }
        if not any(
            fnmatch(name, pattern, nocase=nocase)
            for pattern, nocase in walk.excluded
        )
        and (
            start is None
            or (
                lower_ascii(name) >= lower_ascii(start)
                if fold
                else name >= start
            )
        )
    }


def _paired(
    names_a: set[str], names_b: set[str], fold: bool
) -> Iterator[tuple[str | None, str | None]]:
    """Each name of two directories beside the one it is compared with,
    in diff's order; None where the other directory has no such name.

    Names are ordered by code point. Under --ignore-file-name-case two
    names that differ only by the case of their ASCII letters are one
    name, ordered among themselves by code point; and when the next name
    of each side match that way without being spelled alike, a name
    further down the lesser side that spells the other exactly comes
    forward to meet it.

    Args:
        names_a (set[str]): the first directory's names.
        names_b (set[str]): the second directory's names.
        fold (bool): whether names differing only by case are one name.
    """

    def order(name: str) -> tuple[str, str]:
        return (lower_ascii(name) if fold else name, name)

    # A name brought forward stays behind in its deque too, and is passed
    # over there once it has been paired, so no move shifts the rest.
    sides = (
        deque(sorted(names_a, key=order)),
        deque(sorted(names_b, key=order)),
    )
    unpaired = (set(names_a), set(names_b))

    def head(at: int) -> str | None:
        names = sides[at]
        while names and names[0] not in unpaired[at]:
            names.popleft()
        return names[0] if names else None

    def take(at: int) -> str:
        name = sides[at].popleft()
        unpaired[at].discard(name)
        return name

    while (one := head(0)) is not None or head(1) is not None:
        two = head(1)
        if two is None:
            side = -1
        elif one is None:
            side = 1
        else:
            first, second = order(one)[0], order(two)[0]
            side = (first > second) - (first < second)
        if side == 0 and one is not None and two is not None and one != two:
            lesser, wanted = (0, two) if one < two else (1, one)
            if wanted in unpaired[lesser]:
                sides[lesser].appendleft(wanted)
        yield (
            take(0) if side <= 0 else None,
            take(1) if side >= 0 else None,
        )


async def _entry_name(walk: _Walk, folder: PathSpec, wanted: str) -> str:
    """The entry of a directory that --ignore-file-name-case compares a
    file with: among the names no pattern excludes, the one spelled as
    ``wanted``, else the first in code point order that differs from it
    only by the case of its ASCII letters, else ``wanted`` itself. The
    pinned diff takes whichever its directory read comes to first.

    Args:
        walk (_Walk): the reads and the patterns.
        folder (PathSpec): the directory.
        wanted (str): the name looked for.
    """
    names = await _entries(walk, folder, False)
    if wanted in names:
        return wanted
    return next(
        (
            name
            for name in sorted(names)
            if lower_ascii(name) == lower_ascii(wanted)
        ),
        wanted,
    )


def _link_text(walk: _Walk, path: PathSpec) -> str | None:
    """The path a link holds, where diff reads links as themselves
    (``--no-dereference``); None for anything else.

    Args:
        walk (_Walk): the comparison's reads and its parsed line.
        path (PathSpec): the entry.
    """
    if not walk.flags.no_dereference or walk.links is None:
        return None
    if is_stdin(path):
        return None
    row = walk.links.stat_at(path.virtual)
    if row is None or row.type != FileType.SYMLINK:
        return None
    target = row.extra.get(LINK_TARGET_KEY)
    return target if isinstance(target, str) else ""


def _kind_name(row: FileStat) -> str:
    """How diff names an entry's type when two differ: an empty regular
    file is a ``regular empty file`` (diffutils 3.10).

    Args:
        row (FileStat): the entry's stat.
    """
    named = TYPE_NAMES.get(row.type)
    if named is not None:
        return named
    return "regular empty file" if row.size == 0 else "regular file"


def _link_pair(
    walk: _Walk,
    paths: tuple[PathSpec, PathSpec],
    texts: tuple[str | None, str | None],
    rows: tuple[FileStat | None, FileStat | None],
) -> tuple[bytes | None, bool]:
    """What diff says of a pair one or both of which is a link it reads
    as itself, and whether the pair differs: two holding one path are
    equal (named identical under ``-s``), two holding different ones are
    ``Symbolic links ... differ``, and a link beside anything else names
    the two types.

    Args:
        walk (_Walk): the parsed line.
        paths (tuple[PathSpec, PathSpec]): the two entries.
        texts (tuple[str | None, str | None]): the path each holds, None
            for one that is no link.
        rows (tuple[FileStat | None, FileStat | None]): the stat of each
            that is no link, None for a link.
    """
    path_a, path_b = paths
    if texts[0] is not None and texts[1] is not None:
        if texts[0] != texts[1]:
            said = f"Symbolic links {path_a.raw_path} and {path_b.raw_path} differ\n"
            return encode_text(said), True
        if not walk.flags.identical:
            return None, False
        said = (
            f"Files {_labelled(walk, path_a, 0)} and "
            f"{_labelled(walk, path_b, 1)} are identical\n"
        )
        return encode_text(said), False
    names = [
        "symbolic link" if row is None else _kind_name(row) for row in rows
    ]
    return _mismatch(walk, paths, (names[0], names[1])), True


def _mismatch(
    walk: _Walk, paths: tuple[PathSpec, PathSpec], names: tuple[str, str]
) -> bytes:
    """GNU's report of a pair of two types, each side under its --label.

    Args:
        walk (_Walk): the parsed line.
        paths (tuple[PathSpec, PathSpec]): the two entries.
        names (tuple[str, str]): each one's type name.
    """
    return encode_text(
        f"File {_labelled(walk, paths[0], 0)} is a {names[0]} while file "
        f"{_labelled(walk, paths[1], 1)} is a {names[1]}\n"
    )


def _no_such(path: PathSpec) -> bytes:
    return encode_text(
        f"diff: {path.raw_path}: {posix_phrase(FsCondition.ENOENT)}\n"
    )


async def _looked_up(
    walk: _Walk,
    dir_a: PathSpec,
    dir_b: PathSpec,
    names: Sequence[tuple[str | None, str | None]],
) -> StatFn:
    """The walk's stat, with the entries both directories hold asked
    together, and the files among them read ahead of their comparison.
    Each answer or failure is given when the comparison comes to it.

    Args:
        walk (_Walk): the comparison's reads.
        dir_a (PathSpec): the first directory.
        dir_b (PathSpec): the second directory.
        names (Sequence[tuple[str | None, str | None]]): the pairs, in the
            order compared.
    """
    pairs = [
        pair
        for name_a, name_b in names
        if name_a is not None and name_b is not None
        for pair in [(_child_spec(dir_a, name_a), _child_spec(dir_b, name_b))]
        if all(_link_text(walk, path) is None for path in pair)
    ]
    if walk.reads is None or not pairs:
        return walk.stat_fn
    held: dict[str, FileStat | Exception] = {}

    async def look(path: PathSpec) -> tuple[str, FileStat | Exception]:
        try:
            return path.virtual, await walk.stat_fn(path)
        except Exception as exc:
            if not _reported(exc):
                raise
            return path.virtual, exc

    width = walk.concurrent_reads
    # A folder compared with itself names each entry on both sides.
    async for name, row in glob_level(
        list({path.virtual: path for pair in pairs for path in pair}.values()),
        look,
        None if width is None else lambda path: width(path.virtual),
    ):
        held[name] = row

    def read(pair: tuple[PathSpec, PathSpec]) -> bool:
        files = [
            row
            for row in (held[path.virtual] for path in pair)
            if isinstance(row, FileStat) and row.type == FileType.FILE
        ]
        if len(files) < 2 or same_file(walk.real, *pair):
            return False
        # -q answers a pair whose known sizes differ without its bytes.
        sizes = [row.size for row in files]
        return (
            not walk.flags.options.brief
            or None in sizes
            or sizes[0] == sizes[1]
        )

    walk.reads(path for pair in pairs if read(pair) for path in pair)

    async def stat(path: PathSpec) -> FileStat:
        row = held.get(path.virtual)
        if row is None:
            return await walk.stat_fn(path)
        if isinstance(row, Exception):
            raise row
        return row

    return stat


async def _entry_row(
    walk: _Walk, stat: StatFn, path: PathSpec
) -> FileStat | None:
    """An entry's stat, as diff's stat follows it; None, and the entry
    named in ``trouble``, for one it cannot stat or a link that leads
    nowhere.

    GNU names each such entry on each side and goes on with the rest, the
    pair left uncompared (exit 2).

    Args:
        walk (_Walk): the comparison's reads and its trouble list.
        stat (StatFn): the walk's stat (``_looked_up``).
        path (PathSpec): the entry.
    """
    try:
        row = await stat(path)
    except FS_ERRORS as exc:
        walk.trouble.append(
            encode_text(f"diff: {path.raw_path}: {fs_strerror(exc)}\n")
        )
        return None
    if row.type == FileType.SYMLINK:
        walk.trouble.append(_no_such(path))
        return None
    return row


async def _diff_dirs(
    dir_a: PathSpec,
    dir_b: PathSpec,
    walk: _Walk,
    parts: list[ByteSource],
    absent: Absent = PRESENT,
    above: tuple[tuple[str, ...], tuple[str, ...]] = ((), ()),
    start: str | None = None,
) -> Nested[bool]:
    """Compare two directories, one of which -N may read as empty, and
    yield whether each pair in them differed.

    Without -r only their own entries are compared: a directory on both
    sides, or one -N reads as empty on the other, is named as common and
    not opened, which is no difference. Where diff follows links, a pair
    whose every side is a directory already open above it on that side
    is GNU's recursive directory loop: named and left unread (exit 2).

    Args:
        dir_a (PathSpec): the first directory.
        dir_b (PathSpec): the second directory.
        walk (_Walk): the reads and the parsed line.
        parts (list[ByteSource]): the output so far, which the caller
            closes if the walk fails.
        absent (Absent): which side is missing.
        above (tuple[tuple[str, ...], tuple[str, ...]]): each side's
            directories open above this pair, as the paths they resolve
            to.
        start (str | None): the -S name the operands' own entries start
            at; the directories below them are compared whole.
    """
    flags = walk.flags
    real = walk.real
    opened = (
        above
        if real is None
        else (
            above[0] if absent[0] else (*above[0], real(dir_a.virtual)),
            above[1] if absent[1] else (*above[1], real(dir_b.virtual)),
        )
    )
    dirs = (dir_a, dir_b)
    names_a, names_b = await _both_sides(
        walk,
        dirs,
        lambda side: _entries(walk, dirs[side], absent[side], start),
    )
    left = dir_a.raw_path.rstrip("/")
    right = dir_b.raw_path.rstrip("/")
    names = list(_paired(names_a, names_b, flags.ignore_name_case))
    stat = await _looked_up(walk, dir_a, dir_b, names)
    for name_a, name_b in names:
        in_a = name_a is not None
        in_b = name_b is not None
        if name_b is None and not flags.new_file:
            parts.append(encode_text(f"Only in {left}: {name_a}\n"))
            yield True
            continue
        if name_a is None and not flags.new_first:
            parts.append(encode_text(f"Only in {right}: {name_b}\n"))
            yield True
            continue
        child_a = _child_spec(dir_a, name_a or name_b or "")
        child_b = _child_spec(dir_b, name_b or name_a or "")
        texts = (
            _link_text(walk, child_a) if in_a else None,
            _link_text(walk, child_b) if in_b else None,
        )
        if texts != (None, None):
            # -N reads no link's peer as empty: GNU names the missing one.
            if not (in_a and in_b):
                walk.trouble.append(_no_such(child_b if in_a else child_a))
                continue
            peers = (
                None
                if texts[0] is not None
                else await _entry_row(walk, stat, child_a),
                None
                if texts[1] is not None
                else await _entry_row(walk, stat, child_b),
            )
            if any(t is None and r is None for t, r in zip(texts, peers)):
                continue
            said, changed = _link_pair(walk, (child_a, child_b), texts, peers)
            if said is not None:
                parts.append(said)
            yield changed
            continue
        row_a = await _entry_row(walk, stat, child_a) if in_a else None
        row_b = await _entry_row(walk, stat, child_b) if in_b else None
        if (in_a and row_a is None) or (in_b and row_b is None):
            continue
        kind_a = row_a.type if row_a is not None else None
        kind_b = row_b.type if row_b is not None else None
        a_dir = kind_a == FileType.DIRECTORY
        b_dir = kind_b == FileType.DIRECTORY
        gone = (not in_a, not in_b)
        if (a_dir or not in_a) and (b_dir or not in_b):
            if not flags.recursive:
                parts.append(
                    encode_text(
                        f"Common subdirectories: {child_a.raw_path} and "
                        f"{child_b.raw_path}\n"
                    )
                )
                continue
            if real is not None and all(
                side_gone or real(child.virtual) in side_open
                for side_gone, child, side_open in zip(
                    gone, (child_a, child_b), opened
                )
            ):
                named = (child_a if in_a else child_b).raw_path
                walk.trouble.append(
                    encode_text(f"diff: {named}: recursive directory loop\n")
                )
                continue
            yield _diff_dirs(child_a, child_b, walk, parts, gone, opened)
        elif not a_dir and not b_dir:
            result = await _diff_pair(child_a, child_b, walk, gone)
            body = result.output
            walk.status = max(walk.status, result.status)
            if result.stderr:
                walk.trouble.extend(result.stderr)
            yield result.outcome == "different"
            # The header goes with the lines shown: side by side shows an
            # equal pair's common ones too, unless they are suppressed, and a
            # binary pair shows none.
            if (
                not flags.options.brief
                and not result.binary
                and (
                    result.outcome == "different"
                    or (
                        flags.options.mode == "sides"
                        and not flags.options.suppress_common
                    )
                )
            ):
                header = (
                    f"diff{walk.switches} "
                    f"{quote_header_name(_labelled(walk, child_a, 0))} "
                    f"{quote_header_name(_labelled(walk, child_b, 1))}\n"
                )
                parts.append(encode_text(header))
            parts.extend(body)
        else:
            assert row_a is not None and row_b is not None
            yield True
            parts.append(
                _mismatch(
                    walk,
                    (child_a, child_b),
                    (_kind_name(row_a), _kind_name(row_b)),
                )
            )


async def _operand_row(
    walk: _Walk, stat_fn: Callable[..., Awaitable[FileStat]], path: PathSpec
) -> tuple[FileStat | None, bytes]:
    """An operand's stat as diff reads it, and the error that stat met.

    A link diff reads as itself is its own row; any other link is
    followed, and one that leads nowhere is None, as a missing operand
    is, with no error, since -N may read either as empty.

    Args:
        walk (_Walk): the comparison's links and parsed line.
        stat_fn (Callable[..., Awaitable[FileStat]]): the operands' own
            stat, which answers for stdin.
        path (PathSpec): the operand.
    """
    if _link_text(walk, path) is not None and walk.links is not None:
        return walk.links.stat_at(path.virtual), b""
    try:
        row = await (stat_fn if is_stdin(path) else walk.stat_fn)(path)
    except FileNotFoundError:
        return None, b""
    except FS_ERRORS as exc:
        return None, format_fs_error("diff", exc, [path])
    return (None if row.type == FileType.SYMLINK else row), b""


async def _excluded_patterns(
    flags: DiffFlags, stream: ReadStreamFn
) -> tuple[tuple[str, bool], ...]:
    patterns = list(flags.exclude)
    for path, nocase in flags.exclude_from:
        text = decode_text(await materialize(stream(path)))
        patterns.extend((line, nocase) for line in text.split("\n") if line)
    return tuple(patterns)


async def diff(
    paths: list[PathSpec],
    *,
    stream: ReadStreamFn,
    readdir_fn: Callable[..., Awaitable[list[str]]],
    stat_fn: Callable[..., Awaitable[FileStat]],
    flags: DiffFlags,
    stdin: ByteSource | None = None,
    argv: Sequence[str] = (),
    stat_path: StatPath | None = None,
    zone: tzinfo | None = None,
    dispatch: DispatchFn | None = None,
    links: LinkView | None = None,
    size_of: Callable[[PathSpec], Awaitable[int | None]] | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Compare two operands, or, under ``--from-file`` or ``--to-file``,
    that file with each operand in turn: each comparison's output in
    order, its errors in order, and the worst status of them.

    Args:
        paths (list[PathSpec]): the operands.
        stream (ReadStreamFn): reads a file.
        readdir_fn (Callable[..., Awaitable[list[str]]]): lists a folder.
        stat_fn (Callable[..., Awaitable[FileStat]]): stats a path.
        flags (DiffFlags): the parsed options.
        stdin (ByteSource | None): what a ``-`` operand reads.
        argv (Sequence[str]): the words as typed, for ``-r`` headers.
        stat_path (StatPath | None): stats a path for header times.
        zone (tzinfo | None): the zone header times are written in.
        dispatch (DispatchFn | None): the op dispatcher.
        links (LinkView | None): the session's links.
        size_of (Callable[[PathSpec], Awaitable[int | None]] | None): a
            regular file's size, for ``-q`` to answer unread.
        reads (Callable[[Iterable[PathSpec]], None] | None): told the
            files of two folders the comparison is about to read, in order.
        concurrent_reads (Callable[[str], int] | None): how many entries
            the mount serving a path is asked for together.
    """
    compare = partial(
        _compare,
        stream=stream,
        readdir_fn=readdir_fn,
        stat_fn=stat_fn,
        flags=flags,
        stdin=stdin,
        argv=argv,
        stat_path=stat_path,
        zone=zone,
        dispatch=dispatch,
        links=links,
        size_of=size_of,
        reads=reads,
        concurrent_reads=concurrent_reads,
    )
    if flags.from_file is None and flags.to_file is None:
        try:
            return await compare(paths)
        except _Fatal as fatal:
            return None, IOResult(exit_code=2, stderr=fatal.stderr)
    if stdin is not None:
        # One cursor for -X and every comparison, so none replays stdin.
        stdin = ensure_stream(stdin)
        compare = partial(compare, stdin=stdin)
    if flags.exclude_from:
        try:
            excluded = await _excluded_patterns(
                flags, stdin_stream(stream, stdin)
            )
        except FS_ERRORS as exc:
            return None, IOResult(
                exit_code=2,
                stderr=format_fs_error(
                    "diff", exc, [path for path, _ in flags.exclude_from]
                ),
            )
        compare = partial(
            compare, flags=replace(flags, exclude=excluded, exclude_from=())
        )
    parts: list[ByteSource] = []
    errors: list[bytes] = []
    status = 0
    read_stdin = False
    try:
        for path in paths:
            pair = (
                [flags.from_file, path]
                if flags.from_file is not None
                else [path, flags.to_file]
            )
            sides = [p for p in pair if p is not None]
            dashes = [p for p in sides if is_stdin(p)]
            if dashes and read_stdin:
                # The first comparison read stdin to its end and closed it,
                # so each side that names it now fails, a pair of two too.
                for dash in dashes:
                    errors.append(
                        encode_text(
                            f"diff: {dash.raw_path}: Bad file descriptor\n"
                        )
                    )
                status = 2
                continue
            # Two stdin sides are one file, which diff reads only to show
            # its lines as common.
            read_stdin = (
                read_stdin
                or len(dashes) == 1
                or (len(dashes) == 2 and _shows_common(flags.options))
            )
            try:
                output, io = await compare(sides)
            except _Fatal as fatal:
                errors.append(fatal.stderr)
                status = 2
                break
            if output is not None:
                parts.append(output)
            errors.append(await io.materialize_stderr())
            status = max(status, io.exit_code)
    except BaseException:
        await settle(owned_task(_close_parts(parts)))
        raise
    return _output(parts), IOResult(exit_code=status, stderr=b"".join(errors))


async def _compare(
    paths: list[PathSpec],
    *,
    stream: ReadStreamFn,
    readdir_fn: Callable[..., Awaitable[list[str]]],
    stat_fn: Callable[..., Awaitable[FileStat]],
    flags: DiffFlags,
    stdin: ByteSource | None = None,
    argv: Sequence[str] = (),
    stat_path: StatPath | None = None,
    zone: tzinfo | None = None,
    dispatch: DispatchFn | None = None,
    links: LinkView | None = None,
    size_of: Callable[[PathSpec], Awaitable[int | None]] | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    if len(paths) > 2:
        raise extra_operand_error(CommandName.DIFF, paths[2].raw_path)
    if len(paths) < 2:
        raise missing_operand_error(
            CommandName.DIFF, paths[-1].raw_path if paths else None, argv
        )
    both = is_stdin(paths[0]) and is_stdin(paths[1])
    if both and not _shows_common(flags.options):
        # Both name the one stdin, which GNU sees as the same file.
        return None, IOResult()
    paths = [_stdin_directory(path, stdin) for path in paths]
    stream = stdin_stream(stream, stdin)
    stat_fn = stdin_stat(stat_fn)
    dashes = [p.raw_path == "-" for p in paths]
    walk: _Walk | None = None
    try:
        walk = _Walk(
            stream=stream,
            readdir_fn=readdir_fn,
            # diff compares what each link leads to (its default
            # --dereference), the operands' own taken there at dispatch.
            stat_fn=partial(followed_stat, stat_fn, links),
            real=links.resolve if links is not None else None,
            links=links,
            flags=flags,
            excluded=await _excluded_patterns(flags, stream),
            switches="".join(f" {shell_quote(w)}" for w in switch_words(argv)),
            stat_path=stat_path,
            zone=zone,
            size_of=size_of,
            reads=reads,
            concurrent_reads=concurrent_reads,
        )
        if both:
            walk.held = await materialize(stream(paths[0]))
        # GNU stats both operands before it reads either: a missing one
        # is named at once, and a directory beside anything else stands
        # for its entry of that one's name.
        probes = await _both_sides(
            walk, paths, lambda side: _operand_row(walk, stat_fn, paths[side])
        )
        rows = [row for row, _ in probes]
        if (rows[0] is None and rows[1] is None) or any(e for _, e in probes):
            # GNU names every operand it could not stat, -N or not.
            return None, IOResult(
                exit_code=2,
                stderr=b"".join(
                    said or (_no_such(path) if row is None else b"")
                    for path, (row, said) in zip(paths, probes)
                ),
            )
        kinds = [None if row is None else row.type for row in rows]
        if any(dashes) and not all(dashes):
            dash, other = (0, 1) if dashes[0] else (1, 0)
            if isinstance(stdin, DirectoryInput):
                # The directory itself beside it is the same file, equal
                # unread.
                if (
                    kinds[other] == FileType.DIRECTORY
                    and stdin.path is not None
                    and same_file(
                        walk.real,
                        PathSpec.from_str_path(stdin.path),
                        paths[other],
                    )
                ):
                    return None, IOResult()
                # A directory on standard input is one named `-` to GNU,
                # which opens it by that name: none stands beside a
                # directory, and beside a file it holds no entry of the
                # file's name; a missing operand is named first.
                missing = (
                    paths[other]
                    if kinds[other] is None
                    else paths[dash]
                    if kinds[other] == FileType.DIRECTORY
                    else _child_spec(
                        paths[dash], gnu_basename(paths[other].raw_path)
                    )
                )
                return None, IOResult(exit_code=2, stderr=_no_such(missing))
            if kinds[other] == FileType.DIRECTORY:
                return None, IOResult(
                    exit_code=2,
                    stderr=b"diff: cannot compare '-' to a directory\n",
                )
        dirs = [kind == FileType.DIRECTORY for kind in kinds]
        entry_side: int | None = None
        if None not in kinds and dirs[0] != dirs[1]:
            entry_side = 0 if dirs[0] else 1
            folder = paths[entry_side]
            wanted = gnu_basename(paths[1 - entry_side].raw_path)
            if flags.ignore_name_case:
                wanted = await _entry_name(walk, folder, wanted)
            entry = _child_spec(folder, wanted)
            row, error = await _operand_row(walk, stat_fn, entry)
            paths = [entry, paths[1]] if entry_side == 0 else [paths[0], entry]
            rows[entry_side] = row
            if error:
                return None, IOResult(exit_code=2, stderr=error)
        texts = (_link_text(walk, paths[0]), _link_text(walk, paths[1]))
        # -N reads a missing operand as empty, but neither beside a link
        # read as itself nor as a directory's entry: GNU names those.
        absent = (
            rows[0] is None and flags.new_first and texts[1] is None,
            rows[1] is None and flags.new_file and texts[0] is None,
        )
        for side, (path, row) in enumerate(zip(paths, rows)):
            if row is None and (not absent[side] or side == entry_side):
                return None, IOResult(exit_code=2, stderr=_no_such(path))
        # -N reads a missing operand beside a directory as an empty one.
        dirs = [
            dirs[side] or (absent[side] and dirs[1 - side]) for side in (0, 1)
        ]
        if texts != (None, None):
            said, differ = _link_pair(
                walk,
                (paths[0], paths[1]),
                texts,
                (
                    None if texts[0] is not None else rows[0],
                    None if texts[1] is not None else rows[1],
                ),
            )
            return (
                None if said is None else _output([said]),
                IOResult(exit_code=1 if differ else 0),
            )
        if entry_side is not None:
            row_a, row_b = rows
            assert row_a is not None and row_b is not None
            if FileType.DIRECTORY in (row_a.type, row_b.type):
                said = _mismatch(
                    walk,
                    (paths[0], paths[1]),
                    (_kind_name(row_a), _kind_name(row_b)),
                )
                return _output([said]), IOResult(exit_code=1)
        if (
            all(dirs)
            and not any(absent)
            and same_file(walk.real, paths[0], paths[1])
            and not _shows_common(flags.options)
        ):
            # One directory under two names holds what it holds: GNU
            # neither lists nor reads it, a merged format's too.
            return None, IOResult()
        if all(dirs) and flags.options.mode == "merged":
            raise _Fatal(b"diff: -D option not supported with directories\n")
        if all(dirs):
            if flags.recursive:
                await _both_sides(
                    walk,
                    paths,
                    lambda side: before_full_walk(
                        None if absent[side] else dispatch,
                        paths[side],
                        "diff",
                        exit_code=2,
                        directory=True,
                    ),
                )
            output: list[ByteSource] = []
            try:
                differ = False
                async for changed in depth_first(
                    _diff_dirs(
                        paths[0],
                        paths[1],
                        walk,
                        output,
                        absent,
                        start=flags.starting_file,
                    )
                ):
                    differ = differ or changed
            except BaseException:
                await settle(owned_task(_close_parts(output)))
                raise
        else:
            result = await _diff_pair(paths[0], paths[1], walk, absent)
            output, differ = list(result.output), result.outcome == "different"
            walk.status = max(walk.status, result.status)
            if result.stderr:
                walk.trouble.extend(result.stderr)
    except (ApiError, RuntimeError) as exc:
        if not _reported(exc):
            raise
        return None, IOResult(
            exit_code=2, stderr=encode_text(f"diff: {exc}\n")
        )
    except StreamRefusal as exc:
        return exc.output, IOResult(
            exit_code=2, stderr=encode_text(f"diff: {exc.message}\n")
        )
    except FS_ERRORS as exc:
        # GNU diff reserves exit 1 for "files differ"; trouble (a missing
        # or unreadable operand) is exit 2.
        return None, IOResult(
            exit_code=2,
            stderr=format_fs_error(
                "diff",
                exc,
                [*paths, *(path for path, _ in flags.exclude_from)],
            ),
        )
    assert walk is not None
    if walk.status == 2 or walk.trouble:
        return _output(output), IOResult(
            exit_code=2, stderr=b"".join(walk.trouble)
        )
    return _output(output), IOResult(exit_code=1 if differ else 0)


async def _output_chunks(parts: Sequence[ByteSource]) -> AsyncIterator[bytes]:
    for part in parts:
        async for chunk in chunks(part):
            yield chunk


async def _close_parts(parts: Sequence[ByteSource]) -> None:
    for part in parts:
        await close_quietly(part)


def _output(parts: Sequence[ByteSource]) -> OutputStream:
    return OutputStream(_output_chunks(parts), partial(_close_parts, parts))


__all__ = ["diff"]


# The options diff checks where each was typed, by spec name: the engine
# reads them in that order and refuses the first that breaks a rule.
_TYPED = (
    "normal",
    "ed",
    "rcs",
    "side_by_side",
    "c",
    "C",
    "context",
    "u",
    "U",
    "unified",
    "show_c_function",
    "width",
    "tabsize",
    "horizon_lines",
    "color",
    "label",
    "ignore_matching_lines",
    "show_function_line",
    "starting_file",
    "from_file",
    "to_file",
    "ifdef",
    "line_format",
    "old_line_format",
    "new_line_format",
    "unchanged_line_format",
    "old_group_format",
    "new_group_format",
    "unchanged_group_format",
    "changed_group_format",
)
# The options naming a file, whose word the engine compares as typed.
_WORDS = ("from_file", "to_file")


@dataclass(frozen=True, slots=True)
class _Settled:
    """What the typed options settle: the output style, the context, the
    tab stops, and a merged output's line and group formats."""

    mode: DiffMode
    context: int
    tab_size: int
    line_formats: tuple[str, str, str]
    group_formats: tuple[str, str, str, str]


def _typed(fl: FlagView, *names: str) -> list[str | None]:
    """Each value the options were typed with, in order, None for a bare
    long one.

    Args:
        fl (FlagView): the parsed flags.
        names (str): the options.
    """
    return [
        None if value is True else str(value)
        for _, value in fl.occurrences(*names)
        if value not in (None, False)
    ]


def _typed_options(
    fl: FlagView, occurrences: Sequence[tuple[str, FlagValue]]
) -> list[JsonValue]:
    """diff's checked options in the order typed, ``[name, value]`` each:
    a bare option's value None, a file's the word typed, and any other
    one character per byte.

    Args:
        fl (FlagView): the parsed flags.
        occurrences (Sequence[tuple[str, FlagValue]]): the options in
            ``_TYPED`` that were read, in the order typed.
    """
    words = {
        option: iter(path.raw_path for path in fl.as_paths(option))
        for option in _WORDS
    }
    typed: list[JsonValue] = []
    for name, value in occurrences:
        if value in (None, False):
            continue
        if name in words:
            typed.append([name, byte_view(next(words[name]))])
        elif value is True:
            typed.append([name, None])
        else:
            typed.append([name, byte_view(str(value))])
    return typed


def _settle(typed: list[JsonValue], utf8: bool) -> _Settled | IOResult:
    """What the options settle, each checked by the diff engine where it
    was typed and before any operand is read.

    Args:
        typed (list[JsonValue]): the options in the order typed.
        utf8 (bool): the session reads text as UTF-8, as the comparison
            reads a pattern.

    Returns:
        _Settled | IOResult: what they settle, or diff's refusal of the
            first that breaks a rule, exit 2.
    """
    try:
        engine = open_stream("diff", {"typed": typed, "utf8": utf8})
    except StreamRefusal as refusal:
        return refused(refusal)
    settled = json.loads(engine.metadata())
    old_line, new_line, same_line = settled["line_formats"]
    old, new, same, changed = settled["group_formats"]
    return _Settled(
        mode=settled["mode"],
        context=int(settled["context"]),
        tab_size=int(settled["tab_size"]),
        line_formats=(old_line, new_line, same_line),
        group_formats=(old, new, same, changed),
    )


def _excludes(
    fl: FlagView,
) -> tuple[
    tuple[tuple[str, bool], ...], tuple[tuple[PathSpec, bool], ...], bool
]:
    """The -x patterns and the -X files, each with whether
    --ignore-file-name-case held where it was typed, and whether it holds
    at the line's end.

    Args:
        fl (FlagView): the parsed flags.
    """
    fold = False
    patterns: list[tuple[str, bool]] = []
    files: list[bool] = []
    for name, value in fl.occurrences(
        "exclude",
        "exclude_from",
        "ignore_file_name_case",
        "no_ignore_file_name_case",
    ):
        if value in (None, False):
            continue
        if name == "exclude":
            patterns.append((str(value), fold))
        elif name == "exclude_from":
            files.append(fold)
        else:
            fold = name == "ignore_file_name_case"
    return (
        tuple(patterns),
        tuple(zip(fl.as_paths("exclude_from"), files, strict=True)),
        fold,
    )


def _engine_refusal(
    fl: FlagView, taken: Sequence[tuple[str, FlagValue]], utf8: bool
) -> tuple[bytes, int] | None:
    """What the diff engine refuses of the options taken so far.

    Args:
        fl (FlagView): the parsed flags.
        taken (Sequence[tuple[str, FlagValue]]): the options in ``_TYPED``
            the loop took, in the order typed.
        utf8 (bool): the session reads text as UTF-8.

    Returns:
        tuple[bytes, int] | None: diff's stderr and exit status, or None.
    """
    try:
        open_stream("diff", {"typed": _typed_options(fl, taken), "utf8": utf8})
    except StreamRefusal as refusal:
        return from_byte_view(f"{refusal.message}\n"), refusal.status
    return None


async def _read_in_order(
    fl: FlagView,
    occurrences: Sequence[tuple[str, FlagValue]],
    utf8: bool,
    stream: Callable[[PathSpec], AsyncIterator[bytes]] | None,
) -> tuple[list[tuple[str, bool]], tuple[bytes, int] | None]:
    """The patterns of each ``-X`` file among the options, read where it
    was typed, and the first thing diffutils' option loop refuses of
    them: an option the engine refuses before a file, or a file that
    cannot be read. With no reader, no file is read.

    Args:
        fl (FlagView): the parsed flags.
        occurrences (Sequence[tuple[str, FlagValue]]): the options in
            ``_TYPED`` and the ``-X`` files, in the order typed.
        utf8 (bool): the session reads text as UTF-8.
        stream (Callable[[PathSpec], AsyncIterator[bytes]] | None): reads
            a pattern file.

    Returns:
        tuple[list[tuple[str, bool]], tuple[bytes, int] | None]: each
            pattern read with whether --ignore-file-name-case held for
            its file, and diff's stderr and exit status, or None.
    """
    files = iter(_excludes(fl)[1])
    taken: list[tuple[str, FlagValue]] = []
    patterns: list[tuple[str, bool]] = []
    for name, value in occurrences:
        if name != "exclude_from":
            taken.append((name, value))
            continue
        if value in (None, False):
            continue
        refusal = _engine_refusal(fl, taken, utf8)
        if refusal is not None:
            return patterns, refusal
        source, nocase = next(files)
        if stream is None:
            continue
        try:
            text = decode_text(await materialize(stream(source)))
        except FS_ERRORS as exc:
            return patterns, (format_fs_error("diff", exc, [source]), 2)
        except (ApiError, RuntimeError) as exc:
            return patterns, (encode_text(f"diff: {exc}\n"), 2)
        patterns.extend((line, nocase) for line in text.split("\n") if line)
    return patterns, _engine_refusal(fl, taken, utf8)


async def loop_refusal(
    ctx: Context, refusals: Sequence[tuple[int, str]]
) -> tuple[bytes, int] | None:
    """What diff refuses among the options typed before a refused word.

    diffutils checks each option as its getopt loop takes it and reads a
    ``-X`` file there, and the loop stops at the first word getopt
    refuses, so `diff --color=bogus --nope a b` refuses the color, `diff
    -u -c --nope a b` the second style and `diff -X missing --nope a b`
    the file. A pattern is compiled in the session's locale, as the
    line's own run compiles it.

    Args:
        ctx (Context): the line's context, its flags as the loop reads
            them.
        refusals (Sequence[tuple[int, str]]): the parser's refusals, each
            as how many tape entries it read before it and the line getopt
            printed for it; diff's loop stops at the first.

    Returns:
        tuple[bytes, int] | None: diff's stderr and exit status, or None
            when nothing before the word is refused.
    """
    fl = FlagView(ctx.flags, spec=SPECS["diff"])
    _, refusal = await _read_in_order(
        fl,
        fl.occurrences_before(refusals[0][0], *_TYPED, "exclude_from"),
        utf8_locale(ctx.env),
        None if ctx.vfs is None else stdin_stream(ctx.vfs.read, ctx.stdin),
    )
    return refusal


async def read_flags(
    flags: Mapping[str, FlagValue],
    utf8: bool,
    stream: Callable[[PathSpec], AsyncIterator[bytes]],
) -> DiffFlags | IOResult:
    """diff's options as :func:`parse_flags` reads them, each ``-X``
    file read where diffutils' option loop reads it: an option refused
    before the file is reported first, and so is a file that cannot be
    read before an option refused after it (`diff -X missing
    --color=bogus a b` reports the file, and `diff -X - -X missing a b <
    dir` the directory on stdin).

    Args:
        flags (Mapping[str, FlagValue]): the parsed flags.
        utf8 (bool): the session reads text as UTF-8.
        stream (Callable[[PathSpec], AsyncIterator[bytes]]): reads a
            pattern file, ``-`` through the stdin cursor the comparison
            reads on from.

    Returns:
        DiffFlags | IOResult: the flags, each file read into their
            patterns, or diff's refusal, exit 2.
    """
    fl = FlagView(flags, spec=SPECS["diff"])
    patterns, refusal = await _read_in_order(
        fl, fl.occurrences(*_TYPED, "exclude_from"), utf8, stream
    )
    if refusal is not None:
        stderr, code = refusal
        return IOResult(exit_code=code, stderr=stderr)
    parsed = parse_flags(flags, utf8)
    if isinstance(parsed, IOResult):
        return parsed
    return replace(
        parsed, exclude=(*parsed.exclude, *patterns), exclude_from=()
    )


def parse_flags(
    flags: Mapping[str, FlagValue], utf8: bool = False
) -> DiffFlags | IOResult:
    """diff's options, the ones diffutils refuses before any operand
    refused here, in the order typed: two output styles, a third --label,
    an unknown --color, a format given twice, and a length, width, tab
    size or pattern the diff engine refuses. A valid --color changes
    nothing: output is never colored.

    Args:
        flags (Mapping[str, FlagValue]): the parsed flags.
        utf8 (bool): the session reads text as UTF-8.

    Returns:
        DiffFlags | IOResult: the flags, or diff's refusal, exit 2.
    """
    fl = FlagView(flags, spec=SPECS["diff"])
    settled = _settle(_typed_options(fl, fl.occurrences(*_TYPED)), utf8)
    if isinstance(settled, IOResult):
        return settled
    ignore_lines = fl.as_list("ignore_matching_lines")
    function_lines = fl.as_list("show_function_line")
    widths = [text for text in _typed(fl, "width") if text is not None]
    new_file = fl.as_bool("new_file")
    from_file = next(iter(fl.as_paths("from_file")), None)
    to_file = next(iter(fl.as_paths("to_file")), None)
    if from_file is not None and to_file is not None:
        return IOResult(
            exit_code=2,
            stderr=b"diff: --from-file and --to-file both specified\n",
        )
    exclude, exclude_from, ignore_name_case = _excludes(fl)
    starting = fl.as_list("starting_file")
    return DiffFlags(
        options=DiffOptions(
            mode=settled.mode,
            ignore_case=fl.as_bool("ignore_case"),
            ignore_all_space=fl.as_bool("ignore_all_space"),
            ignore_space_change=fl.as_bool("ignore_space_change"),
            ignore_tab_expansion=fl.as_bool("ignore_tab_expansion"),
            ignore_trailing_space=fl.as_bool("ignore_trailing_space"),
            strip_trailing_cr=fl.as_bool("strip_trailing_cr"),
            ignore_blank_lines=fl.as_bool("ignore_blank_lines"),
            ignore_lines=tuple(byte_view(text) for text in ignore_lines),
            function_lines=tuple(byte_view(text) for text in function_lines),
            show_c_function=fl.as_bool("show_c_function"),
            expand_tabs=fl.as_bool("expand_tabs"),
            initial_tab=fl.as_bool("initial_tab"),
            widths=tuple(byte_view(text) for text in widths),
            suppress_common=fl.as_bool("suppress_common_lines"),
            left_column=fl.as_bool("left_column"),
            text=fl.as_bool("text"),
            utf8=utf8,
            context=settled.context,
            brief=fl.as_bool("brief"),
            minimal=fl.as_bool("minimal"),
            tab_size=settled.tab_size,
            line_formats=settled.line_formats,
            group_formats=settled.group_formats,
        ),
        labels=tuple(fl.as_list("label")),
        recursive=fl.as_bool("recursive"),
        new_file=new_file,
        new_first=new_file or fl.as_bool("unidirectional_new_file"),
        identical=fl.as_bool("report_identical_files"),
        exclude=exclude,
        exclude_from=exclude_from,
        starting_file=starting[0] if starting else None,
        ignore_name_case=ignore_name_case,
        no_dereference=fl.as_bool("no_dereference"),
        from_file=from_file,
        to_file=to_file,
    )


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A diff line follows its operands' links, unless
    ``--no-dereference`` compares each link as itself.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    if fl.as_bool("no_dereference"):
        return LineFacts(follows=Follow.NONE)
    return LineFacts()


async def diff_generic(
    parsed: DiffFlags,
    paths: list[PathSpec],
    ctx: Context,
    stream: ReadStreamFn,
    readdir_fn: Callable[..., Awaitable[list[str]]],
    stat_fn: Callable[..., Awaitable[FileStat]],
    size_of: Callable[[PathSpec], Awaitable[int | None]] | None = None,
    reads: Callable[[Iterable[PathSpec]], None] | None = None,
    concurrent_reads: Callable[[str], int] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    return await diff(
        paths,
        stream=stream,
        readdir_fn=readdir_fn,
        stat_fn=stat_fn,
        flags=parsed,
        stdin=ctx.stdin,
        argv=ctx.argv,
        stat_path=vfs_stat_path(ctx.vfs),
        zone=zone_from_env(ctx.env),
        dispatch=dispatch_of(ctx),
        links=links_of(ctx),
        size_of=size_of,
        reads=reads,
        concurrent_reads=concurrent_reads,
    )
