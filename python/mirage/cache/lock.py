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
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from functools import partial


class KeyHold:
    """One caller's hold on a ``KeyLock`` key.

    Args:
        lock (asyncio.Lock): the key's lock, acquired.
        let_go (Callable[[int], None]): counts this hold out of the key's
            holders (1) while it lets the key go, and back in (-1).
    """

    def __init__(
        self, lock: asyncio.Lock, let_go: Callable[[int], None]
    ) -> None:
        self._lock = lock
        self._let_go = let_go
        self.held = True

    @asynccontextmanager
    async def released(self) -> AsyncIterator[None]:
        """Let the key go for the body of the ``async with``, then wait
        for it again; a wait cancelled there leaves it let go."""
        self._lock.release()
        self.held = False
        self._let_go(1)
        try:
            yield
        finally:
            self._let_go(-1)
            await self._lock.acquire()
            self.held = True


class KeyLock:
    """Per-key async mutual exclusion that keeps nothing for an idle key.

    Callers on one key run one at a time; callers on different keys
    never wait on each other. A key's lock lives only while a caller
    holds or awaits it, so an owner that touches many keys over its
    life keeps no state for the ones it is done with.
    """

    def __init__(self) -> None:
        self._locks: dict[str, asyncio.Lock] = {}
        self._users: dict[str, int] = {}
        self._let_go: dict[str, int] = {}

    def _lock_for(self, key: str) -> asyncio.Lock:
        lock = self._locks.get(key)
        if lock is None:
            lock = self._locks[key] = asyncio.Lock()
        return lock

    def held(self, key: str) -> bool:
        """Whether a caller holds or awaits ``key``, so one more would
        wait; a holder that let it go (``KeyHold.released``) holds it
        no more. Mirrors TS ``KeyLock.held``.

        Args:
            key (str): what the callers contend on.
        """
        return self._users.get(key, 0) > self._let_go.get(key, 0)

    def any_held(self, matches: Callable[[str], bool]) -> bool:
        """Whether any held key matches the caller's scope.

        Args:
            matches (Callable[[str], bool]): which held keys matter.
        """
        return any(matches(key) and self.held(key) for key in self._users)

    def _count_let_go(self, key: str, change: int) -> None:
        count = self._let_go.get(key, 0) + change
        if count:
            self._let_go[key] = count
        else:
            del self._let_go[key]

    @asynccontextmanager
    async def with_lock(self, key: str) -> AsyncIterator[KeyHold]:
        """Hold `key` for the body of the ``async with``.

        Args:
            key (str): what the callers contend on.
        """
        lock = self._lock_for(key)
        self._users[key] = self._users.get(key, 0) + 1
        try:
            await lock.acquire()
            hold = KeyHold(lock, partial(self._count_let_go, key))
            try:
                yield hold
            finally:
                if hold.held:
                    lock.release()
        finally:
            self._users[key] -= 1
            if self._users[key] == 0:
                del self._users[key]
                del self._locks[key]
