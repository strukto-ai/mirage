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

from unittest.mock import AsyncMock

import pytest

from mirage.commands.cli.source import flag_leaf, json_leaf
from mirage.commands.cli.specs import BUILTIN_CLI_SPECS, cli_spec_for
from mirage.commands.cli.types import CLI, CLIHandler, ScriptSource
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.workspace.documentation.entry import (
    entry_of,
    expressible,
    keys_of,
    leaves,
    note_of,
)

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


def test_a_flag_leaf_is_one_complete_line_with_its_notes_and_keys():
    spec, _ = flag_leaf("query", "Query a database.\nMore text.", QUERY)
    assert entry_of(("notion", "query"), spec) == (
        "notion query --database-id str "
        "[--filter-properties str (repeat: --filter-properties a "
        "--filter-properties b)] [--no-filter-properties] [--sorts json] "
        "[--filter json] [--page-size int=100] [--[no-]archived]\n"
        "  Query a database. --filter-properties: A list of page property "
        "value IDs associated with the database. --no-filter-properties: "
        "set --filter-properties to an empty list. --filter: When supplied, "
        "limits which pages are returned.\n"
        "  --sorts [{property, direction: ascending|descending}] · "
        "--filter any JSON object"
    )


def test_an_entry_gives_each_value_its_type_and_only_a_real_default():
    schema = {
        "type": "object",
        "properties": {
            "order": {"type": "string", "enum": ["asc", "desc"]},
            "ratio": {"type": "number"},
            "q": {"type": "string", "default": None},
            "tags": {
                "type": "array",
                "items": {"type": "string"},
                "default": [],
            },
            "n": {"type": "integer", "default": 5},
            "body": {
                "anyOf": [
                    {"type": "object", "properties": {"a": {}}},
                    {"type": "null"},
                ]
            },
        },
    }
    spec, _ = flag_leaf("run", "", schema)
    assert entry_of(("tool", "run"), spec) == (
        "tool run [--order asc|desc] [--ratio num] [--q str] "
        "[--tags str (repeat: --tags a --tags b)] [--no-tags] [--n int=5] "
        "[--body json]\n"
        "  --no-tags: set --tags to an empty list.\n"
        "  --body {a}"
    )


def test_a_required_list_or_boolean_shows_its_two_spellings_as_one_choice():
    schema = {
        "type": "object",
        "properties": {
            "labels": {"type": "array", "items": {"type": "string"}},
            "urgent": {"type": "boolean"},
        },
        "required": ["labels", "urgent"],
    }
    spec, _ = flag_leaf("tag", "", schema)
    assert entry_of(("tool", "tag"), spec) == (
        "tool tag (--labels str (repeat: --labels a --labels b) | "
        "--no-labels) --[no-]urgent\n"
        "  --no-labels: set --labels to an empty list."
    )


def test_a_number_with_choices_shows_its_choices():
    spec = CommandSpec(
        name="run",
        arguments=(Argument("--level", type="int", choices=("1", "2")),),
    )
    assert entry_of(("tool", "run"), spec) == "tool run [--level 1|2]"


def test_a_required_boolean_has_no_brackets():
    schema = {
        "type": "object",
        "properties": {"force": {"type": "boolean"}},
        "required": ["force"],
    }
    spec, _ = flag_leaf("push", "", schema)
    assert entry_of(("git", "push"), spec) == "git push --[no-]force"


def test_a_json_mode_leaf_names_its_argument_keys():
    schema = {"type": "object", "properties": {"q": {}, "n": {}}}
    spec = json_leaf(
        "search", "Search.", schema, "the arguments as one object"
    )
    assert entry_of(("tool", "search"), spec) == (
        "tool search [JSON]\n"
        "  Search. JSON: the arguments as one object.\n"
        "  JSON {q, n}"
    )


def test_a_schema_cut_short_gives_no_keys():
    spec, _ = flag_leaf("query", "", QUERY, limit=10)
    assert "--sorts json" in entry_of(("notion", "query"), spec)
    assert "\n  --sorts" not in entry_of(("notion", "query"), spec)


def test_json_option_usage_survives_incomplete_or_non_mapping_schemas():
    for body in ("{", "[]"):
        spec = CommandSpec(
            name="query",
            arguments=(Argument("--filter", metavar="JSON"),),
            epilog="JSON options (schema):\n" + body,
        )
        assert (
            entry_of(("tool", "query"), spec) == "tool query [--filter json]"
        )


def test_a_path_option_and_default_keep_the_authored_flag_note():
    spec = CommandSpec(
        name="save",
        arguments=(
            Argument("--output", type="path", required=True),
            Argument(
                "--sync",
                action="store_true",
                help="Flush to disk (default: true)",
            ),
        ),
    )
    assert entry_of(("tool", "save"), spec) == (
        "tool save --output path [--sync]\n  --sync: Flush to disk (default: true)."
    )


