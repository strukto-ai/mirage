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

from mirage.accessor.ram import RAMAccessor
from mirage.core.dev.device import active_device, active_pipe, refuse_tty
from mirage.core.ram.fs.dest import (
    check_capacity,
    check_dest_parents,
    check_write_target,
    touch_parent,
)
from mirage.observe.context import record, start_op
from mirage.types import PathSpec
from mirage.utils.dates import stamp_iso
from mirage.utils.path import norm


async def pwrite(
    accessor: RAMAccessor, path_spec: PathSpec, data: bytes, offset: int
) -> None:
    """Write bytes at an offset of one key.

    A live pipe has no offset: its bytes go into the pipe, in the order
    they are written, which is how an open descriptor delivers to a FIFO
    (``exec >"$1"`` and a link to a substitution write through here). A
    device that discards writes (``/dev/null``) keeps nothing, so windows
    written into it pad nothing up to their offset.

    Args:
        accessor (RAMAccessor): the RAM accessor.
        path_spec (PathSpec): the key to write.
        data (bytes): the bytes to write.
        offset (int): where in the file the bytes go.
    """
    path = path_spec.mount_path
    store = accessor.store
    timer = start_op()
    p = norm(path)
    pipe = active_pipe(accessor, p)
    if pipe is not None:
        await pipe.write(data, path_spec)
        record("pwrite", path_spec.virtual, "ram", len(data), timer)
        return
    check_dest_parents(store, path_spec, p)
    check_write_target(store, path_spec, p)
    device = active_device(accessor, p)
    refuse_tty(device, path_spec.virtual)
    made = device is None and p not in store.files
    if device is None:
        with store.lock:
            if data:
                end = max(store.files.size(p), offset + len(data))
                check_capacity(store, path_spec, p, end)
            store.files.splice(p, offset, data)
    now = stamp_iso(accessor.stamped())
    store.modified[p] = now
    if made:
        touch_parent(store, p, now)
    record("pwrite", path_spec.virtual, "ram", len(data), timer)
