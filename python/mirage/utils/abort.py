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
from collections.abc import Awaitable, Callable, Coroutine
from typing import Any, TypeVar

from mirage.concurrency.limiter import FirstDone, owned_task

logger = logging.getLogger(__name__)


class MirageAbortError(RuntimeError):
    def __init__(self) -> None:
        super().__init__("execute aborted")


async def sleep(
    seconds: float,
    cancel: asyncio.Event | None = None,
) -> None:
    await run_cancellable(asyncio.sleep(seconds), cancel)


_T = TypeVar("_T")

# How long a cancelled line's epilogue gets before it is cancelled too;
# the twin of TypeScript's ABORT_JOIN_MS.
ABORT_JOIN_SECONDS = 0.25

# How often a join that both cancels failed to end is reported.
ABORT_STALL_WARN_SECONDS = 5.0


async def run_abort_cleanup(work: Awaitable[_T], seconds: float) -> _T:
    """Bound cleanup on the event loop that delivers line cancellation.

    A workspace clock can advance when asked to sleep. Cleanup must get
    the same grace as the line's cancellation path while I/O settles.

    Args:
        work (Awaitable[_T]): cleanup owned by the caller.
        seconds (float): grace before cancelling the cleanup.
    """
    async with asyncio.timeout(seconds):
        return await work


async def _cancel_and_join(
    task: "asyncio.Task[Any]", grace: float = ABORT_JOIN_SECONDS
) -> None:
    """Cancel ``task``, give its epilogue the grace, then join it.

    The first cancel lands on the await the body is in; the line's
    ``finally`` gets the grace to flush and record before a second one
    lands on it. A body that swallows both cannot be forced
    to finish, so the join stays unbounded and says so: every
    ``ABORT_STALL_WARN_SECONDS`` it names the wait. Cancelled itself
    meanwhile, it cuts the grace short, so what it joins never outlives
    it.

    Args:
        task (asyncio.Task): the running line to cancel and join.
        grace (float): seconds between the two cancels.
    """
    task.cancel()
    try:
        done, _ = await asyncio.wait({task}, timeout=grace)
    except asyncio.CancelledError:
        task.cancel()
        await asyncio.wait({task})
        raise
    if not done:
        task.cancel()
        started = asyncio.get_running_loop().time()
        while not done:
            done, _ = await asyncio.wait(
                {task}, timeout=ABORT_STALL_WARN_SECONDS
            )
            if not done:
                logger.warning(
                    "line still running %.1fs after cancel; a handler or "
                    "store is not letting CancelledError propagate",
                    asyncio.get_running_loop().time() - started,
                )
    await asyncio.gather(task, return_exceptions=True)


async def run_cancellable(
    coro: Coroutine[Any, Any, _T],
    cancel: asyncio.Event | None,
    stop: asyncio.Event | None = None,
    grace: Callable[[], float] | None = None,
) -> _T:
    """Run ``coro`` as a task the caller's event can cancel, and join it.

    The task is the cancellation seam: a cancelled asyncio task unwinds
    at its next await, whatever it was awaiting, so every await inside
    ``coro`` observes the event without being handed it. The task is
    joined before the abort is reported, so nothing of the line is
    still running when the caller hears back.

    The event is the caller's alone; nothing in the line sets it. So an
    event found set here is always the caller's abort, and it wins even
    over a task that finished in the same tick, the recheck TypeScript
    makes after the last await of ``executeLine``.

    The cancel is delivered once, at the await the body is in. The
    line's ``finally`` then flushes the session and records the line,
    fresh awaits a store that has gone away can hold forever. So the
    epilogue gets ``ABORT_JOIN_SECONDS``, the grace TypeScript gives a
    cancelled tree, and is cancelled too when it outlives it; the join
    still completes, and the caller is released.

    A caller cancelled from outside, by ``asyncio.wait_for``, a request
    timeout or a task group, gets that same grace: the abort arriving
    here rather than on the event changes nothing about how the line is
    wound down.

    The contract for a handler or store author is that
    ``CancelledError`` must propagate. A body that swallows both
    deliveries cannot be forced to finish, and it holds ``shell``
    until it returns, exactly as it holds ``asyncio.wait_for``, a
    ``TaskGroup`` and ``asyncio.run``'s shutdown. The wait is not
    silent: it is logged as a warning every
    ``ABORT_STALL_WARN_SECONDS`` until the task ends.

    With neither event the line runs inline, so external cancellation
    is plain asyncio: one delivery, at the await the line is in, and no
    grace for the epilogue.

    The task starts eagerly, so a line that never waits is done before
    any waiter exists and costs the loop no turn; an event already set
    refuses the line before any of it runs. The event waiters a waiting
    line needs are cancelled and left to finish on their own: each only
    waits on an event, and joining them would cost every line three more
    turns of the loop, each a slice of whatever else is running on it. A
    line that failed as its caller was cancelled has its error read and
    logged here, since nothing else reads it.

    Args:
        coro (Coroutine): the work to run, a whole line or a subtree.
        cancel (asyncio.Event | None): the caller's abort event.
        stop (asyncio.Event | None): the workspace's own abort for this
            line (``Workspace.cancel``), honored the same way.
        grace (Callable[[], float] | None): asked, once a caller is
            cancelled from outside, how long the epilogue gets; None for
            the abort's own grace.
    """
    events = [e for e in (cancel, stop) if e is not None]
    if not events:
        return await coro
    if any(e.is_set() for e in events):
        coro.close()
        raise MirageAbortError()
    task = owned_task(coro)
    waiters = (
        [] if task.done() else [asyncio.create_task(e.wait()) for e in events]
    )
    try:
        if waiters:
            await FirstDone([task, *waiters])
        if any(e.is_set() for e in events):
            await _cancel_and_join(task)
            raise MirageAbortError()
        return await task
    finally:
        for waiter in waiters:
            waiter.cancel()
        if not task.done():
            await _cancel_and_join(
                task, ABORT_JOIN_SECONDS if grace is None else grace()
            )
        elif not task.cancelled() and task.exception() is not None:
            logger.debug("line ended in an error", exc_info=task.exception())
