import logging
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Iterator,
    Sequence,
)
from contextlib import aclosing, contextmanager
from dataclasses import dataclass, replace
from functools import partial
from typing import TypedDict, assert_never, cast

from mirage.commands.builtin.grep_pattern import (
    CONFLICTING_MATCHERS,
    MATCHER_OPTIONS,
    inline_patterns,
    matcher_syntax,
    pattern_warnings,
    resolve_pattern,
)
from mirage.commands.builtin.grep_pushdown import (
    SearchBinding,
    compiled_hints,
    folder_name,
    grep_originals,
    list_folder,
)
from mirage.commands.builtin.grep_scan import exit_code_for
from mirage.commands.builtin.grep_select import (
    dir_admitted,
    excluded_by,
    file_admitted,
    parse_file_globs,
)
from mirage.commands.builtin.grep_stream import (
    groups_of,
    open_grep,
    stream_config,
    stream_input,
)
from mirage.commands.builtin.look_ahead import look_ahead
from mirage.commands.builtin.types import (
    EnterFolder,
    FolderListing,
    FolderOverLimit,
    FolderRefused,
    FolderWalk,
    GrepFlags,
    NextReads,
    WalkFilters,
)
from mirage.commands.builtin.utils.constants import GREP_STDIN_LABEL
from mirage.commands.builtin.utils.links import (
    links_of,
    mount_root,
    mounts_of,
    own_output,
)
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    operand_label,
    resolve_source,
    stdin_stream,
)
from mirage.commands.builtin.utils.tree import depth_first, each_entry
from mirage.commands.builtin.utils.types import Nested
from mirage.commands.builtin.utils.wrap import (
    mount_parent_readdir,
    mount_parent_stat,
    to_pathspec,
)
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.usage import usage_hint
from mirage.commands.types import Context
from mirage.errors.constants import FS_ERRORS, WALK_ERRORS
from mirage.errors.fs import fs_strerror, walk_refusal
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition, SearchIndexError, WalkLimitError
from mirage.io.async_line_iterator import SharedInput
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.rs.regex import LineRegex
from mirage.rs.scan import scanned
from mirage.rs.stream import close_stream
from mirage.shell.bytes import decode_text, encode_text, utf8_locale
from mirage.types import (
    FileStat,
    FileType,
    LineFacts,
    PathSpec,
    PolymorphicReadFn,
)
from mirage.utils.path import respell_one
from mirage.view.namespace_view import followed_stat

logger = logging.getLogger(__name__)

# GNU grep with no pattern prints its synopsis and the help hint, exit 2
# (grep 3.11; the same two lines follow `option requires an argument`).
GREP_NO_PATTERN = usage_hint("grep")
# The types -D skip passes over; stdin is read whatever it is.
DEVICE_TYPES = frozenset(
    {
        FileType.CHAR_DEVICE,
        FileType.BLOCK_DEVICE,
        FileType.FIFO,
        FileType.SOCKET,
    }
)
UNIX_BYTE_OFFSETS = b"grep: warning: --unix-byte-offsets (-u) is obsolete\n"
# The options whose values mirage-rs reads, with the switches that decide
# among them.
SCANNED = (
    "text",
    "args_I",
    "binary_files",
    "after_context",
    "before_context",
    "context",
    "recursive",
    "dereference_recursive",
    "directories",
    "devices",
)


class GrepValues(TypedDict):
    """What grep's scan reads: the binary-files mode, the context lengths
    (-C filling a side -A or -B left unset), the directory action, whether
    -D skips devices, and the max count (None for no limit, filled only by
    `max_count`)."""

    binary_mode: str
    after_context: int | None
    before_context: int | None
    directories: str
    skip_devices: bool
    max_count: int | None


