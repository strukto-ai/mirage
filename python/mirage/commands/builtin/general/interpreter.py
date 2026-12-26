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
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import aclosing
from functools import partial
from typing import Any

from mirage.commands.config import Context
from mirage.concurrency.limiter import settle
from mirage.context.session_context import (
    current_caller,
    missing_program,
    with_caller,
)
from mirage.io.cooperative import chunks
from mirage.io.errors import PipeClosed
from mirage.io.memory import check_memory
from mirage.io.pipe import BytePipe
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import (
    ByteSource,
    CommandOutput,
    IOResult,
    OutputState,
    materialize,
)
from mirage.runtime.language import LanguageRuntime
from mirage.runtime.types import CommandRuntime, OutputFn, RunResult
from mirage.shell.bytes import encode_text
from mirage.shell.console import (
    Channel,
    JobConsole,
    Outside,
    OwnedStream,
)
from mirage.shell.constants import (
    CANNOT_EXECUTE_STATUS,
    NOT_FOUND_STATUS,
    SIGPIPE_STATUS,
)
from mirage.types import PathSpec, Producer

logger = logging.getLogger(__name__)

# How long a run whose write was refused has to end by itself, as a
# program SIGPIPE kills does, before it is stopped.
REFUSED_SECONDS = 0.05


def run_output(
    run: Callable[[OutputFn, OutputFn], Awaitable[RunResult]],
    producer: Producer | None = None,
    errors: OutputFn | None = None,
    stdin: ByteSource | None = None,
    broken: tuple[bytes, int] | None = None,
    stops: bool = True,
    onward: JobConsole | None = None,
) -> CommandOutput:
    """A runtime run as a command's output, handed over as it runs.

    The one push-to-pull bridge from a run to a command's output shape:
    the interpreter commands, a script CLI, a program a runtime captured
    and a whole line all answer through here. The run starts when its
    output is first read and writes stdout into a bounded pipe, so a
    reader that falls behind holds the program back and the output is
    never held whole. A read takes everything the pipe holds, as a
    kernel pipe's does, so a run of small writes costs its reader one
    wake. A transport that gets its answer whole wrote it through the
    same sink. The status settles on the result as the
    output ends (``IOResult.output``), and so does the stderr the run
    wrote when no ``errors`` takes it, after what the result already
    held. A reader that stops early stops the run, which then exits 141,
    as SIGPIPE leaves a program, and keeps the stderr it had written; a
    run that ignores SIGPIPE ends as its next write would have failed
    (``broken``).

    Args:
        run (Callable[[OutputFn, OutputFn], Awaitable[RunResult]]):
            starts the run, given where it writes stdout and where it
            writes stderr.
        producer (Producer | None): what made the output, for a program
            run past the workspace's own commands.
        errors (OutputFn | None): takes stderr as the run writes it,
            after the stdout written before it has been read; None lands
            it on the result's stderr.
        stdin (ByteSource | None): the run's input, closed once the
            output ends.
        broken (tuple[bytes, int] | None): the stderr and status a run
            that ignores SIGPIPE ends with when its reader stops early.
        stops (bool): a reader that stops early stops the run; False
            for a run that answers the closed pipe itself and ends on
            its own (a find whose commands are the ones a write kills),
            whose status it keeps. A reader that is stopped (a line past
            its time limit) stops any run.
        onward (JobConsole | None): where the output goes on, whose
            reader's leaving refuses the run's next write at once, as
            the closed pipe itself would; None for a program only its
            stop ends.
    """
    pipe = BytePipe()
    caller = current_caller()
    if onward is not None:
        pipe.unread = partial(onward.unread, Channel.STDOUT)
    io = IOResult(producer=producer)
    io.output = state = OutputState()
    task: asyncio.Task[None] | None = None
    reader: asyncio.Task[Any] | None = None
    settled = stopping = False
    closing: asyncio.Task[None] | None = None
    kept: list[bytes] = []
    held = 0

    async def ordered(chunk: bytes) -> None:
        # Stdout written before this chunk reaches its reader first, so
        # the two keep the order the program wrote them in (`2>&1`).
        assert errors is not None
        await pipe.drain()
        if chunk:
            await errors(chunk)

    async def keep(chunk: bytes) -> None:
        nonlocal held
        held += len(chunk)
        check_memory(held)
        kept.append(chunk)

    refused = False

    async def write(chunk: bytes) -> None:
        # A write the closed pipe refused is one the run answers itself:
        # it said its piece before the stop that follows.
        nonlocal refused
        try:
            await pipe.write(chunk)
        except PipeClosed:
            refused = True
            raise

    async def execute() -> None:
        nonlocal settled
        try:
            result = await run(write, ordered if errors is not None else keep)
            io.exit_code = result.exit_code
            pipe.end()
        except BaseException as exc:
            pipe.end(exc)
            raise
        finally:
            settled = True

    def stop() -> None:
        # Once, so its cleanup is let finish.
        nonlocal stopping
        if task is not None and not (stopping or settled):
            stopping = task.cancel()

    async def finalize() -> None:
        pipe.close_reader()
        if task is not None:
            if stops or (reader and reader.cancelling()):
                if refused:
                    loop = asyncio.get_running_loop()
                    loop.call_later(REFUSED_SECONDS, stop)
                else:
                    stop()
            stopped = unsaid = False
            try:
                await task
            except PipeClosed:
                # The write it was refused ended it, with nothing said.
                stopped = unsaid = True
            except asyncio.CancelledError:
                current = asyncio.current_task()
                if current is not None and current.cancelling():
                    raise
                stopped, unsaid = True, not refused
            except Exception as exc:
                logger.debug("runtime output ended: %s", exc)
            if stopped:
                said, io.exit_code = broken or (b"", SIGPIPE_STATUS)
                if said and unsaid:
                    try:
                        await (errors or keep)(said)
                    except PipeClosed:
                        # Its stderr is the closed pipe too: the message
                        # is lost, as the program's is.
                        logger.debug("runtime output: its stderr is closed")
        if kept:
            io.stderr = await materialize(io.stderr) + b"".join(kept)
        await close_quietly(stdin)
        state.finish()

    async def close() -> None:
        nonlocal closing
        if closing is None:
            closing = asyncio.create_task(finalize())
        try:
            await asyncio.shield(closing)
        except asyncio.CancelledError:
            # A cancel of who closes it is the run's, whatever it waits for.
            stop()
            await settle(closing)
            raise

    async def output() -> AsyncIterator[bytes]:
        nonlocal task, reader
        reader = asyncio.current_task()
        task = asyncio.Task(
            execute(), loop=asyncio.get_running_loop(), eager_start=True
        )
        try:
            async for chunk in pipe.stream(joined=True):
                yield chunk
                reader = asyncio.current_task()
        finally:
            await close()

    return OutputStream(
        with_caller(output(), caller), close, paced=True, runs_on=not stops
    ), io


