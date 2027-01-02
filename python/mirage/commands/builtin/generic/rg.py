import asyncio
import json
import logging
import posixpath
import time
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from contextlib import suppress
from dataclasses import replace
from functools import partial
from typing import Literal, TypedDict, TypeVar, assert_never, cast

from mirage.commands.builtin.constants import NOTHING_SEARCHED
from mirage.commands.builtin.grep_pattern import (
    inline_patterns,
    pattern_list,
)
from mirage.commands.builtin.grep_pushdown import (
    SearchBinding,
    compiled_hints,
    folder_name,
    list_folder,
    rg_originals,
)
from mirage.commands.builtin.grep_scan import exit_code_for
from mirage.commands.builtin.grep_select import excluded_by
from mirage.commands.builtin.look_ahead import look_ahead
from mirage.commands.builtin.rg_filetypes import (
    FileTypes,
    selects_types,
    type_listing,
)
from mirage.commands.builtin.rg_glob import (
    DirRules,
    IgnoreRules,
    IgnoreSources,
    IgnoreStack,
    Overrides,
    Verdict,
    ignore_lines,
    walk_candidate,
)
from mirage.commands.builtin.rg_scan import (
    Haystack,
    IgnoreReader,
    WalkFilter,
    on_other_mount,
    open_error_line,
    os_error_text,
    root_parents,
    root_stack,
    walk_error_line,
    walk_haystacks,
)
from mirage.commands.builtin.rg_search import (
    Totals,
    prints_context,
    record_end,
)
from mirage.commands.builtin.rg_stream import (
    Origin,
    RgProgram,
    format_message,
    format_output,
    open_rg,
    stream_haystack,
    totals_config,
)
from mirage.commands.builtin.types import (
    EnterFolder,
    FolderOverLimit,
    FolderRefused,
    FolderSearch,
    FolderWalk,
    NextReads,
    RgFlags,
    Tally,
    TypeChange,
)
from mirage.commands.builtin.utils.constants import STDIN_OPERAND
from mirage.commands.builtin.utils.links import (
    LinkResolver,
    dispatch_of,
    link_resolver,
    mount_root,
    mounts_of,
)
from mirage.commands.builtin.utils.output import format_records
from mirage.commands.builtin.utils.stream import is_stdin, stdin_stream
from mirage.commands.builtin.utils.wrap import (
    mount_parent_readdir,
    mount_parent_stat,
    to_pathspec,
)
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagBag, FlagView, typed_text
from mirage.commands.spec.types import FlagValue
from mirage.commands.types import Context
from mirage.errors.constants import FS_ERRORS, WALK_ERRORS
from mirage.errors.fs import is_confirmed_missing, walk_refusal
from mirage.errors.types import SearchIndexError, StoreError, WalkLimitError
from mirage.io.async_line_iterator import SharedInput, pipe_reader_of
from mirage.io.errors import PipeClosed
from mirage.io.pipe import BytePipe
from mirage.io.stream import OutputStream, close_quietly, yield_bytes
from mirage.io.types import (
    ByteSource,
    ClosedPipe,
    IOResult,
    SizedInput,
    UnreadableInput,
    materialize,
)
from mirage.rs.scan import scanned
from mirage.rs.stream import close_stream
from mirage.runtime.types import DispatchFn, ShellFn
from mirage.shell.bytes import (
    byte_view,
    decode_text,
    encode_text,
    lossy_text,
    text_view,
)
from mirage.shell.constants import NOT_FOUND_STATUS
from mirage.shell.join import shell_join
from mirage.types import (
    FileStat,
    FileType,
    JsonValue,
    LineFacts,
    PathSpec,
    PolymorphicReadFn,
)
from mirage.utils.compress import decode_stream
from mirage.utils.errors import GzipDataError
from mirage.utils.glob_walk import glob_level
from mirage.utils.key_prefix import under_path
from mirage.view.types import MountView
from mirage.workspace.files import Files

logger = logging.getLogger(__name__)

_T = TypeVar("_T")

# -z selects a decoder by suffix. xz -d detects its input format.
SEARCH_CODECS = {
    "gz": "gzip",
    "tgz": "gzip",
    "bz2": "bzip2",
    "tbz2": "bzip2",
    "xz": "auto",
    "txz": "auto",
    "lzma": "lzma",
}
ERROR_RULE = "-" * 79
# ripgrep's own words for a line with no pattern, exit 2 (14.1.1).
RG_NO_PATTERN = "rg: ripgrep requires at least one pattern to execute a search"
# ripgrep's name for stdin wherever it names the file a line came from.
STDIN_NAME = "<stdin>"
# The most paths a line names for ripgrep to map their files (14.1.1).
MAPPED_PATHS = 10
# The synthetic cwd operand's spelling (routing.CWD_DEFAULT_RAW["rg"]):
# a line that named no path at all.
IMPLICIT_CWD = ""
# The options that name a run's mode, of which the last counts.
_MODES = (
    "count",
    "count_matches",
    "files_with_matches",
    "files_without_match",
    "json",
    "files",
    "type_list",
)
# What the first, the second and the third -u stand for.
_UNRESTRICTED = ("no_ignore", "hidden", "binary")
# The kinds of ignore file --no-ignore drops, each by its own option too.
_IGNORE_KINDS = ("dot", "exclude", "global", "parent", "vcs")
# What each option on file types does to the ones named before it.
_TYPE_CHANGES: dict[str, Literal["clear", "add", "select", "negate"]] = {
    "type_clear": "clear",
    "type_add": "add",
    "type": "select",
    "type_not": "negate",
}
# The options whose values mirage-rs reads, with the switches that decide
# among them.
SCANNED = (
    "threads",
    "encoding",
    "no_encoding",
    "color",
    "colors",
    "hyperlink_format",
    "dfa_size_limit",
    "regex_size_limit",
    "passthru",
    "passthrough",
    "after_context",
    "before_context",
    "context",
    "sort",
    "sortr",
    "sort_files",
    "no_sort_files",
    "pcre2",
    "no_pcre2",
    "engine",
    "auto_hybrid_regex",
    "no_auto_hybrid_regex",
    "max_columns",
    "path_separator",
    "max_count",
    "max_depth",
    "max_filesize",
    "context_separator",
    "no_context_separator",
    "field_match_separator",
    "field_context_separator",
)


class RgValues(TypedDict):
    """What rg's scan reads, every value checked as ripgrep 14.1.1 checks
    it. The separators are byte views, and None where the line asks for
    none (--no-context-separator) or for ripgrep's own."""

    threads: int | None
    encoding: str
    dfa_size_limit: int | None
    regex_size_limit: int | None
    passthru: bool
    context_before: int
    context_after: int
    sort: str | None
    sort_reverse: bool
    engine: str
    max_columns: int | None
    path_separator: str | None
    max_count: int | None
    max_depth: int | None
    max_filesize: int | None
    context_separator: str | None
    field_match_separator: str
    field_context_separator: str


def operand_name(p: PathSpec) -> str:
    """The name ripgrep prints for an operand.

    ``-`` is ``<stdin>``. ``/dev/stdin`` reads the same bytes, but
    ripgrep opens it as the path it is and names it as typed.

    Args:
        p (PathSpec): the operand.
    """
    return STDIN_NAME if p.raw_path == "-" else p.raw_path


def _last(fl: FlagView, *names: str) -> str | None:
    """The one of ``names`` the line set last, or None.

    Args:
        fl (FlagView): the flag view.
        names (str): the dests of one last-wins group.
    """
    found = None
    for name in fl.typed_order(*names):
        if (
            fl.as_bool(name)
            or fl.raw(name) is not None
            and not isinstance(fl.raw(name), bool)
        ):
            found = name
    return found


def messages_silenced(fl: FlagView) -> bool:
    """Whether the last of --no-messages and --messages silences errors.

    Args:
        fl (FlagView): rg's spec-bound flags.
    """
    return _last(fl, "no_messages", "messages") == "no_messages"


def filename_flag(fl: FlagView) -> str | None:
    """Which of -H and -I the line set last, the one ripgrep obeys.

    Args:
        fl (FlagView): the flag view.
    """
    return _last(fl, "with_filename", "no_filename")


def run_mode(fl: FlagView) -> str | None:
    """What the run prints or lists: the last option that names a mode, as
    in ripgrep 14.1.1, where one that searches takes over from --files or
    --type-list as they do from it. --no-json takes back --json alone. None
    for the matching lines.

    Args:
        fl (FlagView): rg's spec-bound flags.
    """
    mode = None
    for name in fl.typed_order(*_MODES, "no_json"):
        if fl.as_bool(name):
            if name != "no_json":
                mode = name
            elif mode == "json":
                mode = None
    return mode


