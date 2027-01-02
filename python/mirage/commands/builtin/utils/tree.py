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
from collections.abc import AsyncGenerator, Iterable
from typing import Any

from mirage.commands.builtin.utils.types import Nested
from mirage.commands.errors import UsageError
from mirage.errors.classify import classify
from mirage.errors.types import FsCondition
from mirage.runtime.types import DispatchFn
from mirage.types import PathSpec

logger = logging.getLogger(__name__)

# The conditions under which a guard's path reaches no directory to walk.
_REPORTED_BY_WALK = (
    FsCondition.ENOENT,
    FsCondition.ENOTDIR,
    FsCondition.ELOOP,
    FsCondition.EACCES,
    FsCondition.EPERM,
)


async def before_full_walk(
    dispatch: DispatchFn | None,
    path: PathSpec,
    command: str,
    exit_code: int = 1,
    directory: bool = False,
) -> None:
    """Let the mount that owns ``path`` refuse a command about to read
    every file under it.

    The mount is asked at the resolved path: the command already judged
    the spelling it was typed in, and reports a path that reaches no
    directory (missing, not one, a link loop) itself, and one it cannot
    list, which its walk meets as GNU's does. The mount refuses with a
    ValueError, which becomes the command's own error, ``command:
    message`` and its trouble status, on one mount or across several.

    Args:
        dispatch (DispatchFn | None): the command's dispatcher; None
            leaves no mount to ask.
        path (PathSpec): the directory about to be walked.
        command (str): the command that walks it.
        exit_code (int): the command's status for trouble: 1, or 2 for
            one whose 1 says its operands differ.
        directory (bool): the command's own stat found a directory there,
            which is then not asked again.

    Raises:
        UsageError: the mount refused the walk.
    """
    if dispatch is None:
        return
    known: dict[str, Any] = {"directory": True} if directory else {}
    try:
        await dispatch(
            "before_full_walk", PathSpec.from_str_path(path.virtual), **known
        )
    except UsageError:
        raise
    except ValueError as exc:
        raise UsageError(f"{command}: {exc}", exit_code=exit_code) from exc
    except OSError as exc:
        if classify(exc) not in _REPORTED_BY_WALK:
            raise
        logger.debug("walk guard at %s: %s", path.virtual, exc)


async def each_entry(entries: Iterable[str]) -> AsyncGenerator[str, None]:
    """A folder's listing, handed over as a search index's pages are.

    Args:
        entries (Iterable[str]): the listing.
    """
    for entry in entries:
        yield entry


async def depth_first[T](walk: Nested[T]) -> AsyncGenerator[T, None]:
    """What a walk finds, each walk it yields run to its end where it
    stands, so a tree of any depth takes no more of the stack.

    Args:
        walk (Nested[T]): the walk of the topmost directory.
    """
    above = [walk]
    try:
        while above:
            try:
                found = await anext(above[-1])
            except StopAsyncIteration:
                above.pop()
                continue
            if isinstance(found, AsyncGenerator):
                above.append(found)
            else:
                yield found
    finally:
        while above:
            await above.pop().aclose()
