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

from collections.abc import Callable, Mapping
from dataclasses import replace

import pytest

from mirage.commands.cli.mcp.types import MCPTool
from mirage.runtime.errors import FunctionError
from mirage.types import JsonValue
from mirage.utils.activity import Activity
from mirage.workspace.tools.declarations import declaration
from mirage.workspace.tools.functions import ToolFunction, json_words
from mirage.workspace.tools.search.code_mode import (
    catalog,
    definitions,
    listing,
    search,
)
from mirage.workspace.tools.search.query import rank
from mirage.workspace.tools.search.types import Operation

_QUERY = "query must contain 1 to 256 characters"
_LIMIT = "limit must be an integer from 1 to 100"


def _order(
    verb: str, schema: dict[str, JsonValue] | None = None
) -> ToolFunction:
    return ToolFunction(
        f"mcp__orders__{verb}",
        ("orders", verb),
        "Manage a shipment.",
        schema or {"type": "object"},
        json_words,
    )


def test_search_uses_nested_argument_docs_and_returns_entries() -> None:
    quote = _order(
        "quote",
        {
            "type": "object",
            "properties": {
                "packages": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "weight": {
                                "type": "number",
                                "description": "Used to calculate freight.",
                            }
                        },
                    },
                }
            },
        },
    )
    cancel = _order("cancel")
    functions = {quote.name: quote, cancel.name: cancel}
    entries = catalog(functions)
    expected = [
        {"name": fn.name, "description": declaration(fn)}
        for fn in (cancel, quote)
    ]
    assert entries[:-1] == expected
    helper = entries[-1]
    assert isinstance(helper, dict) and set(helper) == {"name", "description"}
    assert helper["name"] == "tool_search"
    assert isinstance(helper["description"], str)
    assert "tool_search(args:" in helper["description"]
    for query in ("FREIGHT", "weight", "orders freight"):
        assert search(functions, {"query": query, "limit": 1}) == {
            "tools": [expected[1]]
        }


def test_search_indexes_keys_in_recursive_and_boolean_schemas() -> None:
    schema: dict[str, JsonValue] = {"type": "object"}
    schema["properties"] = {"package": schema, "freight": True}
    quote = _order("quote", schema)
    functions = {quote.name: quote}
    hit = search(functions, {"query": "freight"})
    assert hit == {"tools": catalog(functions)[:-1]}
    assert "freight?: unknown;" in declaration(quote)


def test_exact_name_does_not_return_siblings_from_the_same_server() -> None:
    quote = _order("quote")
    cancel = _order("cancel")
    functions = {quote.name: quote, cancel.name: cancel}
    assert search(functions, {"query": quote.name}) == {
        "tools": [{"name": quote.name, "description": declaration(quote)}]
    }
    assert search(functions, {"query": "mcp__orders__missing"}) == {
        "tools": []
    }
    assert search({}, {"query": "shipment"}) == {"tools": []}


def test_rank_updates_a_generated_name_after_a_collision() -> None:
    quote = replace(_order("quote"), owner=Activity())
    renamed = replace(quote, name=quote.name + "__2")
    assert rank({quote.name: quote}, "2") == []
    assert rank({renamed.name: renamed}, "2") == [renamed]
    assert rank({quote.name: quote}, "2") == []


def test_search_defaults_to_eight_and_can_return_more_than_twenty() -> None:
    tools = [_order(f"op{i:02}") for i in reversed(range(25))]
    functions = {fn.name: fn for fn in tools}
    entries = catalog(functions)
    assert len(entries) == 26
    assert search(functions, {"query": "shipment"}) == {"tools": entries[:8]}
    assert search(functions, {"query": "shipment", "limit": 25}) == {
        "tools": entries[:-1]
    }


