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
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import TypeVar, cast
from weakref import WeakKeyDictionary

from mirage.cache.context import capture_read, publish_read
from mirage.cache.errors import Unshared
from mirage.cache.file.io import latest_fingerprint, mutation_lock
from mirage.cache.file.mixin import FileCacheMixin
from mirage.cache.flight import Fill, ReadAhead, StreamFlight
from mirage.cache.index.config import Evicted
from mirage.cache.index.constants import (
    CHECKED_LIMIT,
    LISTING_TRUST_WINDOW,
    PROBED_LIMIT,
)
from mirage.cache.index.scope import (
    command_key,
    command_started,
    sole_command_started,
    tick,
)
from mirage.cache.index.store import IndexCacheStore
from mirage.cache.index.view import IndexView
from mirage.cache.types import Measured, OwnRead
from mirage.cache.versions import VersionScope
from mirage.context.session_context import (
    Caller,
    CommandKey,
    bind_caller,
    current_caller,
    reset_caller,
    with_caller,
)
from mirage.context.types import ListingRead
from mirage.errors.fs import is_aborting
from mirage.observe.context import line_version
from mirage.observe.record import OpRecord
from mirage.types import DEFAULT_READ_TTL, FileChangeKind, FileStat, PathSpec
from mirage.utils.key_prefix import mount_key

logger = logging.getLogger(__name__)

T = TypeVar("T")


class _ReadOrder:
    """Overlapping fills of one file, ordered by when they started."""

    def __init__(self) -> None:
        self.active: set[int] = set()
        self.latest = 0

    def admit(self, sent: int) -> bool:
        """Reserve publication under the file cache's mutation lock.

        Args:
            sent (int): the fill's start tick.
        """
        if sent not in self.active or sent < self.latest:
            return False
        self.latest = sent
        return True


