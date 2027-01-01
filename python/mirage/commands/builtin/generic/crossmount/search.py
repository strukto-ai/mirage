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

import time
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
from dataclasses import dataclass, replace
from functools import partial
from typing import cast

from mirage.commands.builtin.constants import (
    NOTHING_SEARCHED,
    OPERAND_CONCURRENCY,
)
from mirage.commands.builtin.generic.crossmount.fanout.exit import (
    combined_exit,
)
from mirage.commands.builtin.generic.crossmount.scopes import (
    crosses_owners,
    indexed_link_names,
    owned_scopes,
)
from mirage.commands.builtin.generic.crossmount.types import (
    CrossResult,
    OperandOrigin,
    OwnedScope,
    RunSingle,
)
from mirage.commands.builtin.generic.crossmount.utils import (
    operand_output,
    run_separator,
)
from mirage.commands.builtin.generic.grep import (
    GrepResult,
    after_warnings,
    ends_early,
    filename_mode,
    line_warnings,
    parse_flags,
    search_target_admitted,
)
from mirage.commands.builtin.generic.rg import (
    RgResult,
    between_files,
    filters_files,
    haystacks,
    ignore_reader,
    ignore_rules,
    is_implicit_cwd,
    label_flags,
    maps_ahead,
    maps_files,
    rg_type_listing,
    runs_parallel,
    sort_haystacks,
    walk_filter,
)
from mirage.commands.builtin.generic.rg import (
    parse_flags as parse_rg_flags,
)
from mirage.commands.builtin.grep_pattern import (
    compile_pattern,
    pattern_arg,
    pattern_arguments,
)
from mirage.commands.builtin.grep_select import dir_admitted, excluded_by
from mirage.commands.builtin.rg_glob import IgnoreStack
from mirage.commands.builtin.rg_scan import (
    Haystack,
    WalkFilter,
    listed_rules,
    root_stack,
    walk_error_line,
    walk_haystacks,
)
from mirage.commands.builtin.rg_search import Totals, split_footer
from mirage.commands.builtin.rg_stream import format_totals, open_rg
from mirage.commands.builtin.types import GrepFlags, RgFlags
from mirage.commands.builtin.utils.links import (
    LinkResolver,
    link_view,
    mount_view,
)
from mirage.commands.builtin.utils.output import format_records
from mirage.commands.builtin.utils.stream import is_stdin
from mirage.commands.errors import IncompatibleSearchGrammar
from mirage.commands.spec import SPECS
from mirage.commands.spec.builtins import SearchName
from mirage.commands.spec.flag_view import (
    FlagBag,
    FlagView,
    spec_flag_names,
)
from mirage.commands.spec.types import FlagValue
from mirage.concurrency.limiter import bounded_map_stream
from mirage.context.session_context import current_caller, with_caller
from mirage.errors.constants import FS_ERRORS
from mirage.errors.render import fs_error_line
from mirage.errors.types import StoreError
from mirage.io import IOResult
from mirage.io.stream import close_quietly
from mirage.io.types import materialize
from mirage.io.yield_budget import YieldBudget
from mirage.rs.regex import LineRegex
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import byte_view, encode_text
from mirage.shell.console import Channel
from mirage.shell.console.utils import interleaved
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.path import parent
from mirage.workspace.files import Files
from mirage.workspace.planner.walk import WalkBudget


@dataclass(frozen=True, slots=True, kw_only=True)
class SearchRequest:
    """Prepared operands and occurrence-aware options for one search."""

    name: SearchName
    paths: Sequence[PathSpec]
    texts: Sequence[str]
    flags: Mapping[str, FlagValue]


@dataclass(frozen=True, slots=True, kw_only=True)
class SearchContext:
    """Session files and native execution with standard input bound."""

    dispatch: DispatchFn
    run_native: RunSingle
    files: Files | None
    cwd: str
    utf8: bool
    requires_file_scopes: Callable[[str], bool] | None = None
    searches_whole: Callable[[str], bool] | None = None
    operand_origin: OperandOrigin | None = None


