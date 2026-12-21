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

from mirage import Workspace
from mirage.agents import DeferredTools


@pytest.mark.asyncio
async def test_deferred_tools_are_local_to_a_conversation() -> None:
    ws = Workspace({})
    try:
        agent = await ws.session("agent")
        tools = DeferredTools(agent)
        other = DeferredTools(agent)
        search = "tools_search"
        (find,) = await tools.list()
        assert find.name == search
        repo = {
            "repo": {"source": {"cli": "git"}, "interfaces": {"mcp": True}}
        }
        await ws.add_tools(repo)
        name = "mcp__repo__version"
        query = {"query": name, "limit": 1}
        for bad in (
            {"query": " "},
            {"query": name, "cli": True},
            {"query": name, "limit": 0},
            {"query": name, "limit": None},
        ):
            assert (await tools.call(search, bad)).is_error
        assert (await tools.call(name, {})).is_error
        assert (
            await find.execute(query)
        ).text == '{"items":[{"mcp":"mcp__repo__version"}]}'
        await tools.call(search, query)
        await tools.call(search, {"query": "mcp__repo__status", "limit": 1})
        assert [tool.name for tool in await tools.list()] == [
            search,
            name,
            "mcp__repo__status",
        ]
        assert [tool.name for tool in await other.list()] == [search]
        assert (await other.call(name, {})).is_error
        await ws.remove_tool("repo")
        await ws.add_tools(repo)
        assert (await tools.call(name, {})).is_error
        assert [tool.name for tool in await tools.list()] == [search]
        await tools.call(search, query)
        assert "git version" in (await tools.call(name, {})).text
        await ws.set_session_profile("agent", {"commands": {"repo": "deny"}})
        assert (await tools.call(name, {})).is_error
        assert (await tools.call(search, query)).text == '{"items":[]}'
        assert [tool.name for tool in await tools.list()] == [search]
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_search_hints_follow_the_active_mcp_profile() -> None:
    ws = Workspace({})
    try:
        await ws.add_tools(
            {
                name: {
                    "source": {"cli": "git"},
                    "interfaces": {"mcp": name != "localonly"},
                }
                for name in ("project", "finance", "localonly")
            }
        )
        agent = await ws.session(
            "reader", profile={"commands": {"finance": "deny"}}
        )
        view = DeferredTools(agent)
        (search,) = await view.list()
        assert "project" in search.description
        assert "finance" not in search.description
        assert "localonly" not in search.description
        assert "mcp__project__" not in search.description
        hits = await agent.tools.search(
            "working tree status", mcp=True, limit=3
        )
        assert len(hits) == 3
        await view.call(
            search.name, {"query": "working tree status", "limit": 3}
        )
        assert [tool.name for tool in (await view.list())[1:]] == [
            hit["mcp"] for hit in hits
        ]
        await ws.set_session_profile(
            "reader", {"commands": {"project": "deny"}}
        )
        (updated,) = await view.list()
        assert "finance" in updated.description
        assert "project" not in updated.description
        assert "localonly" not in updated.description
    finally:
        await ws.close()
