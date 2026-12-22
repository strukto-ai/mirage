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
from unittest.mock import AsyncMock

import pytest

from mirage import Workspace
from mirage.accessor.graphql import GraphQLAccessor
from mirage.commands.cli.graphql.call import call_operation
from mirage.commands.config import Context
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.errors import GraphQLRequestError
from mirage.core.graphql.spec import build_source
from mirage.policy.base import Policy
from mirage.policy.types import CommandContext, Deny, FlagFact
from mirage.types import JsonValue

DOCUMENT = """
query Viewer { viewer { id } }
query ListTeams($first: Int! = 5, $teamIds: [ID], $filter: Filter, $active: Boolean) {
  teams(first: $first, ids: $teamIds, filter: $filter, active: $active) { nodes { id } }
}
"""
CONFIG = {"base_url": "https://example.invalid/graphql"}
TOOLS = {
    "work": {
        "source": {"graphql": DOCUMENT},
        "config": CONFIG,
        "interfaces": {"mcp": True},
    }
}


@pytest.mark.asyncio
async def test_calls_share_the_fixed_document_and_typed_inputs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    execute = AsyncMock(return_value={"teams": {"nodes": []}})
    monkeypatch.setattr(GraphQLAccessor, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(TOOLS)
        result = await ws.shell(
            "work list-teams --team-ids a --team-ids b --no-active "
            "--filter '{\"name\":null}'"
        )
        assert result.exit_code == 0
        assert await result.stdout_str() == '{"teams":{"nodes":[]}}\n'
        execute.assert_awaited_once_with(
            DOCUMENT,
            "ListTeams",
            {
                "teamIds": ["a", "b"],
                "active": False,
                "filter": {"name": None},
            },
        )
        name = "mcp__work__list_teams"
        response = await ws.tools.call(name, {"first": 2})
        assert not response.is_error
        execute.assert_awaited_with(DOCUMENT, "ListTeams", {"first": 2})
        assert (await ws.tools.call(name, {"first": None})).is_error
        assert execute.await_count == 2
        for variables in (
            {"teamIds": None, "active": None},
            {"teamIds": ["a", 123, None]},
        ):
            assert not (await ws.tools.call(name, variables)).is_error
            execute.assert_awaited_with(DOCUMENT, "ListTeams", variables)
        assert execute.await_count == 4


@pytest.mark.asyncio
async def test_id_inputs_accept_strings_and_integers_and_keep_shell_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document = "query Team($id: ID!) { team(id: $id) { name } }"
    execute = AsyncMock(return_value={"team": {"name": "Work"}})
    monkeypatch.setattr(GraphQLAccessor, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(
            {"work": {**TOOLS["work"], "source": {"graphql": document}}}
        )
        name = "mcp__work__team"
        for value in ("007", 123):
            assert not (await ws.tools.call(name, {"id": value})).is_error
            execute.assert_awaited_with(document, "Team", {"id": value})
        assert (await ws.shell("work team --id 007")).exit_code == 0
        execute.assert_awaited_with(document, "Team", {"id": "007"})
        for invalid in (1.5, True, None):
            assert (await ws.tools.call(name, {"id": invalid})).is_error
        assert execute.await_count == 3


@pytest.mark.asyncio
async def test_a_reply_prints_as_json_stringify_writes_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    deep: list[JsonValue] = []
    for _ in range(5000):
        deep = [deep]
    execute = AsyncMock(
        side_effect=[{"cut": "a\ud83d", "n": [1e-7, 2.0]}, {"deep": deep}]
    )
    monkeypatch.setattr(GraphQLAccessor, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(TOOLS)
        result = await ws.shell("work viewer")
        assert await result.stdout_str() == '{"cut":"a\\ud83d","n":[1e-7,2]}\n'
        result = await ws.shell("work viewer")
        assert result.exit_code == 1
        assert await result.stdout_str() == ""
        assert await result.stderr_str() == (
            "viewer: invalid GraphQL response\n"
        )


class ActivePolicy(Policy):
    def __init__(self) -> None:
        self.calls: list[CommandContext] = []

    async def pre_command(self, ctx: CommandContext) -> Deny | None:
        self.calls.append(ctx)
        if (
            ctx.read is not None
            and FlagFact("--active", ("null",)) in ctx.read.flags
        ):
            return Deny("null is disabled")
        return None


@pytest.mark.asyncio
async def test_policy_distinguishes_null_from_boolean_switches(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    execute = AsyncMock(return_value={"teams": {"nodes": []}})
    monkeypatch.setattr(GraphQLAccessor, "execute", execute)
    policy = ActivePolicy()
    with Workspace({}, policies=[policy]) as ws:
        await ws.add_tools(TOOLS)
        name = "mcp__work__list_teams"
        for args in ({}, {"active": True}, {"active": False}):
            assert not (await ws.tools.call(name, args)).is_error
        assert (
            await ws.tools.call(name, {"first": 2, "active": None})
        ).is_error
        facts = []
        for call in policy.calls:
            assert call.read is not None
            assert tuple(word.text for word in call.words) == call.tokens
            facts.append(call.read.flags)
        assert policy.calls[-1].tokens[-1] == "--active=null"
        assert facts == [
            (),
            (FlagFact("--active"),),
            (FlagFact("--no-active"),),
            (FlagFact("--first", ("2",)), FlagFact("--active", ("null",))),
        ]
        assert execute.await_count == 3


@pytest.mark.asyncio
async def test_native_queries_need_no_command_and_expire_on_removal(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document = 'query Items($help: String = "default") { items(help: $help) }'
    tools = {
        "work": {
            "source": {"graphql": document},
            "interfaces": {"cli": False, "mcp": True},
            "config": CONFIG,
        }
    }
    execute = AsyncMock(return_value={"items": []})
    monkeypatch.setattr(GraphQLAccessor, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(tools)
        assert not ws.clis()
        operation = ws.tools.mcp["mcp__work__items"]
        for variables in ({}, {"help": None}, {"help": "$(echo literal)"}):
            result = await operation.execute(variables)
            assert result.mcp and result.mcp["structuredContent"] == {
                "items": []
            }
            execute.assert_awaited_with(document, "Items", variables)
        await ws.remove_tool("work")
        await ws.add_tools(tools)
        assert (await operation.execute({})).is_error
        assert execute.await_count == 3


@pytest.mark.asyncio
async def test_bad_input_and_denied_commands_never_reach_the_service(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    execute = AsyncMock()
    monkeypatch.setattr(GraphQLAccessor, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(TOOLS)
        for flags in ["--filter bad", "--query other", "--first bad"]:
            assert (await ws.shell("work list-teams " + flags)).exit_code == 2
        limited = await ws.session(
            "limited", profile={"commands": {"work": "deny"}}
        )
        assert (await limited.shell("work viewer")).exit_code != 0
        execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_request_errors_have_no_partial_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    execute = AsyncMock(
        side_effect=GraphQLRequestError("GraphQL response contains errors")
    )
    monkeypatch.setattr(GraphQLAccessor, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(TOOLS)
        result = await ws.shell("work viewer")
        execute.assert_awaited_once_with(DOCUMENT, "Viewer", {})
        assert result.exit_code == 1
        assert await result.stdout_str() == ""
        assert (
            await result.stderr_str()
            == "viewer: GraphQL response contains errors\n"
        )
        direct = await ws.tools.call("mcp__work__viewer", {})
        assert (
            direct.is_error
            and direct.text == "viewer: GraphQL response contains errors"
        )


@pytest.mark.asyncio
async def test_cancellation_propagates_out_of_a_query(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    execute = AsyncMock(side_effect=asyncio.CancelledError)
    monkeypatch.setattr(GraphQLAccessor, "execute", execute)
    account = GraphQLAccessor(GraphQLConfig.model_validate(CONFIG))
    viewer = build_source(DOCUMENT).operations[0]
    try:
        with pytest.raises(asyncio.CancelledError):
            await call_operation(
                DOCUMENT, viewer, (), account, [], [], Context()
            )
        execute.assert_awaited_once_with(DOCUMENT, "Viewer", {})
    finally:
        await account.close()
