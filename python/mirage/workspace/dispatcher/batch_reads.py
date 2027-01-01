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
import functools
import logging
from collections.abc import (
    AsyncIterator,
    Awaitable,
    Callable,
    Iterator,
    Mapping,
    Sequence,
)
from dataclasses import replace
from typing import Any, Literal, cast

from mirage.cache.manager import CacheManager
from mirage.concurrency.limiter import ConcurrencyLimiter
from mirage.context import (
    Caller,
    bind_caller,
    current_caller,
    reset_caller,
    while_paused,
)
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import MissingPathError, confirm_missing
from mirage.errors.posix import posix_phrase
from mirage.errors.types import FsCondition, SearchIndexError
from mirage.io.errors import MemoryExhausted
from mirage.observe.context import (
    RecordingScope,
    record,
    recording_active,
    revision_for,
    set_mount_context,
    start_op,
)
from mirage.policy.boundary import Boundary
from mirage.types import (
    FileEntry,
    FileStat,
    FileType,
    MetadataFields,
    PathSpec,
    ReadPolicy,
    VfsCall,
)
from mirage.utils.errors import CycleError
from mirage.utils.filetype import get_extension
from mirage.utils.hidden import hidden_under
from mirage.utils.key_prefix import under_path
from mirage.utils.path import norm_dir
from mirage.vfs.call import declared
from mirage.workspace.dispatcher.admission import Admission
from mirage.workspace.dispatcher.answers import sized, without_content
from mirage.workspace.dispatcher.cached_reads import CachedReads
from mirage.workspace.dispatcher.call import (
    Call,
    SearchAnswer,
    acting_session_id,
    line_names,
    probe_answer,
)
from mirage.workspace.dispatcher.constants import CALLS
from mirage.workspace.dispatcher.link_ops import LinkOps
from mirage.workspace.dispatcher.merge import NamespaceMerge
from mirage.workspace.dispatcher.opened import written_files
from mirage.workspace.dispatcher.path_walk import PathWalk
from mirage.workspace.dispatcher.read_ahead import (
    answered,
    fill_alone,
    fits_read_ahead,
)
from mirage.workspace.dispatcher.read_batch import ReadBatch
from mirage.workspace.dispatcher.reader import sees
from mirage.workspace.dispatcher.search_batch import (
    BatchCollector,
    FileBatch,
    PageOrder,
    SearchCursor,
    walk_place,
)
from mirage.workspace.dispatcher.serial_writes import SerialWrites
from mirage.workspace.dispatcher.types import HeldFile, SearchPage
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.write_policy import keeps_versions
from mirage.workspace.planner.constants import (
    READ_AHEAD_BYTES,
    READ_AHEAD_HELD,
)

logger = logging.getLogger(__name__)


