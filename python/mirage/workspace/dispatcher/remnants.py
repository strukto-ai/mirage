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

import functools
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from mirage.context import Caller
from mirage.policy.boundary import Boundary
from mirage.policy.types import EntryGate
from mirage.types import FileChangeKind, FileStat, PathSpec
from mirage.utils.hidden import hidden_under, path_visible
from mirage.utils.remnants import remove_remnants, visible_below
from mirage.view.namespace_view import merge_readdir
from mirage.workspace.dispatcher.boundary import boundary_for
from mirage.workspace.dispatcher.constants import CALLS
from mirage.workspace.dispatcher.reader import sees
from mirage.workspace.dispatcher.settle import WriteSettler
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace


@dataclass(frozen=True, slots=True)
class MountChannel:
    """The ops plane's remnant channel: every step goes through
    ``Mount.call``, the same entry point a first-class op takes, so the
    mode axis refuses a protected path exactly as normal dispatch
    would. Only the dispatcher's own visibility filter sits above that
    entry point, which is what lets the cascade see hidden entries.

    Each deletion answers the same pre-vfs admission a dispatched op
    answers, with its own child path, and the running command's path
    rules: the gate that admitted the rmdir judged the directory, not
    what the cascade found under it, and a policy or rule that protects
    one of those paths must refuse its deletion exactly as it would
    refuse a first-class op. Each deletion also discharges the
    dispatcher's own write invalidation, the way normal dispatch does for
    its one op: ``call`` runs outside the cache-manager context command
    execution establishes, so the cores' invalidation cannot land, and the
    dispatch-level invalidation of the rmdir target covers the root and its
    ancestors, never the cascade's descendants. Invalidation runs even when
    the op fails: a missing-path failure means the tree changed under the
    walk, and the walk's own earlier listing is exactly the entry that must
    not survive.

    Args:
        mount (MountEntry): the mount owning the subtree.
        boundary (Boundary): the dispatcher's op boundary for that
            mount; its admit raises to refuse a deletion. A deletion is
            not completed through post_vfs, which could only refuse
            after the entry is gone and strand the cascade.
        invalidate (Callable): the dispatcher's write invalidation,
            bound to that mount.
        rule_gate (EntryGate | None): the running command's gate, None
            for a call no command issued.
    """

    mount: MountEntry
    boundary: Boundary
    invalidate: Callable[[PathSpec], Awaitable[None]]
    rule_gate: EntryGate | None

    async def readdir(self, spec: PathSpec) -> list[str]:
        return await self.mount.call("readdir", spec.virtual)

    async def stat(self, spec: PathSpec) -> FileStat:
        return await self.mount.call("stat", spec.virtual)

    async def unlink(self, spec: PathSpec) -> None:
        if self.rule_gate is not None:
            self.rule_gate.check(spec.virtual)
        await self.boundary.admit(CALLS["unlink"], spec, True)
        try:
            await self.mount.call("unlink", spec.virtual)
        finally:
            await self.invalidate(spec)

    async def rmdir(self, spec: PathSpec) -> None:
        if self.rule_gate is not None:
            self.rule_gate.check(spec.virtual)
        await self.boundary.admit(CALLS["rmdir"], spec, True)
        try:
            await self.mount.call("rmdir", spec.virtual)
        finally:
            await self.invalidate(spec)


async def rmdir_remnants(
    namespace: Namespace,
    settler: WriteSettler,
    mount: MountEntry,
    path: PathSpec,
    refusal: OSError,
    rule_gate: EntryGate | None,
    caller: Caller,
) -> None:
    """Take a visibly-empty directory's hidden remnants with it.

    The backend refused the rmdir because entries remain, but when
    the session's view of the directory is empty the refusal would
    leak that something invisible exists. A session's mutation may
    destroy what it cannot see, never learn of it, so the remnants
    go with the directory through the shared ``remove_remnants``
    walk; a visible child (in the backend listing or owed by the
    namespace), or any cascade failure (a mode-protected entry, a
    policy-refused deletion, a visible entry appearing mid-walk),
    re-raises the backend's refusal. The folds catch ``Exception``,
    not just ``OSError``, because an API backend's failure is not
    always an errno (box raises its own error type), and a raw
    backend exception here would reveal exactly what the refusal
    exists to hide; cancellation and system exits still propagate.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        settler (WriteSettler): drops what each deletion makes stale.
        mount (MountEntry): the mount owning the directory.
        path (PathSpec): the directory being removed.
        refusal (OSError): the backend's not-empty error.
        rule_gate (EntryGate | None): the running command's gate,
            judged on each deletion.
        caller (Caller): who removes the directory.
    """
    vis = caller.visibility
    if not hidden_under(vis, path.virtual):
        raise refusal
    try:
        entries = await mount.call("readdir", path.virtual)
    except Exception as exc:
        # A backend that cannot list (or later, remove) the
        # remnants keeps the original refusal: the dispatcher has no way
        # to take them.
        raise refusal from exc
    # Emptiness is the dispatcher's own readdir pipeline: backend entries
    # merged with the namespace's children (nested mounts, links)
    # and judged by visibility, so a visible child no backend can
    # see keeps the refusal instead of reporting a successful rmdir
    # while the mounted child remains.
    merged = merge_readdir(
        vis,
        entries,
        [m.prefix for m in namespace.registry.visible_mounts()],
        namespace,
        path.virtual,
    )
    visible = functools.partial(path_visible, vis)
    if not entries or visible_below(path.virtual, merged, visible):
        raise refusal
    channel = MountChannel(
        mount,
        boundary_for(namespace, mount, caller),
        lambda spec: settler.changed(mount, spec, FileChangeKind.DELETE),
        rule_gate,
    )
    try:
        await remove_remnants(channel, visible, path)
    except Exception as exc:
        raise refusal from exc
    # The namespace's own nodes under the subtree go with it: a
    # hidden link is invisible to every backend, so the walk above
    # cannot take it, and left in the table it would resurface the
    # removed tree the moment the hide lifts (a link synthesizes
    # its ancestors). Classification proved every link below is
    # hidden -- a visible one contributes its child segment to the
    # merged listing above -- so this is the walk's own
    # revalidate-then-destroy applied to the name plane: a link
    # that became visible mid-cascade keeps the refusal like any
    # visible remnant, and the purge also drops the attr overlays
    # of paths the cascade just destroyed, as ``rm`` does.
    base = path.virtual.rstrip("/") + "/"
    links_below = [
        p for p in namespace.symlink_targets() if p.startswith(base)
    ]
    if any(sees(vis, namespace, p) for p in links_below):
        raise refusal
    await namespace.purge_under(path.virtual)
