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
from mirage.commands.cli.graphql import build_cli
from mirage.commands.cli.specs import cli_spec_for, register_cli_spec
from mirage.config import WorkspaceConfig
from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.spec import build_source
from mirage.secrets.config import SecretRef
from mirage.workspace.snapshot.state import to_state_dict
from mirage.workspace.tools.types import ResolvedToolInterfaces

DOCUMENT = "query GetTeam($teamId: ID!) { team(id: $teamId) { name } }"
CONFIG = {"base_url": "https://example.invalid/graphql"}


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["untyped", "typed", "embedded"])
async def test_queries_keep_their_alias_and_policy_across_restore(
    mode: str,
) -> None:
    typed = mode != "untyped"
    config = dict(CONFIG)
    if typed:
        config["schema_sdl"] = (
            "type Query { team(id: ID!): Team! } type Team { name: String! }"
        )
    with Workspace({}) as ws:
        await ws.add_tools(
            {
                "tracker": {
                    "source": {"graphql": DOCUMENT},
                    "config": config,
                    "interfaces": {"cli": "work", "mcp": True},
                }
            }
        )
        await ws.session("limited", profile={"commands": {"work": "deny"}})
        state = await to_state_dict(ws)
    (entry,) = state["tools"]
    if mode == "embedded":
        entry.pop("schema_sdl", None)
        entry["config"] = {
            "baseUrl": CONFIG["base_url"],
            "schemaSdl": config["schema_sdl"],
        }
    else:
        assert entry["config"]["base_url"] == CONFIG["base_url"]
        assert "schema_sdl" not in entry["config"]
        assert entry.get("schema_sdl") == config.get("schema_sdl")
    with await Workspace._from_state(state) as restored:
        (source,) = await restored.tools.list()
        assert source["name"] == "tracker"
        assert source["kind"] == "graphql"
        assert source["cli"] == "work"
        (hit,) = await restored.tools.search("GetTeam")
        assert hit["cli"] == "work get-team"
        assert hit["mcp"] == "mcp__tracker__get_team"
        assert hit["readOnlyHint"] is True
        assert hit["inputSchema"] == {
            "type": "object",
            "properties": {"teamId": {"type": ["string", "integer"]}},
            "required": ["teamId"],
        }
        assert hit["outputSchema"] == {
            "type": "object",
            "properties": {
                "team": {
                    "type": "object",
                    "properties": {"name": {"type": "string"}},
                }
                if typed
                else {},
            },
        }
        assert (
            "--team-id"
            in await (
                await restored.shell("work get-team --help")
            ).stdout_str()
        )
        limited = await restored.session("limited")
        assert await limited.tools.search("GetTeam") == []
        assert "mcp__tracker__get_team" not in limited.tools.mcp
        assert (
            await limited.shell("work get-team --team-id one")
        ).exit_code != 0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "override,expected",
    [
        (None, {"type": "integer"}),
        (
            {**CONFIG, "schema_sdl": "type Query { score: String! }"},
            {"type": "string"},
        ),
        (CONFIG, {}),
    ],
)
async def test_direct_source_schema_survives_unless_config_replaced(
    override: dict[str, str] | None, expected: dict[str, str]
) -> None:
    source = build_source(
        "query Scores { score }", "type Query { score: Int! }"
    )
    with Workspace({}) as ws:
        ws.register_cli("tracker", build_cli(source), CONFIG)
        (original,) = await ws.tools.search("Scores")
        assert original["outputSchema"]["properties"]["score"] == {
            "type": "integer"
        }
        state = await to_state_dict(ws)
    with await Workspace._from_state(
        state, tools={"tracker": override} if override is not None else None
    ) as restored:
        (hit,) = await restored.tools.search("Scores")
        assert hit["outputSchema"]["properties"]["score"] == expected


