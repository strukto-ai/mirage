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
import json
import logging
import re
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, replace

from mirage.commands.cli.source import flag_leaf, takes_flags
from mirage.commands.cli.types import FlagInput, FlagKind
from mirage.commands.cli.walk import owns_argv
from mirage.commands.spec.compile import argument_dest
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.core.render.json import compact_json_text
from mirage.runtime.errors import FunctionError
from mirage.runtime.types import CodeMode, FunctionCall, ShellFn
from mirage.shell.join import shell_join
from mirage.types import JsonValue
from mirage.workspace.cli.types import CLIInstall
from mirage.workspace.documentation.entry import entry_node, leaves

logger = logging.getLogger(__name__)

# The one property of a subcommand whose arguments no schema states: its
# words as typed.
WORDS_KEY = "args"

# What every function's name opens with, as a coding harness opens an MCP
# server's tools: ``mcp__<install>__<tool>``.
PREFIX = "mcp"

_WORDS_SCHEMA: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        WORDS_KEY: {
            "type": "array",
            "items": {"type": "string"},
            "description": "The words after the subcommand, as typed.",
        }
    },
}

# The two values an option that spells its boolean out takes:
# ``--draft=false``.
_SPELLED = frozenset({"true", "false"})

_SCALARS: dict[FlagKind, str] = {
    "str": "string",
    "int": "integer",
    "float": "number",
    "bool": "boolean",
}


@dataclass(frozen=True)
class CLIFunction:
    """One subcommand of an installed CLI as a function a program calls.

    Args:
        name (str): what a program calls it by, ``mcp__gh__pr_list``.
        words (tuple[str, ...]): the words its line opens with: the
            installed name, then its verbs.
        description (str): what the subcommand does.
        input_schema (Mapping[str, JsonValue]): the JSON schema of the one
            object it takes.
        lower (Callable[[Mapping[str, JsonValue]], list[str]]): the words
            that object becomes after ``words``; raises ``ValueError`` for
            one it cannot spell.
        opening (Callable[[Mapping[str, JsonValue]], list[str]] | None):
            the words the line opens with in place of ``words``, each
            command's own options after its word, for a subcommand under
            commands that take options; None when none does.
    """

    name: str
    words: tuple[str, ...]
    description: str
    input_schema: Mapping[str, JsonValue]
    lower: Callable[[Mapping[str, JsonValue]], list[str]]
    opening: Callable[[Mapping[str, JsonValue]], list[str]] | None = None

    def line(self, arguments: Mapping[str, JsonValue]) -> str:
        """The shell line a call with ``arguments`` runs.

        Args:
            arguments (Mapping[str, JsonValue]): the call's one object.

        Raises:
            ValueError: an argument the subcommand cannot take.
        """
        opening = (
            self.words if self.opening is None else self.opening(arguments)
        )
        return shell_join([*opening, *self.lower(arguments)])


def identifier(*parts: str) -> str:
    """The parts joined by ``__`` as one identifier of Python and of
    JavaScript: every other character reads ``_``.

    Args:
        *parts (str): the name's parts, such as a CLI and its verbs.
    """
    joined = "__".join(re.sub(r"[^0-9A-Za-z_]", "_", part) for part in parts)
    return f"_{joined}" if joined[:1].isdigit() else joined


def _word(kind: FlagKind, option: str, value: JsonValue) -> str:
    if kind == "json":
        return compact_json_text(value)
    if kind == "bool":
        if not isinstance(value, bool):
            raise ValueError(f"{option}: expected true or false")
        return "true" if value else "false"
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError(f"{option}: expected a {_SCALARS[kind]}")
    if kind == "str":
        return value if isinstance(value, str) else compact_json_text(value)
    if isinstance(value, str):
        return value
    return compact_json_text(value)


def _valued(option: str, word: str) -> list[str]:
    # A long option carries its value attached, so one opening with a
    # dash is never read as another option.
    return [f"{option}={word}"] if option.startswith("--") else [option, word]


