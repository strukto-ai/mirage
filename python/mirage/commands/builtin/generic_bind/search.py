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
from collections.abc import AsyncIterator, Awaitable, Callable, Iterable
from dataclasses import dataclass
from itertools import batched, product

from mirage.commands.builtin.constants import OPERAND_CONCURRENCY
from mirage.commands.builtin.generic.grep import (
    parse_flags as parse_grep_flags,
)
from mirage.commands.builtin.generic.rg import is_implicit_cwd
from mirage.commands.builtin.generic.rg import parse_flags as parse_rg_flags
from mirage.commands.builtin.generic_bind.files import (
    CommandFiles,
    dispatched_call,
)
from mirage.commands.builtin.grep_binary import GrepFlags
from mirage.commands.builtin.grep_pattern import (
    compile_pattern,
    pattern_arg,
)
from mirage.commands.builtin.grep_pushdown import (
    search_terms,
)
from mirage.commands.builtin.rg_search import RgFlags, folds_case
from mirage.commands.builtin.rg_stream import (
    SearchHints,
    compiled_terms,
    grouped_literals,
    open_rg,
)
from mirage.commands.builtin.types import SearchTerms
from mirage.commands.builtin.utils.links import (
    crosses_mounts,
    links_of,
    mount_root,
    mount_view,
    mounts_of,
    own_output,
)
from mirage.commands.builtin.utils.tree import tree_walk
from mirage.commands.config import Context, WalkCharge
from mirage.commands.errors import UsageError
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.context.session_context import current_caller
from mirage.errors.types import WalkLimitError
from mirage.io.memory import memory_room
from mirage.io.stream import close_quietly, ensure_stream
from mirage.io.types import ByteSource
from mirage.io.yield_budget import YieldBudget
from mirage.observe.context import revision_for
from mirage.policy.errors import PolicyDenied
from mirage.shell.bytes import byte_view, utf8_locale
from mirage.types import (
    FileStat,
    FileType,
    PathSpec,
    ReaddirFn,
    ReadStreamFn,
    StatFn,
)
from mirage.utils.encoding import bom_of
from mirage.utils.filetype import BINARY_EXTENSIONS, get_extension
from mirage.utils.key_prefix import mount_key
from mirage.utils.path import CycleError, glob_prefix_match, parent
from mirage.view.types import LinkView, MountView
from mirage.workspace.dispatcher.read_batch import READ_AHEAD_BYTES
from mirage.workspace.dispatcher.search_batch import FileBatch
from mirage.workspace.files import reader_of

logger = logging.getLogger(__name__)


def grep_terms(
    f: GrepFlags, fl: FlagView, texts: list[str], utf8: bool
) -> SearchTerms | None:
    """Return grep's candidate terms when they cover every possible match.

    Pending -f paths prevent pruning. Once loaded, the patterns join -e
    and an empty path list preserves the zero-pattern case.

    Args:
        f (GrepFlags): the line's grep flags, parsed.
        fl (FlagView): the line's grep flags.
        texts (list[str]): pattern arguments.
        utf8 (bool): grep runs under a UTF-8 locale.

    Raises:
        UsageError: a pattern grep refuses.
    """
    pattern = pattern_arg(texts, fl)
    if f.invert:
        return None
    if pattern is None or fl.as_paths("file"):
        return None
    matcher = compile_pattern(
        byte_view(pattern, utf8),
        f.ignore_case,
        f.fixed_string,
        f.whole_word,
        f.syntax,
        utf8,
        f.line_regexp,
    )
    found = search_terms(
        pattern,
        matcher.needles,
        matcher.unicode_folds,
        f.fixed_string,
        f.whole_word,
        f.line_regexp,
        f.ignore_case,
    )
    if found is None:
        return None
    return SearchTerms(
        texts=found[0],
        whole_word=found[1],
        ignore_case=f.ignore_case,
        line_output=not (
            f.line_numbers
            or f.byte_offsets
            or f.after_context is not None
            or f.before_context is not None
            or f.null_data
        ),
        reads_binary=f.filters.text,
    )


