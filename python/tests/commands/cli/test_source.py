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

from mirage.commands.cli.source import command_clash, json_leaf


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
