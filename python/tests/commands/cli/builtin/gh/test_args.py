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

from mirage.commands.cli.builtin.gh import GH
from mirage.commands.cli.builtin.gh.args import (
    JQ,
    JSON,
    REPO,
    TEMPLATE,
    flag,
)
from mirage.commands.cli.walk import find_node, leaf_options, walk
from mirage.commands.spec.parser import (
    ParsedArgs,
    parse_command,
    parse_to_kwargs,
)
from mirage.commands.spec.types import CommandSpec

SPEC = CommandSpec(
    name="list",
    arguments=(
        REPO,
        JSON,
        JQ,
        TEMPLATE,
        flag("-d", "--draft", "Filter by draft"),
        flag("-s", "--stale"),
        flag(long="--web"),
    ),
)


def _parse(*words: str) -> ParsedArgs:
    return parse_command(SPEC, list(words), "/", "gh")


def test_a_bare_flag_is_true():
    assert _parse("--draft").flags == {"--draft": True}


def test_an_attached_value_spells_the_flag_out():
    assert _parse("--draft=false").flags == {"--draft": "false"}
    assert _parse("--draft=true").flags == {"--draft": "true"}


def test_the_next_word_is_never_the_flags_value():
    parsed = _parse("--draft", "false")
    assert parsed.flags == {"--draft": True}
    assert [word for word, _ in parsed.args] == ["false"]


def test_shorts_still_cluster():
    assert _parse("-ds").flags == {"--draft": True, "--stale": True}


def test_a_flag_needs_no_short():
    assert flag(long="--web").names == ("--web",)
    assert _parse("--web").flags == {"--web": True}


def test_the_help_line_and_value_name_carry_through():
    built = flag("-d", "--draft", "Filter by draft", "bool")
    assert built.names == ("-d", "--draft")
    assert built.help == "Filter by draft"
    assert built.metavar == "bool"


def test_the_shared_options_take_a_value():
    parsed = _parse("-R", "o/r", "--json", "a,b", "-q", ".x", "-t", "{{.}}")
    assert parsed.flags == {
        "--repo": "o/r",
        "--json": ["a,b"],
        "--jq": ".x",
        "--template": "{{.}}",
    }


def test_json_field_discovery_and_explicit_lists_are_distinct():
    assert _parse("--json").flags == {"--json": True}
    assert _parse("--json=").flags == {"--json": [""]}
    assert _parse("--json", "title", "--json", "number").flags == {
        "--json": ["title", "number"]
    }


def test_artifact_help_and_repo_selection_before_or_after_the_verb():
    help_page = walk("gh", GH.spec, ["pr-artifact", "--help"])
    assert b"-R, --repo [HOST/]OWNER/REPO" in help_page.output
    for words in (["-R", "o/r", "ls"], ["list", "--repo", "o/r"]):
        result = walk("gh", GH.spec, ["pr-artifact", *words, "14"])
        assert result.path == ("pr-artifact", "list")
        (option,) = leaf_options(GH, result, "/")
        assert (option.name, option.values) == ("--repo", ("o/r",))


def test_artifact_listing_alias_and_write_permissions():
    listing = find_node(GH.spec, ["pr-artifact", "ls"])
    assert listing is not None and listing[1] == ("pr-artifact", "list")
    for verb in ("list", "view", "publish", "edit", "delete"):
        assert GH.handlers[f"pr-artifact {verb}"].write == (
            verb in ("publish", "edit", "delete")
        )


def test_artifact_sources_and_attachments_keep_their_names():
    publish = find_node(GH.spec, ["pr-artifact", "publish"])
    assert publish is not None
    words = ["5", "report.md#Test report", "chart.html"]
    files = ["a,b.png#Before", "sample.mp4"]
    parsed = parse_command(
        publish[0],
        [*words, "--attach", files[0], "--commit", "", "--attach", files[1]],
        "/",
        "gh",
    )
    assert parsed.args == [(word, "str") for word in words]
    assert parse_to_kwargs(parsed) == {"attach": files, "commit": ""}
