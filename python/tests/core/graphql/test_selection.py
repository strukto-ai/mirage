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
from graphql.error import GraphQLError

from mirage.core.graphql.selection import selection_text


@pytest.mark.parametrize(
    "text, expected",
    [
        ("id name", "{ id name }"),
        (" { id, name } ", "{ id name }"),
        ("id owner { name }", "{ id owner { name } }"),
        ("{ id owner { name } }", "{ id owner { name } }"),
        (
            'items: nodes(first: 2, after: "}") { id }',
            '{ items: nodes(first: 2, after: "}") { id } }',
        ),
        ("... on User { id }", "{ ... on User { id } }"),
        ("id # the number\nname", "{ id name }"),
    ],
)
def test_reads_text_as_fields(text: str, expected: str) -> None:
    assert re.sub(r"\s+", " ", selection_text(text)) == expected


@pytest.mark.parametrize(
    "text, message",
    [
        ("", "Syntax Error: Expected Name, found '}'."),
        ("{}", "Syntax Error: Expected Name, found '}'."),
        ("id }", "Syntax Error: Unexpected '}'."),
        ("id } remove(id: 1) { id", "not one list of fields"),
        ("id } } mutation { remove { id", "not one list of fields"),
        ("id } } query Other { a { id", "not one list of fields"),
    ],
)
def test_refuses_what_is_no_list_of_fields(text: str, message: str) -> None:
    with pytest.raises((GraphQLError, ValueError)) as error:
        selection_text(text)
    assert getattr(error.value, "message", str(error.value)) == message
