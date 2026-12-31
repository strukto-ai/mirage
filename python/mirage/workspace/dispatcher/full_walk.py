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

from mirage.context import Caller
from mirage.policy.builtin.output_cap import walk_bound
from mirage.types import FileType
from mirage.utils.hidden import path_visible
from mirage.vfs.base import VFS
from mirage.workspace.dispatcher.call import Call
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace

logger = logging.getLogger(__name__)


def guards_walks(vfs: VFS, limit: int) -> bool:
    """Whether a mount may refuse a command that reads every file under a
    directory: its VFS defines ``before_full_walk``, or the command walks
    it under a ``walk_limit``.

    Args:
        vfs (VFS): the mount's VFS.
        limit (int): the command's ``walk_limit`` there, -1 for none.
    """
    return vfs.supports("before_full_walk") or limit >= 0


class FullWalk:
    """The files a command that reads a whole tree would open, counted
    against its limit before its mount is asked whether it may.

    Args:
        namespace (Namespace): the mount table, links and attributes.
    """

    def __init__(
        self,
        namespace: Namespace,
    ) -> None:
        self._namespace = namespace

    def bound(self, mount: MountEntry, caller: Caller) -> int:
        """The running command's ``walk_limit`` on ``mount``
        (``walk_bound``): its entry, its declared limit and the session's
        profile over the mount's and the workspace's.

        Args:
            mount (MountEntry): the mount walked.
            caller (Caller): who makes the op.
        """
        session = caller.session
        return walk_bound(
            mount,
            caller.command,
            caller.declared,
            self._namespace.registry.command_limits,
            session.command_limits if session is not None else None,
        )

    async def files(self, mount: MountEntry, call: Call) -> int | None:
        """The files a walk guard's path holds, once the command's own
        ``walk_limit`` lets the walk run: past it the walk is refused
        before any backend rule is asked.

        Args:
            mount (MountEntry): the mount serving the path.
            call (Call): the guard's call.

        Raises:
            ValueError: the path holds more files than the limit.
        """
        limit = self.bound(mount, call.caller)
        files = await self._visible_files(mount, call, limit)
        if limit >= 0 and files is not None and files > limit:
            raise ValueError(
                f"more than {limit} files in scope (walk_limit); "
                "narrow the path"
            )
        return files

    async def _visible_files(
        self, mount: MountEntry, call: Call, limit: int
    ) -> int | None:
        """How many files the session sees under a walk guard's path.

        Counted off the mount's ``read_tree`` with every hidden file
        dropped, and every file a nested mount covers, so a guard's
        refusal never counts what the command would not read. Without
        one, or where it cannot read the whole tree,
        a mount with a ``walk_limit`` is walked listing by listing,
        hidden entries skipped, until one file past the limit; a folder
        below the path it cannot open counts nothing, as the command
        reports it itself. None otherwise. Each read is handed the
        ``limit`` it can still use, so a large folder costs the backend
        no more than the count needs: a listing that may have been cut
        is listed in full only once what lies below it left the count
        short.

        Args:
            mount (MountEntry): the mount serving the path.
            call (Call): the guard's call.
            limit (int): the command's ``walk_limit`` there, -1 for none.
        """
        root = call.path.virtual
        own = mount.prefix.rstrip("/") + "/"
        covered = tuple(
            prefix
            for prefix in (
                m.prefix.rstrip("/") + "/"
                for m in self._namespace.registry.mounts()
            )
            if prefix != own and prefix.startswith(own)
        )

        def counted(virtual: str) -> bool:
            return path_visible(call.vis, virtual) and not (
                virtual.rstrip("/") + "/"
            ).startswith(covered)

        if mount.vfs.supports("read_tree"):
            try:
                found = await mount.call(
                    "read_tree",
                    root,
                    **({} if limit < 0 else {"limit": limit + 1}),
                )
            except OSError as exc:
                logger.debug("walk count of %s lists instead: %s", root, exc)
                found = None
            if found is not None:
                base = root.rstrip("/")
                return sum(
                    st.type is FileType.FILE
                    for key, st in found.items()
                    if counted(f"{base}/{key}")
                )
        if limit < 0:
            return None
        count = 0
        pending: list[tuple[str, bool]] = [(root, False)]
        seen: dict[str, set[str]] = {}
        while pending and count <= limit:
            directory, whole = pending.pop()
            asked = None if whole else limit - count + 1
            try:
                entries = await mount.call(
                    "readdir",
                    directory,
                    **({} if asked is None else {"limit": asked}),
                )
            except OSError as exc:
                if directory == root:
                    raise
                logger.debug("walk count skips %s: %s", directory, exc)
                continue
            if asked is not None and len(entries) >= asked:
                # Maybe cut: listed in full once what is below it is
                # counted, if the count is still short then.
                pending.append((directory, True))
            known = seen.setdefault(directory, set())
            for entry in entries:
                child = entry.rstrip("/")
                if child in known:
                    continue
                known.add(child)
                if not counted(child):
                    continue
                try:
                    row = await mount.call("stat", child)
                except OSError as exc:
                    logger.debug("walk count skips %s: %s", child, exc)
                    continue
                if row.type is FileType.DIRECTORY:
                    pending.append((child, False))
                elif row.type is FileType.FILE:
                    count += 1
                    if count > limit:
                        break
        return count
