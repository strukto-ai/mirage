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

from mirage.auth.types import Auth
from mirage.cache.file.config import CacheConfig
from mirage.commands.cli.mcp.errors import MCPToolsError
from mirage.runtime.python.monty import MontyRuntime
from mirage.tools.base import Tool
from mirage.tools.sources import CLITool, GraphQLTool, MCPTool, OpenAPITool
from mirage.types import JsonValue, MountMode
from mirage.vfs.mcp import MCPVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace.workspace.workspace import Workspace
from tests.fixtures.mcp_server import TOKEN, served_mcp


@pytest.mark.asyncio
async def test_mcp_credentials_apply_to_discovery_and_the_cli_alias() -> None:
    async with served_mcp() as server:
        ws = Workspace({})
        try:
            with pytest.raises(MCPToolsError):
                await ws.add_tools({"fruit": MCPTool(server.url)})
            assert {r["authorization"] for r in server.requests} == {""}
            assert await ws.tools.list() == []
            server.requests.clear()

            fruit = MCPTool(
                server.url,
                auth={"type": "bearer", "token": TOKEN},
                interfaces={"cli": "market"},
            )
            assert TOKEN not in repr(fruit)
            await ws.add_tools({"fruit": fruit})
            hits = await ws.tools.search("list_items", limit=1)
            assert hits[0]["mcp"] == "list_items"
            assert hits[0]["cli"] == "market list-items"
            assert TOKEN not in repr(hits)
            assert (await ws.shell("market list-items")).exit_code == 0
            assert server.started == ["list_items"]
            assert {r["authorization"] for r in server.requests} == {
                f"Bearer {TOKEN}"
            }
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_mcp_files_need_their_own_mount() -> None:
    async with served_mcp(catalog=True) as server:
        auth: Auth = {"type": "bearer", "token": TOKEN}
        ws = Workspace({})
        try:
            before = ws.mounts()
            await ws.add_tools({"fruit": MCPTool(server.url, auth=auth)})
            assert ws.mounts() == before
            files = MCPVFS(url=server.url, auth=auth)
            ws.add_mount("/fruit", files)
            result = await ws.shell(
                "cat /fruit/resources/items/catalog/apple.txt"
            )
            assert result.stdout == b"apple!\n"
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_tool_sources_validate_at_registration() -> None:
    assert OpenAPITool("spec.json").source == {"openapi": "spec.json"}
    query = "query Orders { orders { total } }"
    assert GraphQLTool(query).source == {"graphql": query}
    gh = CLITool(
        "gh", auth={"type": "token", "token": TOKEN}, connection="work"
    )
    assert gh.source == {"cli": "gh"}
    ws = Workspace({})
    try:
        with pytest.raises(ValueError, match="give auth or a connection"):
            await ws.add_tools({"repo": gh})
        assert await ws.tools.list() == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_host_tool_runs_through_shell_and_discovery() -> None:
    class Echo(Tool):
        description = "Echo text"
        write = False

        async def execute(self, *args: str) -> str:
            return " ".join(args)

    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    try:
        session = await ws.session("before")
        await ws.add_tools(
            {"repeat": Echo(interfaces={"mcp": True}, auth=None)}
        )
        assert (await ws.shell("repeat one two")).stdout == b"one two"
        hits = await ws.tools.search("repeat", mcp=True)
        assert hits[0]["readOnlyHint"]
        result = await ws.tools.call(hits[0]["mcp"], {"args": ["hello world"]})
        assert result.text == "hello world"
        code = await session.tools.code_execute(
            "monty",
            'answer = await mcp__repeat__repeat(args=["from", "code"])\n'
            'print(answer["content"][0]["text"])',
        )
        assert code.text == "from code\n"
        await ws.remove_tool("repeat")
        assert await ws.tools.list() == []
        after = await session.tools.code_execute(
            "monty", "print(len(ALL_TOOLS))"
        )
        assert after.text == "0\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_host_tool_preserves_bytes_and_escapes_json() -> None:
    class Echo(Tool):
        async def execute(self, *args: str) -> JsonValue:
            return args[0] if len(args) == 1 else list(args)

    with Workspace({}) as ws:
        await ws.add_tools({"repeat": Echo()})
        assert (await ws.shell(r"repeat $'A\xff'")).stdout == b"A\xff"
        result = await ws.shell(r"repeat a $'A\xff'")
        assert result.stdout == rb'["a","A\udcff"]'


@pytest.mark.asyncio
@pytest.mark.parametrize("via", ["shell", "mcp", "code"])
async def test_host_tool_writes_invalidate_cached_reads(via: str) -> None:
    ram = RAMVFS()
    ram.caches_reads = True
    files = ram.client.store.files
    files["/file"] = b"old"

    class Update(Tool):
        async def execute(self) -> str:
            files["/file"] = b"new"
            return "ok"

    class Inspect(Tool):
        write = False

        async def execute(self) -> str:
            return "ok"

    ws = Workspace(
        {"/data": ram},
        cache=CacheConfig(),
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
    )

    async def invoke(name: str) -> None:
        if via == "shell":
            assert (await ws.shell(name)).stdout == b"ok"
        elif via == "mcp":
            hit = (await ws.tools.search(name, mcp=True))[0]
            assert (await ws.tools.call(hit["mcp"], {})).text == "ok"
        else:
            result = await ws.tools.code_execute(
                "monty",
                f"answer = await mcp__{name}__{name}()\n"
                'print(answer["content"][0]["text"])',
            )
            assert result.text == "ok\n"

    try:
        await ws.add_tools(
            {
                "inspectdata": Inspect(interfaces={"mcp": True}),
                "updatedata": Update(interfaces={"mcp": True}),
            }
        )
        assert (await ws.shell("cat /data/file")).stdout == b"old"
        files["/file"] = b"other"
        await invoke("inspectdata")
        assert (await ws.shell("cat /data/file")).stdout == b"old"
        await invoke("updatedata")
        assert (await ws.shell("cat /data/file")).stdout == b"new"
    finally:
        await ws.close()