def test_a_note_keeps_link_text_and_cuts_at_a_word():
    long = "Word " * 30
    assert note_of(
        "See [the docs](https://x.test/a) here. More.", frozenset()
    ) == ("See the docs here.")
    note = note_of(long, frozenset())
    assert note is not None and note.endswith("Word…") and len(note) <= 101


def test_a_note_reads_past_an_abbreviation():
    assert note_of("Element type (e.g. paragraph). More.", frozenset()) == (
        "Element type (e.g. paragraph)."
    )


def test_a_positional_with_an_empty_metavar_is_named_after_itself():
    spec = CommandSpec(
        name="get", arguments=(Argument("text", nargs="*", metavar=""),)
    )
    assert entry_of(("linear", "get"), spec) == "linear get [TEXT...]"


def test_a_default_in_words_stays_in_the_note():
    spec = CommandSpec(
        name="read",
        arguments=(Argument("-l", help="Last page (default: the last)"),),
    )
    assert entry_of(("pdf", "read"), spec) == (
        "pdf read [-l str]\n  -l: Last page (default: the last)."
    )


def test_an_entry_keeps_a_multi_line_description_on_one_line():
    spec = CommandSpec(
        name="sync",
        description="Sync files.\nRuns nightly.",
        arguments=(Argument("--dir", help="The folder\nto sync."),),
    )
    assert entry_of(("tool", "sync"), spec) == (
        "tool sync [--dir str]\n"
        "  Sync files. Runs nightly. --dir: The folder to sync."
    )


def test_a_value_taking_no_option_keeps_its_own_slot():
    spec = CommandSpec(
        name="run",
        arguments=(
            Argument("--cache", action="store_true"),
            Argument("--no-cache"),
        ),
    )
    assert (
        entry_of(("tool", "run"), spec)
        == "tool run [--cache] [--no-cache str]"
    )


def test_a_positional_shows_its_choices():
    spec = CommandSpec(
        name="run",
        arguments=(Argument("mode", nargs="?", choices=("fast", "safe")),),
    )
    assert entry_of(("tool", "run"), spec) == "tool run [fast|safe]"


def test_a_boolean_default_of_true_stays_in_the_note():
    schema = {
        "type": "object",
        "properties": {
            "on": {"type": "boolean", "default": True},
            "off": {"type": "boolean", "default": False},
        },
    }
    spec, _ = flag_leaf("run", "", schema)
    assert entry_of(("tool", "run"), spec) == (
        "tool run [--[no-]on] [--[no-]off]\n  --on: (default: true)."
    )


def test_an_argument_default_shows_as_the_help_page_shows_it():
    spec = CommandSpec(
        name="read",
        arguments=(
            Argument("--limit", type="int", default="5"),
            Argument("-l", default="the last"),
        ),
    )
    assert entry_of(("pdf", "read"), spec) == (
        "pdf read [--limit int=5] [-l str]\n  -l: (default: the last)."
    )


def test_a_note_that_only_restates_its_flag_is_dropped():
    assert note_of("The database ID.", frozenset({"database"})) is None


def test_a_list_of_alternative_shapes_has_no_single_set_of_keys():
    items = {
        "oneOf": [{"properties": {"id": {}}}, {"properties": {"name": {}}}]
    }
    assert keys_of({"type": "array", "items": items}) is None


def test_keys_of_reads_objects_arrays_and_enums():
    assert keys_of({"type": "object"}) == "any JSON object"
    assert keys_of({"type": "array", "items": {"type": "object"}}) == (
        "[any JSON object]"
    )
    assert keys_of({"type": "string"}) is None


def cli(spec: CommandSpec) -> CLI:
    handlers = {" ".join(p): CLIHandler(AsyncMock()) for p, _ in leaves(spec)}
    return CLI(spec, handlers=handlers)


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
def test_a_cli_its_lines_cannot_state_exactly_is_not_expressible(spec):
    assert not expressible(cli(spec))


def test_a_flag_mode_cli_is_expressible():
    spec, _ = flag_leaf("query", "", QUERY)
    assert expressible(cli(CommandSpec(name="notion", subcommands=(spec,))))


def test_a_script_owning_its_arguments_is_not_expressible():
    owner = CLI(CommandSpec(name="pager"), script=ScriptSource("1"))
    assert not expressible(owner)


def test_the_built_in_clis_one_line_per_subcommand_states():
    assert sorted(
        name for name in BUILTIN_CLI_SPECS if expressible(cli_spec_for(name))
    ) == [
        "airtable",
        "discord",
        "gws",
        "hubspot",
        "linear",
        "officecli",
        "pdfinfo",
        "pdftotext",
        "search",
        "slack",
        "trello",
    ]
