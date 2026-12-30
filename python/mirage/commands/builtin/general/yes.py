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
from collections.abc import AsyncIterator

from mirage.commands.registry import command
from mirage.commands.spec import SPECS
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.io.types import ByteSource, IOResult
from mirage.io.yield_budget import task_turn
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec

BLOCK_SIZE = 64 * 1024


async def _repeated(block: bytes) -> AsyncIterator[bytes]:
    while True:
        yield block
        await task_turn()


@command("yes", vfs=None, spec=SPECS["yes"])
async def yes(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    """Print the operands, or ``y``, until the reader stops reading."""
    line = encode_text(" ".join(texts) + "\n") if texts else b"y\n"
    return _repeated(line * (BLOCK_SIZE // len(line) + 1)), IOResult()