def _spelled_out(fl: FlagView, *names: str) -> list[str]:
    """Which of ``names`` the line set, in the order typed, each -u as the
    option it stands for: the first is --no-ignore, the second --hidden and
    the third --binary (ripgrep 14.1.1).

    Args:
        fl (FlagView): the flag view.
        names (str): the dests of one last-wins group.
    """
    found: list[str] = []
    given = 0
    for name, value in fl.occurrences(*names, "unrestricted"):
        if name != "unrestricted":
            if value is not False:
                found.append(name)
            continue
        most = max(given + 1, value if isinstance(value, int) else 0)
        found.extend(n for n in _UNRESTRICTED[given:most] if n in names)
        given = most
    return found


def _binary_mode_of(fl: FlagView) -> str:
    """How rg treats a binary file: the last word of its group decides.

    ``text`` under -a, which searches every byte as text; ``binary``
    under --binary or -uuu, which searches what a walk would skip but
    still reports a binary match by its notice; ``auto`` otherwise, and
    after --no-text or --no-binary.

    Args:
        fl (FlagView): the flag view.
    """
    said = _spelled_out(fl, "text", "no_text", "binary", "no_binary")
    return said[-1] if said and not said[-1].startswith("no_") else "auto"


def _ignored_kinds(fl: FlagView) -> dict[str, bool]:
    """Whether the walk reads each kind of ignore file, by the last option
    that says: each --no-ignore-KIND drops its own, and --no-ignore drops
    them all, as --ignore takes every one back (14.1.1). --ignore-file's are
    none of them.

    Args:
        fl (FlagView): the flag view.
    """
    reads = dict.fromkeys(_IGNORE_KINDS, True)
    for name in _spelled_out(
        fl,
        "no_ignore",
        "ignore",
        *(f"no_ignore_{kind}" for kind in _IGNORE_KINDS),
        *(f"ignore_{kind}" for kind in _IGNORE_KINDS),
    ):
        kind = name.removeprefix("no_").removeprefix("ignore").strip("_")
        for each in (kind,) if kind else _IGNORE_KINDS:
            reads[each] = not name.startswith("no_")
    return reads


def _read_through(fl: FlagView) -> tuple[bool, str | None]:
    """Whether compressed files are decompressed (-z), and the --pre command.
    Typed in order, -z drops the command and a command turns -z off, which
    dropping the command (--no-pre, or --pre with none) does not turn back
    on (14.1.1).

    Args:
        fl (FlagView): the flag view.
    """
    zipped, command = False, None
    for name, value in fl.occurrences(
        "search_zip", "no_search_zip", "pre", "no_pre"
    ):
        if name in ("pre", "no_pre"):
            command = typed_text(value) or None
            zipped = zipped and command is None
        else:
            zipped = name == "search_zip"
            command = None if zipped else command
    return zipped, command


def parse_flags(fl: FlagView) -> RgFlags:
    """Convert the raw flag bag into RgFlags, the only string-keyed reads.

    Options that override one another are read in line order, the last
    one winning as it does in ripgrep: -i/-s/-S, -w/-x, -n/-N, -H/-I,
    every option and its --no- negation, --hidden/--no-hidden/-uu, the
    modes (``run_mode``), --heading/--no-heading, --passthru and the
    context options,
    --sort/--sortr/--sort-files/--no-sort-files, and
    --context-separator/--no-context-separator.

    Every value is read by mirage-rs (``RgValues``). Unlike ripgrep
    14.1.1, creation-time sorting is refused: FileStat has no birth
    timestamp, so accepting it would silently do nothing.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.

    Raises:
        UsageError: a value ripgrep refuses, in its words.
    """
    values = cast(RgValues, scanned("rg", fl.texts(*SCANNED)))
    case = _last(fl, "ignore_case", "case_sensitive", "smart_case")
    bounds = _last(fl, "word_regexp", "line_regexp")
    mode = run_mode(fl)
    # -p turns on --heading and -n, each overridden by a later negation.
    numbers = _last(fl, "line_number", "no_line_number", "pretty")
    vimgrep = fl.as_bool("vimgrep")
    columns = _last(fl, "column", "no_column")
    column = columns == "column" if columns is not None else vimgrep
    # --json prints its own records: no heading or separators, and line
    # numbers unless -N turned them off.
    json_records = mode == "json"
    binary_mode = _binary_mode_of(fl)
    mmap = _last(fl, "mmap", "no_mmap")
    reads = _ignored_kinds(fl)
    ignore_sources = IgnoreSources(
        vcs=reads["vcs"],
        exclude=reads["vcs"] and reads["exclude"],
        dot=reads["dot"],
        custom=".rgignore",
        parents=reads["parent"],
        require_git=_last(fl, "no_require_git", "require_git")
        != "no_require_git",
        bom=False,
        parents_by_name=True,
    )
    separator = values["context_separator"]
    path_separator = values["path_separator"]
    search_zip, command = _read_through(fl)
    globs = []
    for option, glob in fl.texts("glob", "glob_not"):
        if option == "glob_not":
            glob = glob[1:] if glob.startswith("!") else "!" + glob
        globs.append(glob)
    changes: list[TypeChange] = [
        (_TYPE_CHANGES[name], value)
        for name, value in fl.occurrences(*_TYPE_CHANGES)
        if isinstance(value, str)
    ]
    return RgFlags(
        engine=values["engine"],
        unicode=_last(
            fl, "unicode", "no_unicode", "pcre2_unicode", "no_pcre2_unicode"
        )
        not in ("no_unicode", "no_pcre2_unicode"),
        ignore_case=case == "ignore_case",
        smart_case=case == "smart_case",
        invert=_last(fl, "invert_match", "no_invert_match") == "invert_match",
        whole_word=bounds == "word_regexp",
        line_regexp=bounds == "line_regexp",
        fixed_string=_last(fl, "fixed_strings", "no_fixed_strings")
        == "fixed_strings",
        line_numbers=numbers in ("line_number", "pretty")
        if numbers
        else column or vimgrep or json_records,
        column=column,
        vimgrep=vimgrep,
        byte_offsets=_last(fl, "byte_offset", "no_byte_offset")
        == "byte_offset",
        only_matching=fl.as_bool("only_matching"),
        replace=fl.as_str("replace"),
        trim=_last(fl, "trim", "no_trim") == "trim",
        max_columns=values["max_columns"],
        max_columns_preview=_last(
            fl, "max_columns_preview", "no_max_columns_preview"
        )
        == "max_columns_preview",
        null=fl.as_bool("null"),
        # One line terminator: --null-data and --crlf take each other's
        # place, and --no-crlf takes back --crlf alone (ripgrep 14.1.1).
        null_data=_last(fl, "null_data", "crlf") == "null_data",
        crlf=_last(fl, "null_data", "crlf", "no_crlf") == "crlf",
        multiline=_last(fl, "multiline", "no_multiline", "stop_on_nonmatch")
        == "multiline",
        stats=_last(fl, "stats", "no_stats") == "stats",
        search_zip=search_zip,
        pre=command,
        pre_globs=tuple(fl.as_list("pre_glob")),
        json=json_records,
        multiline_dotall=_last(fl, "multiline_dotall", "no_multiline_dotall")
        == "multiline_dotall",
        path_separator=None
        if path_separator is None
        else text_view(path_separator),
        quiet=fl.as_bool("quiet"),
        count_only=mode == "count",
        count_matches=mode == "count_matches",
        include_zero=_last(fl, "include_zero", "no_include_zero")
        == "include_zero",
        files_only=mode == "files_with_matches",
        files_without_match=mode == "files_without_match",
        list_files=mode == "files",
        type_list=mode == "type_list",
        with_filename=filename_flag(fl) == "with_filename",
        no_filename=filename_flag(fl) == "no_filename",
        # --vimgrep prints a location per line, so it never heads a group.
        heading=_last(fl, "heading", "no_heading", "pretty")
        in ("heading", "pretty")
        and not vimgrep
        and not json_records,
        passthru=values["passthru"],
        max_count=values["max_count"],
        stop_on_nonmatch=_last(fl, "stop_on_nonmatch", "multiline")
        == "stop_on_nonmatch",
        context_after=values["context_after"],
        context_before=values["context_before"],
        context_separator=None
        if separator is None or json_records
        else text_view(separator),
        field_match_separator=text_view(values["field_match_separator"]),
        field_context_separator=text_view(values["field_context_separator"]),
        globs=tuple(globs),
        iglobs=tuple(fl.as_list("iglob")),
        glob_case_insensitive=_last(
            fl, "glob_case_insensitive", "no_glob_case_insensitive"
        )
        == "glob_case_insensitive",
        type_changes=tuple(changes),
        hidden=_spelled_out(fl, "hidden", "no_hidden")[-1:] == ["hidden"],
        ignore_sources=ignore_sources,
        max_depth=values["max_depth"],
        max_filesize=values["max_filesize"],
        follow=_last(fl, "follow", "no_follow") == "follow",
        one_file_system=_last(fl, "one_file_system", "no_one_file_system")
        == "one_file_system",
        binary=binary_mode != "auto",
        sort=values["sort"],
        sort_reverse=values["sort_reverse"],
        no_messages=messages_silenced(fl),
        no_ignore_messages=_last(fl, "no_ignore_messages", "ignore_messages")
        == "no_ignore_messages",
        threads=values["threads"],
        text=binary_mode == "text",
        encoding=values["encoding"],
        regex_size_limit=values["regex_size_limit"],
        dfa_size_limit=values["dfa_size_limit"],
        mmap=None if mmap is None else mmap == "mmap",
    )


