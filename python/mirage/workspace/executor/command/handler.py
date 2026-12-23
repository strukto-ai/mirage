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
import functools
import inspect
import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from mirage.accessor.base import Accessor
from mirage.commands.config import CommandFnResult, Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.usage import failure_exit_code, read_fail_exit_code
from mirage.concurrency.limiter import run_blocking
from mirage.errors.fs import error_virtual_path, fs_strerror
from mirage.errors.render import closed_stdin_line, format_fs_error
from mirage.errors.types import CommandTimeoutError, GlobLimitError
from mirage.io.cooperative import chunks
from mirage.io.errors import PipeClosed
from mirage.io.stream import OutputStream, close_quietly
from mirage.io.types import (
    ByteSource,
    CommandOutput,
    IOResult,
    UnreadableInput,
)
from mirage.machine.sync.errors import SyncModeNotImplementedError
from mirage.rs.errors import StreamRefusal
from mirage.shell.bytes import encode_text
from mirage.shell.constants import CANNOT_EXECUTE_STATUS
from mirage.types import PathSpec, Producer
from mirage.utils.abort import MirageAbortError
from mirage.workspace.files import Files, reader_of

logger = logging.getLogger(__name__)

# What a voice says for one failure: the bytes the handler printed
# before it, the diagnostic line and the exit code.
Failure = tuple[ByteSource | None, bytes, int]


@dataclass(frozen=True, slots=True)
class HandlerVoice:
    """How a caller words a handler that failed, before it answered or
    while its output streamed.

    The runner is one for a mount command and a CLI leaf; the wording is
    the caller's, and stays what each said before the two shared it.
    Mirrors the TS ``HandlerVoice`` (workspace/executor/command/handler.ts).

    Args:
        fail (Callable[[Exception], Failure]): the failure as this caller
            words it.
        passes (tuple[type[BaseException], ...]): the failures that are
            not the command's to word, which reach the workspace instead
            (a limit timeout answers 124 there, an abort ends the line).
        splits (bool): whether output is pulled through ``chunks``, which
            splits even a single blob, so an answer in bytes streams too.
    """

    fail: Callable[[Exception], Failure]
    passes: tuple[type[BaseException], ...]
    splits: bool = False


def _leaf_message(exc: BaseException) -> str:
    """What a failed leaf says after its name: a file error stamped with
    its path as the path and phrase, the way the shell's own commands say
    it, anything else in its own words.

    Args:
        exc (BaseException): the leaf's failure.
    """
    strerror = fs_strerror(exc)
    if strerror is None or not isinstance(getattr(exc, "filename", None), str):
        return str(exc)
    return f"{error_virtual_path(exc)}: {strerror}"


def argument_list_too_long(command: str, reason: str) -> bytes:
    """What a command given a glob past its mount's ``walk_limit``
    says: exec(2)'s refusal of an argument list too long, which bash
    reports with exit 126, then the limit's own line.

    Args:
        command (str): the command's name.
        reason (str): the limit's line.
    """
    return encode_text(
        f"{command}: Argument list too long\n{command}: {reason}\n"
    )


def _mount_failure(
    name: str, paths: list[PathSpec], exc: Exception
) -> Failure:
    """A mount command's failure, worded like GNU (``prog: message``),
    a file error with the path as typed; an engine's refusal keeps what
    it wrote before it and its own exit status.

    Args:
        name (str): the command name.
        paths (list[PathSpec]): the operands as typed.
        exc (Exception): the failure.
    """
    logger.debug("%s failed", name, exc_info=exc)
    if isinstance(exc, GlobLimitError):
        return (
            None,
            argument_list_too_long(name, str(exc)),
            CANNOT_EXECUTE_STATUS,
        )
    if isinstance(exc, StreamRefusal):
        code = max(exc.status, failure_exit_code(name))
        return exc.output, format_fs_error(name, exc, paths), code
    code = (
        exc.exit_code
        if isinstance(exc, UsageError)
        else read_fail_exit_code(name, exc)
    )
    return None, format_fs_error(name, exc, paths), code


def _leaf_failure(prog: str, exc: Exception) -> Failure:
    """A CLI leaf's failure: a usage error in its own words and exit
    code, anything else after the program's name with the exit code its
    name asks for, and what the leaf printed before it failed kept.

    Args:
        prog (str): the program and its verb path.
        exc (Exception): the failure.
    """
    printed = exc.output if isinstance(exc, StreamRefusal) else None
    if isinstance(exc, UsageError):
        return printed, encode_text(f"{exc}\n"), exc.exit_code
    stderr = encode_text(f"{prog}: {_leaf_message(exc)}\n")
    return printed, stderr, failure_exit_code(prog)


