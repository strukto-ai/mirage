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


import errno
import os

from mirage.concurrency.limiter import run_blocking
from mirage.core.disk.client import DiskState
from mirage.core.disk.errors import disk_error
from mirage.core.disk.utils import resolve_inside_sync
from mirage.observe.context import record, start_op
from mirage.types import PathSpec


async def rename(
    client: DiskState, src_spec: PathSpec, dst_spec: PathSpec
) -> None:
    root = client.root
    folder = False

    def move() -> None:
        nonlocal folder
        src = resolve_inside_sync(root, src_spec)
        dst = resolve_inside_sync(root, dst_spec)
        # Named as the object stores name it: a moved directory took its
        # subtree, which only "rename_prefix" retracts. Asked before the
        # move, so nothing awaits between the move and its records.
        folder = os.path.isdir(src)
        try:
            os.rename(src, dst)
        except OSError as exc:
            # What stands in the way of a source that is there is the
            # destination's; every other refusal is reported against the
            # source.
            blocked = exc.errno in (
                errno.EEXIST,
                errno.EISDIR,
                errno.ENOTDIR,
                errno.ENOTEMPTY,
            ) and os.path.exists(src)
            blame = dst_spec if blocked else src_spec
            raise disk_error(exc, blame.virtual) from exc

    timer = start_op()
    done = True
    try:
        await run_blocking(move)
    except Exception:
        done = False
        raise
    finally:
        # A refused rename(2) moved nothing; a cancelled wait may not have
        # stopped the worker's.
        if done:
            op = "rename_prefix" if folder else "rename"
            record(op, src_spec.virtual, "disk", 0, timer)
            record(op, dst_spec.virtual, "disk", 0, timer)