class BatchReads:
    """Files read together: what a command's next reads will want, fetched in
    few requests, and each file admitted as its own read would be.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        merge (NamespaceMerge): lays the namespace over an answer.
        walker (PathWalk): walks a call's names.
        admission (Admission): what a call passes before its backend.
        links (LinkOps): the ops the node table answers.
        cached (CachedReads): what the file cache answers.
        writes (SerialWrites): the writes under way, by name.
    """

    def __init__(
        self,
        namespace: Namespace,
        merge: NamespaceMerge,
        walker: PathWalk,
        admission: Admission,
        links: LinkOps,
        cached: CachedReads,
        writes: SerialWrites,
    ) -> None:
        self._namespace = namespace
        self._merge = merge
        self._walker = walker
        self._admission = admission
        self._links = links
        self._cached = cached
        self._writes = writes

    async def read_many(
        self,
        paths: list[PathSpec],
        caller: Caller,
        first_lines: int | None,
        last_lines: int | None,
        metadata_fields: MetadataFields,
    ) -> FileBatch | None:
        """Admit explicit reads before any grouped request to the mount."""
        policies = self._namespace.registry.policies
        generation = policies.generation
        if (
            caller.explaining is not None
            or await policies.wants_for("pre_vfs", acting_session_id(caller))
            or await policies.wants_for("post_vfs", acting_session_id(caller))
        ):
            return None
        await self._admission.prepare(caller)
        mount = self._namespace.try_mount_for(paths[0].virtual)
        if (
            mount is None
            or mount.retiring
            or not mount.vfs.supports("read_many")
            or (first_lines == 0 and not mount.vfs._batches_stats)
            or (
                first_lines is None
                and last_lines is None
                and mount.vfs._windowed_batches_only
            )
            or not (
                mount.vfs.supports("read")
                or (
                    first_lines == 0
                    and mount.vfs.supports_metadata_projection
                    and mount.vfs.supports("stat")
                )
            )
            or mount.caches_reads
            or keeps_versions(mount.write)
            or mount.read.policy is ReadPolicy.FRESH
        ):
            return None
        await mount.ensure_ready()
        if (
            first_lines != 0
            or mount.index.ttl != 0
            or mount.revisions
            or not mount.vfs.supports_metadata_projection
        ):
            metadata_fields = MetadataFields.ALL
        mark = declared(type(mount.vfs), "read") or CALLS["read"]
        admitted: dict[str, Call] = {}
        for path in paths:
            if path.virtual in admitted:
                continue
            call = await self._batch_read_call(path, mount, caller, mark)
            if call is not None:
                admitted[path.virtual] = call
        if (
            not admitted
            or policies.generation != generation
            or mount.retiring
            or any(
                self._namespace.try_mount_for(name) is not mount
                or not self._batch_readable(name, mount, caller)
                for name in admitted
            )
        ):
            return None
        try:
            batch = await self.file_batch(
                next(iter(admitted.values())),
                mount,
                False,
                generation,
                lambda: mount.read_many(
                    list(admitted),
                    READ_AHEAD_BYTES,
                    first_lines,
                    last_lines,
                    explicit=True,
                    metadata_fields=metadata_fields,
                ),
                explicit=True,
            )
            # Named files are read as one answer, never a page at a time.
            return batch if isinstance(batch, FileBatch) else None
        except FS_ERRORS + (MemoryExhausted,) as exc:
            logger.debug("read-ahead on %s dropped: %s", mount.prefix, exc)
            return None

    async def batch_read(
        self,
        typed: list[PathSpec],
        caller: Caller,
        stats: Mapping[str, FileStat],
        hold: bool,
    ) -> ReadBatch:
        """Read ahead the small files ``typed`` names, for the reads a
        command is about to make of them.

        On a mount that keeps reads this keeps them in the read cache, and
        the answer's ``kept`` says it did, so a caller warms no more of a
        run that keeps none. Each read that follows still meets every
        check of its own and is served what this kept. On a mount that
        holds its data locally (``local``), and on a store whose reads a
        cache would keep (``caches_reads``) in a workspace that keeps none,
        this reads them for the caller instead, as ``_read_held`` says, and
        the answer holds the bytes; unless ``hold`` is False, where it
        reads none and only answers whether it would (``holds``), for a
        caller that does not know yet whether its files are on such a
        mount and reads nothing ahead there until it does. A live source,
        whose reads no cache keeps, is read for the caller the same way:
        in one request for the batch when it reads named files together
        (``read_many``), and otherwise each file by its own read, as many
        at once as the mount reads at once, which asks no more of it than
        the reads that follow would and waits on them together; a file
        that runs past ``READ_AHEAD_BYTES`` is left to its own read. The
        answer's ``concurrent_reads`` then says how many that is, so the
        caller asks for no more at a time and a read waits on no more
        than the reads that went out beside its own.

        Nothing is fetched where a check could refuse a read before its
        backend is asked: nothing in a dry run or while a coded pre_vfs
        policy speaks for the session (the rule a one-call walk meets in
        ``declines``), no path the session hides or a path rule reaches,
        and no file the caller's unit holds a write of, whose read its
        stage serves. A file already kept, one a renderer answers and one
        pinned to a revision is passed over, and so is one on a mount that
        holds its data locally and keeps reads too, whose read the read
        cache answers. A mount whose writes are conditional keeps reads
        (it is refused at load otherwise), so each read there publishes
        the version it saw for the write that follows. A store that reads
        a batch
        (``batch_read``) is asked once for the rest of its files; any other
        is asked for each file its listing, or the stat the caller made of
        it, sizes within ``READ_AHEAD_BYTES``. A failure is logged and
        dropped: the read that follows meets it itself.

        Args:
            typed (list[PathSpec]): the files, as the caller named them.
            caller (Caller): who makes the reads.
            stats (Mapping[str, FileStat]): the caller's stats of them, by
                path.
            hold (bool): whether to read the files on a mount whose reads
                the read-ahead holds.
        """
        policies = self._namespace.registry.policies
        if caller.explaining is not None or await policies.wants_for(
            "pre_vfs",
            acting_session_id(caller),
        ):
            return ReadBatch()
        await self._admission.prepare(caller)
        gate = caller.rule_gate
        changes = self._namespace.registry.changes
        count = changes.count
        generation = policies.generation
        vis = caller.visibility
        links = self._namespace.symlink_targets()
        judged = await policies.wants_for(
            "post_vfs", acting_session_id(caller)
        )
        holdable = False
        alone: list[int] = []
        redirected = {
            self._walker.followed(file.where.virtual)
            for file in written_files(caller)
        }
        stage = caller.stage if caller.stage and caller.stage.open else None
        batches: dict[
            str, tuple[MountEntry, CacheManager, list[PathSpec]]
        ] = {}
        to_hold: dict[str, tuple[MountEntry, list[tuple[PathSpec, Call]]]] = {}
        for path in typed:
            try:
                call = await self._walker.walk(
                    "read", path, {}, None, None, caller
                )
                self._walker.follow(call)
            except OSError as exc:
                logger.debug("read-ahead passes over %s: %s", path, exc)
                continue
            mount = self._namespace.try_mount_for(call.path.virtual)
            if (
                mount is None
                or mount.retiring
                or call.path.virtual in mount.revisions
                or (stage is not None and stage.held(call.path.virtual))
                or (
                    gate is not None
                    and (
                        gate.scopes(path.virtual)
                        or gate.scopes(call.path.virtual)
                    )
                )
            ):
                continue
            manager = self._cached.filler(call, mount)
            if (
                mount.vfs.local
                or (mount.vfs.caches_reads and not mount.caches_reads)
                or manager is None
            ):
                if (
                    not judged
                    and manager is None
                    and self._walker.spelled(path) not in redirected
                    and not self._links.answers("read", call.path.virtual, {})
                    and not call.renders_read(mount)
                    and mount.vfs.supports("read")
                    and not mount.holds_live_pipe(call.path.virtual)
                ):
                    holdable = True
                    if not mount.vfs.local and not (
                        mount.vfs.supports("batch_read")
                        or mount.vfs.supports("read_many")
                    ):
                        alone.append(mount.vfs.concurrent_reads)
                    if hold:
                        to_hold.setdefault(mount.prefix, (mount, []))[
                            1
                        ].append((path, call))
                continue
            batches.setdefault(mount.prefix, (mount, manager, []))[2].append(
                call.path
            )
        held: dict[str, HeldFile] = {}
        for mount, pairs in to_hold.values():
            held_bytes = sum(len(file.data) for file in held.values())
            held.update(await self._read_held(mount, pairs, stats, held_bytes))
        batch = ReadBatch(
            kept=bool(batches),
            holds=holdable,
            held=held,
            changes=changes if held else None,
            count=count,
            links=links if held else None,
            current_links=self._namespace.symlink_targets if held else None,
            checks_stand=(
                lambda: (
                    policies.generation == generation
                    and caller.visibility is vis
                )
            )
            if held
            else None,
            concurrent_reads=min(
                [
                    *(m.vfs.concurrent_reads for m, _, _ in batches.values()),
                    *alone,
                ],
                default=None,
            ),
        )
        if not batches:
            return batch
        scope = RecordingScope(
            active=not recording_active(),
            clock=self._namespace.clock,
        )
        token = bind_caller(current_caller().changed({"version_reads": False}))
        try:
            for mount, manager, paths in batches.values():
                await mount.ensure_ready()
                batched = mount.vfs.supports("batch_read")
                together = batched or mount.vfs.supports("read_many")
                entries = await mount.index.get_many(
                    [p.virtual for p in paths]
                )
                wanted = [
                    p
                    for p in paths
                    if fits_read_ahead(
                        entries.get(p.virtual) or stats.get(p.virtual), batched
                    )
                    and not manager.held_ahead(p)
                    and not await manager.is_cached(p)
                ]
                if not wanted:
                    continue
                answers: asyncio.Future[dict[str, bytes]] = (
                    asyncio.get_running_loop().create_future()
                )
                # One read per file goes out at most as many at once as
                # the mount reads at once, as its own batch read would.
                limiter = ConcurrencyLimiter(
                    1
                    if mount.vfs.local
                    else max(1, mount.vfs.concurrent_reads)
                )
                fills = [
                    asyncio.ensure_future(
                        manager.fill(
                            p,
                            functools.partial(answered, answers, p.virtual),
                            ahead=True,
                        )
                        if together
                        else fill_alone(manager, mount, p, limiter)
                    )
                    for p in wanted
                ]
                try:
                    if together:
                        # Each fill takes its generation, and the place its
                        # records start, before the one request goes out: a
                        # write landing while it runs keeps none of it.
                        await asyncio.sleep(0)
                        try:
                            answers.set_result(
                                await mount.batch_read(
                                    [p.virtual for p in wanted],
                                    READ_AHEAD_BYTES,
                                )
                            )
                        except Exception as exc:
                            logger.debug("read-ahead batch failed: %s", exc)
                            answers.set_exception(exc)
                            answers.exception()
                    for failure in await asyncio.gather(
                        *fills, return_exceptions=True
                    ):
                        if isinstance(failure, BaseException):
                            logger.debug("read-ahead dropped: %s", failure)
                finally:
                    answers.cancel()
                    for fill in fills:
                        fill.cancel()
        finally:
            reset_caller(token)
            scope.close()
        return batch

    async def file_batch(
        self,
        call: Call,
        mount: MountEntry,
        prune: bool,
        policy_generation: int,
        collect: Callable[
            [],
            Awaitable[
                list[FileEntry | MissingPathError]
                | AsyncIterator[SearchPage]
                | None
            ],
        ],
        *,
        explicit: bool = False,
    ) -> FileBatch | SearchCursor | None:
        """Capture freshness before running a grouped search or read."""
        prefix = mount.prefix.rstrip("/")
        scope = (prefix or "/") if explicit else call.path.virtual
        # A versioned driver may be changed outside workspace operations.
        version = mount.vfs.listing_stat_version if explicit else None
        changes = self._namespace.registry.changes
        policies = self._namespace.registry.policies

        def covering() -> bool:
            return (
                prune
                and mount.vfs.search_covers_tree
                and mount.vfs.searchable is None
                and not mount.caches_reads
                and not mount.revisions
                and not current_caller().revisions
                and not mount.holds_live_pipe(scope)
                and call.typed.virtual == scope
                and not self._namespace.registry.descendant_mounts(scope)
                and not self._namespace.link_stats_below(scope)
                and not hidden_under(call.vis, scope)
                and not self._batch_redirected(scope, current_caller())
            )

        collector = call.kwargs.get("search_budget")
        if isinstance(collector, BatchCollector) and not covering():
            collector.page_files = None

        def let_go() -> None:
            if isinstance(collector, BatchCollector):
                collector.let_go()

        async def ask() -> tuple[
            SearchAnswer, list[Any] | SearchCursor | None
        ]:
            answer = SearchAnswer(
                call,
                mount,
                explicit,
                scope,
                prefix,
                version,
                changes.count,
                self._namespace.symlink_targets(),
                covering,
                policy_generation,
                let_go,
            )
            result = await collect()
            if (
                result is None
                or isinstance(result, list)
                or not isinstance(collector, BatchCollector)
            ):
                return answer, cast("list[Any] | None", result)
            collector.cursor = SearchCursor(
                result, functools.partial(self._held_batch, answer)
            )
            await collector.cursor.turn()
            return answer, collector.cursor

        answer, result = await ask()
        # A change below the scope leaves a paged answer, a snapshot, what it
        # was. One at the scope or above it, a cache drop, leaves nothing the
        # answer holds fit to read.
        paged = isinstance(result, SearchCursor)
        if (
            result is not None
            and not explicit
            and changes.reached_since(answer.count, (scope,), above=paged)
            and policies.generation == policy_generation
            and current_caller().visibility is call.vis
            and not mount.retiring
            and self._namespace.try_mount_for(scope) is mount
            and not await policies.wants_for(
                "pre_vfs", acting_session_id(current_caller())
            )
            and not await policies.wants_for(
                "post_vfs", acting_session_id(current_caller())
            )
        ):
            # The change landed while the mount searched, so the answer
            # cannot stand in for the walk. Ask once more, which costs one
            # search where the walk reads every file, as long as the search
            # is still admitted as it was (no policy, hide or mount changed
            # since) and no file policy applies to the session now, which a
            # fresh search would have to answer to.
            if isinstance(result, SearchCursor):
                await result.aclose()
            if isinstance(collector, BatchCollector):
                collector.drop_page()
            answer, result = await ask()
        if result is None or isinstance(result, SearchCursor):
            return result
        if self._namespace.try_mount_for(scope) is not mount:
            return None
        return await self._held_batch(answer, result)

    async def _held_batch(
        self,
        answer: SearchAnswer,
        rows: Sequence[FileEntry | MissingPathError],
        after: PageOrder | None = None,
    ) -> FileBatch | None:
        """Hold the rows of one answer, or of one page of it, for the walk.

        Args:
            answer (SearchAnswer): what the rows were asked under.
            rows (Sequence[FileEntry | MissingPathError]): the rows.
            after (PageOrder | None): the rows before a page, which its rows
                must follow: a page has let earlier files go unread, so a
                row that breaks the index's promise cannot be repaired and
                fails the search. None for a whole answer.
        """
        call, mount, explicit = answer.call, answer.mount, answer.explicit
        scope, prefix, version = answer.scope, answer.prefix, answer.version
        count, links, covering = answer.count, answer.links, answer.covering
        policy_generation = answer.policy_generation
        changes = self._namespace.registry.changes
        policies = self._namespace.registry.policies
        held: dict[str, FileEntry | MissingPathError | None] = {}
        # The host may have hidden more since the search began.
        vis = current_caller().visibility
        complete = True
        scope_key = scope[len(prefix) :].strip("/")
        if (
            after is not None
            and self._namespace.try_mount_for(scope) is not mount
        ):
            raise SearchIndexError(posix_phrase(FsCondition.ENOENT))
        for entry in rows:
            key = entry.path.vfs_path
            # A page may name the searched folder itself, which the walk is
            # in already.
            if after is not None and key == scope_key:
                continue
            if "\0" in key or any(
                part in {"", ".", ".."} for part in key.split("/")
            ):
                if after is not None:
                    raise SearchIndexError(
                        f"search index named an invalid path: '{key}'"
                    )
                complete = False
                continue
            virtual = prefix + "/" + key
            if (
                not under_path(virtual, scope)
                or self._namespace.try_mount_for(virtual) is not mount
                or not sees(vis, self._namespace, virtual)
                or not self._stored_batch_path(virtual)
            ):
                continue
            if after is not None:
                after.follow(key)
            # A duplicate or inconsistently named hit is only a candidate.
            if virtual in held or entry.path.virtual not in {
                virtual,
                "/" + key,
            }:
                held[virtual] = None
            else:
                held[virtual] = entry

        scope_checked_at = count
        scope_clean = True

        def unchanged_within_scope(virtual: str) -> bool:
            nonlocal scope_checked_at, scope_clean
            current_count = changes.count
            if scope_clean and current_count != scope_checked_at:
                scope_clean = not changes.reached_since(
                    scope_checked_at, (scope,)
                )
                scope_checked_at = current_count
            # The caller has confined the path to this scope. A dirty
            # subtree still permits individual files that no write reached.
            return scope_clean or (
                virtual != scope
                and not changes.reached_since(count, (virtual,))
            )

        def candidates_current(path: PathSpec | None = None) -> bool:
            if (
                version is not None
                and mount.vfs.listing_stat_version != version
            ):
                return False
            virtual = scope if path is None else path.virtual
            # Hits go through live admission. Omissions skip it, so their
            # original permission to skip a read must still hold.
            if (path is None or virtual not in held) and (
                not mount.vfs.search_covers_tree
                or policies.generation != policy_generation
            ):
                return False
            caller = current_caller()
            stage = caller.stage
            return (
                complete
                and (not explicit or policies.generation == policy_generation)
                and caller.session is call.caller.session
                and caller.visibility is call.vis
                and under_path(virtual, scope)
                and self._namespace.try_mount_for(virtual) is mount
                and not mount.retiring
                and self._namespace.symlink_targets() is links
                and (
                    (path is None and after is not None)
                    or unchanged_within_scope(virtual)
                )
                and (
                    self._batch_readable(virtual, mount, caller)
                    if path is not None
                    else stage is None
                    or not stage.open
                    or not stage.under(virtual)
                )
            )

        def can_prune() -> bool:
            return covering() and candidates_current()

        # File hits a search named without their bytes, read together when
        # the command reaches the first of them: the hit it asks for, then
        # the ones after it in name order, the order a walk reads them in,
        # as many as a held read-ahead reads (``READ_AHEAD_HELD`` files
        # whose known sizes fit in ``READ_AHEAD_BYTES``) and the reader may
        # still read (``ahead``, the files its walk limit leaves). Each is admitted
        # as its own read would be before its bytes are fetched, and none
        # is fetched while a file policy watches reads; a hit left out is
        # read on its own. The bytes of one such read are held until
        # served, and let go when the next one starts.
        unread: set[str] = set()
        tried: set[str] = set()
        if (
            not explicit
            and mount.vfs.supports("read_many")
            and not mount.vfs._windowed_batches_only
            and mount.vfs.supports("read")
            and not mount.caches_reads
            and not keeps_versions(mount.write)
            and mount.read.policy != ReadPolicy.FRESH
        ):
            unread = {
                virtual
                for virtual, entry in held.items()
                if isinstance(entry, FileEntry)
                and entry.content is None
                and (
                    entry.stat is None or entry.stat.type != FileType.DIRECTORY
                )
            }
        read_mark = declared(type(mount.vfs), "read") or CALLS["read"]
        # The hits in walk order (``walk_order``: depth first, each
        # folder's entries by name), ordered once: each fetch looks on from
        # its first hit, and back from ``earliest``, before which no hit is
        # unread, so a fetch never sorts what is left.
        order = sorted(unread, key=walk_place)
        position = {name: at for at, name in enumerate(order)}
        earliest = 0
        fetched: list[str] = []
        fetching = asyncio.Lock()

        def walk_from(first: str) -> Iterator[str]:
            nonlocal earliest
            at = position[first]
            yield first
            for later in range(at + 1, len(order)):
                yield order[later]
            while earliest < at and order[earliest] not in unread:
                earliest += 1
            for before in range(earliest, at):
                yield order[before]

        async def fetchable(caller: Caller) -> bool:
            return not (
                caller.explaining is not None
                or await policies.wants_for(
                    "pre_vfs", acting_session_id(caller)
                )
                or await policies.wants_for(
                    "post_vfs", acting_session_id(caller)
                )
            )

        def known_size(virtual: str) -> int | None:
            entry = held.get(virtual)
            if isinstance(entry, FileEntry) and entry.stat is not None:
                return entry.stat.size
            return None

        async def window(
            first: PathSpec, caller: Caller, ahead: int | None, generation: int
        ) -> list[str]:
            chosen: list[str] = []
            left = READ_AHEAD_BYTES
            most = (
                READ_AHEAD_HELD
                if ahead is None
                else min(READ_AHEAD_HELD, ahead + 1)
            )
            for name in walk_from(first.virtual):
                if len(chosen) == most:
                    break
                if name != first.virtual and name not in unread:
                    continue
                size = known_size(name)
                if size is not None and size > left:
                    if size <= READ_AHEAD_BYTES:
                        break
                    unread.discard(name)
                    continue
                path = (
                    first
                    if name == first.virtual
                    else PathSpec.from_str_path(name)
                )
                if (
                    not candidates_current(path)
                    or await self._batch_read_call(
                        path, mount, caller, read_mark
                    )
                    is None
                ):
                    unread.discard(name)
                    continue
                chosen.append(name)
                left -= size or 0
            # The admissions above awaited: what they admitted holds only
            # while no policy landed and each hit is still current. The
            # generation is compared after the awaited check, so a policy
            # added while it ran is seen too.
            if (
                not await fetchable(caller)
                or policies.generation != generation
            ):
                return []
            return [
                name
                for name in chosen
                if candidates_current(
                    first
                    if name == first.virtual
                    else PathSpec.from_str_path(name)
                )
            ]

        async def fetch(first: PathSpec, ahead: int | None) -> None:
            nonlocal earliest
            for virtual in fetched:
                entry = held.get(virtual)
                if isinstance(entry, FileEntry) and entry.content is not None:
                    held[virtual] = without_content(entry)
                    unread.add(virtual)
                    earliest = min(earliest, position[virtual])
            fetched.clear()
            caller = current_caller()
            generation = policies.generation
            if not await fetchable(caller):
                unread.clear()
                return
            unread.discard(first.virtual)
            names = await window(first, caller, ahead, generation)
            if not names or policies.generation != generation:
                return
            tried.update(names)
            try:
                rows = await mount.read_many(
                    names, READ_AHEAD_BYTES, None, None
                )
            except FS_ERRORS + (MemoryExhausted,) as exc:
                logger.debug("hits on %s read one by one: %s", scope, exc)
                rows = None
            kept = 0
            for row in rows or ():
                if isinstance(row, MissingPathError) or row.content is None:
                    continue
                entry = held.get(row.path.virtual)
                if (
                    not isinstance(entry, FileEntry)
                    or entry.content is not None
                ):
                    continue
                # The read's own row describes the bytes it answered,
                # which may be newer than the search's.
                held[row.path.virtual] = replace(
                    entry,
                    stat=entry.stat if row.stat is None else row.stat,
                    content=row.content,
                )
                unread.discard(row.path.virtual)
                fetched.append(row.path.virtual)
                kept += 1
            if not kept:
                unread.clear()

        async def read(
            path: PathSpec, ahead: int | None = None, *, take: bool = False
        ) -> bytes | None:
            if path.virtual in unread:
                async with fetching:
                    if path.virtual in unread:
                        await fetch(path, ahead)
            entry = held.get(path.virtual)
            if entry is None or (
                isinstance(entry, FileEntry) and entry.content is None
            ):
                return None
            if take and isinstance(entry, FileEntry):
                held[path.virtual] = without_content(entry)
            answer = await self._batch_hit(
                "read", path, entry, mount, candidates_current
            )
            if path.virtual in fetched and isinstance(entry, FileEntry):
                fetched.remove(path.virtual)
                if not take:
                    held[path.virtual] = without_content(entry)
            return answer if isinstance(answer, bytes) else None

        async def retained_read(path: PathSpec) -> bytes | None:
            entry = held.get(path.virtual)
            if not isinstance(entry, FileEntry) or entry.content is None:
                return None
            extension = get_extension(path.virtual)

            def current(p: PathSpec | None) -> bool:
                return not mount.renders(extension) and candidates_current(p)

            answer = await self._batch_hit("read", path, entry, mount, current)
            return answer if isinstance(answer, bytes) else None

        async def stat(path: PathSpec) -> FileStat | None:
            entry = held.get(path.virtual)
            if entry is None or (
                isinstance(entry, FileEntry) and entry.stat is None
            ):
                return None
            answer = await self._batch_hit(
                "stat", path, entry, mount, candidates_current
            )
            return answer if isinstance(answer, FileStat) else None

        def leaves(path: PathSpec) -> bool:
            entry = held.get(path.virtual)
            if isinstance(entry, MissingPathError):
                return False
            if entry is not None and entry.content is not None:
                return not candidates_current(path)
            return path.virtual not in unread and path.virtual not in tried

        def fetches(path: PathSpec) -> bool:
            return path.virtual in unread

        if explicit and not held:
            return None
        # What a search found is there, whichever of it the walk reads, so no
        # stored listing may leave it out. A batch read observes its own rows.
        if not explicit:
            await mount.observe_hits(
                virtual
                for virtual, entry in held.items()
                if isinstance(entry, FileEntry)
                and (entry.stat is not None or entry.content is not None)
                and unchanged_within_scope(virtual)
            )
        paths = dict.fromkeys(
            name
            for name, entry in held.items()
            if not isinstance(entry, MissingPathError)
        ).keys()
        return FileBatch(
            paths,
            candidates_current,
            read,
            stat,
            retained_read,
            can_prune,
            leaves,
            fetches,
            answer.let_go,
        )

    async def _batch_read_call(
        self, path: PathSpec, mount: MountEntry, caller: Caller, mark: VfsCall
    ) -> Call | None:
        """The read of ``path`` a grouped request to ``mount`` may fetch
        bytes for, walked and admitted now, or None to leave the path to
        its own read.

        Args:
            path (PathSpec): the file, as the command names it.
            mount (MountEntry): the mount the grouped request goes to.
            caller (Caller): the command reading it.
            mark (VfsCall): what the mount's VFS declares for a read.
        """
        virtual = path.virtual
        gate = caller.rule_gate
        if (
            virtual.endswith("/")
            or path.raw_path.endswith("/")
            or path.walk_error is not None
            or path.dotted is not None
            or not path.resolved
            or self._namespace.try_mount_for(virtual) is not mount
            or self._links.answers("read", virtual, {})
            or (gate is not None and gate.scopes(virtual))
            or not self._batch_readable(virtual, mount, caller)
        ):
            return None
        try:
            call = await self._walker.walk(
                "read", path, {"filetype": None}, gate, None, caller
            )
            self._walker.follow(call)
            if call.path.virtual != virtual or call.renders_read(mount):
                return None
            await self._admission.refuse_cross_mount(call, mount)
            await self._admission.admit(call, mount, mark)
        except FS_ERRORS as exc:
            logger.debug("read-ahead passes over %s: %s", path, exc)
            return None
        return call

    def _batch_readable(
        self, virtual: str, mount: MountEntry, caller: Caller
    ) -> bool:
        """Whether the mount's stored bytes can answer this path now."""
        stage = caller.stage
        return (
            sees(caller.visibility, self._namespace, virtual)
            and self._stored_batch_path(virtual)
            and virtual not in mount.revisions
            and revision_for(virtual) is None
            and not mount.holds_live_pipe(virtual)
            and not self._writes.held(mount, virtual)
            and not self._batch_redirected(virtual, caller)
            and (stage is None or not stage.open or not stage.under(virtual))
        )

    def can_confirm_missing(self, call: Call, mount: MountEntry) -> bool:
        """Whether a stored-key miss would be the namespace's answer too."""
        path = call.typed
        virtual = call.path.virtual
        caller = current_caller()
        return (
            virtual == path.virtual
            and not path.raw_path.endswith("/")
            and path.walk_error is None
            and path.dotted is None
            and path.resolved
            and norm_dir(virtual) != mount.prefix
            and not mount.retiring
            and self._namespace.try_mount_for(virtual) is mount
            and caller.session is call.caller.session
            and caller.visibility is call.vis
            and not self._namespace.namespace_stat(virtual, call.vis)
            and self._batch_readable(virtual, mount, caller)
            and not self._writes.held_around(mount, virtual)
            and not (call.name == "read" and call.renders_read(mount))
        )

    def _stored_batch_path(self, virtual: str) -> bool:
        """Whether a search hit names the backend path its read reaches."""
        try:
            return self._namespace.follow(virtual) == virtual
        except CycleError as exc:
            logger.debug(
                "search candidate %s reaches a link loop: %s", virtual, exc
            )
            return False

    def _batch_redirected(self, virtual: str, caller: Caller) -> bool:
        """Whether an output descriptor can replace a search answer."""
        for file in written_files(caller):
            if under_path(self._walker.followed(file.where.virtual), virtual):
                return True
        return caller.output_file is not None and under_path(
            self._walker.followed(caller.output_file), virtual
        )

    async def _batch_hit(
        self,
        name: Literal["read", "stat"],
        path: PathSpec,
        entry: FileEntry | MissingPathError,
        mount: MountEntry,
        current: Callable[[PathSpec | None], bool],
    ) -> bytes | FileStat | None:
        """Use a retained value through the ordinary per-file boundary."""
        if not current(path):
            return None
        caller = current_caller()
        await while_paused(caller)
        await self._admission.prepare(caller)
        call = await self._walker.walk(
            name,
            path,
            {"filetype": None} if name == "read" else {},
            caller.rule_gate if name == "read" else None,
            None,
            caller,
        )
        if (
            call.path.virtual != path.virtual
            or not current(path)
            or (name == "read" and not mount.vfs.supports("read"))
            or (
                name == "stat"
                and (
                    (
                        mount.read.policy is ReadPolicy.FRESH
                        and line_names(call)
                    )
                    or probe_answer(call, mount) is not None
                )
            )
        ):
            return None

        if isinstance(entry, MissingPathError):
            if not self.can_confirm_missing(
                call, mount
            ) or not mount.vfs.supports(name):
                return None
            await self._admission.admit(
                call, mount, declared(type(mount.vfs), name) or CALLS[name]
            )

            def still_missing() -> bool:
                return current(path) and self.can_confirm_missing(call, mount)

            if still_missing():
                raise confirm_missing(path, still_missing)
            return None

        answer = entry.stat if name == "stat" else entry.content
        if answer is None:
            return None

        async def as_served(held: bytes | FileStat) -> bytes | FileStat | None:
            if isinstance(held, bytes):
                return None if await self._cached.holds(call, mount) else held
            row = await self._merge.stat_row(
                call, mount, await sized(mount, call.path, held)
            )
            return row if isinstance(row, FileStat) else None

        def still_current(followed: PathSpec) -> bool:
            return followed.virtual == path.virtual and current(path)

        token = bind_caller(caller.changed({"rule_gate": None}))
        try:
            result = await self._cached.judge_held(
                call, answer, current=still_current, prepare=as_served
            )
            if result is None or not current(path):
                return None
            if isinstance(answer, bytes):
                recording = set_mount_context(mount.mount_id)
                try:
                    record(
                        name,
                        call.path.virtual,
                        str(mount.vfs.name),
                        len(answer),
                        start_op(),
                        fingerprint=entry.stat.fingerprint
                        if entry.stat
                        else None,
                        revision=entry.stat.revision if entry.stat else None,
                    )
                finally:
                    reset_caller(recording)
            return result
        finally:
            reset_caller(token)

    async def _read_held(
        self,
        mount: MountEntry,
        pairs: list[tuple[PathSpec, Call]],
        stats: Mapping[str, FileStat],
        held_bytes: int,
    ) -> dict[str, HeldFile]:
        """Read files for the caller on a mount whose reads the read-ahead
        holds, each past the checks its own read meets: admitted as that
        read is, its answer completed through the same boundary.

        A file the mount's index or the caller's stat does not size as a
        file of at most ``READ_AHEAD_BYTES``, an empty one (whose read asks
        whether a directory is there), one past the room the batch has
        left, one the walk declines and one refused here is left to its
        own read. The mount reads the rest in one call
        (``MountEntry.batch_read``), which observes its index once for all
        of them and keeps only what fits together in the room the batch
        had left, a file no row sized included.

        Args:
            mount (MountEntry): the mount, which holds its data locally or
                is a store in a workspace that keeps no reads.
            pairs (list[tuple[PathSpec, Call]]): each file as the caller
                named it, with its walked and followed read.
            stats (Mapping[str, FileStat]): the caller's stats of them, by
                the path it named.
            held_bytes (int): the bytes the batch already holds from the
                mounts read before this one.
        """
        await mount.ensure_ready()
        entries = await mount.index.get_many(
            [call.path.virtual for _, call in pairs]
        )
        mark = declared(type(mount.vfs), "read") or CALLS["read"]
        admitted: list[tuple[PathSpec, Call, Boundary]] = []
        total = READ_AHEAD_BYTES - held_bytes
        room = total
        # A live source reads named files together (``read_many``), which
        # bounds what it answers, or each file by its own read, which stops
        # past ``READ_AHEAD_BYTES``, so a file no row sizes joins it.
        unsized = not mount.vfs.local and not mount.vfs.caches_reads
        for path, call in pairs:
            row = entries.get(call.path.virtual) or stats.get(path.virtual)
            size = None if row is None else row.size
            if row is not None and row.type is not FileType.FILE:
                continue
            if size is None:
                if not unsized:
                    continue
            elif not size or size > room:
                continue
            try:
                await self._admission.refuse_cross_mount(call, mount)
                if await self._admission.declines(call):
                    continue
                boundary = await self._admission.admit(call, mount, mark)
            except Exception as exc:
                logger.debug("read-ahead leaves %s to its read: %s", path, exc)
                continue
            room -= size or 0
            admitted.append((path, call, boundary))
        if not admitted:
            return {}
        try:
            read = await mount.batch_read(
                [call.path.virtual for _, call, _ in admitted],
                READ_AHEAD_BYTES,
                held_bytes,
                total,
            )
        except Exception as exc:
            logger.debug("read-ahead on %s dropped: %s", mount.prefix, exc)
            return {}
        held: dict[str, HeldFile] = {}
        for path, call, boundary in admitted:
            data = read.get(call.path.virtual)
            if not data:
                continue
            try:
                answer = await boundary.complete(
                    mark, call.path, False, self._merge.filter(call, data)
                )
            except Exception as exc:
                logger.debug("read-ahead leaves %s to its read: %s", path, exc)
                continue
            if isinstance(answer, bytes) and answer:
                held[path.virtual] = HeldFile(call.path.virtual, answer)
        return held
