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

from mirage.commands.cli.mcp.annotations import tool_read_only
from mirage.commands.cli.mcp.call import call_tool, causes
from mirage.commands.cli.mcp.constants import NAME
from mirage.commands.cli.mcp.errors import MCPToolsError
from mirage.commands.cli.mcp.prompts import (
    get_prompt,
    list_prompts,
    prompt_leaves,
)
from mirage.commands.cli.mcp.resources import (
    list_resources,
    read_resource,
    resource_leaves,
)
from mirage.commands.cli.mcp.types import MCPSource, MCPTool
from mirage.commands.cli.source import (
    command_clash,
    flag_leaf,
    flattened,
    inputs_note,
    json_leaf,
    takes_flags,
)
from mirage.commands.cli.types import CLI, CLIHandler, FlagInput
from mirage.commands.spec.types import CommandSpec
from mirage.core.mcp.client import MCPClient, refusal, timed_out
from mirage.core.mcp.config import MCPConfig
from mirage.core.mcp.constants import MAX_TOOLS
from mirage.machine.handle import MachineHandle
from mirage.types import JsonValue
from mirage.utils.naming import command_word


def check_names(tools: Sequence[MCPTool], others: bool = False) -> None:
    """Refuse a tool list no CLI can be made from.

    Args:
        tools (Sequence[MCPTool]): the server's tools.
        others (bool): whether the server also serves resources or
            prompts, which make a CLI without any tool.

    Raises:
        MCPToolsError: no tools and nothing else, more than
            ``MAX_TOOLS``, a name that reads as an option, or two names
            that become the same subcommand.
    """
    if not tools and not others:
        raise MCPToolsError("the server lists no tools")
    if len(tools) > MAX_TOOLS:
        raise MCPToolsError(f"the server lists more than {MAX_TOOLS} tools")
    clash = command_clash(
        [(tool.name, command_word(tool.name)) for tool in tools], "tool"
    )
    if clash is not None:
        raise MCPToolsError(clash)


def leaf(tool: MCPTool) -> tuple[CommandSpec, tuple[FlagInput, ...] | None]:
    """One tool's subcommand: its first line, the rest and its schema,
    taking one option per argument unless its schema, flattened, is still
    composed, when it takes one JSON object; and its options, None for
    the JSON object.

    Args:
        tool (MCPTool): the tool.

    Raises:
        MCPToolsError: an argument has no usable option name.
    """
    name = command_word(tool.name)
    schema = flattened(tool.input_schema)
    if not takes_flags(schema):
        spec = json_leaf(
            name,
            tool.description,
            tool.input_schema,
            "the tool's arguments as one object",
        )
        return spec, None
    try:
        return flag_leaf(name, tool.description, schema)
    except ValueError as error:
        raise MCPToolsError(f"tool {tool.name!r}: {error}") from None


def build_cli(source: MCPSource) -> CLI:
    """The CLI an MCP server's tool list becomes, one subcommand a tool.

    Args:
        source (MCPSource): the server's title and tools.

    Raises:
        MCPToolsError: the tool list cannot be made into a CLI.
    """
    check_names(source.tools, source.resources or source.prompts)
    leaves = [leaf(tool) for tool in source.tools]
    handlers = {
        command_word(tool.name): CLIHandler(
            fn=functools.partial(call_tool, tool, inputs),
            write=not tool_read_only(tool),
        )
        for tool, (_, inputs) in zip(source.tools, leaves)
    }
    served = [
        (spec, fn)
        for wanted, specs, fns in (
            (
                source.resources,
                resource_leaves(),
                (list_resources, read_resource),
            ),
            (source.prompts, prompt_leaves(), (list_prompts, get_prompt)),
        )
        if wanted
        for spec, fn in zip(specs, fns)
        if spec.name not in handlers
    ]
    for spec, fn in served:
        handlers[spec.name] = CLIHandler(fn=fn, write=False)
    return CLI(
        spec=CommandSpec(
            name=NAME,
            description=source.title,
            epilog=inputs_note(
                [spec.name for spec, inputs in leaves if inputs is None],
            ),
            subcommands=(
                *(spec for spec, _ in leaves),
                *(spec for spec, _ in served),
            ),
        ),
        handlers=handlers,
        config_model=MCPConfig,
        client=MCPClient,
        source=source,
    )


async def mcp_source(
    config: MCPConfig | Mapping[str, JsonValue],
    machine: MachineHandle | None = None,
) -> MCPSource:
    """Read the server's tool definitions before any CLI conversion.

    Args:
        config (MCPConfig | Mapping[str, JsonValue]): the server's URL
            and auth, or its command.
        machine (MachineHandle | None): the machine that runs the
            server's command.

    Raises:
        ValidationError: the config is not an MCPConfig.
        MCPToolsError: the server could not be listed.
    """
    validated = MCPConfig.model_validate(config)
    client = MCPClient(validated, machine)
    try:
        title, tools, offers = await client.list_tools()
    except Exception as error:
        reason = refusal(error) or (
            "MCP server timed out"
            if timed_out(error)
            else "; ".join(causes(error))
        )
        raise MCPToolsError(
            f"cannot list the server's tools: {reason}"
        ) from error
    finally:
        await client.close()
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
        resources="resources" in offers,
        prompts="prompts" in offers,
        discover=client.discover,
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