def rg_terms(
    f: RgFlags, fl: FlagView, texts: list[str], grouped: bool
) -> tuple[SearchTerms | None, SearchTerms | None]:
    """The grouped and legacy queries for rg. Both are None when it must read
    every file: -v or --passthru, a listing of files that do not match
    (--files-without-match, -c or --count-matches with --include-zero,
    without -q; --stats, --json), -L, -z, --pre, -E naming an encoding,
    unresolved -f, or no plain text every match holds.

    Args:
        f (RgFlags): the line's rg flags, parsed.
        fl (FlagView): the line's rg flags.
        texts (list[str]): pattern arguments.
        grouped (bool): whether the mount can answer grouped queries.

    Raises:
        UsageError: a pattern rg refuses.
    """
    pattern = pattern_arg(texts, fl)
    if f.invert or f.passthru:
        return None, None
    if not f.quiet and (
        f.files_without_match
        or (f.include_zero and (f.count_only or f.count_matches))
    ):
        return None, None
    if f.stats or f.json:
        return None, None
    if f.follow:
        return None, None
    if f.search_zip or f.pre is not None or f.encoding not in ("auto", "none"):
        return None, None
    if pattern is None or fl.as_paths("file"):
        return None, None
    compiled = compiled_terms(open_rg(pattern, False, f))
    hints = compiled.terms
    if compiled.pcre:
        ignore_case = folds_case(pattern, f.fixed_string, f)
        found = search_terms(
            pattern,
            None if hints is None else tuple(t.encode() for t in hints.texts),
            ignore_case and f.unicode,
            f.fixed_string,
            f.whole_word,
            f.line_regexp,
            ignore_case,
        )
        hints = (
            None
            if found is None
            else SearchHints(list(found[0]), found[1], ignore_case)
        )

    def query(terms: SearchHints | None) -> SearchTerms | None:
        if terms is None or any("\n" in term for term in terms.texts):
            return None
        return SearchTerms(
            texts=tuple(terms.texts),
            # --no-unicode -w can match inside a Unicode word (NEEDLEſ).
            whole_word=terms.whole_word and (f.unicode or f.line_regexp),
            ignore_case=terms.ignore_case,
            line_output=not (
                f.line_numbers
                or f.byte_offsets
                or f.column
                or f.vimgrep
                or f.context_after
                or f.context_before
                or f.stop_on_nonmatch
                or f.null_data
                or f.multiline
            ),
            reads_binary=f.text or f.null_data or f.binary,
        )

    legacy = query(hints)
    full = query(grouped_literals(pattern, f)) if grouped else None
    return full or legacy, legacy


def _linked(links: LinkView | None, virtual: str) -> bool:
    """Whether a link leads ``virtual`` elsewhere, at its name or above it.

    A mount's search sees only what its backend holds, never a link, so it
    can judge no such path.

    Args:
        links (LinkView | None): the namespace's symlink facts.
        virtual (str): the walked path.
    """
    if links is None:
        return False
    try:
        return links.resolve(virtual) != virtual
    except CycleError as exc:
        logger.debug("%s: a link loop stands in it: %s", virtual, exc)
        return True


def candidate_reads(
    stream: ReadStreamFn,
    narrowed: Callable[[PathSpec], Awaitable[ByteSource | None]],
) -> ReadStreamFn:
    """A read that searches what ``narrowed`` answers for a file.

    The walk still lists, filters, orders and labels every file; a file
    ``narrowed`` answers empty prints exactly what one with no match
    would (-c counts 0, -L lists it), one it answers with lines is
    searched over them, and None reads the file.

    Args:
        stream (ReadStreamFn): the bound read op.
        narrowed (Callable[[PathSpec], Awaitable[ByteSource | None]]):
            what to search in place of a file, or None for the file
            itself.
    """

    async def read(path: PathSpec) -> AsyncIterator[bytes]:
        data = await narrowed(path)
        chunks = stream(path) if data is None else ensure_stream(data)
        try:
            async for chunk in chunks:
                if chunk:
                    yield chunk
        finally:
            await close_quietly(chunks)

    return read


