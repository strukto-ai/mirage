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

from collections import deque
from collections.abc import Callable, Iterable, Mapping
from contextvars import ContextVar

from mirage.utils.clock import Clock
from mirage.utils.key_prefix import under_path

# The machine whose served mount makes the file ops running now, None for
# any other caller: that machine's kernel already holds what its own
# requests changed.
SERVED_BY: ContextVar[str | None] = ContextVar("served_by", default=None)

EXPIRED_PATHS = 128
EXPIRED_PATH_BYTES = 64 * 1024


def overlaps(path: str, prefix: str) -> bool:
    """Whether a change at ``path`` reaches what is under ``prefix``: it
    is the prefix, under it, or above it.

    Args:
        path (str): the changed path.
        prefix (str): the served prefix.
    """
    a, b = path.rstrip("/"), prefix.rstrip("/")
    return a == b or b.startswith(a + "/") or a.startswith(b + "/")


def _shared_dir(a: str, b: str) -> str:
    """The deepest directory at or above both paths, "" when only the
    root is shared.

    Args:
        a (str): a path without a trailing slash.
        b (str): another path without a trailing slash.
    """
    shared: list[str] = []
    for left, right in zip(a.split("/"), b.split("/"), strict=False):
        if left != right:
            break
        shared.append(left)
    return "/".join(shared)


class RecentChanges:
    """The file changes of the last ``window`` seconds, each with the
    machine whose served mount made it, so a machine whose kernel keeps
    what its mounts answered that long starts a program only once nothing
    another made there may still be held. Each change is numbered as it
    is noted, so a reader that took ``count`` before reading files asks
    ``reached_since`` whether one has reached them since. A bounded
    path history keeps older changes for readers beyond that window.
    Every retained change predates all changes still in the window.

    Args:
        clock (Clock): the workspace's clock.
        window (float): how long a machine's kernel keeps an answer.
    """

    def __init__(self, clock: Clock, window: float) -> None:
        self._clock = clock
        self._window = window
        self._changes: deque[tuple[float, str | None, str, int, bool]] = (
            deque()
        )
        self._watchers: set[Callable[[str, str | None], None]] = set()
        self._count = 0
        self._expired: dict[str, tuple[int, int]] = {}
        self._expired_bytes = 0
        self._forgotten = 0

    @property
    def count(self) -> int:
        """How many changes have been noted so far."""
        return self._count

    def note(self, path: str, dropped: bool = False) -> None:
        """Record a change at ``path``, made by ``SERVED_BY``'s machine.

        Args:
            path (str): the virtual path changed; ``/`` for every mount.
            dropped (bool): the host dropped its caches there and names no
                change: a machine lets go of what it holds, and a reader
                keeps what it has asked for.
        """
        now = self._clock.monotonic()
        self._expire(now)
        by = SERVED_BY.get()
        if not dropped:
            self._count += 1
        self._changes.append((now, by, path, self._count, dropped))
        for watcher in list(self._watchers):
            watcher(path, by)

    def reached_since(
        self, count: int, paths: Iterable[str], above: bool = False
    ) -> bool:
        """Whether a change noted after the first ``count`` reached one of
        ``paths``: it is the path, a directory above it or a file below
        it. A host's own drop is no change. Expired changes keep their
        newest sequence per path. Past the bound, the oldest merges into
        the deepest directory it shares with another, and one that shares
        only the root counts against every path.

        Args:
            count (int): ``count`` as the reader took it.
            paths (Iterable[str]): the virtual paths read.
            above (bool): only a change at a path or at a directory above
                it counts, one that reached all there is below it.
        """
        if self._count == count:
            return False
        self._expire(self._clock.monotonic())
        if self._forgotten > count:
            return True
        wanted = tuple(paths)

        def reached(path: str) -> bool:
            return any(
                under_path(p, path) if above else overlaps(path, p)
                for p in wanted
            )

        for _, _, path, number, dropped in reversed(self._changes):
            if number <= count:
                return False
            if not dropped and reached(path):
                return True
        return any(
            number > count and reached(path)
            for path, (number, _) in self._expired.items()
        )

    def watch(
        self, listener: Callable[[str, str | None], None]
    ) -> Callable[[], None]:
        """Hear each change as it is noted, with the machine whose served
        mount made it, so a machine that keeps answers longer than the
        window learns of every change at once.

        Args:
            listener (Callable[[str, str | None], None]): told each
                change's path and machine.

        Returns:
            Callable[[], None]: the call that stops hearing.
        """
        self._watchers.add(listener)

        def stop() -> None:
            self._watchers.discard(listener)

        return stop

    def now(self) -> float:
        """The workspace clock's monotonic reading, which ``wait_out``
        compares the start of a mount's caching with."""
        return self._clock.monotonic()

    async def wait_out(
        self, served: Mapping[str, float], machine: str
    ) -> None:
        """Wait until no change another made under a served prefix since
        its mount began keeping answers is younger than the window, so
        ``machine``'s kernel holds none.

        Args:
            served (Mapping[str, float]): each prefix served into the
                machine, with when its mount began (``now``).
            machine (str): the machine, whose own changes do not count.
        """
        now = self._clock.monotonic()
        self._expire(now)
        last = max(
            (
                at
                for at, by, path, _, _ in self._changes
                if by != machine
                and any(
                    at >= since and overlaps(path, prefix)
                    for prefix, since in served.items()
                )
            ),
            default=None,
        )
        if last is not None:
            await self._clock.sleep(last + self._window - now)

    def _expire(self, now: float) -> None:
        while self._changes and self._changes[0][0] <= now - self._window:
            _, _, path, number, dropped = self._changes.popleft()
            if not dropped:
                self._retain_expired(path.rstrip("/"), number)

    def _retain_expired(self, path: str, number: int) -> None:
        if not path or len(path) > EXPIRED_PATH_BYTES:
            self._forgotten = max(self._forgotten, number)
            return
        size = len(path.encode("utf-8", "surrogatepass"))
        if size > EXPIRED_PATH_BYTES:
            self._forgotten = max(self._forgotten, number)
            return
        self._keep_expired(path, number, size)
        while (
            len(self._expired) > EXPIRED_PATHS
            or self._expired_bytes > EXPIRED_PATH_BYTES
        ):
            self._fold_oldest()

    def _keep_expired(self, path: str, number: int, size: int) -> None:
        previous = self._expired.pop(path, None)
        if previous is not None:
            self._expired_bytes -= previous[1]
            number = max(number, previous[0])
        self._expired[path] = (number, size)
        self._expired_bytes += size

    def _fold_oldest(self) -> None:
        """Merge the oldest retained path with the one it shares the
        deepest directory with, into that directory, which a later change
        under either still reaches; one that shares only the root is
        forgotten."""
        oldest = next(iter(self._expired))
        number, size = self._expired.pop(oldest)
        self._expired_bytes -= size
        partner, shared = None, ""
        for other in self._expired:
            common = _shared_dir(oldest, other)
            if len(common) > len(shared):
                partner, shared = other, common
        if partner is None:
            self._forgotten = max(self._forgotten, number)
            return
        merged, merged_size = self._expired.pop(partner)
        self._expired_bytes -= merged_size
        self._keep_expired(
            shared,
            max(number, merged),
            len(shared.encode("utf-8", "surrogatepass")),
        )
