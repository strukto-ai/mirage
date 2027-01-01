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

from collections.abc import AsyncGenerator
from contextlib import aclosing

from mirage.io.types import IOResult
from mirage.io.yield_budget import YieldBudget
from mirage.rs.stream import close_stream, open_stream
from mirage.shell.bytes import encode_text
from mirage.shell.voice import shell_voice
from mirage.workspace.session.budget import env_exhausted, env_limit


async def printf_output(
    fmt: str,
    args: list[str],
    io: IOResult,
    program: bool = False,
    posix: bool = False,
    utf8: bool = False,
    voice: str = "bash: ",
    record: list[bytes] | None = None,
) -> AsyncGenerator[bytes, None]:
    """Format raw shell arguments through the shared bounded engine.

    The output comes out as the engine drains it, one bounded step at a
    time, so a wide field or a long reuse of the format is never held
    whole, and a reader that stops early stops the engine. A diagnostic
    reaches a reader keeping errors among the output where the engine
    wrote it (``stderr_pieces``), and lands on ``io`` once otherwise, and
    the status settles as the output ends, or as its reader stops: the
    status the format reached, unless an output limit set one first.

    Args:
        fmt (str): Format text, including shell byte escapes.
        args (list[str]): Raw argument text.
        io (IOResult): where the status and stderr settle.
        program (bool): Use the program's numeric diagnostics.
        posix (bool): Suppress program character-constant warnings.
        utf8 (bool): Read quoted numeric constants as UTF-8 characters.
        voice (str): How the builtin leads a diagnostic, read when the
            builtin ran rather than when its output drains.
        record (list[bytes] | None): Collects every diagnostic, for a
            caller's own record of what the command said.
    """
    stream = open_stream(
        "printf",
        {
            "mode": "program" if program else "builtin",
            "posix": posix,
            "argument_count": len(args),
            "utf8": utf8,
            "voice": voice,
        },
    )
    budget = YieldBudget()
    errors: list[bytes] = []

    def heard() -> None:
        if err := stream.take_stderr():
            errors.append(err)
            if record is not None:
                record.append(err)

    def said() -> None:
        if errors and io.stderr_pieces is not None:
            io.stderr_pieces.append(b"".join(errors))
            errors.clear()

    try:
        for index, text in enumerate([fmt, *args]):
            for at in range(0, len(text), 4096):
                stream.feed_input(index, encode_text(text[at : at + 4096]))
                await budget.run()
            stream.end_input(index)
            await budget.run()
        output = stream.finish()
        heard()
        if output:
            said()
            yield output
        while stream.busy():
            output = stream.drain()
            heard()
            if output:
                said()
                yield output
            await budget.run()
    finally:
        io.add_stderr(b"".join(errors))
        if not io.exit_code:
            io.exit_code = stream.status()
        await close_stream(stream)


async def run_printf(
    fmt: str,
    args: list[str],
    program: bool = False,
    posix: bool = False,
    utf8: bool = False,
) -> tuple[bytes, bytes, int]:
    """``printf_output`` collected whole, for ``printf -v``: no more of it
    than a variable may hold.

    Args:
        fmt (str): Format text, including shell byte escapes.
        args (list[str]): Raw argument text.
        program (bool): Use the program's numeric diagnostics.
        posix (bool): Suppress program character-constant warnings.
        utf8 (bool): Read quoted numeric constants as UTF-8 characters.
    """
    io = IOResult()
    output: list[bytes] = []
    limit = env_limit()
    size = 0
    async with aclosing(
        printf_output(fmt, args, io, program, posix, utf8, shell_voice())
    ) as parts:
        async for part in parts:
            size += len(part)
            if limit is not None and size > limit:
                raise env_exhausted(limit + 1, limit)
            output.append(part)
    stderr = io.stderr if isinstance(io.stderr, bytes) else b""
    return b"".join(output), stderr, io.exit_code