def flag_words(
    inputs: Sequence[FlagInput],
    switches: Mapping[str, str],
    operands: Sequence[str],
    arguments: Mapping[str, JsonValue],
) -> list[str]:
    """The words an object becomes on a subcommand that takes one option
    or operand per property: the inverse of ``flag_object``.

    Args:
        inputs (Sequence[FlagInput]): the subcommand's options that take
            a value, or are true and false by two spellings.
        switches (Mapping[str, str]): each property that is true by its
            option alone, and that option.
        operands (Sequence[str]): the properties its operands take, in
            the order the line gives them.
        arguments (Mapping[str, JsonValue]): the object.

    A null property is left out, but sent as ``null`` to an option that
    takes JSON; an empty list is sent by the option's ``--no-`` spelling,
    and left out by an option that has none.

    Raises:
        ValueError: a property the subcommand does not have, or a value
            its option cannot carry.
    """
    known = {flag.key for flag in inputs} | set(switches) | set(operands)
    unknown = [key for key in arguments if key not in known]
    if unknown:
        raise ValueError(f"unknown argument: {', '.join(unknown)}")
    words: list[str] = []
    for key, option in switches.items():
        value = arguments.get(key)
        if value is None:
            continue
        if not isinstance(value, bool):
            raise ValueError(f"{option}: expected true or false")
        if value:
            words.append(option)
    for flag in inputs:
        value = arguments.get(flag.key)
        if value is None:
            if flag.key in arguments and flag.kind == "json":
                words += _valued(flag.option, "null")
            continue
        if flag.negation is not None and not flag.many:
            if not isinstance(value, bool):
                raise ValueError(f"{flag.option}: expected true or false")
            words.append(flag.option if value else flag.negation)
            continue
        if flag.many and value == []:
            if flag.negation is not None:
                words.append(flag.negation)
            continue
        values = value if flag.many and isinstance(value, list) else [value]
        if (
            flag.bare_when_one
            and flag.negation is not None
            and isinstance(value, list)
            and len(value) == 1
        ):
            words.append(flag.negation)
        for item in values:
            words += _valued(flag.option, _word(flag.kind, flag.option, item))
    tail: list[str] = []
    for key in operands:
        value = arguments.get(key)
        if value is None:
            continue
        for item in value if isinstance(value, list) else [value]:
            tail.append(_word("str", key, item))
    return [*words, "--", *tail] if tail else words


def json_words(arguments: Mapping[str, JsonValue]) -> list[str]:
    """The one word an object is on a subcommand that takes it as JSON.

    Args:
        arguments (Mapping[str, JsonValue]): the object.
    """
    return [compact_json_text(dict(arguments))]


def typed_words(arguments: Mapping[str, JsonValue]) -> list[str]:
    """The words of a subcommand that takes them as typed.

    Args:
        arguments (Mapping[str, JsonValue]): the object, its
            ``WORDS_KEY`` the words.

    Raises:
        ValueError: anything but a list of strings under ``WORDS_KEY``.
    """
    unknown = [key for key in arguments if key != WORDS_KEY]
    words = arguments.get(WORDS_KEY, [])
    if (
        unknown
        or not isinstance(words, list)
        or not all(isinstance(word, str) for word in words)
    ):
        raise ValueError(f"takes {WORDS_KEY}, a list of strings")
    return [str(word) for word in words]


def _kind(argument: Argument) -> FlagKind:
    if argument.metavar == "JSON":
        return "json"
    if argument.type == "int":
        return "int"
    return "float" if argument.type == "float" else "str"


def _property(argument: Argument, kind: FlagKind, many: bool) -> JsonValue:
    one: dict[str, JsonValue] = (
        {} if kind == "json" else {"type": _SCALARS[kind]}
    )
    if argument.choices and kind == "str":
        one["enum"] = list(argument.choices)
    shown: dict[str, JsonValue] = (
        {"type": "array", "items": one} if many else one
    )
    if argument.help:
        shown["description"] = argument.help
    return shown


def _spelled_boolean(argument: Argument) -> bool:
    return (
        argument.action == "store"
        and argument.nargs == "?"
        and argument.attached_only
        and frozenset(argument.choices) == _SPELLED
        and argument_dest(argument).startswith("--")
    )


