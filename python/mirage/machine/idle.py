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
from collections.abc import AsyncIterator, Callable, Coroutine
from contextlib import asynccontextmanager
from typing import Any


class MachineIdle:
    """Whether Mirage has work on a machine, or none.

    The work is what Mirage has under way there: programs' runs, its own
    lines and stops, but not the pipe that serves the workspace. The first
    piece to start tells the provider the machine is busy, and the last to
    end that it is idle: a provider whose machine pauses itself when idle
    keeps it up from the one and lets it pause from the other.

    Args:
        became_busy (Callable[[], Coroutine[Any, Any, None]]): told as
            work starts while the machine had none; every piece of that
            work waits for it, not only the one that started it.
        became_idle (Callable[[], None]): told as the last of the work
            ends.
    """

    def __init__(
        self,
        became_busy: Callable[[], Coroutine[Any, Any, None]],
        became_idle: Callable[[], None],
    ) -> None:
        self._became_busy = became_busy
        self._became_idle = became_idle
        self._working = 0
        # The provider's ``became_busy`` for the work under way, run apart
        # from the piece that started it; None once idle is told.
        self._waking: asyncio.Task[None] | None = None

    @property
    def working(self) -> bool:
        """Whether Mirage has work under way on the machine."""
        return self._working > 0

    @asynccontextmanager
    async def at_work(self) -> AsyncIterator[None]:
        """Count what runs inside as Mirage's work on the machine. A
        piece that stops waiting for the provider to be told the machine
        is busy leaves the telling under way and the other pieces waiting
        for it. Idle is told only once that telling has ended, and work
        that comes before then waits for the same telling, so the
        provider is never told both at once."""
        self._working += 1
        try:
            if self._waking is None:
                # Eager, so work the provider has nothing to wait for
                # starts where it stands.
                self._waking = asyncio.Task(
                    self._became_busy(),
                    loop=asyncio.get_running_loop(),
                    eager_start=True,
                )
            await asyncio.shield(self._waking)
            yield
        finally:
            self._working -= 1
            if self._working == 0:
                waking = self._waking
                if waking is None or waking.done():
                    self._rested(waking)
                else:
                    waking.add_done_callback(self._rested)

    def _rested(self, waking: asyncio.Task[None] | None) -> None:
        """Tell the provider the machine is idle, unless work came back
        since its last piece ended.

        Args:
            waking (asyncio.Task[None] | None): the telling that the
                machine is busy, which has ended.
        """
        if self._working == 0 and self._waking is waking:
            self._waking = None
            self._became_idle()
