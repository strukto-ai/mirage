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
from collections.abc import AsyncIterator, Callable

from mirage.commands.builtin.generic_bind.adapter import GenericCommand
from mirage.commands.builtin.generic_bind.files import (
    command_files,
    dir_aware_stat,
    resolve_or_empty,
)
from mirage.commands.builtin.utils.operands import (
    operands_io,
    per_operand,
    say,
)
from mirage.commands.builtin.utils.stream import (
    resolve_source,
    stdin_stat,
    stdin_stream,
)
from mirage.commands.config import Context
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.standard import help_page
from mirage.core.api.base import BackendClient
from mirage.errors.constants import FS_ERRORS, READ_FAILURES
from mirage.errors.render import fs_error_line
from mirage.io.types import ByteSource, IOResult
from mirage.rs.errors import StreamRefusal
from mirage.rs.stream import close_stream, open_stream, run_stream
from mirage.shell.bytes import byte_view, encode_text, from_byte_view
from mirage.types import FileType, JsonValue, PathSpec, StatFn
from mirage.utils.quote import shell_quote_always

logger = logging.getLogger(__name__)


def _usage_block() -> str:
    """mirage's strings usage, from its ``Usage:`` line on, which binutils
    prints for an encoding or a radix it cannot read."""
    page = help_page("strings", SPECS["strings"]).decode()
    return page[page.index("Usage: ") :]


def _engine_config(fl: FlagView) -> dict[str, JsonValue] | None:
    """The engine's configuration, or None for an encoding or a radix
    binutils refuses.

    Args:
        fl (FlagView): the line's flags.
    """
    encoding = fl.as_str("encoding")
    order = fl.typed_order("radix", "o")
    radix = "o" if order[-1:] == ["o"] else fl.as_str("radix")
    if encoding is not None and (
        len(encoding) != 1 or encoding not in "sSblBL"
    ):
        return None
    if radix is not None and (len(radix) != 1 or radix not in "odx"):
        return None
    min_len = fl.as_text("bytes")
    separator = fl.as_text("output_separator")
    return {
        "min_len": min_len and byte_view(min_len),
        "encoding": encoding,
        "radix": radix,
        "whitespace": fl.as_bool("include_all_whitespace"),
        "separator": None if separator is None else byte_view(separator),
    }


def _directory_warning(path: PathSpec) -> str:
    """binutils' line for an operand that is a directory, which it
    stats before it reads.

    Args:
        path (PathSpec): the operand.
    """
    shown = shell_quote_always(path.raw_path or path.virtual)
    return f"strings: Warning: {shown} is a directory\n"


async def _until_failure(stdin: ByteSource | None) -> AsyncIterator[bytes]:
    """Standard input as binutils strings reads it: a read that fails
    ends it unreported, as its byte reader stops at an error as at the
    end of the input.

    Args:
        stdin (ByteSource | None): the input.
    """
    try:
        async for chunk in resolve_source(stdin):
            yield chunk
    except READ_FAILURES as exc:
        logger.debug("strings: standard input ends at %s", exc)


def _warning_read(
    read: Callable[[PathSpec], AsyncIterator[bytes]], io: IOResult
) -> Callable[[PathSpec], AsyncIterator[bytes]]:
    """``read``, but a directory found only by reading (one standing in
    for ``/dev/stdin``) is binutils' warning, said where it stands.

    Args:
        read (Callable[[PathSpec], AsyncIterator[bytes]]): opens one.
        io (IOResult): where the warning is said.
    """

    async def warned(path: PathSpec) -> AsyncIterator[bytes]:
        try:
            async for chunk in read(path):
                yield chunk
        except IsADirectoryError:
            await say(io, encode_text(_directory_warning(path)))
            io.exit_code = 1

    return warned


async def _readable(
    paths: list[PathSpec], stat: StatFn
) -> tuple[list[PathSpec], bytes]:
    """The operands strings reads, and its lines for the rest, worded as
    binutils words them: a missing file is ``No such file`` and a
    directory is a warning.

    Args:
        paths (list[PathSpec]): the operands.
        stat (StatFn): their stat.
    """
    readable: list[PathSpec] = []
    err = ""
    for path in paths:
        try:
            found = await stat(path)
        except FileNotFoundError:
            shown = shell_quote_always(path.raw_path or path.virtual)
            err += f"strings: {shown}: No such file\n"
            continue
        except IsADirectoryError:
            err += _directory_warning(path)
            continue
        except FS_ERRORS as exc:
            err += fs_error_line("strings", path, exc)
            continue
        if found.type == FileType.DIRECTORY:
            err += _directory_warning(path)
            continue
        readable.append(path)
    return readable, encode_text(err)


async def strings(
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[ByteSource | None, IOResult]:
    fl = FlagView(ctx.flags, spec=SPECS["strings"])
    config = _engine_config(fl)
    if config is None:
        return None, IOResult(exit_code=1, stderr=_usage_block().encode())
    # The engine refuses -n before any operand is touched, as binutils does.
    try:
        await close_stream(open_stream("strings", config))
    except StreamRefusal as refusal:
        return None, IOResult(
            exit_code=1, stderr=from_byte_view(f"{refusal.message}\n")
        )
    # binutils strings takes an operand `-` for -a, even after `--`, and
    # reads stdin only when no operand is left at all: one that named
    # nothing but `-` is its usage error.
    operands = [p for p in paths if p.raw_path != "-"]
    if paths and not operands:
        return None, IOResult(exit_code=1, stderr=_usage_block().encode())
    files = command_files(ctx, operands)
    resolved = await resolve_or_empty(files, operands)
    files.read_operands(resolved, stops=True)
    # binutils strings never reads `-` as stdin; only /dev/stdin is.
    stat = stdin_stat(dir_aware_stat(files, ctx), dash=False)
    readable, err = await _readable(resolved, stat)
    if err and not readable:
        return None, IOResult(exit_code=1, stderr=err)
    io = operands_io(err)
    read = _warning_read(stdin_stream(files.read, ctx.stdin, dash=False), io)
    names = iter(
        [p.raw_path or p.virtual for p in readable] or ["{standard input}"]
    )
    named = fl.as_bool("print_file_name")

    def each(source: ByteSource) -> AsyncIterator[bytes]:
        name = next(names)
        prefix = byte_view(encode_text(f"{name}: ")) if named else None
        return run_stream("strings", {**config, "prefix": prefix}, source)

    stdin = ctx.stdin if readable else _until_failure(ctx.stdin)
    return per_operand(readable, read, stdin, io, "strings", each), io


BUILDER = GenericCommand("strings", strings, read=True)
