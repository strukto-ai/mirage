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
import logging
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping
from contextlib import aclosing

from mirage.accessor.base import Accessor
from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
    file_size,
    resolve_or_empty,
)
from mirage.commands.builtin.utils.operands import (
    errors_first,
    normalized_read,
    report_fs_error,
    reported_stream,
    split_readable,
)
from mirage.commands.builtin.utils.stream import (
    is_stdin,
    ranged_stream,
    resolve_source,
    stdin_stat,
    stdin_stream,
)
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_error
from mirage.errors.types import FsCondition
from mirage.io.spool import ByteSpool
from mirage.io.types import ByteSource, IOResult, materialize
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import OpenStream, Served, open_stream, serve_requests
from mirage.shell.bytes import byte_view, utf8_locale
from mirage.types import JsonValue, PathSpec, ReadStreamFn

logger = logging.getLogger(__name__)

# The first window a ranged operand is read in, the engine's own block,
# and the last: each next one four times larger, as an object store's
# reads grow.
FIRST_WINDOW = 64 * 1024
LAST_WINDOW = 8 * 1024 * 1024


class _Unread(Exception):
    """A ranged operand's read failed; the operand ends there.

    Args:
        error (OSError): the read's failure.
    """

    def __init__(self, error: OSError) -> None:
        super().__init__(str(error))
        self.error = error


class _Spooled:
    """The input in hand, held whole, which the engine reads back a block
    at a time and has written out a record at a time.

    Args:
        errors (ByteSpool): what the engine says, shared by every input.
    """

    def __init__(self, errors: ByteSpool) -> None:
        self.spool = ByteSpool()
        self.errors = errors

    async def serve(
        self, request: Mapping[str, JsonValue], data: bytes
    ) -> Served:
        offset, size = request["offset"], request["size"]
        assert isinstance(offset, int) and isinstance(size, int)
        if request["op"] == "emit":
            return Served({}, output=self.spool.stream(offset, size))
        return Served({}, await self.spool.read(offset, size))


class _Ranged:
    """A file read where the engine asks, from its end back, as GNU's tac
    reads a regular file: each read is answered from a window of the file
    that ends where the read does, the first size twice (all a pipe's
    writer reads once its reader left) and every next window four times
    the last up to ``LAST_WINDOW``, so a reader that takes the last
    records costs about their bytes, and a whole reversal a few reads.

    Args:
        read (ReadStreamFn): ``read(path, offset=, size=)``.
        path (PathSpec): the file.
        size (int): its length.
        errors (ByteSpool): what the engine says, shared by every input.
    """

    def __init__(
        self,
        read: ReadStreamFn,
        path: PathSpec,
        size: int,
        errors: ByteSpool,
    ) -> None:
        self.read = read
        self.path = path
        self.size = size
        self.errors = errors
        self.start = size
        self.held = b""
        self.width = FIRST_WINDOW
        self.grows = False

    def _holds(self, offset: int, end: int) -> bool:
        return self.start <= offset and end <= self.start + len(self.held)

    async def serve(
        self, request: Mapping[str, JsonValue], data: bytes
    ) -> Served:
        offset, size = request["offset"], request["size"]
        assert isinstance(offset, int) and isinstance(size, int)
        end = offset + size
        if request["op"] == "emit":
            if self._holds(offset, end):
                held = self.held[offset - self.start : end - self.start]
                return Served({}, output=held)
            return Served({}, output=self._emitted(offset, end))
        if not self._holds(offset, end):
            first = max(0, end - max(size, self.width))
            if self.grows:
                self.width = min(self.width * 4, LAST_WINDOW)
            self.grows = True
            try:
                held = await materialize(
                    ranged_stream(self.read, self.path, first, end)
                )
            except FS_ERRORS as exc:
                raise _Unread(exc) from exc
            if len(held) != end - first:
                # The file is shorter than its stat said: it changed.
                raise _Unread(fs_error(self.path, FsCondition.EIO))
            self.start, self.held = first, held
        return Served({}, self.held[offset - self.start : end - self.start])

    async def _emitted(self, offset: int, end: int) -> AsyncIterator[bytes]:
        sent = 0
        try:
            async with aclosing(
                ranged_stream(self.read, self.path, offset, end)
            ) as source:
                async for chunk in source:
                    sent += len(chunk)
                    yield chunk
        except FS_ERRORS as exc:
            raise _Unread(exc) from exc
        if sent != end - offset:
            # The file is shorter than its stat said: it changed.
            raise _Unread(fs_error(self.path, FsCondition.EIO))


