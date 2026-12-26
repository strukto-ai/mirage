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

import asyncio
import logging
import posixpath
import re
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Sequence,
)
from dataclasses import dataclass
from functools import partial
from typing import NamedTuple, cast

from mirage.accessor.base import NOOPAccessor
from mirage.commands.builtin.errors import GlobError
from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.generic_bind.search import ruled_out
from mirage.commands.builtin.grep_pushdown import search_terms
from mirage.commands.builtin.rg_glob import (
    IgnoreSources,
    Overrides,
    Verdict,
    walk_candidate,
)
from mirage.commands.builtin.rg_scan import (
    IgnoreReader,
    dir_rules,
    os_error_text,
    root_stack,
)
from mirage.commands.builtin.types import SearchTerms
from mirage.commands.builtin.utils.links import (
    dispatch_of,
    link_location,
    link_view,
    mount_view,
)
from mirage.commands.builtin.utils.tree import before_full_walk
from mirage.commands.cli.builtin.ast_grep.config import AstGrepConfig
from mirage.commands.cli.builtin.ast_grep.engine import (
    EngineError,
    Reply,
    process,
)
from mirage.commands.cli.constants import CLAP_VERSION_OPTION
from mirage.commands.cli.refusal import clap_conflict, clap_missing
from mirage.commands.cli.types import (
    CLI,
    CLIHandler,
    DefaultCommandRoot,
    GroupedCommand,
)
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec import flag_kwarg_name
from mirage.commands.spec.compile import argument_dest, compile_spec
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import (
    Argument,
    CommandSpec,
    FlagValue,
    UsageStyle,
)
from mirage.context.session_context import current_caller
from mirage.errors.classify import classify
from mirage.errors.constants import FS_ERRORS
from mirage.errors.posix import posix_errno, posix_phrase
from mirage.io.cooperative import read_prefix
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import check_memory, memory_room
from mirage.io.types import ByteSource, IOResult
from mirage.shell.bytes import encode_text
from mirage.types import FileType, JsonValue, PathSpec
from mirage.view.types import MountView
from mirage.workspace.files import Files
from mirage.workspace.planner.walk import (
    WalkBudget,
    WalkCall,
    dispatched_read_tree,
    tree_walk,
)

logger = logging.getLogger(__name__)

LANGUAGES = {
    "go": "Go",
    "golang": "Go",
    "java": "Java",
    "javascript": "JavaScript",
    "js": "JavaScript",
    "jsx": "JavaScript",
    "markdown": "Markdown",
    "md": "Markdown",
    "py": "Python",
    "python": "Python",
    "rs": "Rust",
    "rust": "Rust",
    "ts": "TypeScript",
    "typescript": "TypeScript",
    "tsx": "Tsx",
}
EXTENSIONS = {
    ".go": "Go",
    ".java": "Java",
    ".js": "JavaScript",
    ".jsx": "JavaScript",
    ".mjs": "JavaScript",
    ".cjs": "JavaScript",
    ".markdown": "Markdown",
    ".md": "Markdown",
    ".py": "Python",
    ".py3": "Python",
    ".pyi": "Python",
    ".bzl": "Python",
    ".bazel": "Python",
    ".rs": "Rust",
    ".ts": "TypeScript",
    ".mts": "TypeScript",
    ".cts": "TypeScript",
    ".tsx": "Tsx",
}
# Languages ast-grep outlines that this build has no grammar for.
UNBUNDLED_EXTENSIONS = frozenset(
    {
        "c",
        "h",
        "cc",
        "hpp",
        "cpp",
        "c++",
        "hh",
        "cxx",
        "cu",
        "ino",
        "cs",
        "kt",
        "ktm",
        "kts",
        "php",
        "rb",
        "rbw",
        "gemspec",
        "swift",
    }
)
# Languages ast-grep parses and ships no outline rules for: a file of one
# named on the line is outlined as nothing found, a grammar or not.
UNOUTLINED_EXTENSIONS = frozenset(
    {
        "bash",
        "bats",
        "cgi",
        "command",
        "env",
        "fcgi",
        "ksh",
        "sh",
        "tmux",
        "tool",
        "zsh",
        "css",
        "scss",
        "dart",
        "ex",
        "exs",
        "hs",
        "hcl",
        "nomad",
        "tf",
        "tfvars",
        "workflow",
        "html",
        "htm",
        "xhtml",
        "json",
        "lua",
        "nix",
        "scala",
        "sc",
        "sbt",
        "sol",
        "yaml",
        "yml",
        "zig",
    }
)
# The names, matched without case, of the languages ast-grep 0.51.3 knows
# that this build has no grammar for.
UNBUNDLED_LANGUAGES = frozenset(
    {
        "bash",
        "c",
        "cc",
        "c++",
        "cpp",
        "cxx",
        "cs",
        "csharp",
        "css",
        "dart",
        "ex",
        "elixir",
        "hs",
        "haskell",
        "hcl",
        "html",
        "json",
        "kotlin",
        "kt",
        "lua",
        "markdown",
        "md",
        "nix",
        "php",
        "rb",
        "ruby",
        "scala",
        "sol",
        "solidity",
        "swift",
        "yaml",
        "yml",
        "zig",
    }
)
_CURRENT_DIR = re.compile(r"^(?:\./)+")
# A fixed token a mount's search is asked for: printable ASCII on one line.
_PLAIN = re.compile(r"[\x20-\x7e]+")
SITE = "https://ast-grep.github.io"
# How Rust's read_to_string words source that is not UTF-8.
_UNREADABLE = "stream did not contain valid UTF-8"
STRICTNESS = ("cst", "smart", "ast", "relaxed", "signature", "template")
# The option pairs ast-grep 0.51.3's clap grammar refuses together, and the
# options one option requires, per verb.
CONFLICTS = {
    "run": (
        ("--pattern", "--kind"),
        ("--selector", "--kind"),
        ("--strictness", "--kind"),
        ("--files-with-matches", "--update-all"),
    ),
    "scan": (("--rule", "--inline-rules"),),
}
REQUIRES = {
    "run": (
        ("--selector", "--pattern"),
        ("--strictness", "--pattern"),
        ("--debug-query", "--lang"),
    ),
}
REQUIRED_IF = {
    "run": (("--update-all", "--rewrite"),),
    "outline": (("--stdin", "--lang"),),
}


