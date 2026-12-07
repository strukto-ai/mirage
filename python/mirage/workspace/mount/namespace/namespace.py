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
import base64
import logging
from collections.abc import Awaitable, Callable, Iterable, Mapping
from dataclasses import dataclass, field
from enum import StrEnum
from functools import partial

from mirage.concurrency.limiter import owned_task, settle
from mirage.context.session_context import get_current_session
from mirage.shell.bytes import encode_text
from mirage.shell.constants import BIN_LINK, BIN_LINK_TARGET
from mirage.types import (
    LINK_TARGET_KEY,
    FileStat,
    FileType,
    MountMode,
    Visibility,
)
from mirage.utils.clock import Clock, bound_system_clock
from mirage.utils.dates import epoch_to_iso
from mirage.utils.path import ancestors, glob_prefix_match, resolve_symlinks
from mirage.vfs.base import BaseVFS
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.mount.mount import MountEntry
from mirage.workspace.mount.namespace.ram import RAMNamespaceStore
from mirage.workspace.mount.namespace.store import NamespaceStore, NodeFields
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.session.session import SessionState

logger = logging.getLogger(__name__)


class NodeMetaKey(StrEnum):
    TARGET = "target"
    MTIME = "mtime"
    MODE = "mode"
    UID = "uid"
    GID = "gid"
    ATIME = "atime"
    OBSERVED_MTIME = "observed_mtime"


# An extended attribute rides a node's flat field set as one field per
# name, ``xattr:<name>``, its value base64 so every store (a JSON file, a
# Redis hash, a snapshot) holds the bytes as a string.
XATTR_FIELD_PREFIX = "xattr:"


@dataclass(slots=True)
class NodeMeta:
    """Per-path namespace metadata.

    Two roles, distinguished by ``target``: a target-bearing entry is an
    authoritative symlink (the link exists only here); a target-less entry
    is a metadata overlay for a backend file whose backend has no native
    attribute slot. Attributes are stored, not enforced: mount mode does
    real access control.
    """

    target: str | None = None
    mtime: float | None = None
    mode: int | None = None
    uid: int | str | None = None
    gid: int | str | None = None
    atime: str | None = None
    # Time of the last content write observed through mirage. Unlike
    # `mtime` (an explicit touch, which wins over the backend), this is
    # a fallback that only surfaces when the backend reports no
    # modified time at all, so `find -mtime` works on mtime-less
    # backends for files written through mirage.
    observed_mtime: float | None = None
    # Extended attributes a caller set, by name. What a backend reports
    # about the path is not stored here; the dispatcher derives it from stat.
    xattrs: dict[str, bytes] = field(default_factory=dict)

    def is_empty(self) -> bool:
        return (
            all(getattr(self, key) is None for key in NodeMetaKey)
            and not self.xattrs
        )

    def to_fields(self) -> NodeFields:
        fields: NodeFields = {
            str(key): value
            for key in NodeMetaKey
            if (value := getattr(self, key)) is not None
        }
        for name, value in self.xattrs.items():
            fields[XATTR_FIELD_PREFIX + name] = base64.b64encode(value).decode(
                "ascii"
            )
        return fields

    @classmethod
    def from_fields(cls, entry: NodeFields) -> "NodeMeta":
        target = entry.get(NodeMetaKey.TARGET)
        mtime = entry.get(NodeMetaKey.MTIME)
        mode = entry.get(NodeMetaKey.MODE)
        uid = entry.get(NodeMetaKey.UID)
        gid = entry.get(NodeMetaKey.GID)
        atime = entry.get(NodeMetaKey.ATIME)
        observed = entry.get(NodeMetaKey.OBSERVED_MTIME)
        return cls(
            target=target if isinstance(target, str) else None,
            mtime=float(mtime) if isinstance(mtime, (int, float)) else None,
            mode=mode if isinstance(mode, int) else None,
            uid=uid if isinstance(uid, (int, str)) else None,
            gid=gid if isinstance(gid, (int, str)) else None,
            atime=atime if isinstance(atime, str) else None,
            observed_mtime=(
                float(observed) if isinstance(observed, (int, float)) else None
            ),
            xattrs={
                key[len(XATTR_FIELD_PREFIX) :]: base64.b64decode(value)
                for key, value in entry.items()
                if key.startswith(XATTR_FIELD_PREFIX)
                and isinstance(value, str)
            },
        )


