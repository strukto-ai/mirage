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
import os
import shutil
from collections.abc import Callable
from typing import Any

from mirage.concurrency.limiter import run_blocking
from mirage.core.disk.client import DiskState
from mirage.core.disk.errors import disk_walk_error
from mirage.core.disk.utils import resolve_inside
from mirage.observe.context import record, start_op
from mirage.types import PathSpec

logger = logging.getLogger(__name__)


def _remove_entry(top: str, path: str, remove: Callable[..., None]) -> None:
    """Remove one entry of a tree, reached directory by directory.

    Each directory on the way is opened from the one above it and never
    through a link, so one another process swaps for a link meanwhile
    refuses the entry rather than lead to a namesake outside the tree.

    Args:
        top (str): the tree's own directory.
        path (str): the entry, ``top`` itself or one below it.
        remove (Callable[..., None]): ``os.rmdir`` or ``os.unlink``.
    """
    enter = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0)
    base = os.path.dirname(top)
    *above, name = os.path.relpath(path, base).split(os.sep)
    folder = os.open(base, enter)
    try:
        for part in above:
            below = os.open(
                part, enter | getattr(os, "O_NOFOLLOW", 0), dir_fd=folder
            )
            os.close(folder)
            folder = below
        remove(name, dir_fd=folder)
    finally:
        os.close(folder)


def _remove_tree(host: str) -> None:
    """Remove a directory and all under it, going on past each entry
    that stays, then raise the first one's error.

    The directories above an entry that stays fail after it, not being
    empty, so the first error is the entry's own. A directory that cannot
    be listed goes all the same when it is empty, a link another process
    put in a listed directory's place goes as a link, and an entry gone
    before its turn is no failure.

    Args:
        host (str): the host directory.
    """
    first: list[OSError] = []

    def stays(call: Callable[..., Any], path: str, exc: BaseException) -> None:
        if not isinstance(exc, OSError):
            raise exc
        if isinstance(exc, FileNotFoundError):
            return
        try:
            if call in (os.open, os.scandir):
                _remove_entry(host, path, os.rmdir)
                return
            if call is os.path.islink:
                _remove_entry(host, path, os.unlink)
                return
        except FileNotFoundError:
            return
        except OSError as kept:
            logger.debug("%s stays: %s", path, kept)
            if exc.errno is None:
                # shutil's own refusal of a link carries no reason.
                exc = kept
        if not first:
            # Python 3.12.3 names a refused entry without its directory.
            exc.filename = path
            first.append(exc)

    shutil.rmtree(host, onexc=stays)
    if first:
        raise first.pop()


async def rm_r(client: DiskState, path_spec: PathSpec) -> None:
    p = await resolve_inside(client.root, path_spec)
    timer = start_op()

    def remove() -> None:
        if os.path.isdir(p):
            _remove_tree(str(p))
        elif os.path.exists(p):
            os.remove(p)

    try:
        await run_blocking(remove)
    except OSError as exc:
        raise disk_walk_error(exc, str(p), path_spec.virtual) from exc
    finally:
        # Also when an entry stayed: the rest of the tree has gone, as on
        # the object stores.
        record("rm_r", path_spec.virtual, "disk", 0, timer)
