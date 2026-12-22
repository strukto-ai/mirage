import logging
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Mapping,
    Sequence,
)
from contextlib import aclosing
from dataclasses import dataclass
from functools import partial

from mirage.commands.builtin.types import ExecAction
from mirage.commands.builtin.utils.links import (
    landing_root,
    links_of,
    mounts_of,
    stdin_link,
)
from mirage.commands.builtin.utils.paths import (
    dot_refusal,
    link_follow,
    stat_or_enoent,
    vfs_stat_path,
)
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.constants import OPERAND
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.core.generic import find_eval
from mirage.core.generic import types as find_types
from mirage.core.generic.find import (
    TreeCursor,
    folder_test,
    modified_ts,
    walk_find,
)
from mirage.core.generic.find_eval import printf_kind
from mirage.errors.constants import MISS_ERRORS
from mirage.errors.fs import fs_strerror, strerror_of, walk_refusal
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition
from mirage.io.stream import OutputStream
from mirage.io.types import ByteSource, IOResult, PathRecord
from mirage.rs.find import FindExpr, parse_find_expression
from mirage.shell.bytes import utf8_locale
from mirage.types import (
    FileStat,
    FileType,
    Follow,
    LineFacts,
    PathSpec,
    ReaddirFn,
)
from mirage.utils.path import resolve_path, respell_one, respell_raw
from mirage.utils.quote import quote_arg
from mirage.workspace.planner.constants import WALK_ROWS
from mirage.workspace.planner.walk import (
    ReadTree,
    SiblingReads,
    WalkBudget,
    WalkTree,
    lists_locally,
    tree_walk,
)

logger = logging.getLogger(__name__)


def parse_find_args(
    texts: tuple[str, ...],
    *,
    find: FindExpr | None = None,
    name: str | None = None,
    type: str | None = None,
    size: str | None = None,
    mtime: str | None = None,
    maxdepth: str | None = None,
    iname: str | None = None,
    path: str | None = None,
    mindepth: str | None = None,
    empty: bool = False,
) -> find_types.FindArgs:
    """The walk's arguments, from the line's expression or from flags.

    Args:
        texts (tuple[str, ...]): the expression words, read by mirage-rs
            when no parsed expression comes with them.
        find (FindExpr | None): the expression the executor parsed once
            for the line.
        name (str | None): ``-name`` as a flag.
        type (str | None): ``-type`` as a flag.
        size (str | None): ``-size`` as a flag.
        mtime (str | None): ``-mtime`` as a flag.
        maxdepth (str | None): ``-maxdepth`` as a flag.
        iname (str | None): ``-iname`` as a flag.
        path (str | None): ``-path`` as a flag.
        mindepth (str | None): ``-mindepth`` as a flag.
        empty (bool): ``-empty`` as a flag.
    """
    if find is not None or texts:
        expr = find if find is not None else parse_find_expression(texts)
        return find_types.FindArgs(
            min_size=expr.min_size,
            max_size=expr.max_size,
            mtime_min=expr.mtime_min,
            mtime_max=expr.mtime_max,
            maxdepth=expr.maxdepth,
            mindepth=expr.mindepth,
            empty=expr.uses_empty,
            tree=expr.tree,
            depth_first=expr.depth_first,
        )
    words = [
        word
        for flag, value in (
            ("-maxdepth", maxdepth),
            ("-mindepth", mindepth),
            ("-size", size),
            ("-mtime", mtime),
        )
        if value is not None
        for word in (flag, value)
    ]
    limits = parse_find_expression(words) if words else FindExpr()
    return find_types.FindArgs(
        name=name,
        iname=iname,
        path_pattern=path,
        type=type,
        min_size=limits.min_size,
        max_size=limits.max_size,
        mtime_min=limits.mtime_min,
        mtime_max=limits.mtime_max,
        maxdepth=limits.maxdepth,
        mindepth=limits.mindepth,
        empty=empty,
    )


