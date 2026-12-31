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

from typing import Any

from mirage.context import Caller
from mirage.errors.fs import eexist, einval, eisdir, enoent
from mirage.io import OpReport
from mirage.observe.context import record, start_op
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import LINK_TARGET_KEY, FileStat, FileType, PathSpec, VFSName
from mirage.utils.clock import system_now
from mirage.workspace.dispatcher.boundary import boundary_for
from mirage.workspace.dispatcher.constants import (
    CALLS,
    LINK_ENTRY_OPS,
    NAMESPACE_TABLE_OPS,
    POLICY_WRITE_OPS,
)
from mirage.workspace.dispatcher.probes import PathProbes
from mirage.workspace.dispatcher.settle import WriteSettler
from mirage.workspace.dispatcher.stream import _memory_answered
from mirage.workspace.mount.namespace import Namespace


class LinkOps:
    """The ops the node table answers itself: the create and the read of a
    link, and the removal, the rename and the no-follow stat of one.

    Args:
        namespace (Namespace): the mount table, links and attributes.
        settler (WriteSettler): settles what a write changes beside its store.
        probes (PathProbes): what stands at a path.
        dispatch (DispatchFn): the dispatcher itself.
    """

    def __init__(
        self,
        namespace: Namespace,
        settler: WriteSettler,
        probes: PathProbes,
        dispatch: DispatchFn,
    ) -> None:
        self._namespace = namespace
        self._settler = settler
        self._probes = probes
        self._dispatch = dispatch

    def answers(self, name: str, virtual: str, kwargs: dict[str, Any]) -> bool:
        """Whether the node table answers this op instead of a backend.

        ``symlink`` and ``readlink`` always, because a link exists
        nowhere else. The rest only when the path itself is a link, and
        then for the same reason the create and the read are the dispatcher's:
        forwarding reaches a backend that has never heard of the name.
        A no-follow stat is the read half of that fact (lstat asks for
        the link's own row, which only the table holds); a following
        stat never arrives here, since the follow above rewrote it to
        the target.

        Args:
            name (str): the dispatched op name.
            virtual (str): the op's virtual path.
            kwargs (dict[str, Any]): the op's arguments, read for the
                caller's ``nofollow``.
        """
        if name in NAMESPACE_TABLE_OPS:
            return True
        if name not in LINK_ENTRY_OPS:
            return False
        if name == "stat" and not kwargs.get("nofollow"):
            return False
        return self._namespace.is_link(virtual)

    async def run(
        self,
        name: str,
        path: PathSpec,
        kwargs: dict[str, Any],
        report: OpReport | None,
        caller: Caller,
    ) -> Any:
        """Answer a node-table op in the dispatcher, gated like a backend.

        A symlink is namespace state with no backend behind it, so the
        dispatcher owns every verb that names one. Admission still fires
        exactly as for a backend write: the link's turf is the longest
        mount prefix above it (the same ownership rule the link read
        filter uses), session grants and both gates run, and the write
        leaves an OpRecord — a scoped kernel mount refuses exactly like
        a scoped shell. The turf's mode gates the write too
        (``MountModePolicy`` at the ``Boundary``), so a read-only
        mount or grant answers EROFS for a link exactly as for a file;
        a link above every mount is bare namespace structure, gated
        with an empty prefix and governed by ``/``. A rename's
        destination is judged on its own turf, since the endpoints need
        not share one.

        Args:
            name (str): ``symlink`` or ``readlink``, or the ``unlink``,
                ``rename`` or no-follow ``stat`` of a path the node
                table holds a link for.
            path (PathSpec): the link's own path, never followed.
            kwargs (dict[str, Any]): op arguments (``target`` for
                symlink, ``dst`` for rename).
            report (OpReport | None): the caller's report, stamped when
                the answer is in hand.
            caller (Caller): who makes the op.
        """
        timer = start_op()
        mount = self._namespace.try_mount_for(path.virtual)
        boundary = boundary_for(self._namespace, mount, caller)
        write = name in POLICY_WRITE_OPS
        mark = CALLS[name]
        await boundary.admit(mark, path, write, final=name != "rename")
        result: str | FileStat | None = None
        if name == "unlink":
            target = self._namespace.readlink(path.virtual) or ""
            await self._namespace.unlink(path.virtual)
            await self._settler.touch_folder(path.virtual)
        elif name == "rename":
            target = self._namespace.readlink(path.virtual) or ""
            dst = kwargs["dst"]
            # The destination is a create there, gated like the source
            # and on its own turf, the way the backend path gates both
            # ends of a rename. It is then replaced as rename(2)
            # replaces it: any node the table holds at that name (a
            # link, an attr overlay) goes.
            dst_mount = self._namespace.try_mount_for(dst.virtual)
            await boundary_for(self._namespace, dst_mount, caller).admit(
                mark._replace(creates=True), dst, True
            )
            # The name the link moves to must have a directory above it,
            # as for a new link: the table alone would file it under an
            # absent parent and synthesize the directories above it.
            refusal = await self._probes.parent_refusal(dst, caller)
            if refusal is not None:
                raise refusal
            if not self._namespace.is_link(dst.virtual):
                kind = await self._probes.entry_type(dst.virtual, caller)
                if kind == FileType.DIRECTORY:
                    raise eisdir(dst.virtual)
                if kind is not None:
                    await self._dispatch("unlink", dst, caller=caller)
            await self._namespace.unlink(dst.virtual)
            await self._namespace.rename(path.virtual, dst.virtual)
            await self._settler.touch_folder(path.virtual)
            await self._settler.touch_folder(dst.virtual)
        elif name == "symlink":
            target = str(kwargs["target"])
            # symlink(2) refuses an occupied name and a name its parent
            # cannot hold, and the dispatcher is the only place that can tell:
            # the node table sees a link, and a probe sees what a backend
            # holds. Left unchecked, the new node shadowed live data (the
            # bytes stayed, the name read as a link), could bury a mount
            # root, which is the one name a deployment configured, and
            # under an absent parent was an orphan that invented the
            # directories above it.
            refusal = await self._symlink_refusal(path, caller)
            if refusal is not None:
                raise refusal
            await self._namespace.symlink(path.virtual, target, system_now())
            await self._settler.touch_folder(path.virtual)
        elif name == "stat":
            row = self._namespace.link_stat_at(path.virtual)
            if row is None:
                raise enoent(path.virtual)
            target = self._namespace.readlink(path.virtual) or ""
            result = row
        else:
            found = self._namespace.readlink(path.virtual)
            if found is None:
                found = await self._store_readlink(path, caller)
            target = found
            result = found
        record(
            name,
            path.virtual,
            VFSName.RAM.value,
            len(encode_text(target)),
            timer,
        )
        _memory_answered(report)
        return await boundary.complete(mark, path, write, result)

    async def _store_readlink(self, path: PathSpec, caller: Caller) -> str:
        """What readlink answers where the node table holds no link: the
        target of a link the path's store reports itself (a host link on
        a disk mount), else the miss.

        readlink(2) splits the two misses and callers read them
        differently: a path that is there but is not a link is EINVAL,
        and one that is not there at all is ENOENT, which is the code a
        guest's ``except FileNotFoundError`` catches. One probe answers
        all three, on the path a namespace link never takes.

        Args:
            path (PathSpec): the path the readlink named.
            caller (Caller): who asked.

        Raises:
            OSError: EINVAL when something other than a link is there,
                ENOENT when nothing is.
        """
        present, _, row = await self._probes.occupancy(path, caller)
        if row is not None and row.type is FileType.SYMLINK:
            target = row.extra.get(LINK_TARGET_KEY)
            if isinstance(target, str):
                return target
        if present:
            raise einval(path.virtual)
        raise enoent(path.virtual)

    async def _symlink_refusal(
        self, path: PathSpec, caller: Caller
    ) -> OSError | None:
        """What symlink(2) answers instead of making a link at `path`.

        None when the link can be made. The name must be free (EEXIST)
        and its parent a directory (``parent_refusal``), both read off
        the probes ``occupancy`` makes: a parent whose listing answered
        with entries is a directory, so only an empty or silent parent is
        walked, which is the failure path nearly always.

        Args:
            path (PathSpec): the link's own path, the links above it
                already walked.
            caller (Caller): who makes the link.
        """
        present, listing, _ = await self._probes.occupancy(path, caller)
        if present:
            return eexist(path.virtual)
        if listing:
            return None
        return await self._probes.parent_refusal(path, caller)
