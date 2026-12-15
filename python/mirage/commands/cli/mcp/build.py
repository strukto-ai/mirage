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
from collections.abc import Mapping, Sequence

from mirage.accessor.mcp import MCPAccessor, refusal, timed_out
from mirage.commands.cli.mcp.call import call_tool, causes, command_name
from mirage.commands.cli.mcp.constants import NAME
from mirage.commands.cli.mcp.errors import MCPToolsError
from mirage.commands.cli.mcp.types import MCPSource, MCPTool
from mirage.commands.cli.source import (
    command_clash,
    flag_leaf,
    inputs_note,
    json_leaf,
    takes_flags,
)
from mirage.commands.cli.types import CLI, CLIHandler, FlagInput
from mirage.commands.spec.types import CommandSpec
from mirage.core.mcp.config import MCPConfig
from mirage.core.mcp.constants import MAX_TOOLS
from mirage.types import JsonValue


def check_names(tools: Sequence[MCPTool]) -> None:
    """Refuse a tool list no CLI can be made from.

    Args:
        tools (Sequence[MCPTool]): the server's tools.

    Raises:
        MCPToolsError: no tools, more than ``MAX_TOOLS``, a name that
            reads as an option, or two names that become the same
            subcommand.
    """
    if not tools:
        raise MCPToolsError("the server lists no tools")
    if len(tools) > MAX_TOOLS:
        raise MCPToolsError(f"the server lists more than {MAX_TOOLS} tools")
    clash = command_clash(
        [(tool.name, command_name(tool.name)) for tool in tools], "tool"
    )
    if clash is not None:
        raise MCPToolsError(clash)


def leaf(
    tool: MCPTool, flags: bool = True
) -> tuple[CommandSpec, tuple[FlagInput, ...] | None]:
    """One tool's subcommand: its first line, the rest and its schema,
    taking one option per argument unless its schema is composed, or
    without ``flags`` one JSON object; and its options, None for the JSON
    object.

    Args:
        tool (MCPTool): the tool.
        flags (bool): take options; false takes one JSON object.

    Raises:
        MCPToolsError: an argument has no usable option name.
    """
    name = command_name(tool.name)
    if not flags or not takes_flags(tool.input_schema):
        spec = json_leaf(
            name,
            tool.description,
            tool.input_schema,
            "the tool's arguments as one object",
        )
        return spec, None
    try:
        return flag_leaf(name, tool.description, tool.input_schema)
    except ValueError as error:
        raise MCPToolsError(f"tool {tool.name!r}: {error}") from None


def build_cli(source: MCPSource) -> CLI:
    """The CLI an MCP server's tool list becomes, one subcommand a tool.

    Args:
        source (MCPSource): the server's title and tools.

    Raises:
        MCPToolsError: the tool list cannot be made into a CLI.
    """
    check_names(source.tools)
    leaves = [leaf(tool, source.flags) for tool in source.tools]
    return CLI(
        spec=CommandSpec(
            name=NAME,
            description=source.title,
            epilog=inputs_note(
                source.flags,
                [spec.name for spec, inputs in leaves if inputs is None],
            ),
            subcommands=tuple(spec for spec, _ in leaves),
        ),
        handlers={
            command_name(tool.name): CLIHandler(
                fn=functools.partial(call_tool, tool.name, inputs),
                write=tool.annotations.get("readOnlyHint") is not True,
            )
            for tool, (_, inputs) in zip(source.tools, leaves)
        },
        config_model=MCPConfig,
        accessor=MCPAccessor,
        mcp=source,
    )


async def mcp_source(
    config: MCPConfig | Mapping[str, JsonValue],
) -> MCPSource:
    """Read the server's tool definitions before any CLI conversion.

    Args:
        config (MCPConfig | Mapping[str, JsonValue]): the server's URL
            and auth.

    Raises:
        ValidationError: the config is not an MCPConfig.
        MCPToolsError: the server could not be listed.
    """
    validated = MCPConfig.model_validate(config)
    try:
        title, tools = await MCPAccessor(validated).list_tools()
    except Exception as error:
        reason = refusal(error) or (
            "MCP server timed out"
            if timed_out(error)
            else "; ".join(causes(error))
        )
        raise MCPToolsError(
            f"cannot list the server's tools: {reason}"
        ) from error
    return MCPSource(
        title=title,
        tools=tuple(
            MCPTool(
                name=tool.name,
                description=tool.description or "",
                input_schema=tool.input_schema,
                annotations=(
                    tool.annotations.model_dump(
                        by_alias=True, exclude_none=True
                    )
                    if tool.annotations
                    else {}
                ),
                definition=tool.model_dump(
                    mode="json", by_alias=True, exclude_unset=True
                ),
            )
            for tool in tools
        ),
        flags=validated.flags,
    )


async def mcp_cli(config: MCPConfig | Mapping[str, JsonValue]) -> CLI:
    """Read a streamable-HTTP MCP server's tools and build its CLI.

    Install it with ``ws.register_cli(name, cli, config)``.

    Args:
        config (MCPConfig | Mapping[str, JsonValue]): the server's URL
            and auth.

    Raises:
        ValidationError: the config is not an MCPConfig.
        MCPToolsError: the server could not be listed, or its tools
            cannot be made into a CLI.
    """
    return build_cli(await mcp_source(config))
