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
import sys
from typing import Any
from weakref import WeakKeyDictionary

YIELD_SWITCHES = 2
YIELD_CALLS = 4096

# How many callers on each loop wait for what they started to run first,
# and the runs every budget on it has made since the first of them began to
# wait.
_first_runs: "WeakKeyDictionary[asyncio.AbstractEventLoop, int]" = (
    WeakKeyDictionary()
)
_first_run_calls: "WeakKeyDictionary[asyncio.AbstractEventLoop, int]" = (
    WeakKeyDictionary()
)


async def turn() -> None:
    """Take one turn of the loop.

    A positive delay lets due timers run before the task resumes, and
    every callback ready by then, those the callbacks schedule included,
    runs first.
    """
    await asyncio.sleep(0.000001)


async def run_first() -> None:
    """Let what the caller just started run first, for one slice at most.

    A forked child runs before its parent goes on, up to its first wait.
    The caller takes one turn of the loop, one that waits for no timer,
    so a loop that keeps virtual time takes it too. Until it is back
    every budget on that loop yields on one shared count, after
    ``YIELD_CALLS`` runs between them, and never for time: a yield for
    time would hand the turn back to the caller as soon as a slow host
    or another line had used the interval up, and a bound of each
    budget's own would let work spread over many of them, a pipeline's
    or a loop's, keep the caller waiting to its end. A started job runs
    first so (``handle_background``): its redirect lands before what
    its line runs next, the next line included, reads the file.
    """
    loop = asyncio.get_running_loop()
    _first_runs[loop] = _first_runs.get(loop, 0) + 1
    try:
        await asyncio.sleep(0)
    finally:
        left = _first_runs[loop] - 1
        if left:
            _first_runs[loop] = left
        else:
            del _first_runs[loop]
            _first_run_calls.pop(loop, None)


class YieldBudget:
    """A per-consumer time budget; small reads do not schedule a timer.

    A busy consumer yields every ``YIELD_SWITCHES`` GIL switch intervals
    (10 ms under Python's default 5 ms, 2 ms under the daemon's 1 ms),
    or after ``YIELD_CALLS`` runs, whichever comes first.
    Each yield runs the loop's selector, which lets go of the GIL and
    takes it straight back, and a thread waiting on the GIL forces a
    switch only after a whole switch interval with no release: a loop
    that yields more often keeps every other thread (the server's HTTP
    loop, other workspaces) from the GIL. A line in another session of
    the workspace waits a few yields, so a shorter switch interval is
    what makes it answer sooner. The TypeScript twin has no GIL and
    keeps a fixed interval.

    The interval is measured on the running loop's clock, the one its
    yield waits on, and starts at the first ``run``. A loop that keeps
    virtual time holds that clock still while a task computes, so there
    the call bound is what lets a busy line be cancelled, and both
    bounds fall at the same points on every run, whatever the host's
    speed. On the system clock a run is rarely cheap enough for the
    call bound to come first. While something started runs first
    (``run_first``) budgets share one call bound and none yields for
    time.
    """

    def __init__(self) -> None:
        self._interval = YIELD_SWITCHES * sys.getswitchinterval()
        self._next_yield: float | None = None
        self._calls = 0

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        self._calls += 1
        next_yield = self._next_yield
        if next_yield is None:
            self._next_yield = loop.time() + self._interval
        if loop in _first_runs:
            calls = _first_run_calls[loop] = _first_run_calls.get(loop, 0) + 1
            if calls < YIELD_CALLS:
                return
        elif next_yield is None or (
            loop.time() < next_yield and self._calls < YIELD_CALLS
        ):
            return
        await turn()
        self._calls = 0
        self._next_yield = loop.time() + self._interval


_TASK_BUDGETS: "WeakKeyDictionary[asyncio.Task[Any], YieldBudget]" = (
    WeakKeyDictionary()
)


async def task_turn() -> None:
    """Spend the running task's budget, yielding once it is due.

    Every dispatcher op spends it: a walk the index answers awaits
    coroutines that never suspend, and a task that never suspends meets
    no cancellation or ``asyncio.timeout``. A command runs as one task
    (each pipeline stage as its own), so the budget is the command's, as
    the TypeScript guard keeps one per command.
    """
    task = asyncio.current_task()
    if task is None:
        return
    budget = _TASK_BUDGETS.get(task)
    if budget is None:
        budget = _TASK_BUDGETS[task] = YieldBudget()
    await budget.run()
