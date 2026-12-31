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

from typing import Literal, overload

from mirage.context import Caller, hidden_refusal
from mirage.errors.constants import MISS_ERRORS
from mirage.errors.fs import enoent, enotdir
from mirage.policy.errors import PolicyDenied, PolicyError
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.path import norm, norm_dir, parent
from mirage.workspace.dispatcher.boundary import boundary_for
from mirage.workspace.dispatcher.call import lists
from mirage.workspace.dispatcher.constants import CALLS
from mirage.workspace.dispatcher.reader import sees
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace


class PathProbes:
    """What stands at a path, asked of every channel that could know: the
    namespace, the path's store and the listing of the folder it is in.

    Args:
        namespace (Namespace): the mount table, links and attributes.
    """

    def __init__(
        self,
        namespace: Namespace,
    ) -> None:
        self._namespace = namespace

    async def occupancy(
        self, path: PathSpec, caller: Caller
    ) -> tuple[bool, list[str] | None, FileStat | None]:
        """Whether anything at all is at `path`, the parent's listing, and
        the backend's row when that is what settled it.

        Four channels, asked in the order of what they prove. The
        namespace goes first: a link, and a directory that exists only
        because a mount or a link sits below it, are structure no
        backend can see, and a mount root is the deployment's own
        configuration. The backend's stat can prove a file exists. An
        API can synthesize a directory for any matching path, so check
        for the name in its parent's listing. A prefix store can also
        prove a directory this way even if it holds only keys below it.
        Calling ``resolve_path_stat`` here would reenter the dispatcher.

        The parent's listing comes back beside the answer, None when no
        probe reached it or it gave none, because a listing with entries
        in it also proves the parent a directory: a create in a directory
        that holds anything costs no round trip beyond this one.

        Args:
            path (PathSpec): the path to probe.
            caller (Caller): who asked.
        """
        if self._namespace.is_link(path.virtual):
            return True, None, None
        if (
            self._namespace.namespace_stat(path.virtual, caller.visibility)
            is not None
        ):
            return True, None, None
        mount = self._namespace.try_mount_for(path.virtual)
        if mount is None:
            return False, None, None
        if norm_dir(mount.prefix) == norm_dir(path.virtual):
            return True, None, None
        try:
            row = await self._probe_read("stat", mount, path, caller)
            if row is not None and row.type is not FileType.DIRECTORY:
                return True, None, row
            listing = await self._parent_listing(path, caller)
        except (PolicyError, PolicyDenied):
            # A channel that refuses to answer is not evidence of
            # absence. Reporting "present" keeps the answer at the EINVAL
            # every miss gave before the split, which asserts nothing the
            # policy is withholding; reporting absence would assert a
            # fact the dispatcher was not allowed to check.
            return True, None, None
        return (
            listing is not None and lists(listing, path.virtual),
            listing,
            None,
        )

    async def entry_type(
        self, virtual: str, caller: Caller
    ) -> FileType | None:
        """The type of what stands at `virtual`, None when nothing does.

        The channels ``occupancy`` asks, for a path the walk above a new
        name reaches: namespace structure and a mount root are
        directories, then the backend's row, then the path's own entry in
        its parent's listing, which is how a prefix store holds a
        directory that is nothing but a set of keys.

        Args:
            virtual (str): a normalized absolute virtual path.
            caller (Caller): who asked.
        """
        if virtual == "/":
            return FileType.DIRECTORY
        if (
            self._namespace.namespace_stat(virtual, caller.visibility)
            is not None
        ):
            return FileType.DIRECTORY
        mount = self._namespace.try_mount_for(virtual)
        if mount is None:
            return None
        if norm_dir(mount.prefix) == norm_dir(virtual):
            return FileType.DIRECTORY
        spec = PathSpec.from_str_path(virtual)
        row = await self._probe_read("stat", mount, spec, caller)
        if row is not None:
            return row.type
        listing = await self._parent_listing(spec, caller)
        if listing is not None and lists(listing, virtual):
            return FileType.DIRECTORY
        return None

    async def parent_refusal(
        self, path: PathSpec, caller: Caller
    ) -> OSError | None:
        """The errno the parent chain of a name being created answers.

        symlink(2) and rename(2) resolve the directory a name goes in
        before they look at the name: ENOENT when it is absent and
        ENOTDIR when a non-directory stands anywhere in the chain. The
        chain is walked upward until something is there, as ``dest_kind``
        walks a copy's destination, because a store answers a path under
        a plain file with the same miss as an absent one: the parent
        itself being a directory is the one clean answer, a directory
        higher up means the components below it are absent, and anything
        else is ENOTDIR. None when the parent is a directory, and when a
        policy closes a channel, which proves nothing either way.

        Args:
            path (PathSpec): the name being created, the links above it
                already walked.
            caller (Caller): who creates it.
        """
        immediate = parent(norm(path.virtual))
        node = immediate
        try:
            kind = await self.entry_type(node, caller)
            while kind is None:
                node = parent(node)
                kind = await self.entry_type(node, caller)
        except NotADirectoryError:
            # A store that sees the file in the chain answers the probe
            # itself with ENOTDIR, which is the verdict.
            kind = FileType.FILE
        except (PolicyError, PolicyDenied):
            return None
        if kind is not FileType.DIRECTORY:
            return enotdir(path.virtual)
        if node != immediate:
            return enoent(path.virtual)
        return None

    async def _parent_listing(
        self, path: PathSpec, caller: Caller
    ) -> list[str] | None:
        """The backend listing of the directory `path` sits in.

        None when no mount serves that directory, its backend lists
        nothing there, or the path has no name to sit in one.

        Args:
            path (PathSpec): the path whose parent to list.
            caller (Caller): who asked.
        """
        above, _, name = path.virtual.rstrip("/").rpartition("/")
        mount = self._namespace.try_mount_for(above or "/")
        if not name or mount is None:
            return None
        return await self._probe_read(
            "readdir", mount, PathSpec.from_str_path(above or "/"), caller
        )

    @overload
    async def _probe_read(
        self,
        name: Literal["stat"],
        mount: MountEntry,
        path: PathSpec,
        caller: Caller,
    ) -> FileStat | None: ...

    @overload
    async def _probe_read(
        self,
        name: Literal["readdir"],
        mount: MountEntry,
        path: PathSpec,
        caller: Caller,
    ) -> list[str] | None: ...

    async def _probe_read(
        self, name: str, mount: MountEntry, path: PathSpec, caller: Caller
    ) -> FileStat | list[str] | None:
        """Run one read op for a probe, or None when it found nothing.

        The probe reads on the caller's behalf but not at its request, so
        it meets what the op would at the dispatcher: a path the caller
        cannot see answers as the walk answers it (``sees``), and a
        policy that denies ``stat`` must not be reachable through a
        readlink. That refusal is raised, not swallowed, because only the
        caller knows what to answer when a channel goes dark.

        Args:
            name (str): ``stat`` or ``readdir``.
            mount (MountEntry): the mount owning the path.
            path (PathSpec): the path to probe.
            caller (Caller): who asked.
        """
        if not mount.answers_at(name, path.virtual):
            return None
        if not sees(caller.visibility, self._namespace, path.virtual):
            raise hidden_refusal(
                caller.visibility,
                path.virtual,
                False,
                self._namespace.symlink_targets(),
            )
        boundary = boundary_for(self._namespace, mount, caller)
        await boundary.admit(CALLS[name], path, False)
        try:
            result: FileStat | list[str] = await mount.call(name, path.virtual)
            return await boundary.complete(CALLS[name], path, False, result)
        except NotADirectoryError:
            # Final on every channel: a plain file above the path means
            # nothing can be at it or under it, and symlink(2) and
            # readlink(2) answer with this errno.
            raise
        except MISS_ERRORS:
            # The "nothing here" set exactly: a miss on one channel is
            # not absence on its own, so the caller tries the other.
            return None