class _ErrorContext(NamedTuple):
    """One of ast-grep's error contexts: what its block says and the exit
    code it ends the run with.

    Args:
        title (str): the line after ``Error:``; ``{}`` takes a file.
        help (str): the line after ``Help:``.
        link (str | None): the page under the docs site after ``See
            also:``.
        code (int): the exit code; 0 for a warning.
    """

    title: str
    help: str
    link: str | None
    code: int


# ast-grep 0.51.3's own words for each error the CLI answers with
# (utils/error_context.rs).
PROJECT_NOT_EXIST = _ErrorContext(
    "No ast-grep project configuration is found.",
    "You need to create an ast-grep project for this command. "
    "Try `ast-grep new` to create one.",
    "/guide/scan-project.html",
    3,
)
LANGUAGE_NOT_SPECIFIED = _ErrorContext(
    "Language must be specified for code from StdIn.",
    "Please use `--lang` to specify the code language.",
    "/guide/tooling-overview.html#parse-code-from-stdin",
    3,
)
RULE_NOT_SPECIFIED = _ErrorContext(
    "Only one rule can scan code from StdIn.",
    "Please use `--rule path/to/rule.yml` to choose the rule.",
    "/guide/tooling-overview.html#parse-code-from-stdin",
    3,
)
READ_CONFIGURATION = _ErrorContext(
    "Cannot read configuration.",
    "Please add an sgconfig.yml configuration file in the project root "
    "to run the scan command.",
    "/guide/rule-config.html",
    6,
)
PARSE_CONFIGURATION = _ErrorContext(
    "Cannot parse configuration",
    "The sgconfig.yml is not a valid configuration file. "
    "Please refer to doc and fix the error.",
    "/reference/sgconfig.html",
    8,
)
READ_RULE = _ErrorContext(
    "Cannot read rule {}",
    "The rule file either does not exist or cannot be opened.",
    "/guide/rule-config.html",
    6,
)
PARSE_RULE = _ErrorContext(
    "Cannot parse rule {}",
    "The file is not a valid ast-grep rule. "
    "Please refer to doc and fix the error.",
    "/guide/rule-config.html",
    8,
)
PARSE_PATTERN = _ErrorContext(
    "Cannot parse query as a valid pattern.",
    "The pattern either fails to parse or contains error. "
    "Please refer to pattern syntax guide.",
    "/guide/pattern-syntax.html",
    8,
)
PARSE_SELECTOR = _ErrorContext(
    "Cannot parse kind as a valid selector.",
    "Please refer to ast-grep's ESQuery selector guide.",
    "/reference/rule/esquery.html",
    8,
)
WALK_RULE_DIR = _ErrorContext(
    "Cannot read rule directory {}",
    "The rule directory cannot be read or traversed",
    None,
    6,
)
DUPLICATE_RULE_ID = _ErrorContext(
    "Duplicate rule id `{}` is found",
    "Multiple rule files have the same id. "
    "Please add a unique `id` field to each rule.",
    "/guide/rule-config.html",
    8,
)
GLOB_PATTERN = _ErrorContext(
    "Cannot parse glob pattern in config",
    "The pattern in files/ignore is not a valid glob. "
    "Please refer to doc and fix the error.",
    "/guide/rule-config.html",
    9,
)
BUILD_GLOBS = _ErrorContext(
    "Cannot build glob from CLI flag",
    "The patterns in --globs is invalid. "
    "Please refer to doc and fix the error.",
    "/reference/cli.html",
    9,
)
PATTERN_HAS_ERROR = _ErrorContext(
    "Pattern contains an ERROR node and may cause unexpected results.",
    "ast-grep parsed the pattern but it matched nothing in this run. "
    "Try using playground to refine the pattern.",
    "/playground.html",
    0,
)


def _block(
    context: _ErrorContext, *names: str, causes: Sequence[str] = ()
) -> str:
    """ast-grep's block for an error context: the notice, the help, the
    docs page, then each error it was caused by. A warning's notice is
    ``Warning:``.

    Args:
        context (_ErrorContext): the error.
        names (str): what its title names, a file.
        causes (Sequence[str]): the errors it was caused by, outermost
            first.
    """
    notice, sign = ("Warning:", "⚠") if context.code == 0 else ("Error:", "✖")
    text = f"{notice} {context.title.format(*names)}\nHelp: {context.help}\n"
    if context.link is not None:
        text += f"See also: {SITE}{context.link}\n"
    if causes:
        text += f"\n{sign} Caused by\n" + "".join(f"╰▻ {c}\n" for c in causes)
    return text


def _refusal(
    context: _ErrorContext, *names: str, causes: Sequence[str] = ()
) -> UsageError:
    """The error that ends a run with an ast-grep block on stderr: the
    block, then the blank line its printer ends with.

    Args:
        context (_ErrorContext): the error.
        names (str): what its title names.
        causes (Sequence[str]): the errors it was caused by.
    """
    return UsageError(_block(context, *names, causes=causes), context.code)


def _os_error(exc: BaseException) -> str:
    """A failed read as Rust words an ``io::Error``: the phrase, then the
    errno.

    Args:
        exc (BaseException): the failure.
    """
    condition = classify(exc)
    if condition is None:
        return str(exc)
    return f"{posix_phrase(condition)} (os error {posix_errno(condition)})"


def _extension(path: str) -> str:
    return posixpath.splitext(path)[1][1:]


# The CLI accepts case and separator variants. The engine's SymbolType
# expects the canonical JSON spelling.
OUTLINE_TYPES = {
    name.lower(): name
    for name in (
        "file module namespace package class method property field constructor "
        "enum interface function variable constant string number boolean array "
        "object key null enumMember struct event operator typeParameter"
    ).split()
}


