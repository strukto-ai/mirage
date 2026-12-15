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

from mirage.commands.cli.source import (
    command_clash,
    flag_leaf,
    json_leaf,
    takes_flags,
)
from mirage.commands.cli.types import FlagInput


def test_json_leaf_puts_the_rest_and_the_schema_in_the_epilog():
    spec = json_leaf(
        "add-item", "Add an item.\nMore text.", {"type": "object"}, "args"
    )
    assert spec.name == "add-item"
    assert spec.description == "Add an item."
    assert spec.epilog == (
        'More text.\n\nJSON arguments (schema):\n{"type":"object"}'
    )
    assert [(a.names, a.nargs, a.help) for a in spec.arguments] == [
        (("JSON",), "?", "args")
    ]


def test_json_leaf_of_one_line_starts_at_the_schema():
    assert json_leaf("x", "One line.", {}, "h").epilog == (
        "JSON arguments (schema):\n{}"
    )


def test_json_leaf_cuts_a_schema_past_its_limit():
    schema = {"a": "y" * 50}
    text = '{"a":"' + "y" * 50 + '"}'
    epilog = json_leaf("x", "d", schema, "h", limit=20).epilog
    assert epilog == (
        f"JSON arguments (schema, cut at 20 of {len(text)} characters):\n"
        + text[:20]
    )


def test_command_clash_names_an_option_lookalike():
    assert command_clash([("-x", "-x")], "tool") == (
        "tool '-x' would become the option '-x'"
    )


def test_command_clash_names_two_that_become_one():
    assert command_clash([("a_b", "a-b"), ("a-b", "a-b")], "operation") == (
        "operations 'a_b' and 'a-b' both become 'a-b'"
    )


def test_command_clash_passes_distinct_names():
    assert command_clash([("a", "a"), ("b", "b")], "tool") is None


SCHEMA = {
    "type": "object",
    "required": ["pull_number", "draft"],
    "properties": {
        "pull_number": {
            "type": "integer",
            "description": "The number.\nMore.",
        },
        "ratio": {"type": ["number", "null"], "default": 0.5},
        "state": {
            "type": ["string", "null"],
            "enum": ["open", "closed", None],
        },
        "kind": {
            "anyOf": [
                {"type": "string", "enum": ["a", "b", "c"]},
                {"type": "null"},
            ],
            "enum": ["a", "b", "z", None],
        },
        "title": {"anyOf": [{"type": "string"}, {"type": "null"}]},
        "labels": {"type": "array", "items": {"type": "string"}},
        "draft": {"type": "boolean"},
        "meta": {"type": "object"},
        "either": {"oneOf": [{"type": "string"}, {"type": "integer"}]},
        "rows": {"type": "array", "items": {"type": "object"}},
    },
}


def test_flag_leaf_makes_one_option_per_property():
    spec, inputs = flag_leaf("pulls-update", "Update.", SCHEMA)
    shapes = [
        (a.names, a.type, a.action, a.choices, a.required, a.metavar)
        for a in spec.arguments
    ]
    assert shapes == [
        (("--pull-number",), "int", "store", (), True, None),
        (("--ratio",), "float", "store", (), False, None),
        (("--state",), "str", "store", ("open", "closed"), False, None),
        (("--kind",), "str", "store", ("a", "b"), False, None),
        (("--title",), "str", "store", (), False, None),
        (("--labels",), "str", "append", (), False, None),
        (("--no-labels",), "str", "store_true", (), False, None),
        (("--draft",), "str", "store_true", (), False, None),
        (("--no-draft",), "str", "store_true", (), False, None),
        (("--meta",), "str", "store", (), False, "JSON"),
        (("--either",), "str", "store", (), False, "JSON"),
        (("--rows",), "str", "store", (), False, "JSON"),
    ]
    assert inputs == (
        FlagInput("--pull-number", "pull_number", "int"),
        FlagInput("--ratio", "ratio", "float"),
        FlagInput("--state", "state", "str"),
        FlagInput("--kind", "kind", "str"),
        FlagInput("--title", "title", "str"),
        FlagInput(
            "--labels", "labels", "str", many=True, negation="--no-labels"
        ),
        FlagInput(
            "--draft", "draft", "bool", negation="--no-draft", required=True
        ),
        FlagInput("--meta", "meta", "json"),
        FlagInput("--either", "either", "json"),
        FlagInput("--rows", "rows", "json"),
    )
    assert spec.allow_abbrev is False
    helps = {a.names[0]: a.help for a in spec.arguments}
    assert helps["--pull-number"] == "The number."
    assert helps["--ratio"] == "(default: 0.5)"
    assert helps["--draft"] == "(required: --draft or --no-draft)"
    assert helps["--no-draft"] == "set --draft to false"


