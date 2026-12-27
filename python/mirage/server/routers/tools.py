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

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Any

import anyio
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from mirage.server.errors import ErrorCode, HttpError, validation_error
from mirage.server.mcp.http import DaemonToolOperations, McpEndpoint
from mirage.server.mcp.server import (
    TOOLS,
    resolve_tool,
    tool_input_error,
    tool_response,
)
from mirage.server.routers.vfs import json_body
from mirage.workspace.agent.operations import MCPTool
from mirage.workspace.tools.types import ToolMatch, ToolSourceSummary

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/workspaces/{workspace_id}")


class SearchToolsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    query: str = Field(max_length=256, pattern=r"\S")
    cli: bool = False
    mcp: bool = False
    code_mode: bool = False
    limit: int = Field(default=8, ge=1, le=100)


class CallToolRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    name: str = Field(min_length=1)
    arguments: dict[str, Any]


class ToolResponse(BaseModel):
    text: str
    is_error: bool
    mcp: dict[str, Any] | None = None
    cell_id: str | None = None


async def _tools_for(
    request: Request, workspace_id: str, session_id: str | None
) -> DaemonToolOperations:
    try:
        endpoint: McpEndpoint = request.app.state.mcp
        return await endpoint.tools(
            workspace_id, session_id, request.state.account
        )
    except LookupError as exc:
        raise HttpError(ErrorCode.NOT_FOUND, exc.args[0]) from exc


@router.get("/tools", response_model=None)
async def list_tools(
    workspace_id: str, request: Request, session_id: str | None = None
) -> dict[str, list[ToolSourceSummary]]:
    tools = await _tools_for(request, workspace_id, session_id)
    return {"items": await tools.list()}


@router.post("/tools/search", response_model=None)
async def search_tools(
    workspace_id: str, request: Request, session_id: str | None = None
) -> dict[str, list[ToolMatch]]:
    try:
        search = SearchToolsRequest.model_validate(await json_body(request))
    except ValidationError as exc:
        raise validation_error(exc.errors()) from exc
    tools = await _tools_for(request, workspace_id, session_id)
    items = await tools.search(
        search.query,
        cli=search.cli,
        mcp=search.mcp,
        code_mode=search.code_mode,
        limit=search.limit,
    )
    return {"items": items}


@router.post("/tools/call", response_model_exclude_none=True)
async def call_tool(
    workspace_id: str, request: Request, session_id: str | None = None
) -> ToolResponse:
    try:
        call = CallToolRequest.model_validate(await json_body(request))
    except ValidationError as exc:
        raise validation_error(exc.errors()) from exc
    return await _invoke_tool(
        request, workspace_id, call.name, session_id, call.arguments
    )


async def _invoke_tool(
    request: Request,
    workspace_id: str,
    name: str,
    session_id: str | None,
    arguments: dict[str, Any],
) -> ToolResponse:
    """Run a validated call on the MCP session and cancel on disconnect.

    Args:
        request (Request): the request.
        workspace_id (str): the workspace.
        name (str): the tool.
        session_id (str | None): the session, default when omitted.
        arguments (dict[str, Any]): the tool's input.
    """
    tools = await _tools_for(request, workspace_id, session_id)
    tool = await resolve_tool(tools, name)
    if tool is None:
        raise HttpError(ErrorCode.NOT_FOUND, f"tool {name} not found")
    issue = tool_input_error(tool, arguments)
    if issue is not None:
        param = issue[1] or None
        raise HttpError(
            ErrorCode.INVALID_REQUEST
            if param is None
            else ErrorCode.INVALID_VALUE,
            f"arguments do not fit tool {name}'s input schema",
            param=param,
        )

    async def caller_gone() -> None:
        while (await request.receive())["type"] != "http.disconnect":
            pass

    call = asyncio.ensure_future(
        tools.execute(tool, arguments)
        if isinstance(tool, MCPTool)
        else tools.call(name, arguments)
    )
    gone = asyncio.ensure_future(caller_gone())
    try:
        await asyncio.wait({call, gone}, return_when=asyncio.FIRST_COMPLETED)
    finally:
        gone.cancel()
        canceled = not call.done()
        if canceled:
            call.cancel()
            with anyio.CancelScope(shield=True):
                await asyncio.wait({call})
    if canceled:
        return ToolResponse(text="tool canceled", is_error=True)
    try:
        result = call.result()
    except Exception as exc:
        logger.debug("tool %s failed: %s", name, type(exc).__name__)
        return ToolResponse(text=f"tool {name} failed", is_error=True)
    return ToolResponse.model_validate(tool_response(result))


def tool_route(name: str) -> Callable[..., Awaitable[ToolResponse]]:
    """The endpoint for one tool.

    Args:
        name (str): the tool.

    Returns:
        Callable[..., Awaitable[ToolResponse]]: the route handler.
    """

    async def endpoint(
        workspace_id: str, request: Request, session_id: str | None = None
    ) -> ToolResponse:
        return await _invoke_tool(
            request, workspace_id, name, session_id, await json_body(request)
        )

    return endpoint


for _tool in TOOLS:
    router.add_api_route(
        f"/tools/{_tool.name}",
        tool_route(_tool.name),
        methods=["POST"],
        response_model=ToolResponse,
        response_model_exclude_none=True,
    )
