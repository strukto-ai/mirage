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

from mirage.runtime.errors import FunctionError
from mirage.types import JsonValue
from mirage.workspace.cli.declarations import declaration
from mirage.workspace.cli.discovery import catalog, search
from mirage.workspace.cli.functions import CLIFunction, json_words


def _order(
    verb: str, schema: dict[str, JsonValue] | None = None
) -> CLIFunction:
    return CLIFunction(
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
        ({}, "query must not be empty"),
        ({"query": 1}, "query must not be empty"),
        ({"query": "  "}, "query must not be empty"),
        ({"query": "a", "limit": True}, "limit must be greater than zero"),
        ({"query": "a", "limit": 1.5}, "limit must be greater than zero"),
        ({"query": "a", "limit": 0}, "limit must be greater than zero"),
        ({"query": "a", "extra": True}, "unexpected argument"),
    ],
)
def test_search_rejects_invalid_arguments(
    args: dict[str, JsonValue], message: str
) -> None:
    with pytest.raises(FunctionError, match=message) as error:
        search({}, args)
    assert error.value.tool == "tool_search"
