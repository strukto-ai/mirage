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

import pytest

from mirage.io.types import materialize
from mirage.vfs.ram import RAMVFS
from mirage.workspace.mount.mount import MountEntry


@pytest.mark.asyncio
async def test_stream_hints_require_a_declared_keyword_even_with_kwargs(
    monkeypatch,
):
    seen = []

    async def coroutine(path, *, consume_all=False, **kwargs):
        seen.append((consume_all, kwargs))
        return b"data"

    async def generator(path, consume_all=False, **kwargs):
        seen.append((consume_all, kwargs))
        yield b"data"

    async def variadic(path, **kwargs):
        seen.append((False, kwargs))
        return b"data"

    async def positional(path, consume_all=False, /, **kwargs):
        seen.append((consume_all, kwargs))
        yield b"data"

    mount = MountEntry("/data/", RAMVFS())
    for read, accepts in (
        (coroutine, True),
        (generator, True),
        (variadic, False),
        (positional, False),
    ):
        monkeypatch.setattr(mount.vfs, "read", read)
        for whole in (False, True):
            source = mount.read_stream("/data/f", consume_all=whole)
            assert await materialize(source) == b"data"
            assert seen.pop() == (whole and accepts, {"index": mount.index})
