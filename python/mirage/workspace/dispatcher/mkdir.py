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
from collections.abc import Awaitable, Callable

from mirage.context import Caller
from mirage.context.session_context import effective_path_mode, session_access
from mirage.errors.fs import eexist, enoent, enotdir, erofs
from mirage.types import FileStat, FileType, MountMode, PathSpec
from mirage.utils.path import parent

logger = logging.getLogger(__name__)


async def mkdir_on_read_only(
    stat: Callable[[PathSpec], Awaitable[FileStat]],
    prefix: str,
    mode: MountMode,
    path: PathSpec,
    parents: bool,
    caller: Caller,
) -> None:
    """Answer a mkdir on a read-only region the way the filesystem would.

    A read-only filesystem refuses only a create it would really make,
    so the answer is whatever the create runs into first, walking the
    components from the mount root: a missing one is refused with EROFS,
    a file in the chain is ENOTDIR, an existing leaf is EEXIST, and
    ``mkdir -p`` of a directory that is already there succeeds. The
    blamed path is the first component that would have been made, as
    GNU's ``mkdir -p`` names it (``'/ro/n'`` for ``/ro/n/m``). Pinned
    against GNU coreutils 9.7 on a read-only tmpfs.

    Args:
        stat (Callable[[PathSpec], Awaitable[FileStat]]): the
            dispatcher's own stat, raising when nothing is there.
        prefix (str): the mount prefix.
        mode (MountMode): the mount's mode.
        path (PathSpec): the directory to make.
        parents (bool): ``-p``.
        caller (Caller): who makes it, whose grants decide the blame.
    """
    base = prefix.rstrip("/")
    leaf = path.virtual.rstrip("/") or "/"
    if leaf != base and not leaf.startswith(base + "/"):
        raise erofs(path.virtual)
    parts = [part for part in leaf[len(base) :].split("/") if part]
    chain = [
        PathSpec.from_str_path(f"{base}/{'/'.join(parts[:depth])}")
        for depth in range(1, len(parts) + 1)
    ]
    for index, component in enumerate(chain):
        try:
            row = await stat(component)
        except FileNotFoundError as exc:
            if not parents and index < len(chain) - 1:
                raise enoent(path) from exc
            blame = next(
                (
                    spec
                    for spec in chain[index:]
                    if effective_path_mode(
                        spec.virtual,
                        prefix,
                        mode,
                        session_access(caller.session),
                    )
                    == MountMode.READ
                ),
                path,
            )
            raise erofs(blame.virtual) from exc
        if row.type is not FileType.DIRECTORY:
            if index == len(chain) - 1:
                raise eexist(path)
            raise enotdir(component if parents else path)
    if not parents:
        raise eexist(path)


async def made_above(
    stat: Callable[[PathSpec], Awaitable[FileStat]],
    prefix: str,
    path: PathSpec,
) -> list[PathSpec]:
    """The directories above ``path`` a ``mkdir -p`` makes, outermost
    first: each missing name between the path and the nearest one that
    exists on its mount. Asked before the create, since after it a
    directory it made and one that was there look alike. A name that
    answers anything but ENOENT (a file in the chain) ends the walk, and
    the create names it.

    Args:
        stat (Callable[[PathSpec], Awaitable[FileStat]]): the
            dispatcher's own stat, raising when nothing is there.
        prefix (str): the mount prefix.
        path (PathSpec): the directory to make.
    """
    base = prefix.rstrip("/")
    made: list[PathSpec] = []
    node = parent(path.virtual.rstrip("/"))
    while node.startswith(base + "/"):
        spec = PathSpec.from_str_path(node)
        try:
            await stat(spec)
        except FileNotFoundError:
            made.append(spec)
            node = parent(node)
            continue
        except OSError as exc:
            logger.debug("mkdir -p walk stops at %s: %s", node, exc)
        break
    return made[::-1]