def link_stat(name: str, meta: NodeMeta) -> FileStat:
    """Render a symlink node as a stat row.

    Size is the target string's byte length and mode is left unset so
    the formatter supplies 0777, which is what a real symlink inode
    reports (a link carries no permission bits of its own). Ownership
    and the stamps are not in that category: a link has a real uid/gid
    that ``chown -h`` writes and ``ls -l`` shows, and real times that
    ``touch -h`` and a guest's no-follow ``utime`` write, so all four
    ride through from the node. The
    target rides along in ``extra`` so every surface that has to name it
    (ls -l's ``name -> target``, file's "symbolic link to") reads one
    fact rather than querying the link table a second time.

    Args:
        name (str): name to report, usually the link's basename.
        meta (NodeMeta): the node entry; its target must not be None.
    """
    target = meta.target or ""
    return FileStat(
        name=name,
        size=len(encode_text(target)),
        modified=epoch_to_iso(meta.mtime) if meta.mtime is not None else None,
        type=FileType.SYMLINK,
        uid=meta.uid,
        gid=meta.gid,
        atime=meta.atime,
        extra={LINK_TARGET_KEY: target},
    )


def _at_or_under_bin(prefix: str) -> bool:
    return (prefix.rstrip("/") + "/").startswith(BIN_LINK + "/")