def _key_of(argument: Argument) -> str:
    spelled = argument_dest(argument)
    if spelled.startswith("-"):
        return identifier(spelled.lstrip("-"))
    return identifier(spelled).lower()


def takes_properties(leaf: CommandSpec) -> bool:
    """Whether one property per argument states a subcommand: every
    argument is a plain one (``entry_node``), or an option that is true
    alone and spells its value out attached, ``--draft`` and
    ``--draft=false``, and no two arguments read as one property.

    Args:
        leaf (CommandSpec): the subcommand.
    """
    keys = [_key_of(argument) for argument in leaf.arguments]
    plain = tuple(
        argument
        for argument in leaf.arguments
        if not _spelled_boolean(argument)
    )
    return len(set(keys)) == len(keys) and entry_node(
        replace(leaf, arguments=plain)
    )


def spec_function(
    name: str,
    words: tuple[str, ...],
    spec: CommandSpec,
    parents: Sequence[CommandSpec] = (),
) -> CLIFunction:
    """A subcommand that parses its line through its spec, as a function:
    one property per option, named as its long spelling reads with
    underscores, and one per operand, named in lower case. A boolean
    option is true or false, its ``--no-`` twin false; one that repeats
    and an operand that takes several are lists. An option of a command
    above it is a property too, unless the subcommand or a nearer command
    has one of the same name, and goes after that command's own word, as
    each command reads its options before the word that names the next.

    Args:
        name (str): what a program calls it by.
        words (tuple[str, ...]): the words its line opens with.
        spec (CommandSpec): the subcommand, one ``takes_properties``
            holds for.
        parents (Sequence[CommandSpec]): the commands above it, the root
            first, one for each of ``words`` before its last.
    """
    options = {
        argument_dest(argument): argument
        for argument in spec.arguments
        if argument_dest(argument).startswith("-")
    }
    properties: dict[str, JsonValue] = {}
    required: list[JsonValue] = []
    inputs: list[FlagInput] = []
    switches: dict[str, str] = {}
    operands: list[str] = []
    for argument in spec.arguments:
        spelled = argument_dest(argument)
        if spelled in ("--help", "-h"):
            continue
        key = _key_of(argument)
        if not spelled.startswith("-"):
            many = argument.nargs in ("*", "+")
            properties[key] = _property(argument, _kind(argument), many)
            if argument.nargs in (None, "+"):
                required.append(key)
            operands.append(key)
            continue
        if _spelled_boolean(argument):
            properties[key] = {
                "type": "boolean",
                **({"description": argument.help} if argument.help else {}),
            }
            inputs.append(FlagInput(spelled, key, "bool"))
            continue
        if argument.action == "store_true":
            positive = f"--{spelled[5:]}"
            if spelled.startswith("--no-") and positive in options:
                continue
            negation = f"--no-{spelled[2:]}"
            properties[key] = {
                "type": "boolean",
                **({"description": argument.help} if argument.help else {}),
            }
            if negation in options:
                inputs.append(
                    FlagInput(spelled, key, "bool", negation=negation)
                )
            else:
                switches[key] = spelled
            continue
        many = argument.action in ("append", "extend")
        kind = _kind(argument)
        properties[key] = _property(argument, kind, many)
        if argument.required:
            required.append(key)
        inputs.append(FlagInput(spelled, key, kind, many))
    lower = functools.partial(
        flag_words, tuple(inputs), switches, tuple(operands)
    )
    levels = [_options_of(parent) for parent in parents]
    owned: dict[str, int] = {}
    for index in reversed(range(len(levels))):
        level = levels[index]
        if level is None:
            continue
        shown = level.input_schema.get("properties")
        wanted = level.input_schema.get("required")
        for key, schema in (shown if isinstance(shown, dict) else {}).items():
            if key in properties:
                continue
            properties[key] = schema
            owned[key] = index
            if isinstance(wanted, list) and key in wanted:
                required.append(key)
    return CLIFunction(
        name,
        words,
        spec.description or "",
        {
            "type": "object",
            "properties": properties,
            **({"required": required} if required else {}),
        },
        functools.partial(_unowned, frozenset(owned), lower)
        if owned
        else lower,
        (
            functools.partial(_opened, words, tuple(levels), owned)
            if owned
            else None
        ),
    )


