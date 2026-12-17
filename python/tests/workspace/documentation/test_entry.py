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

from mirage.commands.cli.source import flag_leaf
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.workspace.documentation.entry import entry_node

QUERY = {
    "type": "object",
    "properties": {
        "database_id": {"type": "string", "description": "The database ID."},
        "filter_properties": {
            "type": "array",
            "items": {"type": "string"},
            "description": "A list of page property value IDs associated "
            "with the database.",
        },
        "sorts": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "property": {"type": "string"},
                    "direction": {"enum": ["ascending", "descending"]},
                },
            },
        },
        "filter": {
            "type": "object",
            "description": "When supplied, limits which pages are returned.",
        },
        "page_size": {"type": "integer", "default": 100},
        "archived": {"type": "boolean"},
    },
    "required": ["database_id"],
}


def leaf(*arguments: Argument, **fields) -> CommandSpec:
    return CommandSpec(
        name="tool",
        subcommands=(CommandSpec(name="run", arguments=arguments, **fields),),
    )


@pytest.mark.parametrize(
    "spec",
    [
        CommandSpec(
            name="tool",
            arguments=(Argument("--token"),),
            subcommands=(CommandSpec(name="run"),),
        ),
        leaf(Argument("-v", action="count")),
        leaf(Argument("--token", env="TOKEN")),
        leaf(Argument("-n", numeric_shorthand=True)),
        leaf(Argument("-k", short_value=False)),
        leaf(Argument("--color", nargs="?", attached_only=True)),
        leaf(Argument("--pair", nargs=2)),
        leaf(Argument("FILE", nargs="+")),
        leaf(Argument("FILE", provided_by=("--file",))),
        leaf(Argument("--x", nargs="?")),
        leaf(Argument("--x"), Argument("FILE", nargs="*", text_when=("--x",))),
        leaf(old_option_style=True),
        leaf(Argument("-C", type="path"), operand_base="-C"),
        leaf(ignore_tokens=frozenset({"--"})),
        leaf(Argument("--mode", choices=("a|b", "c"))),
        leaf(Argument("MODE", nargs="?", choices=("a b", "c"))),
        leaf(Argument("MODE", choices=("",))),
    ],
)
def test_a_node_one_line_cannot_state_exactly_is_no_entry_node(spec):
    assert not entry_node(spec)


def test_a_flag_mode_tree_is_an_entry_node():
    spec, _ = flag_leaf("query", "", QUERY)
    assert entry_node(CommandSpec(name="notion", subcommands=(spec,)))