class Namespace:
    """Addressing authority: maps virtual paths to their mounts.

    Owns the mount registry and the per-path node-metadata table (symlinks
    plus the attribute overlay). Pure addressing: it resolves a virtual
    path to its mount and backend-relative path, following symlinks and
    crossing mounts. It holds no cache and performs no backend I/O. Op
    execution and caching live in the Dispatcher, which calls this layer
    to locate the mount.

    The in-memory table is the working copy (reads stay synchronous on
    the hot path); every mutation writes through to a ``NamespaceStore``
    (RAM by default, Redis for restart-durable namespaces), and the
    table hydrates from the store once on first use.

    Symlinks are stored verbatim as typed: the target string is kept exactly
    as the user wrote it (relative targets are resolved lazily against the
    link's own parent at resolution time), so ``readlink`` is GNU-faithful.
    """

    def __init__(
        self,
        registry: MountRegistry,
        store: NamespaceStore | None = None,
    ) -> None:
        self._registry = registry
        self._store = store if store is not None else RAMNamespaceStore()
        self._nodes: dict[str, NodeMeta] = {}
        self._links: dict[str, str] | None = None
        self._loaded = False
        self._load_lock = asyncio.Lock()
        self._node_writes: dict[str | None, asyncio.Future[None]] = {}
        self._seeded_bin: NodeMeta | None = None

    @property
    def registry(self) -> MountRegistry:
        return self._registry

    @property
    def clock(self) -> Clock:
        """The clock a file call outside a line records on, as a line's
        records are: the workspace's record clock."""
        return self._registry.record_clock

    def readers(
        self, visibility: Callable[[str | None], Visibility | None]
    ) -> Callable[[str | None], NamespaceReader]:
        """How a session's files read this namespace: the reader for
        whichever session an op runs as (``NamespaceReader``), over the
        link table and the mount registry this owns, read live.

        Args:
            visibility (Callable[[str | None], Visibility | None]): the
                visibility of a session, by id; None names the session
                bound when the question is asked.
        """

        def reader(session_id: str | None) -> NamespaceReader:
            return NamespaceReader(
                self,
                self._registry.mount_rows,
                session_id,
                lambda: visibility(session_id),
            )

        return reader

    def session_links(
        self, session: SessionState | None = None
    ) -> NamespaceReader:
        """The link table as one session sees it (``NamespaceReader``),
        the one every reader above the dispatcher follows a link through:
        a link the session cannot see is no link to any command, so none
        resolves, copies or reports a hidden one.

        Args:
            session (SessionState | None): the session; None for the
                one the current context runs as.
        """
        bound = session if session is not None else get_current_session()
        return self.readers(
            lambda _session: None if bound is None else bound.visibility
        )(None if bound is None else bound.session_id)

    @property
    def nodes(self) -> dict[str, NodeMeta]:
        return self._nodes

    def stored_nodes(self) -> dict[str, NodeMeta]:
        """The table as the store holds it: every node but the ``/bin``
        link this table seeded and nobody has changed, which a snapshot
        leaves out and a restore seeds again."""
        return {
            path: meta
            for path, meta in self._nodes.items()
            if meta is not self._seeded_bin
        }

    async def ensure_loaded(self) -> None:
        """Hydrate the working copy from the store, once.

        A snapshot restore (``replace_nodes``) marks the table loaded, so
        snapshot state wins over whatever the store held before it. The
        table then holds Debian's ``/bin`` link to ``usr/bin`` when the
        workspace owns ``/bin`` (``_bin_is_free``); the link is the
        working copy's alone, never written to the store.
        """
        if self._loaded:
            return
        async with self._load_lock:
            if not self._loaded:
                entries = await self._store.load()
                if self._loaded:
                    return
                self._nodes = {
                    path: NodeMeta.from_fields(entry)
                    for path, entry in entries.items()
                }
                self._seed_bin()
                self._links = None
                self._loaded = True

    def _seed_bin(self) -> None:
        """Add Debian's ``/bin`` link to ``usr/bin`` when no node sits
        there and the workspace owns ``/bin`` (``_bin_is_free``)."""
        self._seeded_bin = None
        if BIN_LINK not in self._nodes and self._bin_is_free():
            self._seeded_bin = NodeMeta(
                target=BIN_LINK_TARGET, mtime=self.clock.now()
            )
            self._nodes[BIN_LINK] = self._seeded_bin

    def _adopt(self, meta: NodeMeta) -> None:
        """Make the seeded ``/bin`` link the user's once a change to it is
        stored: it then stays under a new mount and in a snapshot.

        Args:
            meta (NodeMeta): the node being written.
        """
        if meta is self._seeded_bin:
            self._seeded_bin = None

    def _bin_is_free(self) -> bool:
        """Whether the workspace owns ``/bin``, read from the mount table
        alone so no backend is asked: no mount at or under it, and ``/``
        is the scratch root the workspace added (a VFS mounted at ``/``
        keeps its own top level)."""
        if any(_at_or_under_bin(m.prefix) for m in self._registry.mounts()):
            return False
        holder = self._registry.try_mount_for(BIN_LINK)
        return holder is None or self._registry.is_anchor(holder)

    def mount_added(self, prefix: str) -> None:
        """Drop the ``/bin`` link this table seeded once a mount lands at
        or under ``/bin``, so the link never hides that mount. A link the
        user made or changed there stays.

        Args:
            prefix (str): the new mount's prefix.
        """
        if not _at_or_under_bin(prefix):
            return
        if (
            self._seeded_bin is not None
            and self._nodes.get(BIN_LINK) is self._seeded_bin
        ):
            del self._nodes[BIN_LINK]
            self._links = None
        self._seeded_bin = None

    async def replace_nodes(self, entries: dict[str, NodeMeta]) -> None:
        """Install a snapshot's nodes as the table and the store, seeding
        the ``/bin`` link again where the snapshot holds none.

        Args:
            entries (dict[str, NodeMeta]): the snapshot's nodes.
        """
        self._nodes = dict(entries)
        self._seed_bin()
        self._links = None
        self._loaded = True
        fields = {path: meta.to_fields() for path, meta in entries.items()}
        await self._write_nodes(None, partial(self._store.replace_all, fields))

    async def _write_nodes(
        self,
        paths: Iterable[str] | None,
        write: Callable[[], Awaitable[None]],
    ) -> None:
        """Persist overlapping mutations in working-table order.

        Args:
            paths (Iterable[str] | None): affected keys, or None for a restore.
            write (Callable[[], Awaitable[None]]): the captured store mutation.
        """
        writes = self._node_writes
        keys = set(paths) if paths is not None else {None}
        pending = (
            {writes[key] for key in {*keys, None} if key in writes}
            if paths is not None
            else set(writes.values())
        )
        done: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        for key in keys:
            writes[key] = done

        async def persist() -> None:
            try:
                if pending:
                    await asyncio.gather(*pending)
                await write()
            finally:
                done.set_result(None)
                for key in keys:
                    if writes.get(key) is done:
                        del writes[key]

        # The working table already changed. Complete the store write before
        # letting cancellation reach its caller or releasing overlapping writes.
        task = owned_task(persist())
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            try:
                await settle(task)
            except Exception:
                logger.debug(
                    "node store write failed during cancellation",
                    exc_info=True,
                )
            raise

    async def _write_node(self, path: str, meta: NodeMeta) -> None:
        self._adopt(meta)
        await self._write_nodes(
            [path], partial(self._store.set, path, meta.to_fields())
        )

    async def _delete_nodes(self, paths: list[str]) -> None:
        await self._write_nodes(paths, partial(self._store.delete, paths))

    async def close(self) -> None:
        await self._store.close()

    def symlink_targets(self) -> Mapping[str, str]:
        """Every link and its target, kept until the table next changes.

        Every op follows through this map, so it is built once per change
        rather than once per follow.
        """
        if self._links is None:
            self._links = {
                path: meta.target
                for path, meta in self._nodes.items()
                if meta.target is not None
            }
        return self._links

    def is_link(self, path: str) -> bool:
        meta = self._nodes.get(path)
        return meta is not None and meta.target is not None

    def readlink(self, path: str) -> str | None:
        meta = self._nodes.get(path)
        return meta.target if meta is not None else None

    async def symlink(self, link: str, target: str, mtime: float) -> None:
        meta = self._nodes.setdefault(link, NodeMeta())
        meta.target = target
        meta.mtime = mtime
        self._links = None
        await self._write_node(link, meta)

    def meta_for(self, path: str) -> NodeMeta | None:
        return self._nodes.get(path)

    async def set_attrs(
        self,
        path: str,
        *,
        mode: int | None = None,
        uid: int | str | None = None,
        gid: int | str | None = None,
        atime: str | None = None,
        mtime: float | None = None,
    ) -> None:
        """Write overlay attributes for a path (setattr fallback).

        Used for symlinks (which have no backend inode) and for backends
        without a native metadata slot. Only non-None fields are written.

        Args:
            path (str): absolute virtual path.
            mode (int | None): permission bits (e.g. 0o644).
            uid (int | str | None): owner id or name.
            gid (int | str | None): group id or name.
            atime (str | None): ISO access time.
            mtime (float | None): modification time (epoch seconds).
        """
        meta = self._nodes.setdefault(path, NodeMeta())
        if mode is not None:
            meta.mode = mode
        if uid is not None:
            meta.uid = uid
        if gid is not None:
            meta.gid = gid
        if atime is not None:
            meta.atime = atime
        if mtime is not None:
            meta.mtime = mtime
        await self._write_node(path, meta)

    def xattrs(self, path: str) -> dict[str, bytes]:
        """The extended attributes a caller set on a path, by name.

        Args:
            path (str): absolute virtual path.
        """
        meta = self._nodes.get(path)
        return dict(meta.xattrs) if meta is not None else {}

    def has_xattrs(self, path: str) -> bool:
        """Whether a caller set an extended attribute on a path.

        Args:
            path (str): absolute virtual path.
        """
        meta = self._nodes.get(path)
        return meta is not None and bool(meta.xattrs)

    async def set_xattr(self, path: str, name: str, value: bytes) -> None:
        """Store one extended attribute on a path's node.

        Args:
            path (str): absolute virtual path.
            name (str): attribute name.
            value (bytes): attribute value.
        """
        meta = self._nodes.setdefault(path, NodeMeta())
        meta.xattrs[name] = bytes(value)
        await self._write_node(path, meta)

    async def remove_xattr(self, path: str, name: str) -> None:
        """Drop one extended attribute, and the node once it holds nothing.

        Args:
            path (str): absolute virtual path.
            name (str): attribute name.
        """
        meta = self._nodes.get(path)
        if meta is None or meta.xattrs.pop(name, None) is None:
            return
        if meta.is_empty():
            del self._nodes[path]
            await self._delete_nodes([path])
            return
        await self._write_node(path, meta)

    async def drop_attrs(self, path: str, fields: Iterable[str]) -> None:
        """Drop overlay fields that a backend has applied natively.

        A residual-free native setattr means the real inode now holds the
        requested value, so a stale overlay field would shadow it forever
        (chmod 000 then chmod 644 must not keep showing 000). Symlink
        entries keep their target.

        Args:
            path (str): absolute virtual path.
            fields (Iterable[str]): NodeMeta field names to drop.
        """
        meta = self._nodes.get(path)
        if meta is None:
            return
        for key in fields:
            if key != str(NodeMetaKey.TARGET):
                setattr(meta, key, None)
        if meta.is_empty():
            del self._nodes[path]
            await self._delete_nodes([path])
            return
        await self._write_node(path, meta)

    async def drop_overlay(self, path: str) -> bool:
        """Drop a metadata overlay whose backend file is gone (orphan GC).

        When a backend reports a path deleted, its attribute overlay is
        orphaned and would otherwise linger forever. Symlink entries are
        authoritative (they have no backend file), so they are left intact;
        only a target-less overlay node is removed.

        Args:
            path (str): absolute virtual path reported gone by the backend.

        Returns:
            bool: True when an overlay node was dropped.
        """
        meta = self._nodes.get(path)
        if meta is None or meta.target is not None:
            return False
        del self._nodes[path]
        await self._delete_nodes([path])
        return True

    async def drop_overlays_under(
        self, paths: list[str], *, excluded: tuple[str, ...] = ()
    ) -> int:
        """Drop orphaned overlays in one pass, retaining symlinks.

        Args:
            paths (list[str]): absolute roots reported gone.
            excluded (tuple[str, ...]): nested mount roots to preserve.

        Returns:
            int: number of overlay nodes dropped.
        """
        roots = {path.rstrip("/") or "/" for path in paths}
        protected = {path.rstrip("/") or "/" for path in excluded}
        doomed = []
        for key, meta in self._nodes.items():
            if meta.target is not None:
                continue
            lineage = ["/", *ancestors(key), key.rstrip("/") or "/"]
            if not roots.isdisjoint(lineage) and protected.isdisjoint(lineage):
                doomed.append(key)
        for key in doomed:
            del self._nodes[key]
        if doomed:
            await self._delete_nodes(doomed)
        return len(doomed)

    async def clear_times(
        self, path: str, observed: float | None = None
    ) -> None:
        """Drop overlay times after a content write.

        write(2) refreshes mtime, so a stored overlay time would
        otherwise shadow the backend's fresh one forever. Permission and
        ownership survive writes; a symlink entry keeps its own times.
        Content writes (not removals) also record the observed write
        time, the fallback merge_overlay_stat surfaces when the backend
        reports no mtime of its own. Under a ``system_time`` the write's
        time is the file's mtime, over the backend's, which the host's
        clock stamped.

        Args:
            path (str): absolute virtual path that was written.
            observed (float | None): epoch seconds of a content write
                to record; None for removal ops.
        """
        meta = self._nodes.get(path)
        if meta is None and observed is not None:
            meta = self._nodes.setdefault(path, NodeMeta())
        if meta is None or meta.target is not None:
            return
        meta.mtime = (
            observed
            if observed is not None and bound_system_clock() is not None
            else None
        )
        meta.atime = None
        # None (a removal) also drops any prior observed time, so a
        # deleted path's meta does not linger.
        meta.observed_mtime = observed
        if meta.is_empty():
            del self._nodes[path]
            await self._delete_nodes([path])
            return
        await self._write_node(path, meta)

    async def unlink(self, path: str) -> bool:
        if path in self._nodes:
            del self._nodes[path]
            self._links = None
            await self._delete_nodes([path])
            return True
        return False

    async def unlink_glob(
        self, pattern: str, keep: frozenset[str] = frozenset()
    ) -> int:
        """Drop node entries matching an unexpanded glob operand.

        ``rm`` receives the pattern verbatim (backend wrappers expand
        globs themselves), so the node table must match it here. Drops
        matched entries and everything under a matched directory.

        Args:
            pattern (str): absolute virtual glob pattern.
            keep (frozenset[str]): matching entries that survive.

        Returns:
            int: number of entries dropped.
        """
        doomed = [
            path
            for path in self._nodes
            if glob_prefix_match(path, pattern) and path not in keep
        ]
        for path in doomed:
            del self._nodes[path]
        if doomed:
            self._links = None
            await self._delete_nodes(doomed)
        return len(doomed)

    async def rename(self, src: str, dst: str) -> bool:
        meta = self._nodes.pop(src, None)
        if meta is None:
            return False
        self._adopt(meta)
        self._nodes[dst] = meta
        self._links = None
        fields = meta.to_fields()

        async def persist() -> None:
            await self._store.set(dst, fields)
            await self._store.delete([src])

        await self._write_nodes([src, dst], persist)
        return True

    def follow(self, path: str) -> str:
        """Return ``path`` with all symlink prefixes resolved.

        Identity when no link entries exist or nothing matches.

        Args:
            path (str): absolute virtual path.

        Raises:
            CycleError: when resolution exceeds the hop limit (ELOOP).
        """
        targets = self.symlink_targets()
        if not targets:
            return path
        return resolve_symlinks(path, targets)

    def follow_parent(self, path: str) -> str:
        """Return ``path`` with every link above its final name resolved.

        The walk the kernel gives a path before the call sees it: every
        component but the last is followed, and the last is the op's own
        to follow or not (stat against lstat). Identity when no link sits
        above the name, a trailing slash included.

        Args:
            path (str): absolute virtual path.

        Raises:
            CycleError: when resolution exceeds the hop limit (ELOOP).
        """
        trimmed = path.rstrip("/")
        parent, _, name = trimmed.rpartition("/")
        if not name:
            return path
        above = parent or "/"
        resolved = self.follow(above)
        if resolved == above:
            return path
        return resolved.rstrip("/") + path[len(parent) :]

    def link_stat_at(self, path: str) -> FileStat | None:
        """lstat a path: the link's own stat, or None when not a link.

        A symlink has no backend inode, so the node table is the only
        authority for it. Every no-follow stat surface (``ws.vfs``,
        the dispatcher, FUSE) answers through here so they cannot
        disagree about what a link looks like.

        Args:
            path (str): absolute virtual path.
        """
        meta = self._nodes.get(path.rstrip("/") or path)
        if meta is None or meta.target is None:
            return None
        return link_stat(path.rstrip("/").rsplit("/", 1)[-1], meta)

    def link_stats_below(self, directory: str) -> list[tuple[str, FileStat]]:
        """Every link at any depth under a directory, with its own stat.

        A walker (``find``) needs the whole subtree, unlike a listing
        (``ls``) which wants one level.

        Args:
            directory (str): absolute virtual directory path.
        """
        base = directory.rstrip("/") + "/"
        return [
            (path, link_stat(path.rsplit("/", 1)[-1], self._nodes[path]))
            for path in self.symlink_targets()
            if path.startswith(base)
        ]

    def link_names_under(self, directory: str) -> set[str]:
        """The names of the links living directly under a directory.

        What a readdir row's link mark needs, which is a name question
        rather than a stat one: the dispatcher already holds every entry's
        stat and has only to learn which of those names the node table
        owns.

        Resolves a link prefix first, because a listing does: a readdir
        of ``/data/alias`` is dispatched at ``/data/real`` and answers
        with that directory's entries, so the marks have to come from
        there too or every link inside an aliased directory reads as
        whatever its followed stat said.

        Args:
            directory (str): absolute virtual directory path.
        """
        return {name for name, _ in self._links_under(self.follow(directory))}

    def _links_under(self, directory: str) -> list[tuple[str, NodeMeta]]:
        """The links living directly under a directory, as (name, meta).

        Args:
            directory (str): absolute virtual directory path.
        """
        base = directory.rstrip("/") + "/"
        return [
            (path[len(base) :], self._nodes[path])
            for path in self.symlink_targets()
            if path.startswith(base) and "/" not in path[len(base) :]
        ]

    async def rename_under(self, src: str, dst: str) -> int:
        """Re-anchor every node below one directory onto another.

        A rename moves a whole subtree, and the node table addresses its
        entries by absolute path, so a link or an attr overlay below the
        source names a path that no longer exists once the backend has
        moved the bytes. No backend can report those entries, which is
        why nothing below the dispatcher can do this. Entries in a mount
        below stay, as ``purge_under`` keeps them: the mount stays where it
        is, so its links and overlays are still its own, whenever it was
        mounted.

        Args:
            src (str): absolute virtual path being renamed.
            dst (str): absolute virtual path it becomes.

        Returns:
            int: number of entries re-anchored.
        """
        base = src.rstrip("/") + "/"
        roots = [
            m.prefix.rstrip("/") for m in self.registry.descendant_mounts(src)
        ]
        moved = [
            (path, meta)
            for path, meta in self._nodes.items()
            if path.startswith(base)
            and not any(path == r or path.startswith(r + "/") for r in roots)
        ]
        if not moved:
            return 0
        landing = dst.rstrip("/")
        landed = [
            (f"{landing}/{path[len(base) :]}", meta) for path, meta in moved
        ]
        # The table moves whole before the store is awaited: a read in
        # between rebuilds the link map, which nothing clears again.
        for path, _meta in moved:
            del self._nodes[path]
        self._nodes.update(landed)
        self._links = None
        sources = [path for path, _meta in moved]
        fields = {path: meta.to_fields() for path, meta in landed}

        async def persist() -> None:
            await self._store.set_many(fields)
            await self._store.delete(sources)

        await self._write_nodes([*sources, *fields], persist)
        return len(moved)

    async def purge_under(
        self, directory: str, keep: frozenset[str] = frozenset()
    ) -> int:
        """Drop every node entry under a directory (``rm -r`` semantics).

        Entries in a mount below stay: removing a tree never reaches into
        another mount, so its links and overlays are still that mount's.

        Args:
            directory (str): absolute virtual directory path being removed.
            keep (frozenset[str]): entries under it that survive.

        Returns:
            int: number of entries dropped.
        """
        base = directory.rstrip("/") + "/"
        roots = [
            m.prefix.rstrip("/")
            for m in self.registry.descendant_mounts(directory)
        ]
        doomed = [
            path
            for path in self._nodes
            if path.startswith(base)
            and path not in keep
            and not any(path == r or path.startswith(r + "/") for r in roots)
        ]
        for path in doomed:
            del self._nodes[path]
        if doomed:
            self._links = None
            await self._delete_nodes(doomed)
        return len(doomed)

    def resolve(
        self, path: str, *, follow: bool = True
    ) -> tuple[BaseVFS, str, MountMode]:
        """Map a virtual path to ``(VFS, vfs_path, mode)``.

        Args:
            path (str): virtual path to resolve.
            follow (bool): follow symlinks (the node table) before mapping
                the path to its mount.

        Raises:
            CycleError: when symlink resolution exceeds the hop limit (ELOOP).
        """
        if follow:
            path = self.follow(path)
        return self._registry.resolve(path)

    def mount_for(self, path: str) -> MountEntry:
        return self._registry.mount_for(path)

    def try_mount_for(self, path: str) -> MountEntry | None:
        return self._registry.try_mount_for(path)