def mount_voice(name: str, paths: list[PathSpec]) -> HandlerVoice:
    """The voice of a command a mount runs.

    Args:
        name (str): the command name.
        paths (list[PathSpec]): the operands as typed, which a file error
            names.
    """
    return HandlerVoice(
        fail=functools.partial(_mount_failure, name, paths),
        passes=(
            CommandTimeoutError,
            MirageAbortError,
            PipeClosed,
            SyncModeNotImplementedError,
        ),
    )


def closed_stdin(
    stdin: ByteSource | None, name: str
) -> tuple[ByteSource | None, Callable[[IOResult], Awaitable[None]] | None]:
    """A command's own standard input when none was open (``<&-``), and
    what it says once done when closing it fails, as it does after a
    read: one of its own, so it is told apart from what another command
    of the line read. Any other input stays as it is, with nothing to
    say.

    Args:
        stdin (ByteSource | None): the input the line hands the command.
        name (str): the command.
    """
    line = closed_stdin_line(name)
    if not isinstance(stdin, UnreadableInput) or not stdin.closed or not line:
        return stdin, None
    own = UnreadableInput(closed=True)

    async def closing(io: IOResult) -> None:
        if not own.read:
            return
        if io.stderr_pieces is not None:
            io.add_stderr(line)
        else:
            io.stderr = await io.materialize_stderr() + line
        if io.exit_code == 0:
            io.exit_code = 1

    return own, closing


def cli_voice(prog: str) -> HandlerVoice:
    """The voice of a CLI leaf, installed or on a mount.

    Args:
        prog (str): the program and its verb path.
    """
    return HandlerVoice(
        fail=functools.partial(_leaf_failure, prog),
        passes=(CommandTimeoutError, MirageAbortError),
        splits=True,
    )


