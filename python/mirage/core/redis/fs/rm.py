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
from mirage.core.redis.fs.dest import keep_left
from mirage.errors.fs import enotempty
from mirage.types import PathSpec
from mirage.utils.path import norm


async def rm_r(accessor: RedisAccessor, path_spec: PathSpec) -> None:
    path = path_spec.mount_path
    store = accessor.store
    p = norm(path)
    prefix = p.rstrip("/") + "/"
    for key in await store.list_files(p):
        if key == p or key.startswith(prefix):
            await store.del_file(key)
            await store.del_modified(key)
            await store.del_attrs(key)
    removed = [
        key
        for key in await store.list_dirs()
        if key == p or key.startswith(prefix)
    ]
    for key in removed:
        await store.remove_dir(key)
    # The listings ran once, so a key written under the path since stayed,
    # and the directories that hold it keep their metadata.
    kept = await keep_left(store, p)
    for key in removed:
        if key not in kept:
            await store.del_modified(key)
            await store.del_attrs(key)
    if kept:
        raise enotempty(path_spec)