def _outline_symbols(value: str | None) -> str | None:
    if value is None:
        return None
    types = []
    for part in value.split(","):
        name = part.strip()
        key = name.lower().replace("-", "").replace("_", "")
        if key not in OUTLINE_TYPES:
            raise UsageError(f"Error: Unknown outline symbol type `{name}`", 1)
        types.append(OUTLINE_TYPES[key])
    return ",".join(types)


def _debug_format(value: FlagValue | None) -> str | None:
    """The format --debug-query names; the bare option is clap's default.

    Args:
        value (FlagValue | None): the raw value, True when bare.
    """
    if value is True:
        return "pattern"
    return value if isinstance(value, str) and value else None


GLOBS = Argument(
    "--globs",
    action="append",
    metavar="GLOBS",
    help="Include or exclude matching paths",
)
PATHS = Argument(
    "paths",
    nargs="*",
    type="path",
    metavar="PATHS",
    help="Files or directories in the workspace",
)
LANG = Argument(
    "-l",
    "--lang",
    metavar="LANG",
    help="Go, Java, JavaScript, Markdown, Python, Rust, TypeScript or TSX",
)
CONFIG = Argument(
    "-c",
    "--config",
    type="path",
    metavar="CONFIG_FILE",
    help="Workspace project configuration",
)
DEBUG_FORMATS = ("pattern", "ast", "cst", "sexp")
STDIN = Argument(
    "--stdin", action="store_true", help="Read source from standard input"
)
NO_IGNORE = Argument(
    "--no-ignore",
    action="append",
    metavar="FILE_TYPE",
    choices=("hidden", "dot", "exclude", "global", "parent", "vcs"),
    help="Ignore files or hidden entries not to respect",
)
UPDATE = Argument(
    "-U", "--update-all", action="store_true", help="Apply rewrites"
)
# The groups clap's derive makes of ast-grep's flattened input and output
# arguments, members in its order; one this grammar leaves out is named as
# clap prints it.
INPUT_GROUP = (
    "paths",
    "--follow",
    "--no-ignore",
    "--stdin",
    "--globs",
    "--threads <NUM>",
)
OUTPUT_GROUP = (
    "--interactive",
    "--update-all",
    "--files-with-matches",
    "--json[=<STYLE>]",
    "--color <WHEN>",
    "--inspect <GRANULARITY>",
)


class _FilesReader:
    """How an ast-grep walk reads ignore files, each bounded by the
    command's memory.

    Args:
        vfs (Files): the session's files.
        max_memory (int): the most bytes one read may hold.
    """

    def __init__(self, vfs: Files, max_memory: int) -> None:
        self._vfs = vfs
        self._max_memory = max_memory

    def scope_root(self, path: str) -> str:
        """The root of the mount serving the starting directory.

        Args:
            path (str): the starting directory's virtual path.
        """
        return self._vfs.mount_of(path) or "/"

    def walk_root(self, path: str) -> str:
        """The starting directory itself: every walk starts its own.

        Args:
            path (str): the starting directory's virtual path.
        """
        return path

    async def read(self, path: str) -> bytes | None:
        """A file's bytes, None when no file stands there or it cannot
        be read: ast-grep's walker goes on past an ignore file it cannot
        read.

        Args:
            path (str): the file's virtual path.
        """
        file = PathSpec.from_str_path(path)
        try:
            if not await self._vfs.is_file(file):
                return None
            return await _read(self._vfs, file, self._max_memory)
        except FS_ERRORS as exc:
            logger.debug("ast-grep: cannot read %s: %s", path, exc)
            return None

    async def names(self, dir_: str) -> frozenset[str] | None:
        """A directory's entry names, None when it cannot be listed.

        Args:
            dir_ (str): the directory's virtual path.
        """
        try:
            entries, _ = await self._vfs.dispatch(
                "readdir", PathSpec.from_str_path(dir_)
            )
        except FS_ERRORS as exc:
            logger.debug("ast-grep: cannot list %s: %s", dir_, exc)
            return None
        return frozenset(
            posixpath.basename(entry.rstrip("/") or entry) for entry in entries
        )


@dataclass(frozen=True)
class _Walk:
    """Which ignore files a walk reads and whether it walks hidden
    entries: ast-grep's defaults with every ``--no-ignore`` value applied.
    ``global`` names git's own config, which no workspace has.

    Args:
        sources (IgnoreSources): the ignore files read.
        hidden (bool): hidden entries are walked.
        reader (IgnoreReader): how the ignore files are read.
        readdir (WalkCall): the walk's listing, answered from one read of
            a subtree where its mount gives one.
        lstat (WalkCall): the walk's look at an entry without following a
            link, answered the same way.
    """

    sources: IgnoreSources
    hidden: bool
    reader: IgnoreReader
    readdir: WalkCall
    lstat: WalkCall


def _walk_of(off: frozenset[str], vfs: Files, max_memory: int) -> _Walk:
    vcs = "vcs" not in off
    links = link_view(vfs)

    async def listed(path: PathSpec, *, limit: int | None = None) -> list[str]:
        children, _ = await vfs.dispatch(
            "readdir", path, **({"limit": limit} if limit is not None else {})
        )
        return cast(list[str], children)

    readdir, lstat = tree_walk(
        dispatched_read_tree(
            vfs.dispatch,
            mount_view(vfs),
            None if links is None else partial(link_location, links),
            True,
        ),
        listed,
        partial(vfs.stat, nofollow=True),
    )
    return _Walk(
        IgnoreSources(
            vcs=vcs,
            exclude=vcs and "exclude" not in off,
            dot="dot" not in off,
            custom=None,
            parents="parent" not in off,
            require_git=True,
            bom=True,
            parents_by_name=False,
        ),
        "hidden" in off,
        _FilesReader(vfs, max_memory),
        readdir,
        lstat,
    )