async def call_leaf(
    fn: Callable[..., Any],
    accessor: Accessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> Any:
    """Run a leaf handler, whether it was written ``async def`` or not.

    Async handlers run on the workspace loop. Synchronous Python handlers
    run in an owned thread so blocking SDK calls cannot stall the loop.
    Cancellation waits for that thread before releasing the session.

    Args:
        fn (Callable[..., Any]): the leaf's handler.
        accessor (Accessor): the install's accessor, or the mount's.
        paths (list[PathSpec]): the cwd-resolved path operands.
        texts (list[str]): the text operands.
        ctx (Context): the leaf's context, the one a command gets.
    """
    result = (
        fn(accessor, paths, texts, ctx)
        if inspect.iscoroutinefunction(fn)
        or inspect.iscoroutinefunction(getattr(fn, "__call__", None))
        else await run_blocking(fn, accessor, paths, texts, ctx)
    )
    if inspect.isawaitable(result):
        return await result
    return result


async def answered(body: Awaitable[CommandFnResult]) -> CommandOutput:
    """A leaf's answer, an empty one where it returned None.

    A mount command's None declines, so its mount tries the next
    handler; a leaf's None is its whole answer, an empty one.

    Args:
        body (Awaitable[CommandFnResult]): the started leaf call.
    """
    out = await body
    return out if out is not None else (None, IOResult())


async def run_handler(
    body: Awaitable[CommandFnResult],
    name: str,
    producer: Producer,
    voice: HandlerVoice,
    drop: Callable[[], Awaitable[None]] | None = None,
    scope: Callable[[CommandOutput], CommandOutput] | None = None,
    vfs: Files | None = None,
    eager: bool = False,
    closing: Callable[[IOResult], Awaitable[None]] | None = None,
) -> CommandFnResult:
    """Run one handler body: a mount command's, or a CLI leaf's.

    The body runs until it answers, or the line's deadline cancels it. A
    usage error is the
    handler's own words and exit code; any other failure is worded in
    the caller's voice, so the rest of the line keeps running. A handler
    that may have written past the dispatcher drops caches afterwards,
    whether it answered, failed (in its own words too), timed out or was
    cancelled, since its write may have landed either way, and again once
    an answer that streams has ended or been closed, since a stream does
    its work as it is pulled. An answer carries the producer the
    output limits resolve from and has its stream framed so a failure
    while it streams is worded too, and is ``steady`` unless the handler
    marked it ``paced``; a failure the runner framed carries
    no producer. None is the handler declining, which a mount's cascade
    reads as "try the next handler". Rows a handler hands over in place
    of stdout (``IOResult.rows``) lose those the session cannot see and
    are rendered here, inside the run, so this is the one place a
    command's output meets the session's hides.

    Args:
        body (Awaitable[CommandFnResult]): the started handler call.
        name (str): the command the handler runs as.
        producer (Producer): the facts the output guards resolve from.
        voice (HandlerVoice): how the caller words a failure.
        drop (Callable[[], Awaitable[None]] | None): drops the caches a
            write past the dispatcher leaves stale; None when the
            handler writes nothing or only through the dispatcher.
        scope (Callable[[CommandOutput], CommandOutput] | None): what the
            caller wraps an answer in before it is framed (a mount binds
            its recorder and revisions to the stream).
        vfs (Files | None): the handler's files, whose session's hides
            filter the rows it hands over; None filters none.
        eager (bool): the handler reads nothing, so its stream may be
            pulled ahead (``OutputStream.eager``).
        closing (Callable[[IOResult], Awaitable[None]] | None): what the
            command says once it is done, after any failure it met (the
            close of a standard input that was never open); None says
            nothing.
    """
    try:
        out = await _rendered(body, vfs, name)
    except (CommandTimeoutError, asyncio.CancelledError):
        if drop is not None:
            await drop()
        raise
    except Exception as exc:
        if drop is not None:
            await drop()
        if isinstance(exc, UsageError):
            return None, IOResult(
                exit_code=exc.exit_code, stderr=encode_text(f"{exc}\n")
            )
        if isinstance(exc, voice.passes):
            raise
        printed, stderr, code = voice.fail(exc)
        failed = IOResult(exit_code=code, stderr=stderr)
        if closing is not None:
            await closing(failed)
        return printed, failed
    if drop is not None:
        await drop()
    if out is None:
        return None
    source = out[0]
    stream, io = scope(out) if scope is not None else out
    io.producer = producer
    if stream is None or (isinstance(stream, bytes) and not voice.splits):
        if closing is not None:
            await closing(io)
        return stream, io
    pulled = framed(stream, io, voice, closing)
    lazy = not isinstance(stream, bytes)
    paced = any(
        isinstance(part, OutputStream) and part.paced
        for part in (source, stream)
    )

    async def close() -> None:
        await close_quietly(source)
        await close_quietly(stream)
        if drop is not None and lazy:
            await drop()

    return OutputStream(pulled, close, eager, paced, not paced), io


async def _rendered(
    body: Awaitable[CommandFnResult], vfs: Files | None, name: str
) -> CommandFnResult:
    """A handler's answer with the rows it handed over rendered: those
    the session cannot see dropped first.

    Args:
        body (Awaitable[CommandFnResult]): the started handler call.
        vfs (Files | None): the handler's files; None filters none.
        name (str): the command, for a handler that hands over both.
    """
    out = await body
    if out is None:
        return out
    stdout, io = out
    rows = io.rows
    if rows is None:
        return out
    if stdout is not None:
        await close_quietly(stdout)
        raise ValueError(f"{name}: hands over both rows and stdout")
    io.rows = None
    items = list(rows.items)
    if vfs is not None:
        reader = reader_of(vfs)
        items = [row for row in items if reader.visible(row.path)]
    return await rows.render(items), io


async def framed(
    source: ByteSource,
    io: IOResult,
    voice: HandlerVoice,
    closing: Callable[[IOResult], Awaitable[None]] | None = None,
) -> AsyncIterator[bytes]:
    """Keep a deferred failure on its command, after any emitted bytes,
    and what the command says once done after that.

    Args:
        source (ByteSource): the handler's output.
        io (IOResult): its result, finalized when the stream ends.
        voice (HandlerVoice): how the caller words the failure.
        closing (Callable[[IOResult], Awaitable[None]] | None): what the
            command says once its output has ended; None says nothing.
    """
    pulled: AsyncIterator[bytes]
    if voice.splits or isinstance(source, bytes):
        pulled = chunks(source)
    else:
        pulled = source
    try:
        try:
            async for chunk in pulled:
                yield chunk
        except voice.passes:
            raise
        except Exception as exc:
            printed, stderr, code = voice.fail(exc)
            if printed is not None:
                async for chunk in chunks(printed):
                    yield chunk
            io.stderr = await io.materialize_stderr() + stderr
            io.exit_code = code
            if io.output is not None:
                io.output.finish()
        if closing is not None:
            await closing(io)
    finally:
        await close_quietly(source)
