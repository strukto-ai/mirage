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
import threading

import pytest

from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.runtime.python.monty import execution as monty_execution
from mirage.runtime.python.monty.execution import (
    CompileError,
    MontyExecution,
    compile_error,
)
from mirage.runtime.python.monty.fs import MontyFs
from mirage.runtime.types import Program


@pytest.mark.asyncio
async def test_concurrent_first_use_shares_one_pool():
    execution = MontyExecution()
    try:
        pools = await asyncio.gather(
            *(execution._ensure_pool() for _ in range(3))
        )
        assert len({id(pool) for pool in pools}) == 1
    finally:
        await execution.close()


class _Pool:
    def __init__(self, opened: list["_Pool"]) -> None:
        self.closed = False
        opened.append(self)

    async def __aenter__(self) -> "_Pool":
        return self

    async def __aexit__(self, *exc) -> None:
        self.closed = True


@pytest.mark.asyncio
async def test_runtimes_share_one_pool_the_last_one_closes(monkeypatch):
    opened: list[_Pool] = []
    monkeypatch.setattr(
        monty_execution.load_monty_module(),
        "AsyncMonty",
        lambda **_: _Pool(opened),
    )
    monkeypatch.setattr(
        monty_execution, "_shared_pool", monty_execution._SharedPool()
    )
    first = MontyExecution(shared=True)
    second = MontyExecution(shared=True)
    assert await first._ensure_pool() is await second._ensure_pool()
    assert len(opened) == 1
    await first.close()
    assert not opened[0].closed
    await second.close()
    assert opened[0].closed
    third = MontyExecution(shared=True)
    assert await third._ensure_pool() is not opened[0]
    await third.close()


def test_a_workspace_on_its_own_loop_takes_the_same_pool(monkeypatch):
    opened: list[_Pool] = []
    monkeypatch.setattr(
        monty_execution.load_monty_module(),
        "AsyncMonty",
        lambda **_: _Pool(opened),
    )
    monkeypatch.setattr(
        monty_execution, "_shared_pool", monty_execution._SharedPool()
    )
    pools: list[_Pool] = []

    def workspace() -> None:
        async def run() -> None:
            execution = MontyExecution(shared=True)
            pools.append(await execution._ensure_pool())

        asyncio.run(run())

    threads = [threading.Thread(target=workspace) for _ in range(3)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)
    assert len(opened) == 1
    assert pools == [opened[0]] * 3


@pytest.mark.asyncio
async def test_cancelling_first_waiter_leaves_the_shared_opening_alive(
    monkeypatch,
):
    execution = MontyExecution()
    entered = asyncio.Event()
    opened = asyncio.get_running_loop().create_future()
    openings = []

    async def open_pool():
        openings.append(True)
        entered.set()
        return await opened

    monkeypatch.setattr(execution, "_open_pool", open_pool)
    waiter = asyncio.create_task(execution._ensure_pool())
    await entered.wait()
    waiter.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiter
    assert not opened.cancelled()
    pool = _Pool([])
    opened.set_result(pool)
    assert await execution._ensure_pool() is pool
    assert openings == [True]
    await execution.close()
    assert pool.closed


@pytest.mark.asyncio
async def test_close_waits_for_a_pool_still_being_opened(monkeypatch):
    execution = MontyExecution()
    opened = asyncio.get_running_loop().create_future()
    closed: list[bool] = []

    class Pool:
        async def __aexit__(self, *exc) -> None:
            closed.append(True)

    async def open_pool() -> Pool:
        return await opened

    monkeypatch.setattr(execution, "_open_pool", open_pool)
    opening = asyncio.ensure_future(execution._ensure_pool())
    await asyncio.sleep(0)
    closing = asyncio.ensure_future(execution.close())
    opened.set_result(Pool())
    await asyncio.gather(opening, closing)
    assert closed == [True]


@pytest.mark.asyncio
async def test_a_pool_that_failed_to_open_neither_sticks_nor_breaks_close(
    monkeypatch,
):
    execution = MontyExecution()
    attempts: list[int] = []

    async def open_pool() -> None:
        attempts.append(1)
        raise RuntimeError("monty is not installed")

    monkeypatch.setattr(execution, "_open_pool", open_pool)
    for _ in range(2):
        with pytest.raises(RuntimeError, match="not installed"):
            await execution._ensure_pool()
    await execution.close()
    assert len(attempts) == 2


