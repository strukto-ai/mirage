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

from mirage.core.graphql.generate import generated
from mirage.core.graphql.schema import schema_from_sdl


def asked(types: str, field: str = "item: Item") -> str | None:
    """The fields a generated operation asks for a schema's first query."""
    schema = schema_from_sdl(f"type Query {{ {field} }} {types}")
    return generated(schema)[0].selection


def test_takes_the_arguments_of_its_field_as_variables() -> None:
    item, every = generated(
        schema_from_sdl("""
        type Query {
          item(id: ID!, size: Int! = 5, tags: [String!]! = [], note: String = "a"): Int
          all: Int
        }
        """)
    )
    assert (item.kind, item.name, item.selection) == ("query", "item", None)
    assert item.document == (
        "query item($id: ID!, $size: Int, $tags: [String!], $note: String) "
        "{ item(id: $id, size: $size, tags: $tags, note: $note)"
    )
    assert every.document == "query all { all"


@pytest.mark.parametrize(
    "types",
    [
        "type Item { id: ID! kind: Kind owner: Item } enum Kind { A B }",
        'type Item { id: ID! kind: Int old: Int @deprecated(reason: "x") }',
        "type Item { id: ID! kind: Int size(unit: String!): Int }",
    ],
    ids=["its own scalars and enums", "no retired field", "no argument"],
)
def test_asks_a_type_for(types: str) -> None:
    assert asked(types) == "{ id kind }"


def test_looks_through_a_type_with_no_id_to_what_it_holds() -> None:
    connection = """
    type Items { edges: [Edge] nodes: [Item] total: Int page: Page }
    type Edge { cursor: String node: Item }
    type Page { next: String }
    type Item { id: ID! name: String owner: Owner }
    type Owner { id: ID! }
    """
    assert (
        asked(connection, "items: Items")
        == "{ nodes { id name } total page { next } }"
    )
    assert (
        asked(connection.replace("nodes: [Item]", ""), "items: Items")
        == "{ edges { cursor node { id name } } total page { next } }"
    )


def test_stops_where_types_with_no_id_hold_each_other() -> None:
    assert (
        asked(
            "type Item { a: Int next: Next } type Next { b: Int back: Item }"
        )
        == "{ a next { b } }"
    )
    deep = " ".join(
        f"type T{i} {{ v{i}: Int next: T{i + 1} }}" for i in range(7)
    )
    assert (
        asked(f"{deep} type T7 {{ v7: Int }}", "item: T0")
        == "{ v0 next { v1 next { v2 next { v3 next { v4 } } } } }"
    )
    retired = 'type Item { id: ID @deprecated(reason: "x") in: Inner }'
    assert asked(f"{retired} type Inner {{ id: ID }}") == "{ in { id } }"
    assert asked("type Item { a(x: Int!): Int }") == "{ __typename }"


def test_asks_each_member_of_a_union_for_what_all_of_them_have() -> None:
    union = """
    union Item = Issue | Pull
    type Issue { id: ID! title: String! state: IssueState number: Int }
    type Pull { id: ID! title: String! state: PullState number: String }
    enum IssueState { OPEN } enum PullState { MERGED }
    """
    assert (
        asked(union)
        == "{ __typename ... on Issue { id title } ... on Pull { id title } }"
    )
    assert (
        asked("union Item = A | B type A { a: Int } type B { b: Int }")
        == "{ __typename }"
    )


def test_says_what_else_each_type_it_asks_offers() -> None:
    (one,) = generated(
        schema_from_sdl("""
        type Query { items: Items }
        type Items { nodes: [Item] edges: [Edge] }
        type Edge { node: Item }
        type Item { id: ID! owner: Owner parent: Item }
        type Owner { id: ID! }
        """)
    )
    assert list(one.further.items()) == [
        ("Item", ("owner", "parent")),
        ("Items", ("edges",)),
    ]


def test_leaves_subscriptions_out() -> None:
    schema = schema_from_sdl(
        "type Query { a: Int } type Mutation { b: Int } "
        "type Subscription { c: Int }"
    )
    assert [(one.kind, one.name) for one in generated(schema)] == [
        ("query", "a"),
        ("mutation", "b"),
    ]