def searches_apart(name: str, flags: Mapping[str, FlagValue]) -> bool:
    """Whether a search each mount makes of its own part finds what one
    search of them all does: not where rg orders the files of the whole walk,
    counts its depth from the operand or judges a path from there, nor where
    it searches nothing.

    Args:
        name (str): grep or rg.
        flags (Mapping[str, FlagValue]): the options, by the builtin's names.
    """
    if name != "rg":
        return True
    view = FlagView(flags, spec=SPECS["rg"])
    rg = parse_rg_flags(view)
    return not (
        rg.type_list
        or rg.sort is not None
        or rg.max_depth is not None
        or rg.follow
        or rg.one_file_system
        or filters_files(rg)
        or view.raw("ignore_file")
    )


_RECORD_SWITCHES = frozenset({"ignore_case", "line_number"})


def _separates_grep_records(request: SearchRequest, view: FlagView) -> bool:
    """Whether the runs of this grep print plain records that a run's
    missing final newline must not join to the next run's first record.

    Only a plain grep qualifies: a pattern operand, two or more path
    operands, none of them standard input, and no option but -i and -n.
    Any other option keeps the runs' bytes as they are.

    Args:
        request (SearchRequest): the search as the line asked for it.
        view (FlagView): its options, read through grep's spec.
    """
    if request.name != "grep" or not request.texts or len(request.paths) < 2:
        return False
    if any(is_stdin(path) for path in request.paths):
        return False
    typed = view.typed_order(*spec_flag_names(SPECS["grep"]))
    return _RECORD_SWITCHES.issuperset(typed)


def _admit_grep(
    flags: GrepFlags,
    path: PathSpec,
    info: FileStat,
    excluded: Callable[[str], bool] | None,
) -> bool:
    if info.type == FileType.DIRECTORY:
        return dir_admitted(path.virtual, flags.filters)
    return (
        info.type == FileType.FILE
        and search_target_admitted(flags, path, info, walked=True)
        and (excluded is None or not excluded(path.virtual))
    )


def _admit_rg(
    root: str, vfs: Files | None, rg: RgFlags, walk: WalkFilter
) -> Callable[[PathSpec, FileStat], Awaitable[bool]]:
    """Filter the way to each nested mount as one walk from the operand.

    Args:
        root (str): the operand searched by a registered command.
        vfs (Files | None): the session's files.
        rg (RgFlags): the walk's ignore settings.
        walk (WalkFilter): ripgrep's filter for walked directories.
    """
    reader = ignore_reader(vfs, root)
    sources = rg.ignore_sources
    stacks: dict[str, IgnoreStack] = {}

    async def admit(path: PathSpec, _info: FileStat) -> bool:
        directory = parent(path.virtual)
        name = path.virtual.rpartition("/")[2]
        if reader is None or not (sources.vcs or sources.dot):
            return walk.admits(path.virtual, name, True)
        if directory not in stacks:
            stack = stacks.get(parent(directory))
            if stack is None:
                stack = await root_stack(directory, sources, reader)
            own = await listed_rules(directory, sources, reader)
            stacks[directory] = stack if own is None else stack.within(own)
        verdict = stacks[directory].verdict(path.virtual, True)
        return walk.admits(path.virtual, name, True, verdict)

    return admit


def _operand_stats(
    paths: list[PathSpec], dispatch: DispatchFn, workers: int
) -> AsyncGenerator[FileStat | OSError, None]:
    """Each operand's own stat, not following a link, asked ahead of the
    walks, at most ``workers`` out at once, and answered in operand order
    as each lands: the row, or the error the stat met.

    Args:
        paths (list[PathSpec]): the operands.
        dispatch (DispatchFn): the command's dispatcher.
        workers (int): how many are asked together; one is asked as the
            last answer is taken.
    """

    async def stat_of(path: PathSpec) -> FileStat | OSError:
        try:
            info, _ = await dispatch("stat", path, nofollow=True)
        except FS_ERRORS as exc:
            return exc
        return cast(FileStat, info)

    async def asked() -> AsyncIterator[PathSpec]:
        for path in paths:
            yield path

    return bounded_map_stream(asked(), stat_of, workers)


