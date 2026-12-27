import asyncio
import logging
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass

from dulwich.objects import Blob
from dulwich.repo import BaseRepo

from mirage.commands.builtin.generic_bind.files import command_files
from mirage.commands.builtin.generic_bind.search import ruled_out
from mirage.commands.builtin.grep_pushdown import search_terms
from mirage.commands.builtin.types import SearchTerms
from mirage.commands.cli.builtin.git.constants import EXECUTABLE, REGULAR
from mirage.commands.cli.builtin.git.errors import (
    FATAL_EXIT,
    AmbiguousArgumentError,
    GitError,
    LateOptionError,
    NoSuchPathError,
    PatternCompileError,
    PatternLimitError,
    RevisionAndFilenameError,
    UnresolvedRevisionError,
    UsageError,
    WorkTreeLimitError,
)
from mirage.commands.cli.builtin.git.ignore import GITIGNORE, IgnoreStack
from mirage.commands.cli.builtin.git.index_file import (
    assumed,
    intent_to_add,
    read_index,
)
from mirage.commands.cli.builtin.git.io import (
    exists,
    is_directory,
    is_link,
    read_optional,
)
from mirage.commands.cli.builtin.git.patch import blob_data
from mirage.commands.cli.builtin.git.pathspec import (
    decoded,
    folder_pattern,
    named_file,
    opens_magic,
    path_base,
    pathspec_patterns,
    pathspec_selects,
    pattern_roots,
    repo_relative,
    visible_entries,
    wildcard,
)
from mirage.commands.cli.builtin.git.render import quote_path, relative_path
from mirage.commands.cli.builtin.git.repo import config_bool
from mirage.commands.cli.builtin.git.revparse import resolve_object, unwrapped
from mirage.commands.cli.builtin.git.seen import place_named, shown_entries
from mirage.commands.cli.builtin.git.session import opened, require_work_tree
from mirage.commands.cli.builtin.git.summary import BINARY_SNIFF
from mirage.commands.cli.builtin.git.tree import (
    Tree,
    resolve_tree,
    tree_entries,
)
from mirage.commands.cli.builtin.git.util import (
    check_switches,
    require_vfs,
    split_marked,
    start_point,
    verb_usage,
)
from mirage.commands.cli.builtin.git.worktree import (
    UNTRACKED_ALL,
    FileCount,
    scan,
)
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.io.yield_budget import YieldBudget
from mirage.rs.errors import RegexError, SearchLimit
from mirage.rs.regex import (
    LineRegex,
    LineSyntax,
    PosixRegex,
    Span,
    posix_escape,
    posix_regex,
)
from mirage.shell.bytes import (
    byte_view,
    decode_text,
    encode_text,
    from_byte_view,
    utf8_locale,
)
from mirage.types import PathSpec

logger = logging.getLogger(__name__)

# How each option has a pattern read; the last one typed wins.
SYNTAXES: Mapping[str, LineSyntax] = {
    "basic_regexp": "basic",
    "extended_regexp": "extended",
    "fixed_strings": "fixed",
    "perl_regexp": "perl",
}
NEWLINE = b"\n"


@dataclass(frozen=True, slots=True)
class GrepFlags:
    """A compiled search and its presentation, independent of content source.

    Args:
        patterns (tuple[PosixRegex, ...]): alternative line matchers, none
            where ``fragments`` is all of them.
        fragments (LineRegex | None): shared matcher for -o output, for -w
            and for Perl patterns.
        only (bool): show each nonempty matching fragment.
        column (bool): include the byte column.
        invert (bool): select nonmatching lines.
        numbers (bool): include line numbers.
        count (bool): print each matching file's line count.
        listing (str): names of matching or nonmatching files.
        quiet (bool): stop at the first selected file.
        filename (bool): prefix content with the filename.
        nul (bool): terminate filename and number fields with NUL.
        binary (str): binary, text, or skip.
        utf8 (bool): match characters under a UTF-8 locale.
        before (int): context lines above a match.
        after (int): context lines below a match.
        heading (bool): name a file once, on its own line.
        between (bool): print a blank line between files.
        limit (int): most matches a file reports, -1 for no limit.
        needles (tuple[bytes, ...] | None): texts one of which every
            matching line holds, None when none are known.
        ignore_case (bool): letters match in either case.
    """

    patterns: tuple[PosixRegex, ...]
    fragments: LineRegex | None
    only: bool
    column: bool
    invert: bool
    numbers: bool
    count: bool
    listing: str
    quiet: bool
    filename: bool
    nul: bool
    binary: str
    utf8: bool
    before: int = 0
    after: int = 0
    heading: bool = False
    between: bool = False
    limit: int = -1
    needles: tuple[bytes, ...] | None = None
    ignore_case: bool = False