def is_implicit_cwd(path: PathSpec) -> bool:
    """Distinguish the synthetic cwd operand from a typed empty path."""
    return path.raw_path == IMPLICIT_CWD and path.walk_error is None


def rg_type_listing(f: RgFlags) -> tuple[bytes, IOResult] | None:
    """Render the builtin type definitions after applying the type options.

    Args:
        f (RgFlags): effective search flags.
    """
    if not f.type_list:
        return None
    types = FileTypes(f.type_changes)
    return format_records(type_listing(types.definitions)), IOResult()


def walk_filter(
    f: RgFlags,
    types: FileTypes | None = None,
    ignores: IgnoreRules | None = None,
    excluded: Callable[[str], bool] | None = None,
) -> WalkFilter:
    """What the walk keeps, the globs and types compiled.

    Args:
        f (RgFlags): the parsed flags.
        types (FileTypes | None): the type matcher when already built.
        ignores (IgnoreRules | None): --ignore-file's rules, once read.
        excluded (Callable[[str], bool] | None): whether a walked file's
            mount leaves it unread, by its virtual path.

    Raises:
        UsageError: a glob or a type ripgrep refuses.
    """
    return WalkFilter(
        Overrides(f.globs, f.iglobs, f.glob_case_insensitive),
        types if types is not None else FileTypes(f.type_changes),
        f.hidden,
        f.max_depth,
        f.max_filesize,
        ignores if ignores is not None else IgnoreRules(),
        excluded,
    )


async def ignore_rules(
    fl: FlagView, dispatch: DispatchFn | None, notes: list[str]
) -> IgnoreRules:
    """--ignore-file's rules, each file read through the dispatcher.

    A file ripgrep cannot read is reported and skipped, and so is each
    line whose glob does not compile, the file's lines under one ``rg:``;
    the search goes on with its exit status untouched (14.1.1).
    --no-ignore-files drops every one.

    Args:
        fl (FlagView): the flag view.
        dispatch (DispatchFn | None): the workspace's dispatcher.
        notes (list[str]): collects what could not be read.
    """
    if _last(fl, "ignore_files", "no_ignore_files") == "no_ignore_files":
        return IgnoreRules()
    lines: list[str] = []
    for path in fl.as_paths("ignore_file"):
        try:
            if dispatch is None:
                raise FileNotFoundError(path.raw_path)
            data, _ = await dispatch("read", path)
            read = ignore_lines(await materialize(data), False)
        except FS_ERRORS as exc:
            notes.append(f"rg: {path.raw_path}: {os_error_text(exc)}")
            continue
        if errors := IgnoreRules(read).errors:
            notes.append(
                "rg: "
                + "\n".join(f"{path.raw_path}: {error}" for error in errors)
            )
        lines.extend(read)
    return IgnoreRules(lines)


class RgResult(IOResult):
    """What mirage's own rg answers with, so a search composed of several
    runs can print the separators one rg would, and tell when none had a
    file to search. Settled, as the status is, once the output drains.

    Args:
        searched_files (bool): whether the run searched a file. An index
            that named none and spared the listing counts as a search.
        footed (bool): whether it got to print its --stats block or its
            --json summary.
        opened (bool): whether its output opens with the separator, where
            an earlier run printed. Settled by the first output.
        damaged (bool): whether the file it opens with failed part way.
            --stats counts neither that file nor a separator before it.
    """

    searched_files: bool = True
    footed: bool = False
    opened: bool = True
    damaged: bool = False


class _DispatchReader:
    """Read ignore files through the dispatcher and bound parent discovery.

    Args:
        vfs (Files): the session's files.
        walk_root (str | None): the operand whose walk this run carries
            on, None for a run that starts its own.
        retained_read (Callable | None): whole bytes already held by the
            search, subject to the usual read checks.
    """

    def __init__(
        self,
        vfs: Files,
        walk_root: str | None,
        retained_read: Callable[[PathSpec], Awaitable[bytes | None]] | None,
    ) -> None:
        self._vfs = vfs
        self._walk_root = walk_root
        self._retained_read = retained_read
        self._listed: dict[str, asyncio.Future[frozenset[str] | None]] = {}

    def scope_root(self, path: str) -> str:
        """The root of the mount the walk started on.

        Args:
            path (str): the starting directory's virtual path.
        """
        return (
            self._vfs.mount_of(self.walk_root(path))
            or self._vfs.mount_of(path)
            or "/"
        )

    def walk_root(self, path: str) -> str:
        """The operand whose walk reached ``path``.

        Args:
            path (str): the starting directory's virtual path.
        """
        start = self._walk_root
        return start if start is not None and under_path(path, start) else path

    async def read(self, path: str) -> bytes | None:
        """A file's bytes, None when it is not there.

        Args:
            path (str): the file's virtual path.
        """
        try:
            target = to_pathspec(path)
            if self._retained_read is not None:
                held = await self._retained_read(target)
                if held is not None:
                    return held
            data, _ = await self._vfs.dispatch("read", target)
            return await materialize(data)
        except StoreError:
            raise
        except FS_ERRORS as exc:
            logger.debug("no ignore file at %s: %s", path, exc)
            return None

    async def list_above(
        self,
        sources: IgnoreSources,
        concurrent_reads: Callable[[str], int],
        folders: Sequence[PathSpec],
    ) -> None:
        """List the directories above ``folders`` whose ``names`` their walks
        ask for, all together, where a mount takes that many calls beside one
        for each folder.

        Args:
            sources (IgnoreSources): which ignore files the walks read.
            concurrent_reads (Callable[[str], int]): how many calls the mount
                serving a path takes at once.
            folders (Sequence[PathSpec]): the folders searched.
        """
        above = {
            dir_
            for folder in folders
            for dir_ in root_parents(folder.virtual, sources, self)
        }
        most = min(concurrent_reads(folder.virtual) for folder in folders)
        if len(folders) + len(above) > most:
            return
        for dir_ in sorted(above - self._listed.keys()):
            self._listed[dir_] = asyncio.ensure_future(self._list(dir_))
        await asyncio.gather(*self._listed.values(), return_exceptions=True)

    async def names(self, dir_: str) -> frozenset[str] | None:
        """A directory's entry names, None when it cannot be listed.

        Args:
            dir_ (str): the directory's virtual path.
        """
        ahead = self._listed.get(dir_)
        return await (self._list(dir_) if ahead is None else ahead)

    async def _list(self, dir_: str) -> frozenset[str] | None:
        try:
            entries, _ = await self._vfs.dispatch("readdir", to_pathspec(dir_))
        except StoreError:
            raise
        except FS_ERRORS as exc:
            logger.debug("cannot list %s: %s", dir_, exc)
            return None
        return frozenset(
            posixpath.basename(entry.rstrip("/") or entry) for entry in entries
        )


def ignore_reader(
    vfs: Files | None,
    walk_root: str | None = None,
    retained_read: Callable[[PathSpec], Awaitable[bytes | None]] | None = None,
) -> _DispatchReader | None:
    """How a walk reads ignore files, None without the session's files.

    Args:
        vfs (Files | None): the session's files.
        walk_root (str | None): the operand whose walk a run carries on,
            None for a run that starts its own.
        retained_read (Callable | None): a search's retained whole files.
    """
    return (
        None if vfs is None else _DispatchReader(vfs, walk_root, retained_read)
    )


def maps_files(f: RgFlags, rows: Sequence[FileStat | OSError | None]) -> bool:
    """Whether ripgrep maps the files a line names rather than reads them,
    as --mmap and --no-mmap say, or else where it names few enough paths
    and every one is a file. A NUL stays in a file it maps, and ends a
    line of one it reads (14.1.1).

    Args:
        f (RgFlags): the parsed flags.
        rows (Sequence[FileStat | OSError | None]): what is known of every
            operand, its stat for one that is there.
    """
    if f.mmap is not None:
        return f.mmap
    return len(rows) <= MAPPED_PATHS and all(
        isinstance(row, FileStat) and row.type == FileType.FILE for row in rows
    )


async def maps_ahead(
    f: RgFlags,
    named: int,
    looks: AsyncIterator[_T],
    row: Callable[[_T], FileStat | OSError | None],
) -> tuple[bool, list[_T], AsyncGenerator[_T, None]]:
    """``maps_files`` for operands still being looked up, what is found of
    those looked at for it, and what is found of them all to take in turn.
    The first that is not a file settles it, so nothing waits for the rest,
    and a store that fails on an operand ends the search there, not ahead
    of the others.

    Args:
        f (RgFlags): the parsed flags.
        named (int): how many paths the line names.
        looks (AsyncIterator): what is found of each, in order.
        row (Callable): the stat in what is found of one.
    """
    found: list[_T] = []
    failure: Exception | None = None
    if f.mmap is None and named <= MAPPED_PATHS:
        try:
            async for look in looks:
                found.append(look)
                if not maps_files(f, [row(look)]):
                    break
        except Exception as exc:
            failure = exc

    async def in_turn() -> AsyncGenerator[_T, None]:
        for look in found:
            yield look
        if failure is not None:
            raise failure
        async for look in looks:
            yield look

    rows = [row(look) for look in found]
    mapped = maps_files(f, rows + [None] * (named - len(rows)))
    return mapped, found, in_turn()


