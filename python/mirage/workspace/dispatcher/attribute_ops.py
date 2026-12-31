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

from datetime import datetime
from typing import Any

from mirage.context import Caller
from mirage.errors.fs import eacces, eexist, enoent, no_mount, no_xattr
from mirage.io import OpReport
from mirage.observe.context import record, start_op
from mirage.types import (
    CapacityResult,
    CapacityState,
    Effect,
    FileChangeKind,
    FileStat,
    PathSpec,
    Target,
    VfsCall,
    VFSName,
    Visibility,
)
from mirage.workspace.dispatcher.boundary import boundary_for
from mirage.workspace.dispatcher.constants import (
    CALLS,
    POLICY_WRITE_OPS,
    SETATTR_KEYS,
)
from mirage.workspace.dispatcher.merge import NamespaceMerge
from mirage.workspace.dispatcher.settle import WriteSettler
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace
from mirage.workspace.reconcile import Reconciler


class AttributeOps:
    """The attributes a path carries beside its bytes: extended ones, the
    ones its backend keeps or the node table keeps for it, and statfs.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        reconciler (Reconciler): drops what a backend no longer vouches for.
        settler (WriteSettler): settles what a write changes beside its store.
        merge (NamespaceMerge): lays the namespace over an answer.
    """

    def __init__(
        self,
        namespace: Namespace,
        reconciler: Reconciler,
        settler: WriteSettler,
        merge: NamespaceMerge,
    ) -> None:
        self._namespace = namespace
        self._reconciler = reconciler
        self._settler = settler
        self._merge = merge

    async def answer_xattr(
        self,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
        report: OpReport | None,
        caller: Caller,
    ) -> bytes | list[str] | None:
        """Answer an extended-attribute op from the node table.

        The attributes a caller sets live on the path's node, so they
        survive on a backend that has no such slot and move with a
        rename. The listing is sorted, so both hosts and every backend
        agree on its order.
        Gated like a setattr: both admission gates fire on the path's
        turf, and a write needs a writable turf.

        Args:
            name (str): ``getxattr``, ``listxattr``, ``setxattr`` or
                ``removexattr``.
            path (PathSpec): the path, already followed unless the
                caller asked for its link node itself.
            kwargs (dict[str, Any]): ``name`` for all but listxattr,
                ``value`` and the ``create``/``replace`` flags for
                setxattr.
            report (OpReport | None): the caller's report.
            caller (Caller): who makes the op.
        """
        timer = start_op()
        mount = self._namespace.try_mount_for(path.virtual)
        boundary = boundary_for(self._namespace, mount, caller)
        write = name in POLICY_WRITE_OPS
        await boundary.admit(CALLS[name], path, write)
        stat = await self._target(mount, path, caller.visibility)
        stored = self._namespace.xattrs(path.virtual)
        attr = str(kwargs.get("name", ""))
        if mount is not None and attr in mount.vfs.stat_xattrs:
            if write:
                raise eacces(path.virtual)
            field = mount.vfs.stat_xattrs[attr]
            value = stat.extra.get(field) if stat is not None else None
            if not isinstance(value, str) or not value:
                raise no_xattr(path)
            stored[attr] = value.encode()
        result: bytes | list[str] | None = None
        if name == "listxattr":
            result = sorted(stored)
        elif name == "getxattr":
            found = stored.get(attr)
            if found is None:
                raise no_xattr(path)
            result = found
        elif name == "setxattr":
            if kwargs.get("create") and attr in stored:
                raise eexist(path.virtual)
            if kwargs.get("replace") and attr not in stored:
                raise no_xattr(path)
            await self._namespace.set_xattr(
                path.virtual, attr, bytes(kwargs.get("value") or b"")
            )
        else:
            if attr not in stored:
                raise no_xattr(path)
            await self._namespace.remove_xattr(path.virtual, attr)
        record(
            name,
            path.virtual,
            VFSName.RAM.value,
            len(result) if isinstance(result, bytes) else 0,
            timer,
        )
        if report is not None:
            report.served(None, None)
        return await boundary.complete(CALLS[name], path, write, result)

    async def statfs(
        self, path: PathSpec, caller: Caller
    ) -> tuple[str, CapacityResult]:
        """Answer statfs(2) for a path: the type name and the capacity of
        the mount that holds it, which is what df reports for that mount.

        The path must exist, as statfs's own walk requires. The namespace
        above every mount has no file system behind it, so its type is
        ``-`` and its capacity unknown.

        Args:
            path (PathSpec): the path, already followed.
            caller (Caller): who asked.
        """
        mount = self._namespace.try_mount_for(path.virtual)
        boundary = boundary_for(self._namespace, mount, caller)
        statfs = VfsCall("statfs", Effect.METADATA, Target.ANY, False)
        await boundary.admit(statfs, path, False)
        await self._target(mount, path, caller.visibility)
        answer: tuple[str, CapacityResult]
        if mount is None:
            answer = "-", CapacityResult(state=CapacityState.UNKNOWN)
        else:
            async with mount.use():
                answer = mount.vfs.name, await mount.vfs.capacity()
        # A policy may deny the reply as it may any op's; a capacity is
        # no bytes, so a bound has nothing to cap.
        await boundary.complete(statfs, path, False, answer)
        return answer

    async def _target(
        self, mount: MountEntry | None, path: PathSpec, vis: Visibility | None
    ) -> FileStat | None:
        """Check that an attribute target exists and return its backend stat.

        A link node's own attributes and a directory that exists only in
        the namespace have no backend behind them; anything else the
        backend's stat must find, or the op is ENOENT.

        Args:
            mount (MountEntry | None): the mount owning the path.
            path (PathSpec): the path the op names.
            vis (Visibility | None): the session's view.
        """
        if self._namespace.is_link(path.virtual):
            return None
        stat: FileStat | None = None
        missing: OSError | None = None
        if mount is not None:
            await mount.ensure_ready()
            try:
                stat = await mount.call("stat", path.virtual)
            except (FileNotFoundError, NotADirectoryError) as exc:
                missing = exc
                await self._reconciler.on_enoent(mount, "stat", path.virtual)
        if stat is not None or isinstance(
            self._merge.namespace_answer("stat", path.virtual, vis), FileStat
        ):
            return stat
        if mount is None:
            raise no_mount(path.virtual)
        if isinstance(missing, NotADirectoryError):
            raise missing
        raise enoent(path)

    async def apply_setattr(
        self,
        mount: MountEntry,
        path: PathSpec,
        kwargs: dict[str, Any],
        vis: Visibility | None,
    ) -> dict[str, Any]:
        """Apply attributes natively where the backend can, overlay the rest.

        A mount with a native setattr op applies what it can and returns
        the residual; residual fields go to the overlay and natively
        applied ones are dropped from it, so a stale overlay never
        shadows a fresh backend value, and the cached stat and listing
        that still carry the old value go too. A backend that applied
        nothing may not have looked for the path, so it is settled
        before the overlay takes the fields. A mount without the op, and
        a link path (which has no backend inode), overlay everything. The
        overlay half is the dispatcher's own write, so it runs inside the
        same gates as the native half.

        Args:
            mount (MountEntry): the mount owning the path.
            path (PathSpec): target path.
            kwargs (dict[str, Any]): the requested attribute fields.
            vis (Visibility | None): the session's view.
        """
        requested = {key: kwargs.get(key) for key in SETATTR_KEYS}
        if self._namespace.is_link(path.virtual) or not mount.answers_at(
            "setattr", path.virtual
        ):
            # No backend inode answers for the path here, so nothing
            # would refuse a missing one: the overlay would stamp it.
            await self._target(mount, path, vis)
            return await self.overlay_setattr(path, kwargs)
        residual = await mount.call("setattr", path.virtual, **kwargs)
        applied = [
            key
            for key, value in requested.items()
            if value is not None and key not in residual
        ]
        if applied:
            await self._namespace.drop_attrs(path.virtual, applied)
            await self._settler.changed(
                mount, path, FileChangeKind.UPDATE, times=False
            )
        else:
            await self._target(mount, path, vis)
        if residual:
            await self._write_overlay(path.virtual, residual)
        return dict(residual)

    async def overlay_setattr(
        self, path: PathSpec, kwargs: dict[str, Any]
    ) -> dict[str, Any]:
        """Store every requested field in the namespace overlay.

        Args:
            path (PathSpec): target path.
            kwargs (dict[str, Any]): the requested attribute fields.
        """
        timer = start_op()
        overlay = {
            key: value
            for key in SETATTR_KEYS
            if (value := kwargs.get(key)) is not None
        }
        await self._write_overlay(path.virtual, overlay)
        record("setattr", path.virtual, VFSName.RAM.value, 0, timer)
        return overlay

    async def _write_overlay(
        self, virtual: str, fields: dict[str, Any]
    ) -> None:
        """Write one overlay entry, converting an ISO mtime to epoch.

        Args:
            virtual (str): absolute virtual path.
            fields (dict[str, Any]): attribute fields to store.
        """
        mtime = fields.get("mtime")
        if isinstance(mtime, str):
            mtime = datetime.fromisoformat(mtime).timestamp()
        await self._namespace.set_attrs(
            virtual,
            mode=fields.get("mode"),
            uid=fields.get("uid"),
            gid=fields.get("gid"),
            atime=fields.get("atime"),
            mtime=mtime,
        )