def parse_flags(
    fl: FlagView, patterns: list[str], origin: str, utf8: bool
) -> GrepFlags:
    """Compile patterns once, retaining Git's option precedence and errors.

    Args:
        fl (FlagView): parsed options.
        patterns (list[str]): explicit or positional patterns.
        origin (str): Git's diagnostic label for the pattern source.
        utf8 (bool): match characters under a UTF-8 locale.
    """
    syntax: LineSyntax = "basic"
    for name, _ in fl.occurrences(*SYNTAXES):
        syntax = SYNTAXES[name]
    ignore_case = fl.as_bool("ignore_case")
    whole_word = fl.as_bool("word_regexp")
    only = fl.as_bool("only_matching") and not fl.as_bool("invert_match")
    parts = [part for value in patterns for part in value.split("\n")]
    listing = (
        "files_without_match"
        if fl.as_bool("files_without_match")
        else "files_with_matches"
        if fl.as_bool("files_with_matches")
        else ""
    )
    count = fl.as_bool("count")
    quiet = fl.as_bool("quiet")
    compiled: list[PosixRegex] = []
    fragments = None
    refusal = None
    needles: tuple[bytes, ...] | None = ()
    if (
        syntax == "perl"
        or whole_word
        or (only and not (listing or count or quiet))
    ):
        try:
            fragments = LineRegex(
                [byte_view(part, utf8) for part in parts],
                syntax,
                ignore_case,
                utf8,
                whole_word,
                git=True,
            )
        except RegexError as exc:
            # Compile separately below to name the offending -e argument.
            refusal = exc
    if fragments is not None:
        needles = fragments.needles
    else:
        for part in parts:
            view = byte_view(part, utf8)
            try:
                pattern = (
                    LineRegex([view], syntax, ignore_case, utf8, git=True)
                    if syntax == "perl"
                    else posix_regex(
                        posix_escape(view) if syntax == "fixed" else view,
                        syntax != "basic",
                        "posix",
                        ignore_case,
                        utf8,
                    )
                )
            except RegexError as exc:
                raise PatternCompileError(origin, part, exc.message) from exc
            if isinstance(pattern, PosixRegex):
                compiled.append(pattern)
            needles = (
                None
                if needles is None or pattern.needles is None
                else needles + pattern.needles
            )
        if refusal:
            raise PatternCompileError(
                origin, parts[0], refusal.message
            ) from refusal
    filename = True
    for name in fl.typed_order("h", "H"):
        filename = name == "H"
    binary = "binary"
    for name in fl.typed_order("text", "args_I"):
        binary = "text" if name == "text" else "skip"
    before = after = 0
    for name, spelled in fl.occurrences(
        "context", "before_context", "after_context"
    ):
        if spelled is None:
            continue
        amount = max(int(str(spelled)), 0)
        before = before if name == "after_context" else amount
        after = after if name == "before_context" else amount
    numbers = False
    for name, _ in fl.occurrences("line_number", "no_line_number"):
        numbers = name == "line_number"
    return GrepFlags(
        tuple(compiled),
        fragments,
        only,
        fl.as_bool("column"),
        fl.as_bool("invert_match"),
        numbers,
        count,
        listing,
        quiet,
        filename,
        fl.as_bool("null"),
        binary,
        utf8,
        before,
        after,
        fl.as_bool("heading"),
        fl.as_bool("break"),
        fl.as_int("max_count", -1),
        needles,
        ignore_case,
    )


async def _within[T](search: Awaitable[T]) -> T:
    """Run a search of the shared matcher.

    Args:
        search (Awaitable[T]): the search.

    Raises:
        PatternLimitError: a -P search gave up at PCRE2's match limit.
    """
    try:
        return await search
    except SearchLimit as exc:
        raise PatternLimitError from exc


async def _selects(line: str, flags: GrepFlags) -> bool:
    """Whether a line matches. git asks every pattern for its first match and
    looks no further, and under -v stops at a pattern that matches (measured
    on 2.50.1 without color, which it searches the rest of a line for).

    Args:
        line (str): the line as a byte view.
        flags (GrepFlags): compiled matching and presentation options.
    """
    if flags.fragments and flags.invert:
        return await _within(flags.fragments.matches(line))
    if flags.fragments:
        return await _within(flags.fragments.first(line)) is not None
    for pattern in flags.patterns:
        if await pattern.matches(line):
            return True
    return False


