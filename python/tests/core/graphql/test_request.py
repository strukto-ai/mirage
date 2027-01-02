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

from mirage.core.graphql.request import request_of
from mirage.core.graphql.schema import schema_from_sdl
from mirage.core.graphql.spec import build_source, generate_source
from mirage.core.graphql.types import GraphQLOperation


def first(sdl: str) -> GraphQLOperation:
    """The first operation made of a schema's queries."""
    source = generate_source("https://example.invalid", schema_from_sdl(sdl))
    return source.operations[0]


def test_sends_an_operation_the_host_wrote_as_it_is() -> None:
    document = "query Find($select: Int) { find(a: $select) }"
    (operation,) = build_source(document).operations
    assert request_of(operation, {"select": 1}) == (
        operation.document,
        {"select": 1},
    )


def test_asks_for_the_fields_its_select_input_names() -> None:
    team = first(
        "type Query { team(id: ID!): Team } type Team { id: ID! lead: Team }"
    )
    start = "query team($id: ID!) { team(id: $id)"
    for arguments in ({"id": "a"}, {"id": "a", "select": None}):
        assert request_of(team, arguments) == (
            f"{start} {{ id }} }}",
            {"id": "a"},
        )
    document, variables = request_of(
        team, {"id": "a", "select": "lead { id }"}
    )
    assert re.sub(r"\s+", " ", document) == f"{start} {{ lead {{ id }} }} }}"
    assert variables == {"id": "a"}
    with pytest.raises(ValueError) as error:
        request_of(team, {"id": "a", "select": "lead {"})
    assert (
        str(error.value) == "select: Syntax Error: Expected Name, found '}'."
    )


def test_keeps_an_argument_named_select_apart() -> None:
    find = first(
        "type Query { find(select: String): Team } "
        "type Team { id: ID! name: Int }"
    )
    document, variables = request_of(find, {"select": "a", "__select": "name"})
    assert re.sub(r"\s+", " ", document) == (
        "query find($select: String) { find(select: $select) { name } }"
    )
    assert variables == {"select": "a"}
