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

import pytest

from mirage.io.errors import MemoryExhausted, PipeClosed
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.shell.console.job_console import JobConsole, Outside
from mirage.shell.console.pipe import PipeConsole
from mirage.shell.console.types import Channel, StreamOwner
from mirage.shell.descriptors import Inherited


@pytest.mark.asyncio
async def test_writes_are_buffered_before_the_reader_takes_them():
    pipe = PipeConsole()
    for chunk in (b"1\n", b"2\n", b"3\n"):
        await asyncio.wait_for(pipe.emit(Channel.STDOUT, chunk), 1)
    pipe.end()
    stream = pipe.stream()
    assert await anext(stream) == b"1\n2\n3\n"
    await stream.aclose()
    await pipe.drain()
    with pytest.raises(PipeClosed):
        await pipe.emit(Channel.STDOUT, b"4\n")


@pytest.mark.asyncio
async def test_reader_close_releases_a_draining_writer_and_refuses_more_output():
    pipe = PipeConsole()
    await asyncio.wait_for(pipe.emit(Channel.STDOUT, b"first"), 1)
    drain = asyncio.create_task(pipe.drain())
    stream = pipe.stream()
    assert await asyncio.wait_for(anext(stream), 1) == b"first"
    await asyncio.sleep(0)
    assert not drain.done()
    await stream.aclose()
    await asyncio.wait_for(drain, 1)
    with pytest.raises(PipeClosed):
        await pipe.emit(Channel.STDOUT, b"second")


@pytest.mark.asyncio
async def test_a_full_buffer_blocks_the_writer_until_the_reader_advances():
    pipe = PipeConsole()
    await pipe.emit(Channel.STDOUT, b"x" * 65536)
    writer = asyncio.create_task(pipe.emit(Channel.STDOUT, b"y"))
    await asyncio.sleep(0)
    assert not writer.done()
    stream = pipe.stream()
    assert len(await anext(stream)) == 65536
    await asyncio.wait_for(writer, 1)
    assert await anext(stream) == b"y"
    await stream.aclose()


@pytest.mark.asyncio
async def test_stderr_is_retained_without_waiting_for_a_stdout_reader():
    pipe = PipeConsole()
    await asyncio.wait_for(pipe.emit(Channel.STDERR, b"warning"), 1)
    assert await pipe.snapshot(Channel.STDERR) == b"warning"


@pytest.mark.asyncio
async def test_stderr_goes_on_to_the_console_it_is_given():
    errors = JobConsole()
    pipe = PipeConsole(errors=errors)
    await pipe.emit(Channel.STDERR, b"e1\n")
    assert await errors.snapshot(Channel.STDERR) == b"e1\n"
    assert await pipe.snapshot(Channel.STDERR) == b""


@pytest.mark.asyncio
async def test_the_last_stage_write_is_refused_once_the_shells_reader_left():
    # The last stage writes to the shell's own fd, as bash's does, so a
    # write after that fd's reader left is refused, which ends the stage;
    # a stage before it writes to a pipe of its own, which still takes it.
    shell = PipeConsole()
    shell.close_reader()
    last = PipeConsole(errors=shell, ordered=True)
    with pytest.raises(PipeClosed):
        await last.emit(Channel.STDOUT, b"x")
    assert last.closed_reader
    before = PipeConsole(errors=shell)
    await asyncio.wait_for(before.emit(Channel.STDOUT, b"x"), 1)
    assert not before.closed_reader


@pytest.mark.asyncio
async def test_stderr_it_keeps_counts_against_the_memory_budget():
    with pytest.raises(MemoryExhausted):
        await run_with_memory(MemoryBudget(8, lambda: 0), _emit_stderr())


async def _emit_stderr() -> None:
    pipe = PipeConsole()
    for _ in range(3):
        await pipe.emit(Channel.STDERR, b"abcd")


# A stage's own copy of its stdout stays in the pipe; a copy its shell was
# handed from around the pipeline (`3>&1` there) goes on past it.
@pytest.mark.asyncio
async def test_a_stream_from_outside_goes_past_the_pipe():
    around, shell = JobConsole(), StreamOwner()
    pipe = PipeConsole(outside=Outside(around, frozenset({shell})))
    await pipe.emit_to(Inherited(shell, Channel.STDOUT), b"past\n")
    await pipe.emit_to(Inherited(StreamOwner(), Channel.STDOUT), b"in\n")
    pipe.end()
    assert [chunk async for chunk in pipe.stream()] == [b"in\n"]
    assert await around.snapshot(Channel.STDOUT) == b"past\n"
