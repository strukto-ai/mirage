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

import pytest
from mcp import types

from mirage import MountMode, Workspace, functions_cli
from mirage.agents import DeferredTools
from mirage.commands.cli.types import CLI
from mirage.commands.spec.types import CommandSpec
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.types import ScriptSource
from tests.fixtures.mcp_server import served_mcp


@pytest.mark.asyncio
async def test_invalid_source_fails_before_mcp_discovery() -> None:
    ws = Workspace({})
    try:
        for alias in (None, "wiki"):
            with pytest.raises(ValueError, match="invalid tool source name"):
                await ws.register_mcp("a/b", {}, cli=alias)
        assert await ws.tools.list() == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_each_install_keeps_its_identity_under_command_policy() -> None:
    ws = Workspace({})
    try:
        await ws.add_tools(
            {
                key: {"source": {"cli": "git"}, "interfaces": {"mcp": True}}
                for key in ("work", "personal")
            }
        )
        agent = await ws.session(
            "agent", profile={"commands": {"personal": "deny"}}
        )
        assert [row["name"] for row in await agent.tools.list()] == ["work"]
        for target in ("code", "mcp"):
            visible = agent.tool_functions(target)
            assert "mcp__personal__version" not in visible
            version = visible["mcp__work__version"]
            assert version.source_name == "work"
            assert version.words == ("work", "version")
            assert version.owner is ws.clis()["work"].activity
        assert "mcp__personal__version" in ws.tools.mcp
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_returns_callable_names_and_schemas() -> None:
    ws = Workspace({})
    try:
        with pytest.raises(ValueError, match="enable at least one"):
            await ws.register_mcp("unused", {}, mcp=False, code_mode=False)
        await ws.add_tools(
            {
                "repo": {
                    "source": {"cli": "git"},
                    "interfaces": {
                        "cli": "vcs",
                        "mcp": True,
                        "code_mode": False,
                    },
                },
            }
        )
        assert await ws.tools.list() == [
            {
                "name": "repo",
                "kind": "cli",
                "cli": "vcs",
                "mcp": True,
                "code_mode": False,
            }
        ]
        name = "mcp__repo__version"
        tool = ws.tools.mcp[name]
        expected = {
            "source": "repo",
            "description": tool.description,
            "inputSchema": tool.input_schema,
            "readOnlyHint": True,
            "mcp": name,
        }
        assert await ws.tools.search(name, mcp=True, limit=1) == [expected]
        assert await ws.tools.search("vcs version", mcp=True, limit=1) == [
            expected
        ]
        assert (await ws.tools.search("vcs version")) == [
            {**expected, "cli": "vcs version"}
        ]
        assert "git version" in (await ws.tools.call(name, {})).text
        assert await ws.tools.search("vcs", code_mode=True) == []
        assert len(await ws.tools.search("vcs")) == 8
        with pytest.raises(KeyError):
            await ws.remove_tool("vcs")
        with pytest.raises(ValueError, match="already installed"):
            await ws.add_tools(
                {
                    "repo": {
                        "source": {"cli": "git"},
                        "interfaces": {"cli": "other"},
                    }
                }
            )
        copied = await ws.copy()
        try:
            assert await copied.tools.list() == await ws.tools.list()
            assert name in copied.tools.mcp
            await copied.remove_tool("repo")
            assert (await copied.shell("vcs version")).exit_code == 127
        finally:
            await copied.close()
        await ws.remove_tool("repo")
        assert await ws.tools.list() == []
        with pytest.raises(KeyError):
            await ws.tools.call(name, {})
        await ws.add_tools(
            {
                "repo": {
                    "source": {"cli": "git"},
                    "interfaces": {"cli": "new", "mcp": True},
                }
            }
        )
        assert name in ws.tools.mcp
        assert (await tool.execute({})).is_error
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_callable_name_wins_over_an_unrequested_cli_alias() -> None:
    ping = types.Tool(name="ping", input_schema={"type": "object"})
    async with served_mcp([ping]) as server:
        ws = Workspace(
            {},
            mode=MountMode.EXEC,
            machines=[MontyRuntime()],
            code_mode="claude_code",
        )
        try:
            script = CLI(
                spec=CommandSpec(name="ping"),
                script=ScriptSource("print('local')", language="python"),
            )
            ws.register_cli("ping", script, mcp=True)
            await ws.register_mcp("vendor", server.bearer_config())
            (cli,) = await ws.tools.search("ping", cli=True)
            (mcp,) = await ws.tools.search("ping", mcp=True, limit=1)
            (code,) = await ws.tools.search("ping", code_mode=True)
            assert cli["source"] == "ping"
            assert mcp["mcp"] == "ping"
            assert code["code_mode"] == {"monty": "ping"}
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_search_uses_the_active_profile_and_interpreters() -> None:
    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    try:
        tree = functions_cli('''
def quote(weight: int):
    """Price a shipment."""
    return weight

def cancel():
    """Cancel a shipment."""
    return "cancelled"
''')
        ws.register_cli("orders", tree, shell=False)
        ws.register_cli("shop", tree, code_mode=False)
        agent = await ws.session(
            "agent",
            profile={
                "commands": {"orders": {"cancel": "deny"}, "shop": "deny"}
            },
        )
        assert await agent.tools.list() == [
            {
                "name": "orders",
                "kind": "functions",
                "cli": None,
                "mcp": False,
                "code_mode": True,
            }
        ]
        (hit,) = await agent.tools.search("weight")
        name = "mcp__orders__quote"
        assert hit["code_mode"] == {"monty": name}
        assert "mcp" not in hit and "cli" not in hit
        assert await agent.tools.search("price", cli=True, mcp=True) == []
        assert await agent.tools.search("cancel") == []
        assert (
            len(await ws.tools.search("shipment", cli=True, code_mode=True))
            == 4
        )
        with pytest.raises(KeyError):
            await agent.tools.call(name, {"weight": 2})
        with pytest.raises(KeyError):
            await ws.tools.call("mcp__shop__quote", {"weight": 2})
        await ws.set_session_profile(
            "agent", {"commands": {"python3": "deny", "node": "deny"}}
        )
        assert await agent.tools.search("orders") == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_mcp_management_names_qualify_only_direct_tools() -> None:
    names = ["tools_list", "tools_search", "tools_add", "tools_remove"]
    native = [*names, "tool_search"]
    tools = [
        types.Tool(name=name, input_schema={"type": "object"})
        for name in native
    ]
    async with served_mcp(tools) as server:
        ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
        try:
            assert not set(names).intersection(await ws.tools.offered())
            assert not ws.tools.mcp
            await ws.register_mcp("vendor", server.bearer_config())
            direct = ws.tools.mcp
            assert set(direct) == {f"mcp__vendor__{name}" for name in native}
            for name in native:
                qualified = f"mcp__vendor__{name}"
                (hit,) = await ws.tools.search(qualified, limit=1)
                assert hit["mcp"] == qualified
                assert hit["code_mode"] == {"monty": qualified}
                definition = direct[qualified].definition
                assert definition and definition["name"] == qualified
                assert (await ws.tools.call(qualified, {})).text == "{}"
                with pytest.raises(KeyError):
                    await ws.tools.call(name, {})
            program = await ws.tools.code_execute(
                "monty",
                'hits = await tool_search(query="tools_search", limit=1)\n'
                'print(hits["tools"][0]["name"])\n'
                'print((await mcp__vendor__tool_search())["content"][0]["text"])',
            )
            assert program.text == "mcp__vendor__tools_search\n{}\n"
            agent = await ws.session(
                "agent", profile={"commands": {"vendor": "deny"}}
            )
            assert await agent.tools.search("tools_remove") == []
            with pytest.raises(KeyError):
                await agent.tools.call("mcp__vendor__tools_remove", {})
            assert server.started == [*native, "tool_search"]
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_native_search_keeps_qualified_names_and_rechecks_access() -> (
    None
):
    async with served_mcp() as server:
        ws = Workspace(
            {},
            mode=MountMode.EXEC,
            machines=[MontyRuntime()],
            code_mode="codex",
        )
        try:
            await ws.register_mcp(
                "fruit", server.bearer_config(), cli="market"
            )
            (hit,) = await ws.tools.search("list_items", limit=1)
            assert hit["mcp"] == "list_items"
            assert hit["cli"] == "market list-items"
            assert hit["code_mode"] == {"monty": "mcp__fruit__list_items"}
            invalid = await ws.tools.call("add_item", {})
            assert invalid.is_error and "invalid MCP arguments" in invalid.text
            await ws.register_mcp("other", server.bearer_config())
            agent = await ws.session(
                "agent", profile={"commands": {"other": "deny"}}
            )
            name = "mcp__fruit__list_items"
            (hit,) = await agent.tools.search(name, mcp=True, limit=1)
            assert hit["mcp"] == name
            assert hit["inputSchema"] == agent.tools.mcp[name].input_schema
            assert not server.started
            result = await agent.tools.call(name, {})
            assert result.mcp and result.text == "apple\nbanana"
            await ws.set_session_profile(
                "agent", {"commands": {"market": "deny"}}
            )
            with pytest.raises(KeyError):
                await agent.tools.call(name, {})
            assert server.started == ["list_items"]
        finally:
            await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "query,limit",
    [(" ", 1), ("x" * 257, 1), ("x", 0), ("x", 101), ("x", True)],
)
async def test_search_validates_bounds(query: str, limit: int) -> None:
    ws = Workspace({})
    try:
        with pytest.raises(ValueError):
            await ws.tools.search(query, limit=limit)
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_replaces_public_mcp_titles_on_reinstall() -> None:
    quote = types.Tool(
        name="quote",
        title="Freight\nUnlisted",
        annotations=types.ToolAnnotations(title="Legacy"),
        meta={"example.org/tag": "restricted"},
        input_schema={"type": "object"},
    )
    lookup = types.Tool(
        name="lookup",
        title="https://internal.invalid",
        input_schema={"type": "object"},
    )
    async with served_mcp([quote, lookup]) as server:
        ws = Workspace({})
        try:
            await ws.register_mcp("orders", server.bearer_config())
            (hit,) = await ws.tools.search("freight")
            assert hit["mcp"] == "quote"
            for term in ("unlisted", "internal", "restricted", "legacy"):
                assert await ws.tools.search(term) == []

            await ws.remove_tool("orders")
            assert await ws.tools.search("freight") == []
            quote.title = "Postage"
            await ws.register_mcp("orders", server.bearer_config())
            assert await ws.tools.search("freight") == []
            (hit,) = await ws.tools.search("postage")
            assert hit["mcp"] == "quote"
            assert not server.started
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_profile_filters_warm_title_matches_before_limit() -> None:
    tools = [
        types.Tool(
            name=name,
            annotations=types.ToolAnnotations(title=title),
            input_schema={"type": "object"},
        )
        for name, title in (
            ("cancel", "Refund shipment"),
            ("quote", "Shipment"),
        )
    ]
    async with served_mcp(tools) as server:
        ws = Workspace({})
        try:
            await ws.register_mcp("orders", server.bearer_config())
            agent = await ws.session("agent")
            query = "refund shipment"
            (hit,) = await agent.tools.search(query, limit=1)
            assert hit["mcp"] == "cancel"
            await ws.set_session_profile(
                "agent", {"commands": {"orders": {"cancel": "deny"}}}
            )
            assert await agent.tools.search("refund") == []
            (hit,) = await agent.tools.search(query, limit=1)
            assert hit["mcp"] == "quote"
            (hit,) = await ws.tools.search("refund")
            assert hit["mcp"] == "cancel"
            assert not server.started
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_discovery_returns_private_schemas_for_each_profile() -> None:
    schema = {"type": "object", "properties": {"unit": {"type": "string"}}}
    quote = types.Tool(name="quote", input_schema=schema, output_schema=schema)
    cancel = types.Tool(name="cancel", input_schema=schema)
    async with served_mcp([quote, cancel]) as server:
        ws = Workspace({})
        try:
            await ws.register_mcp("orders", server.bearer_config())
            reader = await ws.session(
                "reader", profile={"commands": {"orders": {"cancel": "deny"}}}
            )
            editor = await ws.session("editor")
            assert len(await editor.tools.search("unit")) == 2
            (hit,) = await reader.tools.search("unit", limit=1)
            assert hit["mcp"] == "quote"
            assert await reader.tools.search("cancel") == []
            for field in (hit["inputSchema"], hit["outputSchema"]):
                props = field["properties"]
                assert isinstance(props, dict)
                props.clear()
            fn = reader.tool_functions("mcp")["quote"]
            props = fn.input_schema["properties"]
            assert isinstance(props, dict)
            props.clear()
            assert fn.mcp_tool is not None
            original = fn.mcp_tool.input_schema["properties"]
            assert isinstance(original, dict)
            original.clear()
            direct = reader.tools.mcp["quote"]
            deferred = DeferredTools(reader)
            await deferred.call("tools_search", {"query": "quote"})
            search, selected = await deferred.list()
            for tool in (search, direct, selected):
                props = tool.input_schema["properties"]
                assert isinstance(props, dict) and props
                props.clear()
                if tool.definition:
                    output = tool.definition["outputSchema"]
                    assert isinstance(output, dict)
                    output.clear()
            search, selected = await deferred.list()
            assert search.input_schema["properties"]
            assert selected.input_schema == schema
            for agent in (reader, editor):
                (fresh,) = await agent.tools.search("quote")
                assert fresh["inputSchema"] == fresh["outputSchema"] == schema
                assert agent.tools.mcp["quote"].input_schema == schema
            await ws.set_session_profile(
                "reader", {"commands": {"orders": "deny"}}
            )
            assert (await direct.execute({})).is_error
            assert await reader.tools.search("unit") == []
            assert [tool.name for tool in await deferred.list()] == [
                "tools_search"
            ]
            assert len(await editor.tools.search("unit")) == 2
            assert not server.started
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_an_old_mcp_handle_cannot_call_a_sibling_under_a_reused_alias() -> (
    None
):
    dash = types.Tool(
        name="a-b", description="dash", input_schema={"type": "object"}
    )
    underscore = types.Tool(
        name="a_b", description="underscore", input_schema={"type": "object"}
    )
    async with (
        served_mcp([dash, underscore]) as vendor,
        served_mcp([underscore]) as other,
        served_mcp([dash]) as third,
    ):
        ws = Workspace({})
        try:
            await ws.register_mcp("vendor", vendor.bearer_config())
            await ws.register_mcp("other", other.bearer_config())
            alias = "mcp__vendor__a_b"
            old = ws.tools.mcp[alias]
            assert old.description == "underscore"
            tools = DeferredTools(ws)
            await tools.call("tools_search", {"query": alias})
            assert [t.name for t in await tools.list()] == [
                "tools_search",
                alias,
            ]
            await ws.register_mcp("third", third.bearer_config())
            assert ws.tools.mcp[alias].description == "dash"
            assert (await old.execute({})).is_error
            assert (await tools.call(alias, {})).is_error
            assert [t.name for t in await tools.list()] == ["tools_search"]
            assert vendor.started == []
            await tools.call("tools_search", {"query": alias})
            await tools.call(alias, {})
            assert vendor.started == ["a-b"]
        finally:
            await ws.close()