def filters_files(f: RgFlags) -> bool:
    """Whether -g, --iglob, -t or -T filter the files a walk searches.

    Args:
        f (RgFlags): the parsed flags.
    """
    return bool(f.globs or f.iglobs or selects_types(f))


def fifo_stat(path: str) -> FileStat:
    """A stdin operand's stat: a stream, never a directory to walk.

    Args:
        path (str): the operand's name.
    """
    return FileStat(name=path, type=FileType.FIFO)


def _sort_key(h: Haystack, key: str) -> str | None:
    """The timestamp a --sort by time orders one haystack by.

    Args:
        h (Haystack): the haystack.
        key (str): modified, accessed or created.
    """
    if h.stat is None:
        return None
    if key == "modified":
        return h.stat.modified
    if key == "accessed":
        return h.stat.atime
    return None


def sort_haystacks(found: list[Haystack], f: RgFlags) -> list[Haystack]:
    """The haystacks in --sort/--sortr order, where that is a global one.

    Ascending path order is the walk's own (each directory in name
    order, operands as typed), so only --sortr path and the time keys
    reorder the whole list. Like ripgrep, a haystack with no timestamp
    sorts after every one that has one, and ties keep walk order.

    Args:
        found (list[Haystack]): the haystacks in walk order.
        f (RgFlags): the parsed flags.
    """
    if f.sort is None or f.sort == "none":
        return found
    if f.sort == "path":
        if not f.sort_reverse:
            return found
        return sorted(found, key=lambda h: h.shown, reverse=True)
    stamped = [(h, _sort_key(h, f.sort)) for h in found]
    known = [pair for pair in stamped if pair[1] is not None]
    unknown = [h for h, stamp in stamped if stamp is None]
    known.sort(key=lambda pair: pair[1] or "", reverse=f.sort_reverse)
    ordered = [h for h, _ in known]
    return unknown + ordered if f.sort_reverse else ordered + unknown


def can_use_index(f: RgFlags) -> bool:
    """In text mode the walk keeps every file and can treat a known miss
    as empty. Otherwise a NUL can suppress its name or zero count.
    """
    if f.invert or f.passthru:
        return False
    if not (f.quiet or f.text) and (
        f.files_without_match
        or (f.include_zero and (f.count_only or f.count_matches))
    ):
        return False
    if f.stats or f.json or f.follow:
        return False
    return (
        not f.search_zip and f.pre is None and f.encoding in ("auto", "none")
    )


async def rg_generic(
    paths: list[PathSpec],
    texts: Sequence[str],
    ctx: Context,
    *,
    readdir: Callable[..., Awaitable[list[str]]],
    stat: Callable[..., Awaitable[FileStat]],
    read: PolymorphicReadFn,
    stdin: ByteSource | None = None,
    binding: SearchBinding | None = None,
) -> tuple[ByteSource | None, IOResult]:
    """Run ripgrep-style fallback search over backend paths or stdin.

    Interprets the flags itself (TS rgGeneric parity), so backend
    wrappers only wire paths, texts, the bag, and backend I/O.

    Args:
        paths (list[PathSpec]): Backend paths to search. Empty searches
            stdin as an implicit ``-``.
        texts (Sequence[str]): positional TEXT operands (the pattern unless
            -e/-f supplied it).
        ctx (Context): the invocation bag, read for the raw flag
            kwargs and for the mount boundaries. The whole bag rather
            than the two facts, so a wrapper cannot pass one and
            forget the other: sixteen of this generic's nineteen call
            sites omitted the boundaries when they were a keyword of
            their own, which turned the mount-parent wrappers off on
            every bespoke backend. Mirrors TS, whose generic has
            always taken ``ctx`` and read the boundaries off it.
        readdir (Callable[..., Awaitable[list[str]]]): Directory reader.
        stat (Callable[[PathSpec], Awaitable[FileStat]]): Backend stat reader.
        read (PolymorphicReadFn): the file reader.
        stdin (ByteSource | None): the invocation's input, which a ``-``
            operand reads, as does a line with no operand at all.
        binding (SearchBinding | None): select file readers once the
            command's pattern and flags are known.

    Returns:
        tuple[ByteSource | None, IOResult]: Output stream and exit metadata.
    """
    # ripgrep reads stdin through Rust's stdio, which takes a descriptor
    # no read can use (`<&-`, `0<&1`) for one at its end.
    if isinstance(stdin, UnreadableInput):
        stdin = b""
    redirected = isinstance(stdin, SizedInput) or (
        isinstance(stdin, SharedInput) and stdin.seekable
    )
    stdin_origin: Origin = "stdin" if redirected else "pipe"
    # Every `-` operand reads stdin through one cursor, as grep's do. With
    # no operand typed, the implicit one below is stdin's sole reader, so a
    # search that stops early closes the input.
    # Pattern files use the ordinary reader. Rebind only file reads after
    # compilation so every '-' keeps the same stdin cursor.
    operand_stream = stdin_stream(
        read if binding is None else lambda path: read(path),
        stdin,
        sole=not paths,
    )
    fl = FlagView(ctx.flags, spec=SPECS["rg"])
    f = parse_flags(fl)
    if (listing := rg_type_listing(f)) is not None:
        return listing
    types = FileTypes(f.type_changes)
    notes: list[str] = []
    walk = walk_filter(
        f,
        types,
        await ignore_rules(fl, dispatch_of(ctx), notes),
        excluded_by(mounts_of(ctx)),
    )
    pat: RgProgram | None = None
    inline = None
    if not f.list_files:
        if (
            binding is not None
            and binding.lookup == "grouped"
            and can_use_index(f)
            and not f.invert
        ):
            inline = inline_patterns(texts, fl)
        patterns = await pattern_list(
            "rg", texts, fl, operand_stream, RG_NO_PATTERN
        )
        # -f files that hold no pattern leave ripgrep nothing to search for,
        # as -m 0 does, so it reads no operand, whatever the output mode
        # (14.1.1).
        if not patterns or f.max_count == 0:
            return None, IOResult(exit_code=1)
        pat = open_rg(patterns, f)

    try:
        settled: Callable[[str], FolderSearch | None] = _none_settled
        enter: EnterFolder = list_folder
        retained_read = None
        unpruned = None
        upcoming: NextReads | None = None
        mounts = mounts_of(ctx)
        concurrent_reads = mounts.concurrent_reads if mounts else None

        async def retained(path: PathSpec) -> bytes | None:
            return None if retained_read is None else await retained_read(path)

        reader = ignore_reader(ctx.vfs, ctx.walk_root, retained)

        if binding is not None:
            hints = (
                compiled_hints(pat.stream)
                if pat is not None
                and binding.lookup != "none"
                and can_use_index(f)
                and not fl.as_paths("file")
                else None
            )
            originals = rg_originals(
                inline,
                f,
                hints.outer_ignore_case if hints is not None else None,
            )
            inputs = await binding.inputs(
                f,
                hints,
                None,
                originals,
                pat.stream if pat and not fl.as_paths("ignore_file") else None,
                ignores=walk.ignores,
                beside=partial(
                    reader.list_above, f.ignore_sources, concurrent_reads
                )
                if reader is not None and concurrent_reads is not None
                else None,
            )
            read, readdir, stat = inputs.read, inputs.readdir, inputs.stat
            settled = inputs.settled
            retained_read = inputs.retained_read
            unpruned = inputs.unpruned
            upcoming = inputs.next
            enter = inputs.enter
        if not paths:
            # A line that names no path searches a piped stdin as an
            # implicit `-` operand, so -l, -H, -c and context answer as they
            # do for a typed one (ripgrep's Paths::from_low_args, 14.1.1).
            if stdin is None:
                raise UsageError(RG_NO_PATTERN)
            paths = [STDIN_OPERAND]

        # A walk over several mounts hands a file it found over as the
        # operand of a run, and the line did not name that one.
        named = ctx.walk_root in (None, paths[0].virtual)

        # Named operands use the dispatcher's listing errors. Only the walk
        # wrapper can answer empty for a separately searched mount.
        async def operand_readdir(path: str) -> list[str]:
            return await readdir(to_pathspec(path))

        st = mount_parent_stat(lambda path: stat(to_pathspec(path)), mounts)

        if (
            pat is not None
            and len(paths) == 1
            and not (f.stats or f.json or f.search_zip or f.pre)
        ):
            single = await _search_single(
                paths[0],
                pat,
                f,
                st,
                operand_readdir,
                operand_stream,
                stdin_origin,
                named,
                pipe_reader_of(ctx.stdin) if is_stdin(paths[0]) else None,
            )
            if single is not None:
                return _owned(pat, await _noted(single, notes, f))

        warnings: list[str] = []
        cwd = ctx.cwd.virtual
        # ripgrep's "nothing searched" speaks for the whole walk, so it waits
        # while a fan-out searches the mounts below the cwd in runs of its own.
        # A typed '' shares the synthetic operand's spelling; the walk's
        # verdict is what tells them apart.
        implicit = any(
            is_implicit_cwd(p)
            and (
                f.one_file_system
                or not (mounts is not None and mounts.descendants(p.virtual))
            )
            for p in paths
        )
        # A mount below the operand shadows whatever the backend holds there;
        # the fan-out that would search the mount itself is off too.
        boundary = mounts if f.one_file_system else None
        stopped: set[str] = set()

        def files_found(
            readdir_fn: Callable[[str], Awaitable[list[str]]],
            stat_fn: Callable[[str], Awaitable[FileStat]],
            warnings: list[str],
            notes: list[str],
            enter: EnterFolder,
        ) -> AsyncIterator[Haystack]:
            return haystacks(
                paths,
                mount_parent_readdir(readdir_fn, mounts, mount_root(ctx)),
                stat_fn,
                cwd,
                walk,
                f,
                warnings,
                boundary,
                link_resolver(ctx),
                stopped,
                reader,
                notes,
                operand_readdir=readdir_fn,
                settled=settled,
                width=None
                if concurrent_reads is None
                else lambda path: concurrent_reads(path.virtual),
                enter=enter,
            )

        async def holds_files(
            list_all: Callable[[PathSpec], Awaitable[list[str]]],
            stat_all: Callable[[PathSpec], Awaitable[FileStat]],
        ) -> bool:
            """Whether the walk has a file to search, asked where an index
            answer that named none stood in for the listing."""

            async def enter_all(folder: str) -> FolderSearch:
                return settled(folder) or await list_folder(folder)

            every = files_found(
                lambda path: list_all(to_pathspec(path)),
                mount_parent_stat(
                    lambda path: stat_all(to_pathspec(path)), mounts
                ),
                [],
                [],
                enter_all,
            )
            try:
                return await anext(every, None) is not None
            finally:
                await close_quietly(every)

        # What the walk says waits until the search reaches the file it came
        # before.
        walk_warnings: list[str] = []
        walk_notes: list[str] = []

        def heard() -> Callable[[], None]:
            said_warnings, said_notes = walk_warnings.copy(), walk_notes.copy()
            walk_warnings.clear()
            walk_notes.clear()

            def say() -> None:
                warnings.extend(said_warnings)
                notes.extend(said_notes)

            return say

        found = files_found(
            operand_readdir, st, walk_warnings, walk_notes, enter
        )
        if f.sort not in (None, "none") and not (
            f.sort == "path" and not f.sort_reverse
        ):
            listed = [h async for h in found]
            found = _replay(sort_haystacks(listed, f))
        found = look_ahead(
            found,
            None if _stops_at_match(f) else upcoming,
            _read_whole,
            heard,
        )
        io = RgResult(closed_stdout=ClosedPipe())
        out = (
            _list_files(found, f, warnings, io, notes)
            if pat is None
            else _written(
                _search_all(
                    found,
                    paths,
                    pat,
                    f,
                    operand_stream,
                    warnings,
                    implicit,
                    cwd,
                    io,
                    stopped,
                    stdin_origin,
                    ctx.shell,
                    notes,
                    None
                    if unpruned is None
                    else partial(holds_files, *unpruned),
                    named,
                ),
                pipe_reader_of(ctx.stdin)
                if any(is_stdin(p) for p in paths)
                else None,
            )
        )
        return _owned(pat, (out, io))
    except BaseException:
        if pat is not None:
            pat.stream.close()
        raise


