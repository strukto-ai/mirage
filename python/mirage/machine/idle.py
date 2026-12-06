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
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager


class MachineIdle:
    """Whether Mirage has work on a machine, or none.

    The work is what Mirage has under way there: programs' runs, its own
    lines and stops, but not the pipe that serves the workspace. The first
    piece to start tells the provider the machine is busy, and the last to
    end that it is idle: a provider whose machine pauses itself when idle
    keeps it up from the one and lets it pause from the other.

    Args:
        became_busy (Callable[[], Awaitable[None]]): told as work starts
            while the machine had none; every piece of that work waits
            for it, not only the one that started it.
        became_idle (Callable[[], None]): told as the last of the work
            ends.
    """

    def __init__(
        self,
        became_busy: Callable[[], Awaitable[None]],
        became_idle: Callable[[], None],
    ) -> None:
        self._became_busy = became_busy
        self._became_idle = became_idle
        self._working = 0
        self._waking: asyncio.Event | None = None

    @property
    def working(self) -> bool:
        """Whether Mirage has work under way on the machine."""
        return self._working > 0

    @asynccontextmanager
    async def at_work(self) -> AsyncIterator[None]:
        """Count what runs inside as Mirage's work on the machine."""
        self._working += 1
        try:
            if self._working == 1:
                waking = self._waking = asyncio.Event()
                try:
                    await self._became_busy()
                finally:
                    waking.set()
            elif self._waking is not None:
                await self._waking.wait()
            yield
        finally:
            self._working -= 1
            if self._working == 0:
                self._waking = None
                self._became_idle()
