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

import logging
import posixpath
from collections.abc import Collection
from typing import Any

from mirage.cache.file.mixin import FileCacheMixin
from mirage.errors.constants import FS_ERRORS
from mirage.observe.constants import WRITE_FINGERPRINT_OPS
from mirage.observe.context import active_lost
from mirage.observe.record import OpRecord
from mirage.types import (
    DEFAULT_READ_TTL,
    CacheFacts,
    FileChangeKind,
    FileStat,
    FileType,
    PathSpec,
    Visibility,
)
from mirage.utils.clock import system_now
from mirage.utils.dates import now_iso
from mirage.utils.key_prefix import under_path
from mirage.workspace.dispatcher.call import Call, operands
from mirage.workspace.dispatcher.constants import (
    COPY_OPS,
    DESTINATION_OPS,
    STAMP_WRITE_OPS,
)
from mirage.workspace.dispatcher.reader import sees
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.mount.write_policy import keeps_versions

logger = logging.getLogger(__name__)


def facts_of(mount: MountEntry | None) -> CacheFacts:
    """The cache facts of the mount that owns a path.

    Args:
        mount (MountEntry | None): the owning mount, None when there is
            none (or it is no longer the one the command started with).
    """
    if mount is None or mount.retiring or not mount.caches_reads:
        return CacheFacts(cacheable=False, ttl=DEFAULT_READ_TTL)
    return CacheFacts(
        cacheable=True,
        ttl=mount.read.ttl,
        keeps_versions=keeps_versions(mount.write),
    )


def _appends_nothing(name: str, kwargs: dict[str, Any]) -> bool:
    """Whether a completed write op was an append of no bytes.

    That is an open for appending (``true >> f``): it may create the
    file, but it leaves an existing one's times as they were.

    Args:
        name (str): the write op that ran.
        kwargs (dict[str, Any]): its kwargs; an append's ``data``.
    """
    return name == "append" and not kwargs.get("data")


def _record_of(
    records: list[OpRecord], ops: Collection[str], virtual: str
) -> OpRecord | None:
    """The last of a write's records that one of ``ops`` made at
    ``virtual``.

    Args:
        records (list[OpRecord]): the records the write emitted.
        ops (Collection[str]): the op names to look for.
        virtual (str): the path the write ran on.
    """
    return next(
        (
            rec
            for rec in reversed(records)
            if rec.op in ops and rec.path == virtual
        ),
        None,
    )


