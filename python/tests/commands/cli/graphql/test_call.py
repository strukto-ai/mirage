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
import json
from collections.abc import AsyncIterator
from typing import Any
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio

from mirage import Workspace
from mirage.commands.cli.graphql.call import call_operation
from mirage.commands.types import Context
from mirage.core.graphql.client import GraphQLClient
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.errors import GraphQLRequestError
from mirage.core.graphql.spec import build_source
from mirage.core.graphql.types import GraphQLAnswer
from mirage.policy.base import Policy
from mirage.policy.types import CommandContext, Deny, FlagFact
from tests.fixtures.graphql_server import FakeGraphQL, served_graphql

DOCUMENT = """
query Viewer { viewer { id } }
query ListTeams($first: Int! = 5, $teamIds: [ID], $filter: Filter, $active: Boolean) {
  teams(first: $first, ids: $teamIds, filter: $filter, active: $active) { nodes { id } }
}
"""
# Nothing listens there, so no endpoint describes its schema.
CONFIG = {"base_url": "http://127.0.0.1:9/graphql"}
TOOLS = {
    "work": {
        "source": {"graphql": DOCUMENT},
        "config": CONFIG,
        "interfaces": {"mcp": True},
    }
}


def sent(execute: AsyncMock) -> list[tuple[str, dict[str, Any]]]:
    """The operation and variables each call sent."""
    return [
        (operation.operation_id, arguments)
        for operation, arguments in (
            call.args for call in execute.await_args_list
        )
    ]