async def _files(
    vfs: Files,
    root: PathSpec,
    shown: str,
    budget: WalkBudget,
    cwd: PathSpec,
    globs: Overrides,
    walk: _Walk,
    report: Callable[[str], None] | None = None,
) -> AsyncIterator[tuple[PathSpec, str]]:
    """Yield the files under ``root`` the walk keeps, with their shown path.

    Args:
        vfs (Files): the session's files.
        root (PathSpec): where the walk starts.
        shown (str): how ``root`` is printed.
        budget (WalkBudget): the walk's entry and mount limits.
        cwd (PathSpec): the directory globs are relative to.
        globs (Overrides): the ``--globs`` overrides.
        walk (_Walk): the ignore sources and how entries are read.
        report (Callable[[str], None] | None): takes a root gone when
            the walk starts and a directory that cannot be listed, as
            ast-grep's walker goes on past both, and an entry gone since
            its listing is skipped; None raises.
    """
    try:
        top = await vfs.stat(root)
    except FS_ERRORS as exc:
        if report is None:
            raise
        report(f"ERROR: {shown}: {os_error_text(exc)}\n")
        return
    if top.type == FileType.FILE:
        yield root, shown
        return
    pending = [
        (
            root,
            shown,
            await root_stack(root.virtual, walk.sources, walk.reader),
        )
    ]
    while pending:
        path, display, stack = pending.pop()
        try:
            stat = top if path == root else await walk.lstat(path)
        except FS_ERRORS as exc:
            if report is None:
                raise
            logger.debug("ast-grep: %s is gone: %s", path.virtual, exc)
            continue
        is_dir = stat.type == FileType.DIRECTORY
        if path != root:
            verdict = globs.verdict(
                walk_candidate(display, cwd.virtual), is_dir
            )
            if verdict == Verdict.NONE:
                verdict = stack.verdict(path.virtual, is_dir)
            if verdict == Verdict.IGNORE or (
                verdict == Verdict.NONE
                and not walk.hidden
                and posixpath.basename(path.virtual).startswith(".")
            ):
                continue
        if stat.type == FileType.FILE:
            yield path, display
        elif is_dir and budget.opens(path.virtual):
            limit = budget.listing_limit(path.virtual)
            try:
                children = await (
                    walk.readdir(path)
                    if limit is None
                    else walk.readdir(path, limit=limit)
                )
            except FS_ERRORS as exc:
                if report is None:
                    raise
                report(f"ERROR: {display}: {os_error_text(exc)}\n")
                continue
            selected = []
            names: set[str] = set()
            for child in children:
                if not budget.spend(path.virtual):
                    break
                name = posixpath.basename(child.rstrip("/"))
                names.add(name)
                selected.append(
                    (
                        PathSpec.from_str_path(child),
                        posixpath.join(display, name),
                    )
                )
            if not budget.stopped:
                own = await dir_rules(
                    path.virtual, frozenset(names), walk.sources, walk.reader
                )
                below = stack if own is None else stack.within(own)
                pending.extend(
                    (child, shown, below)
                    for child, shown in reversed(selected)
                )
        if budget.stopped:
            raise UsageError(f"ast-grep: {budget.stopped[0]}", 1)


async def _read(
    vfs: Files,
    path: PathSpec | None,
    max_memory: int,
    stdin: ByteSource | None = None,
) -> bytes:
    room = memory_room()
    limit = min(max_memory, room if room is not None else max_memory)
    data = (
        await vfs.read(path, size=limit + 1, raw=True)
        if path is not None
        else await read_prefix(stdin or b"", limit + 1)
    )
    if len(data) > limit:
        raise MemoryExhausted()
    return data


class _Project(NamedTuple):
    """The project a line runs under.

    Args:
        config (PathSpec): its configuration file.
        rule_dirs (list[str] | None): its rule directories, None when the
            configuration asks for more than this build reads.
    """

    config: PathSpec
    rule_dirs: list[str] | None


async def _engine(
    options: dict[str, JsonValue], data: bytes, max_memory: int
) -> Reply:
    """One request of the engine, off the event loop, in the room the
    workspace's memory budget leaves.

    Args:
        options (dict[str, JsonValue]): the request.
        data (bytes): the source it reads.
        max_memory (int): the most bytes one parse may hold.
    """
    room = memory_room()
    return await asyncio.to_thread(
        process,
        options,
        data,
        room if room is not None else 2**53 - 1,
        max_memory,
    )


async def _file_text(
    vfs: Files,
    path: PathSpec,
    context: _ErrorContext,
    name: str,
    max_memory: int,
) -> str:
    """A configuration or rule file's text, refused in ast-grep's words
    when it cannot be read or is not UTF-8.

    Args:
        vfs (Files): the session's files.
        path (PathSpec): the file.
        context (_ErrorContext): the error a failed read answers with.
        name (str): what that error names.
        max_memory (int): the most bytes one read may hold.
    """
    names = (name,) if "{}" in context.title else ()
    try:
        data = await _read(vfs, path, max_memory)
    except FS_ERRORS as exc:
        raise _refusal(context, *names, causes=[_os_error(exc)]) from exc
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise _refusal(context, *names, causes=[_UNREADABLE]) from exc


async def _project(
    vfs: Files, cwd: PathSpec, config: PathSpec | None, max_memory: int
) -> _Project | None:
    """The project configuration every verb reads before it runs, as
    ast-grep does: the file ``--config`` names, else the nearest
    ``sgconfig.yml``, or ``sgconfig.yaml`` beside none, at or above the
    working directory up to its mount's root; None when there is none.
    One that cannot be read or parsed fails any verb.

    Args:
        vfs (Files): the session's files.
        cwd (PathSpec): the working directory.
        config (PathSpec | None): the file ``--config`` names.
        max_memory (int): the most bytes one read may hold.
    """
    folder = cwd
    top = vfs.mount_of(cwd) or "/"
    while config is None:
        for name in ("sgconfig.yml", "sgconfig.yaml"):
            if config is None and await vfs.exists(folder.join(name)):
                config = folder.join(name)
        if config is None and folder.virtual in ("/", top):
            return None
        folder = folder.parent
    text = await _file_text(vfs, config, READ_CONFIGURATION, "", max_memory)
    try:
        reply = await _engine({"verb": "config"}, text.encode(), max_memory)
    except EngineError as exc:
        if exc.unsupported:
            logger.debug("ast-grep: %s: %s", config.virtual, exc)
            return _Project(config, None)
        raise _refusal(PARSE_CONFIGURATION, causes=exc.lines) from exc
    return _Project(config, reply["values"])