def _owned(
    pat: RgProgram | None, result: tuple[ByteSource | None, IOResult]
) -> tuple[ByteSource | None, IOResult]:
    """Transfer the program to the output, including an unstarted stream."""
    if pat is None:
        return result
    output, io = result
    if output is None or isinstance(output, bytes):
        pat.stream.close()
        return result
    return OutputStream(output, partial(close_stream, pat.stream)), io


def _spoken(lines: Sequence[str]) -> bytes:
    """ripgrep's lines for stderr, which show a path as UTF-8 text.

    Args:
        lines (Sequence[str]): the lines, without terminators.
    """
    return format_records([lossy_text(line) for line in lines])


async def _noted(
    result: tuple[ByteSource | None, IOResult], notes: list[str], f: RgFlags
) -> tuple[ByteSource | None, IOResult]:
    """A search's result with --ignore-file's notes ahead of what it
    prints, as ripgrep says them before it searches.

    Args:
        result (tuple[ByteSource | None, IOResult]): the search's result.
        notes (list[str]): the ignore files that could not be read.
        f (RgFlags): the parsed flags.
    """
    out, io = result
    if not notes or f.no_messages or f.no_ignore_messages:
        return result
    said = _spoken(notes)
    if out is None or isinstance(out, bytes):
        io.stderr = said + await materialize(io.stderr)
        return out, io
    chunks = out

    async def noted() -> AsyncIterator[bytes]:
        io.add_stderr(said)
        try:
            async for chunk in chunks:
                yield chunk
        finally:
            await close_quietly(chunks)

    return noted(), io


def _speaker(
    f: RgFlags,
    notes: Sequence[str],
    warnings: Sequence[str],
    io: IOResult,
) -> Callable[[], None]:
    """What says on stderr whatever a search met since it was last asked,
    so that each message goes out ahead of the output that follows it: the
    ignore files' word unless --no-ignore-messages silences it, then the
    warnings, nothing under --no-messages.

    Args:
        f (RgFlags): the parsed flags.
        notes (Sequence[str]): the ignore files' word, as it comes.
        warnings (Sequence[str]): what could not be read, as it comes.
        io (IOResult): the search's result.
    """
    noted = warned = 0

    def say() -> None:
        nonlocal noted, warned
        if noted == len(notes) and warned == len(warnings):
            return
        lines = [
            *(() if f.no_ignore_messages else notes[noted:]),
            *warnings[warned:],
        ]
        noted, warned = len(notes), len(warnings)
        if lines and not f.no_messages:
            io.add_stderr(_spoken(lines))

    return say


async def _up_to_damage(
    source: AsyncIterator[bytes], faults: list[GzipDataError]
) -> AsyncIterator[bytes]:
    """Search the decoded bytes before reporting any decompression error.

    Args:
        source (AsyncIterator[bytes]): the decoded stream.
        faults (list[GzipDataError]): receives the damage.
    """
    try:
        async for chunk in source:
            yield chunk
    except GzipDataError as exc:
        faults.append(exc)
    finally:
        await close_quietly(source)


async def _replay(found: list[Haystack]) -> AsyncIterator[Haystack]:
    for h in found:
        yield h


async def _search_single(
    p: PathSpec,
    pat: RgProgram,
    f: RgFlags,
    st: Callable[[str], Awaitable[FileStat]],
    rd: Callable[[str], Awaitable[list[str]]],
    operand_stream: Callable[[PathSpec], AsyncIterator[bytes]],
    stdin: Origin,
    named: bool,
    piped: BytePipe | None,
) -> tuple[ByteSource | None, IOResult] | None:
    """One operand that is a file or stdin, streamed, or None for a
    directory the walk has to answer.

    Args:
        p (PathSpec): the operand.
        pat (RgProgram): the compiled pattern.
        f (RgFlags): the parsed flags.
        st (Callable): the wrapped stat.
        rd (Callable): the wrapped readdir.
        operand_stream (Callable): the operand's reader, stdin's for `-`.
        stdin (Origin): what stdin is.
        named (bool): the line named the operand, and no walk found it.
        piped (BytePipe | None): the pipe stdin reads, when it is the
            operand.
    """
    size: int | None = None
    origin = stdin
    if not is_stdin(p):
        # The probes below go by `virtual`, which cannot carry the walk's
        # verdict: the empty name would read as the cwd and walk it.
        if p.walk_error is not None:
            return _refused(walk_error_line(p.raw_path, walk_refusal(p)), f)
        try:
            s = await st(p.virtual)
        except WALK_ERRORS as exc:
            if is_confirmed_missing(exc, p):
                return _refused(walk_error_line(p.raw_path, exc), f)
            try:
                await rd(p.virtual)
                return None
            except WALK_ERRORS:
                return _refused(walk_error_line(p.raw_path, exc), f)
        if s.type == FileType.DIRECTORY:
            return None
        size = s.size
        origin = "mapped" if maps_files(f, [s]) else "file"
    name = printed_path(operand_name(p), f)
    label = (
        name if (f.with_filename or f.vimgrep) and not f.no_filename else None
    )
    io = RgResult(exit_code=1, closed_stdout=ClosedPipe())
    tally = Tally()
    return _written(
        _settled(
            stream_haystack(
                operand_stream(p),
                pat,
                f,
                name,
                label,
                tally,
                named,
                origin,
                size,
            ),
            f,
            label,
            tally,
            io,
            p.raw_path,
            name,
            pat,
        ),
        piped,
    ), io