def test_flag_leaf_shows_only_the_json_options_schema():
    epilog = flag_leaf("x", "One.\nTwo.", SCHEMA)[0].epilog
    assert epilog == (
        "Two.\n\nJSON options (schema):\n"
        '{"--meta":{"type":"object"},"--either":{"oneOf":[{"type":"string"},'
        '{"type":"integer"}]},"--rows":{"type":"array","items":{"type":"object"}}}'
    )
    plain = flag_leaf("x", "One.", {"properties": {"a": {"type": "string"}}})[
        0
    ]
    assert plain.epilog is None


def test_flag_leaf_repeats_a_scalar_that_may_also_come_as_a_list():
    spec, inputs = flag_leaf(
        "search",
        "Search.",
        {
            "properties": {
                "query": {
                    "anyOf": [
                        {"type": "string"},
                        {"type": "array", "items": {"type": "string"}},
                    ],
                    "description": "One query or several.",
                },
                "ids": {
                    "oneOf": [
                        {"type": "array", "items": {"type": "integer"}},
                        {"type": "integer"},
                        {"type": "null"},
                    ]
                },
                "mixed": {
                    "anyOf": [
                        {"type": "string"},
                        {"type": "array", "items": {"type": "integer"}},
                    ]
                },
                "on": {
                    "anyOf": [
                        {"type": "boolean"},
                        {"type": "array", "items": {"type": "boolean"}},
                    ]
                },
            },
            "required": ["query"],
        },
    )
    shapes = [
        (a.names, a.type, a.action, a.required, a.metavar, a.help)
        for a in spec.arguments
    ]
    assert shapes == [
        (
            ("--query",),
            "str",
            "append",
            False,
            None,
            "One query or several. (required: --query or --no-query)",
        ),
        (
            ("--no-query",),
            "str",
            "store_true",
            False,
            None,
            "set --query to an empty list",
        ),
        (("--ids",), "int", "append", False, None, None),
        (
            ("--no-ids",),
            "str",
            "store_true",
            False,
            None,
            "set --ids to an empty list",
        ),
        (("--mixed",), "str", "store", False, "JSON", None),
        (("--on",), "str", "store", False, "JSON", None),
    ]
    assert inputs == (
        FlagInput(
            "--query",
            "query",
            "str",
            many=True,
            bare_when_one=True,
            negation="--no-query",
            required=True,
        ),
        FlagInput(
            "--ids",
            "ids",
            "int",
            many=True,
            bare_when_one=True,
            negation="--no-ids",
        ),
        FlagInput("--mixed", "mixed", "json"),
        FlagInput("--on", "on", "json"),
    )


def test_flag_leaf_names_a_clashing_property_as_the_schema_does():
    spec, inputs = flag_leaf(
        "x",
        "X.",
        {
            "properties": {
                "linodeId": {"type": "string"},
                "linode_id": {"type": "string"},
                "statementID": {"type": "string"},
                "no_draft": {"type": "string"},
                "draft": {"type": "boolean"},
            },
            "required": ["draft"],
        },
    )
    assert [a.names[0] for a in spec.arguments] == [
        "--linodeId",
        "--linode_id",
        "--statement-id",
        "--no-draft",
        "--draft",
    ]
    draft = spec.arguments[-1]
    assert (draft.action, draft.choices, draft.required) == (
        "store",
        ("true", "false"),
        True,
    )
    assert inputs[-1] == FlagInput("--draft", "draft", "bool")


@pytest.mark.parametrize(
    "schema, flat",
    [
        ({"type": "object", "properties": {"q": {"type": "string"}}}, True),
        ({"allOf": [{"properties": {"q": {"type": "string"}}}]}, False),
        ({"oneOf": [{"type": "object"}]}, False),
        ({"$ref": "#/$defs/Args"}, False),
        ({"type": "object"}, True),
        ({"additionalProperties": {"type": "string"}}, False),
        ({"additionalProperties": True}, False),
        ({"patternProperties": {"^x": {}}}, False),
        (
            {"properties": {}, "additionalProperties": {"type": "string"}},
            False,
        ),
        (
            {
                "properties": {"q": {"type": "string"}},
                "additionalProperties": True,
            },
            True,
        ),
    ],
)
def test_takes_flags_only_for_root_properties(schema, flat: bool):
    assert takes_flags(schema) is flat


@pytest.mark.parametrize(
    "keys", [[""], ["help"], ["a=b", "a_b"], ["a-b", "a_b"]]
)
def test_flag_leaf_refuses_a_property_with_no_option_name(keys: list[str]):
    with pytest.raises(ValueError, match="has no option name of its own"):
        flag_leaf(
            "x",
            "X.",
            {"properties": {key: {"type": "string"} for key in keys}},
        )
