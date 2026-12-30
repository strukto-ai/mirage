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

from collections.abc import AsyncIterator, Callable
from dataclasses import replace

from mirage.commands.builtin.generic_bind.adapter import (
    FactsFn,
    FilterStreamFn,
    GenericCommand,
)
from mirage.commands.builtin.generic_bind.builders import BUILDERS
from mirage.commands.builtin.generic_bind.files import Reading, with_reading
from mirage.commands.builtin.utils.paths import virtual_flags, virtual_key
from mirage.commands.registry import (
    CommandCatalog,
    command,
    registered_commands,
)
from mirage.commands.spec import SPECS
from mirage.commands.types import Command, CommandFnResult, Context
from mirage.core.api.base import BackendClient
from mirage.io.async_line_iterator import SharedInput
from mirage.io.cooperative import chunks
from mirage.io.types import (
    ByteSource,
    DeviceInput,
    DirectoryInput,
    IOResult,
    SizedInput,
    UnreadableInput,
)
from mirage.shell.console.pipe import inherit_pipe_reader
from mirage.types import LineFacts, PathSpec

_BY_NAME = {b.name: b for b in BUILDERS}


def rechunked(stdin: ByteSource) -> ByteSource:
    """Standard input cut into pieces with a yield between them; one read
    from a regular file keeps answering that file's stat, and a device,
    a directory or a descriptor no read can use, which hold no piece,
    stay themselves, a descriptor's directory (``exec < dir``) too, so a
    command still learns what is attached.

    Args:
        stdin (ByteSource): the command's standard input.
    """
    if isinstance(stdin, (DeviceInput, DirectoryInput, UnreadableInput)):
        return stdin
    if isinstance(stdin, SharedInput) and stdin.directory is not None:
        return stdin.directory
    pieces = chunks(stdin)
    inherit_pipe_reader(stdin, pieces)
    if isinstance(stdin, SharedInput) and stdin.fstat is not None:
        return SizedInput(pieces, stdin.fstat, stdin.path, stdin)
    return pieces


def _bind(
    builder: GenericCommand,
    vfs: str | None,
    stream: Callable[[Context, PathSpec], AsyncIterator[bytes] | None] | None,
) -> Command:
    # What the builder reads is cut into pieces unless it passes its input
    # through or cuts it itself.
    reading = Reading(
        split=not (builder.pass_through or builder.cuts_input), stream=stream
    )

    async def bound(
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> CommandFnResult:
        # The builder runs on the mount it runs on, its files read as
        # `reading` says. A run with no files has no workspace to reach and
        # is refused. Every call the builder makes through its files is the
        # dispatcher's, which judges each itself.
        if ctx.vfs is None:
            return None, IOResult(
                exit_code=1,
                stderr=f"{builder.name}: no workspace files\n".encode(),
            )
        # A builder that gives back what it leaves of a shared input cuts
        # it itself, so what it hands back takes the rest of the chunk it
        # stopped in.
        if (
            reading.split
            and ctx.stdin is not None
            and not (builder.gives_back and isinstance(ctx.stdin, SharedInput))
        ):
            # A RAM or cache read arrives as one whole chunk, over which a
            # scan that splits its buffer per line is quadratic and cannot
            # be cancelled until it ends; stdin is cut into pieces with a
            # yield between them, as each operand read is. A pass-through
            # builder (cat, head) keeps the producer's chunks: it writes a
            # pipe in the writes the producer made, so a write the reader's
            # close cuts short is its SIGPIPE, and a scan inside it splits
            # its own input. One that cuts its input itself (rg) keeps them
            # too.
            ctx = replace(ctx, stdin=rechunked(ctx.stdin))
        # The builder reaches every path through its files, so each is
        # keyed by its whole virtual path, as mirage's own commands are
        # handed them, even where a VFS registers this copy as its own.
        keyed = [virtual_key(p) for p in paths]
        ctx = replace(ctx, flags=virtual_flags(ctx.flags))
        with with_reading(ctx, reading) as run:
            return await builder.fn(client, keyed, texts, run)

    (registered,) = registered_commands(
        [
            command(
                builder.name,
                vfs=vfs,
                spec=SPECS[builder.name],
                aggregate=builder.aggregate,
                write=builder.write,
            )(bound)
        ]
    )
    return registered


# Every mount falls back to these after its VFS's own commands. Each reads
# and writes through the files of the command it runs (``ctx.vfs``), so one
# set serves the whole workspace.
GENERIC_COMMANDS = CommandCatalog(_bind(b, None, None) for b in BUILDERS)


def generic_reading(
    name: str,
    *,
    vfs: str | None = None,
    stream: (
        Callable[[Context, PathSpec], AsyncIterator[bytes] | None] | None
    ) = None,
) -> Command:
    """The generic command ``name`` registered for ``vfs``, each operand
    streamed by ``stream`` where it answers one (None keeps the
    dispatched read): ``/dev``'s endless ``cat`` and ``head``.

    Args:
        name (str): the command name.
        vfs (str | None): the backend it registers under.
        stream (Callable | None): what streams an operand, given the
            invocation's context and the path; an answer of None keeps
            the dispatched read.

    Raises:
        ValueError: no generic command has that name.
    """
    builder = _BY_NAME.get(name)
    if builder is None:
        raise ValueError(f"no generic command named {name!r}")
    if vfs is None and stream is None:
        return GENERIC_COMMANDS.require(name)
    return _bind(builder, vfs, stream)


def declared_facts(name: str) -> LineFacts | FactsFn:
    """What the generic command ``name`` declares a line of it does; a
    name with no generic command declares nothing (``LineFacts()``).

    Args:
        name (str): the command name.
    """
    builder = _BY_NAME.get(name)
    return LineFacts() if builder is None else builder.facts


def declared_stream(name: str) -> FilterStreamFn | None:
    """How a line of the generic command ``name`` reads off the stream it
    runs as when it reads nothing but its standard input; None for a
    name with no generic command, or one that declares none.

    Args:
        name (str): the command name.
    """
    builder = _BY_NAME.get(name)
    return None if builder is None else builder.filter_stream


def generic(name: str, *, vfs: str | None = None) -> Command:
    """The default command ``name``, which a mount runs when its VFS has
    no command of that name.

    A VFS that replaces a command hands what the replacement does not
    support to this one: ``generic("grep").fn(client, paths, texts,
    ctx)``. With ``vfs``, the same command registered for that backend.

    Args:
        name (str): the command name.
        vfs (str | None): the backend a copy registers under.

    Raises:
        ValueError: no generic command has that name.
    """
    return generic_reading(name, vfs=vfs)
