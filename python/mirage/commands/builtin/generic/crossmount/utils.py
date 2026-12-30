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
import dataclasses
import functools
import logging
from collections import deque
from collections.abc import AsyncGenerator, AsyncIterator, Callable, Mapping
from contextlib import aclosing
from typing import Any

from mirage.commands.builtin.constants import OPERAND_CONCURRENCY
from mirage.commands.builtin.generic.cp.types import TransferLinks
from mirage.commands.builtin.generic.crossmount.types import (
    Cmd,
    CrossResult,
    OperandRun,
    RunSingle,
)
from mirage.commands.builtin.generic.grep import (
    parse_flags as parse_grep_flags,
)
from mirage.commands.builtin.generic.rev import RevResult
from mirage.commands.builtin.generic.rg import (
    between_files as rg_between_files,
)
from mirage.commands.builtin.generic.rg import parse_flags as parse_rg_flags
from mirage.commands.builtin.generic_bind.files import dispatched_call
from mirage.commands.builtin.grep_binary import group_line
from mirage.commands.builtin.utils.paths import virtual_key
from mirage.commands.builtin.utils.stream import is_stdin
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import FlagValue
from mirage.commands.spec.usage import read_fail_exit_code
from mirage.context.session_context import current_caller, with_caller
from mirage.errors.classify import classify
from mirage.errors.constants import FS_ERRORS, OPERAND_CONDITIONS
from mirage.errors.fs import strerror_of
from mirage.errors.render import fs_error_line
from mirage.errors.types import (
    GlobLimitError,
    SearchIndexError,
    StoreError,
    WalkLimitError,
)
from mirage.io import IOResult
from mirage.io.cooperative import chunks as byte_chunks
from mirage.io.stream import (
    OutputStream,
    close_quietly,
    discard_streams,
    ensure_stream,
)
from mirage.io.types import ByteSource, PathRecord, materialize
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec, PrimitiveCopy, ReaddirFn, StatFn
from mirage.utils.errors import CycleError
from mirage.view.types import LinkView
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.dispatcher.search_batch import ends_command

logger = logging.getLogger(__name__)


def _store_failure(exc: Exception, path: PathSpec) -> Exception:
    """What a failure becomes in a run over several mounts: a store's own
    is a ``StoreError`` at its path. One the command line has a word for, a
    limit, and one that ends the command stay as they are.

    Args:
        exc (Exception): what the call raised.
        path (PathSpec): the path it was made for.
    """
    if (
        isinstance(exc, (GlobLimitError, SearchIndexError, WalkLimitError))
        or classify(exc) in OPERAND_CONDITIONS
        or ends_command(exc)
    ):
        return exc
    logger.debug("the store of %s failed", path.virtual, exc_info=exc)
    failure = StoreError(path.virtual, strerror_of(exc))
    failure.__cause__ = exc
    return failure


async def _stream_naming_failures(
    source: AsyncIterator[bytes], path: PathSpec
) -> AsyncIterator[bytes]:
    try:
        async for chunk in source:
            yield chunk
    except Exception as exc:
        raise _store_failure(exc, path)


def naming_failures(dispatch: DispatchFn) -> DispatchFn:
    """``dispatch`` for one run over several mounts, which reports a store
    that fails as it does a missing file and goes on with the others. A run
    on one mount ends at such a failure, and the fan-out goes on from there.
    A walk refused beforehand (``before_full_walk``) ends the command in the
    refusal's own words.

    Args:
        dispatch (DispatchFn): Workspace operation dispatcher.
    """

    async def named(
        name: str, path: PathSpec, /, **kwargs: Any
    ) -> tuple[Any, IOResult]:
        try:
            answer, io = await dispatch(name, path, **kwargs)
        except Exception as exc:
            if name == "before_full_walk":
                raise
            raise _store_failure(exc, path)
        if name == "read" and hasattr(answer, "__aiter__"):
            answer = OutputStream(
                _stream_naming_failures(answer, path),
                functools.partial(close_quietly, answer),
            )
        return answer, io

    return named