class _ParsedRules(NamedTuple):
    """What one rule stream holds.

    Args:
        languages (list[str]): its languages, the first rule's first.
        ids (list[str]): its rules' ids, a file's stem standing in for
            each one left out.
        glob (list[str] | None): why its ``files`` or ``ignores`` globs do
            not build, the error then its causes; None when they do.
    """

    languages: list[str]
    ids: list[str]
    glob: list[str] | None


async def _parse_rules(
    text: str, name: str, stem: str | None, max_memory: int
) -> _ParsedRules:
    """Parse a rule stream, refused in ast-grep's words when a rule does
    not parse.

    Args:
        text (str): the rules.
        name (str): what a refusal names: the file, or ``INLINE_RULES``.
        stem (str | None): the file's stem, the id of a rule without one;
            None for inline rules, which keep theirs empty.
        max_memory (int): the most bytes one parse may hold.
    """
    try:
        reply = await _engine(
            {"verb": "rules", "id": stem}, text.encode(), max_memory
        )
    except EngineError as exc:
        if exc.unsupported:
            raise UsageError(f"ast-grep: {exc}") from exc
        raise _refusal(PARSE_RULE, name, causes=exc.lines) from exc
    return _ParsedRules(reply["values"], reply["ids"], reply["glob"])


def _stem(path: PathSpec) -> str:
    name = posixpath.basename(path.virtual)
    before, dot, _ = name.rpartition(".")
    return before if dot and before else name


async def _rules(
    fl: FlagView,
    vfs: Files,
    cwd: PathSpec,
    mounts: MountView | None,
    ctx: Context,
    max_memory: int,
    project: _Project | None,
    stdin: bool,
) -> tuple[list[JsonValue], PathSpec, list[str]]:
    """The rule streams a scan applies, each with the id a rule in it
    without one takes, where their file paths are relative to, and their
    languages: ``--inline-rules``, ``--rule``, else the project's rule
    directories, which standard input cannot scan with. As ast-grep
    loads them, every rule parses before a duplicate id among a project's
    rules is refused, and that before a ``files`` or ``ignores`` glob that
    does not build, which a scan of standard input never builds.

    Args:
        fl (FlagView): the line's flags.
        vfs (Files): the session's files.
        cwd (PathSpec): the working directory.
        mounts (MountView | None): the mounts a rule walk may cross.
        ctx (Context): the command's context.
        max_memory (int): the most bytes one read may hold.
        project (_Project | None): the project the line runs under.
        stdin (bool): whether the scan reads standard input.
    """
    rule, inline = fl.as_path("rule"), fl.as_str("inline_rules")
    sources: list[JsonValue] = []
    parsed: list[_ParsedRules] = []
    base = cwd
    if inline is not None:
        parsed.append(
            await _parse_rules(inline, "INLINE_RULES", None, max_memory)
        )
        sources.append({"yaml": inline, "id": None})
    elif rule is not None:
        name = rule.raw_path or rule.virtual
        text = await _file_text(vfs, rule, READ_RULE, name, max_memory)
        parsed.append(await _parse_rules(text, name, _stem(rule), max_memory))
        sources.append({"yaml": text, "id": _stem(rule)})
        base = rule.parent
    elif stdin:
        raise _refusal(RULE_NOT_SPECIFIED)
    elif project is None:
        raise _refusal(PROJECT_NOT_EXIST)
    elif project.rule_dirs is None:
        raise UsageError("ast-grep: this build supports project ruleDirs only")
    else:
        base = project.config.parent
        held = 0
        for folder in project.rule_dirs:
            root = base.join(folder)
            try:
                await vfs.stat(root)
            except FS_ERRORS as exc:
                where = root.virtual
                raise _refusal(
                    WALK_RULE_DIR,
                    where,
                    causes=[
                        f"{where}: IO error for operation on {where}: "
                        f"{_os_error(exc)}"
                    ],
                ) from exc
            await before_full_walk(dispatch_of(ctx), root, "ast-grep")
            async for path, _ in _files(
                vfs,
                root,
                root.virtual,
                WalkBudget(root, mounts),
                cwd,
                Overrides([], [], False),
                _walk_of(frozenset({"parent"}), vfs, max_memory),
            ):
                # A rule directory that is a file is read as one whatever
                # it is named, as ast-grep's walk yields its own root.
                if path.virtual != root.virtual and not path.virtual.endswith(
                    (".yaml", ".yml")
                ):
                    continue
                text = await _file_text(
                    vfs, path, READ_RULE, path.virtual, max_memory
                )
                held += len(text.encode())
                if held > max_memory:
                    raise MemoryExhausted()
                check_memory(held)
                parsed.append(
                    await _parse_rules(
                        text, path.virtual, _stem(path), max_memory
                    )
                )
                sources.append({"yaml": text, "id": _stem(path)})
        seen: set[str] = set()
        for rule_id in (i for rules in parsed for i in rules.ids if i):
            if rule_id in seen:
                raise _refusal(DUPLICATE_RULE_ID, rule_id)
            seen.add(rule_id)
    languages: list[str] = []
    for rules in parsed:
        if rules.glob is not None and not stdin:
            raise _refusal(GLOB_PATTERN, causes=rules.glob)
        for language in rules.languages:
            if language not in languages:
                languages.append(language)
    return sources, base, languages


async def _check_matcher(language: str, fl: FlagView, max_memory: int) -> bool:
    """Build a run's matcher once, for a run whose language is given,
    refusing a bad one in ast-grep's words before any file is read;
    whether the pattern holds an ERROR node.

    Args:
        language (str): the run's language.
        fl (FlagView): the line's flags.
        max_memory (int): the most bytes one parse may hold.
    """
    try:
        reply = await _engine(
            {
                "verb": "check",
                "language": language,
                "pattern": fl.as_str("pattern"),
                "selector": fl.as_str("selector"),
                "strictness": fl.as_str("strictness"),
                "kind": fl.as_str("kind"),
            },
            b"",
            max_memory,
        )
    except EngineError as exc:
        if exc.part is None:
            raise UsageError(f"ast-grep: {exc}") from exc
        context = PARSE_SELECTOR if exc.part == "selector" else PARSE_PATTERN
        raise _refusal(context, causes=exc.lines) from exc
    return bool(reply.get("error_node"))


