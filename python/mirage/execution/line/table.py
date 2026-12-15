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
from collections.abc import Callable
from threading import RLock

from mirage.execution.constants import HISTORY_MAX_RECORDS, HISTORY_SECONDS
from mirage.execution.line.handle import LineHandle
from mirage.execution.line.types import Line
from mirage.execution.types import LineId
from mirage.utils.clock import Clock, SystemClock


class LineTable:
    """The lines a workspace's sessions read, each from its reading on:
    the ones running, and the newest ended ones, ``HISTORY_MAX_RECORDS``
    of them for ``HISTORY_SECONDS`` at most.

    Only a line its session's shell reads is one; what a line evaluates
    in turn (``$( )``, ``eval``, ``source``) runs within it.
    """

    def __init__(
        self,
        clock: Clock | None = None,
        note: Callable[[Line], None] | None = None,
    ) -> None:
        """Args:
        clock (Clock | None): the workspace clock ended lines age on;
            None is the system clock.
        note (Callable[[Line], None] | None): told each line's record
            as it is read and each time it changes, as the workspace's
            store keeps it.
        """
        self.clock: Clock = clock if clock is not None else SystemClock()
        self._note = note
        self._records: dict[LineId, Line] = {}
        self._ended: deque[Line] = deque()
        self._lock = RLock()

    def start(self, line: LineHandle) -> None:
        """Track a line from its reading on.

        Args:
            line (LineHandle): the line.
        """
        # Take the handle lock first, as a notification does. Never call
        # the execution store under the table lock.
        with line.lock:
            current = line.record
            key = current.id
            with self._lock:
                self._prune()
                previous = self._records.get(key)
                if previous is current:
                    return
                if previous is not None and previous.ended_at is not None:
                    self._ended.remove(previous)
                self._keep(current)

            def noted(record: Line) -> None:
                nonlocal current
                with self._lock:
                    if (
                        self._records.get(key) is not current
                        or current.ended_at is not None
                    ):
                        return
                    current = record
                    self._keep(record)
                if self._note is not None:
                    self._note(record)

            line.noted = noted
            if self._note is not None:
                self._note(current)

    def _keep(self, record: Line) -> None:
        self._records[record.id] = record
        at = record.ended_at
        if at is None:
            return
        last = self._ended[-1].ended_at if self._ended else None
        # Keep read order on ties and restore time order after a clock change.
        if last is not None and (
            at < last
            or (at == last and record.id != next(reversed(self._records)))
        ):
            ended = (
                r for r in self._records.values() if r.ended_at is not None
            )
            self._ended = deque(sorted(ended, key=lambda r: r.ended_at or 0))
        else:
            self._ended.append(record)

    def get(self, line_id: LineId) -> Line | None:
        """A line's record, while the table keeps it.

        Args:
            line_id (LineId): the line.
        """
        with self._lock:
            self._prune()
            return self._records.get(line_id)

    def lines(self, session_id: str | None = None) -> list[Line]:
        """The records the table keeps, oldest first, a session's when
        one is named.

        Args:
            session_id (str | None): the session, or None for all.
        """
        with self._lock:
            self._prune()
            return [
                line
                for line in self._records.values()
                if session_id is None or line.session_id == session_id
            ]

    def _prune(self) -> None:
        cutoff = self.clock.now() - HISTORY_SECONDS
        while self._ended:
            oldest = self._ended[0]
            if (
                len(self._ended) <= HISTORY_MAX_RECORDS
                and (oldest.ended_at or 0) > cutoff
            ):
                break
            del self._records[self._ended.popleft().id]