@pytest.mark.asyncio
async def test_close_survives_a_pool_that_fails_while_it_waits(monkeypatch):
    execution = MontyExecution()
    opened = asyncio.get_running_loop().create_future()

    async def open_pool() -> None:
        await opened
        raise RuntimeError("monty is not installed")

    monkeypatch.setattr(execution, "_open_pool", open_pool)
    opening = asyncio.ensure_future(execution._ensure_pool())
    await asyncio.sleep(0)
    closing = asyncio.ensure_future(execution.close())
    opened.set_result(None)
    with pytest.raises(RuntimeError, match="not installed"):
        await opening
    await closing


# Monty calls back without waiting, so a sink that has not taken a print
# does not hold the program back: its prints are handed on in order, and
# the run ends once the sink has taken the last.
class _Asking(MontyFs):
    def __init__(self) -> None:
        super().__init__(None, {})
        self.asked: list[str] = []

    def getenv(self, key: str, default: str | None = None) -> str | None:
        self.asked.append(key)
        return super().getenv(key, default)


async def _no_errors(data: bytes) -> None:
    raise AssertionError(data)


@pytest.mark.asyncio
async def test_a_sink_that_waits_takes_the_prints_in_order():
    execution = MontyExecution()
    fs = _Asking()
    taken: list[bytes] = []
    gate = asyncio.Event()

    async def output(data: bytes) -> None:
        taken.append(data)
        await gate.wait()

    async def first_print_taken() -> None:
        while fs.asked != ["X"] or not taken:
            await asyncio.sleep(0.01)

    code = "import os\nprint(1)\nos.getenv('X')\nprint(2)\n"
    run = asyncio.ensure_future(
        execution.run(Program(code=code), None, fs, output, _no_errors)
    )
    try:
        await asyncio.wait_for(first_print_taken(), 30)
        assert taken == [b"1\n"]
        assert not run.done()
        gate.set()
        result = await asyncio.wait_for(run, 30)
        assert result.exit_code == 0
        assert b"".join(taken) == b"1\n2\n"
    finally:
        run.cancel()
        await asyncio.gather(run, return_exceptions=True)
        await execution.close()


# A run cancelled while its sink holds a print cancels that write and
# waits for it, so neither the write nor Monty's callback outlives the run.
@pytest.mark.asyncio
async def test_a_cancelled_run_cancels_the_write_its_sink_holds():
    execution = MontyExecution()
    entered, cancelled = asyncio.Event(), asyncio.Event()

    async def output(data: bytes) -> None:
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            await asyncio.sleep(0.1)
            cancelled.set()
            raise

    try:
        run = asyncio.ensure_future(
            execution.run(
                Program(code="print(1)\n"),
                None,
                MontyFs(None, {}),
                output,
                output,
            )
        )
        await entered.wait()
        run.cancel()
        with pytest.raises(asyncio.CancelledError):
            await run
        assert cancelled.is_set()
    finally:
        await execution.close()


# A stop reaches the write a sink holds however many are queued behind
# it, drops those, and lets the sink's own cleanup run to its end.
@pytest.mark.asyncio
@pytest.mark.parametrize("queued", [1, 2, 50_000])
async def test_a_stop_cancels_the_held_write_whatever_is_queued(queued):
    entered = asyncio.Event()
    taken: list[bytes] = []
    cancelled: list[bytes] = []

    async def output(data: bytes) -> None:
        taken.append(data)
        entered.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            await asyncio.sleep(0)
            cancelled.append(data)
            raise

    prints = monty_execution._Prints(output, _no_errors)
    prints("stdout", "held\n")
    await entered.wait()
    for n in range(queued):
        prints("stdout", f"{n}\n")
        if n == 0:
            await asyncio.sleep(0)
    await asyncio.wait_for(prints.stop(), 30)
    prints("stdout", "late\n")
    await asyncio.sleep(0)
    assert taken == cancelled == [b"held\n"]