def capped_reads(
    stream: ReadStreamFn,
    operands: list[PathSpec],
    mounts: MountView | None,
    links: LinkView | None = None,
    charge_walk_read: WalkCharge | None = None,
) -> tuple[ReadStreamFn, Callable[[PathSpec, bool], None]]:
    """A read that stops each walk at its mount's ``walk_limit``.

    A file counts once against the deepest walked operand above it, so a
    file named as an operand counts nothing; the one past the limit
    raises WalkLimitError in its place, and grep or rg stops walking the
    directory. The charge is returned too, for a file whose matching
    lines the mount's search hands over in place of a read; a file the
    search rules out is never read, so it costs nothing.

    Args:
        stream (ReadStreamFn): the bound read op.
        operands (list[PathSpec]): the operands walked.
        mounts (MountView | None): the mount boundaries, which name each
            operand's limit.
        links (LinkView | None): resolve a followed walk's limit at its owner.
        charge_walk_read (WalkCharge | None): share the allowance for this
            scope and its originating operand.
    """
    limits: dict[str, int] = {}
    indexed_limits: dict[str, int] = {}
    if mounts is not None and mounts.walk_limit is not None:
        for d in operands:
            try:
                virtual = links.resolve(d.virtual) if links else d.virtual
            except CycleError as exc:
                logger.debug("search limit for %s: %s", d.virtual, exc)
                continue
            limits[d.virtual] = mounts.walk_limit(virtual)
            if mounts.search_limit is not None:
                bound = mounts.search_limit(virtual)
                if bound is not None and bound != limits[d.virtual]:
                    indexed_limits[d.virtual] = bound
    capped = sorted(
        (
            d
            for d in operands
            if charge_walk_read is not None
            or limits.get(d.virtual, -1) >= 0
            or indexed_limits.get(d.virtual, -1) >= 0
        ),
        key=lambda d: len(d.virtual.rstrip("/")),
        reverse=True,
    )
    named = {d.virtual for d in operands}
    taken: dict[tuple[str, bool], int] = {}
    charged: set[str] = set()

    def charge(path: PathSpec, indexed: bool) -> None:
        if path.virtual in named or path.virtual in charged:
            return
        for d in capped:
            if path.virtual.startswith(d.virtual.rstrip("/") + "/"):
                separate = indexed and d.virtual in indexed_limits
                key = (d.virtual, separate)
                count = taken.get(key, 0)
                limit = (indexed_limits if separate else limits).get(
                    d.virtual, -1
                )
                if charge_walk_read is not None:
                    charge_walk_read(d, limit, count, separate)
                elif 0 <= limit <= count:
                    raise WalkLimitError(d, limit, indexed=separate)
                taken[key] = count + 1
                charged.add(path.virtual)
                return

    if not capped:
        return stream, charge

    async def read(path: PathSpec) -> AsyncIterator[bytes]:
        charge(path, False)
        chunks = stream(path)
        try:
            async for chunk in chunks:
                yield chunk
        finally:
            await close_quietly(chunks)

    return read, charge


async def _candidate_lines(
    files: CommandFiles, path: PathSpec, terms: SearchTerms, drops_mark: bool
) -> ByteSource | None:
    """Use matching lines directly only when the command needs no offsets or context."""
    lines = files.lines_containing
    if terms.line_output and len(terms.texts) == 1:
        found: ByteSource | None = await lines(
            path, terms.texts[0], ignore_case=terms.ignore_case
        )
        if found is not None and drops_mark:
            found = await _unmarked(found)
        return found
    for text in terms.texts:
        found = await lines(path, text, ignore_case=terms.ignore_case)
        if found is None:
            return None
        if await _holds_line(found):
            return None
    return b""


