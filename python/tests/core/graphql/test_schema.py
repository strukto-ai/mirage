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

from collections.abc import Callable
from typing import Any

import pytest
from graphql import GraphQLSchema, graphql_sync
from graphql.utilities import get_introspection_query

from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.schema import (
    input_types,
    nullable,
    schema_from_introspection,
    schema_from_sdl,
)
from mirage.core.graphql.spec import generate_source
from mirage.utils.records import as_object

SDL = """
type Query {
  "Find issues."
  issues("Narrow them." filter: Filter, order: Order = NEWEST): [Issue!]!
}
type Issue { id: ID! title: String! }
"A point in time."
scalar DateTime
"How to sort."
enum Order { NEWEST OLDEST }
"What to keep."
input Filter {
  "Part of the title."
  title: String
  ids: [ID!]!
  after: DateTime
  order: Order! = OLDEST
  parent: Filter
}
"""


def test_writes_input_types_as_json_schemas_that_name_each_other() -> None:
    types = as_object(input_types(schema_from_sdl(SDL))["types"])
    assert types["DateTime"] == {
        "title": "DateTime",
        "description": "A point in time.",
    }
    assert types["Order"] == {
        "type": "string",
        "enum": ["NEWEST", "OLDEST"],
        "description": "How to sort.",
    }
    assert types["Filter"] == {
        "type": "object",
        "properties": {
            "title": {
                "type": ["string", "null"],
                "description": "Part of the title.",
            },
            "ids": {"type": "array", "items": {"type": ["string", "integer"]}},
            "after": {
                "anyOf": [{"$ref": "#/types/DateTime"}, {"type": "null"}]
            },
            "order": {"$ref": "#/types/Order", "default": "OLDEST"},
            "parent": {
                "anyOf": [{"$ref": "#/types/Filter"}, {"type": "null"}]
            },
        },
        "required": ["ids"],
        "description": "What to keep.",
    }


def test_reads_from_introspection_what_it_reads_from_the_sdl() -> None:
    schema = schema_from_sdl(SDL)
    data = graphql_sync(schema, get_introspection_query()).data
    assert data is not None
    introspected = schema_from_introspection(data)
    assert input_types(introspected) == input_types(schema)

    def source(one: GraphQLSchema) -> Any:
        return generate_source("https://example.invalid", one)

    assert source(introspected) == source(schema)


@pytest.mark.parametrize(
    "read",
    [
        lambda: schema_from_sdl("type Query {"),
        lambda: schema_from_sdl("type Query { a: Missing }"),
        lambda: schema_from_introspection({}),
    ],
    ids=["syntax", "missing", "empty"],
)
def test_refuses_what_is_no_schema(read: Callable[[], GraphQLSchema]) -> None:
    with pytest.raises(GraphQLSpecError, match="^invalid GraphQL schema$"):
        read()


@pytest.mark.parametrize(
    "schema, expected",
    [
        ({"type": "string"}, {"type": ["string", "null"]}),
        (
            {"type": ["string", "integer"]},
            {"type": ["string", "integer", "null"]},
        ),
        (
            {"type": "string", "enum": ["A"]},
            {"type": ["string", "null"], "enum": ["A", None]},
        ),
        (
            {"$ref": "#/types/A"},
            {"anyOf": [{"$ref": "#/types/A"}, {"type": "null"}]},
        ),
        ({"not": {"type": "null"}}, {}),
        ({"title": "Date"}, {"title": "Date"}),
    ],
)
def test_lets_a_schema_be_null_too(
    schema: dict[str, Any], expected: dict[str, Any]
) -> None:
    assert nullable(schema) == expected