def _check_arguments(
    prog: str, spec: CommandSpec, verb: str, fl: FlagView, operands: int
) -> None:
    """Refuse a line as ast-grep's clap grammar does, before anything is
    read: a language it does not know, then two options that cannot be
    used together (the earlier one typed named first), then the
    arguments it requires. What a typed option requires (clap's
    ``requires``, REQUIRES) is named in the order those options were
    typed, ahead of what the line used; an option required once another
    is typed (clap's ``required_if_eq``, REQUIRED_IF) after it.

    Args:
        prog (str): the verb's display path.
        spec (CommandSpec): the verb's grammar.
        verb (str): the verb.
        fl (FlagView): the line's flags.
        operands (int): how many operands the line typed.
    """
    selected = fl.as_str("lang") if verb != "scan" else None
    if (
        selected is not None
        and selected.lower() not in LANGUAGES
        and selected.lower() not in UNBUNDLED_LANGUAGES
    ):
        raise UsageError(
            f"error: invalid value '{selected}' for '--lang <LANG>': "
            f"{selected} is not supported!\n\n"
            "For more information, try '--help'."
        )
    key_of = {
        flag_kwarg_name(argument_dest(opt)): argument_dest(opt)
        for opt in compile_spec(spec).options
    }
    typed = [key_of[key] for key in fl.typed_order(*key_of)]
    conflicts = CONFLICTS.get(verb, ())
    for index, later in enumerate(typed):
        for earlier in typed[:index]:
            if (earlier, later) in conflicts or (later, earlier) in conflicts:
                raise UsageError(
                    clap_conflict(
                        prog, spec, earlier, later, typed, operands
                    ).removesuffix("\n")
                )
    missing: list[str] = []
    for dest in typed:
        for has, needs in REQUIRES.get(verb, ()):
            if has == dest and needs not in (*typed, *missing):
                missing.append(needs)
    conditional: list[str] = []
    for has, needs in REQUIRED_IF.get(verb, ()):
        if has in typed and needs not in (*typed, *missing, *conditional):
            conditional.append(needs)
    group = (
        isinstance(spec, GroupedCommand)
        and bool(spec.required_group)
        and not any(dest in typed for dest in spec.required_group)
    )
    if missing or conditional or group:
        raise UsageError(
            clap_missing(
                prog, spec, missing, group, typed, operands, conditional
            ).removesuffix("\n")
        )