async def _unmarked(found: ByteSource) -> ByteSource | None:
    """rg's ``lines_containing`` answer as it stands, or None, so the file
    is read, when it starts with a byte-order mark: rg drops a mark only
    where the file starts, which an answer cannot say it does. Under
    ``-E none`` rg keeps the mark, so its answer is not asked here.

    Args:
        found (ByteSource): the answer.
    """
    if isinstance(found, bytes):
        return None if bom_of(found) is not None else found
    head = b""
    async for chunk in found:
        head += chunk
        if len(head) >= 3:
            break
    if bom_of(head) is not None:
        await close_quietly(found)
        return None
    return _replayed(head, found)


async def _replayed(
    head: bytes, rest: AsyncIterator[bytes]
) -> AsyncIterator[bytes]:
    try:
        if head:
            yield head
        async for chunk in rest:
            yield chunk
    finally:
        await close_quietly(rest)


async def _holds_line(found: ByteSource) -> bool:
    """Whether a ``lines_containing`` answer holds a line.

    A stream is pulled to its first non-empty chunk and closed.

    Args:
        found (ByteSource): the answer.
    """
    if isinstance(found, bytes):
        return bool(found)
    try:
        async for chunk in found:
            if chunk:
                return True
        return False
    finally:
        await close_quietly(found)


async def _directories(
    files: CommandFiles, paths: list[PathSpec]
) -> list[PathSpec]:
    """The operands that stat as directories, the scopes a walk covers.

    Args:
        files (CommandFiles): the command's files.
        paths (list[PathSpec]): resolved operands.
    """
    found: list[PathSpec] = []
    for path in paths:
        try:
            info = await files.stat(path)
        except (OSError, ValueError) as exc:
            logger.debug("search scope %s: %s", path.virtual, exc)
            continue
        if info.type == FileType.DIRECTORY:
            found.append(path)
    return found


def _search_scope(scope: PathSpec, links: LinkView | None) -> bool:
    return (
        scope.pattern is None
        and (scope.dotted is None or scope.dotted == scope.virtual + "/")
        and scope.walk_error is None
        and not _linked(links, scope.virtual)
    )


def _index_only_operands(
    paths: list[PathSpec], mounts: MountView | None
) -> set[str]:
    """Find operands with walking disabled and a configured search limit.

    Args:
        paths (list[PathSpec]): resolved operands.
        mounts (MountView | None): the limits of each operand's mount.
    """
    if (
        mounts is None
        or mounts.walk_limit is None
        or mounts.search_limit is None
    ):
        return set()
    return {
        path.virtual
        for path in paths
        if mounts.walk_limit(path.virtual) == 0
        and mounts.search_limit(path.virtual) is not None
    }


def _independent_scopes(
    dirs: list[PathSpec], links: LinkView | None, *, rg: bool
) -> set[str]:
    """Choose explicit, unambiguous roots that do not overlap other operands.

    Args:
        dirs (list[PathSpec]): known or possible directory operands.
        links (LinkView | None): the namespace's symlink facts.
        rg (bool): whether to exclude rg's implicit cwd.
    """
    scopes = {d.virtual for d in dirs}
    eligible = scopes.copy()
    for directory in dirs:
        if not _search_scope(directory, links) or (
            rg and is_implicit_cwd(directory)
        ):
            eligible.discard(directory.virtual)

        # A listing has no originating operand. Keep overlapping roots on
        # the ordinary walk so one answer cannot hide another scope.
        ancestor = directory.virtual
        while ancestor != "/":
            ancestor = parent(ancestor)
            if ancestor in scopes:
                eligible.discard(ancestor)
                eligible.discard(directory.virtual)
                break
    return eligible


