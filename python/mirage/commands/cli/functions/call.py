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

import re

from mirage.commands.cli.functions.constants import (
    ARGUMENTS,
    AWAITED,
    CALL,
    CALLED,
    INTERPRETER,
)
from mirage.commands.cli.functions.types import ScriptFunction
from mirage.commands.cli.operand import flag_object
from mirage.commands.cli.types import FlagInput
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.api.base import BackendClient
from mirage.core.render.json import ecma_json_text
from mirage.io.types import IOResult
from mirage.shell.bytes import encode_text
from mirage.shell.join import shell_join
from mirage.types import JsonValue, PathSpec


def program(
    source: str, function: ScriptFunction, arguments: dict[str, JsonValue]
) -> str:
    """The program one call of a file's function runs: the file's text,
    then the call with its keyword arguments written in as a JSON string,
    an ``async def`` run by ``asyncio.run`` so CPython runs it as Monty
    does, what it returned printed. A call restores typed containers
    after decoding JSON, using unpacking for sets and tuples and the
    ``frozenset`` builtin for frozen sets. Its own names start with enough
    underscores to avoid a file's helpers such as ``_json``. Arguments stay
    in the program rather than in ``argv``.

    Args:
        source (str): the file's text.
        function (ScriptFunction): the function to call.
        arguments (dict[str, JsonValue]): its keyword arguments.
    """
    names = set(re.findall(r"\{p\}(\w+)", CALL + ARGUMENTS + AWAITED))
    prefix = "_"
    while any(prefix + name in source for name in names):
        prefix += "_"
    written = ecma_json_text(ecma_json_text(arguments))
    decoded = f"{prefix}json.loads({written})"
    casts = "".join(
        cast + "\n"
        for name, cast in function.conversions.items()
        if name in arguments
    )
    prepare = ""
    if casts:
        prepare = ARGUMENTS.format(p=prefix, decoded=decoded) + casts.replace(
            "{p}", prefix
        )
        decoded = f"{prefix}args"
    call = CALLED.format(name=function.name, arguments=decoded)
    if function.awaits:
        call = AWAITED.format(called=call, p=prefix)
    return f"{source}\n{CALL.format(prepare=prepare, call=call, p=prefix)}"


async def call_function(
    source: str,
    function: ScriptFunction,
    inputs: tuple[FlagInput, ...],
    client: BackendClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Run one function of a script file with the object its options
    describe, as a program on the interpreter the session's ``python3``
    is, so the file reads the workspace and calls its commands as any
    program there does.

    Args:
        source (str): the file's text.
        function (ScriptFunction): the function.
        inputs (tuple[FlagInput, ...]): the subcommand's options.
        client (BackendClient): unused; the file reaches what it needs
            itself.
        paths (list[PathSpec]): unused; a function takes no path.
        texts (list[str]): none; a function takes options.
        ctx (Context): the command context.
    """
    name = function.name.replace("_", "-")
    try:
        arguments = flag_object(inputs, FlagView(ctx.flags, ctx.spec), texts)
    except ValueError as error:
        return None, IOResult(
            exit_code=2, stderr=encode_text(f"{name}: {error}\n")
        )
    if ctx.shell is None:
        said = f"{name}: needs a session to run in\n"
        return None, IOResult(exit_code=1, stderr=encode_text(said))
    ran = await ctx.shell(
        shell_join([INTERPRETER, "-c", program(source, function, arguments)])
    )
    return await ran.materialize_stdout(), IOResult(
        exit_code=ran.exit_code, stderr=await ran.materialize_stderr()
    )
