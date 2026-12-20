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

from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.spec import build_source


def test_named_queries_keep_the_document_and_response_keys() -> None:
    document = """
    fragment Viewer on Query { viewer { name } }
    query ListPRsByID($id: ID!) {
      prs: pullRequests(id: $id) { title }
      kind: __typename
      ...Viewer
    }
    query WhoAmI { ...Viewer }
    """
    source = build_source(document)
    assert source.document == document
    first, second = source.operations
    assert first.name == "list-prs-by-id"
    assert first.operation_id == "ListPRsByID"
    assert first.description == "GraphQL query ListPRsByID"
    assert first.input_schema == {
        "type": "object",
        "properties": {"id": {"type": ["string", "integer"]}},
        "required": ["id"],
    }
    assert first.output_schema == {
        "type": "object",
        "properties": {"prs": {}, "kind": {"type": "string"}},
    }
    assert second.operation_id == "WhoAmI"
    assert second.input_schema == {"type": "object", "properties": {}}
    assert second.output_schema is None


def test_variables_preserve_defaults_and_json_inputs() -> None:
    (query,) = build_source("""
    query Search(
      $tags: [String!]!, $criteria: Criteria!, $limit: Int! = 0,
      $active: Boolean = false, $points: [[Float]!] = null,
      $order: Order = {by: CREATED, priorities: [2, 1]}
    ) {
      items(tags: $tags, criteria: $criteria, limit: $limit, active: $active,
            points: $points, order: $order) { id }
    }
    """).operations
    assert query.input_schema == {
        "type": "object",
        "properties": {
            "tags": {"type": "array", "items": {"type": "string"}},
            "criteria": {"not": {"type": "null"}},
            "limit": {"type": "integer", "default": 0},
            "active": {"type": ["boolean", "null"], "default": False},
            "points": {
                "type": ["array", "null"],
                "items": {
                    "type": "array",
                    "items": {"type": ["number", "null"]},
                },
                "default": None,
            },
            "order": {"default": {"by": "CREATED", "priorities": [2, 1]}},
        },
        "required": ["tags", "criteria"],
    }
    assert query.output_schema == {
        "type": "object",
        "properties": {"items": {}},
    }


def test_list_and_item_nullability_are_independent_of_default_values() -> None:
    (query,) = build_source("""
    query Search(
      $term: String = null, $ids: [ID] = ["id", null], $filter: Filter = null,
      $levels: [Int]! = [1, null], $labels: [String!]
    ) {
      items(term: $term, ids: $ids, filter: $filter,
            levels: $levels, labels: $labels) { id }
    }
    """).operations
    assert query.input_schema == {
        "type": "object",
        "properties": {
            "term": {"type": ["string", "null"], "default": None},
            "ids": {
                "type": ["array", "null"],
                "items": {"type": ["string", "integer", "null"]},
                "default": ["id", None],
            },
            "filter": {"default": None},
            "levels": {
                "type": "array",
                "items": {"type": ["integer", "null"]},
                "default": [1, None],
            },
            "labels": {
                "type": ["array", "null"],
                "items": {"type": "string"},
            },
        },
    }


def test_variable_names_are_local_and_object_keys_are_literal() -> None:
    first, second = build_source("""
    query One($constructor: String!) { __proto__: item(id: $constructor) }
    query Two($constructor: toString) { constructor: item(id: $constructor) }
    """).operations
    assert first.output_schema == {
        "type": "object",
        "properties": {"__proto__": {}},
    }
    assert second.input_schema["properties"] == {"constructor": {}}


@pytest.mark.parametrize(
    "document",
    [
        "{ viewer }",
        "query { viewer }",
        "query _ { viewer }",
        "fragment Viewer on Query { viewer }",
        "query A { viewer } mutation B { update }",
        "subscription Listen { event }",
        "query A { viewer } type Query { viewer: String }",
        "query A { viewer } query A { me }",
        "query LoadUser { viewer } query load_user { me }",
        "query A($x: Int, $x: String) { viewer }",
        "query A { ...F } fragment F on Query { a } fragment F on Query { b }",
    ],
)
def test_rejects_unsupported_documents(document: str) -> None:
    with pytest.raises(GraphQLSpecError):
        build_source(document)