def _matched_path(row: str, search: PathSpec) -> PathSpec:
    virtual = find_eval.unrespell_raw(
        row, search.virtual, search.raw_path or search.virtual
    )
    return PathSpec(
        virtual=virtual,
        directory=virtual.rsplit("/", 1)[0] or "/",
        vfs_path=virtual.strip("/"),
        resolved=True,
        raw_path=row,
    )


async def _missing_start_detail(
    search: PathSpec, stat: Callable[[PathSpec], Awaitable[FileStat]]
) -> str:
    """The strerror of a start point ``stat_path`` found nothing at.

    ``stat_path`` answers None for both ways a lookup fails, because every
    other caller of it treats them alike, while GNU names the one its stat
    met. So the mount's own stat is asked which, on the failure path only:
    a start point under a plain file is ENOTDIR.

    Args:
        search (PathSpec): the start point, as the operand named it.
        stat (Callable[[PathSpec], Awaitable[FileStat]]): the mount's stat.
    """
    try:
        await stat(search)
    except NotADirectoryError:
        return posix_phrase(FsCondition.ENOTDIR)
    except MISS_ERRORS:
        return posix_phrase(FsCondition.ENOENT)
    return posix_phrase(FsCondition.ENOENT)


def start_point_results(
    search_path: PathSpec,
    start: FileStat,
    args: find_types.FindArgs,
    tree: find_types.PredNode,
    reached: list[int] | None = None,
) -> list[str]:
    """Results for a start point that is not a directory.

    GNU reports a non-directory start point when it matches the
    expression and walks nothing, because there is no subtree to
    descend. The entry sits at depth 0 and tests as ``f``, offering its
    own size and mtime to ``-size``, ``-mtime`` and ``-empty``.

    Asking a backend to walk one instead is what this replaces, and
    every backend answered differently: an object store listed the key
    as a prefix and returned nothing, Graph 404'd on the children of a
    file, and Box raised ENOTDIR.

    Args:
        search_path (PathSpec): the start point, as the operand named it.
        start (FileStat): the start point's own stat.
        args (FindArgs): parsed find expression.
        tree (PredNode): the predicate tree bound to the start point.
        reached (list[int] | None): receives the places of the actions
            the start point reached, in order.
    """
    results: list[str] = []
    ts = None
    if args.mtime_min is not None or args.mtime_max is not None:
        ts = modified_ts(start.modified)
        if ts is None:
            return results
        if args.mtime_min is not None and ts < args.mtime_min:
            return results
        if args.mtime_max is not None and ts > args.mtime_max:
            return results
    elif find_eval.tree_has_time(tree):
        ts = modified_ts(start.modified)
        if ts is None:
            tree = find_eval.time_tests_failing(tree)
    empty = None
    if args.empty:
        # GNU -empty matches only a size-0 regular file here; a device
        # start point is never empty-eligible.
        empty = start.size == 0 if start.type is FileType.FILE else False
    find_eval.emit_start_path(
        results,
        "/" + search_path.virtual.strip("/"),
        find_eval.start_basename(search_path),
        kind=printf_kind(start),
        is_empty=empty,
        exists=True,
        tree=tree,
        maxdepth=args.maxdepth,
        mindepth=args.mindepth,
        size=start.size,
        min_size=args.min_size,
        max_size=args.max_size,
        mtime=ts,
        stat=start,
        reached=reached,
    )
    return results


@dataclass(frozen=True, slots=True)
class FindFlags:
    name: str | None = None
    type: str | None = None
    size: str | None = None
    mtime: str | None = None
    maxdepth: str | None = None
    iname: str | None = None
    path: str | None = None
    mindepth: str | None = None
    empty: bool = False
    follow: bool = False


def parse_flags(flags: Mapping[str, FlagValue]) -> FindFlags:
    fl = FlagView(flags, spec=SPECS["find"])
    return FindFlags(
        name=fl.as_str("name"),
        type=fl.as_str("type"),
        size=fl.as_str("size"),
        mtime=fl.as_str("mtime"),
        maxdepth=fl.as_str("maxdepth"),
        iname=fl.as_str("iname"),
        path=fl.as_str("path"),
        mindepth=fl.as_str("mindepth"),
        empty=fl.as_bool("empty"),
        # The last of -H, -L and -P decides, as in GNU; only -L follows
        # the links the walk meets, and -follow is -L wherever it is.
        follow=fl.typed_order("H", "L", "P")[-1:] == ["L"]
        or fl.as_bool("follow"),
    )


