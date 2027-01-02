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
import re
from dataclasses import replace

import pytest

from mirage.core.graphql import spec as graphql_spec
from mirage.core.graphql.constants import MAX_OPERATIONS
from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.schema import schema_from_sdl
from mirage.core.graphql.spec import (
    build_source,
    generate_source,
    saved_source,
)
from mirage.core.graphql.types import GraphQLSource
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.types import JsonValue
from mirage.utils.records import as_object

ENDPOINT = "https://example.invalid/graphql"


def test_named_queries_keep_the_document_and_response_keys() -> None:
    document = """
    fragment Viewer on Query { viewer { ...Person } }
    fragment Person on User { name }
    query ListPRsByID($id: ID!) {
      prs: pullRequests(id: $id) { title }
      kind: __typename
      ...Viewer
    }
    query WhoAmI { viewer { ...Person } }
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
    assert second.output_schema == {
        "type": "object",
        "properties": {"viewer": {}},
    }
    assert sent(first.document) == ["ListPRsByID", "Viewer", "Person"]
    assert sent(second.document) == ["WhoAmI", "Person"]
    (spread,) = build_source(
        "query A { ...F } fragment F on Query { b }"
    ).operations
    assert spread.output_schema is None


def sent(document: str) -> list[str]:
    """The operation and fragments a document holds, by name."""
    return re.findall(r"^(?:query|fragment) (\w+)", document, re.MULTILINE)


def test_a_chain_of_fragments_is_followed_and_sent_in_document_order() -> None:
    chain = [
        "fragment F0 on Query { id }"
        if i == 0
        else f"fragment F{i} on Query {{ ...F{i - 1} }}"
        for i in range(10_000)
    ]
    document = "\n".join(["query Q { ...F9999 }", *chain])
    (query,) = build_source(document).operations
    sent = re.findall(r"^fragment (\w+)", query.document, re.MULTILINE)
    assert sent == [f"F{i}" for i in range(10_000)]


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
        "mutation { update }",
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


def test_says_what_is_wrong_with_a_document() -> None:
    schema = schema_from_sdl("type Query { viewer: String }")
    with pytest.raises(GraphQLSpecError) as error:
        build_source("query A { viewer ")
    assert str(error.value) == (
        "invalid GraphQL document: Syntax Error: Expected Name, found <EOF>."
    )
    with pytest.raises(GraphQLSpecError) as error:
        build_source("query A { viewer { id } }", schema)
    assert str(error.value) == (
        "GraphQL document does not match schema: Field 'viewer' must not have "
        "a selection since type 'String' has no subfields."
    )


def test_reads_a_mutation_as_an_operation_that_writes() -> None:
    read, write = build_source(
        "query Team { team { id } } mutation RenameTeam($name: String!) "
        "{ rename(name: $name) { id } }"
    ).operations
    assert read.write is False
    assert write.write is True
    assert write.name == "rename-team"
    assert write.operation_id == "RenameTeam"
    assert write.description == "GraphQL mutation RenameTeam"


def test_describes_an_operation_by_its_text_comment_or_one_field() -> None:
    schema = schema_from_sdl("""
    type Query {
      "Find a team."
      team("Which team." id: ID!, "How many members." first: Int = 10): String
    }
    """)
    document = """
    "The team to report on."
    query Described("The one in the URL." $id: ID!) { team(id: $id) }

    # Reads a team
    # by its id.
    query Commented($id: ID!) { team(id: $id) }

    # Not about the query below.

    query Plain($id: ID!, $first: Int) { team(id: $id, first: $first) }
    query Two($id: ID!) { a: team(id: $id) b: team(id: $id) }
    """
    operations = build_source(document, schema).operations
    assert [op.description for op in operations] == [
        "The team to report on.",
        "Reads a team\nby its id.",
        "Find a team.",
        "GraphQL query Two",
    ]
    kind = {"type": ["string", "integer"]}
    assert operations[0].input_schema["properties"] == {
        "id": {**kind, "description": "The one in the URL."}
    }
    assert operations[2].input_schema["properties"] == {
        "id": {**kind, "description": "Which team."},
        "first": {
            "type": ["integer", "null"],
            "description": "How many members.",
            "default": 10,
        },
    }
    assert operations[0].document == (
        "query Described($id: ID!) {\n  team(id: $id)\n}"
    )


def test_writes_enums_and_input_objects_in_place() -> None:
    schema = schema_from_sdl("""
    type Query {
      issues(filter: Filter, order: Order! = NEWEST, after: Cursor): [String]
    }
    "How to sort."
    enum Order { NEWEST OLDEST }
    scalar Cursor
    input Filter {
      "Part of the title."
      title: String
      states: [State!] = [OPEN]
      team: TeamFilter!
    }
    input TeamFilter { key: String! }
    enum State { OPEN CLOSED }
    """)
    (issues,) = build_source(
        """
        query Issues($filter: Filter, $order: Order! = OLDEST, $after: Cursor) {
          issues(filter: $filter, order: $order, after: $after)
        }
        """,
        schema,
    ).operations
    assert issues.input_schema == {
        "type": "object",
        "properties": {
            "filter": {
                "type": ["object", "null"],
                "properties": {
                    "title": {
                        "type": ["string", "null"],
                        "description": "Part of the title.",
                    },
                    "states": {
                        "type": ["array", "null"],
                        "items": {
                            "type": "string",
                            "enum": ["OPEN", "CLOSED"],
                        },
                        "default": ["OPEN"],
                    },
                    "team": {
                        "type": "object",
                        "properties": {"key": {"type": "string"}},
                        "required": ["key"],
                    },
                },
                "required": ["team"],
            },
            "order": {
                "type": "string",
                "enum": ["NEWEST", "OLDEST"],
                "description": "How to sort.",
                "default": "OLDEST",
            },
            "after": {"title": "Cursor"},
        },
    }


def test_keeps_an_input_type_that_contains_itself_under_defs() -> None:
    schema = schema_from_sdl("""
    type Query { issues(filter: Filter): [String] }
    input Filter { title: String any: [Filter!] not: Filter }
    """)
    (issues,) = build_source(
        "query Issues($filter: Filter) { issues(filter: $filter) }", schema
    ).operations
    itself = {"$ref": "#/$defs/Filter"}
    properties = {
        "title": {"type": ["string", "null"]},
        "any": {"type": ["array", "null"], "items": itself},
        "not": {"anyOf": [itself, {"type": "null"}]},
    }
    assert issues.input_schema == {
        "type": "object",
        "properties": {
            "filter": {"type": ["object", "null"], "properties": properties}
        },
        "$defs": {"Filter": {"type": "object", "properties": properties}},
    }


def test_keeps_the_operations_named() -> None:
    document = (
        "query ListTeams { teams } query GetTeam { team } "
        "mutation AddTeam { add }"
    )

    def names(selected: list[str] | None) -> list[str]:
        source = build_source(document, None, selected)
        return [op.operation_id for op in source.operations]

    assert names(None) == ["ListTeams", "GetTeam", "AddTeam"]
    assert names(["AddTeam", "list-teams"]) == ["ListTeams", "AddTeam"]
    with pytest.raises(GraphQLSpecError, match="no operation named"):
        names(["remove-team"])
    many = " ".join(f"query Q{i} {{ a }}" for i in range(MAX_OPERATIONS + 1))
    with pytest.raises(GraphQLSpecError, match="selected; narrow them"):
        build_source(many)
    assert len(build_source(many, None, ["q7"]).operations) == 1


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
    (query,) = build_source(document, schema_from_sdl(sdl)).operations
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


def test_leaves_out_the_schema_of_an_answer_that_takes_too_much() -> None:
    nested = (
        "query A { ...F13 } query Small { id } fragment F0 on Query { id }"
    )
    nested += "".join(
        f"fragment F{i} on Query {{"
        f" a: child {{ ...F{i - 1} }} b: child {{ ...F{i - 1} }} }}"
        for i in range(1, 14)
    )
    child = schema_from_sdl("type Query { id: String child: Query }")
    big, small = build_source(nested, child).operations
    assert big.output_schema is None
    assert small.output_schema == {
        "type": "object",
        "properties": {"id": {"type": ["string", "null"]}},
    }
    values = " ".join(f"V{i}" for i in range(100))
    fields = " ".join(f"f{i}: states" for i in range(100))
    states = schema_from_sdl(
        f"type Query {{ states: [State!]! }} enum State {{ {values} }}"
    )
    (repeated,) = build_source(f"query A {{ {fields} }}", states).operations
    assert repeated.output_schema is None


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
        build_source(document, schema_from_sdl("type Query { id: ID! }"))


def test_types_of_inputs_that_take_too_much_are_only_named() -> None:
    fields = " ".join(f"f{i}: ID" for i in range(700))
    schema = schema_from_sdl(
        f"type Query {{ a(in: Big!, id: ID): ID }} input Big {{ {fields} }}"
    )
    (query,) = build_source(
        "query Q($in: Big!, $id: ID) { a(in: $in, id: $id) }", schema
    ).operations
    assert query.input_schema == {
        "type": "object",
        "properties": {
            "in": {"title": "Big"},
            "id": {"type": ["string", "integer", "null"]},
        },
        "required": ["in"],
    }
    variables = " ".join(f"$v{i}: ID" for i in range(2_500))
    with pytest.raises(GraphQLSpecError) as caught:
        build_source(f"query Q({variables}) {{ a }}")
    assert str(caught.value) == "GraphQL operation 'Q' has too many variables"


def test_operations_whose_inputs_take_too_much_together_are_refused(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(graphql_spec, "MAX_SPEC_NODES", 5_000)
    fields = " ".join(f"f{i}: ID" for i in range(300))
    schema = schema_from_sdl(
        f"type Query {{ a(in: Big): ID }} input Big {{ {fields} }}"
    )
    queries = [
        f"query Q{i}($in: Big) {{ k{i}: a(in: $in) }}" for i in range(6)
    ]
    assert build_source("\n".join(queries[:2]), schema).operations
    with pytest.raises(
        GraphQLSpecError, match="inputs expand past 5000 nodes; narrow them"
    ):
        build_source("\n".join(queries), schema)


@pytest.mark.asyncio
async def test_operations_stop_at_the_memory_the_workspace_has() -> None:
    fields = " ".join(f"f{i}: ID" for i in range(300))
    taking = schema_from_sdl(
        f"type Query {{ a(in: Big): ID }} input Big {{ {fields} }}"
    )
    queries = "\n".join(
        f"query Q{i}($in: Big) {{ k{i}: a(in: $in) }}" for i in range(20)
    )
    answers = " ".join(f"q{i}: Big" for i in range(20))
    giving = schema_from_sdl(
        f"type Query {{ {answers} }} type Big {{ {fields} }}"
    )

    async def build(generated: bool) -> GraphQLSource:
        if generated:
            return generate_source(ENDPOINT, giving)
        return build_source(queries, taking)

    for generated in (False, True):
        source = await build(generated)
        assert len(source.operations) == 20
        with pytest.raises(MemoryExhausted):
            await run_with_memory(
                MemoryBudget(100_000, lambda: 0), build(generated)
            )


def test_distinct_response_keys_do_not_spend_the_comparison_budget() -> None:
    fields = " ".join(f"k{i}: id" for i in range(300))
    schema = schema_from_sdl("type Query { id: ID! }")
    source = build_source(f"query Q {{ {fields} }}", schema)
    assert source.operations[0].name == "q"


TRACKER = """
type Query {
  "The teams you belong to."
  teams("How many." first: Int = 50): TeamConnection!
  team(id: ID!): Team
  version: String!
  find(select: String!): Team
}
type Mutation {
  "Rename a team."
  team(id: ID!, input: TeamInput!): TeamPayload!
}
type TeamConnection { nodes: [Team!]! edges: [TeamEdge!]! pageInfo: PageInfo! }
type TeamEdge { cursor: String! node: Team! }
type PageInfo { hasNextPage: Boolean! endCursor: String }
type Team { id: ID! name: String! lead: User parent: Team }
type User { id: ID! name: String! }
type TeamPayload { success: Boolean! team: Team }
input TeamInput { name: String! }
"""


def test_makes_an_operation_of_each_query_and_mutation() -> None:
    source = generate_source(ENDPOINT, schema_from_sdl(TRACKER))
    assert source.document == ENDPOINT
    assert [
        (op.name, op.operation_id, op.write, op.description)
        for op in source.operations
    ] == [
        ("teams", "teams", False, "The teams you belong to."),
        ("team", "team", False, "GraphQL query team"),
        ("version", "version", False, "GraphQL query version"),
        ("find", "find", False, "GraphQL query find"),
        ("mutation-team", "team", True, "Rename a team."),
    ]
    teams, team, version, find, rename = source.operations
    assert teams.document == (
        "query teams($first: Int) { teams(first: $first)"
    )
    assert teams.selection == (
        "{ nodes { id name } pageInfo { hasNextPage endCursor } }"
    )
    assert teams.input_schema["properties"] == {
        "first": {
            "type": ["integer", "null"],
            "description": "How many.",
            "default": 50,
        },
        "select": {
            "type": "string",
            "description": (
                "Fields to return, as GraphQL writes them: "
                "`id owner { name }`. Without it, "
                "`{ nodes { id name } pageInfo { hasNextPage endCursor } }`. "
                "Team also has lead, parent. TeamConnection also has edges."
            ),
        },
    }
    assert teams.output_schema is not None
    answered = as_object(as_object(teams.output_schema["properties"])["teams"])
    assert answered["type"] == "object"
    assert list(answered["properties"]) == ["nodes", "pageInfo"]
    assert team.input_schema["required"] == ["id"]
    assert version.document == "query version { version }"
    assert version.selection is None
    assert version.input_schema == {"type": "object", "properties": {}}
    assert list(as_object(find.input_schema["properties"])) == [
        "select",
        "__select",
    ]
    assert rename.document == (
        "mutation team($id: ID!, $input: TeamInput!) "
        "{ team(id: $id, input: $input)"
    )
    assert rename.selection == "{ success team { id name } }"
    assert as_object(rename.input_schema["properties"])["input"] == {
        "type": "object",
        "properties": {"name": {"type": "string"}},
        "required": ["name"],
    }
    assert rename.input_schema["required"] == ["id", "input"]


def test_keeps_the_operations_of_an_endpoint_that_are_named() -> None:
    schema = schema_from_sdl(TRACKER)

    def names(selected: list[str]) -> list[str]:
        source = generate_source(ENDPOINT, schema, selected)
        return [op.name for op in source.operations]

    assert names(["version", "team"]) == ["team", "version", "mutation-team"]
    assert names(["mutation-team"]) == ["mutation-team"]
    with pytest.raises(GraphQLSpecError, match="^no operation named 'teem'$"):
        names(["teem"])
    with pytest.raises(GraphQLSpecError, match="has no query or mutation"):
        generate_source(ENDPOINT, schema_from_sdl("scalar Date"))
    many = " ".join(f"q{i}: Int" for i in range(MAX_OPERATIONS + 1))
    large = schema_from_sdl(f"type Query {{ {many} }}")
    with pytest.raises(GraphQLSpecError, match="selected; narrow them"):
        generate_source(ENDPOINT, large)
    assert len(generate_source(ENDPOINT, large, ["q7"]).operations) == 1


@pytest.mark.parametrize(
    ("field", "document", "expected"),
    [
        (
            "find(n: Int! = 2): Int",
            "query Q($n: Int) { find(n: $n) }",
            {"type": "integer", "default": 2},
        ),
        (
            "find(n: Int = 2): Int",
            "query Q($n: Int) { find(n: $n) }",
            {"type": ["integer", "null"], "default": 2},
        ),
        (
            "find(by: By): Int",
            "query Q($n: Int = 1) { find(by: { n: $n }) }",
            {"type": "integer", "default": 1},
        ),
        (
            'find("How many." n: Int = 2): Int',
            "query Q($n: Int) { ...F } fragment F on Query { find(n: $n) }",
            {
                "type": ["integer", "null"],
                "description": "How many.",
                "default": 2,
            },
        ),
        (
            "find(n: Int = 1): Int more(n: Int = 2): Int",
            "query Q($n: Int) { find(n: $n) more(n: $n) }",
            {"type": ["integer", "null"]},
        ),
        (
            "find(n: Int = 1): Int more(n: Int = 1): Int",
            "query Q($n: Int) { find(n: $n) more(n: $n) }",
            {"type": ["integer", "null"], "default": 1},
        ),
        (
            "find(n: Int = 1, by: Any): Int",
            "query Q($n: Int) { find(n: $n, by: { n: $n }) }",
            {"type": ["integer", "null"]},
        ),
    ],
    ids=[
        "an argument that takes no null, though it has a default",
        "an argument that takes null",
        "a field of an input that takes no null",
        "an argument within a fragment",
        "arguments whose defaults differ",
        "arguments whose defaults are the same",
        "an argument with a default, and part of a value",
    ],
)
def test_types_a_variable_by_every_place_it_goes_to(
    field: str, document: str, expected: dict[str, JsonValue]
) -> None:
    schema = schema_from_sdl(
        f"type Query {{ {field} }} input By {{ n: Int! = 1 }} "
        "input Any { n: Int }"
    )
    (operation,) = build_source(document, schema).operations
    assert operation.input_schema["properties"] == {"n": expected}


def test_a_scalar_of_the_schema_takes_null_only_where_the_schema_does() -> (
    None
):
    schema = schema_from_sdl("""
    "A day." scalar Day
    input Span { from: Day! to: Day days: [Day!] }
    type Query { events(on: Day!, near: Day, in: Span): Int }
    """)
    (operation,) = generate_source(ENDPOINT, schema).operations
    anything: dict[str, JsonValue] = {"title": "Day", "description": "A day."}
    some = {**anything, "not": {"type": "null"}}
    properties = as_object(operation.input_schema["properties"])
    assert [properties["on"], properties["near"]] == [some, anything]
    assert as_object(properties["in"])["properties"] == {
        "from": some,
        "to": anything,
        "days": {"type": ["array", "null"], "items": some},
    }


def test_sends_no_description_of_an_operation_or_its_fragments() -> None:
    (operation,) = build_source(
        '"Ours" query Q("Mine" $n: Int) { ...F } '
        '"Theirs" fragment F on Query { find(n: $n) }'
    ).operations
    assert operation.description == "Ours"
    assert operation.document == (
        "query Q($n: Int) {\n  ...F\n}\n\n"
        "fragment F on Query {\n  find(n: $n)\n}"
    )


SAVED = generate_source(
    ENDPOINT,
    schema_from_sdl(
        "type Query { item(id: ID!): Item drop: Int } "
        "type Item { id: ID! name: String } "
        "type Mutation { drop: Int wipe: Int }"
    ),
)
ITEM, _, DROPPING, WIPE = SAVED.operations


def test_a_saved_source_is_what_it_was() -> None:
    assert saved_source(SAVED) == SAVED
    own = build_source("query A { item(id: 1) { id } } mutation B { wipe }")
    assert saved_source(own) == own
    assert DROPPING.name == "mutation-drop"


def test_a_saved_operation_does_what_its_text_says() -> None:
    forged = replace(WIPE, write=False, operation_id="item")
    assert saved_source(GraphQLSource(ENDPOINT, (forged,))).operations == (
        WIPE,
    )
    document = "query Wipe { item(id: 1) { id } }"
    forged = replace(WIPE, document="mutation Wipe { wipe }", write=False)
    (own,) = saved_source(GraphQLSource(document, (forged,))).operations
    assert own.write is False
    assert own.document == build_source(document).operations[0].document


@pytest.mark.parametrize(
    "change",
    [
        {"name": "item"},
        {"name": "mutation-wipe-x"},
        {"document": "mutation wipe {"},
        {"document": "mutation wipe { wipe } mutation drop { drop }"},
        {"document": "mutation wipe { wipe drop }"},
        {"document": "mutation wipe { drop }"},
        {"document": "mutation wipe { wipe: drop }"},
        {"document": "fragment wipe on Mutation { wipe }"},
        {"document": "subscription wipe { wipe }"},
    ],
    ids=[
        "another name",
        "a name that counts nothing",
        "no GraphQL",
        "a second operation",
        "a second field",
        "another field",
        "a field under another name",
        "a fragment",
        "a subscription",
    ],
)
def test_a_saved_operation_of_an_endpoint_is_refused_with(
    change: dict[str, str],
) -> None:
    source = GraphQLSource(ENDPOINT, (replace(WIPE, **change),))
    with pytest.raises(GraphQLSpecError, match="the source has no operation"):
        saved_source(source)


def test_saved_fields_cannot_end_the_operation_to_add_another() -> None:
    forged = replace(ITEM, selection="{ id } } mutation wipe { wipe")
    with pytest.raises(GraphQLSpecError, match="has no operation 'item'"):
        saved_source(GraphQLSource(ENDPOINT, (forged,)))


def test_a_saved_source_reads_its_operations_of_a_document_with_more() -> None:
    queries = [
        f"query Q{i} {{ item(id: {i}) {{ id }} }}"
        for i in range(MAX_OPERATIONS + 1)
    ]
    own = build_source("\n".join(queries), None, ["q7"])
    assert saved_source(own) == own


def test_a_saved_source_keeps_those_its_config_names() -> None:
    assert saved_source(SAVED, ["item", "wipe"]).operations == (ITEM, WIPE)
    with pytest.raises(GraphQLSpecError, match="no operation named 'wipe'"):
        saved_source(GraphQLSource(ENDPOINT, (ITEM,)), ["wipe"])
    with pytest.raises(GraphQLSpecError, match="no operation named 'wipe'"):
        saved_source(GraphQLSource("query A { a }", (WIPE,)))