async def _matches(line: str, flags: GrepFlags) -> list[Span]:
    """Where the patterns match a line whose places -o or --column prints:
    each fragment under -o, and otherwise the leftmost match alone.

    Args:
        line (str): the line as a byte view.
        flags (GrepFlags): compiled matching and presentation options.
    """
    if flags.fragments and flags.only:
        return await _within(flags.fragments.extents(line))
    best: Span | None = None
    if flags.fragments:
        best = await _within(flags.fragments.first(line))
    for pattern in flags.patterns:
        hit = await pattern.search(line)
        span = hit[0] if hit else None
        if span and (best is None or span[0] < best[0]):
            best = span
            if best[0] == 0:
                break
    return [best] if best else []


def _row(
    flags: GrepFlags,
    name: bytes,
    mark: bytes,
    number: int,
    text: bytes,
    column: int = 0,
) -> bytes:
    return (
        (name + mark if flags.filename and not flags.heading else b"")
        + (str(number).encode() + mark if flags.numbers else b"")
        + (str(column).encode() + mark if column else b"")
        + text
        + NEWLINE
    )


async def searched(
    data: bytes, label: str, flags: GrepFlags
) -> tuple[bytes, bool]:
    """Select and render one file, preserving its content bytes.

    Args:
        data (bytes): source contents.
        label (str): quoted output name, including revision when present.
        flags (GrepFlags): compiled matching and presentation options.
    """
    binary = b"\0" in data[:BINARY_SNIFF] and flags.binary != "text"
    if binary and flags.binary == "skip":
        return b"", False
    name = encode_text(label)
    sep = b"\0" if flags.nul else b":"
    context_sep = b"\0" if flags.nul else b"-"
    rows = bytearray()
    budget = YieldBudget()
    count = number = last = after = offset = 0
    previous = pending = 0
    placed = (flags.only or flags.column) and not (
        binary or flags.quiet or flags.listing or flags.count
    )
    needle = (
        flags.needles[0]
        if flags.needles and len(flags.needles) == 1 and not flags.ignore_case
        else None
    )
    while offset < len(data):
        if count == flags.limit and number >= after:
            break
        stop = data.find(NEWLINE, offset)
        if stop < 0:
            stop = len(data)
        raw = data[offset:stop]
        offset = stop + 1
        number += 1
        await budget.run()
        line = byte_view(raw, flags.utf8)
        candidate = needle is None or needle in raw
        spans = await _matches(line, flags) if candidate and placed else []
        hit = bool(spans) or (
            candidate and not placed and await _selects(line, flags)
        )
        selected = count != flags.limit and hit != flags.invert
        if not selected and number > after:
            if flags.before and not flags.only:
                if pending == flags.before:
                    previous = data.index(NEWLINE, previous) + 1
                else:
                    pending += 1
            continue
        if selected:
            count += 1
            if flags.quiet or flags.listing or (binary and not flags.count):
                break
            if flags.count:
                continue
            after = number + flags.after
        gap = number - last - pending - 1
        if last and gap > 0 and (flags.before or flags.after):
            # Git considers even a suppressed -o context line for a separator.
            extra = (
                min(flags.before, gap - 1) if flags.only and selected else 0
            )
            rows.extend(b"--\n" * (1 + extra))
        while pending:
            stop = data.index(NEWLINE, previous)
            rows.extend(
                _row(
                    flags,
                    name,
                    context_sep,
                    number - pending,
                    data[previous:stop],
                )
            )
            previous = stop + 1
            pending -= 1
        previous = offset
        if flags.only and not spans:
            continue
        mark = sep if selected else context_sep
        column = 0
        if flags.column and (spans or selected):
            start = spans[0][0] if spans else 0
            column = 1 + len(from_byte_view(line[:start], flags.utf8))
        if flags.only:
            end = 0
            for start, stop in spans:
                if start == stop:
                    continue
                fragment = from_byte_view(line[start:stop], flags.utf8)
                rows.extend(_row(flags, name, mark, number, fragment, column))
                if column:
                    # Git adds the bytes consumed through this match, including gaps.
                    column += len(from_byte_view(line[end:stop], flags.utf8))
                end = stop
            if not end:
                continue
        else:
            rows.extend(_row(flags, name, mark, number, raw, column))
        last = number
    found = (
        (count == 0) if flags.listing == "files_without_match" else count > 0
    )
    if not found or flags.quiet:
        return b"", found
    if flags.listing:
        return name + (b"\0" if flags.nul else b"\n"), True
    if flags.count:
        return (name + sep if flags.filename else b"") + str(
            count
        ).encode() + b"\n", True
    if binary:
        return b"Binary file " + name + b" matches\n", True
    if rows and flags.filename and flags.heading:
        rows[:0] = name + b"\n"
    return bytes(rows), True


