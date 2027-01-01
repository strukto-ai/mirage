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
import binascii
import logging
import re
from collections.abc import Iterator

from mcp import types

from mirage.commands.cli.mcp.types import MCPTool
from mirage.commands.cli.operand import flag_object, json_object
from mirage.commands.cli.types import FlagInput
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.mcp.client import MCPClient, answered, refusal, timed_out
from mirage.core.render.json import compact_json_text
from mirage.io.types import IOResult
from mirage.shell.bytes import encode_text
from mirage.types import JsonValue, PathSpec
from mirage.utils.naming import command_word

logger = logging.getLogger(__name__)


def causes(error: BaseException) -> Iterator[str]:
    """The leaf errors inside an exception group, one each.

    Args:
        error (BaseException): what connecting or calling raised.
    """
    if isinstance(error, BaseExceptionGroup):
        for inner in error.exceptions:
            yield from causes(inner)
    else:
        yield f"{type(error).__name__}: {error}"


def _decoded(data: str) -> bytes | None:
    """Base64 text as bytes, ASCII whitespace and missing padding allowed;
    None for text that is not base64."""
    plain = re.sub(r"[\t\n\f\r ]", "", data)
    try:
        return base64.b64decode(plain + "=" * (-len(plain) % 4), validate=True)
    except (binascii.Error, ValueError):
        logger.debug("a block's data is not base64; shown as JSON")
        return None


def _binary(block: types.ContentBlock) -> bytes | None:
    """An image, audio or embedded blob block's bytes; None for any other."""
    if isinstance(block, (types.ImageContent, types.AudioContent)):
        return _decoded(block.data)
    if isinstance(block, types.EmbeddedResource) and isinstance(
        block.resource, types.BlobResourceContents
    ):
        return _decoded(block.resource.blob)
    return None


def shown(block: types.ContentBlock) -> str:
    """One block of a result read with others: text as it is, an embedded
    text resource as its text, a binary block as a note of its kind, type
    and size, anything else as compact JSON.

    Args:
        block (types.ContentBlock): the block.
    """
    if isinstance(block, types.TextContent):
        return block.text
    if isinstance(block, types.EmbeddedResource) and isinstance(
        block.resource, types.TextResourceContents
    ):
        return block.resource.text
    data = _binary(block)
    if data is None:
        return compact_json_text(
            block.model_dump(mode="json", by_alias=True, exclude_none=True)
        )
    if isinstance(block, types.EmbeddedResource):
        about = [block.type, str(block.resource.uri), block.resource.mime_type]
    else:
        about = [block.type, block.mime_type]
    named = ", ".join(part for part in about[1:] if part)
    return f"[{about[0]}: {named}, {len(data)} bytes]"


def render(result: types.CallToolResult) -> bytes:
    """A tool's answer as bytes: one image, audio or blob block alone as
    its decoded bytes, so a redirect saves the file; else each block on
    its own line (text as it is, an embedded text resource as its text, a
    binary block as a one-line note of its type and size, anything else as
    compact JSON), and the structured content when there is no block.

    Args:
        result (types.CallToolResult): what the tool returned.
    """
    if len(result.content) == 1:
        data = _binary(result.content[0])
        if data is not None:
            return data
    parts = [shown(block) for block in result.content]
    if not parts and result.structured_content is not None:
        parts.append(compact_json_text(result.structured_content))
    text = "\n".join(parts)
    return encode_text(
        text if not text or text.endswith("\n") else text + "\n"
    )


def _refuse(message: str, code: int) -> tuple[None, IOResult]:
    return None, IOResult(exit_code=code, stderr=encode_text(f"{message}\n"))


def _sorted(value: JsonValue) -> JsonValue:
    if isinstance(value, dict):
        return {key: _sorted(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [_sorted(item) for item in value]
    return value


def listed(items: list[JsonValue]) -> bytes:
    """Listed items as one compact JSON object a line, keys sorted at
    every level, so a line reads the same whichever order a server or SDK
    keeps them in.

    Args:
        items (list[JsonValue]): the items, each as JSON.
    """
    return encode_text(
        "".join(f"{compact_json_text(_sorted(item))}\n" for item in items)
    )


def failed(command: str, error: Exception) -> tuple[None, IOResult]:
    """Exit 1 for a request the server did not answer: it timed out, its
    reply was refused, or the server failed it, each cause named; a
    refusal the server answered in its own words.

    Args:
        command (str): the subcommand, which the message opens with.
        error (Exception): what the request raised.
    """
    if timed_out(error):
        return _refuse(f"{command}: MCP server timed out", 1)
    refused = refusal(error)
    if refused is not None:
        return _refuse(f"{command}: {refused}", 1)
    reason = str(error) if answered(error) else "; ".join(causes(error))
    return _refuse(f"{command}: MCP server failed: {reason}", 1)


async def call_tool(
    tool: MCPTool,
    inputs: tuple[FlagInput, ...] | None,
    client: MCPClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Run one MCP tool with the JSON object given as its operand, or the
    object its options describe.

    Args:
        tool (MCPTool): the tool.
        inputs (tuple[FlagInput, ...] | None): the leaf's options; None
            when it takes one JSON object.
        client (MCPClient): the install's server.
        paths (list[PathSpec]): unused; a tool takes no path.
        texts (list[str]): at most one JSON object; none with options.
        ctx (Context): the command context.
    """
    command = command_word(tool.name)
    try:
        arguments = (
            json_object(texts)
            if inputs is None
            else flag_object(inputs, FlagView(ctx.flags, ctx.spec), texts)
        )
    except ValueError as error:
        return _refuse(f"{command}: {error}", 2)
    try:
        schema = (tool.definition or {}).get("outputSchema")
        result = await client.call_tool(tool.name, arguments, schema)
    except Exception as error:
        return failed(command, error)
    out = render(result)
    if result.is_error:
        stderr = out or encode_text(f"{command}: the tool reported an error\n")
        return None, IOResult(exit_code=1, stderr=stderr)
    return out, IOResult()
