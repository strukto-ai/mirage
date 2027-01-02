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

import base64
import copy
import functools
import logging
import re
from collections.abc import Callable, Collection, Iterator, Mapping, Sequence
from dataclasses import dataclass, fields, replace
from typing import Literal, TypeGuard
from weakref import WeakKeyDictionary

from opentelemetry.trace import Span

from mirage.commands.builtin.utils.limit import guard_output, run_with_timeout
from mirage.commands.cli import mcp
from mirage.commands.cli.graphql.options import option_schema
from mirage.commands.cli.mcp.annotations import tool_read_only
from mirage.commands.cli.mcp.types import MCPTool
from mirage.commands.cli.openapi.constants import READ_METHODS
from mirage.commands.cli.source import flag_leaf, flattened, takes_flags
from mirage.commands.cli.types import FlagInput, FlagKind
from mirage.commands.cli.walk import owns_argv
from mirage.commands.spec.compile import argument_dest
from mirage.commands.spec.types import Argument, CommandSpec, WordKind
from mirage.context import bind_caller, current_caller, reset_caller
from mirage.core.graphql.errors import GraphQLRequestError
from mirage.core.graphql.types import GraphQLOperation, GraphQLSource
from mirage.core.openapi.constants import LITERAL_KEYS, MAP_KEYS
from mirage.core.openapi.errors import OpenAPIRequestError
from mirage.core.openapi.media import answer_text, type_of_file
from mirage.core.openapi.request import requires_cli
from mirage.core.openapi.types import (
    OpenAPIFile,
    OpenAPIOperation,
    OpenAPISource,
)
from mirage.core.render.json import compact_json_text
from mirage.errors.types import CommandTimeoutError
from mirage.io.errors import MemoryExhausted
from mirage.io.gateway import run_with_egress
from mirage.observe.trace import operation_span, tool_span
from mirage.policy.builtin.output_cap import line_timeout, resolve_limit
from mirage.policy.constants import LINE_NAME
from mirage.policy.decisions import op_question
from mirage.policy.policies import post_command_gate, post_execute_gate
from mirage.policy.types import (
    Ask,
    CommandContext,
    CommandRead,
    CommandResultContext,
    CommandWord,
    ExecuteResultContext,
    FlagFact,
    RouteContext,
)
from mirage.runtime.errors import FunctionError
from mirage.runtime.types import CodeMode, FunctionCall
from mirage.shell.join import shell_join
from mirage.types import JsonValue, Limit, Producer, under_ceiling
from mirage.utils.activity import Activity
from mirage.utils.ids import IdSource
from mirage.utils.json import strict_json
from mirage.utils.naming import command_word
from mirage.utils.records import as_array
from mirage.utils.sanitize import byte_length
from mirage.workspace.documentation.entry import entry_node, leaves
from mirage.workspace.documentation.render import allowed
from mirage.workspace.executor.command.reading import context_words, read_line
from mirage.workspace.mount.registry import MountRegistry
from mirage.workspace.node.admission import resolved
from mirage.workspace.session.session import SessionState
from mirage.workspace.tools.constants import MCP_TOOL_NAMES, TOOL_NAMES
from mirage.workspace.tools.declarations import local_target
from mirage.workspace.tools.registry import (
    ToolRegistry,
    ToolRevision,
    source_of,
    tool_name,
)
from mirage.workspace.tools.search.code_mode import (
    catalog,
    definitions,
    listing,
    search,
)
from mirage.workspace.tools.types import (
    CLIInstall,
    CLIInvocation,
    CLIShell,
    ToolInstall,
)
from mirage.workspace.types import ExecutionNode

logger = logging.getLogger(__name__)

# The one property of a subcommand whose arguments no schema states: its
# words as typed.
WORDS_KEY = "args"

# The property of a CLI's tools that says which folder the command runs in.
DIRECTORY_KEY = "directory"

# Prefix for generated names and disambiguated MCP tools.
PREFIX = "mcp"

# The longest first line of a description that is a title too.
TITLE_CHARS = 60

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
    "file": "string",
}


def _nested_result(schema: JsonValue, *, names: bool = False) -> JsonValue:
    """Rebase local pointers inside an MCP result wrapper.

    Args:
        schema (JsonValue): the schema or a collection of its subschemas.
        names (bool): keys are user-defined property or definition names.
    """
    if isinstance(schema, list):
        return [_nested_result(item) for item in schema]
    if not isinstance(schema, dict) or (not names and "$id" in schema):
        return schema
    result: dict[str, JsonValue] = {}
    for key, value in schema.items():
        if names:
            result[key] = _nested_result(value)
        elif key in LITERAL_KEYS:
            result[key] = value
        elif (
            key in ("$ref", "$dynamicRef")
            and isinstance(value, str)
            and (value == "#" or value.startswith("#/"))
        ):
            result[key] = "#/properties/result" + value[1:]
        else:
            result[key] = _nested_result(value, names=key in MAP_KEYS)
    return result


def _object_schema(schema: Mapping[str, JsonValue]) -> dict[str, JsonValue]:
    """``schema`` as every MCP protocol takes one, an object's: what is
    none is under its ``result``.

    Args:
        schema (Mapping[str, JsonValue]): what a tool declares it answers.
    """
    declared = dict(schema)
    if declared.get("type") == "object":
        return declared
    dialect = {key: declared[key] for key in ("$schema",) if key in declared}
    return {
        **dialect,
        "type": "object",
        "properties": {"result": _nested_result(declared)},
        "required": ["result"],
    }


def _title_of(description: str, command: str) -> str:
    """An operation's title: its description's first line where that is
    short, else its command in words.

    Args:
        description (str): what it does.
        command (str): its subcommand.
    """
    first = description.strip().split("\n")[0].strip().removesuffix(".")
    if 0 < len(first) <= TITLE_CHARS:
        return first
    words = command.replace("-", " ")
    return words[:1].upper() + words[1:]