@pytest.mark.parametrize(
    ("args", "message"),
    [
        ({}, _QUERY),
        ({"query": 1}, _QUERY),
        ({"query": "  "}, _QUERY),
        ({"query": "a" * 257}, _QUERY),
        ({"query": "a", "limit": True}, _LIMIT),
        ({"query": "a", "limit": None}, _LIMIT),
        ({"query": "a", "limit": 1.5}, _LIMIT),
        ({"query": "a", "limit": 0}, _LIMIT),
        ({"query": "a", "limit": 101}, _LIMIT),
        ({"query": "a", "extra": True}, "unexpected argument"),
    ],
)
@pytest.mark.parametrize("find", [search, definitions])
def test_search_rejects_invalid_arguments(
    args: dict[str, JsonValue],
    message: str,
    find: Callable[
        [Mapping[str, Operation], Mapping[str, JsonValue]], JsonValue
    ],
) -> None:
    with pytest.raises(FunctionError) as error:
        find({}, args)
    assert str(error.value) == f"tool_search: {message}"
    assert error.value.tool == "tool_search"


def test_rank_reads_the_schema_of_each_anyof_branch() -> None:
    schema: dict[str, JsonValue] = {
        "type": "object",
        "properties": {
            "to": {
                "anyOf": [
                    {"type": "string", "description": "warehouse code"},
                    {"type": "null"},
                ]
            }
        },
    }
    fn = ToolFunction("ship", ("ship",), "Send a parcel.", schema, json_words)
    assert [hit.name for hit in rank({"ship": fn}, "warehouse")] == ["ship"]


def test_definitions_answers_each_match_as_its_mcp_definition() -> None:
    fn = ToolFunction(
        "ship", ("ship",), "Send a parcel.", {"type": "object"}, json_words
    )
    assert definitions({"ship": fn}, {"query": "parcel"}) == {
        "tools": [
            {
                "name": "ship",
                "description": "Send a parcel.",
                "inputSchema": {"type": "object"},
            }
        ]
    }


def test_a_definition_without_a_description_gets_an_empty_one() -> None:
    schema: dict[str, JsonValue] = {"type": "object"}
    tool = MCPTool(
        "ship", "", schema, {}, {"name": "ship", "inputSchema": schema}
    )
    fn = ToolFunction(
        "mcp__post__ship",
        ("post", "ship"),
        "",
        schema,
        json_words,
        operation=tool,
    )
    entry = {
        "name": "mcp__post__ship",
        "inputSchema": {"type": "object"},
        "description": "",
    }
    assert definitions({fn.name: fn}, {"query": "ship"}) == {"tools": [entry]}
    assert listing({fn.name: fn}) == [entry]


def _tool(name: str, description: str) -> ToolFunction:
    return ToolFunction(
        name, (name,), description, {"type": "object"}, json_words
    )


def test_rank_matches_a_singular_query_against_a_plural_name() -> None:
    functions = {
        "list_items": _tool("list_items", "List everything."),
        "get_status": _tool("get_status", "Report the status."),
        "fetch_stories": _tool("fetch_stories", "Read the newest posts."),
    }
    assert [hit.name for hit in rank(functions, "item")] == ["list_items"]
    assert [hit.name for hit in rank(functions, "story")] == ["fetch_stories"]
    assert [hit.name for hit in rank(functions, "statu")] == []


def test_rank_splits_a_camel_case_name_into_its_words() -> None:
    """Langfuse's MCP names its tools in camelCase; read as one word,
    ``listObservations`` never matched a search for observations."""
    functions = {
        "listObservations": _tool(
            "listObservations", "Find and review observations."
        ),
        "comments_create": _tool(
            "comments_create", "Attach a comment to a trace or observation."
        ),
        "getHTTPStatus": _tool("getHTTPStatus", "Report the server."),
    }
    hits = [hit.name for hit in rank(functions, "list observations")]
    assert hits[0] == "listObservations"
    assert [hit.name for hit in rank(functions, "http status")] == [
        "getHTTPStatus"
    ]


def test_rank_still_matches_a_joined_word_whole() -> None:
    """Splitting ``OAuth`` and ``GitHub`` into parts keeps the whole word,
    so a query that spells it in lower case still finds it."""
    functions = {
        "login": _tool("login", "Configure OAuth."),
        "repos": _tool("repos", "List GitHub repositories."),
    }
    assert [hit.name for hit in rank(functions, "oauth")] == ["login"]
    assert [hit.name for hit in rank(functions, "github")] == ["repos"]
    assert [hit.name for hit in rank(functions, "OAuth")] == ["login"]