async def _written(
    chunks: AsyncGenerator[bytes, None], piped: BytePipe | None = None
) -> AsyncIterator[bytes]:
    """A search's output as a pipe takes it. A reader that goes away has
    taken the last chunk; the search runs on to its next write, which the
    closed pipe refuses as ripgrep's is refused, and the search's own end
    settles its status and what it reports: ripgrep ignores SIGPIPE, so
    that status stands (its ``ClosedPipe``). A search of a pipe that was
    handed what came after its reader left was refused the last chunk,
    and its input may never bring another write.

    Args:
        chunks (AsyncGenerator[bytes, None]): the search's output, which
            stops at a ``PipeClosed`` thrown into it.
        piped (BytePipe | None): the pipe it searches, if any.
    """
    gone = False
    try:
        async for chunk in chunks:
            yield chunk
    except GeneratorExit:
        gone = True
        raise
    finally:
        if gone:
            await _refuse_write(
                chunks, piped is not None and piped.handed_later()
            )
        await close_quietly(chunks)


async def _refuse_write(
    chunks: AsyncGenerator[bytes, None], handed: bool
) -> None:
    """Refuse a search's write: the one it handed over last, or else the
    next one, which it runs on to.

    Args:
        chunks (AsyncGenerator[bytes, None]): the search's output.
        handed (bool): refuse the last one.
    """
    with suppress(StopAsyncIteration, PipeClosed):
        if not handed:
            await anext(chunks)
        await chunks.athrow(PipeClosed())


def _refused(line: str, f: RgFlags) -> tuple[ByteSource | None, IOResult]:
    """ripgrep's own refusal of an operand it cannot open, exit 2 rather
    than the shared handler's 1.

    Args:
        line (str): ripgrep's line for the failure.
        f (RgFlags): the parsed flags, read for --no-messages.
    """
    stderr = None if f.no_messages else _spoken([line])
    return b"", IOResult(exit_code=2, stderr=stderr)


async def _settled(
    chunks: AsyncIterator[bytes],
    f: RgFlags,
    label: str | None,
    tally: Tally,
    io: RgResult,
    shown: str,
    name: str,
    program: RgProgram,
) -> AsyncGenerator[bytes, None]:
    """One streamed haystack's output, headed when --heading names it,
    with the exit status settled however the output ends.

    Args:
        chunks (AsyncIterator[bytes]): the haystack's records.
        f (RgFlags): the parsed flags.
        label (str | None): the haystack's label.
        tally (Tally): what the search selected.
        io (RgResult): receives the exit status.
        shown (str): the operand as typed, which a failed read names.
        name (str): the haystack as rg prints it, which a search that
            gave up names.
    """
    printed = failed = cut = False
    try:
        async for chunk in chunks:
            if not printed:
                io.opened = _opens(f, tally.binary)
                if heading := _lead(f, label, False, tally.binary, program)[1]:
                    yield heading
            printed = True
            yield chunk
    except PipeClosed:
        # ripgrep stops at the write a closed pipe refuses, and the file
        # it was writing counts for nothing (14.1.1).
        cut = True
    except FS_ERRORS as exc:
        # A read that fails once the stream is open is the searcher's to
        # report, exit 2, as ripgrep reports it for any file it searches.
        failed = True
        if not f.no_messages:
            io.add_stderr(_spoken([open_error_line(shown, exc)]))
        io.exit_code = 2
    finally:
        await close_quietly(chunks)
        if tally.error is not None and not failed:
            # A -P search that gave up ends the file with PCRE2's error.
            failed = True
            if not f.no_messages:
                io.add_stderr(_spoken([f"rg: {name}: {tally.error}"]))
            io.exit_code = 2
        if not failed:
            selected = (
                printed or tally.skipped
                if f.files_without_match and not f.quiet
                else tally.selected
            )
            io.exit_code = 0 if selected and not cut else 1
            io.limit_exit_code = 0 if selected else 1


def runs_parallel(f: RgFlags) -> bool:
    """Whether ripgrep searches more than one path on its parallel
    searcher: -j1 and a sort hold it to one thread.

    Args:
        f (RgFlags): the parsed flags.
    """
    return f.threads != 1 and f.sort in (None, "none")


def _opens(f: RgFlags, binary: bool) -> bool:
    """Whether the separator goes ahead of a file's output, where an earlier
    file printed. One thread writes it with the file's first line, so a
    notice alone goes without; the parallel searcher writes it ahead of
    whatever the file printed (14.1.1).

    Args:
        f (RgFlags): the parsed flags.
        binary (bool): a binary file's notice is all it printed.
    """
    return runs_parallel(f) or not binary


def printed_path(path: str, f: RgFlags) -> str:
    """A path as ripgrep prints it, every ``/`` spelled as
    --path-separator asks, but for --json.

    Args:
        path (str): the path.
        f (RgFlags): the parsed flags.
    """
    if f.path_separator is None or f.json:
        return path
    return path.replace("/", f.path_separator)


def between_files(f: RgFlags) -> bytes:
    """The separator between two files' output, none for --files, which
    searches nothing.

    Args:
        f (RgFlags): the parsed flags.
    """
    return b"" if f.list_files else _lead(f, None, True, False)[0]


def _lead(
    f: RgFlags,
    label: str | None,
    printed: bool,
    binary: bool,
    program: RgProgram | None = None,
) -> tuple[bytes, bytes]:
    message: dict[str, JsonValue] = {
        "kind": "lead",
        "heading": f.heading,
        "summary": f.count_only
        or f.count_matches
        or f.files_only
        or f.files_without_match
        or f.quiet,
        "parallel": runs_parallel(f),
        "context": prints_context(f),
        "separator": None
        if f.context_separator is None
        else byte_view(f.context_separator),
        "label": None if label is None else byte_view(label),
        "terminator": record_end(f).decode("latin-1"),
        "null": f.null,
        "printed": printed and _opens(f, binary),
        "binary": binary,
    }
    gap, heading = json.loads(
        format_message(message)
        if program is None
        else format_output(program, message)
    )
    return bytes(gap), bytes(heading)


def _none_settled(folder: str) -> FolderSearch | None:
    """No folder operand is known before the walk reaches it.

    Args:
        folder (str): the operand's virtual path.
    """
    return None


