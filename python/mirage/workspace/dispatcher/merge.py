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
from dataclasses import replace
from typing import Any

from mirage.errors.constants import FS_ERRORS, MISS_ERRORS
from mirage.errors.fs import walk_declined
from mirage.rs.namespace import Checked
from mirage.types import FileStat, FileType, PathSpec, Visibility
from mirage.utils.dates import Made
from mirage.utils.hidden import hidden_under, visible_links
from mirage.view.namespace_view import merge_readdir, namespace_listing
from mirage.workspace.dispatcher.answers import (
    answer_paths,
    patched,
    visible_answer,
    visible_entries,
)
from mirage.workspace.dispatcher.call import Call, spelled_under
from mirage.workspace.dispatcher.constants import HIDE_FILTERED_OPS
from mirage.workspace.dispatcher.reader import sees
from mirage.workspace.mount import MountEntry
from mirage.workspace.mount.namespace import Namespace

logger = logging.getLogger(__name__)


async def _folder_held(mount: MountEntry, path: str, name: str) -> Checked:
    """What ``mount``'s store holds at the folder ``name`` the namespace
    adds below ``path``: nothing there says the folder is the
    namespace's, and a folder the store cannot be asked about is left to
    the store's count.

    Args:
        mount (MountEntry): the mount whose store answered the stat.
        path (str): the directory statted.
        name (str): the folder below it.
    """
    base = path.rstrip("/")
    try:
        held = await mount.call("stat", f"{base}/{name}")
    except MISS_ERRORS as exc:
        logger.debug("%s/%s is the namespace's: %s", base, name, exc)
        return Checked.MISSING
    except FS_ERRORS as exc:
        logger.debug("%s/%s not checked: %s", base, name, exc)
        return Checked.UNCHECKED
    if held.type == FileType.DIRECTORY:
        return Checked.DIRECTORY
    return Checked.OTHER