def parent_followed(reader: NamespaceReader, virtual: str) -> str:
    """A path with the links above its final name followed and the name
    kept as it is, where a call on the name itself lands; a loop above it
    leaves the path as typed, for the call to meet.

    Args:
        reader (NamespaceReader): the links as the session sees them.
        virtual (str): absolute virtual path.
    """
    try:
        return reader.follow_parent(virtual)
    except CycleError as exc:
        logger.debug("a link loop stands above %s: %s", virtual, exc)
        return virtual


def file_stream_op(
    dispatch: DispatchFn,
) -> Callable[[PathSpec], AsyncIterator[bytes]]:
    """A streamed reader over the dispatcher, whose read refuses a
    directory with EISDIR itself.

    Mirrors ``fileStreamOp``.

    Args:
        dispatch (DispatchFn): Workspace operation dispatcher.
    """

    async def stream(path: PathSpec) -> AsyncIterator[bytes]:
        source = ensure_stream(
            await dispatched_call(dispatch, "read", path, stream=True)
        )
        try:
            async for chunk in source:
                yield chunk
        finally:
            await close_quietly(source)

    return stream


async def relay_write(
    dispatch: DispatchFn, path: PathSpec, data: ByteSource
) -> None:
    """Write one whole file on the mount that owns it.

    The dispatcher every generic writes through, which the transfer
    commands call with ``data=`` and the archivers call positionally.

    Args:
        dispatch (DispatchFn): Workspace operation dispatcher.
        path (PathSpec): The file to write.
        data (bytes): Its entire content.
    """
    await dispatched_call(dispatch, "write", path, data=data)


async def _relay_copy(
    dispatch: DispatchFn, src: PathSpec, dst: PathSpec
) -> None:
    """Copy one file store to store, from its mount onto ``dst``'s.

    The dispatcher judges the source as a read and the destination as a
    create, and answers EXDEV when the destination's store cannot copy
    from the source's.

    Args:
        dispatch (DispatchFn): Workspace operation dispatcher.
        src (PathSpec): The file.
        dst (PathSpec): Where it goes.
    """
    await dispatched_call(dispatch, "copy", src, dst=dst)


async def operand_output(
    cmd_name: str, scope: PathSpec, out: ByteSource | None, io: IOResult
) -> AsyncGenerator[bytes, None]:
    """One operand's run output, a bounded chunk at a time.

    A lazy stream can fail on first pull (head/tail opening the operand
    mid-drain); that is reported on the run as the native run would
    report it, and the remaining operands go on.

    Args:
        cmd_name (str): the command the run ran.
        scope (PathSpec): its operand.
        out (ByteSource | None): its output.
        io (IOResult): its result, amended when the output fails.
    """
    try:
        async with aclosing(byte_chunks(out or b"")) as source:
            async for data in source:
                yield data
    except FS_ERRORS as exc:
        await io.append_stderr(
            encode_text(fs_error_line(cmd_name, scope, exc))
        )
        # The command's own code for a failed read, not the catch-all: a
        # lazy operand that fails here is the same failure the single-mount
        # run reports eagerly, and it must answer the same number.
        io.exit_code = read_fail_exit_code(cmd_name, exc)


async def run_operands(
    run_single: RunSingle,
    cmd_name: str,
    scopes: list[PathSpec],
    texts: list[str],
    flag_kwargs: dict[str, FlagValue],
) -> list[OperandRun]:
    """Run one native single-mount command per operand, in operand order.

    Each operand executes on its owning mount through ``run_single`` (which
    also expands the operand's glob natively). Output is materialized and
    the lazy exit code synced, so combiners see final values.

    Args:
        run_single (RunSingle): Executor-injected single-mount runner.
        cmd_name (str): Command to run for every operand.
        scopes (list[PathSpec]): Path operands in command-line order.
        texts (list[str]): Positional text operands shared by every run.
        flag_kwargs (dict): Flags shared by every run.
    """
    results: list[OperandRun] = []
    for scope in scopes:
        out, io = await run_single(cmd_name, [scope], texts, flag_kwargs)
        chunks = [
            chunk async for chunk in operand_output(cmd_name, scope, out, io)
        ]
        results.append(OperandRun(scope, b"".join(chunks), io))
    return results


