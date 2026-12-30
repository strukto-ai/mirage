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

from typing import NoReturn

from mirage.cache.context import (
    condition_basis,
    keep_sent,
    stale,
)
from mirage.cache.types import WriteCondition
from mirage.core.object_store.errors import ConditionLostError
from mirage.core.object_store.types import A, C, ObjectStoreDriver
from mirage.errors.types import StaleWriteError
from mirage.types import PathSpec
from mirage.utils import key_prefix as kp


async def refused(
    path: PathSpec, exc: ConditionLostError, cond: WriteCondition | None
) -> StaleWriteError:
    """The refusal for a one-path op whose condition lost.

    Args:
        path (PathSpec): the path the op wrote.
        exc (ConditionLostError): the store's refusal.
        cond (WriteCondition | None): the condition the op sent.
    """
    return await stale(path, version=condition_basis(cond))


async def keep_all_lost(
    root: PathSpec, key_prefix: str, exc: ConditionLostError
) -> NoReturn:
    """Keep every lost key's version, then raise the walk's later error.

    Args:
        root (PathSpec): the walk's operand, for addressing its keys.
        key_prefix (str): the mount's backend key prefix.
        exc (ConditionLostError): the refusal, carrying ``error``.

    Raises:
        Exception: ``exc.error``.
    """
    assert exc.error is not None
    await keep_lost(root, key_prefix, exc, None)
    raise exc.error


async def keep_walk(
    root: PathSpec, key_prefix: str, exc: ConditionLostError
) -> str:
    """Keep what a walk's refusal measured, and name the key it reports.

    Every lost key but the named one keeps its version; a later error that
    stopped the walk is raised instead, with every version kept.

    Args:
        root (PathSpec): the walk's operand, for addressing its keys.
        key_prefix (str): the mount's backend key prefix.
        exc (ConditionLostError): the store's refusal.

    Returns:
        str: the raw key the refusal names.
    """
    if exc.error is not None:
        await keep_all_lost(root, key_prefix, exc)
    key = exc.keys[0]
    await keep_lost(root, key_prefix, exc, key)
    return key


async def keep_lost(
    root: PathSpec, key_prefix: str, exc: ConditionLostError, skip: str | None
) -> None:
    """Keep the version of each key a walk lost on, except ``skip``.

    A key found gone keeps what the session last saw of it.

    Args:
        root (PathSpec): the walk's operand, for addressing its keys.
        key_prefix (str): the mount's backend key prefix.
        exc (ConditionLostError): the store's refusal.
        skip (str | None): the key the refusal itself names and keeps.
    """
    for key, version in exc.versions.items():
        if key != skip:
            kept = version if isinstance(version, str) else None
            await keep_sent(kp.key_path(root, key_prefix, key), kept)


async def holds_child(
    driver: ObjectStoreDriver[A, C], conn: C, pfx: str
) -> bool:
    """Whether a prefix holds a child, as ``readdir`` would list one.

    The prefix's own marker is no child: it proves only that the
    directory exists, and one made again after a removal is a later
    ``mkdir``, not a key the removal missed. The listing stops at the
    first child.

    Args:
        driver (ObjectStoreDriver): the store's native surface.
        conn (C): the open connection.
        pfx (str): the directory's key prefix, trailing slash included.
    """
    async for child in driver.list_children(conn, pfx):
        if child.kind != "marker":
            return True
    return False