class GrepResult(IOResult):
    """What mirage's own grep answers with, so a search composed of several
    runs can print the separators one grep would. Settled by the first
    output, or once there is none.

    Args:
        grouped (bool): whether the run selected a line, printed or left
            out, so that the next group of lines opens with the separator.
        opened (bool): whether the first group of this run does, where an
            earlier run had one. A match in a binary file opens none.
    """

    grouped: bool = False
    opened: bool = False


def scan_values(fl: FlagView) -> GrepValues:
    """grep's option values but -m, read by mirage-rs in a fixed order.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.

    Raises:
        UsageError: the first value grep refuses, in its words.
    """
    return cast(GrepValues, scanned("grep", fl.texts(*SCANNED)))


def max_count(fl: FlagView) -> int | None:
    """-m as mirage-rs reads it, None for no limit.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.

    Raises:
        UsageError: grep's refusal of the count.
    """
    return cast(GrepValues, scanned("grep", fl.texts("max_count")))[
        "max_count"
    ]


def recurses(fl: FlagView) -> bool:
    """Whether grep walks the directories it meets: -r, -R or a -d naming
    recurse, the last of the three on the line winning (grep 3.11).

    A -d word is read by the scan the handler reads (``scan_values``),
    so the gate and the run share it; a line that scan refuses walks
    nothing, since grep refuses it before reading a file.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    typed = fl.texts("recursive", "dereference_recursive", "directories")
    if not typed:
        return False
    if typed[-1][0] != "directories":
        return True
    try:
        return scan_values(fl)["directories"] == "recurse"
    except UsageError as exc:
        logger.debug("grep walks nothing past a refused option: %s", exc)
        return False


def ends_early(f: GrepFlags, pattern: str | None) -> bool:
    """Whether grep ends before it looks at an operand, as grep 3.11 does
    where no line can be selected: under -m 0, which does not even compile
    the pattern, with no pattern, or with only an empty one under -v, which
    every line holds. -L, which lists the files with none selected, goes on
    unless -q has it print nothing.

    Args:
        f (GrepFlags): parsed flags.
        pattern (str | None): the pattern list, None for one of no patterns.
    """
    if f.files_without_match and not f.quiet:
        return False
    if f.max_count == 0:
        return True
    if pattern is None:
        return not f.invert
    bounded = f.whole_word or f.line_regexp
    return f.invert and not pattern.strip("\n") and not bounded


def _reads_every_operand(fl: FlagView) -> bool:
    """Whether grep reads each file operand it names, so a binding may
    fetch them together before the matcher runs: not when it walks the
    directories it meets (``recurses``), stops at its first match (-q),
    or reads no line (-m 0).

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    if recurses(fl) or fl.as_bool("quiet"):
        return False
    try:
        return max_count(fl) != 0
    except UsageError as exc:
        logger.debug("grep reads nothing past a refused count: %s", exc)
        return False


def group_separator(fl: FlagView) -> bytes | None:
    """The line between context groups; None under --no-group-separator.

    The two options set one variable, so the later one wins.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    separator: bytes | None = b"--"
    for name in fl.typed_order("group_separator", "no_group_separator"):
        if name == "group_separator":
            separator = encode_text(fl.as_str(name) or "")
        elif fl.as_bool(name):
            separator = None
    return separator


def ignores_case(fl: FlagView) -> bool:
    """-i (or -y) unless a later --no-ignore-case turns it off.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    names = [
        name
        for name in fl.typed_order("ignore_case", "no_ignore_case")
        if fl.as_bool(name)
    ]
    return bool(names) and names[-1] == "ignore_case"


def listing_mode(fl: FlagView) -> tuple[bool, bool]:
    """(-l, -L): which file-listing mode wins, the later one on the line.

    GNU's `-l` and `-L` set one variable (``list_files``) so the last
    typed wins: ``grep -l -L`` lists the files WITHOUT a match and
    ``grep -L -l`` the ones with one (measured on grep 3.11).

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    winner: str | None = None
    for name in fl.typed_order("files_with_matches", "files_without_match"):
        if fl.as_bool(name):
            winner = name
    return winner == "files_with_matches", winner == "files_without_match"


def filename_mode(fl: FlagView) -> bool | None:
    """The winning filename flag: True for -H, False for -h, None for neither.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    mode: bool | None = None
    for name in fl.typed_order("with_filename", "no_filename"):
        if fl.as_bool(name):
            mode = name == "with_filename"
    return mode