def _prune_grep(flags: GrepFlags) -> bool:
    return (
        flags.recursive
        and not flags.dereference
        and not flags.count_only
        and not flags.invert
        and not flags.files_without_match
    )


async def _legacy_tree(
    files: CommandFiles,
    root: PathSpec,
    flags: GrepFlags,
    fl: FlagView,
    texts: list[str],
    terms: SearchTerms | None,
    links: LinkView | None,
) -> dict[str, list[str]] | None:
    """The existing single-literal grep shortcut for a complete legacy index."""
    text = (
        pattern_arg(texts, fl)
        if flags.fixed_string and not flags.ignore_case
        else terms.texts[0]
        if terms is not None and len(terms.texts) == 1
        else None
    )
    if not text or "\n" in text:
        return None
    hits = await files.files_containing(
        root, text, whole_word=False, ignore_case=flags.ignore_case, prune=True
    )
    if hits is None:
        return None
    return _candidate_tree(root.virtual, (hit.virtual for hit in hits), links)


def _candidate_tree(
    root: str, hits: Iterable[str], links: LinkView | None
) -> dict[str, list[str]] | None:
    """Name the candidate files and the directories that lead to them."""
    base = root.rstrip("/") or "/"
    prefix = base.rstrip("/") + "/"
    tree: dict[str, set[str]] = {}
    for child in hits:
        if not child.startswith(prefix) or _linked(links, child):
            return None
        while child != base:
            folder = parent(child)
            siblings = tree.setdefault(folder, set())
            if child in siblings:
                break
            siblings.add(child)
            child = folder
    return {folder: sorted(children) for folder, children in tree.items()}


def _index_covers(
    path: PathSpec,
    key: str,
    named: set[str],
    globs: tuple[str, ...] | None,
    terms: SearchTerms,
) -> bool:
    """Whether a directory index can rule out this file on a miss."""
    return (
        path.virtual not in named
        and revision_for(path.virtual) is None
        and not (
            terms.reads_binary
            and get_extension(path.virtual) in BINARY_EXTENSIONS
        )
        and (globs is None or any(glob_prefix_match(key, g) for g in globs))
    )


async def _search_batches(
    files: CommandFiles,
    dirs: list[PathSpec],
    links: LinkView | None,
    terms: SearchTerms,
    *,
    prune_scopes: set[str],
    redirected: bool,
) -> dict[str, FileBatch]:
    """Ask once per distinct scope, sharing one allowance across operands."""
    scopes = {d.virtual: d for d in dirs if _search_scope(d, links)}
    if not scopes:
        return {}
    room = memory_room()
    budget = READ_AHEAD_BYTES if room is None else min(READ_AHEAD_BYTES, room)
    allowance = 0 if redirected else budget // len(scopes)
    batches = {}
    for scope in scopes.values():
        batch = await files.search_files(
            scope,
            texts=terms.texts,
            whole_word=terms.whole_word,
            ignore_case=terms.ignore_case,
            inline_bytes=allowance,
            prune=scope.virtual in prune_scopes and not terms.reads_binary,
        )
        if batch is not None:
            batches[scope.virtual] = batch
    return batches