@pytest.mark.asyncio
async def test_copy_keeps_a_direct_source_schema_without_a_cli() -> None:
    source = build_source(
        "query Scores { score }", "type Query { score: Int! }"
    )
    with Workspace(
        {},
        tools={
            "tracker": {
                "spec": source,
                "config": CONFIG,
                "interfaces": ResolvedToolInterfaces(
                    alias="tracker", shell=False, mcp=True, code_mode=True
                ),
            }
        },
    ) as ws:
        with await ws.copy() as copied:
            (hit,) = await copied.tools.search("Scores")
            assert "cli" not in hit
            assert hit["outputSchema"]["properties"]["score"] == {
                "type": "integer"
            }


@pytest.mark.asyncio
async def test_snapshot_refuses_ambiguous_graphql_schema() -> None:
    schema = "type Query { score: Int! }"
    with Workspace({}) as ws:
        source = build_source("query Scores { score }", schema)
        ws.register_cli("tracker", build_cli(source), CONFIG)
        state = await to_state_dict(ws)
    (entry,) = state["tools"]
    entry["config"]["schemaSdl"] = "type Query { score: String! }"
    with pytest.raises(ValueError, match="duplicate GraphQL schema_sdl"):
        await Workspace._from_state(state)


@pytest.mark.asyncio
async def test_graphql_needs_a_document_and_usable_options() -> None:
    with pytest.raises(ValueError, match="reserved"):
        register_cli_spec(build_cli(build_source(DOCUMENT)))
    with pytest.raises(ValueError, match="source.graphql"):
        cli_spec_for("graphql")
    document = "query Clash($help: Int) { items(limit: $help) }"
    with Workspace({}) as ws:
        with pytest.raises(GraphQLSpecError, match="operation 'clash'"):
            await ws.add_tools(
                {"work": {"source": {"graphql": document}, "config": CONFIG}}
            )
        assert await ws.tools.list() == []


@pytest.mark.asyncio
async def test_graphql_is_a_source_and_supports_mcp_only() -> None:
    with Workspace({}) as ws:
        with pytest.raises(ValueError, match="source.graphql"):
            await ws.add_tools({"bad": {"source": {"cli": "graphql"}}})
        await ws.add_tools(
            {
                "work": {
                    "source": {"graphql": DOCUMENT},
                    "config": CONFIG,
                    "interfaces": {
                        "cli": False,
                        "mcp": True,
                        "code_mode": False,
                    },
                }
            }
        )
        assert await ws.tools.search("GetTeam", code_mode=True) == []
        (hit,) = await ws.tools.search("GetTeam")
        assert "cli" not in hit and hit["mcp"] == "mcp__work__get_team"
        assert (await ws.shell("work get-team --help")).exit_code == 127


@pytest.mark.parametrize("key", ["schema_sdl", "schemaSdl"])
@pytest.mark.parametrize("typed", [False, True])
def test_schema_must_be_public_before_binding_a_connection(
    key: str, typed: bool
) -> None:
    raw = {"from": "env", "key": "SECRET"}
    pointer = SecretRef.model_validate(raw) if typed else raw
    with pytest.raises(ValueError, match="schema_sdl must be public"):
        WorkspaceConfig.model_validate(
            {
                "mounts": {},
                "tools": {
                    "work": {
                        "connection": "tracker",
                        "source": {"graphql": DOCUMENT},
                        "config": {key: pointer},
                    }
                },
            }
        )


@pytest.mark.asyncio
async def test_structured_query_refuses_clashing_schema_spellings() -> None:
    with Workspace({}) as ws:
        with pytest.raises(ValueError, match="schema"):
            await ws.add_tools(
                {
                    "work": {
                        "interfaces": {"cli": False},
                        "source": {"graphql": "query Scores { score }"},
                        "config": {
                            **CONFIG,
                            "schema_sdl": "type Query { score: Int }",
                            "schemaSdl": "type Query { score: String }",
                        },
                    }
                }
            )
        assert await ws.tools.list() == []
