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

import json
from collections.abc import Callable
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock

import pytest
from agents import Agent, CustomTool, FunctionTool, ModelBehaviorError, Runner
from agents.models.interface import Model
from agents.run import RunConfig
from agents.tool_context import ToolContext
from mcp import types

from mirage.agents.openai_agents import code_mode, code_wait, deferred_tools
from mirage.commands.cli.functions import functions_cli
from mirage.runtime.js.quickjs import QuickJsRuntime
from mirage.runtime.python.monty import MontyRuntime
from mirage.types import MountMode
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.agent.operations import ToolResult
from tests.fixtures.mcp_server import served_mcp


@pytest.fixture
def quickjs(tmp_path: Path) -> QuickJsRuntime:
    """Bind a runtime for adapter tests that intercept execution."""
    (tmp_path / "qjs-wasi.wasm").touch()
    return QuickJsRuntime(config={"home": str(tmp_path)})


@pytest.mark.asyncio
async def test_deferred_tools_load_matches_on_the_next_model_turn(
    scripted_model,
) -> None:
    ws = Workspace({})
    try:
        provider = deferred_tools(ws)
        await provider.connect()
        await ws.add_tools(
            {"repo": {"source": {"cli": "git"}, "interfaces": {"mcp": True}}}
        )
        (search,) = await provider.list_tools()
        assert "- repo — git (Content tracker)" in (search.description or "")
        name = "mcp__repo__version"
        model = scripted_model(
            [
                ("tools_search", {"query": "git version", "limit": 1}),
                (name, {}),
            ]
        )
        agent = Agent(name="git", model=model, mcp_servers=[provider])
        result = await Runner.run(
            agent, "version", run_config=RunConfig(tracing_disabled=True)
        )
        assert "git version" in result.final_output
        assert model.tool_names == [
            ["tools_search"],
            ["tools_search", name],
            ["tools_search", name],
        ]
        assert (await provider.list_prompts()).prompts == []
        with pytest.raises(ValueError, match="prompts"):
            await provider.get_prompt("missing")
        await provider.cleanup()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_deferred_tools_preserve_structured_mcp_results() -> None:
    echo = types.Tool(name="echo_structured", input_schema={"type": "object"})
    async with served_mcp([echo]) as server:
        ws = Workspace({})
        try:
            await ws.register_mcp("demo", server.bearer_config())
            provider = deferred_tools(ws)
            await provider.call_tool("tools_search", {"query": echo.name})
            _, match = await provider.list_tools()
            assert match.name == echo.name
            assert match.input_schema == echo.input_schema
            answer = await provider.call_tool(match.name, {"count": 2})
            assert answer.structured_content == {"count": 2}
            assert provider.use_structured_content
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_code_mode_exec_preserves_raw_source_in_responses(
    quickjs: QuickJsRuntime,
    scripted_model: Callable[[list[tuple[str, str]]], Model],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ws = Workspace({}, mode=MountMode.EXEC, machines=[quickjs])
    try:
        tool = code_mode(ws)
        assert isinstance(tool, CustomTool)
        wait = code_wait(ws)
        assert wait.name == "wait"
        assert "code_execute" not in wait.description
        assert (
            "from exec"
            in wait.params_json_schema["properties"]["cell_id"]["description"]
        )
        assert "use wait" in tool.description
        assert tool.name == "exec"
        assert tool.tool_config["type"] == "custom"
        assert "raw JavaScript" in tool.description
        assert "parameters" not in tool.tool_config
        assert tool.format == {
            "type": "grammar",
            "syntax": "lark",
            "definition": "start: SOURCE\nSOURCE: /[\\s\\S]+/\n",
        }
        execute = AsyncMock(return_value=ToolResult("3\n"))
        monkeypatch.setattr(ws.tools, "code_execute", execute)
        source = 'const x = await Promise.resolve("a\\nb")\ntext(x.length)'
        model = scripted_model([("exec", source)])
        agent = Agent(name="script", model=model, tools=[tool])
        result = await Runner.run(
            agent, "length", run_config=RunConfig(tracing_disabled=True)
        )
        execute.assert_awaited_once_with("quickjs", source)
        assert result.final_output == "3\n"
        session = await ws.session("worker")
        await session.shell("node() { :; }")
        monkeypatch.setattr(ws._code_cells, "count", lambda _: 1)
        assert code_wait(session).name == "wait"
        assert code_wait(session, "quickjs").name == "wait"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_mode_exec_requires_only_codex_quickjs(
    quickjs: QuickJsRuntime, monkeypatch: pytest.MonkeyPatch
) -> None:
    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime(), quickjs])
    try:
        assert isinstance(code_mode(ws), FunctionTool)
        assert isinstance(code_mode(ws, "monty"), FunctionTool)
        session = await ws.session("test")
        tool = code_mode(session, "quickjs")
        assert isinstance(tool, CustomTool)
        execute = AsyncMock(return_value=ToolResult("SyntaxError\n", True))
        monkeypatch.setattr(session.tools, "code_execute", execute)
        context = ToolContext(
            context=None,
            tool_name="exec",
            tool_call_id="id",
            tool_arguments="{",
        )
        assert (
            await tool.on_invoke_tool(context, "{")
            == "Script failed\nSyntaxError\n"
        )
        execute.assert_awaited_once_with("quickjs", "{")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_claude_quickjs_uses_json(quickjs: QuickJsRuntime) -> None:
    ws = Workspace(
        {}, mode=MountMode.EXEC, machines=[quickjs], code_mode="claude_code"
    )
    try:
        tool = code_mode(ws)
        assert isinstance(tool, FunctionTool)
        assert tool.name == "code_execute"
        assert set(tool.params_json_schema["required"]) == {
            "code",
            "yield_time_ms",
            "max_output_tokens",
        }
        assert code_wait(ws).name == "code_wait"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_mode_is_one_tool_and_keeps_values_across_calls(
    scripted_model: Callable[[list[tuple[str, dict[str, Any]]]], Model],
) -> None:
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        ws.register_cli(
            "orders",
            functions_cli('''
def quote(weight: int):
    """Price a shipment."""
    return weight * 5
'''),
        )
        session = await ws.session("orders")
        tool = code_mode(session)
        assert isinstance(tool, FunctionTool)
        assert tool.name == "code_execute"
        assert tool.strict_json_schema
        assert set(tool.params_json_schema["required"]) == {
            "code",
            "yield_time_ms",
            "max_output_tokens",
        }
        assert tool.params_json_schema["additionalProperties"] is False
        assert "- orders — " in tool.description
        assert "mcp__orders__quote" not in tool.description

        quote = """
found = await tool_search(query="quote")
store("tool", found["tools"][0]["name"])
price = await mcp__orders__quote(weight=3)
store("price", int(price["content"][0]["text"]))
"""
        model = scripted_model(
            [
                ("code_execute", {"code": quote}),
                (
                    "code_execute",
                    {"code": "print(load('tool'), load('price') + 2)"},
                ),
            ]
        )
        agent = Agent(name="orders", model=model, tools=[tool])
        result = await Runner.run(
            agent, "quote", run_config=RunConfig(tracing_disabled=True)
        )
        assert result.final_output == "mcp__orders__quote 17\n"
        other = await ws.tools.code_execute("monty", "print(load('price'))")
        assert other.text == "None\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_wait_in_a_strict_sdk_session():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        tool = code_mode(ws)
        wait = code_wait(ws)
        assert wait.strict_json_schema
        assert set(wait.params_json_schema["required"]) == {
            "cell_id",
            "max_tokens",
            "yield_time_ms",
            "terminate",
        }
        assert {"type": "null"} in wait.params_json_schema["properties"][
            "max_tokens"
        ]["anyOf"]
        context = ToolContext(
            context=None,
            tool_name=tool.name,
            tool_call_id="id",
            tool_arguments="{}",
        )
        started = await tool.on_invoke_tool(
            context,
            '{"code":"print(42)","yield_time_ms":0,"max_output_tokens":null}',
        )
        cell_id = started.splitlines()[0].split()[-1]
        args = json.dumps(
            {
                "cell_id": cell_id,
                "yield_time_ms": None,
                "terminate": None,
                "max_tokens": None,
            }
        )
        assert (
            await wait.on_invoke_tool(context, args)
            == "Script completed\n42\n"
        )
        assert (await wait.on_invoke_tool(context, args)).startswith(
            "Script failed\ncode_wait:"
        )
        assert (
            await tool.on_invoke_tool(context, '{"code":"1 / 0"}')
        ).startswith("Script failed\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_wait_collects_a_cell_after_shadowing_python():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        session = await ws.session("worker")
        started = await session.tools.code_execute(
            "monty", "print(42)", yield_time_ms=0
        )
        await session.shell("python3() { :; }")
        wait = code_wait(session)
        context = ToolContext(
            context=None,
            tool_name=wait.name,
            tool_call_id="id",
            tool_arguments="{}",
        )
        args = json.dumps({"cell_id": started.cell_id})
        assert (
            await wait.on_invoke_tool(context, args)
            == "Script completed\n42\n"
        )
        with pytest.raises(ValueError, match="unavailable"):
            code_wait(session)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_mode_rejects_an_unavailable_language_or_profile() -> None:
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        session = await ws.session("orders")
        with pytest.raises(ValueError, match="code_execute is unavailable"):
            code_mode(session, "quickjs")
        with pytest.raises(ValueError, match="unavailable"):
            code_wait(session, "quickjs")
        restricted = await ws.session(
            "reader", profile={"commands": {"python3": "deny"}}
        )
        with pytest.raises(ValueError, match="code_execute is unavailable"):
            code_mode(restricted)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_code_mode_validates_sdk_arguments() -> None:
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        tool = code_mode(await ws.session("orders"), "monty")
        context = ToolContext(
            context=None,
            tool_name=tool.name,
            tool_call_id="call",
            tool_arguments="{}",
        )
        assert "code must be a string" in await tool.on_invoke_tool(
            context, "{}"
        )
        with pytest.raises(ModelBehaviorError, match="JSON arguments"):
            await tool.on_invoke_tool(context, "{")
    finally:
        await ws.close()
