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
import logging
from collections.abc import Awaitable, Callable
from math import ceil
from time import monotonic

from mirage.execution.types import MachineName
from mirage.machine.e2b.constants import (
    BUSY_REFRESH_SECONDS,
    BUSY_TIMEOUT_SECONDS,
    IDLE_MARGIN_SECONDS,
)

logger = logging.getLogger(__name__)


class SandboxTimeout:
    """The E2B timeout of a sandbox Mirage started, which says when it
    pauses.

    While Mirage has work there the timeout is ``BUSY_TIMEOUT_SECONDS``,
    pushed out again every ``BUSY_REFRESH_SECONDS``; once the work ends it
    is ``idle`` seconds, after which E2B pauses the sandbox itself, and
    the next work resumes it.

    Args:
        machine (MachineName): the sandbox's machine, named in the log.
        idle (float): seconds the sandbox stays up once Mirage's work
            there ends.
        sandbox (Callable[[], str | None]): the id of the sandbox Mirage
            started; None before it starts one.
        send (Callable[[str, int], Awaitable[None]]): sets a sandbox's E2B
            timeout, in seconds from now.
    """

    def __init__(
        self,
        machine: MachineName,
        idle: float,
        sandbox: Callable[[], str | None],
        send: Callable[[str, int], Awaitable[None]],
    ) -> None:
        self._machine = machine
        self._idle = idle
        self._sandbox = sandbox
        self._send = send
        # When Mirage's last work here ended, monotonic; None while it has
        # work or had none.
        self._idle_at: float | None = None
        # Whether work came while the idle timeout ran, its busy timeout not
        # landed yet: the sandbox may have paused first.
        self._landing = False
        # Pushes the busy timeout out again while Mirage's work here lasts.
        self._refresher: asyncio.Task[None] | None = None
        # The timeout, in seconds, still to send E2B, and the sending under
        # way.
        self._wanted: float | None = None
        self._pushing: asyncio.Task[None] | None = None
        # Whether the last timeout sent failed to arrive.
        self._missed = False
        # Whether work that came out of idle found its busy timeout missed:
        # the sandbox may have paused first, so the next connect reaches it
        # anew.
        self._asleep = False

    async def became_busy(self) -> None:
        """Keep the sandbox up while Mirage has work there: its timeout
        goes to ``BUSY_TIMEOUT_SECONDS``, pushed out again every
        ``BUSY_REFRESH_SECONDS``, from before any wait here, so work that
        stops waiting leaves the rest of it kept up. One whose idle timeout
        has passed has paused, and gets its timeout as the work's connect
        resumes it (``stale``). Work that comes while the idle timeout
        runs waits for the busy one to land, or the sandbox could pause
        under it; when it misses, the sandbox may have paused first, and
        the work's connect reaches it anew."""
        if self._refresher is None:
            self._refresher = asyncio.get_running_loop().create_task(
                self._refresh()
            )
        if self.lapsed():
            return
        waking = self._idle_at is not None
        self._idle_at = None
        self.push(BUSY_TIMEOUT_SECONDS)
        if waking and self._pushing is not None:
            self._landing = True
            try:
                await asyncio.shield(self._pushing)
            finally:
                self._landing = False
            if self._missed:
                self._asleep = True

    def became_idle(self) -> None:
        """Let the sandbox pause itself ``idle`` seconds after Mirage's
        work there ends."""
        self._idle_at = monotonic()
        self.stop_refresher()
        self.push(self._idle)

    def stale(self) -> bool:
        """Whether the sandbox has paused since its last work, its idle
        timeout passed or its busy one missed: the next connect resumes
        it. It is told once."""
        if not self._asleep and not self.lapsed():
            return False
        self._asleep = False
        self._idle_at = None
        return True

    def sleeps(self) -> bool:
        """Whether the sandbox is paused, or may be, for no work of
        Mirage's."""
        return self._idle_at is not None or self._landing or self._asleep

    def lapsed(self) -> bool:
        """Whether the idle timeout has passed since Mirage's last work
        ended."""
        return (
            self._idle_at is not None
            and monotonic() - self._idle_at >= self._idle - IDLE_MARGIN_SECONDS
        )

    async def landed(self) -> None:
        """Wait out a timeout still on its way to E2B, so that what is set
        next is the last to apply: a connect sets the sandbox's timeout,
        and an idle one landing after it would replace it."""
        if self._pushing is not None:
            await asyncio.shield(self._pushing)

    def stop_refresher(self) -> None:
        """Push the busy timeout out no more."""
        if self._refresher is None:
            return
        self._refresher.cancel()
        self._refresher = None

    def push(self, seconds: float) -> None:
        """Set the started sandbox's E2B timeout to ``seconds`` from now,
        without holding the work up. The timeouts go out one at a time,
        the newest asked replacing any not yet sent; a sandbox not started
        yet gets its timeout as it starts, and one that fails to arrive
        leaves the sandbox on the timeout it had.

        Args:
            seconds (float): the timeout from now.
        """
        if self._sandbox() is None:
            return
        self._wanted = seconds
        if self._pushing is None:
            self._pushing = asyncio.get_running_loop().create_task(
                self._send_timeouts()
            )

    async def _refresh(self) -> None:
        while True:
            await asyncio.sleep(BUSY_REFRESH_SECONDS)
            self.push(BUSY_TIMEOUT_SECONDS)

    async def _send_timeouts(self) -> None:
        try:
            while self._wanted is not None:
                seconds, self._wanted = self._wanted, None
                sandbox_id = self._sandbox()
                if sandbox_id is None:
                    continue
                try:
                    await self._send(sandbox_id, ceil(seconds))
                    self._missed = False
                except Exception:
                    self._missed = True
                    logger.debug(
                        "%s: timeout not set", self._machine, exc_info=True
                    )
        finally:
            self._pushing = None