def _reason(exc: BaseException) -> str:
    return fs_strerror(exc) or str(exc)


def read_options(fl: FlagView) -> bytes:
    """What grep says of each -u as it reads the line's options, one after
    the other.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.

    Raises:
        UsageError: its refusal of the first one it does not take, past what
            it said before.
    """
    said = b""
    matcher: str | None = None
    for name, raw in fl.texts(
        "unix_byte_offsets", *MATCHER_OPTIONS, "max_count", *SCANNED
    ):
        if name == "unix_byte_offsets":
            said += UNIX_BYTE_OFFSETS
            continue
        try:
            if name not in MATCHER_OPTIONS:
                scanned("grep", [(name, raw)])
            elif matcher in (None, name):
                matcher = name
            else:
                raise UsageError(f"grep: {CONFLICTING_MATCHERS}")
        except UsageError as exc:
            raise UsageError(
                decode_text(said) + str(exc), exc.exit_code
            ) from exc
    return said


def obsolete_warnings(fl: FlagView) -> bytes:
    """What grep says of each -u on a line whose options it takes.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    return read_options(fl) if fl.as_bool("unix_byte_offsets") else b""


@contextmanager
def after_warnings(fl: FlagView) -> Iterator[None]:
    """Word grep's refusal of a line as it prints it: of the first option it
    does not take, and past what it says of each -u it read before.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    try:
        yield
    except UsageError as exc:
        said = read_options(fl)
        if not said:
            raise
        raise UsageError(decode_text(said) + str(exc), exc.exit_code) from exc


def parse_flags(fl: FlagView, never_match: bool) -> GrepFlags:
    """Convert the raw flag bag into GrepFlags, the only string-keyed reads.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        never_match (bool): zero-pattern sentinel from resolve_pattern; it is
            a regex, so it suppresses -F.
    """
    with after_warnings(fl):
        return _flags_of(fl, never_match)


def _flags_of(fl: FlagView, never_match: bool) -> GrepFlags:
    values = scan_values(fl)
    mode = values["binary_mode"]
    filename = filename_mode(fl)
    files_only, files_without_match = listing_mode(fl)
    label = fl.as_str("label")
    directories = values["directories"]
    return GrepFlags(
        ignore_case=ignores_case(fl),
        invert=fl.as_bool("invert_match"),
        line_numbers=fl.as_bool("line_number"),
        byte_offsets=fl.as_bool("byte_offset"),
        count_only=fl.as_bool("count"),
        files_only=files_only,
        files_without_match=files_without_match,
        whole_word=fl.as_bool("word_regexp"),
        line_regexp=fl.as_bool("line_regexp"),
        fixed_string=fl.as_bool("fixed_strings") and not never_match,
        # grep reads a basic expression unless -E or -P says
        # otherwise; -G asks for the default explicitly.
        syntax=matcher_syntax(fl),
        only_matching=fl.as_bool("only_matching"),
        quiet=fl.as_bool("quiet"),
        no_messages=fl.as_bool("no_messages"),
        recursive=directories == "recurse",
        # -R follows every link wherever it stands on the line, -r after
        # it included (grep 3.11).
        dereference=fl.as_bool("dereference_recursive"),
        skip_directories=directories == "skip",
        skip_devices=values["skip_devices"],
        with_filename=filename is True,
        no_filename=filename is False,
        max_count=max_count(fl),
        after_context=values["after_context"],
        before_context=values["before_context"],
        binary_mode=mode,
        null_data=fl.as_bool("null_data"),
        null=fl.as_bool("null"),
        initial_tab=fl.as_bool("initial_tab"),
        group_separator=group_separator(fl),
        label=GREP_STDIN_LABEL if label is None else label,
        filters=WalkFilters(
            file_globs=parse_file_globs(fl),
            # grep ignores the slashes a glob ends in.
            exclude_dir=tuple(
                glob.rstrip("/") or glob for glob in fl.as_list("exclude_dir")
            ),
        ),
    )


