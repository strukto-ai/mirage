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

import functools

from mirage.commands.cli.functions.call import call_function
from mirage.commands.cli.functions.constants import NAME
from mirage.commands.cli.functions.errors import FunctionsError
from mirage.commands.cli.functions.scan import scan
from mirage.commands.cli.functions.types import FunctionsSource, ScriptFunction
from mirage.commands.cli.source import command_clash, flag_leaf, inputs_note
from mirage.commands.cli.types import CLI, CLIHandler, FlagInput
from mirage.commands.spec.types import CommandSpec


def leaf(
    function: ScriptFunction,
) -> tuple[CommandSpec, tuple[FlagInput, ...]]:
    """One function's subcommand, taking one option per argument: its
    name with dashes, its description, and its options.

    Args:
        function (ScriptFunction): the function.

    Raises:
        FunctionsError: an argument has no usable option name.
    """
    try:
        return flag_leaf(
            function.name.replace("_", "-"),
            function.description,
            function.input_schema,
        )
    except ValueError as error:
        raise FunctionsError(f"function {function.name!r}: {error}") from None


def build_cli(source: FunctionsSource) -> CLI:
    """The CLI a script file's functions become, one subcommand a
    function.

    Args:
        source (FunctionsSource): the file's text and its functions.

    Raises:
        FunctionsError: two functions become the same subcommand, or an
            argument has no usable option name.
    """
    clash = command_clash(
        [(one.name, one.name.replace("_", "-")) for one in source.functions],
        "function",
    )
    if clash is not None:
        raise FunctionsError(clash)
    leaves = [leaf(one) for one in source.functions]
    return CLI(
        spec=CommandSpec(
            name=NAME,
            epilog=inputs_note(True),
            subcommands=tuple(spec for spec, _ in leaves),
        ),
        handlers={
            spec.name: CLIHandler(
                fn=functools.partial(
                    call_function, source.source, one, inputs
                ),
                write=True,
            )
            for one, (spec, inputs) in zip(source.functions, leaves)
        },
        functions=source,
    )


def functions_cli(source: str) -> CLI:
    """Read a Python file's functions and build their CLI: each public
    function at the file's top level is a subcommand that takes one
    option per argument, and a function a program calls.

    Install it with ``ws.register_cli(name, cli)``.

    Args:
        source (str): the file's text.

    Raises:
        FunctionsError: the file defines no function, or its functions
            cannot be made into a CLI.
    """
    return build_cli(FunctionsSource(source, scan(source)))