def search_entries(repo: BaseRepo, name: str) -> Tree:
    """The searchable leaves of a tree-ish the session sees, keyed
    relative to it, or a directly named blob.

    Args:
        repo (BaseRepo): opened object database.
        name (str): object name as typed.
    """
    obj = unwrapped(repo, resolve_object(repo, name), name)
    if isinstance(obj, Blob):
        return {b"": (REGULAR, obj.id)}
    tree = resolve_tree(repo, name, obj)
    return shown_entries(
        repo, tree_entries(repo, tree), place_named(repo, name, tree)
    )


async def grep(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Search tracked working files, index blobs, or named historical trees.

    Args:
        client (BackendClient): git reaches no service.
        paths (list[PathSpec]): the path operands; git declares none.
        texts (list[str]): the pattern, revisions and pathspecs.
        ctx (Context): the line's context.
    """
    fl = FlagView(ctx.flags)
    check_switches(ctx, texts[:1])
    words = list(texts)
    patterns = fl.as_list("e")
    origin = "-e option" if patterns else "command line"
    if patterns:
        before, after = split_marked(tuple(texts), ctx.argv)
        words, pathspecs = list(before), list(after)
        marked = "--" in ctx.argv
        if words and words[-1] == "--":
            words.pop()
    else:
        if not words:
            if fl.as_bool("h"):
                raise UsageError(verb_usage(ctx), "")
            raise GitError("no pattern given")
        patterns = [words.pop(0)]
        marked = "--" in words
        cut = words.index("--") if marked else len(words)
        words, pathspecs = words[:cut], words[cut + 1 :]
    threads = fl.as_int("threads", 0)
    if threads < 0:
        raise GitError(f"invalid number of threads specified ({threads})")
    flags = parse_flags(fl, patterns, origin, utf8_locale(ctx.env))
    repo, location = await opened(ctx, fl)
    vfs = require_vfs(ctx)
    start = start_point(fl).virtual
    base = path_base(location)
    prefix = repo_relative(location, base, ".")
    cached = fl.as_bool("cached")
    untracked = fl.as_bool("untracked")
    if untracked and cached:
        raise GitError(
            "options '--untracked' and '--cached' cannot be used together"
        )
    if not untracked and (
        fl.as_bool("exclude_standard") or fl.as_bool("no_exclude_standard")
    ):
        raise GitError(
            "--[no-]exclude-standard cannot be used for tracked contents"
        )
    if untracked and marked and words:
        raise GitError("--no-index or --untracked cannot be used with revs")
    sources: list[tuple[str, Tree]] = []

    async def names_file(word: str) -> bool:
        return await exists(vfs, named_file(location, start, word))

    while not untracked and len(sources) < len(words):
        word = words[len(sources)]
        if word.startswith("-"):
            raise LateOptionError(word)
        try:
            tree = await asyncio.to_thread(search_entries, repo, word)
        except UnresolvedRevisionError as exc:
            if marked:
                raise GitError(f"unable to resolve revision: {word}") from exc
            if not wildcard(word) and not await names_file(word):
                if opens_magic(word):
                    raise AmbiguousArgumentError(word) from exc
                raise
            logger.debug("Git grep operand is a pathspec: %s", word)
            break
        if (
            not marked
            and location.prefix is not None
            and await names_file(word)
        ):
            raise RevisionAndFilenameError(word)
        sources.append((word, tree))
    for word in words[len(sources) :]:
        if word.startswith("-"):
            raise LateOptionError(word)
        if not wildcard(word) and not await names_file(word):
            raise NoSuchPathError(word)
    pathspecs = words[len(sources) :] + pathspecs
    if sources and cached:
        raise GitError("both --cached and trees are given")
    if not sources and not cached:
        await require_work_tree(vfs, location)
    specs = pathspec_patterns(location, base, tuple(pathspecs), prefix) or (
        folder_pattern(prefix),
    )
    fully = await config_bool(vfs, location, b"core", b"quotepath", True)
    # The files git takes to be what the index has, whose blob it searches.
    settled: set[bytes] = set()
    if not sources:
        state = await read_index(vfs, location.gitdir)
        # ``--cached`` leaves out what ``add -N`` put there, and the work
        # tree's search a skip-worktree file, there or not (git 2.50.1).
        entries: Tree = {
            path: (entry.mode, entry.sha)
            for path, entry in state.entries.items()
            if untracked
            or not (intent_to_add(entry) if cached else entry.skip_worktree)
        }
        if not untracked:
            settled = {p for p in entries if assumed(state.entries[p])}
        if not cached:
            for path, conflict in state.conflicts.items():
                for entry in (
                    conflict.this,
                    conflict.other,
                    conflict.ancestor,
                ):
                    if entry is not None and entry.mode in (
                        REGULAR,
                        EXECUTABLE,
                    ):
                        entries[path] = (entry.mode, entry.sha)
                        break
        shown = shown_entries(repo, entries)
        if untracked:
            tracked = decoded(visible_entries(location, state.entries))
            tracked |= decoded(visible_entries(location, state.conflicts))
            keep_ignored = fl.typed_order(
                "exclude_standard", "no_exclude_standard"
            )[-1:] == ["no_exclude_standard"]
            found = await scan(
                vfs,
                location,
                tracked,
                UNTRACKED_ALL,
                False,
                specs,
                IgnoreStack([]) if keep_ignored else None,
                None if keep_ignored else GITIGNORE,
            )
            for name in found.untracked:
                shown[name.encode("utf-8", "surrogateescape")] = (REGULAR, b"")
        sources.append(("", shown))
    # The work tree's files no line can match in, as its mount's search
    # rules them out for grep: one that lists the files without a match,
    # or selects the lines that do not, reads every file. As grep's
    # operands are, a directory a pathspec names is what the search is
    # asked about, and a file one names is read whatever a search says.
    misses: Callable[[PathSpec], Awaitable[bool]] | None = None
    if (
        not sources[0][0]
        and not cached
        and not flags.invert
        and flags.listing != "files_without_match"
    ):
        asked = search_terms(flags.needles)
        scopes: list[PathSpec] = []
        named: set[str] = set()
        for root in (pattern_roots(specs) or ("",)) if asked else ():
            at = location.worktree.join(root) if root else location.worktree
            if await is_directory(vfs, at):
                scopes.append(at)
            else:
                named.add(at.virtual)
        if asked is not None:
            misses = await ruled_out(
                command_files(ctx, scopes),
                ctx,
                scopes,
                named,
                SearchTerms(
                    asked,
                    False,
                    flags.ignore_case,
                    False,
                    flags.binary != "skip",
                ),
            )
    out: list[bytes] = []
    matched = False
    printed_any = False
    count = FileCount(vfs)
    for revision, entries in sources:
        for path, (mode, oid) in sorted(entries.items()):
            relative = decode_text(path)
            # Every source is what the session sees already, at the
            # place its tree stands.
            if mode not in (REGULAR, EXECUTABLE) or (
                relative and not pathspec_selects(relative, specs)
            ):
                continue
            target = location.worktree.join(relative)
            stored = bool(revision) or cached or path in settled
            # A file the search rules out is never read, so it counts for
            # nothing.
            if misses is not None and not stored and await misses(target):
                continue
            try:
                # A blob is read from the repository, a working-tree file
                # from the mount serving it, and each mount counts its own.
                count.add(location.gitdir if stored else target)
            except WorkTreeLimitError as exc:
                # Past the limit the search stops, and what it found so far
                # stands, as git keeps what it printed before a fatal.
                return b"".join(out), IOResult(
                    exit_code=FATAL_EXIT,
                    stderr=encode_text(
                        f"fatal: stopped after {exc.limit} files "
                        "(walk_limit); narrow the pathspec\n"
                    ),
                )
            data: bytes | None
            if stored:
                data = await asyncio.to_thread(blob_data, repo, (mode, oid))
            else:
                if await is_link(vfs, target):
                    continue
                data = await read_optional(vfs, target)
                if data is None:
                    continue
            full_name = fl.as_bool("full_name")
            label = (
                relative or revision
                if full_name
                else relative_path(relative or revision, prefix)
            )
            if not flags.nul:
                label = quote_path(label, False, fully)
            if revision and relative:
                label = revision + ":" + label
            rendered, hit = await searched(data, label, flags)
            matched = matched or hit
            if hit and flags.quiet:
                return None, IOResult()
            if (
                rendered
                and printed_any
                and not flags.listing
                and not flags.count
            ):
                if flags.between:
                    out.append(b"\n")
                elif flags.before or flags.after:
                    out.append(b"--\n")
            printed_any = printed_any or bool(rendered)
            out.append(rendered)
    return b"".join(out), IOResult(exit_code=0 if matched else 1)
