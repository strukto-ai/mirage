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

from dataclasses import replace
from unittest.mock import patch

from mirage.commands.cli.mcp.types import MCPTool
from mirage.types import JsonValue
from mirage.utils.activity import Activity
from mirage.workspace.tools.functions import ToolFunction, json_words
from mirage.workspace.tools.search import bm25
from mirage.workspace.tools.search.query import rank


def test_index_is_lazy_and_reused_across_runtime_aliases() -> None:
    tool = MCPTool("quote", "Calculate a price.", {"type": "object"}, {})
    direct = ToolFunction(
        tool.name,
        ("orders", tool.name),
        tool.description,
        tool.input_schema,
        json_words,
        operation=tool,
        owner=Activity(),
        source_name="orders",
        source_description="Shipping",
    )
    alias = replace(direct, name="mcp__orders__quote")
    with patch.object(
        bm25, "document_terms", wraps=bm25.document_terms
    ) as build:
        assert rank({direct.name: direct}, "quote") == [direct]
        assert rank({alias.name: alias}, "quote") == [alias]
        build.assert_not_called()
        assert rank({direct.name: direct}, "shipping") == [direct]
        assert rank({alias.name: alias}, "price") == [alias]
        build.assert_called_once()


def test_hidden_terms_cannot_influence_visible_ranking() -> None:
    owner = Activity()
    first = ToolFunction(
        "a", ("a",), "crimson", {"type": "object"}, json_words, owner=owner
    )
    second = replace(first, name="b", words=("b",), description="orange")
    hidden = replace(first, name="c", words=("c",))
    query = "crimson orange"
    visible = {"a": first, "b": second}
    assert rank({**visible, "c": hidden}, query, 1) == [second]
    assert rank(visible, query, 1) == [first]
    assert rank({**visible, "c": hidden}, query, 1) == [second]


def test_reindexing_one_name_leaves_other_operations_cached() -> None:
    initial = ToolFunction(
        "mcp__old", ("repo", "show"), "", {}, json_words, owner=Activity()
    )
    hidden = replace(initial, name="secret", words=("repo", "private"))
    renamed = replace(initial, name="mcp__new")
    assert rank({"old_alias": initial, "hidden": hidden}, "old") == [initial]
    with patch.object(
        bm25, "document_terms", wraps=bm25.document_terms
    ) as build:
        assert rank({"new_alias": renamed}, "old") == []
        assert rank({"new_alias": renamed}, "new") == [renamed]
        assert rank({"hidden": hidden}, "private") == [hidden]
        build.assert_called_once_with(renamed, "new")


def test_large_nested_parameter_description_is_searchable() -> None:
    fn = ToolFunction(
        "quote",
        ("orders", "quote"),
        "Calculate a price.",
        {"properties": {"item": {"description": "x " * 150_000 + "freight"}}},
        json_words,
    )
    assert rank({fn.name: fn}, "freight") == [fn]


def test_query_matching_a_full_name_precedes_incidental_mentions() -> None:
    actual = ToolFunction(
        "list_invoices",
        ("billing", "list-invoices"),
        "",
        {"properties": {"filter": {"description": "field " * 500}}},
        json_words,
    )
    other = ToolFunction(
        "help", ("billing", "help"), "List invoices.", {}, json_words
    )
    tools = {fn.name: fn for fn in (other, actual)}
    assert rank(tools, "list invoices") == [actual, other]
    assert rank(tools, "billing invoice", 1) == [actual]
    assert rank(tools, "help") == [other]


def test_index_follows_only_reachable_local_parameter_schemas() -> None:
    deep: dict[str, JsonValue] = {"$ref": "#/$defs/Address"}
    for _ in range(14):
        deep = {"items": deep}
    fn = ToolFunction(
        "checkout",
        ("checkout",),
        "",
        {
            "properties": {"long": deep},
            "oneOf": [{"allOf": [{"$ref": "#/$defs/Address"}]}],
            "$defs": {
                "Address": {
                    "properties": {
                        "postal_code": {"description": "Shipping destination"},
                        "parent": {"$ref": "#/$defs/Address"},
                    }
                },
                "Unused": {"description": "irrelevant"},
            },
        },
        json_words,
    )
    tools = {fn.name: fn}
    for query in ("postal", "postal_code", "destination"):
        assert rank(tools, query) == [fn]
    assert rank(tools, "irrelevant") == []
