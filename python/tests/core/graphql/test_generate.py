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

import pytest

from mirage.core.graphql.constants import (
    MAX_SELECTION_FIELDS,
    MAX_SELECTION_LOOKS,
)
from mirage.core.graphql.generate import Generated, generated, root_fields
from mirage.core.graphql.schema import schema_from_sdl
from mirage.core.openapi.constants import NODE_CHARS


def every(sdl: str) -> list[Generated]:
    """The operations of a schema."""
    return [generated(root) for root in root_fields(schema_from_sdl(sdl))]


def asked(types: str, field: str = "item: Item") -> str | None:
    """The fields a generated operation asks for a schema's first query."""
    return every(f"type Query {{ {field} }} {types}")[0].selection


def test_takes_the_arguments_of_its_field_as_variables() -> None:
    item, bare = every("""
    type Query {
      item(id: ID!, size: Int! = 5, tags: [String!]! = [], note: String = "a"): Int
      bare: Int
    }
    """)
    assert item.selection is None
    assert item.document == (
        "query item($id: ID!, $size: Int, $tags: [String!], $note: String) "
        "{ item(id: $id, size: $size, tags: $tags, note: $note)"
    )
    assert bare.document == "query bare { bare"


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
    (one,) = every("""
    type Query { items: Items }
    type Items { nodes: [Item] edges: [Edge] }
    type Edge { node: Item }
    type Item { id: ID! owner: Owner parent: Item }
    type Owner { id: ID! }
    """)
    assert list(one.further.items()) == [
        ("Item", ("owner", "parent")),
        ("Items", ("edges",)),
    ]


def test_asks_for_so_many_fields_at_most() -> None:
    def fields(kind: str) -> str:
        return " ".join(f"f{i}: {kind}" for i in range(20))

    wide = " ".join(f"type T{i} {{ {fields(f'T{i + 1}')} }}" for i in range(4))
    (one,) = every(
        f"type Query {{ item: T0 }} {wide} type T4 {{ {fields('Int')} }}"
    )
    asking = re.findall(r"\bf\d+\b", one.selection or "")
    assert len(asking) == MAX_SELECTION_FIELDS
    assert one.further["T0"] == tuple(f"f{i}" for i in range(1, 20))

    members = [f"M{i}" for i in range(MAX_SELECTION_FIELDS + 1)]
    types = " ".join(f"type {name} {{ id: ID! }}" for name in members)
    union = f"union Item = {' | '.join(members)} {types}"
    assert asked(union) == "{ __typename }"


def test_asks_for_no_more_where_types_hold_nothing_but_each_other() -> None:
    types = " ".join(
        f"type T{i} {{ "
        + " ".join(f"f{j}: T{(i + j + 1) % 20}" for j in range(12))
        + " }"
        for i in range(20)
    )
    asking = re.findall(r"\bf\d+\b", asked(types, "item: T0") or "")
    assert len(asking) == MAX_SELECTION_FIELDS


def test_counts_a_long_name_as_many() -> None:
    name = "n" * (MAX_SELECTION_FIELDS // 2 * NODE_CHARS)
    held = " ".join(f"h{i}: Held" for i in range(20))
    (one,) = every(
        f"type Query {{ item: Item }} type Item {{ {held} }} "
        f"type Held {{ {name}: Int }}"
    )
    assert (one.selection or "").count(name) == 1
    assert one.further["Held"] == (name,)

    types = " ".join(f"type {one} {{ a: Int }}" for one in ("A", "B", name))
    unions = f"type Item {{ u: Any v: Any }} union Any = A | B | {name}"
    assert (asked(f"{unions} {types}") or "").count(name) == 1


@pytest.mark.parametrize(
    "before",
    [
        " ".join(f"f{i}: Item" for i in range(MAX_SELECTION_LOOKS)),
        f"f({' '.join(f'a{i}: Int' for i in range(MAX_SELECTION_LOOKS))}): Item",
    ],
    ids=["fields", "arguments"],
)
def test_goes_over_so_much_of_a_type_at_most(before: str) -> None:
    assert asked(f"type Item {{ {before} last: Int }}") == "{ __typename }"


def test_goes_over_so_many_members_of_unions_at_most() -> None:
    members = " ".join(f"type M{i} {{ m{i}: Int }}" for i in range(150))
    union = f"union Any = {' | '.join(f'M{i}' for i in range(150))} {members}"

    def item(unions: int) -> str:
        fields = " ".join(f"u{i}: Any" for i in range(unions))
        return (
            asked(
                f"type Item {{ {fields} last: Last }} {union} "
                "type Last { a: Int }"
            )
            or ""
        )

    assert item(20).endswith(" last { a } }")
    assert item(40).endswith(" last { __typename } }")


def test_leaves_subscriptions_out() -> None:
    schema = schema_from_sdl(
        "type Query { a: Int } type Mutation { b: Int } "
        "type Subscription { c: Int }"
    )
    assert [(one.kind, one.name) for one in root_fields(schema)] == [
        ("query", "a"),
        ("mutation", "b"),
    ]