async def _in_place(
    output: AsyncGenerator[bytes, None],
    run: IOResult,
    noted: bytes,
    say: Callable[[bytes], None],
    cut: Callable[[bytes], bytes] | None = None,
) -> AsyncGenerator[bytes, None]:
    """One run's output. Each message of the run is said ahead of the output
    that follows it.

    Args:
        output (AsyncGenerator[bytes, None]): the run's output, closed with
            this.
        run (IOResult): its result.
        noted (bytes): the diagnostics every run repeats as it starts, which
            the search says once itself.
        say (Callable[[bytes], None]): says a message of the search's.
        cut (Callable[[bytes], bytes] | None): cuts the footer off the whole
            output, held until the run has ended. None for a run without one.
    """
    held: deque[tuple[Channel, bytes]] = deque()

    def hear(message: bytes) -> None:
        nonlocal noted
        say(message.removeprefix(noted))
        noted = b""

    try:
        async with (
            aclosing(output),
            aclosing(interleaved(output, run)) as pairs,
        ):
            async for channel, data in pairs:
                if cut is not None:
                    held.append((channel, data))
                elif channel is Channel.STDERR:
                    hear(data)
                else:
                    yield data
        if cut is not None:
            printed = [
                data for channel, data in held if channel is Channel.STDOUT
            ]
            left = len(cut(b"".join(printed)))
            budget = YieldBudget()
            while held:
                await budget.run()
                channel, data = held.popleft()
                if channel is Channel.STDERR:
                    hear(data)
                elif left > 0:
                    yield data[:left]
                    left -= len(data)
    finally:
        for channel, data in held:
            if channel is Channel.STDERR:
                hear(data)
        if run.stderr is not None:
            hear(await materialize(run.stderr))


