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
from dataclasses import dataclass
from typing import Literal

from mirage.concurrency.limiter import on_loop, owned_task, settle
from mirage.runtime.types import CodeControl
from mirage.shell.console.terminal import Terminal
from mirage.utils.abort import MirageAbortError
from mirage.utils.ids import IdSource
from mirage.workspace.agent.io_text import with_decision
from mirage.workspace.code_mode.output import CellOutput
from mirage.workspace.shell_execution import ShellExecution

logger = logging.getLogger(__name__)

_MAX_CELLS = 32
_DEFAULT_YIELD_MS = 10_000


@dataclass(frozen=True, slots=True)
class Observation:
    text: str
    is_error: bool = False
    cell_id: str | None = None


def judged_control(control: CodeControl, terminal: Terminal) -> CodeControl:
    """A program's handler on a line its ``post_execute`` policies judge: the
    agent hears from the program only what they let through.

    What the program notifies is printed with its output, a limit it met goes
    to the line's stderr, and a yield hands over no output, since none has
    been judged.

    Args:
        control (CodeControl): the cell's own handler.
        terminal (Terminal): where the line writes.
    """

    def told(
        kind: Literal["yield", "notify", "limit"], text: str
    ) -> bool | None:
        if kind == "yield":
            return control(kind, "0")
        if kind == "limit":
            terminal.put_back(b"", f"{text}\n".encode())
        return kind == "notify"

    return told


class CodeCell:
    """A running invocation with one output consumer and one transient waiter."""

    def __init__(
        self,
        cell_id: str,
        session_id: str,
        notify: Callable[[str], None] | None,
    ) -> None:
        self.session_id = session_id
        self.id = cell_id
        self.notify = notify
        self.progress: Callable[[str], None] | None = None
        self.execution: ShellExecution | None = None
        self.output = CellOutput()
        self.written = 0
        self.boundary: int | None = None
        self.ready = asyncio.Event()
        self.waiting = True
        self.terminating = False
        self.finished = False
        self.failed = False
        self.failure: Exception | None = None
        self.task: asyncio.Task[None]

    def control(self, kind: str, text: str) -> bool | None:
        if kind == "limit":
            self.output.warnings.append(text)
        elif kind == "notify":
            if self.notify is not None:
                self.notify(text)
            if self.progress is not None:
                self.progress(text)
            return self.notify is None
        elif self.waiting and self.boundary is None and not self.terminating:
            self.progress = None
            # Both interpreters report the cumulative number of bytes at the yield.
            self.boundary = max(0, self.output.size + int(text) - self.written)
            if self.output.size >= self.boundary:
                self.ready.set()
        return None

    async def drain(
        self, start: Callable[[CodeControl], Awaitable[ShellExecution]]
    ) -> None:
        try:
            self.execution = await start(self.control)
            async with self.execution as execution:
                if self.terminating:
                    execution.cancel()
                async for event in execution.events:
                    self.written += len(event.data)
                    self.output.append(event.data)
                    if (
                        self.boundary is not None
                        and self.output.size >= self.boundary
                    ):
                        self.ready.set()
                result = await execution.wait()
                self.failed = result.exit_code != 0
                if result.decision is not None:
                    self.output.append(
                        with_decision("", result.decision).encode()
                    )
        except MirageAbortError as error:
            if self.terminating:
                logger.debug("code cell terminated")
            else:
                self.failure = error
        except Exception as error:
            self.failure = error
        finally:
            self.finished = True
            self.notify = None
            self.ready.set()

    def _cancel(self) -> None:
        if not self.finished:
            self.terminating = True
            if self.execution is not None:
                self.execution.cancel()

    async def stop(
        self, blocked_loop: asyncio.AbstractEventLoop | None = None
    ) -> None:
        loop = self.task.get_loop()
        if loop is asyncio.get_running_loop():
            self._cancel()
        elif not loop.is_closed():
            loop.call_soon_threadsafe(self._cancel)
        if loop is not blocked_loop and loop.is_running():
            await on_loop(settle(self.task), loop)

    async def observe(
        self,
        yield_time_ms: int | None,
        max_tokens: int | None,
        *,
        initial: bool,
        terminate: bool = False,
        progress: Callable[[str], None] | None = None,
    ) -> Observation:
        self.waiting = True
        self.progress = progress
        try:
            if terminate:
                await self.stop()
            elif not self.finished:
                delay = (
                    _DEFAULT_YIELD_MS
                    if yield_time_ms is None
                    else yield_time_ms
                )
                if delay:
                    timer = asyncio.get_running_loop().call_later(
                        delay / 1000, self.ready.set
                    )
                    try:
                        await self.ready.wait()
                    finally:
                        timer.cancel()
            if not self.finished or (
                self.boundary is not None and not self.terminating
            ):
                text = self.output.take(
                    max_tokens, final=False, boundary=self.boundary
                )
                return Observation(
                    f"Script running with cell ID {self.id}\n{text}",
                    cell_id=self.id,
                )
            if self.failure is not None:
                raise self.failure
            text = self.output.take(max_tokens, final=True)
            if self.terminating:
                return Observation(f"Script terminated\n{text}")
            if not initial:
                status = "failed" if self.failed else "completed"
                text = f"Script {status}\n{text}"
            return Observation(text, self.failed)
        finally:
            self.progress = None
            self.waiting = False
            self.boundary = None
            self.ready = asyncio.Event()


