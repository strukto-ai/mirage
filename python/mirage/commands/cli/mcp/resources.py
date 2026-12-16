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

from mcp import types

from mirage.accessor.mcp import MCPAccessor
from mirage.commands.cli.mcp.call import failed, listed, render
from mirage.commands.cli.mcp.constants import LIST_RESOURCES, READ_RESOURCE
from mirage.commands.config import Context
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.io.types import IOResult
from mirage.types import PathSpec


def resource_leaves() -> tuple[CommandSpec, CommandSpec]:
    """The two subcommands a server's resources become: one lists them
    and its resource templates, one reads a resource by its URI."""
    return (
        CommandSpec(
            name=LIST_RESOURCES,
            description=(
                "List the server's resources and resource templates, one "
                "JSON object a line."
            ),
        ),
        CommandSpec(
            name=READ_RESOURCE,
            description=(
                "Read one resource by its URI: a listed one, or a template "
                "filled in."
            ),
            arguments=(Argument("URI", help="the resource's URI"),),
        ),
    )


async def list_resources(
    accessor: MCPAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Print every resource, then every resource template, as one compact
    JSON object a line, as the server lists them.

    Args:
        accessor (MCPAccessor): the install's server.
        paths (list[PathSpec]): unused.
        texts (list[str]): unused; the subcommand takes no operand.
        ctx (Context): the command context.
    """
    try:
        resources = await accessor.list_resources()
        templates = await accessor.list_resource_templates()
    except Exception as error:
        return failed(LIST_RESOURCES, error)
    return listed(
        [
            item.model_dump(mode="json", by_alias=True, exclude_none=True)
            for item in [*resources, *templates]
        ]
    ), IOResult()


async def read_resource(
    accessor: MCPAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Print one resource's contents: one blob alone as its bytes, else
    each text content as its text and each blob as a one-line note.

    Args:
        accessor (MCPAccessor): the install's server.
        paths (list[PathSpec]): unused.
        texts (list[str]): the URI.
        ctx (Context): the command context.
    """
    try:
        result = await accessor.read_resource(texts[0])
    except Exception as error:
        return failed(READ_RESOURCE, error)
    blocks: list[types.ContentBlock] = [
        types.EmbeddedResource(type="resource", resource=contents)
        for contents in result.contents
    ]
    return render(types.CallToolResult(content=blocks)), IOResult()