async def execute(
    accessor: NOOPAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes, IOResult]:
    """Run the selected ast-grep verb over the session's files."""
    if ctx.vfs is None or ctx.spec is None:
        raise RuntimeError("ast-grep needs workspace files")
    max_memory = cast(AstGrepConfig, accessor.config).max_memory
    vfs, verb = ctx.vfs, ctx.spec.name
    fl = FlagView(ctx.flags, ctx.spec)
    command = current_caller().command or "ast-grep"
    if not command.endswith(f" {verb}"):
        command = f"{command} {verb}"
    mounts = mount_view(vfs, crossing=True, command=command)
    stdin = fl.as_bool("stdin")
    _check_arguments(command, ctx.spec, verb, fl, len(paths))
    selected = fl.as_str("lang") if verb != "scan" else None
    language = LANGUAGES.get(selected.lower()) if selected else None
    project = await _project(vfs, ctx.cwd, fl.as_path("config"), max_memory)
    if selected and language is None:
        raise UsageError(f"ast-grep: unsupported language: {selected}")
    pattern = rewrite = kind = rules = selector = strictness = None
    rule_base = ctx.cwd
    files_only = error_node = False
    update = verb in ("run", "scan") and fl.as_bool("update_all")
    if verb == "run":
        pattern, kind, rewrite = (
            fl.as_str("pattern"),
            fl.as_str("kind"),
            fl.as_str("rewrite"),
        )
        selector, strictness = fl.as_str("selector"), fl.as_str("strictness")
        files_only = fl.as_bool("files_with_matches")
        if stdin and language is None:
            raise _refusal(LANGUAGE_NOT_SPECIFIED)
        if language is not None:
            error_node = await _check_matcher(language, fl, max_memory)
    if verb == "scan":
        rules, rule_base, languages = await _rules(
            fl, vfs, ctx.cwd, mounts, ctx, max_memory, project, stdin
        )
        # Standard input is read as the first rule's language.
        if stdin:
            language = languages[0] if languages else None
    # --debug-query prints once, before the search, and names no language
    # of its own: clap requires --lang beside it (REQUIRES).
    debug = _debug_format(fl.raw("debug_query")) if verb == "run" else None
    stderr = bytearray()

    def warn(text: str) -> None:
        stderr.extend(encode_text(text))
        check_memory(len(stderr))

    if debug is not None and pattern is not None and language is not None:
        reply = await _engine(
            {"verb": "debug", "language": language, "format": debug},
            pattern.encode(),
            max_memory,
        )
        warn(reply["values"][0])
    # Standard input is not walked, so its globs are never built.
    globs = Overrides([], [], False)
    if not stdin:
        try:
            globs = Overrides(fl.as_list("globs"), [], False)
        except GlobError as exc:
            raise _refusal(BUILD_GLOBS, causes=[exc.detail]) from exc
    walk = _walk_of(frozenset(fl.as_list("no_ignore")), vfs, max_memory)
    roots: list[PathSpec] = []
    directory = False
    lone: set[str] = set()
    # A path that is not there is reported and the rest searched, as
    # ast-grep's walker goes on past it; the exit status stays the search's.
    for root in [] if stdin else paths or [ctx.cwd]:
        try:
            stat = await vfs.stat(root)
        except FS_ERRORS as exc:
            warn(
                f"ERROR: {root.raw_path or root.virtual}: "
                f"{os_error_text(exc)}\n"
            )
            continue
        roots.append(root)
        if stat.type == FileType.DIRECTORY:
            directory = True
            await before_full_walk(dispatch_of(ctx), root, "ast-grep")
            continue
        lone.add(root.virtual)
        ext = _extension(root.virtual)
        if language is None and (
            ext in UNBUNDLED_EXTENSIONS
            or (verb != "outline" and ext in UNOUTLINED_EXTENSIONS)
        ):
            raise UsageError(f"ast-grep: unsupported language: {ext}")
    # The files of each language no match of a ``run`` pattern can be in:
    # the text ast-grep itself rules a file out by before it parses it
    # (the pattern's longest fixed token), asked of the mount's search. A
    # file named on the line is always read.
    walked = [root for root in roots if root.virtual not in lone]
    ruled: dict[str, Callable[[PathSpec], Awaitable[bool]] | None] = {}

    # A selector matches a part of its pattern and a strictness loosens
    # what text a match holds, so neither run is ruled out by the
    # pattern's fixed token.
    narrowed = selector is not None or strictness is not None

    async def misses(lang: str, path: PathSpec) -> bool:
        if pattern is None or not walked or narrowed:
            return False
        if lang not in ruled:
            try:
                reply = await _engine(
                    {"verb": "literal", "language": lang},
                    pattern.encode(),
                    max_memory,
                )
            except EngineError as exc:
                # A pattern this language cannot parse rules nothing out:
                # each file of it is skipped as ast-grep skips it.
                logger.debug("ast-grep: no literal for %s: %s", lang, exc)
                ruled[lang] = None
                return False
            fixed = reply["values"][0] if reply["values"] else ""
            asked = (
                search_terms((fixed.encode(),))
                if _PLAIN.fullmatch(fixed)
                else None
            )
            ruled[lang] = (
                None
                if asked is None
                else await ruled_out(
                    command_files(ctx, walked),
                    ctx,
                    walked,
                    lone,
                    SearchTerms(asked, False, False, False, False),
                )
            )
        rule = ruled[lang]
        return rule is not None and await rule(path)

    options: dict[str, JsonValue] = {
        "verb": verb,
        "pattern": pattern,
        "selector": selector,
        "strictness": strictness,
        "kind": kind,
        "rewrite": rewrite,
        "rules": rules,
        "stdin": stdin,
        "directory": directory,
        "files_only": files_only,
        "update": update,
        "style": fl.as_str("report_style") if verb == "scan" else None,
        "filter": fl.as_str("match") if verb == "outline" else None,
        "symbol": (
            _outline_symbols(fl.as_str("type")) if verb == "outline" else None
        ),
        "view": fl.as_str("view", "auto") if verb == "outline" else "auto",
        "items": fl.as_str("items") if verb == "outline" else None,
        "pub_members": verb == "outline" and fl.as_bool("pub_members"),
    }
    # Check the regex even when no file will be parsed. It is independent
    # of the language, so use the smallest bundled outline rule set.
    if options["filter"] is not None:
        try:
            await _engine(
                {
                    **options,
                    "language": "Markdown",
                    "path": "",
                    "rule_path": "",
                },
                b"",
                max_memory,
            )
        except EngineError as exc:
            detail = str(exc).replace("\n", "\n    ")
            raise UsageError(
                "Error: Cannot parse outline item matcher\n\n"
                f"Caused by:\n    {detail}",
                1,
            ) from exc
    out = bytearray()
    matched = errors = applied = 0

    def unreadable(shown: str, detail: str) -> None:
        warn(
            f"ERROR: Cannot extract outline from {shown}: "
            f"Cannot read file {shown}: {detail}\n"
        )

    async def visit(
        data: bytes, path: PathSpec | None, shown: str, lang: str
    ) -> None:
        nonlocal matched, errors, applied
        room = memory_room()
        prefix = rule_base.virtual.rstrip("/") + "/"
        rule_path = (
            path.virtual[len(prefix) :]
            if verb == "scan"
            and path is not None
            and path.virtual.startswith(prefix)
            else shown
        )
        try:
            result = await asyncio.to_thread(
                process,
                {
                    **options,
                    "language": lang,
                    "path": shown,
                    "rule_path": rule_path,
                },
                data,
                (room if room is not None else 2**53 - 1)
                - len(out)
                - len(stderr),
                max_memory,
            )
        except EngineError as exc:
            # Source that is not UTF-8 fails standard input; a file of it
            # is skipped, which only an outline reports. A run whose
            # language is inferred skips a file its pattern or selector
            # cannot be built for; a given language refused it before any
            # file was read.
            if exc.part == "source" and path is None:
                raise UsageError(f"Error: {_UNREADABLE}", 1) from exc
            if exc.part == "source" and verb == "outline":
                unreadable(shown, _UNREADABLE)
                return
            if exc.part not in ("source", "pattern", "selector"):
                raise UsageError(f"ast-grep: {exc}") from exc
            logger.debug("ast-grep: %s skipped: %s", shown, exc)
            return
        matched += result["count"]
        errors += result["errors"]
        output = encode_text(result["output"])
        if output:
            if out and verb == "outline":
                out.extend(b"\n")
            check_memory(len(out) + len(stderr) + len(output))
            out.extend(output)
        if update and result["updated"] is not None:
            replacement = result["updated"].encode()
            if path is None:
                check_memory(len(out) + len(stderr) + len(replacement) + 1)
                out.extend(replacement + b"\n")
            else:
                await vfs.write(path, replacement)
            applied += result["applied"]

    if stdin:
        # ast-grep reads standard input before it looks at the rules, so
        # input that is not UTF-8 is refused even when an empty rule
        # stream, which has no language, leaves nothing to scan it with.
        data = await _read(vfs, None, max_memory, ctx.stdin)
        if language is not None:
            await visit(data, None, "STDIN", language)
        else:
            try:
                data.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise UsageError(f"Error: {_UNREADABLE}", 1) from exc
    else:
        for root in roots:
            shown = (root.raw_path or root.virtual) if paths else "."
            async for path, display in _files(
                vfs,
                root,
                shown,
                WalkBudget(root, mounts),
                ctx.cwd,
                globs,
                walk,
                warn,
            ):
                lang = (
                    language
                    if path is root and language is not None
                    else EXTENSIONS.get(posixpath.splitext(path.virtual)[1])
                )
                if lang is None:
                    if not (
                        verb == "outline"
                        and path is root
                        and _extension(path.virtual) in UNOUTLINED_EXTENSIONS
                    ):
                        continue
                elif (
                    language is not None and lang != language
                ) or await misses(lang, path):
                    continue
                # Even a file with no outline rules must be readable and
                # nonempty to get its own "nothing found" block.
                try:
                    data = await _read(vfs, path, max_memory)
                except FS_ERRORS as exc:
                    logger.debug("ast-grep: cannot read %s: %s", display, exc)
                    if verb == "outline":
                        unreadable(display, os_error_text(exc))
                    continue
                if not data:
                    continue
                if lang is None:
                    try:
                        data.decode("utf-8")
                    except UnicodeDecodeError as exc:
                        logger.debug(
                            "ast-grep: cannot read %s: %s", display, exc
                        )
                        unreadable(display, _UNREADABLE)
                        continue
                    if not directory:
                        if out:
                            out.extend(b"\n")
                        out.extend(encode_text(f"{display}\nnothing found\n"))
                        check_memory(len(out) + len(stderr))
                    continue
                await visit(
                    data,
                    path,
                    display
                    if verb == "outline"
                    else _CURRENT_DIR.sub("", display),
                    lang,
                )
    if verb == "outline" and not out:
        out.extend(b"nothing found\n")
    if applied:
        warn(f"Applied {applied} changes\n")
    if errors:
        warn(
            f"Error: {errors} error(s) found in code.\n"
            "Help: Scan succeeded and found error level diagnostics "
            "in the codebase.\n\n"
        )
    code = int(bool(errors or (verb == "run" and not matched)))
    # A pattern holding an ERROR node that matched nothing is ast-grep's
    # soft error: a warning, and the run succeeds.
    if verb == "run" and not matched and error_node:
        warn(_block(PATTERN_HAS_ERROR) + "\n")
        code = 0
    check_memory(2 * (len(out) + len(stderr)))
    return bytes(out), IOResult(exit_code=code, stderr=bytes(stderr))