class CodeCells:
    """Session-scoped handles for the lifetime of their owning workspace."""

    def __init__(self, ids: IdSource) -> None:
        self._ids = ids
        self._cells: dict[str, CodeCell] = {}

    def count(self, session_id: str) -> int:
        return sum(c.session_id == session_id for c in self._cells.values())

    async def run(
        self,
        session_id: str,
        start: Callable[[CodeControl], Awaitable[ShellExecution]],
        yield_time_ms: int | None,
        max_output_tokens: int | None,
        notify: Callable[[str], None] | None,
        progress: Callable[[str], None] | None = None,
    ) -> Observation:
        if self.count(session_id) >= _MAX_CELLS:
            return Observation(
                "code_execute: collect or terminate an existing cell first\n",
                True,
            )
        cell = CodeCell(self._ids.uuid7(), session_id, notify)
        self._cells[cell.id] = cell
        cell.task = owned_task(cell.drain(start))
        try:
            result = await cell.observe(
                yield_time_ms,
                max_output_tokens,
                initial=True,
                progress=progress,
            )
        except BaseException:
            self._cells.pop(cell.id, None)
            await cell.stop()
            raise
        if result.cell_id is None:
            self._cells.pop(cell.id, None)
        return result

    async def wait(
        self,
        session_id: str,
        cell_id: str,
        yield_time_ms: int | None,
        max_tokens: int | None,
        terminate: bool,
        progress: Callable[[str], None] | None = None,
    ) -> Observation:
        cell = self._cells.get(cell_id)
        if cell is None or cell.session_id != session_id:
            return Observation("code_wait: cell not found\n", True)
        if cell.waiting:
            if terminate and not cell.finished:
                await cell.stop()
                # A live waiter owns the final output. If it left while
                # cancellation settled, the terminator collects it instead.
                if self._cells.pop(cell_id, None) and not cell.waiting:
                    return await cell.observe(0, max_tokens, initial=False)
                return Observation("Script terminated\n")
            return Observation(
                "code_wait: cell already has an active waiter\n", True
            )
        try:
            result = await cell.observe(
                yield_time_ms,
                max_tokens,
                initial=False,
                terminate=terminate,
                progress=progress,
            )
        except Exception:
            self._cells.pop(cell_id, None)
            raise
        if result.cell_id is None:
            self._cells.pop(cell_id, None)
        return result

    async def close(
        self,
        session_id: str | None = None,
        *,
        blocked_loop: asyncio.AbstractEventLoop | None = None,
    ) -> None:
        cells = [
            cell
            for cell in self._cells.values()
            if session_id is None or cell.session_id == session_id
        ]
        for cell in cells:
            del self._cells[cell.id]
        await asyncio.gather(*(cell.stop(blocked_loop) for cell in cells))