def search_target_admitted(
    f: GrepFlags, path: PathSpec, info: FileStat, walked: bool = False
) -> bool:
    """Whether grep searches an operand, or a file its walk found, with known
    metadata.

    Args:
        f (GrepFlags): effective search flags.
        path (PathSpec): it, with its original spelling.
        info (FileStat): metadata visible to the search.
        walked (bool): whether a walk found it.
    """
    if info.type == FileType.DIRECTORY:
        return not f.skip_directories and (
            walked or dir_admitted(path.raw_path, f.filters, typed=True)
        )
    if is_stdin(path):
        return True
    return (
        not f.skip_devices or info.type not in DEVICE_TYPES
    ) and file_admitted(path.raw_path, f.filters, typed=not walked)


def line_warnings(fl: FlagView, matcher: LineRegex | None) -> bytes:
    """What grep warns once for the line, before it reads a file: an
    obsolete -u, then the pattern's compile-time warnings.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        matcher (LineRegex | None): the compiled pattern list, None
            when it matches nothing.
    """
    warning = b"" if matcher is None else pattern_warnings(matcher)
    return obsolete_warnings(fl) + warning


@dataclass(frozen=True, slots=True)
class _Target:
    """A file a line searches, or a folder it names, which has nothing in it
    to read.

    Args:
        path (PathSpec): the file or folder.
        info (FileStat): its stat.
        walked (bool): whether a walk found it.
        operand (int): which operand's walk found it.
    """

    path: PathSpec
    info: FileStat
    walked: bool
    operand: int