class NamespaceMerge:
    """Lays the namespace over what a backend answers: the child mounts and
    links below a listing, the fields set on a row, and the names a session
    may not see.

    Args:
        namespace (Namespace): the mount table, links and attributes.
    """

    def __init__(self, namespace: Namespace) -> None:
        self._namespace = namespace
        self._made = Made()

    def filter(self, call: Call, result: Any) -> Any:
        """Merge the namespace into a backend answer and drop hidden names.

        A listing gains the child mounts and links the namespace holds
        below it and loses every name the session hides; a subtree read
        gains its links and what the namespace sets on each row. A stat
        is the namespace's already (``stat_row``).

        Args:
            call (Call): the op that ran.
            result (Any): the backend's answer.
        """
        if call.name == "readdir" or (
            call.name == "read_tree"
            and call.kwargs.get("level")
            and isinstance(result, list)
        ):
            return spelled_under(
                call,
                visible_entries(
                    merge_readdir(
                        call.vis,
                        result,
                        [
                            m.prefix
                            for m in self._namespace.registry.visible_mounts()
                        ],
                        self._namespace,
                        call.path.virtual,
                    ),
                    call.path.virtual,
                    call.vis,
                ),
            )
        if call.name == "read_tree" and isinstance(result, dict):
            result = self._tree_rows(
                call, self._with_links(call.path, result, call.vis)
            )
        # A tree read keys its entries below the path. files_containing
        # names each hit by its own path, so check every hit.
        if (
            call.name in HIDE_FILTERED_OPS
            and call.name != "search_files"
            and result is not None
            and (
                call.name != "read_tree"
                or hidden_under(call.vis, call.path.virtual)
            )
        ):
            return visible_answer(call.name, call.vis, call.path, result)
        return result

    def custom_answer(self, call: Call, mount: MountEntry, result: Any) -> Any:
        """A custom function's answer as the session may see it.

        A list of paths, or of records with a ``path``, loses what the
        session hides, as a ``files_containing`` answer does. Any other
        answer cannot be told apart from what it names, so it is
        declined while the session hides anything under the call's path.
        No answer reveals nothing.

        Args:
            call (Call): the function that ran.
            mount (MountEntry): the mount serving its path.
            result (Any): the function's answer.
        """
        if result is None:
            return result
        named = answer_paths(result)
        if named is not None:
            return type(result)(
                item
                for item, virtual in zip(result, named)
                if sees(call.vis, self._namespace, virtual)
            )
        if hidden_under(call.vis, call.path.virtual):
            raise walk_declined(str(mount.vfs.name), call.name, call.path)
        return result

    async def stat_row(self, call: Call, mount: MountEntry, row: Any) -> Any:
        """A stat its store answered (``row``, None for a miss) as the
        dispatcher answers it: the fields the namespace sets laid over the
        row (``Namespace.stat_answer``), or the directory it makes where
        the store holds nothing; None where the miss stands. A folder the
        namespace adds to a directory is asked of the store, as the answer
        asks for it.

        Args:
            call (Call): the stat.
            mount (MountEntry): the mount whose store answered it.
            row (Any): its answer.
        """
        if row is not None and not isinstance(row, FileStat):
            return row
        held = (
            None
            if row is None
            else (
                row.type == FileType.DIRECTORY,
                row.name == "/",
                row.modified is not None,
                row.nlink,
            )
        )
        checked: list[int] = []
        while True:
            _, answer = self._namespace.stat_answer(
                call.path.virtual, call.vis_config, held, checked
            )
            if not isinstance(answer, list):
                break
            checked = [
                await _folder_held(mount, call.path.virtual, name)
                for name in answer
            ]
        if answer is None:
            return None
        if row is None:
            row = FileStat(
                name="", type=FileType.DIRECTORY, modified=self._made.iso()
            )
        return patched(row, answer)

    def on_device(self, name: str, virtual: str, result: Any) -> Any:
        """A stat the namespace answers itself (a link's own row, a
        directory no mount serves) on the device ``virtual`` is on
        (``Namespace.device``), as the stats of a backend are
        (``stat_row``).

        Args:
            name (str): the op that answered.
            virtual (str): the path the answer is for.
            result (Any): the answer; anything but a stat passes
                unchanged.
        """
        if name != "stat" or not isinstance(result, FileStat):
            return result
        return replace(result, dev=self._namespace.device(virtual))

    def namespace_answer(
        self, name: str, virtual: str, vis: Visibility | None
    ) -> list[str] | FileStat | None:
        """The namespace's own answer for a path no backend serves.

        Child mounts and symlinks are structure the dispatcher owns, so a
        directory that exists only because a mount or link sits below it
        still lists and stats. None for any other op, or when the
        namespace knows nothing at ``virtual``.

        Args:
            name (str): the dispatched op name.
            virtual (str): the virtual path being answered.
            vis (Visibility | None): the session's view.
        """
        if name == "readdir":
            prefixes = [
                m.prefix for m in self._namespace.registry.visible_mounts()
            ]
            return namespace_listing(vis, prefixes, self._namespace, virtual)
        if name == "stat":
            made = self._namespace.namespace_stat(virtual, vis)
            if made is None:
                return None
            named, nlink = made
            return FileStat(
                name=named,
                type=FileType.DIRECTORY,
                modified=self._made.iso(),
                nlink=nlink,
            )
        return None

    def _tree_rows(
        self, call: Call, tree: dict[str, FileStat]
    ) -> dict[str, FileStat]:
        """A subtree read with the fields the namespace sets on each row
        (``Namespace.tree_answer``): a link for each mount point a
        directory in it holds that the read does not, as a stat counts
        one, the overlay, and the device.

        Args:
            call (Call): the read.
            tree (dict[str, FileStat]): its answer, keyed below its path.
        """
        fields = self._namespace.tree_answer(
            call.path.virtual,
            call.vis_config,
            [
                (rel, row.modified is not None, row.nlink)
                for rel, row in tree.items()
            ],
        )
        return {
            rel: patched(row, held)
            for (rel, row), held in zip(tree.items(), fields, strict=True)
        }

    def _with_links(
        self,
        path: PathSpec,
        tree: dict[str, FileStat],
        vis: Visibility | None,
    ) -> dict[str, FileStat]:
        """A subtree read with the links the namespace holds below
        ``path`` on the same mount, each as the link it is.

        No backend stores a link, so a walk that reads the subtree in one
        call meets them only here, as a listing meets them in ``readdir``;
        a link that leads where the session cannot see is left out, as a
        listing leaves it out. A link shadows what the backend holds at
        its name and below it, as a stat of the name answers the link.

        Args:
            path (PathSpec): the directory the read answered for.
            tree (dict[str, FileStat]): the backend's answer, keyed below
                ``path``.
            vis (Visibility | None): the session's view.
        """
        base = path.virtual.rstrip("/")
        owner = self._namespace.try_mount_for(path.virtual)
        links = self._namespace.symlink_targets()
        merged = dict(tree)
        candidates = [
            (virtual, row)
            for virtual, row in self._namespace.link_stats_below(path.virtual)
            if self._namespace.try_mount_for(virtual) is owner
        ]
        visible = visible_links(
            vis, [virtual for virtual, _ in candidates], links
        )
        for (virtual, row), shown in zip(candidates, visible, strict=True):
            if not shown:
                continue
            rel = virtual[len(base) + 1 :]
            if rel in merged:
                below = rel + "/"
                merged = {
                    key: st
                    for key, st in merged.items()
                    if not key.startswith(below)
                }
            merged[rel] = row
        return merged