class CacheManager:
    """Post-mutation cache coherence for one mount.

    A backend mutation has two cache consequences: the file-cache entry
    for the path is stale, and the parent directory listing in the
    index cache (including negative knowledge that the path does not
    exist) is stale. This class discharges both, synchronously, at the
    mutation site: core backend mutators report through
    ``mirage.cache.context`` right where they already emit observe
    records, so invalidation happens before the next command in a
    pipeline runs instead of after the whole command tree.
    """

    def __init__(
        self,
        file_cache: FileCacheMixin | None,
        index: IndexCacheStore,
        prefix: str,
        caches_reads: bool,
        owns_path: Callable[[str], bool] = lambda _: True,
        read_ttl: int = DEFAULT_READ_TTL,
        on_gone: Callable[[list[Evicted]], Awaitable[None]] | None = None,
        may_serve_listing: Callable[[str, str | None], Awaitable[bool]]
        | None = None,
        excluded_prefixes: Callable[[], tuple[str, ...]] = tuple,
        conditional: bool = False,
        owns_by_prefix: bool = False,
        listing_bodies: bool = False,
        forget: Callable[[str | None, FileChangeKind], None] | None = None,
    ) -> None:
        """Args:
        file_cache (FileCacheMixin | None): Workspace file cache
            store; entries are keyed by mount-absolute path.
        index (IndexCacheStore): The mount VFS's index cache;
            listings are keyed by mount-absolute path, which every
            backend agrees on.
        prefix (str): Mount prefix (e.g. "/data/").
        caches_reads (bool): Whether the file cache keeps this
            mount's reads: its VFS caches reads and the cache keeps
            anything. The file cache only holds paths for such mounts.
        owns_path (Callable[[str], bool]): whether this mount still
            owns a virtual cache key.
        read_ttl (int): lifetime of complete backend renders, and the
            cap on every listing this mount's view writes.
        on_gone (Callable[[list[Evicted]], Awaitable[None]] | None):
            cleanup for children a re-list found gone, injected because
            this class holds no mount and no dispatcher; None cleans
            nothing.
        may_serve_listing (Callable[[str, str | None], Awaitable[bool]]
            | None): the listing gate every view of this mount asks,
            with the folder and its stored version, before serving a
            cached listing; None serves them all.
        excluded_prefixes (Callable[[], tuple[str, ...]]): live nested
            mount roots protected from recursive deletion.
        conditional (bool): keep live sessions' observations independent
            of the shared cache for a conditional-write mount.
        owns_by_prefix (bool): ``owns_path`` owns exactly the keys under
            the prefix and outside ``excluded_prefixes``, so a RAM store
            can check ownership itself.
        listing_bodies (bool): a read may reuse command-local listing bytes.
        forget (Callable[[str | None, FileChangeKind], None] | None):
            drops what a change made untrue of the answers the mount's
            client keeps, with every drop of the mount's own caches: the
            path that changed, below the mount, None for a change that
            names none; None drops nothing.
        """
        self.version_scope = VersionScope()
        self._conditional = conditional
        self._owns_by_prefix = owns_by_prefix
        self._listing_bodies = listing_bodies
        self._forget = forget
        self._file_cache = file_cache
        self._index = index
        self._clock = index.clock
        self._prefix = prefix.rstrip("/")
        self._caches_reads = caches_reads
        self._owns_path = owns_path
        self._read_ttl = read_ttl
        self._on_gone = on_gone
        self._excluded_prefixes = excluded_prefixes
        self._may_serve_listing = may_serve_listing
        self._written: dict[str, tuple[int, float, int | None]] = {}
        self._checked: dict[str, tuple[str, int, float]] = {}
        self._refused: dict[str, tuple[str, int]] = {}
        self._checking: dict[
            str, tuple[int, float, asyncio.Task[str | None]]
        ] = {}
        self._check_bound = CHECKED_LIMIT
        self._probed: dict[str, tuple[int, int, FileStat]] = {}
        self._read_generation = 0
        # The read generation the last change began: every drop but a
        # host's own, which names none.
        self._changed = 0
        self._view: IndexView | None = None
        self._fills: dict[str, Fill] = {}
        self._streams: dict[str, StreamFlight] = {}
        self._orders: dict[str, _ReadOrder] = {}
        self._ahead: WeakKeyDictionary[CommandKey, ReadAhead] = (
            WeakKeyDictionary()
        )

    @asynccontextmanager
    async def mutation(self) -> AsyncIterator[None]:
        """Drain raw backend index access before mount cache eviction."""
        if self._file_cache is None:
            yield
            return
        async with mutation_lock(self._file_cache):
            yield

    async def drop(self, bodies: bool = True, outside: bool = False) -> None:
        """Drop this mount's listings and bodies, path unspecified.

        For a write that went past the dispatcher, so nothing here can say
        which file changed, only that this mount may no longer match its
        backend: native code (an external program, a remote runtime line),
        an account CLI writing to its service by id, or a mount command
        writing through its own client. Both caches go, because the two
        hide different writes: a stale listing hides a create or a delete,
        a stale body an edit. It also retires what the running command's
        probes saw.

        The index is expired rather than cleared, while this mount still
        owns it: a cleared index reads exactly like one that was never
        filled, so a backend that uses its index as the listing could
        not tell the drop from an empty tree. Comparing keys by prefix can
        also evict entries from mounts below the root mount. Those entries
        will be fetched again.

        Args:
            bodies (bool): drop the bodies too; False when the caller
                clears the whole file cache itself.
            outside (bool): the host dropped them, outside any line, and
                names no change: a command already running keeps its
                listings and its probes.
        """
        async with self.mutation():
            self.retire(outside=outside)
            if self._owns_path(self._prefix or "/"):
                if outside:
                    await self._index.outdate()
                else:
                    await self._index.invalidate()
            if bodies and self._caches_reads and self._file_cache is not None:
                await self._file_cache.remove(
                    self._prefix or "/", subtree=True
                )

    def scope_index(self) -> IndexCacheStore:
        """This mount's index, its backend metadata writes bound to the
        mount's lifetime.

        The view is reused because refill locks are keyed by index
        identity.
        """
        if self._file_cache is None:
            return self._index
        if self._view is None:
            self._view = IndexView(
                self._index,
                self._file_cache,
                self._prefix,
                self._owns_path,
                read_ttl=self._read_ttl,
                on_gone=self._cleanup,
                excluded_prefixes=self._excluded_prefixes,
                may_serve_listing=self._may_serve_listing,
                note_written=self._note_written,
                listed_this_command=self.listed_this_command,
                owns_by_prefix=self._owns_by_prefix,
            )
        return self._view

    async def _cleanup(self, gone: list[Evicted]) -> None:
        async with self.mutation():
            await self._gone_locked(
                [child for child in gone if self._owns_path(child.path)]
            )

    async def _gone_locked(self, gone: list[Evicted]) -> None:
        if not gone:
            return
        # A re-list found children gone: the backend changed under the
        # command, so nothing its probes saw is safe to serve.
        self.retire()
        if self._on_gone is not None:
            await self._on_gone(gone)

    def retire(
        self,
        key: str | None = None,
        kind: FileChangeKind = FileChangeKind.UNKNOWN,
        *,
        outside: bool = False,
    ) -> None:
        """Retire every in-flight read and every remembered probe answer.

        The one step every cache drop takes: a read that began before it
        must not stamp the cache after it, and an answer from before it,
        a probe's or one the client keeps, must not be served after it.

        Args:
            key (str | None): the path that changed; None when the drop
                names none.
            kind (FileChangeKind): how it changed.
            outside (bool): the host's own drop, which names no change: a
                probe's answer stays, since only the command that probed is
                served it.
        """
        self._read_generation += 1
        if not outside:
            self._changed = self._read_generation
            self._probed.clear()
        if self._forget is not None:
            self._forget(
                None if key is None else mount_key(key, self._prefix), kind
            )

    def _note_written(self, folder: str) -> None:
        self._written[folder] = (
            tick(),
            self._clock.monotonic(),
            sole_command_started(),
        )

    def listed_this_command(self, folder: str) -> bool:
        """Whether the running command fetched ``folder``'s listing itself.

        Stricter than ``listing_trusted``: outside a command no listing is
        the caller's own, and inside one only a listing fetched under the
        same command stamp is: not one another session fetched meanwhile,
        nor one a nested ``$(...)`` or function body fetched. A listing the
        command fetched stays its own until the command ends, so a
        long-running command does not see a name another client creates
        after it listed the folder.

        Args:
            folder (str): mount-absolute listing key.
        """
        written = self._written.get(folder)
        started = sole_command_started()
        return (
            written is not None
            and started is not None
            and written[2] == started
        )

    def listing_trusted(self, folder: str) -> bool:
        """Whether ``folder``'s listing is recent enough to serve under fresh.

        Inside a command: only if it was fetched since the command
        started, so one command re-lists a folder once however often it
        reads it. Outside any command (FUSE, a programmatic op) there is
        no command to belong to, so a listing fetched within
        ``LISTING_TRUST_WINDOW`` seconds is trusted instead: one ``ls -l``
        over FUSE is a burst of calls that can share a re-list until the
        window expires.

        Every view of the mount, shared or lock-held, records into one map,
        so a glob's write counts for the ``ls`` that follows it.

        Args:
            folder (str): mount-absolute listing key.
        """
        written = self._written.get(folder)
        if written is None:
            return False
        stamp, at, _ = written
        started = command_started()
        if started is not None:
            return stamp > started
        return self._clock.monotonic() - at < LISTING_TRUST_WINDOW

    def _prune_checks(self) -> None:
        # A check answers only a caller inside its window, so the rest are
        # dead weight; the next prune waits for the map to double.
        self._checked = {
            key: checked
            for key, checked in self._checked.items()
            if self._sent_recently(checked[1], checked[2])
        }
        self._refused = {
            key: refused
            for key, refused in self._refused.items()
            if key in self._checked and self._checked[key][1] == refused[1]
        }
        self._check_bound = max(CHECKED_LIMIT, 2 * len(self._checked))

    def _sent_recently(self, sent_tick: int, sent_at: float) -> bool:
        """Whether a version check is recent enough to answer for the caller.

        The rule ``listing_trusted`` applies to listings: inside a command,
        only a check sent after the command started, since one sent before
        may predate a change the command must see; outside any command, one
        sent within ``LISTING_TRUST_WINDOW`` seconds.

        Args:
            sent_tick (int): the tick taken just before the check was sent.
            sent_at (float): the monotonic second it was sent at.
        """
        started = command_started()
        if started is not None:
            return sent_tick > started
        return self._clock.monotonic() - sent_at < LISTING_TRUST_WINDOW

    async def checked_version(
        self, key: str, stored: str, check: Callable[[], Awaitable[str | None]]
    ) -> str | None:
        """The backend's listing version for ``key``, asking at most once.

        A check recent enough for the caller (``_sent_recently``) that
        answered ``stored`` is reused, so one command checks a mount once
        however many of its folders it lists. Otherwise a check in flight
        that is recent enough is shared, and only then is a new one sent;
        the newest in flight is the one later callers find. A remembered
        answer that differs from ``stored`` is asked again rather than
        trusted, since the listing may have been written since, unless that
        answer already refused this same ``stored``: nothing about that
        listing changed. The shared check is shielded, so one caller's
        cancellation never reaches the others.

        Args:
            key (str): what the version covers: the mount root, or a folder.
            stored (str): the version stored with the caller's listing.
            check (Callable[[], Awaitable[str | None]]): asks the backend;
                None when it answers no version.
        """
        checked = self._checked.get(key)
        if (
            checked is not None
            and self._sent_recently(checked[1], checked[2])
            and (
                checked[0] == stored
                or self._refused.get(key) == (stored, checked[1])
            )
        ):
            return checked[0]
        flight = self._checking.get(key)
        if flight is None or not self._sent_recently(flight[0], flight[1]):
            flight = self._send_check(key, check)
        version = await asyncio.shield(flight[2])
        checked = self._checked.get(key)
        if version != stored and checked is not None and checked[0] == version:
            self._refused[key] = (stored, checked[1])
        return version

    def _send_check(
        self, key: str, check: Callable[[], Awaitable[str | None]]
    ) -> tuple[int, float, asyncio.Task[str | None]]:
        sent_tick = tick()
        sent_at = self._clock.monotonic()

        async def run() -> str | None:
            version = await check()
            checked = self._checked.get(key)
            # Recorded here rather than by a waiter, so the answer lands
            # even when every waiter was cancelled; an older check that
            # lands late never replaces a newer one.
            if version is not None and (
                checked is None or checked[1] < sent_tick
            ):
                if checked is None and len(self._checked) >= self._check_bound:
                    self._prune_checks()
                self._checked[key] = (version, sent_tick, sent_at)
            return version

        def finished(completed: asyncio.Task[str | None]) -> None:
            flight = self._checking.get(key)
            if flight is not None and flight[2] is completed:
                self._checking.pop(key, None)
            # Retrieve failures even if every waiter was cancelled.
            if not completed.cancelled():
                completed.exception()

        task = asyncio.create_task(run())
        flight = (sent_tick, sent_at, task)
        self._checking[key] = flight
        task.add_done_callback(finished)
        return flight

    @property
    def caches_reads(self) -> bool:
        """Whether the file cache keeps this mount's reads."""
        return self._caches_reads

    @property
    def generation(self) -> int:
        """The last change so far, captured before a probe or a listing
        starts."""
        return self._changed

    def note_probed(self, path: PathSpec, stat: FileStat) -> None:
        """Remember what a probe or a direct stat got from the backend.

        Called only with an answer the backend gave: the reconciler's
        probe, and under any read policy a stat that asked the backend
        itself, since its point observation can expire the parent
        listing the next lookup would otherwise walk again. A stat served
        from an index row -- which may carry no content token -- never
        lands here. A path the backend reports gone records nothing: the
        probe asks the backend only when no answer is servable, so there
        is nothing left to take back. The newest ``PROBED_LIMIT`` answers
        are kept: a command asks about a path soon after it probed it, so
        a walk of any size holds no more than that, before or after it
        ends.

        Args:
            path (PathSpec): the probed path; only ``virtual`` is read.
            stat (FileStat): the backend's answer.
        """
        started = command_started()
        if started is None:
            return
        key = self._cache_key(path)
        self._probed.pop(key, None)
        self._probed[key] = (started, self._changed, stat)
        if len(self._probed) > PROBED_LIMIT:
            del self._probed[next(iter(self._probed))]

    def probed_stat(self, path: PathSpec) -> FileStat | None:
        """The backend's answer for ``path`` from this command's probe.

        A read command stats its own operand after the probe already asked
        the backend; asking again resolves through listings the command has
        not re-checked (or that its observation expired), and re-lists
        every folder on the path.
        The answer is served only inside the command that probed, and only
        while no cache drop has landed since: a write in the command
        (``sed -i``, ``> f``), the clear after an external program, and a
        re-list that found the path gone all retire it (``retire``), so the
        next stat goes back to the backend.

        Args:
            path (PathSpec): the path to look up; only ``virtual`` is read.
        """
        probed = self._probed.get(self._cache_key(path))
        started = command_started()
        if probed is None or started is None:
            return None
        stamp, generation, stat = probed
        if stamp != started or generation != self._changed:
            return None
        return stat

    async def retain_resolved_entry(
        self,
        path: PathSpec,
        generation: int,
        predecessor: str,
        entry: FileStat,
    ) -> None:
        """Retain a live fallback row only while its predecessor still owns the slot.

        Args:
            path (PathSpec): confirmed file path.
            generation (int): generation before the remote check.
            predecessor (str): serialized previous index row.
            entry (FileStat): confirmed replacement row.
        """
        key = self._cache_key(path)
        async with self.mutation():
            if generation != self._changed or not self._owns_path(key):
                return
            await self._locked_index().replace_if_unchanged(
                key, predecessor, entry
            )

    def _locked_index(self) -> IndexCacheStore:
        """A view for a caller already inside ``mutation()``.

        Never share or retain it beyond that hold. A distinct refill lock
        avoids lock inversion with readers of the shared view.
        """
        if self._file_cache is None:
            return self._index
        return IndexView(
            self._index,
            self._file_cache,
            self._prefix,
            self._owns_path,
            locked=True,
            read_ttl=self._read_ttl,
            on_gone=self._gone_locked,
            excluded_prefixes=self._excluded_prefixes,
            may_serve_listing=self._may_serve_listing,
            note_written=self._note_written,
            listed_this_command=self.listed_this_command,
            owns_by_prefix=self._owns_by_prefix,
        )

    async def _evict_dir(self, key: str) -> None:
        """Drop one directory's cached listing.

        Both spellings of the directory go, because a backend may have
        keyed it with or without its trailing slash and an eviction that
        hits no key is silent.

        Args:
            key (str): Cache key of the directory (mount-absolute).
        """
        await self._index.invalidate_dir(key)
        await self._index.invalidate_dir(key + "/")

    def _cache_key(self, path: PathSpec) -> str:
        """Cache key for a path, derived rather than inferred.

        Both caches this class evicts from are keyed by the
        mount-absolute virtual path, so that is what this returns: the
        mount prefix still attached, not the mount-relative spelling
        ``mount_key`` produces on the way there.

        Only ``virtual`` is read, and the key is rebuilt against this
        manager's own prefix, exactly as ``Mount.call`` rebuilds
        one before handing a path to a backend. The caller's
        ``vfs_path`` is deliberately ignored: it is not a fact
        this class can trust, because ``PathSpec.from_str_path``
        fabricates one ("assumed root-mounted") for any caller that
        does not know its mount, and ~50 sites take that default.

        Which convention arrived cannot be told by comparing the two
        strings: under a ``/d`` mount a mount-relative ``/d`` and an
        absolute ``/d`` are the same characters naming different files,
        and a wrong guess is quiet -- a key one level off simply evicts
        nothing.

        Args:
            path (PathSpec): Path to key; only ``virtual`` is read.
        """
        key = mount_key(path.virtual, self._prefix)
        return f"{self._prefix}/{key}" if key else self._prefix or "/"

    def _readable_cache(self, key: str) -> FileCacheMixin | None:
        """The file cache this manager may read ``key`` from, if any.

        Args:
            key (str): Mount-absolute cache key.
        """
        if not self._caches_reads or not self._owns_path(key):
            return None
        return self._file_cache

    def lose(self, path: PathSpec, version: str | None) -> None:
        """Remember a refusal: the version it lost on stands until a read.

        Args:
            path (PathSpec): the refused path.
            version (str | None): the losing version, None to forget it.
        """
        session = current_caller().session
        if self._conditional and session is not None:
            session.versions.keep(
                self.version_scope,
                "/" + mount_key(path.virtual, self._prefix),
                version,
            )

    def observe_miss(self, path: PathSpec, caller: Caller) -> None:
        """Record that ``caller``'s session found no file at ``path``.

        It lifts a refusal the running line marked on ``path`` earlier,
        as a read that finds the file does.

        Args:
            path (PathSpec): the path a read or stat found missing.
            caller (Caller): the session that looked.
        """
        if (
            not self._conditional
            or caller.session is None
            or caller.policy_read
            or not caller.version_reads
            or not self._owns_path(path.virtual)
        ):
            return
        caller.session.versions.keep(
            self.version_scope,
            "/" + mount_key(path.virtual, self._prefix),
            OwnRead.ABSENT,
        )
        if caller.recorder is not None:
            lost = caller.recorder.lost
            lost.lift(path.virtual, lost.count)

    def observe(self, rec: OpRecord, caller: Caller | None = None) -> None:
        """Record this session's result, never another session's cache entry.

        Args:
            rec (OpRecord): result stamped by the backend or cache read.
            caller (Caller | None): owner of an admitted read, including
                late stream pulls.
        """
        caller = caller if caller is not None else current_caller()
        if (
            not self._conditional
            or caller.session is None
            or caller.policy_read
            or not caller.version_reads
        ):
            return
        if not self._owns_path(rec.path):
            return
        caller.session.versions.observe(
            self.version_scope, "/" + mount_key(rec.path, self._prefix), rec
        )

    async def keep_version(self, path: PathSpec, version: Measured) -> None:
        """Keep ``version`` for ``path`` without bytes, if this mount caches.

        A refused write keeps the condition it lost on, so the next write
        without a read sends it again. A cache that refuses the entry is
        logged, never raised: the refusal itself already stands.

        Args:
            path (PathSpec): the path refused.
            version (Measured): the version the write lost on, ABSENT for
                a create.
        """
        key = self._cache_key(path)
        session = current_caller().session
        if self._conditional and session is not None:
            session.versions.keep(
                self.version_scope,
                "/" + mount_key(path.virtual, self._prefix),
                version,
            )
            return
        if (
            self._file_cache is None
            or not self._owns_path(key)
            or not isinstance(version, str)
        ):
            return
        try:
            async with mutation_lock(self._file_cache):
                await self._file_cache.keep_fingerprints({key: version})
        except Exception:
            logger.warning("version not kept for %s", key, exc_info=True)

    async def read_version(self, path: PathSpec) -> Measured | None:
        """The version this mount last saw for ``path``, None when none.

        Conditional mounts use the live session's own observations, with
        current-line refusals taking precedence. Without a session, and
        on unconditional mounts, use current-line records then the shared
        cache's token. Cache eviction never clears a session's history.

        Args:
            path (PathSpec): the path written.
        """
        return (await self.read_versions([path]))[0]

    async def read_versions(
        self, paths: list[PathSpec]
    ) -> list[Measured | None]:
        """``read_version`` for many paths; session history needs no I/O.

        Args:
            paths (list[PathSpec]): the paths asked about.
        """
        session = current_caller().session
        if self._conditional and session is not None:
            recorder = current_caller().recorder
            out: list[Measured | None] = []
            for path in paths:
                lost = (
                    recorder.lost.version(path.virtual)
                    if recorder is not None
                    and recorder.lost.holds(path.virtual)
                    else None
                )
                out.append(
                    lost
                    or session.versions.read(
                        self.version_scope,
                        "/" + mount_key(path.virtual, self._prefix),
                    )
                )
            return out
        out = [None] * len(paths)
        pending: list[tuple[int, str]] = []
        recorder = current_caller().recorder
        for i, path in enumerate(paths):
            key = self._cache_key(path)
            if recorder is not None:
                known, version = line_version(
                    recorder.index, recorder.lost, key
                )
                if known:
                    out[i] = version
                    continue
            if self._file_cache is not None and self._owns_path(key):
                pending.append((i, key))
        if pending and self._file_cache is not None:
            tokens = await self._file_cache.fingerprints(
                [key for _, key in pending]
            )
            for (i, _), token in zip(pending, tokens):
                out[i] = token
        return out

    def _joinable(self, generation: int, sent: int, fresh: bool) -> bool:
        """Whether a cold read in progress may answer another reader.

        Only one that no write has retired since it began. Under the
        ``fresh`` read policy, or past a host's own drop, only one sent
        after the reader's command started, since one sent before may
        predate a change the command must see.

        Args:
            generation (int): the read generation it began in.
            sent (int): the tick it was sent at.
            fresh (bool): the reader's mount reads under ``fresh``.
        """
        if generation < self._changed:
            return False
        if not fresh and generation == self._read_generation:
            return True
        started = command_started()
        return started is not None and sent > started

    async def fill(
        self,
        path: PathSpec,
        fetch: Callable[[], Awaitable[T]],
        keep: Callable[[], bool] | None = None,
        *,
        fresh: bool = False,
        joined: Callable[[bytes, str | None], None] | None = None,
        ahead: bool = False,
    ) -> T:
        """Run a cold whole-file read and keep its bytes for the next one.

        For the dispatcher, which probed the cache itself. A cold read of
        the same file already in progress answers instead, when it may
        (``_joinable``): its bytes, with its token published to this
        reader's captures and handed to ``joined``. Its error is this
        reader's too, unless it answered no bytes or its reader was
        cancelled, when this reader fetches its own. A write that lands
        while the fetch runs retires the generation, so the bytes it read
        are not kept; an answer that is not bytes is returned and kept
        nowhere. A listing body belongs to its command alone, so its
        joiners also fetch their own bytes.
        ``keep``, when given, is asked after the fetch with the cache's
        mutation lock held and has the last say over whether the bytes
        are kept; the dispatcher passes "no renderer resolves for the
        read". It must be synchronous.

        Args:
            path (PathSpec): file being read.
            fetch (Callable): cold whole-file reader.
            keep (Callable[[], bool] | None): whether the bytes may still
                be kept once fetched; None keeps them.
            fresh (bool): the mount reads under the ``fresh`` policy.
            joined (Callable[[bytes, str | None], None] | None): told the
                bytes and token when another read answered this one.
            ahead (bool): the running command has yet to read the file: its
                bytes are held for that read, which a host's drop leaves
                them to.
        """
        key = self._cache_key(path)
        flight = self._fills.get(key)
        if flight is not None and self._joinable(
            flight.generation, flight.sent, fresh
        ):
            try:
                shared, token = await asyncio.shield(flight.answer)
            except Unshared:
                logger.debug(
                    "%s fetched again: its shared read had no bytes", key
                )
            else:
                publish_read(key, shared, token)
                if joined is not None:
                    joined(shared, token)
                if ahead:
                    self._hold_ahead(key, shared, token, flight.generation)
                return cast(T, shared)
        generation = self._read_generation
        recorder = current_caller().recorder
        start = len(recorder.sink) if recorder is not None else 0
        flight = Fill(
            generation, tick(), asyncio.get_running_loop().create_future()
        )
        self._fills[key] = flight
        self._start_fill(key, flight.sent)
        try:
            listing = ListingRead() if self._listing_bodies else None
            data, facts = await capture_read(key, fetch, listing)
            if not isinstance(data, bytes) or (
                listing is not None and listing.reused
            ):
                flight.fail(Unshared())
                return data
            if facts:
                same = all(fp == facts[0] for fp in facts)
                token = facts[0] if same else None
            else:
                records = (
                    recorder.sink[start:] if recorder is not None else None
                )
                token = latest_fingerprint(records, key)
            await self._keep(
                key,
                data,
                lambda: token,
                self._admits(key, flight.sent, generation, keep),
            )
            flight.done(data, token)
            if ahead:
                self._hold_ahead(key, data, token, generation)
            return data
        except Exception as exc:
            flight.fail(Unshared() if is_aborting(exc) else exc)
            raise
        except BaseException:
            flight.fail(Unshared())
            raise
        finally:
            self._end_fill(key, flight.sent)
            if self._fills.get(key) is flight:
                del self._fills[key]

    def _hold_ahead(
        self, key: str, data: bytes, token: str | None, generation: int
    ) -> None:
        """Hold a file the running command read ahead, unless something
        changed while it was read.

        Args:
            key (str): file cache key.
            data (bytes): the file.
            token (str | None): the token it was read with.
            generation (int): the read generation its fetch began in.
        """
        command = command_key()
        if command is not None and generation >= self._changed:
            self._ahead.setdefault(command, ReadAhead()).hold(
                key, data, token, self._changed
            )

    def held_ahead(self, path: PathSpec) -> bool:
        """Whether the running command has read ``path`` ahead and has yet
        to read it.

        Args:
            path (PathSpec): file asked about.
        """
        command = command_key()
        held = None if command is None else self._ahead.get(command)
        return held is not None and held.holds(
            self._cache_key(path), self._changed
        )

    def take_ahead(self, path: PathSpec) -> tuple[bytes, str | None] | None:
        """What the running command read ahead of ``path``, with its token,
        for its read of it.

        Args:
            path (PathSpec): file being read.
        """
        command = command_key()
        held = None if command is None else self._ahead.get(command)
        if held is None:
            return None
        return held.take(self._cache_key(path), self._changed)

    def fill_stream(
        self,
        path: PathSpec,
        opener: Callable[[], tuple[AsyncIterator[bytes], list[OpRecord]]],
        keep: Callable[[], bool] | None = None,
        *,
        fresh: bool = False,
    ) -> tuple[AsyncIterator[bytes], list[OpRecord], bool]:
        """Open a cold streamed read that keeps its bytes for the next.

        A cold stream of the same file already in progress answers
        instead, when it may (``_joinable``) and still holds every chunk:
        this reader replays what it buffered, then follows, and nothing is
        opened. Otherwise ``opener`` opens the source, and readers that
        come while it runs share it. The bytes are kept once the last
        chunk is pulled, under the rules ``fill`` keeps by (a write that
        lands while the stream runs retires the generation, and ``keep``
        has the last say), labelled with the token its backend recorded.
        A stream every reader closed early, or larger than the cache's
        drain budget, keeps nothing, so the cache never reads past what
        a reader pulled and never holds more than it could.

        A command that can reuse a listing gets a private stream. Its
        source may only choose the listing as the first chunk is pulled.

        Args:
            path (PathSpec): file being read.
            opener (Callable): opens the cold stream, with the records
                its backend will record into.
            keep (Callable[[], bool] | None): whether the bytes may still
                be kept once read; None keeps them.
            fresh (bool): the mount reads under the ``fresh`` policy.

        Returns:
            tuple: the reader's stream, the records its backend records
                into, and whether it joined a stream already open.
        """
        key = self._cache_key(path)
        cache = self._readable_cache(key)
        if cache is None:
            stream, records = opener()
            return stream, records, False
        held = self._streams.get(key)
        if (
            held is not None
            and held.joinable
            and self._joinable(held.generation, held.sent, fresh)
        ):
            return held.reader(), held.records, True
        generation = self._read_generation
        listing = (
            ListingRead()
            if self._listing_bodies and command_started() is not None
            else None
        )
        if listing is None:
            stream, records = opener()
        else:
            caller = current_caller().changed({"listing_read": listing})
            binding = bind_caller(caller)
            try:
                stream, records = opener()
                stream = with_caller(stream, caller)
            finally:
                reset_caller(binding)

        sent = tick()

        async def kept(data: bytes) -> None:
            if listing is not None and listing.reused:
                return
            await self._keep(
                key,
                data,
                lambda: latest_fingerprint(records, key),
                self._admits(key, sent, generation, keep),
            )

        def leave() -> None:
            self._end_fill(key, sent)
            if self._streams.get(key) is flight:
                del self._streams[key]

        flight = StreamFlight(
            stream,
            records,
            generation,
            sent,
            cache.drain_budget,
            kept,
            leave,
        )
        self._start_fill(key, sent)
        if listing is None:
            self._streams[key] = flight
        return flight.reader(), records, False

    def _start_fill(self, key: str, sent: int) -> None:
        if self._listing_bodies:
            self._orders.setdefault(key, _ReadOrder()).active.add(sent)

    def _end_fill(self, key: str, sent: int) -> None:
        order = self._orders.get(key)
        if order is not None:
            order.active.discard(sent)
            if not order.active:
                del self._orders[key]

    def _admits(
        self,
        key: str,
        sent: int,
        generation: int,
        keep: Callable[[], bool] | None,
    ) -> Callable[[], bool]:
        """An independent stream must not overwrite a newer live fill.
        Only fills eligible to publish advance the order.

        Args:
            key (str): file cache key.
            sent (int): the fill's start tick.
            generation (int): the read generation the read began in.
            keep (Callable[[], bool] | None): the caller's last say.
        """

        def admit() -> bool:
            if generation != self._read_generation or (
                keep is not None and not keep()
            ):
                return False
            if not self._listing_bodies:
                return True
            order = self._orders.get(key)
            return order is not None and order.admit(sent)

        return admit

    async def keep_written(
        self, path: PathSpec, data: bytes, fingerprint: str | None
    ) -> None:
        """Keep a write's bytes for the next read, as a read keeps its own.

        Args:
            path (PathSpec): the path written.
            data (bytes): the bytes the file now holds.
            fingerprint (str | None): the token the write's backend
                answered, None when it vouched for none.
        """
        await self._keep(
            self._cache_key(path), data, lambda: fingerprint, lambda: True
        )

    async def _keep(
        self,
        key: str,
        data: bytes,
        token: Callable[[], str | None],
        admit: Callable[[], bool],
    ) -> None:
        """Store bytes a read or a write settled on, unless they went stale.

        The one way bytes enter the file cache. The checks run under the
        cache's mutation lock, so a name this mount stopped owning or
        caching keeps nothing, nor do bytes ``admit`` refuses. Bytes over
        the whole cache limit would evict every warm entry, so the copy
        held for the key, now stale, goes instead; a store that refuses
        the bytes (out of memory, a value over its size limit) costs only
        the next read a fetch, so the refusal is logged, never raised, and
        the stale copy goes too.

        Args:
            key (str): the cache key.
            data (bytes): the bytes to keep.
            token (Callable[[], str | None]): their backend token.
            admit (Callable[[], bool]): the last say, asked under the lock.
        """
        cache = self._file_cache
        if cache is None:
            return
        async with mutation_lock(cache):
            if not (self._caches_reads and self._owns_path(key) and admit()):
                return
            try:
                if len(data) > cache.cache_limit:
                    await cache.remove(key)
                else:
                    await cache.set(
                        key, data, fingerprint=token(), ttl=self._read_ttl
                    )
            except Exception:
                logger.warning("cache fill refused for %s", key, exc_info=True)
                try:
                    await cache.remove(key)
                except Exception:
                    logger.warning(
                        "stale copy not dropped for %s", key, exc_info=True
                    )

    async def cached_sizes(self, paths: list[PathSpec]) -> list[int | None]:
        """Return each cached render's byte length, in path order, without
        revalidating or fetching the bytes.

        The size backfill a render-dependent backend cannot answer for
        itself (the dispatcher's stat) runs only where the backend
        reported no size, which is exactly the API mounts, so gating it
        would turn a stat into a backend stat. It answers a length rather
        than content, so nothing can serve unverified bytes through it.

        Args:
            paths (list[PathSpec]): the paths to look up.
        """
        keys = [self._cache_key(path) for path in paths]
        held = [key for key in keys if self._readable_cache(key) is not None]
        if not held or self._file_cache is None:
            return [None] * len(keys)
        sizes = dict(zip(held, await self._file_cache.sizes(held)))
        return [sizes.get(key) for key in keys]

    async def is_cached(self, path: PathSpec) -> bool:
        """Whether a read of ``path`` would be served from the cache,
        asked of the store without fetching the bytes.

        Args:
            path (PathSpec): the path to look up.
        """
        key = self._cache_key(path)
        cache = self._readable_cache(key)
        return cache is not None and await cache.exists(key)

    async def invalidate(
        self,
        path: PathSpec,
        kind: FileChangeKind,
        row: FileStat | None = None,
        *,
        leaf: bool = False,
        probed: FileStat | None = None,
    ) -> None:
        """Drop what a change at ``path`` made stale.

        The kind decides how far down it reaches:

        - CREATE, UPDATE, and MOVE at its landing: the body, and the
          path's entry in its parent's listing. A CREATE that answered
          its new entry's stat (``row``) keeps that entry where the
          parent's listing names it instead, so a listing of the parent
          and the next level of a nested create need no request; a row
          naming another file (a store that matches names without case
          wrote the one it holds) proves nothing, so the parent is
          listed again.
        - DELETE: the body, the path's own listing and its parent entry,
          and what is cached beneath it when a listing at or under it is
          still cached. That probe is for a remover that cannot say it
          removed a folder (a notified DELETE, the vacated side of a
          MOVE): a folder's nested listings and bodies were cached under
          keys of their own, while a plain file must not pay a subtree
          drop, which on a Redis file cache scans the whole keyspace. A
          remover that knows nothing was below (``leaf``: unlink, rmdir)
          skips it. A folder with no listing cached at or under it keeps
          the bodies cached beneath it until their ttl.
        - UNKNOWN: everything cached at and below the path, as a push
          notification that names only a folder, a recursive delete or a
          directory rename needs.

        Then the path's ancestors drop their entries in their parents'
        listings: a keyed store materializes every missing level of a key
        in one put, so those listings gained entries too. Each affected
        listing becomes partial and keeps its unaffected siblings. Every
        change retires this mount's in-flight reads and probe answers, all
        but ``probed``.

        Args:
            path (PathSpec): the changed path; only ``virtual`` is read.
            kind (FileChangeKind): what happened, which decides the reach.
            row (FileStat | None): a CREATE's new entry, kept in its
                parent's listing; None drops that entry.
            leaf (bool): a DELETE whose remover knows nothing was below
                the path.
            probed (FileStat | None): the backend's answer the change was
                found by, which this command's probe keeps serving for
                ``path`` (``probed_stat``) past the retire.
        """
        key = self._cache_key(path)
        try:
            self.retire(key, kind)
            started = command_started()
            if probed is not None and started is not None:
                self._probed[key] = (started, self._changed, probed)
            if self._caches_reads and self._file_cache is not None:
                await self._file_cache.remove(key)
            if kind is FileChangeKind.UNKNOWN:
                await self._drop_below(key)
                await self._invalidate_removed(key)
            elif kind is FileChangeKind.DELETE:
                try:
                    if not leaf and await self._index.holds_subtree(key):
                        await self._drop_below(key)
                finally:
                    await self._invalidate_removed(key)
            elif (
                kind is FileChangeKind.CREATE
                and row is not None
                and row.name == key.rsplit("/", 1)[-1]
            ):
                deadline = (
                    None
                    if self._read_ttl is None
                    else datetime.fromtimestamp(
                        self._index.clock.now(), timezone.utc
                    )
                    + timedelta(seconds=self._read_ttl)
                )
                await self._index.add_entry(key, row, deadline)
            else:
                await self._index.invalidate_entry(key)
        finally:
            parent = key.rsplit("/", 1)[0]
            while parent and parent != self._prefix:
                await self._index.invalidate_entry(parent)
                parent = parent.rsplit("/", 1)[0]

    async def _invalidate_removed(self, key: str) -> None:
        await self._evict_dir(key)
        await self._index.invalidate_entry(key)

    async def _drop_below(self, key: str) -> None:
        excluded = self._excluded_prefixes()
        if self._caches_reads and self._file_cache is not None:
            await self._file_cache.remove(key, subtree=True, excluded=excluded)
        await self._index.invalidate_prefix(key, excluded=excluded)