class Relay(JobConsole):
    """A console that hands each chunk a line writes on as it comes.

    Args:
        output (OutputFn): takes stdout.
        errors (OutputFn): takes stderr.
        outside (Outside | None): the streams the line was handed from
            around the command, and where they go on.
        onward (JobConsole | None): where the stdout ends up.
    """

    def __init__(
        self,
        output: OutputFn,
        errors: OutputFn,
        outside: Outside | None = None,
        onward: JobConsole | None = None,
    ) -> None:
        super().__init__()
        self._output = output
        self._errors = errors
        self.outside = outside
        self._onward = onward

    def unread(self, channel: Channel) -> bool:
        return (
            channel == Channel.STDOUT
            and self._onward is not None
            and self._onward.unread(channel)
        )

    async def emit(self, channel: Channel, data: bytes) -> None:
        if channel != Channel.STDOUT:
            await self._errors(data)
            return
        await self._output(data)

    async def emit_to(self, stream: OwnedStream, data: bytes) -> None:
        if self.outside is not None and stream.owner in self.outside.owners:
            # Behind the stdout written before it, as stderr goes.
            await self._errors(b"")
        await super().emit_to(stream, data)


def line_output(
    run: Callable[[Relay], Awaitable[IOResult]],
    least: int = 0,
    sink: JobConsole | None = None,
    broken: tuple[bytes, int] | None = None,
    stops: bool = True,
    outside: Outside | None = None,
) -> CommandOutput:
    """A nested line run as a command's output, through ``run_output``:
    the line writes into a ``Relay`` as it runs, what it returned rather
    than wrote follows, and its status, at least ``least``, and its
    stderr settle on the result as the output ends. A reader that stops
    early stops the line, which then exits 141. The way ``find -exec``,
    ``find -files0-from`` and a wrapper builtin run their program.

    Args:
        run (Callable[[Relay], Awaitable[IOResult]]): runs the line,
            given the console it writes into.
        least (int): the lowest status the line ends with.
        sink (JobConsole | None): where the caller's statement writes,
            which the line's stderr goes to in its order with stdout
            (``run_output``); None lands it on the result.
        broken (tuple[bytes, int] | None): the stderr and status a line
            that ignores SIGPIPE ends with when its reader stops early.
        stops (bool): a reader that stops early stops the line; False
            for one that answers the closed pipe itself (``run_output``).
        outside (Outside | None): the streams the line was handed from
            around the command, and where they go on.
    """

    onward = current_caller().enclosing

    async def program(output: OutputFn, errors: OutputFn) -> RunResult:
        ran = await run(Relay(output, errors, outside, onward))
        if ran.stdout:
            async with aclosing(chunks(ran.stdout)) as returned:
                async for chunk in returned:
                    await output(chunk)
        if ran.stderr:
            async with aclosing(chunks(ran.stderr)) as said:
                async for chunk in said:
                    await errors(chunk)
        return RunResult(exit_code=max(ran.exit_code, least))

    return run_output(
        program,
        errors=None if sink is None else partial(sink.emit, Channel.STDERR),
        broken=broken,
        stops=stops,
        onward=onward,
    )