async def haystacks(
    paths: Sequence[PathSpec],
    rd: Callable[[str], Awaitable[list[str]]],
    st: Callable[[str], Awaitable[FileStat]],
    cwd: str,
    walk: WalkFilter,
    f: RgFlags,
    warnings: list[str],
    boundary: MountView | None,
    resolver: LinkResolver | None,
    stopped: set[str],
    reader: IgnoreReader | None = None,
    notes: list[str] | None = None,
    *,
    operand_readdir: Callable[[str], Awaitable[list[str]]] | None = None,
    visit: Callable[[int, str], bool] | None = None,
    operand_origin: Callable[[PathSpec], PathSpec | None] | None = None,
    settled: Callable[[str], FolderSearch | None] = _none_settled,
    width: Callable[[PathSpec], int] | None = None,
    enter: EnterFolder = list_folder,
) -> AsyncIterator[Haystack]:
    """Every input the line searches, in order: a stdin operand, a named
    file as itself whatever the filters say, and a directory walked.

    Args:
        paths (Sequence[PathSpec]): the operands.
        rd (Callable): the wrapped readdir.
        st (Callable): the wrapped stat.
        cwd (str): the session's working directory.
        walk (WalkFilter): what a walk keeps.
        f (RgFlags): the parsed flags.
        warnings (list[str]): collects what could not be read.
        boundary (MountView | None): the mounts --one-file-system keeps
            each walk to its operand's own, None when the walk may enter
            any directory.
        resolver (LinkResolver | None): the namespace's links and the
            dispatcher past them, which -L walks through.
        stopped (set[str]): the directories a search stopped at their
            mount's ``walk_limit``, whose walk ends there.
        reader (IgnoreReader | None): how a walk reads the ignore files
            it meets, None to read none.
        notes (list[str] | None): collects a walked directory's
            ignore-file lines that do not compile; None logs them.
        operand_readdir (Callable | None): the explicit operand probe before
            the walk applies mount boundaries. None uses ``rd``.
        visit (Callable | None): whether this operand's walk may enter a path.
        operand_origin (Callable | None): the operand before link resolution.
        settled (Callable): what is known of a directory operand before the
            walk (``SearchInputs``).
        width (Callable | None): how many operands the mount serving one is
            asked about together, None for one at a time.
        enter (EnterFolder): takes the walk into a directory operand and
            says what to do there. A refused one is reported as ripgrep
            reports a directory it cannot read.
    """
    # ripgrep holds one path that is not a directory to one thread, as it
    # does -j1 and a sort; every other line runs its parallel walker.
    parallel = runs_parallel(f)
    several = parallel and len(paths) > 1
    probe = operand_readdir if operand_readdir is not None else rd

    async def looked_up(
        p: PathSpec,
    ) -> tuple[tuple[FileStat | None, bool] | None, list[str]]:
        said: list[str] = []
        return await _looked_up(p, st, probe, said, several), said

    # The parallel walker looks every operand up before it searches any, so
    # one that is not there is reported even when the output's reader
    # stops early; the one-thread walker reaches each in turn, and stops at
    # a closed pipe before the rest (14.1.1).
    ahead: list[tuple[FileStat | None, bool] | None] | None = None
    if parallel:
        ahead = []
        async for entry, said in glob_level(paths, looked_up, width):
            ahead.append(entry)
            warnings.extend(said)
        mapped = maps_files(f, [entry and entry[0] for entry in ahead])
    else:
        mapped, _, turns = await maps_ahead(
            f,
            len(paths),
            glob_level(paths, looked_up, None),
            lambda look: look[0] and look[0][0],
        )

    # The operands ``stacks`` holds the root rules of, as settled before the
    # walk: a folder can still be refused when the walk reaches it.
    rooted = [
        entry is not None and entry[1] and settled(p.virtual) is None
        for p, entry in zip(paths, ahead or (), strict=ahead is not None)
    ]
    ignore = None if reader is None else (f.ignore_sources, reader)
    stacks: AsyncIterator[IgnoreStack] | None = None
    if ahead is not None and reader is not None and visit is None:
        held: dict[str, asyncio.Future[DirRules | None]] = {}
        ignore_files = reader

        async def above(p: PathSpec) -> IgnoreStack:
            return await root_stack(
                p.virtual, f.ignore_sources, ignore_files, held
            )

        stacks = glob_level(
            [p for p, walked in zip(paths, rooted, strict=True) if walked],
            above,
            None if f.quiet else width,
        )
    for index, p in enumerate(paths):
        if ahead is not None:
            entry = ahead[index]
        else:
            entry, said = await anext(turns)
            warnings.extend(said)
        if entry is None:
            continue
        known, is_dir = entry
        if is_stdin(p):
            yield Haystack(
                p.virtual, operand_name(p), fifo_stat(p.raw_path), p
            )
            continue
        if not is_dir:
            yield Haystack(
                p.virtual,
                p.raw_path,
                known,
                p,
                mapped=mapped,
            )
            continue
        stack = (
            await anext(stacks)
            if stacks is not None and rooted[index]
            else None
        )
        found = await enter(p.virtual)
        match found:
            case FolderRefused():
                warnings.append(f"rg: {folder_name(p)}: {found.message}")
                continue
            case FolderOverLimit():
                if p.virtual not in stopped:
                    stopped.add(p.virtual)
                    warnings.append(f"rg: {WalkLimitError(p, 0)}")
                continue
            case FolderWalk():
                paged = found.listing
            case _:
                assert_never(found)
        crosses = (
            None
            if boundary is None
            else partial(
                on_other_mount, boundary.root_of, boundary.root_of(p.virtual)
            )
        )
        original = operand_origin(p) if operand_origin is not None else None
        walked = walk_haystacks(
            rd,
            st,
            p.virtual,
            p.raw_path,
            cwd,
            walk,
            f.sort == "path" and not f.sort_reverse,
            warnings,
            crosses,
            resolver,
            f.follow,
            parallel,
            ignore,
            notes=notes,
            operand_index=index,
            visit=partial(visit, index) if visit is not None else None,
            logical_root=None
            if original is None
            else original.dotted or original.virtual,
            stack=stack,
            paged=paged,
        )
        try:
            async for hit in walked:
                yield replace(hit, mapped=True) if f.mmap else hit
                if p.virtual in stopped:
                    break
        except SearchIndexError as exc:
            warnings.append(f"rg: {folder_name(p)}: {exc}")
        finally:
            await close_quietly(walked)


async def _looked_up(
    p: PathSpec,
    st: Callable[[str], Awaitable[FileStat]],
    rd: Callable[[str], Awaitable[list[str]]],
    warnings: list[str],
    several: bool,
) -> tuple[FileStat | None, bool] | None:
    """An operand's stat and whether the walk enters it, or None for one
    that is not there, reported in the warnings.

    Args:
        p (PathSpec): the operand.
        st (Callable): the wrapped stat.
        rd (Callable): the wrapped readdir.
        warnings (list[str]): collects what could not be read.
        several (bool): ripgrep's parallel walker words the report.
    """
    if is_stdin(p):
        return None, False
    if p.walk_error is not None:
        warnings.append(walk_error_line(p.raw_path, walk_refusal(p), several))
        return None
    try:
        s = await st(p.virtual)
    except WALK_ERRORS as exc:
        if is_confirmed_missing(exc, p):
            warnings.append(walk_error_line(p.raw_path, exc, several))
            return None
        try:
            # A directory that exists only because mounts sit under it
            # answers readdir but not stat.
            await rd(p.virtual)
        except WALK_ERRORS:
            warnings.append(walk_error_line(p.raw_path, exc, several))
            return None
        return None, True
    return s, s.type == FileType.DIRECTORY


async def _list_files(
    found: AsyncIterator[Haystack],
    f: RgFlags,
    warnings: list[str],
    io: IOResult,
    notes: list[str],
) -> AsyncIterator[bytes]:
    """--files: every path the search would read, and nothing searched.

    Args:
        found (AsyncIterator[Haystack]): the haystacks.
        f (RgFlags): the parsed flags.
        warnings (list[str]): what could not be read.
        io (IOResult): receives the exit status and the warnings, however
            the output ends.
        notes (list[str]): the ignore files' word, printed ahead of the
            warnings with the exit status untouched.
    """
    term = b"\0" if f.null else b"\n"
    selected = False
    say = _speaker(f, notes, warnings, io)
    try:
        async for h in found:
            say()
            selected = True
            if f.quiet:
                break
            yield encode_text(printed_path(h.shown, f)) + term
    finally:
        await close_quietly(found)
        io.exit_code = exit_code_for(selected, bool(warnings), f.quiet)
        say()


async def preprocessed(
    command: str, path: str, name: str, data: bytes, shell: ShellFn | None
) -> tuple[bytes, str | None]:
    """What --pre's command prints for one file, or ripgrep's report of
    why it failed: it runs ``COMMAND PATH`` with the file's contents on
    stdin, here as a line in the session.

    Args:
        command (str): the --pre command.
        path (str): the file as the line named it.
        name (str): the file as rg prints it.
        data (bytes): the file's contents.
        shell (ShellFn | None): runs a line in the session.
    """
    shown = " ".join(f'"{word}"' for word in (command, path))
    head = f"rg: {name}: preprocessor command"
    io = await shell(shell_join([command, path]), data) if shell else None
    if io is None or io.exit_code == NOT_FOUND_STATUS:
        return b"", (
            f"{head} could not start: '{shown}': No such file or directory "
            "(os error 2)"
        )
    if io.exit_code != 0:
        err = decode_text(await materialize(io.stderr)) if io.stderr else ""
        body = (
            f"\n{ERROR_RULE}\n{err}{ERROR_RULE}"
            if err
            else "<stderr is empty>"
        )
        return b"", f"{head} failed: '{shown}': {body}"
    return (await materialize(io.stdout) if io.stdout else b""), None


def _stops_at_match(f: RgFlags) -> bool:
    """Whether the first match ends the search, whatever is left to read.

    Args:
        f (RgFlags): the parsed flags.
    """
    return f.quiet and not (f.stats or f.json)


def _read_whole(h: Haystack) -> tuple[PathSpec, FileStat | None] | None:
    """The file a haystack reads whole, None for stdin, and for a link's
    target, which is read through the dispatcher, past the index.

    Args:
        h (Haystack): what the walk found.
    """
    if h.resolver is not None or (h.spec is not None and is_stdin(h.spec)):
        return None
    return h.spec or to_pathspec(h.virtual), h.stat