async def grep_generic(
    paths: list[PathSpec],
    texts: Sequence[str],
    ctx: Context,
    *,
    readdir: Callable[..., Awaitable[list[str]]],
    stat: Callable[..., Awaitable[FileStat]],
    read: PolymorphicReadFn,
    stdin: ByteSource | None = None,
    binding: SearchBinding | None = None,
    read_many: Callable[[Sequence[PathSpec]], Awaitable[None]] | None = None,
) -> tuple[ByteSource | None, IOResult]:
    # Pattern files use the ordinary reader. Rebind only file reads after
    # compilation so every '-' keeps the same stdin cursor.
    operand_stream = stdin_stream(
        read if binding is None else lambda path: read(path), stdin
    )
    fl = FlagView(ctx.flags, spec=SPECS["grep"])
    # GNU refuses a bad option value in its option loop, before it looks
    # for a pattern.
    f = parse_flags(fl, never_match=False)
    inline = (
        inline_patterns(texts, fl)
        if binding is not None and binding.lookup == "grouped" and not f.invert
        else None
    )
    with after_warnings(fl):
        pattern, never_match = await resolve_pattern(
            texts, fl, operand_stream, GREP_NO_PATTERN
        )
    if ends_early(f, None if never_match else pattern):
        return None, GrepResult(
            exit_code=1, stderr=obsolete_warnings(fl) or None
        )
    if never_match:
        f = replace(f, fixed_string=False)
    utf8 = utf8_locale(ctx.env)
    lookup = (
        binding.lookup
        if binding is not None
        and not f.invert
        and not never_match
        and not fl.as_paths("file")
        else "none"
    )
    with after_warnings(fl):
        stream, warning = open_grep(
            stream_config(
                f,
                None if never_match else pattern,
                utf8,
                lookup=lookup,
                origins=fl.as_list("file"),
            )
        )
    warning = obsolete_warnings(fl) + warning
    # The named operands grep searches are fetched together only once the
    # pattern has compiled, so a line grep refuses reads none of them.
    if read_many is not None and _reads_every_operand(fl):
        try:
            await read_many(
                [
                    p
                    for p in paths
                    if file_admitted(p.raw_path, f.filters, typed=True)
                ]
            )
        except BaseException:
            stream.close()
            raise
    enter: EnterFolder = list_folder
    # The folder operand the walk is in, as a search index's pages name it.
    paged: FolderListing | None = None
    upcoming: NextReads | None = None
    if binding is not None:
        try:
            inputs = await binding.inputs(
                f,
                compiled_hints(stream) if lookup != "none" else None,
                pattern
                if lookup != "none" and f.fixed_string and not f.ignore_case
                else None,
                grep_originals(inline, f, utf8),
                stream,
                None,
                None,
            )
        except BaseException:
            stream.close()
            raise
        read, readdir, stat = inputs.read, inputs.readdir, inputs.stat
        enter = inputs.enter
        upcoming = inputs.next

    # -m over a file leaves standard input past its last selected line, so
    # a stdin operand gives back the rest of the descriptor.
    shared = (
        stdin
        if isinstance(stdin, SharedInput) and stdin.seekable and f.max_count
        else None
    )

    def search(
        source: AsyncIterator[bytes],
        label: str,
        show: bool,
        file_io: IOResult,
        size: int | None = None,
        reads_stdin: bool = False,
    ) -> AsyncGenerator[bytes, None]:
        return stream_input(
            source,
            stream,
            label,
            show,
            file_io,
            size,
            shared=shared if reads_stdin else None,
        )

    io = GrepResult(exit_code=1, stderr=warning or None)

    async def warned(
        output: AsyncGenerator[bytes, None],
    ) -> AsyncGenerator[bytes, None]:
        # Said again as the output starts, so the warning comes first where
        # both go to one stream.
        said = await materialize(io.stderr)
        io.stderr = None
        io.add_stderr(said)
        async with aclosing(output):
            async for chunk in output:
                yield chunk

    def owned(output: AsyncGenerator[bytes, None]) -> OutputStream:
        return OutputStream(
            warned(output) if warning else output,
            partial(close_stream, stream),
        )

    if not paths:
        return owned(
            search(
                resolve_source(stdin),
                f.label,
                f.with_filename and not f.no_filename,
                io,
                reads_stdin=True,
            )
        ), io

    mounts = mounts_of(ctx)
    excluded = excluded_by(mounts)
    rd = mount_parent_readdir(
        lambda path: readdir(to_pathspec(path)), mounts, mount_root(ctx)
    )
    st = mount_parent_stat(lambda path: stat(to_pathspec(path)), mounts)
    links = links_of(ctx)
    # The walk meets links as entries: -r leaves them, -R reads what each
    # one leads to, and a directory it reaches again is a loop.
    follow = links if f.recursive and f.dereference else None
    walked_st = partial(followed_stat, st, follow)
    # GNU refuses to search the file its own output goes into, unless it
    # prints no lines, or stops at the first.
    writes = own_output(ctx)
    guarded = not (
        f.count_only
        or f.quiet
        or f.files_only
        or f.files_without_match
        or (f.max_count is not None and f.max_count <= 1)
    )
    failed = False
    matched = False

    pending: list[bytes] = []

    def note(line: bytes) -> None:
        pending.append(line)

    def said() -> None:
        # Said before the output that follows it, so it lands among the
        # output it came with, each stretch joined once.
        if pending:
            io.add_stderr(b"".join(pending))
            pending.clear()

    def warn(message: str | None) -> None:
        nonlocal failed
        failed = True
        io.exit_code = exit_code_for(matched, failed, f.quiet)
        if message is not None and not f.no_messages:
            note(encode_text(message + "\n"))

    def update_status(file_io: IOResult) -> None:
        io.exit_code = exit_code_for(
            matched or file_io.exit_code == 0, failed, f.quiet
        )

    # What the walk has said, kept until the search reaches the file it came
    # before.
    saying: list[Callable[[], None]] = []

    def later(message: str) -> None:
        saying.append(partial(warn, message))

    async def targets(
        p: PathSpec,
        operand: int,
        walked: bool = False,
        chain: tuple[str, ...] = (),
    ) -> Nested[_Target]:
        """What a line searches below one operand, in order. It reads no
        file."""
        nonlocal paged
        try:
            # The probes below go by `virtual`, which cannot carry the
            # walk's verdict on an operand it refused.
            if p.walk_error is not None:
                raise walk_refusal(p)
            info = (
                FileStat(name="-", type=FileType.FIFO)
                if is_stdin(p)
                else await walked_st(p.virtual)
            )
            if follow is not None and info.type == FileType.DIRECTORY:
                here = follow.resolve(p.virtual)
                if here in chain:
                    if not f.no_messages:
                        loop = f"grep: {p.raw_path}: warning: recursive"
                        line = encode_text(f"{loop} directory loop\n")
                        saying.append(partial(note, line))
                    return
                chain = (*chain, here)
            # grep opens what it names before its options pass over it.
            passed_over = not search_target_admitted(f, p, info, walked)
            entries: list[str] = []
            if (
                info.type == FileType.DIRECTORY
                and f.recursive
                and not passed_over
            ):
                if not walked:
                    found = await enter(p.virtual)
                    match found:
                        case FolderRefused():
                            later(f"grep: {folder_name(p)}: {found.message}")
                            return
                        case FolderOverLimit():
                            raise WalkLimitError(p, 0)
                        case FolderWalk():
                            paged = found.listing
                        case _:
                            assert_never(found)
                if paged is None:
                    entries = await rd(p.virtual)
            elif info.type == FileType.DIRECTORY or (
                passed_over and not walked and info.type == FileType.FILE
            ):
                await _try_open(p, info, operand_stream)
        except WALK_ERRORS as exc:
            later(f"grep: {folder_name(p)}: {_reason(exc)}")
            return
        if follow is not None and info.type == FileType.SYMLINK:
            later(f"grep: {p.raw_path}: {posix_phrase(FsCondition.ENOENT)}")
            return
        if info.type == FileType.DIRECTORY:
            if passed_over:
                return
            if not f.recursive:
                later(f"grep: {p.raw_path}: Is a directory")
                # grep 3.11 opens it, reads nothing and goes on, so -c still
                # counts it and -L still lists it.
                if f.count_only or f.files_without_match:
                    yield _Target(p, info, walked, operand)
                return
            async with aclosing(
                each_entry(entries)
                if paged is None
                else paged.children(p.virtual)
            ) as below:
                async for entry in below:
                    child = PathSpec(
                        virtual=entry,
                        directory=entry,
                        vfs_path=entry.strip("/"),
                        raw_path=respell_one(entry, p.virtual, p.raw_path),
                    )
                    if not dir_admitted(entry, f.filters):
                        try:
                            row = await walked_st(entry)
                            if row.type == FileType.DIRECTORY:
                                continue
                        except WALK_ERRORS as exc:
                            later(f"grep: {child.raw_path}: {_reason(exc)}")
                            continue
                    yield targets(child, operand, True, chain)
            return
        if walked and info.type != FileType.FILE:
            return
        if walked and excluded is not None and excluded(p.virtual):
            return
        if passed_over:
            return
        if guarded and writes(p):
            later(f"grep: {p.raw_path}: input file is also the output")
            return
        yield _Target(p, info, walked, operand)

    async def searched(target: _Target) -> AsyncGenerator[bytes, None]:
        nonlocal failed, matched
        p, info = target.path, target.info
        file_io = IOResult(exit_code=1)
        try:
            try:
                source = (
                    resolve_source(None)
                    if info.type == FileType.DIRECTORY
                    else operand_stream(p)
                )
                show = not f.no_filename and (
                    f.with_filename or target.walked or len(paths) > 1
                )
                async with aclosing(
                    search(
                        source,
                        operand_label(p, f.label),
                        show,
                        file_io,
                        info.size if info.type == FileType.FILE else None,
                        is_stdin(p),
                    )
                ) as output:
                    async for chunk in output:
                        update_status(file_io)
                        yield chunk
            finally:
                matched = matched or file_io.exit_code == 0
                # A -P search that gave up ends its file with an error.
                failed = failed or file_io.exit_code == 2
                update_status(file_io)
                if file_io.stderr:
                    note(await materialize(file_io.stderr))
        except FS_ERRORS as exc:
            warn(f"grep: {operand_label(p, f.label)}: {_reason(exc)}")

    # Operands a limit stopped, whose walks go no further.
    stopped: set[int] = set()

    def limited(exc: WalkLimitError) -> None:
        warn(None if exc.already_reported else f"grep: {exc}")

    async def walk_operands() -> AsyncGenerator[_Target, None]:
        for operand, path in enumerate(paths):
            walk: AsyncGenerator[_Target, None] = depth_first(
                targets(path, operand)
            )
            try:
                async with aclosing(walk) as found:
                    async for target in found:
                        yield target
                        if operand in stopped:
                            break
            except SearchIndexError as exc:
                later(f"grep: {folder_name(path)}: {exc}")
            except WalkLimitError as exc:
                saying.append(partial(limited, exc))

    def heard() -> Callable[[], None]:
        lines = saying.copy()
        saying.clear()

        def say() -> None:
            for line in lines:
                line()

        return say

    async def run() -> AsyncGenerator[bytes, None]:
        found = look_ahead(
            walk_operands(),
            # -q ends at the first match, whatever is left to read.
            None if f.quiet else upcoming,
            _read_whole,
            heard,
        )
        try:
            async for target in found:
                try:
                    async with aclosing(searched(target)) as output:
                        async for chunk in output:
                            said()
                            if not io.grouped:
                                io.grouped, io.opened = groups_of(stream)
                            yield chunk
                except WalkLimitError as exc:
                    stopped.add(target.operand)
                    limited(exc)
                if f.quiet and matched:
                    break
        finally:
            await close_quietly(found)
            said()
        if not io.grouped:
            io.grouped, io.opened = groups_of(stream)

    return owned(run()), io


