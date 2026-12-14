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

from mirage.commands.cli.functions.errors import FunctionsError
from mirage.commands.cli.functions.scan import (
    header_colon,
    scan,
    schema_of,
)

SOURCE = '''RATES = {"standard": 5, "express": 15}


def quote(weight: float, service: str = "standard") -> dict:
    """Price a shipment.

    A second paragraph.

    Args:
        weight: Kilograms.
        service (str): standard or express,
            whichever the sender picked.

    Returns:
        dict: the price.
    """
    return {"service": service, "price": weight * RATES[service]}


async def cheapest(
    weights: list[float],
    *,
    note: str = "a=b, (c)",
    limit: "int | None" = None,
) -> str:
    """Name the cheapest of several shipments."""

    def inner(x):
        return x

    return "none"


def bare(thing, flags: dict[str, bool] = {}, tags: Optional[list[str]] = None):
    """Hold a thing."""
    return thing


def _private(x: int):
    return x


class Holder:
    def method(self, y: int):
        return y
'''


def test_each_public_top_level_function_is_read_with_its_signature():
    quote, cheapest, bare = scan(SOURCE)
    assert (quote.name, quote.awaits) == ("quote", False)
    assert quote.description == "Price a shipment.\n\nA second paragraph."
    assert quote.input_schema == {
        "type": "object",
        "properties": {
            "weight": {"type": "number", "description": "Kilograms."},
            "service": {
                "type": "string",
                "description": "standard or express, whichever the sender picked.",
            },
        },
        "required": ["weight"],
    }
    assert (cheapest.name, cheapest.awaits) == ("cheapest", True)
    assert cheapest.description == "Name the cheapest of several shipments."
    assert cheapest.input_schema == {
        "type": "object",
        "properties": {
            "weights": {"type": "array", "items": {"type": "number"}},
            "note": {"type": "string"},
            "limit": {},
        },
        "required": ["weights"],
    }
    assert (bare.name, bare.description) == ("bare", "Hold a thing.")
    assert bare.input_schema == {
        "type": "object",
        "properties": {
            "thing": {},
            "flags": {"type": "object"},
            "tags": {"type": "array", "items": {"type": "string"}},
        },
        "required": ["thing"],
    }


@pytest.mark.parametrize(
    "annotation,schema",
    [
        ("str", {"type": "string"}),
        ("int", {"type": "integer"}),
        ("float", {"type": "number"}),
        ("bool", {"type": "boolean"}),
        ("list", {"type": "array"}),
        ("list[int]", {"type": "array", "items": {"type": "integer"}}),
        (
            "List[ list[str] ]",
            {
                "type": "array",
                "items": {"type": "array", "items": {"type": "string"}},
            },
        ),
        ("dict", {"type": "object"}),
        ("Dict[str, int]", {"type": "object"}),
        ("str | None", {"type": "string"}),
        ("None | int", {"type": "integer"}),
        ("Optional[bool]", {"type": "boolean"}),
        ("int | str", {}),
        ("Decimal", {}),
        ("", {}),
    ],
)
def test_an_annotation_states_the_json_type_it_names(annotation, schema):
    assert schema_of(annotation) == schema


@pytest.mark.parametrize(
    "source,reason",
    [
        ("x = 1\n", "the file defines no functions"),
        ("def _only():\n    pass\n", "the file defines no functions"),
        (
            'def a():\n    """A."""\n\ndef a(x):\n    """A."""\n',
            "function 'a' is defined twice",
        ),
        (
            'def a(x, *rest):\n    """A."""\n',
            "function 'a': takes named arguments only, not *rest",
        ),
        (
            'def a(**named):\n    """A."""\n',
            "function 'a': takes named arguments only, not **named",
        ),
        ("def a(x\n", "function 'a': its header never closes"),
        ("def a(x='oops):\n", "function 'a': its header never closes"),
        (
            "def a(x):\n    return x\n",
            "function 'a' has no docstring: its first line is the "
            "description an agent reads",
        ),
        (
            'def a(_x):\n    """A."""\n',
            "function 'a': parameter '_x' starts with '_'",
        ),
        (
            'def a(x, /, y):\n    """A."""\n',
            "function 'a': takes named arguments only, not positional-only "
            "ones",
        ),
        (
            'def a(x):\n    """A.\n\n    Args:\n        y: gone.\n    """\n',
            "function 'a': its docstring describes 'y', which it does not "
            "take",
        ),
    ],
)
def test_a_file_no_cli_can_be_made_from_is_refused(source, reason):
    with pytest.raises(FunctionsError) as refused:
        scan(source)
    assert str(refused.value) == reason


def test_a_comment_in_a_header_and_a_def_in_a_string_are_not_code():
    source = (
        '"""Tools.\n'
        "\n"
        "def phantom(x: int):\n"
        '"""\n'
        "\n"
        "\n"
        "def lookup(\n"
        "    key: str,  # the user's key, (a 'quoted' word\n"
        '    phantom: str = "#",\n'
        ") -> str:  # it's done\n"
        '    """Look a key up."""\n'
        "    return key\n"
        "\n"
        "\n"
        "def phantom(x: int) -> int:\n"
        '    """The real one."""\n'
        "    return x\n"
    )
    lookup, phantom = scan(source)
    assert lookup.input_schema == {
        "type": "object",
        "properties": {
            "key": {"type": "string"},
            "phantom": {"type": "string"},
        },
        "required": ["key"],
    }
    assert (phantom.name, phantom.description) == ("phantom", "The real one.")


def test_a_colon_inside_a_return_annotation_does_not_end_the_header():
    source = (
        "from typing import Annotated\n"
        "\n"
        "\n"
        'def f() -> Annotated[str, {"x": 1}]:\n'
        '    """F."""\n'
        '    return "ok"\n'
    )
    (found,) = scan(source)
    assert (found.name, found.description) == ("f", "F.")
    assert header_colon("x) -> dict[str, int]: y", 2) == 20
    assert header_colon("x) -> int", 2) == -1