async def run_search(
    request: SearchRequest, context: SearchContext
) -> CrossResult:
    """Compose the registered search handlers, preserving operand order.

    Recursive search delegates only scopes whose backend owns every entry.
    A search with global walk state (rg sorting, depth and link following)
    uses its existing metadata walker before delegating selected files.
    Content always stays with the registered handler.

    Args:
        request (SearchRequest): prepared search inputs, borrowed until the
            output stream closes.
        context (SearchContext): session-specific operations and settings.
    """
    name = request.name
    paths = request.paths
    texts = request.texts
    flags = request.flags
    dispatch = context.dispatch
    vfs = context.files
    cwd = context.cwd
    links = link_view(vfs)
    mounts = mount_view(vfs)
    started = time.perf_counter()
    view = FlagView(flags, spec=SPECS[name])
    grep = parse_flags(view, never_match=False) if name == "grep" else None
    rg = parse_rg_flags(view) if name == "rg" else None
    if rg is not None and (listing := rg_type_listing(rg)) is not None:
        return listing
    if grep is not None and ends_early(grep, pattern_arg(texts, view)):
        # It looks at no operand, so a run on none of them says all the
        # line does.
        stdin = PathSpec.from_str_path("/dev/stdin")
        return await context.run_native(
            name, [stdin], list(texts), FlagBag(flags)
        )
    link_names = (
        indexed_link_names(links)
        if links is not None
        and (grep and grep.dereference or rg and rg.follow)
        else None
    )
    # --ignore-file's rules judge every walked file, the ones a nested
    # mount turns into operands of their own runs too; each run reads
    # them again, so a file that could not be read is noted once, here.
    notes: list[str] = []
    ignores = (
        await ignore_rules(view, dispatch, notes) if rg is not None else None
    )
    nested = bool(
        mounts is not None
        and any(mounts.descendants(p.virtual) for p in paths)
    )
    # A link that is followed can change the owner without appearing in the
    # mount table. rg passes over any other.
    linked = (
        rg is not None
        and link_names is not None
        and any(any(link_names(p.virtual)) for p in paths)
    )
    operand_origin = context.operand_origin
    followed = operand_origin is not None and any(
        operand_origin(path) is not None for path in paths
    )
    planned = rg is not None and (
        linked
        or followed
        or rg.sort is not None
        or (
            nested
            and (
                rg.max_depth is not None
                or rg.follow
                or rg.one_file_system
                or filters_files(rg)
                or not (ignores is None or ignores.empty)
            )
        )
    )
    matcher: LineRegex | None = None
    if grep is not None:
        pattern = pattern_arg(texts, view)
        if pattern is not None:
            with after_warnings(view):
                matcher = compile_pattern(
                    byte_view(pattern, context.utf8),
                    grep.ignore_case,
                    grep.fixed_string,
                    grep.whole_word,
                    grep.syntax,
                    context.utf8,
                    grep.line_regexp,
                    view.as_list("file"),
                )
    quiet = grep.quiet if grep is not None else bool(rg and rg.quiet)
    # -q stops at the first match, but --stats and --json count every file.
    stops = quiet and not (rg is not None and (rg.stats or rg.json))

    owners = [
        mounts.root_of(p.virtual) if mounts is not None else None
        for p in paths
    ]

    excluded = excluded_by(mount_view(vfs, command=name))
    walk = walk_filter(rg, None, ignores, excluded) if rg is not None else None
    if rg is not None and not rg.list_files:
        patterns = pattern_arguments(texts, view)
        if rg.max_count == 0 or not (patterns or view.raw("file") is None):
            return None, IOResult(exit_code=1)
        if patterns:
            open_rg(patterns, rg).stream.close()

    def admit(path: PathSpec, info: FileStat) -> bool:
        assert grep is not None
        return _admit_grep(grep, path, info, excluded)

    def enters(budget: WalkBudget, virtual: str) -> bool:
        """Whether an rg walk still enters a path once its budget is spent
        on the path's mount: only toward a mount with some left.

        Args:
            budget (WalkBudget): the walk's budget.
            virtual (str): the path, every link resolved.
        """
        assert rg is not None
        return not budget.stopped_at(virtual) or crosses_owners(
            virtual, vfs, rg.follow, budget, link_names
        )

    async def readdir(virtual: str) -> list[str]:
        data, _ = await dispatch("readdir", PathSpec.from_str_path(virtual))
        return cast(list[str], data)

    async def stat(virtual: str) -> FileStat:
        data, _ = await dispatch(
            "stat", PathSpec.from_str_path(virtual), nofollow=True
        )
        return cast(FileStat, data)

    async def planned_scope(haystack: Haystack) -> OwnedScope:
        original = (
            operand_origin(haystack.spec)
            if operand_origin is not None and haystack.spec is not None
            else None
        )
        path = (
            original
            or haystack.spec
            or replace(
                PathSpec.from_str_path(
                    haystack.logical or haystack.virtual, cwd="/"
                ),
                raw_path=haystack.shown,
            )
        )
        hint = None
        if original is not None or haystack.logical is not None:
            try:
                await dispatch("stat", path, admit_only=True)
            except FS_ERRORS as exc:
                return OwnedScope(path, True, error=exc)
            hint = PathSpec.from_str_path(haystack.virtual)
        return OwnedScope(
            path,
            haystack.spec is None,
            haystack.stat,
            resolve_hint=hint,
            mapped=haystack.mapped,
        )

    async def planned_scopes(
        roots: Sequence[PathSpec],
    ) -> AsyncGenerator[OwnedScope, None]:
        assert rg is not None and walk is not None
        warnings: list[str] = []
        budgets = [WalkBudget(p, mounts) for p in roots]

        async def with_charge(h: Haystack) -> OwnedScope:
            scope = await planned_scope(h)
            if h.operand_index is None:
                return scope
            return replace(
                scope,
                walk_root=roots[h.operand_index].virtual,
                charge_walk_file=None
                if rg.list_files
                else budgets[h.operand_index].file_charge(h.virtual),
            )

        resolver = (
            LinkResolver(links, dispatch, cwd) if links is not None else None
        )
        found = haystacks(
            roots,
            readdir,
            stat,
            cwd,
            walk,
            rg,
            warnings,
            mounts if rg.one_file_system else None,
            resolver,
            set(),
            ignore_reader(vfs),
            notes,
            visit=lambda index, virtual: enters(budgets[index], virtual),
            operand_origin=operand_origin,
        )
        if rg.sort not in (None, "none") and not (
            rg.sort == "path" and not rg.sort_reverse
        ):
            listed = sort_haystacks([h async for h in found], rg)
            for message in warnings:
                yield OwnedScope(roots[0], diagnostic=message + "\n")
            warnings.clear()
            for h in listed:
                yield await with_charge(h)
            return
        try:
            async for h in found:
                for message in warnings:
                    yield OwnedScope(roots[0], diagnostic=message + "\n")
                warnings.clear()
                yield await with_charge(h)
        finally:
            await close_quietly(found)
        for message in warnings:
            yield OwnedScope(roots[0], diagnostic=message + "\n")

    async def split_scopes(
        budget: WalkBudget | None, operand: PathSpec
    ) -> AsyncGenerator[OwnedScope, None]:
        """An rg operand no single run can search, as the files and the
        largest whole directories rg's walk of it keeps.

        Args:
            budget (WalkBudget | None): the operand's budget, None where
                the line reads no file.
            operand (PathSpec): a directory with a mount below it or with
                files their own handlers search.
        """
        assert rg is not None and walk is not None
        warnings: list[str] = []
        requires_files = context.requires_file_scopes
        reader = ignore_reader(vfs)

        def one_run(directory: str) -> bool:
            return not crosses_owners(directory, vfs, False) and not (
                requires_files is not None and requires_files(directory)
            )

        def diagnostics() -> list[OwnedScope]:
            said = [
                OwnedScope(operand, diagnostic=message + "\n")
                for message in warnings
            ]
            warnings.clear()
            return said

        found = walk_haystacks(
            readdir,
            stat,
            operand.virtual,
            operand.raw_path,
            cwd,
            walk,
            False,
            warnings,
            parallel=runs_parallel(rg),
            ignore=None if reader is None else (rg.ignore_sources, reader),
            notes=notes,
            visit=None if budget is None else partial(enters, budget),
            whole=one_run,
        )
        try:
            async for h in found:
                for scope in diagnostics():
                    yield scope
                assert h.stat is not None
                yield OwnedScope(
                    PathSpec(
                        virtual=h.virtual,
                        directory=h.virtual,
                        vfs_path=h.virtual.strip("/"),
                        raw_path=h.shown,
                    ),
                    True,
                    h.stat,
                    charge_walk_file=budget.file_charge(h.virtual)
                    if budget is not None and h.stat.type == FileType.FILE
                    else None,
                )
        finally:
            await close_quietly(found)
        for scope in diagnostics():
            yield scope

    async def scopes() -> AsyncGenerator[OwnedScope, None]:
        if planned:
            async with aclosing(planned_scopes(paths)) as discovered:
                async for scope in discovered:
                    yield scope
            return
        requires_files = context.requires_file_scopes
        walks = rg is not None or (grep is not None and grep.recursive)
        # By position: two operands may share a path (a dotted spelling,
        # two links to one target), each with its own origin and stat.
        origins = [
            operand_origin(path)
            if grep is not None and operand_origin is not None
            else None
            for path in paths
        ]
        plain = [
            at
            for at, path in enumerate(paths)
            if origins[at] is None
            and path.walk_error is None
            and not is_stdin(path)
        ]
        # The operands' own stats go out ahead of the walks, each mount's
        # beside the others', and each walk waits only for its own; a search
        # that stops at its first match (-q) asks each only when it gets
        # there, as it may never need the later ones, or when rg has to
        # know it is a file to map the ones ahead of it.
        ahead = (
            _operand_stats(
                [paths[at] for at in plain],
                dispatch,
                1 if stops else OPERAND_CONCURRENCY,
            )
            if walks and len(paths) > 1 and (rg is not None or not stops)
            else None
        )
        asked = set(plain) if ahead is not None else set()
        turns = ahead
        mapped = rg is not None and rg.mmap is True
        missing: int | None = None
        try:
            # Standard input among them rules out mapping the rest.
            if (
                ahead is not None
                and rg is not None
                and len(plain) == len(paths)
            ):
                mapped, found, turns = await maps_ahead(
                    rg, len(paths), ahead, lambda row: row
                )
                # ripgrep's parallel walker names a missing path before it
                # searches any. One ends the look ahead, so it is the last.
                # A store that fails is named in its turn.
                last = found[-1] if found else None
                if (
                    isinstance(last, OSError)
                    and not isinstance(last, StoreError)
                    and runs_parallel(rg)
                ):
                    missing = len(found) - 1
                    yield OwnedScope(paths[missing], error=last)
            for at, path in enumerate(paths):
                if not walks:
                    yield OwnedScope(path)
                    continue
                known = (
                    await anext(turns)
                    if turns is not None and at in asked
                    else None
                )
                if at == missing:
                    continue
                budget = (
                    None if rg and rg.list_files else WalkBudget(path, mounts)
                )
                original = origins[at]
                async with aclosing(
                    owned_scopes(
                        original or path,
                        dispatch,
                        vfs,
                        _admit_rg(path.virtual, vfs, rg, walk)
                        if rg is not None and walk is not None
                        else admit,
                        follow_links=bool(grep and grep.dereference),
                        split_directory=requires_files,
                        budget=budget,
                        link_names=link_names,
                        followed_root=path.virtual
                        if original is not None
                        else None,
                        stat=known,
                        descend=partial(split_scopes, budget)
                        if rg is not None
                        else None,
                        searches_whole=context.searches_whole,
                    )
                ) as owned:
                    async for scope in owned:
                        info = scope.stat
                        target = scope.resolve_hint or scope.path
                        # Siblings on the same mount share the operand's limit.
                        # An unsplit rg mount root has its own full allowance.
                        charge = (
                            partial(budget.charge_read, target.virtual)
                            if budget is not None
                            and scope.walked
                            and info is not None
                            and info.type == FileType.DIRECTORY
                            and (
                                grep is not None
                                or mounts is None
                                or not mounts.is_root(target.virtual)
                            )
                            else None
                        )
                        lone = len(paths) == 1 and not scope.walked
                        yield replace(
                            scope,
                            walk_root=path.virtual,
                            charge_walk_read=charge,
                            mapped=maps_files(rg, [info])
                            if rg is not None and lone
                            else mapped,
                        )
        finally:
            for stream in (turns, ahead):
                if stream is not None:
                    await stream.aclose()

    footed = rg is not None and not rg.list_files and (rg.stats or rg.json)
    separator = run_separator(name, flags)
    # --stats counts the separators one thread writes.
    counted = 0 if rg is None or runs_parallel(rg) else len(separator)
    separates_records = _separates_grep_records(request, view)
    # Keep one copy of the startup diagnostics each native run repeats.
    # Planned discovery adds its directory ignore notes to the same list.
    show_ignore_notes = rg is not None and not (
        rg.no_messages or rg.no_ignore_messages
    )
    noted = (
        line_warnings(view, matcher)
        if grep is not None
        else format_records(notes)
        if show_ignore_notes and notes
        else b""
    )
    io = IOResult()

    async def body() -> AsyncIterator[bytes]:
        # Each run's output goes on as it comes, so a reader that stops
        # early stops the search; the result settles as it drains.
        codes: list[int] = []
        limit_codes: list[int] = []
        errored: list[bool] = []
        noticed = len(notes)
        spoken = 0
        totals = Totals()
        printed = False
        grouped = False
        open_record = False
        searched = False
        refused = False
        silent = bool(grep and grep.no_messages or rg and rg.no_messages)
        discovered = scopes()

        def record(code: int, limit_code: int | None = None) -> None:
            codes.append(code)
            limit_codes.append(code if limit_code is None else limit_code)

        def say(message: bytes) -> None:
            nonlocal spoken
            if message:
                spoken += 1
                io.add_stderr(message)

        def notice() -> None:
            nonlocal noticed
            if show_ignore_notes and noticed < len(notes):
                say(format_records(notes[noticed:]))
            noticed = len(notes)

        say(noted)
        try:
            async for scope in discovered:
                notice()
                if scope.warning is not None:
                    if not silent:
                        say(encode_text(scope.warning))
                    continue
                if scope.error is not None or scope.diagnostic is not None:
                    message = scope.diagnostic
                    if message is None:
                        assert scope.error is not None
                        message = (
                            (
                                walk_error_line(
                                    scope.path.raw_path,
                                    scope.error,
                                    rg.threads != 1
                                    and (len(paths) > 1 or scope.walked),
                                )
                                + "\n"
                            )
                            if rg is not None
                            else fs_error_line(name, scope.path, scope.error)
                        )
                    record(2)
                    errored.append(not silent)
                    if not silent:
                        say(encode_text(message))
                    continue
                local = (
                    FlagBag(flags) if grep is not None else label_flags(flags)
                )
                if grep is not None and filename_mode(view) is None:
                    # A directory run already labels its files. Keep its
                    # native search eligibility; only split file operands
                    # need explicit H.
                    target = scope.resolve_hint or scope.path
                    owner = mounts.root_of(target.virtual) if mounts else None
                    repeated = owners.count(owner) > 1
                    if (
                        scope.stat is None
                        or scope.stat.type != FileType.DIRECTORY
                        or repeated
                        or (
                            scope.walked
                            and not (
                                mounts is not None
                                and mounts.is_root(target.virtual)
                            )
                        )
                    ):
                        local["with_filename"] = True
                if (
                    rg is not None
                    and scope.stat is not None
                    and scope.stat.type == FileType.FILE
                    and not scope.mapped
                ):
                    local["no_mmap"] = True
                out, run = await context.run_native(
                    name,
                    [scope.path],
                    list(texts),
                    local,
                    walk_root=scope.walk_root,
                    resolve_hint=scope.resolve_hint,
                    charge_walk_read=scope.charge_walk_read,
                    charge_walk_file=scope.charge_walk_file,
                )
                before = spoken
                cut = None
                if footed:
                    assert rg is not None
                    walked = (
                        scope.stat is not None
                        and scope.stat.type == FileType.DIRECTORY
                    )
                    cut = partial(
                        _cut_footer,
                        run=run,
                        f=rg,
                        walked=walked,
                        totals=totals,
                    )
                pieces = _in_place(
                    operand_output(name, scope.path, out, run),
                    run,
                    noted,
                    say,
                    cut,
                )
                # A match in a binary file opens no group in grep, nor in rg
                # on one thread, and the separator goes after it. A user
                # command does not say.
                own = run if isinstance(run, (GrepResult, RgResult)) else None
                groups = run if isinstance(run, GrepResult) else None
                try:
                    first = True
                    async with aclosing(pieces) as output:
                        async for data in output:
                            if not data:
                                continue
                            if first and grouped and separator:
                                if own is None or own.opened:
                                    if not (
                                        isinstance(run, RgResult)
                                        and run.damaged
                                    ):
                                        totals.printed += counted
                                    yield separator
                            if first and open_record:
                                yield b"\n"
                            first = False
                            printed = True
                            open_record = (
                                separates_records and not data.endswith(b"\n")
                            )
                            yield data
                    # A line that was left out opens a group too.
                    if first and grouped and separator:
                        if groups is not None and groups.opened:
                            yield separator
                    grouped = (
                        grouped
                        or not first
                        or (groups is not None and groups.grouped)
                    )
                finally:
                    # Recorded even when the reader stops inside this run,
                    # so what it already found is reported.
                    record(run.exit_code, run.limit_exit_code)
                    # The status of Mirage's own grep says whether it failed,
                    # whatever it warned of.
                    errored.append(
                        groups is None
                        and run.exit_code != 0
                        and spoken > before
                    )
                    # A user command or a refused run does not say.
                    searched = (
                        searched
                        or not isinstance(run, RgResult)
                        or run.searched_files
                    )
                    if run.decision is not None:
                        io.decision = run.decision
                if stops and run.exit_code == 0:
                    break
            notice()
            if (
                rg is not None
                and not rg.list_files
                and not searched
                and codes.count(1) == len(codes)
                and any(is_implicit_cwd(path) for path in paths)
            ):
                record(2)
                if not rg.no_messages:
                    say(format_records([NOTHING_SEARCHED]))
            if footed:
                assert rg is not None
                yield _total_footer(rg, totals, printed, started)
        except IncompatibleSearchGrammar as exc:
            refused = True
            say(encode_text(f"{exc}\n"))
        finally:
            await discovered.aclose()
            notice()
            io.exit_code, io.limit_exit_code = (
                2 if refused else combined_exit(name, each, errored, quiet)
                for each in (codes, limit_codes)
            )

    return with_caller(body(), current_caller()), io