def run_interpreter(
    runtime: LanguageRuntime[Any],
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> CommandOutput:
    """Run an interpreter command's operands on its bound runtime, the
    program's output handed over as it runs (``run_output``).

    Args:
        runtime (LanguageRuntime[Any]): the runtime bound to the command.
        paths (list[PathSpec]): the path operands.
        texts (list[str]): the text operands.
        ctx (Context): the command's context, its flags the runtime's
            switches.
    """

    async def run(output: OutputFn, errors: OutputFn) -> RunResult:
        try:
            return await runtime.execute(
                paths, texts, ctx, output=output, errors=errors
            )
        finally:
            # The program may have written past the dispatcher.
            if ctx.runtime is not None and ctx.runtime.settle is not None:
                await ctx.runtime.settle()

    return run_output(run, stdin=ctx.stdin)


def _failed(label: str, message: str, exit_code: int) -> CommandOutput:
    return None, IOResult(
        exit_code=exit_code, stderr=encode_text(f"{label}: {message}\n")
    )


def not_bound(label: str) -> CommandOutput:
    """The answer of an interpreter command no runtime runs.

    What the shell says of a program it cannot find (``bash: line 1:
    python3: command not found``, or the words of a program that execs
    it, such as ``timeout``), exit 127 whatever the operands say. A bound
    entry without the interpreter entry point (not a ``LanguageRuntime``)
    is refused the same way: there is nothing to run code on. Mirrors TS
    ``notBound``.

    Args:
        label (str): the command name used in the message.
    """
    lead, reason, _ = missing_program(label)
    return None, IOResult(
        exit_code=NOT_FOUND_STATUS, stderr=encode_text(f"{lead}: {reason}\n")
    )


async def runtime_version(
    runtime: LanguageRuntime[Any], env: dict[str, str] | None
) -> CommandOutput:
    async def run(output: OutputFn, errors: OutputFn) -> RunResult:
        return await runtime.version(env or {}, output, errors)

    return run_output(run)


def exec_refusal(
    label: str, script: PathSpec | None, placement: CommandRuntime
) -> CommandOutput | None:
    """Why policy will not let an interpreter command run its program;
    None when it may.

    The ``x`` check follows the program's entry point. A script operand
    asks ``exec_path_allowed`` about the script's own path, so a session
    whose only ``x`` grant is one show subtree runs scripts there and
    nowhere else; inline code (-c/-e), -m and stdin keep the
    whole-session rule (``exec_allowed``: any ``x`` grant), since no
    path holds them. Outside a workspace no entry point is wired and
    ``exec_allowed`` answers for files too.

    Args:
        label (str): the command name used in the message.
        script (PathSpec | None): the script operand, None for a program
            from -c, -m or stdin (``script_operand``).
        placement (CommandRuntime): the command's exec policy.
    """
    if script is not None:
        allowed = (
            placement.exec_path_allowed(script.virtual)
            if placement.exec_path_allowed is not None
            else placement.exec_allowed
        )
        if allowed:
            return None
        display = script.raw_path or script.virtual
        return _failed(
            label, f"{display}: not in EXEC mode", CANNOT_EXECUTE_STATUS
        )
    if placement.exec_allowed:
        return None
    return _failed(
        label, "root mount '/' is not in EXEC mode", CANNOT_EXECUTE_STATUS
    )
