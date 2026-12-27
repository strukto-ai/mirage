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
import sys
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from mirage.concurrency.limiter import run_blocking
from mirage.core.disk.client import DiskState
from mirage.core.disk.errors import disk_walk_error
from mirage.core.disk.utils import resolve_inside
from mirage.observe.context import record, start_op
from mirage.types import PathSpec

logger = logging.getLogger(__name__)


@contextmanager
def _opened(top: int, names: Sequence[str]) -> Iterator[int]:
    """Hold open a directory below an open one.

    Each directory on the way is opened from the last and never through a
    link, so one another process swaps for a link refuses rather than lead
    out of the tree.

    Args:
        top (int): the open directory.
        names (Sequence[str]): the names on the way, none for ``top``
            itself.
    """
    enter = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    folder = os.dup(top)
    try:
        for name in names:
            below = os.open(name, enter, dir_fd=folder)
            os.close(folder)
            folder = below
        yield folder
    finally:
        os.close(folder)


def _remove_tree(host: str, folder: int | None = None) -> None:
    """Remove a directory and all under it, going on past each entry
    that stays, then raise the first one's error.

    The directories above an entry that stays fail after it, not being
    empty, so the first error is the entry's own. A directory that cannot
    be listed goes all the same when it is empty, a link another process
    put in a listed directory's place goes as a link, and an entry gone
    before its turn is no failure.

    Args:
        host (str): the host directory.
        folder (int | None): the directory it stands in, held open, so
            nothing here is reached by a path another process can turn
            elsewhere; None, where no directory opens, goes by ``host``.
    """
    first: list[OSError] = []
    base, name = os.path.split(host)

    def stays(call: Callable[..., Any], path: str, exc: BaseException) -> None:
        if not isinstance(exc, OSError):
            raise exc
        if isinstance(exc, FileNotFoundError):
            return
        try:
            if folder is not None and call in (
                os.open,
                os.scandir,
                os.path.islink,
            ):
                remove = os.unlink if call is os.path.islink else os.rmdir
                *above, entry = path.split(os.sep)
                with _opened(folder, above) as at:
                    remove(entry, dir_fd=at)
                return
        except FileNotFoundError:
            return
        except OSError as kept:
            logger.debug("%s stays: %s", os.path.join(base, path), kept)
            if exc.errno is None:
                # shutil's own refusal of a link carries no reason.
                exc = kept
        if not first:
            # Python 3.12.3 names a refused entry without its directory.
            exc.filename = os.path.join(base, path)
            first.append(exc)

    if folder is None:
        shutil.rmtree(host, onexc=stays)
    else:
        shutil.rmtree(name, onexc=stays, dir_fd=folder)
    if first:
        raise first.pop()


async def rm_r(client: DiskState, path_spec: PathSpec) -> None:
    p = await resolve_inside(client.root, path_spec)
    root = Path(os.path.abspath(client.root))
    timer = start_op()

    def remove() -> None:
        if not os.path.isdir(p):
            if os.path.exists(p):
                os.remove(p)
            return
        if sys.platform == "win32":
            _remove_tree(str(p))
            return
        # Held from the root down, which may itself be a link, or for a
        # mount's own root from the directory it stands in, which may be
        # one that cannot be listed.
        top = p.parent if p == root else root
        reach = getattr(os, "O_PATH", getattr(os, "O_SEARCH", os.O_RDONLY))
        held = os.open(top, reach | os.O_DIRECTORY)
        try:
            names = p.parent.relative_to(top).parts
            with _opened(held, names) as folder:
                _remove_tree(str(p), folder)
        finally:
            os.close(held)

    try:
        await run_blocking(remove)
    except OSError as exc:
        raise disk_walk_error(exc, str(p), path_spec.virtual) from exc
    finally:
        # Also when an entry stayed: the rest of the tree has gone, as on
        # the object stores.
        record("rm_r", path_spec.virtual, "disk", 0, timer)