@pytest.mark.asyncio
async def test_calls_share_the_fixed_document_and_typed_inputs(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    execute = AsyncMock(
        return_value=GraphQLAnswer({"teams": {"nodes": []}}, None)
    )
    monkeypatch.setattr(GraphQLClient, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(TOOLS)
        result = await ws.shell(
            "work list-teams --team-ids a --team-ids b --no-active "
            "--filter '{\"name\":null}'"
        )
        assert result.exit_code == 0
        assert await result.stdout_str() == '{"teams":{"nodes":[]}}\n'
        assert sent(execute) == [
            (
                "ListTeams",
                {
                    "teamIds": ["a", "b"],
                    "active": False,
                    "filter": {"name": None},
                },
            )
        ]
        name = "mcp__work__list_teams"
        response = await ws.tools.call(name, {"first": 2})
        assert not response.is_error
        assert sent(execute)[-1] == ("ListTeams", {"first": 2})
        assert (await ws.tools.call(name, {"first": None})).is_error
        assert execute.await_count == 2
        for variables in (
            {"teamIds": None, "active": None},
            {"teamIds": ["a", 123, None]},
        ):
            assert not (await ws.tools.call(name, variables)).is_error
            assert sent(execute)[-1] == ("ListTeams", variables)
        assert execute.await_count == 4


@pytest.mark.asyncio
async def test_id_inputs_accept_strings_and_integers_and_keep_shell_text(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    document = "query Team($id: ID!) { team(id: $id) { name } }"
    execute = AsyncMock(
        return_value=GraphQLAnswer({"team": {"name": "Work"}}, None)
    )
    monkeypatch.setattr(GraphQLClient, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(
            {"work": {**TOOLS["work"], "source": {"graphql": document}}}
        )
        name = "mcp__work__team"
        for value in ("007", 123):
            assert not (await ws.tools.call(name, {"id": value})).is_error
            assert sent(execute)[-1] == ("Team", {"id": value})
        assert (await ws.shell("work team --id 007")).exit_code == 0
        assert sent(execute)[-1] == ("Team", {"id": "007"})
        for invalid in (1.5, True, None):
            assert (await ws.tools.call(name, {"id": invalid})).is_error
        assert execute.await_count == 3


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
    execute = AsyncMock(
        return_value=GraphQLAnswer({"teams": {"nodes": []}}, None)
    )
    monkeypatch.setattr(GraphQLClient, "execute", execute)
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
    execute = AsyncMock(return_value=GraphQLAnswer({"items": []}, None))
    monkeypatch.setattr(GraphQLClient, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(tools)
        assert not ws.clis()
        operation = ws.tools.mcp["mcp__work__items"]
        for variables in ({}, {"help": None}, {"help": "$(echo literal)"}):
            result = await operation.execute(variables)
            assert result.mcp and result.mcp["structuredContent"] == {
                "items": []
            }
            assert sent(execute)[-1] == ("Items", variables)
        await ws.remove_tool("work")
        await ws.add_tools(tools)
        assert (await operation.execute({})).is_error
        assert execute.await_count == 3


@pytest.mark.asyncio
async def test_bad_input_and_denied_commands_never_reach_the_service(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    execute = AsyncMock()
    monkeypatch.setattr(GraphQLClient, "execute", execute)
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
async def test_says_why_a_request_failed(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    execute = AsyncMock(side_effect=GraphQLRequestError("HTTP 403: no access"))
    monkeypatch.setattr(GraphQLClient, "execute", execute)
    with Workspace({}) as ws:
        await ws.add_tools(TOOLS)
        result = await ws.shell("work viewer")
        assert sent(execute) == [("Viewer", {})]
        assert result.exit_code == 1
        assert await result.stdout_str() == ""
        assert await result.stderr_str() == "viewer: HTTP 403: no access\n"
        direct = await ws.tools.call("mcp__work__viewer", {})
        assert direct.is_error
        assert direct.text == "viewer: HTTP 403: no access"


@pytest_asyncio.fixture
async def installed() -> AsyncIterator[tuple[FakeGraphQL, Workspace]]:
    """An API, and a workspace with every operation it has."""
    async with served_graphql() as api:
        with Workspace({}) as ws:
            await ws.add_tools(
                {
                    "work": {
                        "source": {"graphql": f"{api.url}/graphql"},
                        "interfaces": {"mcp": True, "code_mode": True},
                    }
                }
            )
            yield api, ws


@pytest.mark.asyncio
async def test_runs_every_query_and_mutation_the_api_has(
    installed: tuple[FakeGraphQL, Workspace],
) -> None:
    _, ws = installed
    text = await (await ws.shell("work --help")).stdout_str()
    for name in ("issues", "issue", "version", "create-issue"):
        assert name in text
    found = await ws.shell(
        """work issues --filter '{"title":"Crash"}' --first 1"""
    )
    assert json.loads(await found.stdout_str()) == {
        "issues": {
            "nodes": [
                {"id": "i1", "title": "Crash on start", "state": "OPEN"}
            ],
            "pageInfo": {"hasNextPage": True},
        }
    }
    chosen = await ws.tools.call(
        "mcp__work__issue", {"id": "i2", "select": "title parent { id }"}
    )
    assert chosen.mcp and chosen.mcp["structuredContent"] == {
        "issue": {"title": "Slow search", "parent": {"id": "i1"}}
    }
    made = await ws.tools.call(
        "mcp__work__create_issue", {"input": {"title": "New"}}
    )
    assert made.mcp and made.mcp["structuredContent"] == {
        "createIssue": {
            "success": True,
            "issue": {"id": "i4", "title": "New", "state": "OPEN"},
        }
    }
    version = await ws.shell("work version")
    assert await version.stdout_str() == '{"version":"7"}\n'


@pytest.mark.asyncio
async def test_says_what_its_tools_do_to_the_api(
    installed: tuple[FakeGraphQL, Workspace],
) -> None:
    _, ws = installed
    definitions = [
        ws.tools.mcp[f"mcp__work__{name}"].definition
        for name in ("issues", "create_issue")
    ]
    assert [one and one["annotations"] for one in definitions] == [
        {"title": "Find issues", "readOnlyHint": True},
        {"title": "Create an issue", "destructiveHint": True},
    ]


@pytest.mark.asyncio
async def test_gives_the_data_beside_what_went_wrong_and_fails(
    installed: tuple[FakeGraphQL, Workspace],
) -> None:
    _, ws = installed
    said = 'GraphQL errors: [{"message":"no issue gone","path":["issue"]}]'
    result = await ws.shell("work issue --id gone")
    assert result.exit_code == 1
    assert await result.stdout_str() == '{"issue":null}\n'
    assert await result.stderr_str() == f"issue: {said}\n"
    direct = await ws.tools.call("mcp__work__issue", {"id": "gone"})
    assert direct.is_error and direct.mcp
    assert direct.mcp["content"] == [
        {"type": "text", "text": '{"issue":null}'},
        {"type": "text", "text": said},
    ]
    assert direct.mcp["structuredContent"] == {"issue": None}


@pytest.mark.asyncio
async def test_refuses_inputs_the_schema_does_not_take_before_sending(
    installed: tuple[FakeGraphQL, Workspace],
) -> None:
    api, ws = installed
    before = len(api.requests)
    for arguments in (
        {"input": {}},
        {"input": {"title": "a", "state": "GONE"}},
        {},
    ):
        assert (
            await ws.tools.call("mcp__work__create_issue", arguments)
        ).is_error
    broken = await ws.shell("work issues --select 'nodes {'")
    assert broken.exit_code == 1
    assert (await broken.stderr_str()).startswith("issues: select: Syntax")
    assert len(api.requests) == before


@pytest.mark.asyncio
async def test_cancellation_propagates_out_of_a_query(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    execute = AsyncMock(side_effect=asyncio.CancelledError)
    monkeypatch.setattr(GraphQLClient, "execute", execute)
    account = GraphQLClient(GraphQLConfig.model_validate(CONFIG))
    viewer = build_source(DOCUMENT).operations[0]
    try:
        with pytest.raises(asyncio.CancelledError):
            await call_operation(viewer, (), account, [], [], Context())
        execute.assert_awaited_once_with(viewer, {})
    finally:
        await account.close()