def execdir_refusal(
    expr: FindExpr | None, env: Mapping[str, str] | None, utf8: bool
) -> str | None:
    """GNU find's refusal of ``-execdir`` while the PATH it hands its
    commands holds the working directory (``.`` or an empty entry) or a
    relative entry, the first such entry named; None when it runs. GNU
    refuses before it walks, so the line refuses it once, whichever
    mounts the walk would cross.

    Args:
        expr (FindExpr | None): the line's parsed expression.
        env (Mapping[str, str] | None): the environment find runs in.
        utf8 (bool): the line runs under a UTF-8 locale.
    """
    if expr is None or env is None or "PATH" not in env:
        return None
    if not any(
        isinstance(action, ExecAction) and action.in_dir
        for action in expr.actions
    ):
        return None
    for entry in env["PATH"].split(":"):
        if entry in ("", "."):
            return (
                "find: The current directory is included in the PATH"
                " environment variable, which is insecure in combination"
                " with the -execdir action of find.  Please remove the"
                ' current directory from your $PATH (that is, remove ".",'
                " doubled colons, or leading or trailing colons)\n"
            )
        if not entry.startswith("/"):
            return (
                f"find: The relative path {quote_arg(entry, utf8)} is"
                " included in the PATH environment variable, which is"
                " insecure in combination with the -execdir action of"
                " find.  Please remove that entry from $PATH\n"
            )
    return None


def _streams(
    args: find_types.FindArgs,
    expression: find_types.PredNode,
    follows: bool,
    bounded: bool,
) -> bool:
    """Whether a walk of these options that prunes nothing can take a
    streamed subtree read (``walk_tree``): one no ``-maxdepth``, ``-L`` or
    ``-xdev`` bounds, whose expression reads no more than names, types and
    paths, so a listing's rows answer every test, and that deletes
    nothing as it goes.

    Args:
        args (find_types.FindArgs): the parsed options.
        expression (find_types.PredNode): their predicate tree.
        follows (bool): ``-L``.
        bounded (bool): ``-xdev`` or ``-mount``.
    """
    if follows or bounded or args.maxdepth is not None:
        return False
    if any(
        bound is not None
        for bound in (
            args.min_size,
            args.max_size,
            args.mtime_min,
            args.mtime_max,
        )
    ):
        return False
    return not (
        find_eval.tree_has_empty(expression)
        or find_eval.tree_reads_stat(expression)
        or find_eval.tree_reads_link(expression)
        or find_eval.tree_deletes(expression)
    )


