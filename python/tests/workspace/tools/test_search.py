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

from mirage.commands.cli.mcp.types import MCPTool
from mirage.runtime.errors import FunctionError
from mirage.types import JsonValue
from mirage.workspace.tools.declarations import declaration
from mirage.workspace.tools.functions import ToolFunction, json_words
from mirage.workspace.tools.search import (
    catalog,
    definitions,
    rank,
    search,
    search_text,
)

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


def test_a_full_name_finds_that_tool_and_not_its_siblings() -> None:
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
    args: dict[str, JsonValue], message: str, find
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
    assert rank({"ship": fn}, "warehouse") == ["ship"]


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


def _tool(name: str, description: str) -> ToolFunction:
    return ToolFunction(
        name, (name,), description, {"type": "object"}, json_words
    )


def _calendar(name: str, description: str, **extra: JsonValue) -> ToolFunction:
    schema: dict[str, JsonValue] = {
        "type": "object",
        "properties": {
            "start_time": {"type": "string", "description": "When it starts."},
            "attendees": {"type": "array", "items": {"type": "string"}},
        },
    }
    tool = MCPTool(name, description, schema, {}, {"name": name, **extra})
    return ToolFunction(
        name,
        ("calendar", name),
        description,
        schema,
        json_words,
        tool=tool,
        source_name="calendar",
    )


def test_search_text_reads_an_mcp_tool_as_codex_does() -> None:
    """Codex's text for an MCP tool: its qualified, called and served
    names, the server, title, description and argument names, without
    the arguments' descriptions."""
    fn = _calendar(
        "createEvent", "  Create a calendar event. ", title="Create event"
    )
    assert search_text(fn) == (
        "mcp__calendar__createEvent createEvent createEvent calendar "
        "Create event Create a calendar event. attendees start_time"
    )


def test_search_text_reads_any_other_tool_as_a_codex_function() -> None:
    fn = _order(
        "quote",
        {
            "type": "object",
            "description": "One quote.",
            "properties": {
                "to": {
                    "anyOf": [{"type": "string", "description": "A code."}]
                },
                "packages": {"type": "array", "items": {"type": "number"}},
            },
        },
    )
    assert search_text(fn) == (
        "mcp__orders__quote mcp  orders  quote Manage a shipment. "
        "One quote. to A code. packages"
    )


def test_rank_follows_codex_bm25() -> None:
    """The order Codex's tool search gives these three: a description
    that names both words outranks names that hold one of them."""
    functions = {
        "listObservations": _calendar(
            "listObservations",
            "List observations with filters, newest first.",
        ),
        "getObservation": _calendar(
            "getObservation", "Get one observation by its id."
        ),
        "list_items": _tool("list_items", "List the items in a list."),
    }
    assert rank(functions, "list observations") == [
        "listObservations",
        "list_items",
        "getObservation",
    ]
    assert rank(functions, "the") == []


def test_rank_stems_english_words() -> None:
    functions = {
        "list_items": _tool("list_items", "List everything."),
        "get_status": _tool("get_status", "Report the status."),
        "fetch_stories": _tool("fetch_stories", "Read the newest posts."),
    }
    assert rank(functions, "item") == ["list_items"]
    assert rank(functions, "story") == ["fetch_stories"]
    assert rank(functions, "statu") == []


def test_rank_reads_a_camel_case_name_as_one_word() -> None:
    """Codex reads ``listObservations`` as one word: a search for
    observations finds it by its description, not its name."""
    functions = {
        "listObservations": _tool("listObservations", "Read the spans."),
        "login": _tool("login", "Configure OAuth."),
    }
    assert rank(functions, "observations") == []
    assert rank(functions, "listobservations") == ["listObservations"]
    assert rank(functions, "oauth") == ["login"]


def test_rank_reads_a_lone_surrogate_as_a_replacement_character() -> None:
    functions = {"ship": _tool("ship", "Send a parcel \ud800 now.")}
    assert rank(functions, "parcel \udfff") == ["ship"]