async def ruled_out(
    files: CommandFiles,
    ctx: Context,
    dirs: list[PathSpec],
    named: set[str],
    terms: SearchTerms,
) -> Callable[[PathSpec], Awaitable[bool]] | None:
    """A test for the walked files a search for ``terms`` cannot match,
    by the search of the mount serving each of ``dirs``; None when one of
    them does not answer for every file below it, or a rule refuses the
    search of one: its files are then read one by one, and each is judged
    by its own read.

    The test is true for a file the search rules out: one it does not
    name, among those it covers (``searchable``). A path named on the
    line is never ruled out by a search asked about directories, nor one
    pinned to a revision, since a search sees the current content, nor a
    binary-extension file a search that reads those would open, nor a
    path a link leads elsewhere, which a mount's search never sees, nor a
    file the read cache holds (the warm read), which a read serves as it
    was cached. Each file ruled out is judged as the read it stands in
    for, so one a path rule refuses reports ``Permission denied``. A
    command on one mount asks that mount; one that walks across mounts
    (``crosses_mounts``: a CLI such as git) asks the mount each directory
    lands on, and rules out only the files of a mount that answered.
    Mirrors TypeScript's ``ruledOut``.

    Args:
        files (CommandFiles): the command's files.
        ctx (Context): parsed invocation context.
        dirs (list[PathSpec]): the directories the command walks.
        named (set[str]): the virtual paths named on the line.
        terms (SearchTerms): what the search is asked for.
    """
    vfs = ctx.vfs
    if not dirs or vfs is None:
        return None
    crossing = crosses_mounts(ctx)
    view = mount_view(vfs)
    if crossing:
        if view is None or view.answers is None:
            return None
        if not all(view.answers(d.virtual, "files_containing") for d in dirs):
            return None
    elif not files.answers("files_containing"):
        return None
    found: set[str] = set()
    scopes = {d.virtual: d for d in dirs}
    queries = product(scopes.values(), dict.fromkeys(terms.texts))
    try:
        for batch in batched(queries, OPERAND_CONCURRENCY):
            answers = await asyncio.gather(
                *(
                    files.files_containing(
                        scope,
                        text,
                        whole_word=terms.whole_word,
                        ignore_case=terms.ignore_case,
                    )
                    for scope, text in batch
                )
            )
            for answer in answers:
                if answer is None:
                    return None
                found.update(hit.vfs_path.lower() for hit in answer)
    except PolicyDenied as exc:
        logger.debug("search refused, reading each file: %s", exc)
        return None
    links = links_of(ctx)
    asked = (
        {view.root_of(path) for path in scopes} if crossing and view else set()
    )
    served = mount_root(ctx)
    mounts = mounts_of(ctx)
    covered = (
        mounts.searchable(dirs[0].virtual)
        if mounts is not None and mounts.searchable is not None
        else None
    )
    dispatch = vfs.dispatch
    reader = reader_of(vfs) if crossing else None

    async def misses(path: PathSpec) -> bool:
        if _linked(links, path.virtual):
            return False
        # A hit and a searchable glob are keyed below the mount, as its
        # backend answers them.
        home = served
        searchable = covered
        if crossing and view is not None:
            root = view.root_of(path.virtual)
            if root not in asked:
                return False
            home = root.rstrip("/")
            searchable = (
                view.searchable(path.virtual)
                if view.searchable is not None
                else None
            )
        key = mount_key(path.virtual, home)
        if key.lower() in found or not _index_covers(
            path, key, named, searchable, terms
        ):
            return False
        if reader is None:
            return not await files.is_warm(path)
        # Git reads the rendering, which a stored-byte index cannot rule out.
        owner = reader.owner(path.virtual)
        if (
            owner
            and owner.renders
            and owner.renders(get_extension(path.virtual))
        ):
            return False
        held = await dispatched_call(
            dispatch, "read", path, filetype=None, warm=True
        )
        return held is not True

    return misses


@dataclass(frozen=True)
class SearchInputs:
    """The ordinary file inputs with any answers the mount's search can supply."""

    files: CommandFiles
    read: ReadStreamFn
    retained_stat: Callable[[PathSpec], Awaitable[FileStat | None]] | None = (
        None
    )
    listing: Callable[[PathSpec], list[str] | None] | None = None
    refused_operands: frozenset[str] = frozenset()

    def walk(
        self, whole: bool, *, subtree_limit: int | None = None
    ) -> tuple[ReaddirFn, StatFn]:
        readdir, stat = tree_walk(
            self.files.read_tree,
            self.files.readdir,
            self.files.stat,
            whole,
            subtree_limit=subtree_limit,
            listing_for=self.listing,
        )

        async def stated(path: PathSpec) -> FileStat:
            row = (
                None
                if self.retained_stat is None
                else await self.retained_stat(path)
            )
            return await stat(path) if row is None else row

        return readdir, stat if self.retained_stat is None else stated