def _options_of(parent: CommandSpec) -> CLIFunction | None:
    own = replace(
        parent,
        subcommands=(),
        arguments=tuple(
            argument
            for argument in parent.arguments
            if argument_dest(argument).startswith("-")
        ),
    )
    if not own.arguments or not takes_properties(own):
        return None
    return spec_function("", (), own)


def _unowned(
    owned: frozenset[str],
    lower: Callable[[Mapping[str, JsonValue]], list[str]],
    arguments: Mapping[str, JsonValue],
) -> list[str]:
    return lower({k: v for k, v in arguments.items() if k not in owned})


def _opened(
    words: tuple[str, ...],
    levels: tuple[CLIFunction | None, ...],
    owned: Mapping[str, int],
    arguments: Mapping[str, JsonValue],
) -> list[str]:
    opened: list[str] = []
    for index, word in enumerate(words):
        opened.append(word)
        level = levels[index] if index < len(levels) else None
        if level is not None:
            opened += level.lower(
                {k: v for k, v in arguments.items() if owned.get(k) == index}
            )
    return opened


def _sourced(
    name: str,
    words: tuple[str, ...],
    description: str,
    schema: Mapping[str, JsonValue],
    flags: bool,
) -> CLIFunction:
    """A subcommand built from a schema (an MCP tool, an OpenAPI operation,
    a script's function), which takes that schema's object: as one option
    per property under ``flags``, as its build made them, else as one
    JSON word.

    Args:
        name (str): what a program calls it by.
        words (tuple[str, ...]): the words its line opens with.
        description (str): what it does.
        schema (Mapping[str, JsonValue]): the JSON schema of its object.
        flags (bool): its line takes options.
    """
    lower = (
        functools.partial(flag_words, flag_leaf("", "", schema)[1], {}, ())
        if flags
        else json_words
    )
    return CLIFunction(name, words, description, schema, lower)


def functions_of(install: CLIInstall) -> list[CLIFunction]:
    """Every subcommand of an installed CLI as a function.

    Each is ``mcp__<install>__<tool>``, the name a coding harness gives
    an MCP server's tool: an MCP server's tool, an OpenAPI operation and
    a script's function keep their own name and take their own arguments
    object; a subcommand of any other CLI is its verbs joined by ``_``
    (``mcp__gh__pr_list``), and a CLI with no subcommands repeats its
    install's name (``mcp__pdftotext__pdftotext``). A subcommand whose
    arguments properties cannot state (``takes_properties``) takes its
    words as typed, under ``args``.

    Args:
        install (CLIInstall): the installed CLI.
    """
    cli = install.cli
    head = install.name
    if cli.mcp is not None:
        return [
            _sourced(
                identifier(PREFIX, head, tool.name),
                (head, tool.name.replace("_", "-")),
                tool.description,
                tool.input_schema,
                cli.mcp.flags and takes_flags(tool.input_schema),
            )
            for tool in cli.mcp.tools
        ]
    if cli.openapi is not None:
        return [
            _sourced(
                identifier(PREFIX, head, operation.name),
                (head, operation.name),
                operation.description,
                operation.input_schema,
                cli.openapi.flags,
            )
            for operation in cli.openapi.operations
        ]
    if cli.functions is not None:
        return [
            _sourced(
                identifier(PREFIX, head, function.name),
                (head, function.name.replace("_", "-")),
                function.description,
                function.input_schema,
                True,
            )
            for function in cli.functions.functions
        ]
    found: list[CLIFunction] = []
    for path, leaf in leaves(cli.spec):
        name = identifier(PREFIX, head, "_".join(path) if path else head)
        words = (head, *path)
        if owns_argv(cli) or not takes_properties(leaf):
            found.append(
                CLIFunction(
                    name,
                    words,
                    leaf.description or "",
                    _WORDS_SCHEMA,
                    typed_words,
                )
            )
        else:
            found.append(
                spec_function(name, words, leaf, _parents_of(cli.spec, path))
            )
    return found


