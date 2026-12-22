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
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
    Callable,
    Mapping,
    Sequence,
)
from contextlib import aclosing
from dataclasses import dataclass, replace
from functools import partial
from typing import cast

from mirage.commands.builtin.constants import OPERAND_CONCURRENCY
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
    filename_mode,
    line_warnings,
    parse_flags,
    search_target_admitted,
)
from mirage.commands.builtin.generic.rg import (
    NOTHING_SEARCHED,
    RgResult,
    filters_files,
    haystacks,
    headed,
    ignore_reader,
    ignore_rules,
    is_implicit_cwd,
    json_summary,
    label_flags,
    rg_type_listing,
    runs_parallel,
    sort_haystacks,
    walk_filter,
)
from mirage.commands.builtin.generic.rg import (
    parse_flags as parse_rg_flags,
)
from mirage.commands.builtin.grep_binary import GrepFlags
from mirage.commands.builtin.grep_pattern import compile_pattern, pattern_arg
from mirage.commands.builtin.grep_select import dir_admitted, excluded_by
from mirage.commands.builtin.rg_scan import (
    Haystack,
    walk_error_line,
    walk_haystacks,
)
from mirage.commands.builtin.rg_search import RgFlags, Totals, split_footer
from mirage.commands.builtin.rg_stream import format_totals, open_rg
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
from mirage.io import IOResult
from mirage.io.cooperative import chunks as byte_chunks
from mirage.io.stream import close_quietly
from mirage.io.types import materialize
from mirage.rs.regex import LineRegex
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import byte_view, encode_text
from mirage.types import FileStat, FileType, PathSpec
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
    operand_origin: OperandOrigin | None = None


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
        and search_target_admitted(flags, path, info)
        and (excluded is None or not excluded(path.virtual))
    )


