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

from mirage.accessor.redis import RedisAccessor
from mirage.core.redis.fs.dest import (
    check_dest_parents,
    check_rename,
    keep_left,
    lookup_error,
)
from mirage.errors.fs import enotempty
from mirage.types import PathSpec
from mirage.utils.dates import now_iso
from mirage.utils.path import norm
from mirage.vfs.redis.store import RedisStore


async def _move_subtree(store: RedisStore, s: str, d: str) -> list[str]:
    """Re-key every descendant of a renamed directory.

    A synthetic-directory store keeps subdirectories as members of their
    own set, so moving only the files leaves those behind. The phantom
    tree the orphans imply makes the old name reappear in its parent's
    listing and then stat as missing -- the same shape
    ``check_dest_parents`` refuses on the way in.

    The whole new tree is written before any old key is deleted: a full
    Redis refuses writes but still runs deletes, so a refused write must
    find the old tree intact.

    Args:
        store (RedisStore): the backing store.
        s (str): normalized source key.
        d (str): normalized destination key.

    Returns:
        list[str]: the directories removed, whose metadata the caller
        drops once it knows which ones a late key keeps.
    """
    prefix = s.rstrip("/") + "/"
    new_prefix = d.rstrip("/") + "/"
    dirs = sorted(k for k in await store.list_dirs() if k.startswith(prefix))
    files = [k for k in await store.list_files(prefix) if k.startswith(prefix)]
    for key in dirs:
        new_key = new_prefix + key[len(prefix) :]
        mod = await store.get_modified(key)
        attrs = await store.get_attrs(key)
        await store.add_dir(new_key)
        if mod:
            await store.set_modified(new_key, mod)
        if attrs:
            await store.set_attrs(new_key, attrs)
    for key in files:
        new_key = new_prefix + key[len(prefix) :]
        data = await store.get_file(key) or b""
        mod = await store.get_modified(key)
        attrs = await store.get_attrs(key)
        await store.set_file(new_key, data)
        if mod:
            await store.set_modified(new_key, mod)
        if attrs:
            await store.set_attrs(new_key, attrs)
    for key in files:
        await store.del_file(key)
        await store.del_modified(key)
        await store.del_attrs(key)
    for key in dirs:
        await store.remove_dir(key)
    return dirs


async def rename(
    accessor: RedisAccessor,
    src_spec: PathSpec,
    dst_spec: PathSpec,
) -> None:
    src = src_spec.mount_path
    dst = dst_spec.mount_path
    store = accessor.store
    s, d = norm(src), norm(dst)
    now = now_iso()
    await check_dest_parents(store, dst_spec, d)
    await check_rename(store, src_spec, s, dst_spec, d)
    if s == d and (await store.has_file(s) or await store.has_dir(s)):
        # Onto itself is a no-op: the write-then-delete below would erase it.
        return
    if await store.has_file(s):
        data = await store.get_file(s) or b""
        mod = await store.get_modified(s)
        attrs = await store.get_attrs(s)
        await store.set_file(d, data)
        await store.set_modified(d, mod or now)
        if attrs:
            await store.set_attrs(d, attrs)
        await store.del_file(s)
        await store.del_modified(s)
        await store.del_attrs(s)
    elif await store.has_dir(s):
        mod = await store.get_modified(s)
        attrs = await store.get_attrs(s)
        await store.add_dir(d)
        await store.set_modified(d, mod or now)
        if attrs:
            await store.set_attrs(d, attrs)
        removed = await _move_subtree(store, s, d)
        await store.remove_dir(s)
        # A key written under the source while the subtree moved stayed,
        # and the directories that hold it keep their metadata.
        kept = await keep_left(store, s)
        for key in [*removed, s]:
            if key not in kept:
                await store.del_modified(key)
                await store.del_attrs(key)
        if kept:
            raise enotempty(src_spec)
    else:
        raise await lookup_error(store, src_spec, s)