def _parents_of(root: CommandSpec, path: tuple[str, ...]) -> list[CommandSpec]:
    chain: list[CommandSpec] = []
    node = root
    for verb in path:
        chain.append(node)
        node = next(child for child in node.subcommands if child.name == verb)
    return chain


def installed_functions(
    installs: Mapping[str, CLIInstall],
) -> dict[str, CLIFunction]:
    """Every function the installed CLIs give a program, by name, in the
    order of their installs' names. Of two that would share a name the
    first stands.

    Args:
        installs (Mapping[str, CLIInstall]): the workspace's installs.
    """
    table: dict[str, CLIFunction] = {}
    for _, install in sorted(installs.items()):
        for function in functions_of(install):
            if function.name in table:
                logger.debug(
                    "function %s of %s is taken by another install",
                    function.name,
                    install.name,
                )
                continue
            table[function.name] = function
    return table


def _parsed(text: str) -> JsonValue:
    if text[:1] not in "{[":
        return text
    try:
        value: JsonValue = json.loads(text, parse_constant=_no_constant)
    except ValueError as error:
        logger.debug(
            "a function answered text that opens like JSON and is not: %s",
            error,
        )
        return text
    return value


def _no_constant(name: str) -> JsonValue:
    # NaN and Infinity are Python's words, not JSON's: JSON.parse refuses
    # them, so a text holding one stays text on both hosts.
    raise ValueError(f"{name} is not JSON")


async def call_function(
    function: CLIFunction,
    arguments: Mapping[str, JsonValue],
    shell: ShellFn,
    mode: CodeMode,
) -> JsonValue:
    """Run one function call as its subcommand's own line in the calling
    session, so the session's profile, the policies and the limits judge
    it as they judge the typed line, and answer the way ``mode``'s
    harness does.

    ``claude_code`` answers what the line printed, less its last newline,
    read as JSON when it is an object or a list, and a line that fails
    raises its error text. ``codex`` answers an MCP result,
    ``{"content": [{"type": "text", "text": ...}], "isError": ...}``, for
    a line that fails too.

    Args:
        function (CLIFunction): the function.
        arguments (Mapping[str, JsonValue]): the call's one object.
        shell (ShellFn): runs a line in the calling session.
        mode (CodeMode): whose answer to give.

    Raises:
        FunctionError: the call failed, under ``claude_code``.
    """
    try:
        line = function.line(arguments)
    except ValueError as error:
        said = f"{' '.join(function.words)}: {error}"
        return _answer(function, said, True, mode)
    io = await shell(line)
    failed = io.exit_code != 0
    out, err = await io.stdout_str(), await io.stderr_str()
    return _answer(function, (err or out) if failed else out, failed, mode)


def _answer(
    function: CLIFunction, said: str, failed: bool, mode: CodeMode
) -> JsonValue:
    text = said.removesuffix("\n")
    if mode == "codex":
        return {
            "content": [{"type": "text", "text": text}],
            "isError": failed,
        }
    if failed:
        raise FunctionError(function.name, text)
    return _parsed(text)


def bound_functions(
    installs: Mapping[str, CLIInstall], shell: ShellFn, mode: CodeMode
) -> dict[str, FunctionCall]:
    """The calls a program may make, by function name, each bound to the
    session's shell and the workspace's mode.

    Args:
        installs (Mapping[str, CLIInstall]): the workspace's installs.
        shell (ShellFn): runs a line in the calling session.
        mode (CodeMode): whose answer each call gives.
    """
    return {
        name: functools.partial(
            _bound, function=function, shell=shell, mode=mode
        )
        for name, function in installed_functions(installs).items()
    }


def _bound(
    arguments: Mapping[str, JsonValue],
    function: CLIFunction,
    shell: ShellFn,
    mode: CodeMode,
) -> Awaitable[JsonValue]:
    return call_function(function, arguments, shell, mode)