def _operand_stats(
    paths: list[PathSpec], dispatch: DispatchFn
) -> AsyncGenerator[FileStat | OSError, None]:
    """Each operand's own stat, not following a link, asked ahead of the
    walks, at most ``OPERAND_CONCURRENCY`` out at once, and answered in
    operand order as each lands: the row, or the error the stat met.

    Args:
        paths (list[PathSpec]): the operands.
        dispatch (DispatchFn): the command's dispatcher.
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

    return bounded_map_stream(asked(), stat_of, OPERAND_CONCURRENCY)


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
    # A link can change the owner without appearing in the mount table.
    linked = (
        rg is not None
        and links is not None
        and any(
            any(link_names(p.virtual))
            if link_names is not None
            else links.subtree(p.virtual)
            for p in paths
        )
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
            matcher = compile_pattern(
                byte_view(pattern, context.utf8),
                grep.ignore_case,
                grep.fixed_string,
                grep.whole_word,
                grep.syntax,
                context.utf8,
                grep.line_regexp,
            )
    if rg is not None and not rg.list_files:
        pattern = pattern_arg(texts, view)
        if pattern is not None:
            open_rg(pattern, False, rg).stream.close()
    quiet = grep.quiet if grep is not None else bool(rg and rg.quiet)
    # -q stops at the first match, but --stats and --json count every file.
    stops = quiet and not (rg is not None and (rg.stats or rg.json))

    owners = [
        mounts.root_of(p.virtual) if mounts is not None else None
        for p in paths
    ]

    excluded = excluded_by(mount_view(vfs, command=name))
    walk = walk_filter(rg, None, ignores, excluded) if rg is not None else None

    def admit(path: PathSpec, info: FileStat) -> bool:
        # rg's own walker filters what lies below its operands.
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
        )

    async def planned_scopes(
        roots: Sequence[PathSpec],
    ) -> AsyncGenerator[OwnedScope, None]:
        assert rg is not None and walk is not None
        warnings: list[str] = []
        budgets = [WalkBudget(p, mounts) for p in roots]

        async def with_charge(h: Haystack) -> OwnedScope:
            scope = await planned_scope(h)
            if h.operand_index is None or rg.list_files:
                return scope
            return replace(
                scope,
                charge_walk_file=budgets[h.operand_index].file_charge(
                    h.virtual
                ),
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

    def walk_operand(
        operand: PathSpec,
        budget: WalkBudget | None = None,
        warnings: list[str] | None = None,
        bad_lines: list[str] | None = None,
        whole: Callable[[str], bool] | None = None,
        walk_root: str | None = None,
    ) -> AsyncIterator[Haystack]:
        """rg's walk of one directory, through the dispatcher.

        Args:
            operand (PathSpec): the directory.
            budget (WalkBudget | None): what the walk may still enter,
                None to enter everything.
            warnings (list[str] | None): collects what could not be read.
            bad_lines (list[str] | None): collects ignore-file lines that
                do not compile.
            whole (Callable | None): whether a directory is one entry.
            walk_root (str | None): the operand a walk began at, for a
                directory below it.
        """
        assert rg is not None and walk is not None
        reader = ignore_reader(vfs, walk_root)
        return walk_haystacks(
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
            notes=bad_lines,
            visit=None if budget is None else partial(enters, budget),
            whole=whole,
        )

    async def holds_a_file(unseen: Sequence[OwnedScope]) -> bool:
        """Whether any run whose index named no file had one to search.

        Args:
            unseen (Sequence[OwnedScope]): what those runs searched.
        """
        for scope in unseen:
            if scope.stat is None or scope.stat.type != FileType.DIRECTORY:
                return True
            found = walk_operand(scope.path, walk_root=scope.walk_root)
            try:
                if await anext(found, None) is not None:
                    return True
            finally:
                await close_quietly(found)
        return False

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
        warnings: list[str] = []
        requires_files = context.requires_file_scopes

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

        found = walk_operand(operand, budget, warnings, notes, one_run)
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
        # there, as it may never need the later ones.
        ahead = (
            _operand_stats([paths[at] for at in plain], dispatch)
            if walks and len(paths) > 1 and not stops
            else None
        )
        asked = set(plain) if ahead is not None else set()
        try:
            for at, path in enumerate(paths):
                if not walks:
                    yield OwnedScope(path)
                    continue
                known = (
                    await anext(ahead)
                    if ahead is not None and at in asked
                    else None
                )
                budget = (
                    None if rg and rg.list_files else WalkBudget(path, mounts)
                )
                original = origins[at]
                async with aclosing(
                    owned_scopes(
                        original or path,
                        dispatch,
                        vfs,
                        admit,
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
                        yield replace(
                            scope,
                            walk_root=path.virtual,
                            charge_walk_read=charge,
                        )
        finally:
            if ahead is not None:
                await ahead.aclose()

    footed = rg is not None and (rg.stats or rg.json)
    separator = run_separator(name, flags)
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
        errored: list[bool] = []
        said: list[bytes] = []
        totals = Totals()
        footers = False
        printed = False
        open_record = False
        searched = False
        unseen: list[OwnedScope] = []
        refused = False
        silent = bool(grep and grep.no_messages or rg and rg.no_messages)
        discovered = scopes()
        try:
            async for scope in discovered:
                if scope.warning is not None:
                    if not silent:
                        said.append(encode_text(scope.warning))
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
                    codes.append(2)
                    if not silent:
                        errored.append(True)
                        said.append(encode_text(message))
                    else:
                        errored.append(False)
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
                pieces = operand_output(name, scope.path, out, run)
                try:
                    if footed:
                        assert rg is not None
                        async with aclosing(pieces) as pulled:
                            data = b"".join([piece async for piece in pulled])
                        walked = (
                            scope.stat is not None
                            and scope.stat.type == FileType.DIRECTORY
                        )
                        data, cut = _cut_footer(data, rg, walked, totals)
                        footers = footers or cut
                        pieces = byte_chunks(data)
                    first = True
                    async with aclosing(pieces) as output:
                        async for data in output:
                            if not data:
                                continue
                            if first and printed and separator:
                                yield separator
                            if first and open_record:
                                yield b"\n"
                            first = False
                            printed = True
                            open_record = (
                                separates_records and not data.endswith(b"\n")
                            )
                            yield data
                finally:
                    # Recorded even when the reader stops inside this run,
                    # so what it already found is reported.
                    codes.append(run.exit_code)
                    # Mirage's own rg fails with 2, so what it says beside
                    # a 1 is an ignore file's bad line. A user command
                    # promises neither that nor what it searched.
                    unmatched = isinstance(run, RgResult) and (
                        run.exit_code == 1
                    )
                    errored.append(
                        run.exit_code != 0
                        and run.stderr is not None
                        and not unmatched
                    )
                    had_files = (
                        run.searched_files
                        if isinstance(run, RgResult)
                        else True
                    )
                    searched = searched or had_files is True
                    if had_files is None:
                        unseen.append(scope)
                    if run.stderr is not None:
                        err = await materialize(run.stderr)
                        said.append(err.removeprefix(noted) if noted else err)
                    if run.decision is not None:
                        io.decision = run.decision
                if stops and run.exit_code == 0:
                    break
            if (
                rg is not None
                and not rg.list_files
                and not searched
                and codes.count(1) == len(codes)
            ):
                if not codes:
                    footers = rg.stats or json_summary(rg)
                if any(
                    is_implicit_cwd(path) for path in paths
                ) and not await holds_a_file(unseen):
                    codes.append(2)
                    if not rg.no_messages:
                        said.append(format_records([NOTHING_SEARCHED]))
            if footers:
                assert rg is not None
                yield _total_footer(rg, totals, printed, started)
        except IncompatibleSearchGrammar as exc:
            refused = True
            said.append(encode_text(f"{exc}\n"))
        finally:
            await discovered.aclose()
            prefix = (
                format_records(notes) if show_ignore_notes and notes else noted
            )
            stderr = prefix + b"".join(said)
            io.stderr = stderr or None
            io.exit_code = (
                2 if refused else combined_exit(name, codes, errored, quiet)
            )

    return with_caller(body(), current_caller()), io


def _cut_footer(
    data: bytes, f: RgFlags, walked: bool, totals: Totals
) -> tuple[bytes, bool]:
    """One run's output with its --stats block or --json summary cut off
    and added to ``totals``, and whether it had one.

    A run that walked a directory on ripgrep's parallel searcher closed
    its last --heading group with a blank line too; that line goes with
    its footer.

    Args:
        data (bytes): the run's output.
        f (RgFlags): the parsed flags.
        walked (bool): the run walked a directory.
        totals (Totals): the line's totals so far.
    """
    summary = json_summary(f)
    head, part = split_footer(data, summary)
    if part is None:
        return data, False
    totals.merge(part)
    blank = not summary and headed(f) and runs_parallel(f)
    return (head[:-1] if blank and head and walked else head), True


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
    summary = json_summary(f)
    if summary:
        return format_totals(totals, "summary", total)
    blank = headed(f) and runs_parallel(f)
    return (b"\n" if blank and printed else b"") + format_totals(
        totals, "stats", total
    )