AST_GREP = CLI(
    config_model=AstGrepConfig,
    vfs_only=True,
    spec=DefaultCommandRoot(
        name="ast-grep",
        arguments=(CLAP_VERSION_OPTION,),
        description="Search and rewrite source code by syntax",
        usage_style=UsageStyle.CLAP,
        triggers=("pattern", "kind"),
        subcommands=(
            GroupedCommand(
                name="run",
                description="Search or rewrite a code pattern",
                required_group=(
                    "--pattern",
                    "--selector",
                    "--strictness",
                    "--kind",
                ),
                groups=(INPUT_GROUP, OUTPUT_GROUP),
                arguments=(
                    Argument(
                        "-p",
                        "--pattern",
                        metavar="PATTERN",
                        help="Code pattern",
                    ),
                    Argument(
                        "--selector",
                        metavar="KIND",
                        help="The kind of the part of the pattern to match",
                    ),
                    Argument(
                        "--strictness",
                        metavar="STRICTNESS",
                        choices=STRICTNESS,
                        help="How closely a match follows the pattern",
                    ),
                    Argument(
                        "-k",
                        "--kind",
                        metavar="KIND",
                        help="Syntax node kind or selector",
                    ),
                    Argument(
                        "-r",
                        "--rewrite",
                        metavar="FIX",
                        help="Replacement pattern",
                    ),
                    UPDATE,
                    Argument("--files-with-matches", action="store_true"),
                    Argument(
                        "--debug-query",
                        nargs="?",
                        attached_only=True,
                        choices=DEBUG_FORMATS,
                        metavar="format",
                        help=(
                            "Print the pattern's nodes, or its tree as ast, "
                            "cst or sexp"
                        ),
                    ),
                    CONFIG,
                    LANG,
                    STDIN,
                    NO_IGNORE,
                    GLOBS,
                    PATHS,
                ),
            ),
            GroupedCommand(
                name="scan",
                description="Scan with YAML rules",
                groups=(INPUT_GROUP, OUTPUT_GROUP),
                arguments=(
                    UPDATE,
                    CONFIG,
                    Argument(
                        "-r",
                        "--rule",
                        type="path",
                        metavar="RULE_FILE",
                        help="Workspace rule file",
                    ),
                    Argument(
                        "--inline-rules",
                        metavar="RULE_TEXT",
                        help="YAML rules",
                    ),
                    Argument(
                        "--report-style",
                        choices=("rich", "medium", "short"),
                        metavar="REPORT_STYLE",
                        help="Diagnostic presentation",
                    ),
                    STDIN,
                    NO_IGNORE,
                    GLOBS,
                    PATHS,
                ),
            ),
            GroupedCommand(
                name="outline",
                description="Outline source symbols",
                groups=(INPUT_GROUP,),
                arguments=(
                    Argument(
                        "--match",
                        metavar="REGEX",
                        help="Filter top-level items by regex",
                    ),
                    Argument(
                        "--type",
                        metavar="TYPE[,TYPE...]",
                        help="Comma-separated symbol types",
                    ),
                    Argument(
                        "--items",
                        choices=(
                            "auto",
                            "structure",
                            "exports",
                            "imports",
                            "all",
                        ),
                        metavar="ITEMS",
                        help="Top-level items to include",
                    ),
                    Argument(
                        "--pub-members",
                        action="store_true",
                        help="Show only public members",
                    ),
                    Argument(
                        "--view",
                        choices=(
                            "auto",
                            "names",
                            "signatures",
                            "digest",
                            "expanded",
                        ),
                        metavar="VIEW",
                        help="Outline presentation",
                    ),
                    CONFIG,
                    LANG,
                    STDIN,
                    NO_IGNORE,
                    GLOBS,
                    PATHS,
                ),
            ),
        ),
    ),
    handlers={
        "run": CLIHandler(fn=execute, write_when=("-U", "--update-all")),
        "scan": CLIHandler(fn=execute, write_when=("-U", "--update-all")),
        "outline": CLIHandler(fn=execute),
    },
)
