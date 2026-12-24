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
from collections import deque
from collections.abc import AsyncGenerator, AsyncIterator, Callable
from dataclasses import dataclass

from mirage.io.stream import close_quietly
from mirage.io.yield_budget import run_first
from mirage.types import FileStat, PathSpec

# How many files a walk names ahead of the one being read: a batch, and the
# half of one still being read when the next goes. And how many it may pass in
# finding them: a file a search has answered for needs no read.
NAMED_AHEAD = 96
PASSED_AHEAD = 4 * NAMED_AHEAD


@dataclass(frozen=True, slots=True)
class NextReads:
    """What a walk may do with the files it has yet to read.

    Args:
        open (Callable[[], bool]): whether the command still wants files read
            ahead.
        name (Callable[[PathSpec, FileStat | None], bool]): name a file the
            walk reads next. False when it is not read ahead: the search has
            its bytes, or its answer.
        reached (Callable[[], None]): the command is at the next of the files
            named, and past the one before.
        room (Callable[[], bool]): whether the walk may go on: not past a
            file that a limit may stop it at.
    """

    open: Callable[[], bool]
    name: Callable[[PathSpec, FileStat | None], bool]
    reached: Callable[[], None]
    room: Callable[[], bool]


@dataclass(frozen=True, slots=True)
class _Held[T]:
    item: T
    said: Callable[[], None]
    reads: bool
    named: bool


async def look_ahead[T](
    walk: AsyncIterator[T],
    ahead: NextReads | None,
    file: Callable[[T], tuple[PathSpec, FileStat | None] | None],
    said: Callable[[], Callable[[], None]],
) -> AsyncGenerator[T, None]:
    """What a walk finds, in its order, with the next files it reads named
    before the command reaches them, so they are read together.

    The walk alone decides which files those are. Whatever it says on the way
    waits for the item it came before. A walk that waits for a listing goes on
    while the command reads what it has found.

    However the walk ends, the command hears of it once, after what the walk
    found before. When the command ends first, the walk asks for nothing more,
    the call it waits for is cancelled where the store supports it, and
    nothing outlives the command. A call the store makes in a thread is not
    waited for.

    Args:
        walk (AsyncIterator[T]): what the command searches, in order; closed
            with this.
        ahead (NextReads | None): where the files are named; None hands each
            item straight on.
        file (Callable): the file an item reads whole, None for one that
            reads none.
        said (Callable): takes what the walk has said since it was last
            asked, to be said when the command gets there.
    """
    held: deque[_Held[T]] = deque()
    named = 0
    reached = False
    failure: BaseException | None = None
    filling: asyncio.Task[None] | None = None
    arrived = asyncio.Event()

    async def pull() -> None:
        nonlocal named, reached, failure
        try:
            item = await anext(walk)
            read = None if ahead is None else file(item)
            is_named = (
                ahead is not None and read is not None and ahead.name(*read)
            )
        except StopAsyncIteration:
            reached = True
            return
        except Exception as exc:
            # The command reads what the walk found before it failed first.
            reached, failure = True, exc
            return
        named += is_named
        held.append(_Held(item, said(), read is not None, is_named))

    def goes_on() -> bool:
        return (
            not reached
            and named < NAMED_AHEAD
            and len(held) < PASSED_AHEAD
            and ahead is not None
            and ahead.open()
            and ahead.room()
        )

    async def fill() -> None:
        nonlocal reached, failure
        try:
            while goes_on():
                await pull()
                arrived.set()
        except BaseException as exc:
            # Nothing else awaits this task: a store's client that cancels
            # itself, or a panic in native code, ends the command too.
            reached, failure = True, exc
            if isinstance(exc, (KeyboardInterrupt, SystemExit)):
                raise
        finally:
            arrived.set()

    try:
        while True:
            if filling is None or filling.done():
                if goes_on():
                    filling = asyncio.create_task(fill())
                    await run_first()
                elif not held and not reached:
                    await pull()
            if not held and filling is not None and not filling.done():
                arrived.clear()
                await arrived.wait()
            if not held:
                if reached:
                    break
                continue
            found = held.popleft()
            named -= found.named
            if ahead is not None and found.reads:
                ahead.reached()
            found.said()
            yield found.item
        said()()
        if failure is not None:
            raise failure
    finally:
        if filling is not None and not filling.done():
            filling.cancel()
            await asyncio.wait([filling])
        await close_quietly(walk)