@pytest.mark.asyncio
async def test_a_write_that_fails_drops_the_rest_and_end_reports_it():
    taken: list[bytes] = []

    async def output(data: bytes) -> None:
        taken.append(data)
        raise BrokenPipeError("gone")

    prints = monty_execution._Prints(output, _no_errors)
    prints("stdout", "1\n")
    prints("stdout", "2\n")
    with pytest.raises(BrokenPipeError):
        await prints.end()
    prints("stdout", "3\n")
    await prints.stop()
    assert taken == [b"1\n"]


# A reader that falls behind holds nothing back, so the prints it has
# not taken count against the workspace's memory room: the write that
# passes it stops the worker and the rest are dropped, the held one included.
@pytest.mark.asyncio
async def test_a_write_past_the_memory_room_stops_the_worker_once(monkeypatch):
    entered = asyncio.Event()
    taken: list[bytes] = []
    killed: list[int | None] = []
    monkeypatch.setattr(monty_execution, "_kill_worker", killed.append)

    async def output(data: bytes) -> None:
        taken.append(data)
        entered.set()
        await asyncio.Event().wait()

    async def fill() -> monty_execution._Prints:
        prints = monty_execution._Prints(output, _no_errors)
        prints.worker_pid = 42
        prints("stdout", "a" * 40)
        await entered.wait()
        prints("stdout", "b" * 60)
        assert prints.exhausted is None
        prints("stdout", "c")
        return prints

    prints = await run_with_memory(MemoryBudget(100, lambda: 0), fill())
    assert isinstance(prints.exhausted, MemoryExhausted)
    prints("stdout", "late")
    await asyncio.wait_for(prints.stop(), 30)
    assert killed == [42]
    assert taken == [b"a" * 40]


# What a sink has taken no longer counts: a reader that keeps up prints
# many times the room.
@pytest.mark.asyncio
async def test_prints_a_sink_has_taken_leave_the_memory_room():
    taken = 0

    async def output(data: bytes) -> None:
        nonlocal taken
        taken += len(data)

    async def fill() -> None:
        prints = monty_execution._Prints(output, _no_errors)
        for _ in range(50):
            prints("stdout", "x" * 80)
            await asyncio.sleep(0)
        await prints.end()
        assert prints.exhausted is None

    await run_with_memory(MemoryBudget(100, lambda: 0), fill())
    assert taken == 4000


# The run itself ends as a program out of memory does: its worker is
# stopped, so a program that never ends does, and the write its sink
# still holds is not waited for.
@pytest.mark.asyncio
@pytest.mark.parametrize("writer", ["print", "notify"])
async def test_a_run_printing_past_the_memory_room_ends_out_of_memory(writer):
    execution = MontyExecution()
    taken: list[bytes] = []
    said: list[bytes] = []

    async def output(data: bytes) -> None:
        taken.append(data)
        await asyncio.Event().wait()

    async def errors(data: bytes) -> None:
        said.append(data)

    code = (
        "while True:\n"
        "    try:\n"
        f'        {writer}("x" * 100000)\n'
        "    except Exception:\n"
        "        pass\n"
    )
    try:
        result = await asyncio.wait_for(
            run_with_memory(
                MemoryBudget(8 << 20, lambda: 0),
                execution.run(
                    Program(code=code),
                    None,
                    MontyFs(None, {}),
                    output,
                    errors,
                    control=lambda *_: True,
                ),
            ),
            30,
        )
        assert result.exit_code == 1
        assert b"".join(said) == b"MemoryError: memory exhausted\n"
        assert len(taken) == 1
    finally:
        await execution.close()


@pytest.mark.asyncio
async def test_a_program_monty_would_run_is_found_clean_and_not_run():
    assert (
        await compile_error("1 / 0\ndef pre_command(ctx):\n    return None\n")
        is None
    )


@pytest.mark.asyncio
async def test_a_syntax_error_is_named_at_the_programs_own_line():
    assert await compile_error(
        "def pre_command(ctx)\n    return None\n"
    ) == CompileError(line=1, message="Expected `:`, found newline")
    assert await compile_error(
        "def pre_command(ctx):\nreturn None\n"
    ) == CompileError(
        line=2, message="Expected an indented block after function definition"
    )


@pytest.mark.asyncio
async def test_syntax_monty_does_not_support_is_named():
    assert await compile_error("x = 1\nyield x\n") == CompileError(
        line=2,
        message="The monty syntax parser does not yet support yield expressions",
    )
