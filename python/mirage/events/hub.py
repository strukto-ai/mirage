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

from collections.abc import AsyncIterator, Sequence
from dataclasses import replace

from mirage.events.base import EventMount, EventRegistry
from mirage.events.delta import lost_at
from mirage.events.errors import QueueClosed
from mirage.events.queue.base import QueueFactory
from mirage.events.queue.ram import RAMEventQueue
from mirage.events.source import Subscriber
from mirage.types import FileChangeKind, FileEvent, PathSpec
from mirage.utils.glob_walk import has_glob
from mirage.utils.key_prefix import mount_key, under_path
from mirage.utils.path import glob_prefix_match


def _scope_below(root: str, virtual: str) -> bool:
    """Whether a scope can start inside a subtree that lost precision.

    Args:
        root (str): Literal or glob subscription.
        virtual (str): Framed path of the unknown change.
    """
    if under_path(root, virtual):
        return True
    if not has_glob(root):
        return False
    parts = root.strip("/").split("/")
    depth = virtual.count("/")
    return depth <= len(parts) and glob_prefix_match(
        virtual, "/".join(parts[:depth])
    )


class EventHub:
    """Notify-driven event runtime: invalidate, then deliver.

    Mirage runs no background loop. Changes enter through ``notify``,
    from the push the consumer receives: a webhook or queue payload
    mapped by the backend's event hook, or a ping answered by one pull
    of the VFS's ``delta_hook()``. Cache invalidation for a change
    completes before it reaches any subscriber queue. Folder removal
    drops descendants only when a listing remains at or below the
    folder; cached bodies without such a listing can survive until
    their ttl.
    """

    def __init__(
        self,
        registry: EventRegistry,
        queue_factory: QueueFactory = RAMEventQueue,
    ) -> None:
        """Args:
        registry (EventRegistry): Mount table of the workspace.
        queue_factory (QueueFactory): Builds the delivery queue for
            an event root when the caller does not supply one.
        """
        self._registry = registry
        self._queue_factory = queue_factory
        self._subscribers: list[Subscriber] = []
        self._closed = False

    def _frame(self, entry: EventMount, virtual: str) -> PathSpec:
        """Rebuild a PathSpec with mount-relative framing.

        The caller-supplied virtual path may carry any vfs_path;
        cache invalidation needs the real mount-relative one, so it is
        recomputed from the mount prefix.

        Args:
            entry (EventMount): Mount owning the path.
            virtual (str): Workspace-virtual path.
        """
        norm = "/" + virtual.strip("/")
        return PathSpec.from_str_path(
            norm, vfs_path=mount_key(norm, entry.prefix.rstrip("/"))
        )

    def _matches(self, sub: Subscriber, change: FileEvent) -> bool:
        """Whether a change falls inside any of a subscriber's scopes.

        Args:
            sub (Subscriber): Subscriber scopes.
            change (FileEvent): Candidate change.
        """
        return any(
            self._in_scope(root, change.path.virtual) for root in sub.roots
        )

    def _in_scope(self, root: str, virtual: str) -> bool:
        """Whether ``virtual`` falls inside one event root.

        The root's shape defines the depth, GNU shell glob style. A
        literal directory root is the whole subtree; glob roots are
        matched segment-wise at delivery time (``*`` does not cross
        ``/``, and files created after the subscription started still match):

        - no trailing slash (``/nc/data/*``, ``/nc/data/*.txt``):
          the matched entries themselves — exact depth, no descent
          (the glob spelling of a shallow subscription);
        - trailing slash (``/nc/data/*/``, ``/nc/data/*/abc/``):
          directories, scoping everything strictly inside them
          (mirroring GNU ``*/`` matching only directories, which
          walkers then descend into).

        Args:
            root (str): One event root, literal or glob.
            virtual (str): Changed virtual path.
        """
        if has_glob(root):
            pat = root.rstrip("/")
            if not glob_prefix_match(virtual, pat):
                return False
            path_depth = len(virtual.strip("/").split("/"))
            pat_depth = len(pat.strip("/").split("/"))
            if root.endswith("/"):
                return path_depth > pat_depth
            return path_depth == pat_depth
        return under_path(virtual, root)

    async def _evict(
        self, entry: EventMount, path: PathSpec, kind: FileChangeKind
    ) -> None:
        """Invalidate a changed path before its event is delivered.

        An external change is often the only signal mirage gets, so its
        mount's cache takes it as a write is taken
        (``CacheManager.invalidate``): the kind decides how far down it
        reaches, UNKNOWN taking the subtree a push that names only a scope
        reports (IMAP IDLE says a mailbox changed, not which message), and
        every ancestor's entry goes too, since a nested create or delete
        implies levels appeared or vanished with it (a consumer forwarding
        only file events from a Nextcloud webhook hits exactly this). The
        answers the mount's client keeps of its own go with them
        (``BackendClient.forget``: a repository's tree, a site's ids, a
        database's names), since no path names them and nothing else
        tells the client its service changed.

        Args:
            entry (EventMount): Mount owning the path.
            path (PathSpec): Framed path that is now stale.
            kind (FileChangeKind): What happened, which decides reach.
        """
        manager = entry.cache_manager
        if manager is not None:
            await manager.invalidate(path, kind)
        entry.client.forget()

    async def _invalidate(self, entry: EventMount, change: FileEvent) -> None:
        """Evict cache for one change before it is delivered.

        A MOVE evicts both sides: the target as a write and the
        vacated ``previous_path`` as a removal (on its own mount). The
        removal drops descendants only when a listing is still cached
        at or under that path; body-only descendants keep their ttl.

        Args:
            entry (EventMount): Mount owning the change path.
            change (FileEvent): Change whose path is now stale.
        """
        await self._evict(entry, change.path, change.kind)
        if (
            change.kind is FileChangeKind.MOVE
            and change.previous_path is not None
        ):
            prev_virtual = change.previous_path.virtual
            prev_entry = self._registry.mount_for(prev_virtual)
            await self._evict(
                prev_entry,
                self._frame(prev_entry, prev_virtual),
                FileChangeKind.DELETE,
            )

    async def notify(self, change: FileEvent) -> None:
        """Inject one externally observed change.

        The single entry point for all detection: a consumer's webhook
        receiver, queue bridge, or poll loop maps its signal to a
        ``FileEvent`` and calls this. The change's cache entries
        are invalidated first, then it is delivered to every subscription
        whose scope matches. An UNKNOWN above a narrower subscription
        marks its affected roots for re-inventory, as queue overflow does.

        Args:
            change (FileEvent): Observed change; its path is
                reframed to the owning mount before use.
        """
        if self._closed:
            return
        entry = self._registry.mount_for(change.path.virtual)
        framed = replace(change, path=self._frame(entry, change.path.virtual))
        await self._invalidate(entry, framed)
        for sub in self._subscribers:
            if self._matches(sub, framed):
                await sub.queue.push(framed)
            elif framed.kind is FileChangeKind.UNKNOWN:
                for root in dict.fromkeys(sub.roots):
                    if _scope_below(root, framed.path.virtual) and (
                        self._registry.mount_for(root).prefix == entry.prefix
                    ):
                        await sub.queue.push(
                            lost_at(self._frame(entry, root), framed.timestamp)
                        )

    async def events(
        self, path: PathSpec | Sequence[PathSpec]
    ) -> AsyncIterator[FileEvent]:
        """Stream changes under ``path`` until the caller stops
        iterating or the hub closes.

        Works on any mount: delivery is notify-driven, so no VFS
        capability is required to subscribe. Scope matching is done by
        mirage at delivery time, so glob roots need no backend support
        and match files created after the subscription started. The root's
        shape defines the depth: a literal directory is its whole
        subtree, ``/dir/*`` is the entries at that level (shallow),
        ``/dir/*/`` is everything inside child directories (see
        ``_in_scope``).

        Args:
            path (PathSpec | Sequence[PathSpec]): Event root or roots;
                each may carry glob segments (``/nc/data/*.txt``) and
                the mount is resolved per root; the hub's factory
                builds one delivery queue over all of them.
        """
        if self._closed:
            raise RuntimeError("event hub is closed")
        paths = [path] if isinstance(path, PathSpec) else list(path)
        if not paths:
            raise ValueError("events requires at least one path")
        roots = tuple(
            self._frame(self._registry.mount_for(p.virtual), p.virtual)
            for p in paths
        )
        # Scope strings keep a trailing slash: /nc/data/*/ (inside
        # matched dirs) and /nc/data/* (the entries themselves) are
        # different scopes, while _frame normalizes it away.
        scopes = tuple(
            "/"
            + p.virtual.strip("/")
            + ("/" if p.virtual.endswith("/") and p.virtual.strip("/") else "")
            for p in paths
        )
        sub = Subscriber(queue=self._queue_factory(roots), roots=scopes)
        self._subscribers.append(sub)
        try:
            while True:
                try:
                    change = await sub.queue.pop()
                except QueueClosed:
                    return
                yield change
        finally:
            self._subscribers.remove(sub)
            await sub.queue.close()

    async def close(self) -> None:
        """Close subscriber queues; active events iterators finish
        cleanly."""
        self._closed = True
        for sub in list(self._subscribers):
            await sub.queue.close()
