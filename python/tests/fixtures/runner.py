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

import asyncio
import threading
from collections.abc import AsyncIterator, Coroutine
from contextlib import asynccontextmanager
from typing import Any, TypeVar

from mirage.policy.base import Policy
from mirage.policy.types import CommandContext, Deny

T = TypeVar("T")


class HoldPwd(Policy):
    """Hold pwd on its workspace thread while another workspace runs."""

    def __init__(self) -> None:
        self._entered = threading.Event()
        self._release = threading.Event()

    async def pre_command(self, ctx: CommandContext) -> Deny | None:
        if ctx.command == "pwd":
            self._entered.set()
            if not self._release.wait(30):
                return Deny("pwd was never released")
        return None

    @asynccontextmanager
    async def running(
        self, call: Coroutine[Any, Any, T]
    ) -> AsyncIterator[asyncio.Task[T]]:
        task = asyncio.create_task(call)
        try:
            assert await asyncio.to_thread(self._entered.wait, 30), (
                "pwd never started"
            )
            yield task
        finally:
            self._release.set()
            await task
