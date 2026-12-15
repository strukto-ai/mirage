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

from collections.abc import Mapping

from mirage.commands.cli.functions.constants import OUTPUT
from mirage.commands.cli.functions.docstring import cleaned, described
from mirage.commands.cli.functions.errors import FunctionsError
from mirage.commands.cli.functions.schema import (
    conversion_of,
    literal_value,
    schema_of,
)
from mirage.commands.cli.functions.syntax import read_module
from mirage.commands.cli.functions.tokens import joined_string
from mirage.commands.cli.functions.types import (
    Definition,
    ParameterKind,
    ScriptFunction,
    Unstated,
)
from mirage.types import JsonValue


def scan(source: str) -> tuple[ScriptFunction, ...]:
    """Every public function a Python file defines at its top level, as
    the command it becomes, held to what an MCP server asks of a tool.

    The file is read as Python reads it (``read_module``), without
    running it. A public function is a ``def`` or ``async def`` statement
    at the top level whose name does not open with ``_``. Its docstring
    is the tool's description, and it must have one. Each parameter is a
    keyword argument: its annotation gives its schema (``schema_of``), a
    default makes it optional and, as a literal, is its schema's
    default, and the docstring's ``Args:`` section describes it.

    Args:
        source (str): the file's text.

    Raises:
        FunctionsError: the file does not read, binds ``print`` with a
            ``def`` or an import, defines no function or one twice, or a
            function is decorated, has no docstring,
            takes ``*args``, ``**kwargs``, a positional-only parameter
            or one whose name opens with ``_``, or describes in ``Args:``
            a parameter it does not take.
    """
    module = read_module(source)
    if OUTPUT in module.imports or any(
        one.name == OUTPUT for one in module.definitions
    ):
        raise FunctionsError(
            f"the file binds {OUTPUT!r} at its top level, which a call "
            "prints its answer with"
        )
    found: dict[str, ScriptFunction] = {}
    for definition in module.definitions:
        if definition.name.startswith("_"):
            continue
        if definition.name in found:
            raise FunctionsError(
                f"function {definition.name!r} is defined twice"
            )
        found[definition.name] = _script_function(definition, module.imports)
    if not found:
        raise FunctionsError("the file defines no functions")
    return tuple(found.values())


def _script_function(
    definition: Definition, imports: Mapping[str, str]
) -> ScriptFunction:
    name = definition.name
    if definition.decorated:
        raise FunctionsError(
            f"function {name!r} is decorated, and a decorator can change what it takes"
        )
    description, notes = described(_docstring(definition))
    if not description:
        raise FunctionsError(
            f"function {name!r} has no docstring: its first line is the "
            "description an agent reads"
        )
    properties: dict[str, JsonValue] = {}
    conversions: dict[str, str] = {}
    required: list[JsonValue] = []
    for parameter in definition.parameters:
        if parameter.kind is ParameterKind.POSITIONAL_ONLY:
            raise FunctionsError(
                f"function {name!r}: takes named arguments only, not "
                "positional-only ones"
            )
        if parameter.kind is ParameterKind.VAR_POSITIONAL:
            raise FunctionsError(
                f"function {name!r}: takes named arguments only, not *{parameter.name}"
            )
        if parameter.kind is ParameterKind.VAR_KEYWORD:
            raise FunctionsError(
                f"function {name!r}: takes named arguments only, not **{parameter.name}"
            )
        if parameter.name.startswith("_"):
            raise FunctionsError(
                f"function {name!r}: parameter {parameter.name!r} starts with '_'"
            )
        schema = schema_of(parameter.annotation, imports)
        reference = f"{{p}}args[{parameter.name!r}]"
        cast = conversion_of(parameter.annotation, imports, reference)
        if cast != reference:
            conversions[parameter.name] = f"{reference} = {cast}"
        if parameter.name in notes:
            schema["description"] = notes[parameter.name]
        if parameter.default is None:
            required.append(parameter.name)
        else:
            value = literal_value(parameter.default)
            if value is not Unstated.UNSTATED:
                schema["default"] = value
        properties[parameter.name] = schema
    stray = [key for key in notes if key not in properties]
    if stray:
        raise FunctionsError(
            f"function {name!r}: its docstring describes {stray[0]!r}, "
            "which it does not take"
        )
    return ScriptFunction(
        name,
        description,
        {
            "type": "object",
            "properties": properties,
            **({"required": required} if required else {}),
        },
        definition.awaits,
        conversions,
    )


def _docstring(definition: Definition) -> str:
    if definition.docstring is None:
        return ""
    try:
        text = joined_string(definition.docstring)
    except ValueError as error:
        raise FunctionsError(
            f"function {definition.name!r}: its docstring holds {error}, "
            "which this reader does not decode; write the character itself"
        ) from None
    return "" if text is None else cleaned(text)