async def _search_all(
    found: AsyncIterator[Haystack],
    paths: list[PathSpec],
    pat: RgProgram,
    f: RgFlags,
    operand_stream: Callable[[PathSpec], AsyncIterator[bytes]],
    warnings: list[str],
    implicit: bool,
    cwd: str,
    io: RgResult,
    stopped: set[str],
    stdin: Origin,
    shell: ShellFn | None = None,
    notes: Sequence[str] = (),
    holds_files: Callable[[], Awaitable[bool]] | None = None,
    named: bool = True,
) -> AsyncGenerator[bytes, None]:
    """Search every haystack in order and put the output together.

    ripgrep labels every line when the line named more than one path or
    walked a directory; -H forces the label and -I drops it. Between one
    file's context and the next file's goes the context separator, and
    under --heading a blank line goes between files instead.

    Args:
        found (AsyncIterator[Haystack]): the haystacks, closed with the
            output.
        paths (list[PathSpec]): the operands.
        pat (RgProgram): the compiled pattern.
        f (RgFlags): the parsed flags.
        operand_stream (Callable): each file's reader, stdin's for `-`.
        warnings (list[str]): collects what could not be read.
        implicit (bool): the line named no path, so ripgrep reports a
            search that found nothing to search.
        cwd (str): the session's working directory, which --pre-glob's
            globs are rooted at.
        io (RgResult): receives the exit status and the warnings, however
            the output ends.
        stopped (set[str]): collects each directory whose walk a read
            stopped at its mount's ``walk_limit``.
        stdin (Origin): what stdin is.
        shell (ShellFn | None): runs --pre's command in the session.
        notes (Sequence[str]): the ignore files' word, printed ahead of
            the warnings with the exit status untouched.
        holds_files (Callable | None): whether the walk has a file to
            search after all, when ``found`` gave none.
        named (bool): the line named the operands, and no wider walk found
            them.
    """
    multi = len(paths) > 1
    lone = not multi
    pre_globs = Overrides(f.pre_globs, (), False)
    # Only end-of-file results must be withheld if decompression fails.
    defer_summary = f.count_only or f.count_matches or f.files_without_match
    progressive = not (f.stats or f.json or (f.search_zip and defer_summary))
    printed = selected = skipped = before = cut = False
    searched = 0
    records = f.json
    totals = Totals()
    started = time.perf_counter()
    say = _speaker(f, notes, warnings, io)
    try:
        async for h in found:
            say()
            searched += 1
            before = selected
            walked = h.spec is None
            lone = lone and not walked
            name = printed_path(h.shown, f)
            label = (
                name
                if not f.no_filename
                and (walked or multi or f.with_filename or f.vimgrep)
                else None
            )
            tally = Tally()
            began = time.perf_counter()
            chunks: list[bytes] = []
            file_printed = False
            damaged = False
            faults: list[GzipDataError] = []
            from_stdin = h.spec is not None and is_stdin(h.spec)
            size = None if from_stdin or h.stat is None else h.stat.size
            origin: Origin = (
                stdin if from_stdin else "mapped" if h.mapped else "file"
            )
            try:
                source = (
                    h.resolver.read(h.logical or h.virtual)
                    if h.resolver is not None
                    else operand_stream(
                        to_pathspec(h.virtual) if h.spec is None else h.spec
                    )
                )
                if (
                    f.pre is not None
                    and not from_stdin
                    and pre_globs.verdict(walk_candidate(h.shown, cwd), False)
                    is not Verdict.IGNORE
                ):
                    text, refusal = await preprocessed(
                        f.pre, h.shown, name, await materialize(source), shell
                    )
                    if refusal is not None:
                        warnings.append(refusal)
                        continue
                    source = yield_bytes(text)
                    size = len(text)
                    origin = "file"
                elif f.search_zip and not from_stdin:
                    codec = SEARCH_CODECS.get(h.virtual.rsplit(".", 1)[-1])
                    if codec:
                        source = _up_to_damage(
                            decode_stream(source, codec), faults
                        )
                        size = None
                        origin = "file"
                matches = stream_haystack(
                    source,
                    pat,
                    f,
                    name,
                    label,
                    tally,
                    named and not walked,
                    origin,
                    size,
                )
                try:
                    async for c in matches:
                        if not progressive:
                            chunks.append(c)
                            continue
                        if not file_printed:
                            if not printed:
                                io.opened = _opens(f, tally.binary)
                            if lead := b"".join(
                                _lead(f, label, printed, tally.binary, pat)
                            ):
                                yield lead
                            file_printed = printed = True
                        selected = selected or tally.selected
                        yield c
                finally:
                    await close_quietly(matches)
                if faults:
                    raise faults[0]
            except WalkLimitError as exc:
                if exc.directory.virtual not in stopped:
                    stopped.add(exc.directory.virtual)
                    if not exc.already_reported:
                        warnings.append(f"rg: {exc}")
                continue
            except FS_ERRORS as exc:
                # ripgrep reports the failed input and keeps searching the
                # rest.
                warnings.append(open_error_line(h.shown, exc))
                continue
            except GzipDataError as exc:
                reason = exc.render(name).lstrip().replace(f"({name})", name)
                warnings.append(
                    f"rg: {name}: \n{ERROR_RULE}\n{reason}{ERROR_RULE}"
                )
                damaged = True
                if defer_summary:
                    chunks.clear()
            if tally.error is not None:
                warnings.append(f"rg: {name}: {tally.error}")
                damaged = True
            elapsed = time.perf_counter() - began
            selected = selected or tally.selected
            skipped = skipped or tally.skipped
            if records:
                if chunks:
                    begin = format_output(
                        pat, {"kind": "begin", "name": byte_view(name)}
                    )
                    sent = len(begin) + sum(len(c) for c in chunks)
                    yield begin
                    for chunk in chunks:
                        yield chunk
                    if not damaged:
                        totals.add(tally, sent, elapsed)
                        yield format_output(
                            pat,
                            {
                                "kind": "end",
                                "name": byte_view(name),
                                "nul": tally.nul,
                                "selected": tally.selected,
                                "matches": tally.matches,
                                "matched_lines": tally.matched_lines,
                                "searched": tally.searched,
                                "printed": sent,
                                "elapsed": elapsed,
                            },
                        )
                elif f.quiet and not damaged:
                    totals.add(tally, 0, elapsed)
            elif chunks:
                if not printed:
                    io.opened = _opens(f, tally.binary)
                    io.damaged = damaged
                gap, heading = _lead(f, label, printed, tally.binary, pat)
                # -c and -l counts and names are not what --stats counts,
                # nor a separator the parallel searcher writes.
                sent = (
                    len(heading)
                    + (0 if runs_parallel(f) else len(gap))
                    + (
                        0
                        if f.count_only
                        or f.count_matches
                        or f.files_only
                        or f.files_without_match
                        else sum(len(c) for c in chunks)
                    )
                )
                if gap + heading:
                    yield gap + heading
                for chunk in chunks:
                    yield chunk
                printed = True
                if not damaged:
                    totals.add(tally, sent, elapsed)
            elif not damaged:
                totals.add(tally, 0, elapsed)
            # --stats and --json count every file, -q or not (14.1.1).
            if tally.selected and _stops_at_match(f):
                break
        if implicit and searched == 0 and holds_files is not None:
            implicit = not await holds_files()
        before = selected
        # The totals come after all there is to say.
        say()
        if implicit and searched == 0 and not f.no_messages:
            io.add_stderr(format_records([NOTHING_SEARCHED]))
        io.footed = records or f.stats
        if records:
            yield format_output(
                pat,
                {
                    "kind": "summary",
                    "totals": totals_config(totals),
                    "total": time.perf_counter() - started,
                },
            )
        elif f.stats:
            # ripgrep's parallel searcher sets its totals off as it does a
            # file's output; one thread, as for a lone file, does not.
            apart = printed and runs_parallel(f) and not lone
            yield (between_files(f) if apart else b"") + format_output(
                pat,
                {
                    "kind": "stats",
                    "totals": totals_config(totals),
                    "total": time.perf_counter() - started,
                },
            )
    except PipeClosed:
        # ripgrep stops at the write a closed pipe refuses. One thread
        # counts the file it was writing for nothing; the parallel searcher
        # has counted a file's match before it prints it (14.1.1).
        cut = not (runs_parallel(f) and not lone)
    finally:
        await close_quietly(found)
        if f.files_without_match and not f.quiet:
            # ripgrep's status under --files-without-match follows the
            # listing, not the matching: 0 when a file was listed, 1 when
            # every file matched (14.1.1; GNU grep keeps the match
            # status). A walked binary file it skipped counts as one
            # without a match, though no listing names it.
            selected = before = printed or skipped
        failed = bool(warnings or stopped)
        code = exit_code_for(before if cut else selected, failed, f.quiet)
        limit_code = exit_code_for(selected, failed, f.quiet)
        say()
        if implicit and searched == 0:
            # An error whatever --no-messages says, which only silences it.
            code = limit_code = 2
        io.searched_files = searched > 0 or holds_files is not None
        io.exit_code = code
        io.limit_exit_code = limit_code


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """An rg line reads below every path it names, and walks into the
    mounts below them unless it lists its types (``--type-list``, which
    reads no path) or keeps to one filesystem.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    walks = not (
        run_mode(fl) == "type_list"
        or _last(fl, "one_file_system", "no_one_file_system")
        == "one_file_system"
    )
    return LineFacts(
        walks=walks,
        walks_links=walks and _last(fl, "follow", "no_follow") == "follow",
        reads_subtree=True,
    )


__all__ = ["facts", "rg_generic"]


def label_flags(flags: Mapping[str, FlagValue]) -> dict[str, FlagValue]:
    """The flags with -H added, unless -I is the line's last word on it.

    Args:
        flags (Mapping[str, FlagValue]): the raw flag kwargs.
    """
    labelled_flags = FlagBag(flags)
    if filename_flag(FlagView(flags, spec=SPECS["rg"])) != "no_filename":
        labelled_flags["with_filename"] = True
    return labelled_flags