@dataclass(frozen=True)
class ToolFunction:
    """One installed operation shared across tool interfaces.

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
        operation (MCPTool | GraphQLOperation | OpenAPIOperation | None):
            the native operation for calls that take structured inputs.
        owner (Activity | None): registration bound to a tool call, without
            retaining its client or credentials in the catalog.
        source_name (str): stable registration key, independent of the
            command name in ``words``. Empty on unbound functions.
        shell_enabled (bool): the command path is available in the shell.
        source_description (str): public title or root command description.
        python_containers (bool): the Python function restores containers
            from their JSON arrays before running.
        kind (str): the installed source's kind, shared by discovery surfaces.
        output_schema (Mapping[str, JsonValue] | None): declared JSON result.
        read_only (bool): the operation is read-only for all arguments.
        host_tool (bool): a host callback exposed through a CLI.
    """

    name: str
    words: tuple[str, ...]
    description: str
    input_schema: Mapping[str, JsonValue]
    lower: Callable[[Mapping[str, JsonValue]], list[str]]
    opening: Callable[[Mapping[str, JsonValue]], list[str]] | None = None

    operation: MCPTool | GraphQLOperation | OpenAPIOperation | None = None
    owner: Activity | None = None
    source_name: str = ""
    source_description: str = ""
    shell_enabled: bool = False
    python_containers: bool = False
    kind: str = "cli"
    output_schema: Mapping[str, JsonValue] | None = None
    read_only: bool = False
    host_tool: bool = False

    def snapshot(self) -> "ToolFunction":
        """Detach schema data while keeping the registration and handlers."""
        inputs, output, operation = copy.deepcopy(
            (self.input_schema, self.output_schema, self.operation)
        )
        return replace(
            self,
            input_schema=inputs,
            output_schema=output,
            operation=operation,
        )

    @property
    def mcp_tool(self) -> MCPTool | None:
        return self.operation if isinstance(self.operation, MCPTool) else None

    @property
    def _from_api(self) -> bool:
        """Whether an API answers it: what its answer is declared to be
        describes it, and is no promise a call is held to."""
        return self.kind in ("openapi", "graphql")

    @property
    def result_schema(self) -> dict[str, JsonValue] | None:
        """What a program reads in a result's ``structuredContent``; None
        when nothing says."""
        schema: JsonValue = self.output_schema  # type: ignore[assignment]
        if self.mcp_tool is not None:
            schema = (self.mcp_tool.definition or {}).get("outputSchema")
        return _object_schema(schema) if isinstance(schema, Mapping) else None

    @property
    def definition(self) -> dict[str, JsonValue] | None:
        """The MCP definition for discovery, preserving native provider metadata."""
        if self.mcp_tool is None:
            entry: dict[str, JsonValue] = {
                "name": self.name,
                "description": self.description,
                "inputSchema": dict(self.input_schema),
                "annotations": {"readOnlyHint": self.read_only},
            }
            if self._from_api:
                title = _title_of(self.description, self.words[-1])
                hint = "readOnlyHint" if self.read_only else "destructiveHint"
                return {**entry, "annotations": {"title": title, hint: True}}
            result = self.result_schema
            if not self.read_only and result is None:
                return None
            return (
                entry if result is None else {**entry, "outputSchema": result}
            )
        native: dict[str, JsonValue] = {
            **(
                self.mcp_tool.definition
                or {
                    "description": self.description,
                    "inputSchema": dict(self.input_schema),
                    "annotations": dict(self.mcp_tool.annotations),
                }
            ),
            "name": self.name,
        }
        if self.result_schema is not None:
            native["outputSchema"] = self.result_schema
        hints = native.get("annotations")
        if (
            not self.read_only
            and isinstance(hints, dict)
            and hints.get("readOnlyHint") is True
        ):
            native["annotations"] = {**hints, "readOnlyHint": False}
        return native

    @staticmethod
    def _validator(
        schema: Mapping[str, JsonValue],
    ) -> Callable[[JsonValue], None]:
        import jsonschema  # noqa: PLC0415 - cold start
        from referencing import Registry  # noqa: PLC0415 - cold start

        validator = jsonschema.validators.validator_for(schema)
        validator.check_schema(schema)
        check: Callable[[JsonValue], None] = validator(
            schema, registry=Registry()
        ).validate
        return check

    @functools.cached_property
    def _output_validator(self) -> Callable[[JsonValue], None]:
        assert self.output_schema is not None
        return self._validator(dict(self.output_schema))

    @functools.cached_property
    def _input_validator(self) -> Callable[[JsonValue], None]:
        schema = _optional_defaults(
            self.input_schema
            if self.mcp_tool is None
            else self.mcp_tool.input_schema
        )
        if self.python_containers:
            converted = copy.deepcopy(dict(schema))
            _allow_set_duplicates(converted)
            schema = converted
        return self._validator(schema)

    def validate_arguments(self, arguments: Mapping[str, JsonValue]) -> None:
        """Check each call against the original input schema before lowering.

        Args:
            arguments (Mapping[str, JsonValue]): the call's arguments.
        """
        if self.lower is typed_words:
            return
        properties = self.input_schema.get("properties")
        if self.mcp_tool is None and isinstance(properties, dict):
            unknown = [key for key in arguments if key not in properties]
            if unknown:
                raise ValueError(f"unknown argument: {', '.join(unknown)}")
        import jsonschema  # noqa: PLC0415 - cold start
        from referencing.exceptions import (  # noqa: PLC0415 - cold start
            Unresolvable,
        )

        try:
            self._input_validator(dict(arguments))
        except jsonschema.ValidationError:
            raise ValueError(
                "arguments do not match the input schema"
            ) from None
        except (jsonschema.SchemaError, Unresolvable, RecursionError) as exc:
            logger.debug(
                "invalid input schema for %s: %s",
                self.name,
                type(exc).__name__,
            )
            raise ValueError("invalid input schema") from None

    def mcp_result(
        self, output: str | dict[str, JsonValue], failed: bool
    ) -> dict[str, JsonValue]:
        """Render a generated call for MCP or Code Mode.

        Args:
            output (str | dict[str, JsonValue]): original text or parsed data.
            failed (bool): whether the command failed.
        """
        text = output if isinstance(output, str) else compact_json_text(output)
        result: dict[str, JsonValue] = {
            "content": [{"type": "text", "text": text}],
            "isError": failed,
        }
        if failed:
            return result

        def _invalid(error: Exception) -> dict[str, JsonValue]:
            logger.debug("invalid tool result: %s", type(error).__name__)
            if self._from_api:
                return result
            return _failure(
                "The command completed, but its output could not be validated. "
                "Check the outcome before retrying.\n" + text
            )

        schema = self.output_schema
        try:
            value = (
                _parsed(output, strict=schema is not None)
                if isinstance(output, str)
                else output
            )
        except (ValueError, RecursionError) as error:
            return _invalid(error)
        if schema is not None and not self._from_api:
            import jsonschema  # noqa: PLC0415 - cold start
            from referencing.exceptions import (  # noqa: PLC0415 - cold start
                Unresolvable,
            )

            try:
                self._output_validator(value)
            except (
                ValueError,
                RecursionError,
                jsonschema.SchemaError,
                jsonschema.ValidationError,
                Unresolvable,
            ) as error:
                return _invalid(error)
        if schema is not None and schema.get("type") != "object":
            result["structuredContent"] = {"result": value}
        elif isinstance(value, dict):
            result["structuredContent"] = value
        return result

    def line(self, arguments: Mapping[str, JsonValue]) -> str:
        """The shell line a call with ``arguments`` runs.

        Args:
            arguments (Mapping[str, JsonValue]): the call's one object.

        Raises:
            ValueError: an argument the subcommand cannot take.
        """
        return shell_join(self.argv(arguments))

    def argv(self, arguments: Mapping[str, JsonValue]) -> tuple[str, ...]:
        """The literal words of one call, before shell quoting.

        Args:
            arguments (Mapping[str, JsonValue]): the tool arguments.
        """
        opening = (
            self.words if self.opening is None else self.opening(arguments)
        )
        return (*opening, *self.lower(arguments))


