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

from typing import Any

import pytest

from mirage.core.openapi.constants import MAX_SCHEMA_DEPTH
from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.pointer import decoded_pointer, pointer, resolved

DOCUMENT: dict[str, Any] = {
    "components": {
        "Pet": {"type": "object"},
        "a/b~c": {"type": "string"},
        "Größe": {"type": "integer"},
        "Alias": {"$ref": "#/components/Pet", "title": "A pet"},
        "First": {"$ref": "#/components/Second"},
        "Second": {"$ref": "#/components/First"},
        "Name": "pet",
    },
    "list": [{"type": "number"}, {"type": "boolean"}],
}


@pytest.mark.parametrize(
    "ref, expected",
    [
        ("#/components/Pet", {"type": "object"}),
        ("#/components/a~1b~0c", {"type": "string"}),
        ("#/components/Gr%C3%B6%C3%9Fe", {"type": "integer"}),
        ("#/list/1", {"type": "boolean"}),
    ],
)
def test_finds_what_a_reference_points_at(
    ref: str, expected: dict[str, str]
) -> None:
    assert pointer(DOCUMENT, ref) == expected


@pytest.mark.parametrize(
    "ref, message",
    [
        ("#/components/Gone", "'#/components/Gone' points at nothing"),
        ("#/list/2", "'#/list/2' points at nothing"),
        ("#/list/01", "'#/list/01' points at nothing"),
        ("#/list/-1", "'#/list/-1' points at nothing"),
        ("other.yaml#/Pet", "only local $ref is supported: 'other.yaml#/Pet'"),
        (5, "only local $ref is supported: ''"),
    ],
)
def test_says_why_a_reference_cannot_be_followed(
    ref: str | int, message: str
) -> None:
    with pytest.raises(OpenAPISpecError) as error:
        pointer(DOCUMENT, ref)
    assert message in str(error.value)


def test_keeps_a_pointer_that_is_not_percent_encoded_as_written() -> None:
    assert decoded_pointer("a%20b") == "a b"
    assert decoded_pointer("100%") == "100%"
    assert decoded_pointer("%FF") == "%FF"


def test_follows_a_chain_of_references_keeping_the_keys_beside_each() -> None:
    plain = {"type": "object", "x": {"$ref": "#/components/Pet"}}
    assert resolved(DOCUMENT, plain) is plain
    assert resolved(
        DOCUMENT, {"$ref": "#/components/Alias", "description": "Mine."}
    ) == {"type": "object", "title": "A pet", "description": "Mine."}


@pytest.mark.parametrize(
    "node, message",
    [
        (
            {"$ref": "#/components/First"},
            "$ref '#/components/First' refers back to itself",
        ),
        (
            {"$ref": "#/components/Name"},
            "$ref '#/components/Name' is not a mapping",
        ),
        (None, "not a mapping"),
    ],
)
def test_refuses_a_reference_that_ends_at_no_mapping(
    node: dict[str, str] | None, message: str
) -> None:
    with pytest.raises(OpenAPISpecError) as error:
        resolved(DOCUMENT, node)
    assert str(error.value) == message


def test_follows_so_many_references_and_no_more() -> None:
    chain = [{"$ref": f"#/chain/{i + 1}"} for i in range(300)]
    document = {"chain": [*chain, {"type": "string"}]}
    first = 300 - MAX_SCHEMA_DEPTH
    assert resolved(document, {"$ref": f"#/chain/{first + 1}"}) == {
        "type": "string"
    }
    with pytest.raises(OpenAPISpecError) as error:
        resolved(document, {"$ref": f"#/chain/{first}"})
    assert str(error.value) == (
        "$ref '#/chain/44' goes through more than 256 others"
    )