def _cut_footer(
    data: bytes, run: IOResult, f: RgFlags, walked: bool, totals: Totals
) -> bytes:
    """One run's output with its --stats block or --json summary cut off
    and added to ``totals``. A run that failed before it keeps every line,
    whatever the last ones look like.

    A run that walked a directory on ripgrep's parallel searcher set its
    totals off with the separator too; that goes with its footer.

    Args:
        data (bytes): the run's output.
        run (IOResult): its result.
        f (RgFlags): the parsed flags.
        walked (bool): the run walked a directory.
        totals (Totals): the line's totals so far.
    """
    if isinstance(run, RgResult) and not run.footed:
        return data
    head, part = split_footer(data, f.json)
    if part is None:
        return data
    totals.merge(part)
    apart = walked and not f.json and runs_parallel(f)
    return head.removesuffix(between_files(f)) if apart else head


def _total_footer(
    f: RgFlags, totals: Totals, printed: bool, started: float
) -> bytes:
    """The one footer that totals the runs, as a single rg prints it.

    Args:
        f (RgFlags): the parsed flags.
        totals (Totals): every run's totals.
        printed (bool): a run printed something before it.
        started (float): when the line started, for the total time.
    """
    total = time.perf_counter() - started
    if f.json:
        return format_totals(totals, "summary", total)
    apart = printed and runs_parallel(f)
    return (between_files(f) if apart else b"") + format_totals(
        totals, "stats", total
    )