async def _reversed(
    engine: OpenStream,
    inputs: list[ByteSource | tuple[PathSpec, int]],
    io: IOResult,
    read: ReadStreamFn,
) -> AsyncIterator[bytes]:
    """Each input reversed in turn: a file of known length read where the
    engine asks (``_Ranged``), any other held whole first; a ranged read
    that fails ends its file, reported as a read that fails is, and the
    next input goes on; running out of memory ends the run, exit 1."""
    errors = ByteSpool()
    try:
        for given in inputs:
            if isinstance(given, tuple):
                path, size = given
                host = _Ranged(read, path, size, errors)
                engine.begin({"size": size})
                try:
                    async with aclosing(
                        serve_requests(engine, host)
                    ) as output:
                        async for chunk in output:
                            yield chunk
                except _Unread as failed:
                    await report_fs_error(io, "tac", path, failed.error)
            else:
                spooled = _Spooled(errors)
                async with ByteSpool() as spooled.spool:
                    await spooled.spool.fill(given)
                    engine.begin({"size": spooled.spool.size})
                    async with aclosing(
                        serve_requests(engine, spooled)
                    ) as output:
                        async for chunk in output:
                            yield chunk
            if engine.status():
                break
    finally:
        if engine.status():
            io.exit_code = 1
            io.stderr = await materialize(io.stderr) + await materialize(
                await errors.output()
            )
        await errors.close()


async def _ranged_size(
    path: PathSpec,
    size_of: Callable[[PathSpec], Awaitable[int | None]],
    ranged: bool,
) -> int | None:
    """A file operand's length where it can be read where tac asks, None
    for one read whole first: standard input, a backend that reads no
    byte ranges, and what ``file_size`` gives no size for (a device or a
    pipe, a file of no known length, a version the line pins, one the
    read cache holds, an empty file a store with permission bits may
    still refuse, a length that moved since the listing).

    Args:
        path (PathSpec): the operand.
        size_of (Callable[[PathSpec], Awaitable[int | None]]): the
            command's ``file_size``.
        ranged (bool): the backend reads byte ranges.
    """
    if not ranged or is_stdin(path):
        return None
    return await size_of(path)


async def tac(
    accessor: Accessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, spec=SPECS["tac"])
    separator = fl.as_str("separator")
    try:
        engine = open_stream(
            "tac",
            {
                "separator": separator and byte_view(separator),
                "before": fl.as_bool("before"),
                "regex": fl.as_bool("regex"),
                "utf8": utf8_locale(ctx.env),
            },
        )
    except StreamRefusal as refusal:
        return None, IOResult(
            exit_code=1, stderr=f"{refusal.message}\n".encode()
        )
    files = command_files(ctx, paths)
    resolved = await resolve_or_empty(files, paths)
    stat = stdin_stat(dir_aware_stat(files, ctx))
    readable, err = await split_readable(resolved, stat, "tac")
    if err and not readable:
        return None, IOResult(exit_code=1, stderr=err)
    io = IOResult()
    read = normalized_read(stdin_stream(files.read, ctx.stdin))
    ranged = files.answers("read_range")
    size_of = file_size(files, ctx, opened=True)
    inputs: list[ByteSource | tuple[PathSpec, int]] = []
    for path in readable:
        try:
            size = await _ranged_size(path, size_of, ranged)
        except FS_ERRORS as exc:
            # The operand went since it was checked: read whole, its read
            # fails in its turn, as one that fails does.
            logger.debug("tac: %s went before it was measured: %s", path, exc)
            size = None
        inputs.append(
            (path, size)
            if size is not None
            else reported_stream(read(path), io, path, "tac")
        )
    if not inputs:
        inputs.append(resolve_source(ctx.stdin))
    return await errors_first(
        (_reversed(engine, inputs, io, files.read), io), err
    )


BUILDER = GenericCommand("tac", tac, read=True)