async def merge_operand_ios(
    results: list[OperandRun], exit_code: int
) -> IOResult:
    """Merge per-operand IOResults in operand order under one exit code.

    Args:
        results (list[OperandRun]): Per-operand runs from ``run_operands``.
        exit_code (int): Combined exit code (each family has its own rule).
    """
    io = IOResult()
    for run in results:
        io = await io.merge(run.io)
    io.exit_code = exit_code
    # A merge keeps the last run's records; the operands' records are
    # wanted together and in order, since find's actions run once over
    # all of them at the command boundary (`-exec {} +` is one batch
    # across start points, as in GNU), each under its own operand. One
    # run without them means the whole selection is unstructured.
    io.records = (
        [
            dataclasses.replace(record, run=position)
            for position, run in enumerate(results)
            for record in run.io.records or []
        ]
        if all(run.io.records is not None for run in results)
        else None
    )
    return io


def run_separator(cmd_name: str, flags: Mapping[str, FlagValue]) -> bytes:
    """What sets one run's grep or rg output off from the next's.

    Both print a separator between one file's context and the next file's
    (rg's own, or none under --no-context-separator), and rg a blank line
    between --heading groups, so the runs a line splits into join the way
    one run would. Nothing for any other output, a plain line stream.

    Args:
        cmd_name (str): the command the runs ran.
        flags (Mapping[str, FlagValue]): its flags.
    """
    if cmd_name == Cmd.RG:
        fl = FlagView(flags, spec=SPECS[Cmd.RG])
        return rg_between_files(parse_rg_flags(fl))
    if cmd_name == Cmd.GREP:
        fl = FlagView(flags, spec=SPECS[Cmd.GREP])
        return group_line(parse_grep_flags(fl, never_match=False))
    return b""


def flat_scopes(scopes: list[PathSpec]) -> list[PathSpec]:
    # Address by full virtual path so a generic sees one flat namespace;
    # the relayed primitives route each full path to its mount.
    return [virtual_key(s) for s in scopes]


def stat_op(dispatch: DispatchFn) -> StatFn:
    """Bind stat to the dispatcher for a path on any mount.

    Args:
        dispatch (DispatchFn): Workspace operation dispatcher.
    """
    return functools.partial(dispatched_call, dispatch, "stat")


def readdir_op(dispatch: DispatchFn) -> ReaddirFn:
    """Bind a walk's directory reader to the mount serving each path.

    Args:
        dispatch (DispatchFn): Workspace operation dispatcher.
    """

    async def readdir(
        path: PathSpec, nofollow: bool = False, limit: int | None = None
    ) -> list[str]:
        options: dict[str, int | bool] = {}
        if nofollow:
            options["nofollow"] = True
        if limit is not None:
            options["limit"] = limit
        names: list[str] = await dispatched_call(
            dispatch, "readdir", path, **options
        )
        return names

    return readdir


def transfer_primitives(dispatch: DispatchFn) -> PrimitiveCopy:
    """Dispatch-relayed primitives shared by cp, mv and link targets.

    Args:
        dispatch (DispatchFn): Workspace operation dispatcher.
    """
    return PrimitiveCopy(
        read=file_stream_op(dispatch),
        write=functools.partial(relay_write, dispatch),
        copy=functools.partial(_relay_copy, dispatch),
        mkdir=functools.partial(dispatched_call, dispatch, "mkdir"),
        readdir=readdir_op(dispatch),
    )