async def find_generic(
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
    *,
    readdir: Callable[..., Awaitable[list[str]]],
    stat: Callable[..., Awaitable[FileStat]],
    read_tree: ReadTree | None = None,
    whole: bool = False,
    walk_tree: WalkTree | None = None,
    hint_depth: bool = False,
) -> tuple[ByteSource | None, IOResult]:
    """Run find by walking readdir/stat; mirrors findGeneric.

    GNU find walks every start point in operand order, names each one it
    cannot stat, keeps going with the rest, and exits 1; results print
    under the operand as typed, and each diagnostic goes out where the
    walk met it, among the rows.

    Args:
        paths (list[PathSpec]): Glob-resolved start points.
        texts (list[str]): The raw expression words.
        ctx (Context): Flags and namespace
            facts (stat_path, links) from the dispatcher.
        readdir (Callable): Bound readdir called as ``readdir(p)``.
        stat (Callable): Bound overlaid stat called as ``stat(p)``.
        read_tree (ReadTree | None): directory rows supplied by the dispatcher.
        whole (bool): the mount can answer an unbounded subtree.
        walk_tree (WalkTree | None): the mount's subtree read streamed
            in a walk's order, taken for a walk whose expression reads
            no more than a listing gives (``_streams``) where no link
            stands below the start point. A capped walk with room for
            more than one subtree buffer can use the stream to build
            each folder's listing before charging the walk budget.
        hint_depth (bool): the bound listings accept traversal depth advice.
    """
    parsed = parse_flags(ctx.flags)
    flags = FlagView(ctx.flags, spec=SPECS["find"])
    bounded = flags.as_bool("xdev") or flags.as_bool("mount")
    mounts = mounts_of(ctx)
    stat_path = vfs_stat_path(ctx.vfs)
    links = links_of(ctx)
    follows_operands = _start_follow(flags) is not Follow.NONE
    searches = (
        paths if paths else [PathSpec(virtual="/", directory="/", vfs_path="")]
    )
    args = parse_find_args(
        tuple(texts),
        find=ctx.find,
        name=parsed.name,
        type=parsed.type,
        size=parsed.size,
        mtime=parsed.mtime,
        maxdepth=parsed.maxdepth,
        iname=parsed.iname,
        path=parsed.path,
        mindepth=parsed.mindepth,
        empty=parsed.empty,
    )
    expression = find_eval.args_to_tree(args)
    # A walk that prunes reads a level at a time, as GNU's lists each
    # folder it enters: a whole or streamed subtree read would list the
    # folders it prunes, which it never opens (a ``-prune`` under
    # ``-depth`` prunes nothing).
    prunes = find_eval.tree_has_prune(expression) and not args.depth_first
    subtrees = whole and args.maxdepth is None and not prunes
    tests = (
        {
            search.virtual.rstrip("/"): folder_test(search, args)
            for search in searches
        }
        if prunes
        else {}
    )
    # A walk that knows which folders it opens as it lists them can list
    # several at once. Every action waits for the walk to end but -quit,
    # which ends it.
    lists_ahead = not find_eval.tree_has(expression, (find_types.Quit,)) and (
        subtrees
        or not (
            bounded
            or parsed.follow
            or None in tests.values()
            or (
                args.maxdepth is not None
                and find_eval.tree_has_empty(expression)
            )
        )
    )
    batch = lists_ahead and args.maxdepth is not None
    local = any(lists_locally(mounts, search) for search in searches)
    reads = SiblingReads(
        mounts.concurrent_reads
        if mounts and lists_ahead and (batch or not local)
        else None,
        maxdepth=args.maxdepth,
        enters=lambda search, virtual, row: (
            (opens := tests.get(search.virtual.rstrip("/"))) is None
            or opens(virtual, row)
        ),
        whole=subtrees,
    )
    if stat_path is not None:
        stat_path = reads.stats(
            stat_path,
            [
                search
                for search in searches
                if search.walk_error is None
                and (links is None or links.stat_at(search.virtual) is None)
            ],
        )
    shared = tree_walk(read_tree, readdir, stat, subtrees, reads=reads)
    streams = (
        walk_tree is not None
        and not prunes
        and _streams(args, expression, bool(parsed.follow), bounded)
    )
    records: list[PathRecord] = []
    io = IOResult(records=records)

    utf8 = utf8_locale(ctx.env)

    def say(line: str) -> None:
        io.add_stderr((line + "\n").encode())
        io.exit_code = 1

    async def stream() -> AsyncIterator[bytes]:
        stopped: list[str] = []
        for run, search in enumerate(searches):
            if stopped:
                break
            label = f"find: {quote_arg(search.raw_path, utf8)}: "
            if search.walk_error is not None:
                # The walk refused the start point before find ran (the
                # empty name, a link loop), and every probe below goes by
                # the path it simplifies to.
                say(
                    label
                    + (
                        fs_strerror(walk_refusal(search))
                        or posix_phrase(FsCondition.ENOENT)
                    )
                )
                continue
            # GNU stats every start point: only a directory has a subtree,
            # anything else is reported as itself, and nothing at all is a
            # diagnostic. stat_path asks both channels a backend can answer
            # on, so a directory that exists only as its children still
            # reports as one and None means nothing is there; without one
            # (outside a workspace) the walk decides.
            start: FileStat | None = None
            if stat_path is not None:
                # A start point's own `.` and `..` resolve first, link or
                # not: the lookup below asks about the path they simplify to.
                refusal = await dot_refusal(
                    partial(stat_or_enoent, stat_path),
                    search,
                    link_follow(links),
                )
                if refusal is not None:
                    say(
                        label
                        + (
                            fs_strerror(refusal)
                            or posix_phrase(FsCondition.ENOENT)
                        )
                    )
                    continue
            # Standard input's names are Linux's links to its descriptor,
            # which a line that does not follow its operands reports as the
            # links they are.
            standing = (
                None if follows_operands else stdin_link(search, ctx.stdin)
            )
            # A symlink start point is walked as itself.
            if standing is not None or (
                stat_path is not None
                and (links is None or links.stat_at(search.virtual) is None)
            ):
                try:
                    start = (
                        standing
                        if standing is not None or stat_path is None
                        else await stat_path(search)
                    )
                except OSError as err:
                    # A start point the dispatcher refuses to stat is GNU's
                    # own diagnostic for it, quoted like a missing one
                    # (`find: 'P': Permission denied`), not an escaped error.
                    detail = fs_strerror(err)
                    if detail is None:
                        raise
                    say(label + detail)
                    continue
                if start is None:
                    say(label + await _missing_start_detail(search, stat))
                    continue
                if start.type != FileType.DIRECTORY:
                    # POSIX reads `x/` as `x/.`, so an operand typed with a
                    # trailing slash has to name a directory; GNU refuses
                    # the rest with ENOTDIR rather than reporting the entry.
                    if search.raw_path.endswith("/"):
                        say(label + posix_phrase(FsCondition.ENOTDIR))
                        continue
                    # `-path` matches the row as printed, so Path nodes
                    # carry the operand's spelling; the walk stamps its own
                    # tree inside walk_find.
                    tree = find_eval.bind_tree(
                        find_eval.args_to_tree(args),
                        "",
                        search.virtual,
                        search.raw_path,
                    )
                    await find_eval.prime_regexes(
                        tree, ["/" + search.virtual.strip("/")]
                    )
                    found: list[int] = []
                    for row in respell_raw(
                        start_point_results(search, start, args, tree, found),
                        search.virtual,
                        search.raw_path,
                    ):
                        yield (row + "\n").encode()
                        records.append(
                            PathRecord(
                                _matched_path(row, search),
                                run,
                                actions=tuple(found) or None,
                            )
                        )
                    if find_eval.quit_fired(tree):
                        stopped.append(search.virtual)
                    continue
            unreadable: list[str] = []
            unstatted: dict[str, Exception] = {}
            loops: list[tuple[str, str]] = []
            home = (
                landing_root(mounts, links, search.virtual)
                if bounded and mounts is not None
                else None
            )

            def stays(virtual: str) -> bool:
                return (
                    mounts is None
                    or landing_root(mounts, links, virtual) == home
                )

            heard = [0, 0, 0]

            def met() -> list[str]:
                """What the walk met since last asked: a directory it may
                not open, an entry it could not stat, a loop."""
                failed = list(unstatted.items())
                lines = [
                    f"find: {quote_arg(shown, utf8)}: Permission denied"
                    for shown in respell_raw(
                        unreadable[heard[0] :], search.virtual, search.raw_path
                    )
                ]
                for path, exc in failed[heard[1] :]:
                    shown = respell_one(path, search.virtual, search.raw_path)
                    lines.append(
                        f"find: {quote_arg(shown, utf8)}: {strerror_of(exc)}"
                    )
                for path, above in loops[heard[2] :]:
                    inner = respell_one(path, search.virtual, search.raw_path)
                    outer = respell_one(above, search.virtual, search.raw_path)
                    lines.append(
                        "find: File system loop detected; "
                        f"{quote_arg(inner, utf8)} is part of the same file "
                        f"system loop as {quote_arg(outer, utf8)}."
                    )
                heard[:] = [len(unreadable), len(failed), len(loops)]
                return lines

            budget = WalkBudget(search, mounts)
            # An operand can arrive with a link in its spelling already followed.
            listing_depth = (
                args.maxdepth
                if hint_depth
                and batch
                and not prunes
                and not follows_operands
                and resolve_path(search.raw_path, ctx.cwd.virtual)
                == (search.virtual.rstrip("/") or "/")
                else None
            )

            async def listing(
                read: ReaddirFn, path: PathSpec, depth: int
            ) -> list[str]:
                remaining_depth = (
                    1 if listing_depth is None else listing_depth - depth
                )
                return await budget.listing(
                    read, path, remaining_depth=remaining_depth
                )

            reached: dict[str, tuple[int, ...]] = {}
            batches = None
            bound = budget.listing_limit(search.virtual) if streams else None
            if (
                walk_tree is not None
                and streams
                and start is not None
                and start.type == FileType.DIRECTORY
                and (links is None or not links.subtree(search.virtual))
                and (
                    bound is None
                    or (
                        bound > WALK_ROWS + 1
                        and not find_eval.tree_has(
                            expression, (find_types.Quit,)
                        )
                    )
                )
            ):
                try:
                    if (
                        read_tree is None
                        or await reads.ahead(read_tree, search) is None
                    ):
                        batches = await walk_tree(search, bound)
                except (
                    PermissionError,
                    FileNotFoundError,
                    NotADirectoryError,
                ) as exc:
                    # Listed folder by folder instead, where the failure
                    # is named for the directory it meets.
                    logger.debug(
                        "find: no streamed walk of %s: %s", search.virtual, exc
                    )
            cursor = (
                None
                if batches is None
                else TreeCursor(search.virtual, batches)
            )
            capped = cursor is not None and bound is not None
            list_dir, entry_stat = (
                tree_walk(read_tree, readdir, stat, False)
                if capped
                else shared
            )
            if cursor is not None and capped:
                list_dir = cursor.levels(list_dir, WALK_ROWS)
            walked = walk_find(
                search,
                readdir=list_dir,
                stat=(
                    entry_stat if cursor is None else cursor.stat(entry_stat)
                ),
                args=args,
                follow=links if parsed.follow else None,
                unreadable=unreadable,
                unstatted=unstatted,
                root=start,
                loops=loops,
                enters=stays if home is not None else None,
                listing=listing,
                links=links,
                stopped=stopped,
                reached=reached,
                walked=None
                if cursor is None or bound is not None
                else cursor.children,
            )
            # GNU names a directory it may not open in the walk's own
            # order, after the directory's own row, and exits 1 like a
            # start point it could not read.
            try:
                async with aclosing(walked) as runs:
                    async for keys in runs:
                        rows = [
                            (
                                respell_one(
                                    key, search.virtual, search.raw_path
                                ),
                                reached.pop(key, None),
                            )
                            for key in keys
                        ]
                        if rows:
                            yield "".join(
                                f"{row}\n" for row, _ in rows
                            ).encode()
                        records.extend(
                            PathRecord(
                                _matched_path(row, search),
                                run,
                                actions=actions,
                            )
                            for row, actions in rows
                        )
                        for line in met():
                            say(line)
            finally:
                if cursor is not None:
                    await cursor.close()
            for line in met():
                say(line)
            for line in budget.stopped:
                say(f"find: {line}")

    return OutputStream(stream(), reads.aclose), io


def _start_follow(fl: FlagView) -> Follow:
    """How a find line follows a start point that is a link: under ``-H``
    or ``-L``, the last of ``-P``, ``-H`` and ``-L`` typed before the first
    start point, where GNU reads them (findutils 4.10).

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
    """
    follows = Follow.NONE
    for name, _ in fl.occurrences(OPERAND, "P", "H", "L"):
        if name == OPERAND:
            break
        follows = Follow.NONE if name == "P" else Follow.LAST
    return Follow.LAST if fl.as_bool("follow") else follows


def facts(fl: FlagView, operands: Sequence[str | PathSpec]) -> LineFacts:
    """A find line walks every mount below its start points, and follows
    them as ``_start_follow`` says.

    Args:
        fl (FlagView): spec-validated view over the raw flag kwargs.
        operands (Sequence[str | PathSpec]): the line's operands.
    """
    return LineFacts(follows=_start_follow(fl), walks=True, reads_subtree=True)