def may_shut_out(info: FileStat) -> bool:
    """Whether a reader may be refused what ``info`` is the stat of: one
    with all three read bits shuts no one out.

    Args:
        info (FileStat): its stat.
    """
    return info.mode is not None and info.mode & 0o444 != 0o444


async def _try_open(
    path: PathSpec,
    info: FileStat,
    read: Callable[[PathSpec], AsyncIterator[bytes]],
) -> None:
    """Open a file or a folder, which fails where its mode shuts the reader
    out. It costs no call where that cannot be.

    Args:
        path (PathSpec): the file or folder.
        info (FileStat): its stat.
        read (Callable[[PathSpec], AsyncIterator[bytes]]): the line's reads.
    """
    if not may_shut_out(info):
        return
    source: AsyncIterator[bytes] | None = None
    try:
        source = read(path)
        await anext(aiter(source), b"")
    except IsADirectoryError as exc:
        logger.debug("grep opened %s: %s", path.virtual, exc)
    finally:
        await close_quietly(source)


def _read_whole(target: _Target) -> tuple[PathSpec, FileStat] | None:
    """The file a target reads whole, None for a folder and for stdin.

    Args:
        target (_Target): what the walk found.
    """
    if target.info.type == FileType.DIRECTORY or is_stdin(target.path):
        return None
    return target.path, target.info


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A grep line walks, and reads, below the directories it names when
    it recurses (``recurses``).

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    walks = recurses(fl)
    return LineFacts(
        walks=walks,
        walks_links=walks and fl.as_bool("dereference_recursive"),
        reads_subtree=walks,
    )