async def search_inputs(
    files: CommandFiles,
    name: str,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> SearchInputs:
    """Bind grep's or rg's walker and matcher to one search of each scope.

    A grouped answer can supply contents and stat rows through the dispatcher.
    A complete tree answer can also replace listings within its scope.
    Otherwise the normal walk still visits directories and applies its filters.
    A declined grouped query leaves the scope to the existing search hooks.
    """
    fl = FlagView(
        ctx.flags, spec=SPECS["rg"] if name == "rg" else SPECS["grep"]
    )
    if not paths or (
        name == "rg" and (fl.as_bool("files") or fl.as_bool("type_list"))
    ):
        return SearchInputs(files, files.read)
    grep: GrepFlags | None = None
    if name == "grep":
        try:
            grep = parse_grep_flags(fl, False)
        except UsageError as exc:
            logger.debug("grep search left to the scan: %s", exc)
            return SearchInputs(files, files.read)
    walked = grep is None or grep.recursive
    mounts = mounts_of(ctx)
    links = links_of(ctx)
    read, charge = capped_reads(
        files.read,
        paths if walked else [],
        mounts,
        links if grep is not None and grep.dereference else None,
        ctx.charge_walk_read,
    )
    grouped = files.answers("search_files")
    legacy = files.answers("files_containing")
    narrows = legacy or crosses_mounts(ctx)
    lines = files.answers("lines_containing")
    if not (grouped or narrows or lines):
        return SearchInputs(files, read)
    try:
        f = grep if grep is not None else parse_rg_flags(fl)
        if isinstance(f, RgFlags):
            terms, fallback = rg_terms(f, fl, texts, grouped)
        else:
            terms = fallback = grep_terms(f, fl, texts, utf8_locale(ctx.env))
    except UsageError as exc:
        logger.debug("%s search left to the scan: %s", name, exc)
        return SearchInputs(files, read)
    grep_tree = (
        grep is not None and _prune_grep(grep) and not fl.as_paths("file")
    )
    fixed_tree = (
        legacy
        and grep_tree
        and grep is not None
        and grep.fixed_string
        and not grep.ignore_case
    )
    index_only = (
        _index_only_operands(paths, mounts) if grouped and walked else set()
    )
    if terms is None and not fixed_tree and not index_only:
        return SearchInputs(files, read)
    # Without a query the operand walk can classify directories itself.
    probe_dirs = terms is not None or fixed_tree or len(paths) == 1
    dirs = (
        await _directories(files, paths)
        if probe_dirs and walked and (grouped or narrows)
        else []
    )
    root = dirs[0] if len(paths) == 1 and dirs else None
    redirected = current_caller().output_file is not None
    prune_scopes = (
        _independent_scopes(dirs, links, rg=grep is None)
        if not redirected and (grep is None or grep_tree)
        else set()
    )
    batches = (
        await _search_batches(
            files,
            dirs,
            links,
            terms,
            prune_scopes=prune_scopes,
            redirected=redirected,
        )
        if grouped and terms is not None
        else {}
    )

    legacy_tree = None
    tree_batch = None if root is None else batches.get(root.virtual)
    if (
        root is not None
        and tree_batch is None
        and root.virtual in prune_scopes
        and legacy
        and grep is not None
        and grep_tree
    ):
        legacy_tree = await _legacy_tree(
            files, root, grep, fl, texts, terms, links
        )

    if (
        root is not None
        and root.virtual in index_only
        and tree_batch is None
        and legacy_tree is None
    ):
        raise UsageError(f"{name}: {WalkLimitError(root, 0)}")

    named = {p.virtual for p in paths} - {p.virtual for p in dirs}
    missed_scopes = [d for d in dirs if d.virtual not in batches]
    misses = (
        await ruled_out(files, ctx, missed_scopes, named, fallback)
        if legacy_tree is None and narrows and fallback is not None
        else None
    )

    refused_operands: frozenset[str] = frozenset()
    if (
        index_only
        and legacy_tree is None
        and misses is None
        and f.max_count != 0
        and (not isinstance(f, RgFlags) or f.max_depth != 0)
    ):
        # A named file can also be visited under a directory operand.
        independent = _independent_scopes(paths, links, rg=grep is None)
        refused_operands = frozenset(index_only & independent).difference(
            batches
        )

    budget = YieldBudget()
    tree_batches = {
        scope: batch
        for scope, batch in batches.items()
        if scope in prune_scopes and batch.covers_tree
    }
    cached_scope = None
    cached_tree = None

    def listing(path: PathSpec) -> list[str] | None:
        nonlocal cached_scope, cached_tree
        if legacy_tree is not None:
            return legacy_tree.get(path.virtual, [])
        scope = path.virtual
        while scope != "/" and scope not in tree_batches:
            scope = parent(scope)
        batch = tree_batches.get(scope)
        if batch is None or path.virtual in named or not batch.covers_tree:
            cached_scope = None
            cached_tree = None
            return None
        if cached_scope != scope:
            # Release the previous listings before building the next tree.
            cached_tree = None
            cached_scope = scope
            cached_tree = _candidate_tree(scope, batch.paths, links)
        if cached_tree is None:
            return None
        return cached_tree.get(path.virtual, [])

    pruned = listing if legacy_tree is not None or tree_batches else None
    if terms is None or legacy_tree is not None:
        return SearchInputs(
            files,
            read,
            listing=pruned,
            refused_operands=refused_operands,
        )

    drops_mark = isinstance(f, RgFlags) and f.encoding != "none"
    needs_size = isinstance(f, RgFlags) and f.max_filesize is not None
    if not batches and misses is None and not lines:
        return SearchInputs(files, read, refused_operands=refused_operands)

    covered = (
        mounts.searchable(dirs[0].virtual)
        if batches and mounts is not None and mounts.searchable is not None
        else None
    )
    home = mount_root(ctx)
    writes = own_output(ctx)
    scopes_by_depth = [
        (scope.rstrip("/") + "/", batches[scope])
        for scope in sorted(batches, key=len, reverse=True)
    ]

    def batch_for(path: PathSpec) -> FileBatch | None:
        return next(
            (
                batch
                for prefix, batch in scopes_by_depth
                if path.virtual.startswith(prefix)
            ),
            None,
        )

    async def retained_stat(path: PathSpec) -> FileStat | None:
        batch = batch_for(path)
        if batch is None or path.virtual not in batch.paths:
            return None
        await budget.run()
        row = await batch.stat(path)
        if (
            needs_size
            and row is not None
            and row.type is FileType.FILE
            and row.size is None
        ):
            return None
        return row

    async def narrowed(path: PathSpec) -> ByteSource | None:
        if _linked(links, path.virtual):
            return None
        batch = batch_for(path)
        if batch is not None:
            if writes(path):
                return None
            if path.virtual in batch.paths:
                # The ordinary fallback uses the same idempotent read charge.
                charge(path, batch.candidates_current(path))
                return await batch.read(path)
            key = mount_key(path.virtual, home)
            if (
                _index_covers(path, key, named, covered, terms)
                and batch.candidates_current(path)
                and not await files.is_warm(path)
                and batch.candidates_current(path)
            ):
                return b""
            return None
        if misses is not None and await misses(path):
            return b""
        if not lines or fallback is None or await files.is_warm(path):
            return None
        charge(path, False)
        return await _candidate_lines(files, path, fallback, drops_mark)

    return SearchInputs(
        files,
        candidate_reads(read, narrowed),
        retained_stat if batches else None,
        pruned,
        refused_operands,
    )