class WriteSettler:
    """What a write changes beside the store: the caches above its path,
    the bytes kept for the next read, and the node table's links and
    attributes at its names.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        cache (FileCacheMixin): the workspace's file cache.
    """

    def __init__(self, namespace: Namespace, cache: FileCacheMixin) -> None:
        self._namespace = namespace
        self._cache = cache

    async def settle_write(
        self,
        mount: MountEntry,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
        vis: Visibility | None,
        created: Any = None,
    ) -> None:
        """What a write changes beside the store: the caches above the
        path, and the node table's links and attributes at its names.

        A copy reads its path, so only its ``dst`` changes: the copy is
        a new file there, or a new tree. A create that answers its new
        entry's stat has it kept where its parent's listing names it, in
        place of dropping that listing for a re-list: the create is the
        one change to it, and the next level of a nested create finds
        its parent there.

        Args:
            mount (MountEntry): the mount the write ran on.
            name (str): the write op that ran.
            path (PathSpec): the path it wrote, after any follow.
            kwargs (dict[str, Any]): the op's kwargs; a rename's or a
                copy's ``dst`` is the moved or copied name.
            vis (Visibility | None): the writer's view.
            created (Any): what the op answered; a ``FileStat`` is the
                stat of the entry it created or replaced.
        """
        opened = _appends_nothing(name, kwargs)
        observed = (
            system_now() if name in STAMP_WRITE_OPS and not opened else None
        )
        row = created if isinstance(created, FileStat) else None
        dst = kwargs.get("dst") if name in DESTINATION_OPS else None
        if name in COPY_OPS and isinstance(dst, PathSpec):
            copied = system_now()
            await self.changed(
                mount, dst, FileChangeKind.CREATE, row, observed=copied
            )
            if name == "dir_copy":
                await self._settle_tree_copy(mount, path, dst, copied)
            return
        # rename(2) moves a file without touching its times, which the
        # node table carries to the new name below. rm_r takes everything
        # below with it: the cached bodies and listings, and the links and
        # overlays only the node table holds there.
        await self.changed(
            mount,
            path,
            FileChangeKind.UNKNOWN
            if name == "rm_r"
            else FileChangeKind.DELETE
            if name in ("unlink", "rmdir")
            else FileChangeKind.CREATE,
            None if name == "rename" else row,
            observed=observed,
            times=not opened and name != "rename",
        )
        for _, other in operands(name, kwargs):
            await self.changed(mount, other, FileChangeKind.UPDATE)
        if name == "rm_r":
            await self._namespace.purge_under(path.virtual)
        if name in ("unlink", "rmdir", "rm_r"):
            # The name no longer holds that file, so what was set on
            # it (overlay mode and owner, extended attributes) goes
            # with it, as the shell's rm already drops it: a file
            # created there next starts bare on every surface.
            await self._namespace.drop_overlay(path.virtual)
            if name == "rmdir":
                # The link check ran before the backend was asked, so
                # a visible link below now was created since: it is
                # younger than this rmdir, lands after it in the
                # serial order (a link synthesizes its parents), and
                # the purge taking the directory's hidden nodes must
                # not take it too.
                arrived = frozenset(
                    link
                    for link, _ in self._namespace.link_stats_below(
                        path.virtual
                    )
                    if sees(vis, self._namespace, link)
                )
                await self._namespace.purge_under(path.virtual, keep=arrived)
        if name == "rename" and isinstance(kwargs.get("dst"), PathSpec):
            # A rename re-anchors the whole subtree under its source, so
            # what was cached one level down under either name is stale,
            # not just the two paths and their parents: left there, a
            # moved directory's old name answered ``stat`` and ``ls`` from
            # its cached children.
            for moved in (path, kwargs["dst"]):
                await self.changed(
                    mount, moved, FileChangeKind.UNKNOWN, times=False
                )
            if row is not None:
                await self.changed(
                    mount,
                    kwargs["dst"],
                    FileChangeKind.CREATE,
                    row,
                    times=False,
                )
            # rename(2) replaces the destination, so a node the
            # table holds at that name does not survive the move.
            # A link left there shadowed the file that had just
            # landed: the listing showed the new file, every read
            # followed the old link, and the moved content was
            # reachable under no name at all.
            await self._namespace.unlink(kwargs["dst"].virtual)
            # The subtree moves with it, and only the node table can
            # move the part of it no backend holds: a link or an
            # attr overlay below the source is addressed by absolute
            # path, so it would otherwise stay behind at a name the
            # rename has emptied. The destination's own subtree is
            # replaced first, as rename(2) replaces what it lands on.
            await self._namespace.purge_under(kwargs["dst"].virtual)
            # The node at the source itself is not part of the
            # subtree below it, so re-anchoring that subtree leaves
            # it behind: the mode or ownership a chmod recorded
            # stayed at the emptied name, never reached the
            # landing, and was inherited by whatever was created at
            # the old name next. Shell mv compensates for this in
            # its own prepare step; a verb reaching the dispatcher
            # directly, as git mv does, had nothing to.
            await self._namespace.rename(path.virtual, kwargs["dst"].virtual)
            await self._namespace.rename_under(
                path.virtual, kwargs["dst"].virtual
            )

    async def _settle_tree_copy(
        self, mount: MountEntry, src: PathSpec, dst: PathSpec, observed: float
    ) -> None:
        """What a tree copy changed under ``dst``: each entry it wrote.

        The copy merges into what ``dst`` already held, so a file it left
        keeps its cached copy and the version a conditional write needs;
        the files and directories it wrote are the source's, listed after
        the copy, so an empty directory it made drops its folder's
        listing too.

        Args:
            mount (MountEntry): the mount the copy ran on.
            src (PathSpec): the copied tree.
            dst (PathSpec): where it landed.
            observed (float): epoch seconds the copy wrote them.
        """
        base = src.virtual.rstrip("/")
        landing = dst.virtual.rstrip("/")
        for virtual in await self._entries_below(mount, src.virtual):
            await self.changed(
                mount,
                PathSpec.from_str_path(landing + virtual[len(base) :]),
                FileChangeKind.CREATE,
                observed=observed,
            )

    async def _entries_below(self, mount: MountEntry, root: str) -> list[str]:
        """Every file and directory at any depth under ``root``, through
        the mount's own listing.

        Args:
            mount (MountEntry): the mount serving ``root``.
            root (str): absolute virtual directory path.
        """
        entries: list[str] = []
        pending = [root]
        while pending:
            directory = pending.pop()
            for entry in await mount.call("readdir", directory):
                child = entry.rstrip("/")
                entries.append(child)
                row = await mount.call("stat", child)
                if row.type is FileType.DIRECTORY:
                    pending.append(child)
        return entries

    async def evict_failed_write(
        self,
        mount: MountEntry,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
    ) -> None:
        """Drop what a write that raised may have made stale.

        A write that fails partway may already have changed the store (a
        paginated delete, a copy that merged some children), so the
        caches at and below every name it reaches go either way; the
        node table moves only with a write that landed. The version the
        line held for each name is kept, so the next write there stays
        conditioned on what the agent read, and so is each version the
        line marked lost under them, which a refused conditional write
        kept: a retry without a read is refused again. Over-dropping costs
        a refetch. An eviction error is logged, not raised, so the caller
        still learns why the write failed.

        Args:
            mount (MountEntry): the mount the write ran on.
            name (str): the write op that raised.
            path (PathSpec): the path it wrote.
            kwargs (dict[str, Any]): the op's kwargs; a rename's or a
                copy's ``dst`` is the other name it reaches.
        """
        dst = kwargs.get("dst") if name in DESTINATION_OPS else None
        names = [] if name in COPY_OPS else [path]
        if isinstance(dst, PathSpec):
            names.append(dst)
        names.extend(other for _, other in operands(name, kwargs))
        manager = mount.cache_manager
        for target in names:
            try:
                version = (
                    await manager.read_version(target)
                    if manager is not None
                    else None
                )
                await self.changed(
                    mount, target, FileChangeKind.UNKNOWN, times=False
                )
                if manager is not None and version:
                    await manager.keep_version(target, version)
            except Exception as exc:
                logger.debug("evicting after a failed %s: %s", name, exc)
        lost = active_lost()
        if lost is None or manager is None:
            return
        for key in list(lost.marks):
            version = lost.version(key)
            if not version or not any(
                under_path(key, target.virtual) for target in names
            ):
                continue
            try:
                await manager.keep_version(
                    PathSpec.from_str_path(key), version
                )
            except Exception as exc:
                logger.debug("keeping %s after a refusal: %s", key, exc)

    async def changed(
        self,
        mount: MountEntry,
        path: PathSpec,
        kind: FileChangeKind,
        row: FileStat | None = None,
        *,
        observed: float | None = None,
        times: bool = True,
    ) -> None:
        """Drop what a change to ``path`` made stale above the store.

        The mount's caches take it (``CacheManager.invalidate``); a
        removal through the dispatcher knows nothing was below the name,
        so its index is not asked. The overlay times a content write
        moves go too.

        Args:
            mount (MountEntry): the mount the change ran on.
            path (PathSpec): the path it changed.
            kind (FileChangeKind): what happened, which decides the reach.
            row (FileStat | None): a CREATE's new entry, kept in its
                parent's listing; None drops that entry.
            observed (float | None): epoch seconds of a content write to
                record, None for a removal.
            times (bool): drop the overlay times a content write moves;
                False for a change that moved no times.
        """
        if times:
            await self._namespace.clear_times(path.virtual, observed=observed)
        if mount.cache_manager is not None:
            await mount.cache_manager.invalidate(
                path, kind, row, leaf=kind is FileChangeKind.DELETE
            )

    async def touch_folder(self, link: str) -> None:
        """Move the time of the folder a link is made in, removed from or
        renamed through, as a directory's moves when a name in it
        changes. Only a store on this host dates the folder: the link is
        the namespace's alone, so it sends a machine or a service no
        command, and a folder whose store keeps no time of its own keeps
        the time it has.

        Args:
            link (str): the link's virtual path.
        """
        parent = posixpath.dirname(link.rstrip("/")) or "/"
        mount = self._namespace.try_mount_for(parent)
        if (
            mount is None
            or not mount.vfs.local
            or not mount.answers_at("setattr", parent)
        ):
            return
        try:
            await mount.call("setattr", parent, mtime=now_iso())
        except FS_ERRORS as exc:
            logger.debug("%s keeps its time: %s", parent, exc)
            return
        await self.changed(
            mount,
            PathSpec.from_str_path(parent),
            FileChangeKind.UPDATE,
            times=False,
        )

    async def invalidate_stream(
        self, mount: MountEntry, path: PathSpec
    ) -> None:
        """Drop content without losing the conditional-write baseline.

        Args:
            mount (MountEntry): destination mount.
            path (PathSpec): destination.
        """
        manager = mount.cache_manager
        if manager is None:
            return
        version = await manager.read_version(path)
        await manager.invalidate(path, FileChangeKind.UPDATE)
        if version is not None:
            await manager.keep_version(path, version)

    async def cached_before(
        self, call: Call, mount: MountEntry
    ) -> tuple[bytes, str | None] | None:
        """The cached copy an append may extend, read under its name's
        hold before the append runs: its bytes and their token.

        Args:
            call (Call): the write about to run.
            mount (MountEntry): the mount it runs on.
        """
        if call.name != "append" or not facts_of(mount).cacheable:
            return None
        kept = await self._cache.get(call.path.virtual)
        if kept is None:
            return None
        return kept, (await self._cache.fingerprints([call.path.virtual]))[0]

    async def keep_written(
        self,
        call: Call,
        mount: MountEntry,
        records: list[OpRecord],
        before: tuple[bytes, str | None] | None,
        data: bytes | None,
    ) -> None:
        """Keep a write's bytes for the next read, under its name's hold.

        The write's own record labels them with the token the backend
        answered, so a ``fresh`` mount does not refetch what it just wrote;
        a record moving another length than was sent keeps nothing, and so
        does a name another mount took while the write ran, read under the
        cache's lock. An append extends the cached copy only where the
        file is proven to have been that copy: the backend rewrote it
        whole, its read saw the copy's token, and its write moved the
        copy's length plus the appended bytes. A store with no tokens, or
        one that appends by itself, proves nothing, so the copy stays
        dropped. An append of nothing that wrote nothing (``cmd >> f``
        opening ``f``) leaves the copy as it was; one that made the file
        anew drops it, and so does a streamed one, whose name another
        writer could take while it waited.

        Args:
            call (Call): the write that ran.
            mount (MountEntry): the mount it ran on.
            records (list[OpRecord]): the records the write emitted.
            before (tuple[bytes, str | None] | None): an append's cached
                copy and its token, from before it ran.
            data (bytes | None): the bytes it sent, None for a stream the
                cache's drain budget could not hold.
        """
        if (
            call.name not in ("write", "append")
            or not facts_of(mount).cacheable
        ):
            return
        record = _record_of(records, WRITE_FINGERPRINT_OPS, call.path.virtual)
        fingerprint = (
            record.fingerprint or None if record is not None else None
        )
        if not isinstance(data, bytes):
            if fingerprint is not None and mount.cache_manager is not None:
                await mount.cache_manager.keep_version(call.path, fingerprint)
            return
        if call.name == "append":
            if before is None:
                return
            kept, token = before
            read = _record_of(records, {"read"}, call.path.virtual)
            if not data and record is None:
                data, fingerprint = kept, token
            elif (
                record is None
                or read is None
                or not read.fingerprint
                or read.fingerprint != token
                or record.bytes != len(kept) + len(data)
            ):
                return
            else:
                data = kept + data
        elif record is not None and record.bytes != len(data):
            await self._cache.remove(call.path.virtual)
            return
        if mount.cache_manager is not None:
            await mount.cache_manager.keep_written(
                call.path, data, fingerprint
            )
