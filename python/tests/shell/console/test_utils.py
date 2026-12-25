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

from mirage.io.types import IOResult
from mirage.shell.console import Channel
from mirage.shell.console.utils import interleaved


@pytest.mark.asyncio
async def test_interleaved_puts_handed_errors_among_the_output():
    io = IOResult()

    async def stream():
        io.stderr_pieces.append(b"e1")
        yield b"o1"
        io.stderr_pieces.append(b"e2")
        yield b"o2"
        io.stderr_pieces.append(b"e3")

    assert [pair async for pair in interleaved(stream(), io)] == [
        (Channel.STDERR, b"e1"),
        (Channel.STDOUT, b"o1"),
        (Channel.STDERR, b"e2"),
        (Channel.STDOUT, b"o2"),
        (Channel.STDERR, b"e3"),
    ]
    assert io.stderr_pieces is None
    assert not io.stderr


@pytest.mark.asyncio
async def test_interleaved_stopped_early_keeps_what_it_did_not_say():
    io = IOResult()

    async def stream():
        io.stderr_pieces.extend([b"e1", b"e2"])
        yield b"o1"

    pairs = interleaved(stream(), io)
    assert await anext(pairs) == (Channel.STDERR, b"e1")
    await pairs.aclose()
    assert io.stderr == b"e2"
    assert io.stderr_pieces is None