@pytest.mark.parametrize(
    "document",
    [
        'query A { item(value: "private-value" }',
        '"Description" query A { viewer }',
        'query A("Description" $id: ID!) { item(id: $id) }',
        'query A { ...F } "Description" fragment F on Query { viewer }',
    ],
)
def test_syntax_errors_do_not_echo_the_document(document: str) -> None:
    with pytest.raises(GraphQLSpecError) as error:
        build_source(document)
    assert str(error.value) == "invalid GraphQL document"


def test_schema_types_only_selected_fields_and_merges_fragments() -> None:
    sdl = """
    type Query { users: [User]!, user: User }
    enum Status { OPEN CLOSED }
    scalar Date
    type User {
      id: ID!, status: Status, updated: Date!, scores: [[Float!]!]
      active: Boolean!, age: Int, hidden: String
    }
    """
    document = """
    fragment Details on User { id scores updated }
    query Users($show: Boolean!) {
      members: users { ...Details }
      members: users { ... on User { key: id status } ...Details }
      user @include(if: $show) { __typename active age }
    }
    """
    (query,) = build_source(document, sdl).operations
    assert query.output_schema == {
        "type": "object",
        "properties": {
            "members": {
                "type": "array",
                "items": {
                    "type": ["object", "null"],
                    "properties": {
                        "id": {"type": "string"},
                        "scores": {
                            "type": ["array", "null"],
                            "items": {
                                "type": "array",
                                "items": {"type": "number"},
                            },
                        },
                        "updated": {"not": {"type": "null"}},
                        "key": {"type": "string"},
                        "status": {
                            "type": ["string", "null"],
                            "enum": ["OPEN", "CLOSED", None],
                        },
                    },
                },
            },
            "user": {
                "type": ["object", "null"],
                "properties": {
                    "__typename": {"type": "string"},
                    "active": {"type": "boolean"},
                    "age": {"type": ["integer", "null"]},
                },
            },
        },
    }


@pytest.mark.parametrize(
    "sdl",
    [
        "type Query { private_value: Missing }",
        "type Query { private_value: String }",
        "type Query { private_value: }",
        "type Query { viewer: String }",
    ],
)
def test_schema_validation_does_not_quote_the_document_or_schema(
    sdl: str,
) -> None:
    with pytest.raises(GraphQLSpecError, match="schema") as error:
        build_source("query PrivateQuery { viewer { id } }", sdl)
    assert "private" not in str(error.value).lower()


def test_limits_fragment_expansion_in_result_schemas() -> None:
    document = "query A { ...F13 } fragment F0 on Query { id }" + "".join(
        f"fragment F{i} on Query {{"
        f" a: child {{ ...F{i - 1} }} b: child {{ ...F{i - 1} }} }}"
        for i in range(1, 14)
    )
    with pytest.raises(GraphQLSpecError, match="too large"):
        build_source(document, "type Query { id: String child: Query }")


def test_repeated_enums_share_the_result_schema_budget() -> None:
    values = " ".join(f"V{i}" for i in range(100))
    fields = " ".join(f"f{i}: states" for i in range(100))
    sdl = f"type Query {{ states: [State!]! }} enum State {{ {values} }}"
    with pytest.raises(GraphQLSpecError, match="too large"):
        build_source(f"query A {{ {fields} }}", sdl)


@pytest.mark.parametrize(
    "document",
    [
        "query Q { " + "id " * 225 + "}",
        "query Q { " + "... on Query { same: id } " * 225 + "}",
        "query Q { " + "...F " * 225 + "} fragment F on Query { id }",
    ],
    ids=["field", "inline-alias", "spread"],
)
def test_checks_validation_work_before_comparing_fields(document: str) -> None:
    with pytest.raises(GraphQLSpecError, match="comparison limit"):
        build_source(document, "type Query { id: ID! }")


def test_distinct_response_keys_do_not_spend_the_comparison_budget() -> None:
    fields = " ".join(f"k{i}: id" for i in range(300))
    source = build_source(f"query Q {{ {fields} }}", "type Query { id: ID! }")
    assert source.operations[0].name == "q"