def transfer_links_of(
    links: LinkView,
    dispatch: DispatchFn,
    cwd: str,
    owns: Callable[[str], bool] | None = None,
) -> TransferLinks:
    """Namespace links with the dispatcher primitives shared by cp and mv.

    Args:
        links (LinkView): the namespace's symlink facts.
        dispatch (DispatchFn): the dispatcher.
        cwd (str): the directory a typed operand resolves against.
        owns (Callable[[str], bool] | None): whether the command's mount
            serves a path; None where every path is its own.
    """
    return TransferLinks(
        links=links,
        dispatch=dispatch,
        cwd=cwd,
        relay=transfer_primitives(dispatch),
        relay_stat=stat_op(dispatch),
        owns=owns,
    )


async def stream_operands(
    run_single: RunSingle,
    cmd_name: str,
    scopes: list[PathSpec],
    texts: list[str],
    flags: dict[str, FlagValue],
    separator: bytes = b"",
) -> tuple[ByteSource, IOResult]:
    """Stream ordered native reads with at most four open invocations.

    Only independent read families use this path. Later handlers may prepare
    while the current stream is consumed; their streams are not pulled ahead.
    Closing or cancelling the consumer cancels preparations and discards every
    opened stream, including one that finished preparing during cancellation.
    The returned result settles as the stream drains, as any lazy command's
    does: its exit code is final once the stream is exhausted, and the runs'
    records (find's matches) join, in operand order, once the last has
    drained.

    Args:
        run_single (RunSingle): Executor-injected single-mount runner.
        cmd_name (str): Command to run for every operand.
        scopes (list[PathSpec]): Path operands in command-line order.
        texts (list[str]): Positional text operands shared by every run.
        flags (dict[str, FlagValue]): Flags shared by every run.
        separator (bytes): What sets one operand's output off from the
            next's (head and tail headers).
    """
    io = IOResult()

    async def stream() -> AsyncIterator[bytes]:
        pending: deque[tuple[PathSpec, asyncio.Task[CrossResult]]] = deque()
        operands = iter(scopes)
        printed = False
        records: list[list[PathRecord] | None] = []

        async def execute(scope: PathSpec) -> CrossResult:
            return await run_single(cmd_name, [scope], texts, flags)

        def start() -> None:
            scope = next(operands, None)
            if scope is not None:
                pending.append(
                    (
                        scope,
                        asyncio.create_task(execute(scope)),
                    )
                )

        concurrency = (
            1 if any(is_stdin(p) for p in scopes) else OPERAND_CONCURRENCY
        )
        for _ in range(concurrency):
            start()
        try:
            while pending:
                scope, task = pending[0]
                out, branch = await task
                pending.popleft()
                first = True
                try:
                    async with aclosing(
                        operand_output(cmd_name, scope, out, branch)
                    ) as source:
                        async for data in source:
                            if not data:
                                continue
                            if first and printed and separator:
                                yield separator
                            first = False
                            printed = True
                            yield data
                finally:
                    # Merged even when the reader stops inside this run, so
                    # what the run reported is not lost.
                    io.stderr = await materialize(
                        io.stderr
                    ) + await materialize(branch.stderr)
                    io.exit_code = max(io.exit_code, branch.exit_code)
                    if branch.decision is not None:
                        io.decision = branch.decision
                    records.append(branch.records)
                if isinstance(branch, RevResult) and branch.fatal_input:
                    break
                start()
            io.records = (
                [
                    dataclasses.replace(record, run=position)
                    for position, found in enumerate(records)
                    for record in found or []
                ]
                if all(found is not None for found in records)
                else None
            )
        finally:
            for _, task in pending:
                if not task.done():
                    task.cancel()
            settled = await asyncio.gather(
                *(task for _, task in pending), return_exceptions=True
            )
            for result in settled:
                if isinstance(result, tuple):
                    out, branch = result
                    await discard_streams(out, branch.stderr)

    return with_caller(stream(), current_caller()), io
