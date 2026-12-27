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
FIRST_CALLS = 16

# How many callers on each loop wait for what they started to run first.
_first_runs: "WeakKeyDictionary[asyncio.AbstractEventLoop, int]" = (
    WeakKeyDictionary()
)

# How many turns each loop has taken, whichever caller took them.
_turns_taken: "WeakKeyDictionary[asyncio.AbstractEventLoop, int]" = (
    WeakKeyDictionary()
)


async def turn() -> None:
    """Take one turn of the loop: a positive delay lets due timers run
    before the task resumes.
    """
    await asyncio.sleep(0.000001)
    loop = asyncio.get_running_loop()
    _turns_taken[loop] = _turns_taken.get(loop, 0) + 1


async def run_first() -> None:
    """Let what the caller just started run first, for one slice at most.

    A forked child runs before its parent goes on, up to its first wait.
    The caller takes one turn of the loop, one that waits for no timer,
    so a loop that keeps virtual time takes it too. Until it is back a
    budget's first ``FIRST_CALLS`` runs on that loop do not yield: a
    yield for time would hand the turn back to the caller as soon as a
    slow host or another line had used the interval up. Work that goes
    on past them yields as ever. The bound is each budget's own, as
    short work spends a few runs of many budgets and long work many runs
    of one. A started job runs first so (``handle_background``): its
    redirect lands before what its line runs next, the next line
    included, reads the file.
    """
    loop = asyncio.get_running_loop()
    _first_runs[loop] = _first_runs.get(loop, 0) + 1
    try:
        await asyncio.sleep(0)
    finally:
        _first_runs[loop] -= 1


def let_run_first() -> None:
    """Let what the caller starts now run first (``run_first``), for a
    caller that goes on itself: a few passes of the loop, as a task takes
    one to start, and so does one it starts in turn."""
    loop = asyncio.get_running_loop()
    _first_runs[loop] = _first_runs.get(loop, 0) + 1

    def over(passes: int) -> None:
        if passes:
            loop.call_soon(over, passes - 1)
        else:
            _first_runs[loop] -= 1

    over(3)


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
    call bound to come first. A turn any caller takes on the loop gives
    timers and I/O their chance for every consumer, so each budget starts
    over at its next run after one: the stages of a pipe run in
    alternation, and on a clock that stands still while a task computes
    and jumps at each turn, as a Worker's does, each would otherwise find
    the interval spent at every run. While something started runs first
    (``run_first``) a budget's first runs do not yield.
    """

    def __init__(self) -> None:
        self._interval = YIELD_SWITCHES * sys.getswitchinterval()
        self._next_yield: float | None = None
        self._calls = 0
        self._turns_taken = 0

    async def run(self) -> None:
        loop = asyncio.get_running_loop()
        turns = _turns_taken.get(loop, 0)
        if self._next_yield is None or self._turns_taken != turns:
            self._turns_taken = turns
            self._calls = 1
            self._next_yield = loop.time() + self._interval
            return
        self._calls += 1
        if self._calls <= FIRST_CALLS and _first_runs.get(loop):
            return
        if loop.time() < self._next_yield and self._calls < YIELD_CALLS:
            return
        await turn()
        self._turns_taken = _turns_taken.get(loop, 0)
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
