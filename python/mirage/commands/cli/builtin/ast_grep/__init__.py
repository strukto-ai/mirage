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
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from functools import partial
from typing import cast

from mirage.accessor.base import NOOPAccessor
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dispatched_read_tree,
)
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
from mirage.commands.builtin.utils.tree import (
    WalkBudget,
    WalkCall,
    before_full_walk,
    tree_walk,
)
from mirage.commands.cli.builtin.ast_grep.config import AstGrepConfig
from mirage.commands.cli.builtin.ast_grep.engine import process
from mirage.commands.cli.types import CLI, CLIHandler, DefaultCommandRoot
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.help import usage_line
from mirage.commands.spec.types import (
    Argument,
    CommandSpec,
    FlagValue,
    UsageStyle,
)
from mirage.context.session_context import current_caller
from mirage.errors.constants import FS_ERRORS
from mirage.io.cooperative import read_prefix
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import check_memory, memory_room
from mirage.io.types import ByteSource, IOResult
from mirage.types import FileType, PathSpec
from mirage.view.types import MountView
from mirage.workspace.files import Files

logger = logging.getLogger(__name__)

LANGUAGES = {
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
        "go",
        "java",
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
_CURRENT_DIR = re.compile(r"^(?:\./)+")
# A fixed token a mount's search is asked for: printable ASCII on one line.
_PLAIN = re.compile(r"[\x20-\x7e]+")


def _extension(path: str) -> str:
    return posixpath.splitext(path)[1][1:]


def _debug_format(value: FlagValue | None) -> str | None:
    """The format --debug-query names; the bare option is clap's default.

    Args:
        value (FlagValue | None): the raw value, True when bare.
    """
    if value is True:
        return "pattern"
    return value if isinstance(value, str) and value else None


GLOBS = Argument(
    "--globs", action="append", help="Include or exclude matching paths"
)
PATHS = Argument(
    "paths",
    nargs="*",
    type="path",
    help="Files or directories in the workspace",
)
LANG = Argument(
    "-l",
    "--lang",
    help="JavaScript, Markdown, Python, Rust, TypeScript or TSX",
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


async def _rules(
    fl: FlagView,
    vfs: Files,
    cwd: PathSpec,
    mounts: MountView | None,
    ctx: Context,
    max_memory: int,
) -> tuple[str, PathSpec]:
    rule, inline, config = (
        fl.as_path("rule"),
        fl.as_str("inline_rules"),
        fl.as_path("config"),
    )
    if sum(value is not None for value in (rule, inline, config)) > 1:
        raise UsageError("ast-grep scan: select one rule source")
    if inline is not None:
        return inline, cwd
    if rule is not None:
        return _decode_rule(await _read(vfs, rule, max_memory)), rule.parent
    if config is None:
        folder = cwd
        while not await vfs.exists(folder.join("sgconfig.yml")):
            if folder.virtual == "/":
                raise UsageError("ast-grep scan: no sgconfig.yml found")
            folder = folder.parent
        config = folder.join("sgconfig.yml")
    room = memory_room()
    dirs = await asyncio.to_thread(
        process,
        {"verb": "config"},
        await _read(vfs, config, max_memory),
        room if room is not None else 2**53 - 1,
        max_memory,
    )
    documents = bytearray()
    for name in dirs["values"]:
        root = config.parent.join(name)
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
            if path.virtual.endswith((".yaml", ".yml")):
                data = await _read(vfs, path, max_memory)
                if len(documents) + len(data) + 5 > max_memory:
                    raise MemoryExhausted()
                check_memory(len(documents) + len(data) + 5)
                if documents:
                    documents.extend(b"\n---\n")
                documents.extend(data)
    return _decode_rule(documents), config.parent


def _decode_rule(data: bytes | bytearray) -> str:
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise UsageError("ast-grep scan: rule is not valid UTF-8") from exc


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
    selected = fl.as_str("lang")
    language = LANGUAGES.get(selected.lower()) if selected else None
    if selected and language is None:
        raise UsageError(f"ast-grep: unsupported language: {selected}")
    pattern = rewrite = kind = rules = None
    rule_base = ctx.cwd
    files_only = False
    update = verb in ("run", "scan") and fl.as_bool("update_all")
    if update and not any(arg in ("-U", "--update-all") for arg in ctx.argv):
        raise UsageError(
            "ast-grep: use -U or --update-all as a separate option"
        )
    if verb == "run":
        pattern, kind, rewrite = (
            fl.as_str("pattern"),
            fl.as_str("kind"),
            fl.as_str("rewrite"),
        )
        files_only = fl.as_bool("files_with_matches")
        if (pattern is None) == (kind is None):
            raise UsageError(
                "ast-grep run: specify either --pattern or --kind"
            )
        if update and rewrite is None:
            raise UsageError("ast-grep: --update-all requires --rewrite")
        if files_only and rewrite is not None:
            raise UsageError(
                "ast-grep: --files-with-matches conflicts with --rewrite"
            )
    if verb == "scan":
        rules, rule_base = await _rules(
            fl, vfs, ctx.cwd, mounts, ctx, max_memory
        )
        room = memory_room()
        meta = await asyncio.to_thread(
            process,
            {"verb": "rules"},
            rules.encode(),
            room if room is not None else 2**53 - 1,
            max_memory,
        )
        if stdin and language is None and len(meta["values"]) == 1:
            language = meta["values"][0]
    if stdin and (paths or language is None):
        raise UsageError("ast-grep: --stdin requires a language and no paths")
    # --debug-query prints once, before the search, and names no language
    # of its own: clap requires --lang beside it.
    debug = _debug_format(fl.raw("debug_query")) if verb == "run" else None
    if debug is not None and not selected:
        usage = usage_line(f"ast-grep {verb}", ctx.spec, (), UsageStyle.CLAP)
        raise UsageError(
            "error: the following required arguments were not provided:\n"
            f"  --lang <LANG>\n\n{usage}\n\n"
            "For more information, try '--help'."
        )
    stderr = bytearray()

    def warn(text: str) -> None:
        stderr.extend(text.encode())
        check_memory(len(stderr))

    if debug is not None and pattern is not None and language is not None:
        room = memory_room()
        reply = await asyncio.to_thread(
            process,
            {"verb": "debug", "language": language, "format": debug},
            pattern.encode(),
            room if room is not None else 2**53 - 1,
            max_memory,
        )
        warn(reply["values"][0])
    globs = Overrides(fl.as_list("globs"), [], False)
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

    async def misses(lang: str, path: PathSpec) -> bool:
        if pattern is None or not walked:
            return False
        if lang not in ruled:
            room = memory_room()
            reply = await asyncio.to_thread(
                process,
                {"verb": "literal", "language": lang},
                pattern.encode(),
                room if room is not None else 2**53 - 1,
                max_memory,
            )
            fixed = reply["values"][0] if reply["values"] else ""
            asked = (
                search_terms(
                    None, (fixed.encode(),), False, False, False, False, False
                )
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
                    SearchTerms(asked[0], False, False, False, False),
                )
            )
        rule = ruled[lang]
        return rule is not None and await rule(path)

    options = dict[str, str | bool | None](
        verb=verb,
        pattern=pattern,
        kind=kind,
        rewrite=rewrite,
        rules=rules,
        directory=directory,
        files_only=files_only,
        update=update,
        style=fl.as_str("report_style") if verb == "scan" else None,
        filter=fl.as_str("match") if verb == "outline" else None,
        symbol=fl.as_str("type") if verb == "outline" else None,
        view=fl.as_str("view", "auto") if verb == "outline" else "auto",
        items=fl.as_str("items") if verb == "outline" else None,
        pub_members=verb == "outline" and fl.as_bool("pub_members"),
    )
    # ast-grep reads --match and --type before any file, so a file outlined
    # as nothing found refuses a bad one as a parsed file does.
    if verb == "outline" and (
        options["filter"] is not None or options["symbol"] is not None
    ):
        room = memory_room()
        await asyncio.to_thread(
            process,
            {
                **options,
                "language": language or "Python",
                "path": "",
                "rule_path": "",
            },
            b"",
            room if room is not None else 2**53 - 1,
            max_memory,
        )
    out = bytearray()
    matched = errors = applied = 0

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
        result = await asyncio.to_thread(
            process,
            {
                **options,
                "language": lang,
                "path": shown,
                "rule_path": rule_path,
            },
            data,
            (room if room is not None else 2**53 - 1) - len(out) - len(stderr),
            max_memory,
        )
        matched += result["count"]
        errors += result["errors"]
        output = result["output"].encode()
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
        assert language is not None
        await visit(
            await _read(vfs, None, max_memory, ctx.stdin),
            None,
            "STDIN",
            language,
        )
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
                if (
                    verb == "outline"
                    and lang is None
                    and path is root
                    and _extension(path.virtual) in UNOUTLINED_EXTENSIONS
                ):
                    if out:
                        out.extend(b"\n")
                    out.extend(f"{display}\nnothing found\n".encode())
                if lang and (language is None or lang == language):
                    if await misses(lang, path):
                        continue
                    # ast-grep skips a file it cannot read, and names it
                    # only for the outline it cannot give.
                    try:
                        data = await _read(vfs, path, max_memory)
                    except FS_ERRORS as exc:
                        logger.debug(
                            "ast-grep: cannot read %s: %s", display, exc
                        )
                        if verb == "outline":
                            warn(
                                f"ERROR: Cannot extract outline from {display}: "
                                f"Cannot read file {display}: "
                                f"{os_error_text(exc)}\n"
                            )
                        continue
                    if not data:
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
    check_memory(2 * (len(out) + len(stderr)))
    return bytes(out), IOResult(
        exit_code=int(bool(errors or (verb == "run" and not matched))),
        stderr=bytes(stderr),
    )


AST_GREP = CLI(
    config_model=AstGrepConfig,
    vfs_only=True,
    spec=DefaultCommandRoot(
        name="ast-grep",
        description="Search and rewrite source code by syntax",
        usage_style=UsageStyle.CLAP,
        subcommands=(
            CommandSpec(
                name="run",
                description="Search or rewrite a code pattern",
                arguments=(
                    Argument("-p", "--pattern", help="Code pattern"),
                    Argument(
                        "-k", "--kind", help="Syntax node kind or selector"
                    ),
                    Argument("-r", "--rewrite", help="Replacement pattern"),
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
                    LANG,
                    STDIN,
                    NO_IGNORE,
                    GLOBS,
                    PATHS,
                ),
            ),
            CommandSpec(
                name="scan",
                description="Scan with YAML rules",
                arguments=(
                    UPDATE,
                    Argument(
                        "-c",
                        "--config",
                        type="path",
                        help="Workspace project configuration",
                    ),
                    Argument(
                        "-r", "--rule", type="path", help="Workspace rule file"
                    ),
                    Argument("--inline-rules", help="YAML rules"),
                    Argument(
                        "--report-style",
                        choices=("rich", "medium", "short"),
                        help="Diagnostic presentation",
                    ),
                    LANG,
                    STDIN,
                    NO_IGNORE,
                    GLOBS,
                    PATHS,
                ),
            ),
            CommandSpec(
                name="outline",
                description="Outline source symbols",
                arguments=(
                    Argument(
                        "--match", help="Filter top-level items by regex"
                    ),
                    Argument("--type", help="Comma-separated symbol types"),
                    Argument(
                        "--items",
                        choices=(
                            "auto",
                            "structure",
                            "exports",
                            "imports",
                            "all",
                        ),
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
                        help="Outline presentation",
                    ),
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
