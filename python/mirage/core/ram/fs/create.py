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

from mirage.core.ram.client import RAMState
from mirage.core.ram.fs.dest import check_dest_parents, touch_parent
from mirage.observe.context import record, start_op
from mirage.types import PathSpec
from mirage.utils.dates import stamp_iso
from mirage.utils.path import norm


async def create(client: RAMState, path: PathSpec) -> None:
    store = client.store
    timer = start_op()
    p = norm(path.mount_path)
    check_dest_parents(store, path, p)
    made = p not in store.files
    now = stamp_iso(client.stamped())
    store.files[p] = b""
    store.modified[p] = now
    if made:
        touch_parent(store, p, now)
    record("create", path.virtual, "ram", 0, timer)
