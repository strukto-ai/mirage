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

import time
from collections.abc import Awaitable, Callable, Hashable
from typing import Generic, TypeVar

from mirage.cache.index.constants import LISTING_TRUST_WINDOW
from mirage.cache.index.scope import sole_command_started
from mirage.context.session_context import current_caller
from mirage.types import ReadPolicy, ReadSpec

K = TypeVar("K", bound=Hashable)
V = TypeVar("V")


class ResponseCache(Generic[K, V]):
    """Answers a client keeps of its own service, under its mount's read
    policy.

    A store's search results and a database's names never pass the
    dispatcher's cache stage, so the stage can neither bound nor drop
    them. They are kept here instead, where the mount reaches them:
    ``govern`` keeps an answer no longer than the mount's read policy lets
    it serve one unchecked, which is not at all under ``fresh`` (an answer
    carries no token to check) and within the bound under ``bounded``; and
    the mount clears them with its own caches after a write that went past
    the dispatcher (``Accessor.forget``).

    Args:
        ttl (float | None): seconds an answer is kept, before any mount
            governs it; None keeps it until cleared, 0 keeps nothing.
    """

    def __init__(self, ttl: float | None = None) -> None:
        self._ttl = ttl
        self._answers: dict[K, tuple[float | None, V]] = {}
        self._generation = 0

    def govern(self, read: ReadSpec) -> None:
        """Keep answers no longer than a mount's read policy allows. A
        client governed by several mounts (other workspaces, CLI
        installs) keeps the strictest.

        Args:
            read (ReadSpec): the mount's read policy.
        """
        bound = 0 if read.policy is ReadPolicy.FRESH else read.ttl
        if self._ttl is None or bound < self._ttl:
            self._ttl = bound
            # Kept under the looser bound, an answer would outlive this one.
            self.clear()

    async def get(self, key: K, fetch: Callable[[], Awaitable[V]]) -> V:
        """The kept answer for ``key``, else ``fetch``'s, kept.

        An answer is kept for the bound from when it arrives, as the file
        cache keeps a read from when it lands, so a fetch slower than the
        bound is not expired as it arrives.

        Args:
            key (K): the question.
            fetch (Callable[[], Awaitable[V]]): asks the service.
        """
        if self._ttl is not None and self._ttl <= 0:
            return await fetch()
        kept = self._kept(key)
        if kept is not None:
            return kept[1]
        generation = self._generation
        value = await fetch()
        # A clear while the service answered may be for the very write
        # this answer predates, so it is handed back but not kept.
        if generation == self._generation:
            self._keep(key, value)
        return value

    def _kept(self, key: K) -> tuple[float | None, V] | None:
        kept = self._answers.get(key)
        if kept is not None and (
            kept[0] is None or time.monotonic() < kept[0]
        ):
            return kept
        return None

    def _keep(self, key: K, value: V) -> None:
        expires = None if self._ttl is None else time.monotonic() + self._ttl
        self._answers[key] = (expires, value)

    def clear(self) -> None:
        """Drop every kept answer, and any answer still on its way."""
        self._generation += 1
        self._answers.clear()


_MAX_FILES = 64
_MAX_BYTES = 64 * 1024


class ListingBodies(ResponseCache[str, bytes]):
    """Small files already rendered to size a listing, for one command.

    Register with the accessor so a fresh mount keeps nothing and a
    write drops pending fills as well as previously rendered files.
    """

    def __init__(self) -> None:
        super().__init__(LISTING_TRUST_WINDOW)
        self._started: int | None = None
        self._size = 0

    def clear(self) -> None:
        super().clear()
        self._size = 0

    def collector(self) -> Callable[[str, bytes], None]:
        """Capture the generation before fetching a listing."""
        started = sole_command_started()
        if started is None or self._ttl == 0:
            return lambda key, body: None
        if self._started != started:
            self.clear()
            self._started = started
        generation = self._generation

        def keep(key: str, body: bytes) -> None:
            if generation != self._generation:
                return
            old = self._answers.pop(key, None)
            if old is not None:
                self._size -= len(old[1])
            if (
                len(self._answers) < _MAX_FILES
                and self._size + len(body) <= _MAX_BYTES
            ):
                self._keep(key, body)
                self._size += len(body)

        return keep

    def has(self, key: str) -> bool:
        """Check membership without attributing bytes to a read.

        Args:
            key (str): the file's identity within this mount.
        """
        started = sole_command_started()
        return (
            started is not None
            and self._started == started
            and self._kept(key) is not None
        )

    def find(self, key: str) -> bytes | None:
        """Read a body from this command's listing, if still trusted.

        Args:
            key (str): The file's identity within this mount.
        """
        started = sole_command_started()
        read = current_caller().listing_read
        if (
            started is None
            or self._started != started
            or (read is not None and read.direct)
        ):
            return None
        kept = self._kept(key)
        if kept is None:
            return None
        if read is not None:
            read.reused = True
        return kept[1]
