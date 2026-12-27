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

import os
from functools import partial

from mirage.concurrency.limiter import run_blocking
from mirage.core.disk.client import DiskState
from mirage.core.disk.errors import disk_errors
from mirage.core.disk.utils import open_flags, resolve_inside_sync
from mirage.observe.context import record, start_op
from mirage.types import PathSpec


async def truncate(
    client: DiskState,
    path_spec: PathSpec,
    length: int,
    no_create: bool = False,
) -> None:
    timer = start_op()
    flags = os.O_WRONLY | (0 if no_create else os.O_CREAT)

    def cut() -> None:
        p = resolve_inside_sync(client.root, path_spec)
        opener = partial(open_flags, flags)
        with disk_errors(path_spec.virtual), open(p, "wb", opener=opener) as f:
            f.truncate(length)

    try:
        await run_blocking(cut)
    except FileNotFoundError:
        if no_create:
            return
        raise
    record("truncate", path_spec.virtual, "disk", 0, timer)