def tool_attributes(
    tool: ToolFunction | str, session_id: str
) -> dict[str, str | bool]:
    """Trace only a resolved registration or a fixed builtin name.

    Args:
        tool (ToolFunction | str): the installed operation or builtin.
        session_id (str): the calling session.
    """
    if isinstance(tool, str):
        return {
            "mirage.session.id": session_id,
            "mirage.tool.name": tool,
            "mirage.tool.kind": "builtin",
        }
    kind = tool.kind if tool.kind in ("mcp", "graphql", "openapi") else "cli"
    return {
        "mirage.session.id": session_id,
        "mirage.tool.name": tool.name,
        "mirage.tool.kind": "host" if tool.host_tool else kind,
        "mirage.tool.source": tool.source_name,
        "mirage.tool.read_only": tool.read_only,
    }


def tool_input(span: Span, arguments: Mapping[str, JsonValue]) -> None:
    """Count only the named arguments supplied by the caller.

    Args:
        span (Span): the existing tool span.
        arguments (Mapping[str, JsonValue]): the input before lowering or defaults.
    """
    if span.is_recording() and isinstance(arguments, dict):
        span.set_attribute("mirage.tool.input_count", len(arguments))


def tool_output(span: Span, value: JsonValue) -> None:
    """Classify the returned value without serializing structured results.

    Args:
        span (Span): the existing tool span.
        value (JsonValue): the result as returned to the caller.
    """
    if not span.is_recording():
        return
    if isinstance(value, str):
        kind = "text"
        # Bound the temporary UTF-8 encoding even for long non-ASCII replies.
        size = (
            len(value)
            if value.isascii()
            else sum(
                byte_length(value[i : i + 8192])
                for i in range(0, len(value), 8192)
            )
        )
        span.set_attribute("mirage.tool.output_bytes", size)
    elif isinstance(value, dict):
        kind = "object"
    elif isinstance(value, list):
        kind = "array"
    elif isinstance(value, bool):
        kind = "boolean"
    elif value is None:
        kind = "null"
    else:
        kind = "number"
    span.set_attribute("mirage.tool.output_kind", kind)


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
    if kind in ("str", "file"):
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
    defaulted: Collection[str] = (),
    *,
    null_switches: list[str] | None = None,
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
        defaulted (Collection[str]): the properties the schema gives a
            default, which a null left out would send in its place.
        null_switches (list[str] | None): when building policy facts, keep
            explicit nulls and collect switches that cannot carry a value.

    A null property is left out, but sent as ``null`` to an option that
    takes JSON, and refused for a property in ``defaulted``; an empty
    list is sent by the option's ``--no-`` spelling, and left out by an
    option that has none.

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
            if flag.key not in arguments:
                continue
            if (
                null_switches is not None
                and flag.negation is not None
                and not flag.many
            ):
                null_switches.append(flag.option)
            elif null_switches is not None or flag.kind == "json":
                words += _valued(flag.option, "null")
            elif flag.key in defaulted:
                raise ValueError(
                    f"{flag.option}: cannot send null; leave it out for "
                    "its default"
                )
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
            word = (
                "null"
                if null_switches is not None and item is None
                else _word(flag.kind, flag.option, item)
            )
            words += _valued(flag.option, word)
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
) -> ToolFunction:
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
    return ToolFunction(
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


def _options_of(parent: CommandSpec) -> ToolFunction | None:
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
    levels: tuple[ToolFunction | None, ...],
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


def _flag_inputs(
    schema: Mapping[str, JsonValue],
    operation: MCPTool | GraphQLOperation | OpenAPIOperation | None,
) -> tuple[FlagInput, ...]:
    if isinstance(operation, GraphQLOperation):
        schema = option_schema(schema)
    return flag_leaf("", "", schema)[1]


def _sourced(
    name: str,
    words: tuple[str, ...],
    description: str,
    schema: Mapping[str, JsonValue],
    flags: bool,
    *,
    operation: MCPTool | GraphQLOperation | OpenAPIOperation | None = None,
    python_containers: bool = False,
) -> ToolFunction:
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
        operation (MCPTool | GraphQLOperation | OpenAPIOperation | None):
            the operation whose input schema describes these arguments.
        python_containers (bool): the function converts JSON containers.
    """
    properties = schema.get("properties")
    defaulted = frozenset(
        key
        for key, prop in (
            properties.items() if isinstance(properties, dict) else ()
        )
        if isinstance(prop, dict) and "default" in prop
    )
    lower = (
        functools.partial(
            flag_words,
            _flag_inputs(schema, operation),
            {},
            (),
            defaulted=defaulted,
        )
        if flags
        else json_words
    )
    return ToolFunction(
        name,
        words,
        description,
        schema,
        lower,
        operation=operation,
        python_containers=python_containers,
    )


def _flag_schema(
    schema: Mapping[str, JsonValue],
) -> tuple[Mapping[str, JsonValue], bool]:
    """A tool's schema as its leaf reads it, and whether that leaf takes
    options: flattened when it takes them, else as the server wrote it.

    Args:
        schema (Mapping[str, JsonValue]): the tool's input schema.
    """
    flat = flattened(schema)
    return (flat, True) if takes_flags(flat) else (schema, False)


def _source_kind(install: ToolInstall) -> str:
    source = source_of(install)
    if isinstance(source, mcp.MCPSource):
        return "mcp"
    if isinstance(source, GraphQLSource):
        return "graphql"
    if isinstance(source, OpenAPISource):
        return "openapi"
    assert isinstance(install, CLIInstall)
    cli = install.cli
    if cli.functions is not None:
        return "functions"
    if cli.script is not None:
        return "script"
    if cli.program is not None:
        return "program"
    return "cli"


def _source_description(install: ToolInstall) -> str:
    source = source_of(install)
    if isinstance(source, (mcp.MCPSource, OpenAPISource)):
        return source.title
    if isinstance(source, GraphQLSource):
        return "GraphQL operations"
    assert isinstance(install, CLIInstall)
    return install.cli.spec.description or ""


def functions_of(install: ToolInstall) -> list[ToolFunction]:
    """The native tools or generated functions of one registration.

    Args:
        install (ToolInstall): the installed source.
    """
    key = tool_name(install)
    kind = _source_kind(install)
    description = _source_description(install)
    if kind == "cli" and isinstance(install, CLIInstall):
        name = install.cli.spec.name
        if name and name != key:
            description = f"{name} ({description})" if description else name
    shell = isinstance(install, CLIInstall) and install.shell_enabled
    result = []
    for fn in _leaves_of(install, key):
        output: Mapping[str, JsonValue] | None
        if fn.mcp_tool is not None:
            schema = (fn.mcp_tool.definition or {}).get("outputSchema")
            output = schema if isinstance(schema, dict) else None
            read_only = tool_read_only(fn.mcp_tool)
        elif isinstance(fn.operation, (GraphQLOperation, OpenAPIOperation)):
            output = fn.operation.output_schema
            read_only = (
                not fn.operation.write
                if isinstance(fn.operation, GraphQLOperation)
                else fn.operation.method in READ_METHODS
            )
        else:
            assert isinstance(install, CLIInstall)
            leaf = install.cli.handlers.get(" ".join(fn.words[1:]))
            output = leaf.output_schema if leaf else None
            read_only = (
                kind in ("cli", "graphql", "openapi")
                and leaf is not None
                and leaf.fn is not None
                and not leaf.write
                and not leaf.write_when
                and leaf.write_if is None
            )
        result.append(
            replace(
                fn,
                owner=install.activity,
                host_tool=isinstance(install, CLIInstall)
                and install.cli.host_tool,
                source_name=key,
                source_description=description,
                shell_enabled=shell,
                kind=kind,
                output_schema=output,
                read_only=read_only,
            )
        )
    return result


def _has_cli_leaf(install: ToolInstall, name: str) -> TypeGuard[CLIInstall]:
    """A hidden CLI can cover every operation or only those needing file I/O."""
    return isinstance(install, CLIInstall) and name in install.cli.handlers


def _leaves_of(install: ToolInstall, key: str) -> Iterator[ToolFunction]:
    head = install.name
    source = source_of(install)
    if isinstance(source, mcp.MCPSource):
        for tool in source.tools:
            if isinstance(install, CLIInstall):
                yield _sourced(
                    tool.name,
                    (head, command_word(tool.name)),
                    tool.description,
                    *_flag_schema(tool.input_schema),
                    operation=tool,
                )
            else:
                yield ToolFunction(
                    tool.name,
                    (head, tool.name),
                    tool.description,
                    tool.input_schema,
                    json_words,
                    operation=tool,
                )
        return
    if source is not None:
        for op in source.operations:
            cli_only = isinstance(op, OpenAPIOperation) and requires_cli(op)
            yield _sourced(
                identifier(PREFIX, key, op.name),
                (head, op.name),
                op.description,
                op.input_schema,
                _has_cli_leaf(install, op.name),
                operation=None if cli_only else op,
            )
        return
    assert isinstance(install, CLIInstall)
    cli = install.cli
    if cli.functions is not None:
        for function in cli.functions.functions:
            yield _sourced(
                identifier(PREFIX, key, function.name),
                (head, function.name.replace("_", "-")),
                function.description,
                function.input_schema,
                True,
                python_containers=bool(function.conversions),
            )
        return
    raw = owns_argv(cli)
    for path, leaf in leaves(cli.spec):
        name = identifier(PREFIX, key, "_".join(path) if path else key)
        words = (head, *path)
        if raw or not takes_properties(leaf):
            fn = ToolFunction(
                name, words, leaf.description or "", _WORDS_SCHEMA, typed_words
            )
        else:
            fn = spec_function(name, words, leaf, _parents_of(cli.spec, path))
        yield fn if raw else _in_directory(fn, cli.spec)


def _without_directory(
    given: Mapping[str, JsonValue],
) -> dict[str, JsonValue]:
    return {k: v for k, v in given.items() if k != DIRECTORY_KEY}


def _in_directory(fn: ToolFunction, root: CommandSpec) -> ToolFunction:
    """``fn`` with the folder its command runs in as one more property,
    where its CLI has an option for that (git's ``-C``): whoever calls
    tools has no ``cd`` of its own.

    Args:
        fn (ToolFunction): a subcommand as a function.
        root (CommandSpec): the grammar of its CLI.
    """
    option = next(
        (one for one in root.arguments if root.operand_base in one.names), None
    )
    properties = fn.input_schema.get("properties")
    shown = properties if isinstance(properties, dict) else {}
    if option is None or DIRECTORY_KEY in shown:
        return fn

    def opening(given: Mapping[str, JsonValue]) -> list[str]:
        words = (
            fn.words
            if fn.opening is None
            else fn.opening(_without_directory(given))
        )
        directory = given.get(DIRECTORY_KEY)
        if directory is None:
            return list(words)
        said = _valued(
            argument_dest(option), _word("str", DIRECTORY_KEY, directory)
        )
        return [words[0], *said, *words[1:]]

    return replace(
        fn,
        input_schema={
            **fn.input_schema,
            "properties": {
                **shown,
                DIRECTORY_KEY: _property(option, "str", False),
            },
        },
        lower=lambda given: fn.lower(_without_directory(given)),
        opening=opening,
    )


def _parents_of(root: CommandSpec, path: tuple[str, ...]) -> list[CommandSpec]:
    chain: list[CommandSpec] = []
    node = root
    for verb in path:
        chain.append(node)
        node = next(child for child in node.subcommands if child.name == verb)
    return chain


_Target = Literal["code", "mcp", "codex"]


class CompiledTools:
    """Registration metadata only. Resolve aliases before applying session policy."""

    def __init__(self, installs: Mapping[str, ToolInstall]) -> None:
        self.operations = _operations_of(installs)
        self._mcp = {i.name for i in installs.values() if i.mcp}
        self._code = {i.name for i in installs.values() if i.code_mode}
        self._tables: dict[_Target, dict[str, ToolFunction]] = {}

    def resolve(self, target: _Target = "code") -> Mapping[str, ToolFunction]:
        if target not in self._tables:
            enabled = self._mcp if target == "mcp" else self._code
            self._tables[target] = _resolve_functions(
                self.operations, target, enabled
            )
        return self._tables[target]


_COMPILED: WeakKeyDictionary[ToolRevision, CompiledTools] = WeakKeyDictionary()


def compiled_tools(registry: ToolRegistry) -> CompiledTools:
    """Share definitions across sessions until this set of registrations changes.

    Args:
        registry (ToolRegistry): live registrations, never retained by the cache.
    """
    revision = registry.revision
    compiled = _COMPILED.get(revision)
    if compiled is None:
        compiled = _COMPILED[revision] = CompiledTools(
            registry.registrations()
        )
    return compiled


def _operations_of(
    installs: Mapping[str, ToolInstall],
) -> list[ToolFunction]:
    operations = [
        fn
        for _, install in sorted(installs.items())
        for fn in functions_of(install)
    ]
    reserved = {fn.name for fn in operations}
    if len(reserved) == len(operations):
        return operations
    generated: set[str] = set()
    for index, fn in enumerate(operations):
        if fn.mcp_tool is not None:
            continue
        if fn.name in generated:
            fn = _qualified(fn, reserved)
            reserved.add(fn.name)
            operations[index] = fn
        generated.add(fn.name)
    return operations


def _resolve_functions(
    operations: Sequence[ToolFunction],
    target: _Target,
    enabled: set[str],
) -> dict[str, ToolFunction]:
    table: dict[str, ToolFunction] = {}
    taken = {
        *TOOL_NAMES,
        "tool_search",
        "store",
        "load",
        "text",
        "exit",
        "log",
        "tools",
    }
    if target == "mcp":
        taken.update(MCP_TOOL_NAMES)
    seen: set[str] = set()
    for fn in operations:
        if target == "codex" and fn.mcp_tool is not None:
            continue
        if fn.name in seen or (
            target == "mcp"
            and (fn.name == "doctor" or fn.name.startswith("vfs_"))
        ):
            taken.add(fn.name)
        seen.add(fn.name)
    for fn in operations:
        if fn.mcp_tool is not None and (target == "codex" or fn.name in taken):
            fn = _qualified(fn, seen)
            seen.add(fn.name)
        if fn.words[0] in enabled:
            table[fn.name] = fn
    return table


_PYTHON_RESERVED = frozenset(
    (
        "False None True and as assert async await break class continue def del "
        "elif else except finally for from global if import in is lambda nonlocal "
        "not or pass raise return try while with yield abs all any ascii bin bool "
        "breakpoint bytearray bytes callable chr classmethod compile complex "
        "delattr dict dir divmod enumerate eval exec filter float format "
        "frozenset getattr globals hasattr hash help hex id input int isinstance "
        "issubclass iter len list locals map max memoryview min next object oct "
        "open ord pow print property range repr reversed round set setattr slice "
        "sorted staticmethod str sum super tuple type vars zip __import__ "
        "argv stdin __name__ __file__ tools yield_control notify exit "
        "ValueError TypeError RuntimeError KeyError Exception SystemExit "
    ).split()
)


def _qualified(fn: ToolFunction, taken: set[str]) -> ToolFunction:
    base = (
        identifier(PREFIX, fn.source_name or fn.words[0], fn.name)
        if fn.mcp_tool is not None
        else fn.name
    )
    name, index = base, 1
    while name in taken:
        index += 1
        name = f"{base}__{index}"
    return replace(fn, name=name)


def python_functions(
    functions: Mapping[str, ToolFunction],
) -> dict[str, ToolFunction]:
    """Give tools that shadow builtins or lack a Python identifier a callable name.

    Args:
        functions (Mapping[str, ToolFunction]): the visible catalog.
    """
    taken = set(functions)
    result = {}
    for fn in functions.values():
        if fn.mcp_tool is not None and (
            fn.name in _PYTHON_RESERVED or identifier(fn.name) != fn.name
        ):
            fn = _qualified(fn, taken)
            taken.add(fn.name)
        result[fn.name] = fn
    return result


_MAX_DEPTH = 100


def _parsed(text: str, *, strict: bool = False) -> JsonValue:
    """``text`` read as the JSON it holds, else ``text`` itself. A reply
    nesting deeper than ``_MAX_DEPTH`` levels stays text: a runtime's
    bridge encodes a value a frame or more a level, and text crosses any.

    Args:
        text (str): what a function's line printed.
        strict (bool): require a JSON value for a declared result schema.
    """
    if not strict and text.lstrip(" \t\n\r")[:1] not in ("{", "["):
        return text
    try:
        value: JsonValue = strict_json(text)
    except (ValueError, RecursionError) as error:
        if strict:
            raise ValueError("invalid JSON result") from error
        logger.debug(
            "a function answered text that opens like JSON and is not: %s",
            error,
        )
        return text
    if _deeper(value, _MAX_DEPTH):
        if strict:
            raise ValueError("JSON result too deep")
        logger.debug(
            "a function answered JSON nested past %d levels", _MAX_DEPTH
        )
        return text
    return value


def _deeper(value: JsonValue, limit: int) -> bool:
    """Whether ``value`` nests objects and lists more than ``limit``
    deep, walked without recursion."""
    stack: list[tuple[JsonValue, int]] = [(value, 1)]
    while stack:
        node, level = stack.pop()
        if isinstance(node, dict):
            children: list[JsonValue] = list(node.values())
        elif isinstance(node, list):
            children = node
        else:
            continue
        if level > limit:
            return True
        stack.extend((child, level + 1) for child in children)
    return False


async def call_function(
    function: ToolFunction,
    arguments: Mapping[str, JsonValue],
    shell: CLIShell,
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
    a line that fails too; a line that succeeds printing a JSON object,
    such as an API's reply, also answers it as ``structuredContent``.
    MCP requires an object, so other declared JSON results go under
    ``structuredContent.result``.

    Args:
        function (ToolFunction): the function.
        arguments (Mapping[str, JsonValue]): the call's one object.
        shell (CLIShell): runs a line in the calling session.
        mode (CodeMode): whose answer to give.

    Raises:
        FunctionError: the call failed, under ``claude_code``.
    """
    text, failed = await invoke_function(function, arguments, shell)
    if not isinstance(text, str):
        return text if mode == "codex" else _file_of(function, text)
    if mode == "codex":
        return function.mcp_result(text, failed)
    if failed:
        raise FunctionError(function.name, text)
    return _parsed(text)


def _allow_set_duplicates(schema: JsonValue) -> None:
    """Python set and frozenset constructors deduplicate their inputs."""
    if isinstance(schema, dict):
        if schema.get("type") == "array":
            schema.pop("uniqueItems", None)
        for child in schema.values():
            _allow_set_duplicates(child)
    elif isinstance(schema, list):
        for item in schema:
            _allow_set_duplicates(item)


def _optional_defaults(
    schema: Mapping[str, JsonValue],
) -> Mapping[str, JsonValue]:
    """``schema`` with each required property that has a default made
    optional, as its command makes it: a call that leaves it out gets the
    default the server applies, as Langfuse's MCP applies ``limit``'s.
    Which properties have one is read ``flattened``, as the command reads
    it, so a property under ``allOf`` or behind a ``$ref`` counts too;
    each is then dropped from the ``required`` of every schema that makes
    up the object, in a copy, so every other constraint and reference
    stays as the server wrote it.

    Args:
        schema (Mapping[str, JsonValue]): a tool's input schema.
    """
    flat = flattened(schema)
    required = flat.get("required")
    properties = flat.get("properties")
    if not isinstance(required, list) or not isinstance(properties, dict):
        return schema
    relaxed: set[str] = set()
    for key in required:
        prop = properties.get(key) if isinstance(key, str) else None
        if (
            isinstance(key, str)
            and isinstance(prop, dict)
            and "default" in prop
        ):
            relaxed.add(key)
    if not relaxed:
        return schema
    copied = copy.deepcopy(dict(schema))
    for part in _composing(copied):
        wanted = part.get("required")
        if isinstance(wanted, list):
            part["required"] = [key for key in wanted if key not in relaxed]
    return copied


def _composing(root: dict[str, JsonValue]) -> list[dict[str, JsonValue]]:
    """The schemas that make up ``root``'s object, as ``flattened`` merges
    them: itself, each ``allOf`` member and each local ``$ref`` target
    among them. A target is copied in place of the reference that reaches
    it (``allOf`` of the copy), so relaxing it leaves the one a nested
    property may also reference as written; a reference back to one the
    walk came through stays a reference.

    Args:
        root (dict[str, JsonValue]): a copy of the schema, changed here.
    """
    found: list[dict[str, JsonValue]] = []
    stack: list[tuple[dict[str, JsonValue], frozenset[str]]] = [
        (root, frozenset())
    ]
    while stack:
        part, through = stack.pop()
        found.append(part)
        ref = part.get("$ref")
        target = local_target(root, ref)
        if (
            isinstance(ref, str)
            and ref not in through
            and isinstance(target, dict)
        ):
            del part["$ref"]
            members = part.get("allOf")
            part["allOf"] = [
                *(members if isinstance(members, list) else []),
                copy.deepcopy(target),
            ]
            through = through | {ref}
        members = part.get("allOf")
        if isinstance(members, list):
            stack.extend((m, through) for m in members if isinstance(m, dict))
    return found


async def invoke_function(
    function: ToolFunction,
    arguments: Mapping[str, JsonValue],
    shell: CLIShell,
) -> tuple[str | dict[str, JsonValue], bool]:
    """Run one operation and return its text, or an MCP result that holds
    the file it is, and its failure flag.

    Args:
        function (ToolFunction): the installed operation.
        arguments (Mapping[str, JsonValue]): the call's input.
        shell (Callable): the caller's session or a program's child.
    """
    try:
        function.validate_arguments(arguments)
        argv = function.argv(arguments)
    except ValueError as error:
        said = f"{' '.join(function.words)}: {error}"
        return said, True
    call = CLIInvocation(function.owner, argv) if function.owner else None
    io = await shell(shell_join(argv), call)
    failed = io.exit_code != 0
    if function.kind == "openapi" and not failed:
        printed = await io.materialize_stdout()
        if answer_text("", printed) is None:
            url, media = f"tool:{function.name}", type_of_file(printed)
            return _file_result(OpenAPIFile(url, media, printed)), False
    out, err = await io.stdout_str(), await io.stderr_str()
    return ((err or out) if failed else out).removesuffix("\n"), failed


def _file_result(file: OpenAPIFile) -> dict[str, JsonValue]:
    """A file an API answered with, as an MCP result carries one.

    Args:
        file (OpenAPIFile): the answer.
    """
    blob = base64.b64encode(file.data).decode()
    kind = file.media_type.split("/")[0]
    block: dict[str, JsonValue] = (
        {"type": kind, "data": blob, "mimeType": file.media_type}
        if kind in ("image", "audio")
        else {
            "type": "resource",
            "resource": {
                "uri": file.url,
                "mimeType": file.media_type,
                "blob": blob,
            },
        }
    )
    return {"content": [block], "isError": False}


def _file_of(
    function: ToolFunction, result: Mapping[str, JsonValue]
) -> dict[str, JsonValue] | None:
    """The block of a file an API answered with; None for any other
    result."""
    content = result.get("content")
    block = content[0] if isinstance(content, list) and content else None
    if function.mcp_tool is not None or not isinstance(block, dict):
        return None
    return None if block.get("type") == "text" else block


def _block_text(block: JsonValue) -> str | None:
    """What a content block reads as text: its own text, or for a file its
    type and size."""
    if not isinstance(block, dict):
        return None
    resource = block.get("resource")
    held = resource if isinstance(resource, dict) else block
    if isinstance(text := held.get("text"), str):
        return text
    data = held.get("blob", held.get("data"))
    if not isinstance(data, str):
        return None
    media = held.get("mimeType")
    size = len(data.rstrip("=")) * 3 // 4
    return f"{media if isinstance(media, str) else 'file'}, {size} bytes"


def mcp_text(result: Mapping[str, JsonValue]) -> str:
    """Render a text preview for clients that only consume text.

    Args:
        result (Mapping[str, JsonValue]): the upstream MCP response.
    """
    content = result.get("content")
    blocks = content if isinstance(content, list) else []
    parts = [text for b in blocks if (text := _block_text(b)) is not None]
    if not parts and "structuredContent" in result:
        return compact_json_text(result["structuredContent"])
    return "\n".join(parts).removesuffix("\n")


def _failure(message: str) -> dict[str, JsonValue]:
    return {"content": [{"type": "text", "text": message}], "isError": True}


def _policy_words(
    function: ToolFunction, arguments: Mapping[str, JsonValue]
) -> tuple[list[str], tuple[str, ...]]:
    """Separate null switches from the words that the CLI grammar can read.

    A Boolean switch only expresses true or false. Its explicit null goes
    straight into policy facts, since parsing --flag=null loses the value.

    Args:
        function (ToolFunction): the tool and its optional CLI mapping.
        arguments (Mapping[str, JsonValue]): the structured arguments.
    """
    if function.lower is json_words:
        return json_words(arguments), ()
    properties = function.input_schema.get("properties")
    keys = properties if isinstance(properties, dict) else {}
    options = {k: v for k, v in arguments.items() if k in keys}
    extra = {k: v for k, v in arguments.items() if k not in keys}
    nulls: tuple[str, ...] = ()
    if any(
        value is None or (isinstance(value, list) and None in value)
        for value in options.values()
    ):
        inputs = _flag_inputs(function.input_schema, function.operation)
        switches: list[str] = []
        words = flag_words(inputs, {}, (), options, null_switches=switches)
        nulls = tuple(switches)
    else:
        words = function.lower(options)
    return words + (json_words(extra) if extra else []), nulls


async def _invoke_structured(
    install: ToolInstall,
    function: ToolFunction,
    payload: dict[str, JsonValue],
    ids: IdSource,
) -> dict[str, JsonValue]:
    source = source_of(install)
    client = install.client
    op = function.operation
    tool = function.mcp_tool
    try:
        if (
            isinstance(source, mcp.MCPSource)
            and isinstance(client, mcp.MCPClient)
            and tool is not None
            and any(item is tool for item in source.tools)
        ):
            schema = (tool.definition or {}).get("outputSchema")
            answer = await client.call_tool(tool.name, payload, schema)
            return answer.model_dump(
                mode="json", by_alias=True, exclude_unset=True
            )
        if isinstance(source, GraphQLSource):
            from mirage.core.graphql.client import (  # noqa: PLC0415 - cold start
                GraphQLClient,
            )

            if (
                isinstance(client, GraphQLClient)
                and isinstance(op, GraphQLOperation)
                and any(item is op for item in source.operations)
            ):
                said = await client.execute(op, payload)
                result = function.mcp_result(said.data, False)
                if said.errors is None:
                    return result
                content = as_array(result["content"])
                text: JsonValue = {"type": "text", "text": said.errors}
                return {
                    **result,
                    "content": [*content, text],
                    "isError": True,
                }
        if isinstance(source, OpenAPISource):
            from mirage.core.openapi.client import (  # noqa: PLC0415 - cold start
                OpenAPIClient,
            )

            if (
                isinstance(client, OpenAPIClient)
                and isinstance(op, OpenAPIOperation)
                and any(item is op for item in source.operations)
            ):
                reply = await client.execute(op, payload, ids=ids)
                if isinstance(reply, OpenAPIFile):
                    return _file_result(reply)
                return function.mcp_result(reply, False)
    except (GraphQLRequestError, OpenAPIRequestError) as error:
        return _failure(f"{function.words[-1]}: {error}")
    return _failure(f"{function.name}: tool unavailable")


async def direct_structured(
    registry: MountRegistry,
    session: SessionState,
    function: ToolFunction,
    arguments: Mapping[str, JsonValue],
) -> dict[str, JsonValue]:
    """Apply the line deadline to a direct call. A program already has one.

    Args:
        registry (MountRegistry): workspace registrations and limits.
        session (SessionState): the caller.
        function (ToolFunction): tool from the visible catalog.
        arguments (Mapping[str, JsonValue]): structured arguments.
    """
    seconds = under_ceiling(
        line_timeout(registry.command_limits, session.command_limits),
        registry.ceilings.max_line_seconds,
    )
    try:
        return await run_with_timeout(
            call_structured(registry, session, function, arguments),
            seconds,
            LINE_NAME,
        )
    except CommandTimeoutError as error:
        return _failure(str(error))


async def call_structured(
    registry: MountRegistry,
    session: SessionState,
    function: ToolFunction,
    arguments: Mapping[str, JsonValue],
) -> dict[str, JsonValue]:
    """Check the CLI's policy facts and send the original arguments.

    Args:
        registry (MountRegistry): workspace registrations and policies.
        session (SessionState): the caller.
        function (ToolFunction): tool from the visible catalog.
        arguments (Mapping[str, JsonValue]): structured arguments.
    """
    name = function.words[0]
    install = registry.tools.registration(name)
    if install is None or install.activity is not function.owner:
        return _failure(f"{function.name}: tool unavailable")
    client = install.client
    kind = "MCP" if function.mcp_tool is not None else "tool"
    denied = _failure(f"{function.name}: Permission denied")
    if not allowed(session, registry, session.cwd, function.words, node=True):
        return denied
    release = install.activity.acquire()
    try:
        policies = registry.policies
        sid = session.session_id
        views = policies.views
        view, vfs, caller = (views(sid, session) if views else None) or (
            None,
            None,
            None,
        )
        try:
            payload = copy.deepcopy(dict(arguments))
            function.validate_arguments(payload)
            options, nulls = _policy_words(function, payload)
            tokens = (*function.words, *options)
        except (TypeError, ValueError) as error:
            logger.debug("Invalid tool arguments: %s", type(error).__name__)
            return _failure(f"{function.name}: invalid {kind} arguments")
        argv = tokens[1:]
        reading = None
        if _has_cli_leaf(install, function.words[1]):
            grammar = registry
            if not install.shell_enabled:
                grammar = copy.copy(registry)
                grammar.tools = registry.tools.for_call(install)
            reading = read_line(grammar, name, argv, argv, session.cwd)
            if reading.read is None or reading.program != function.words:
                return denied
        words = context_words(name, reading, ()) if reading else ()
        read = (
            reading.read
            if reading
            else CommandRead(function.words, operands=tokens[-1:])
        )
        if nulls:
            assert read is not None
            added = tuple(
                CommandWord(f"{flag}=null", WordKind.OPTION, flag)
                for flag in nulls
            )
            words += added
            tokens += tuple(word.text for word in added)
            argv = tokens[1:]
            read = replace(
                read,
                flags=read.flags
                + tuple(FlagFact(flag, ("null",)) for flag in nulls),
            )
        line = shell_join(tokens)
        ctx = CommandContext(
            command=name,
            paths=(),
            argv=argv,
            cwd=session.cwd,
            line=line,
            session_id=sid,
            tokens=tokens,
            program=function.words,
            words=words,
            read=read,
            write=not function.read_only,
            session=view,
            vfs=vfs,
            caller=caller,
        )
        if (
            await resolved(
                ctx, await policies.pre_command(ctx), registry, None, None
            )
            is not None
        ):
            return denied
        route = RouteContext(line, (ctx,), sid, view, vfs, caller)
        action, _ = await policies.pre_execute(route, placed=True)
        if isinstance(action, Ask):
            if (
                await registry.decisions.resolve(*op_question(route, action))
                is not None
            ):
                return denied
        elif action is not None:
            return denied
        bound = bind_caller(
            current_caller().changed({"command": name, "invocation": ctx})
        )
        try:
            result = await run_with_egress(
                registry.network_of(session.network),
                policies,
                _invoke_structured(install, function, payload, session.ids),
                sid,
            )
        except MemoryExhausted:
            raise
        except Exception as error:
            logger.debug("Tool call failed: %s", type(error).__name__)
            return _failure(f"{function.name}: {kind} call failed")
        finally:
            reset_caller(bound)
            if ctx.write:
                await registry.drop_caches(client)
        code = int(result.get("isError") is True)
        error_text = mcp_text(result) if code else ""
        if (
            await post_command_gate(
                policies,
                CommandResultContext(
                    **{f.name: getattr(ctx, f.name) for f in fields(ctx)},
                    exit_code=code,
                    stderr=error_text,
                ),
            )
            is not None
        ):
            return denied
        data = compact_json_text(result).encode()
        refused, policy_limit = await post_execute_gate(
            policies,
            ExecuteResultContext(
                **{f.name: getattr(route, f.name) for f in fields(route)},
                producer=Producer(command=name),
                exit_code=code,
                output=data,
                stderr=error_text.encode(),
                results=ExecutionNode(
                    command=line, stderr=error_text.encode(), exit_code=code
                ).to_dict(),
            ),
        )
        if refused is not None:
            return denied
        configured = resolve_limit(
            name,
            workspace_limits=registry.command_limits,
            profile_limits=session.command_limits,
        )
        limit = Limit.aggr((configured, policy_limit))
        if limit is not None:
            # JSON escapes newlines. Bound the wire bytes and the displayed lines
            # separately, refusing a partial MCP envelope.
            if limit.max_bytes is not None and len(data) > limit.max_bytes:
                return _failure(
                    f"{function.name}: {kind} result exceeds output limit"
                )
            if limit.max_lines is not None:
                text = mcp_text(result).encode()
                capped, _, _ = await guard_output(text, None, code, limit)
                if capped != text:
                    return _failure(
                        f"{function.name}: {kind} result exceeds output limit"
                    )
        return result
    finally:
        release()


def function_visible(
    registry: MountRegistry, session: SessionState, fn: ToolFunction
) -> bool:
    """Check the current registration and command policy at lookup time."""
    install = registry.tools.registration(fn.words[0])
    return (
        install is not None
        and install.activity is fn.owner
        and allowed(session, registry, session.cwd, fn.words, node=True)
    )


def visible_functions(
    registry: MountRegistry,
    session: SessionState,
    functions: Mapping[str, ToolFunction],
) -> dict[str, ToolFunction]:
    """Keep live registrations on the same permitted paths as SKILL.md.

    Args:
        registry (MountRegistry): the workspace's live mounts and CLIs.
        session (SessionState): the calling session.
        functions (Mapping[str, ToolFunction]): installed functions.
    """
    return {
        name: fn
        for name, fn in functions.items()
        if function_visible(registry, session, fn)
    }


def bound_functions(
    registry: MountRegistry,
    session: SessionState,
    shell: CLIShell,
    *,
    python: bool,
) -> tuple[dict[str, FunctionCall], Callable[[], JsonValue] | None]:
    """Bind calls to the shell and discovery to the session's visible catalog.

    Args:
        registry (MountRegistry): the workspace's live mounts and CLIs.
        session (SessionState): the program's session.
        shell (CLIShell): runs a line in the calling session.
        python (bool): a Monty program: Python names for tools that need
            them, and JSON-schema definitions from ``tool_search`` and
            ``ALL_TOOLS``.
    """
    codex = registry.code_mode == "codex"
    functions = visible_functions(
        registry,
        session,
        compiled_tools(registry.tools).resolve("codex" if codex else "code"),
    )
    if python:
        functions = python_functions(functions)
    calls: dict[str, FunctionCall] = {
        name: functools.partial(
            _bound,
            function=function,
            shell=shell,
            registry=registry,
            session=session,
            mode=registry.code_mode,
        )
        for name, function in functions.items()
    }

    def visible() -> dict[str, ToolFunction]:
        return visible_functions(registry, session, functions)

    async def find(arguments: Mapping[str, JsonValue]) -> JsonValue:
        found = definitions if python or not codex else search
        with operation_span(
            "tool.call", tool_attributes("tool_search", session.session_id)
        ) as span:
            tool_input(span, arguments)
            answer = found(visible(), arguments)
            tool_output(span, answer)
            return answer

    calls["tool_search"] = find
    if not codex:
        return calls, None
    # Monty copies nested schemas into the guest only when it resolves ALL_TOOLS.
    if python:
        return calls, lambda: listing(visible(), detach=False)
    return calls, lambda: catalog(visible())


async def _bound(
    arguments: Mapping[str, JsonValue],
    function: ToolFunction,
    shell: CLIShell,
    registry: MountRegistry,
    session: SessionState,
    mode: CodeMode,
) -> JsonValue:
    with tool_span(
        registry.record_clock,
        "tool.call",
        tool_attributes(function, session.session_id),
    ) as (span, fail):
        tool_input(span, arguments)
        if function.operation is None:
            answer = await call_function(function, arguments, shell, mode)
        else:
            result = await call_structured(
                registry, session, function, arguments
            )
            if mode == "codex":
                answer = {"isError": False, **result}
            elif result.get("isError") is True:
                raise FunctionError(function.name, mcp_text(result))
            elif (
                function.mcp_tool is not None and "structuredContent" in result
            ):
                answer = result["structuredContent"]
            else:
                file = _file_of(function, result)
                answer = _parsed(mcp_text(result)) if file is None else file
        if (
            mode == "codex"
            and isinstance(answer, dict)
            and answer.get("isError") is True
        ):
            fail()
        tool_output(span, answer)
        return answer
