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

from collections.abc import Mapping, Sequence

from mirage.commands.spec.types import Argument, CommandSpec
from mirage.core.render.json import compact_json_text
from mirage.types import JsonValue


def json_leaf(
    name: str,
    description: str,
    schema: Mapping[str, JsonValue],
    help: str,
    limit: int | None = None,
) -> CommandSpec:
    """A subcommand taking one JSON object: the description's first line,
    then the rest and the object's compact schema as its epilog.

    Args:
        name (str): the subcommand.
        description (str): what it does, possibly several lines.
        schema (Mapping[str, JsonValue]): the JSON schema of its object.
        help (str): the help of its one positional.
        limit (int | None): the characters of schema shown; past it the
            schema is cut and the heading says so. None shows it whole.
    """
    first, _, rest = description.strip().partition("\n")
    text = compact_json_text(schema)
    heading = "JSON arguments (schema):"
    if limit is not None and len(text) > limit:
        heading = f"JSON arguments (schema, cut at {limit} of {len(text)} characters):"
        text = text[:limit]
    return CommandSpec(
        name=name,
        description=first,
        epilog=f"{rest.strip()}\n\n{heading}\n{text}".lstrip(),
        arguments=(Argument("JSON", nargs="?", help=help),),
    )


def command_clash(names: Sequence[tuple[str, str]], noun: str) -> str | None:
    """Why the subcommands some named things become cannot share one CLI:
    a name that reads as an option, or two that become one.

    Args:
        names (Sequence[tuple[str, str]]): each thing's own name and the
            subcommand it becomes, in order.
        noun (str): what the things are, such as ``tool``.

    Returns:
        str | None: the refusal, or None when every subcommand is usable.
    """
    seen: dict[str, str] = {}
    for own, command in names:
        if command.startswith("-"):
            return f"{noun} {own!r} would become the option {command!r}"
        if command in seen:
            return f"{noun}s {seen[command]!r} and {own!r} both become {command!r}"
        seen[command] = own
    return None
