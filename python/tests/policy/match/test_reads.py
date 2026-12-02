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

import dataclasses

from mirage.policy.match import (
    closed,
    closed_by_default,
    has_rules,
    reads_args,
    scopes_paths,
    watches,
)
from mirage.policy.types import AdmissionRules
from tests.fixtures.command_trees import trees


def test_has_rules_is_a_profile_stating_a_tree():
    assert not has_rules(None)
    assert not has_rules(AdmissionRules())
    assert has_rules(trees({"rm": "deny"}))


def test_reads_args_only_where_a_node_reads_past_the_name():
    rules = trees(
        {
            "*": "allow",
            "rm": "deny",
            "cat": {"decision": "deny", "paths": ["/secret*"]},
            "git": {"push": {"--force": "deny"}},
        },
        mounts={"/repo": {"ls": "deny"}},
    )
    assert reads_args(rules, "git")
    assert reads_args(rules, "cat")
    assert reads_args(rules, "ls")
    assert not reads_args(rules, "rm")
    assert not reads_args(rules, "echo")
    assert not reads_args(None, "rm")


def test_a_leaf_with_paths_on_the_root_reads_every_commands_args():
    rules = trees({"*": {"decision": "ask", "paths": ["/locked/*"]}})
    assert reads_args(rules, "echo")
    assert scopes_paths(rules, "echo")


def test_scopes_paths_is_a_leaf_with_paths_that_applies_to_the_command():
    rules = trees(
        {"rm": "deny", "cat": {"decision": "deny", "paths": ["/secret*"]}},
        mounts={"/repo": {"ls": "deny"}},
    )
    assert scopes_paths(rules, "cat")
    assert scopes_paths(rules, "ls")
    assert not scopes_paths(rules, "rm")
    assert not scopes_paths(rules, "echo")
    assert not scopes_paths(None, "cat")


def test_closed_is_a_top_level_root_that_denies_and_names_nothing():
    assert closed(trees({"*": "deny"}))
    assert closed_by_default(trees({"*": "deny"}))
    listed = trees({"*": "deny", "ls": "allow"})
    assert not closed(listed)
    assert closed_by_default(listed)
    assert not closed_by_default(
        trees({"*": {"decision": "deny", "paths": ["/x"]}})
    )
    assert not closed_by_default(trees(mounts={"/a": {"*": "deny"}}))
    assert not closed(None)


def test_watches_only_a_command_a_leaf_could_refuse():
    rules = trees(
        {
            "*": "allow",
            "rm": "deny",
            "git": {"push": {"--force": "ask"}},
            "cp": "allow",
        },
        mounts={"/repo": {"ls": "deny"}},
    )
    assert watches(rules, "rm")
    assert watches(rules, "git")
    assert watches(rules, "ls")
    assert not watches(rules, "cp")
    assert not watches(rules, "[")
    assert not watches(None, "rm")
    assert not watches(AdmissionRules(), "rm")


def test_a_root_that_refuses_watches_every_command():
    assert watches(trees({"*": "deny", "[": "allow"}), "[")
    assert watches(trees({"*": {"decision": "ask", "paths": ["/x/*"]}}), "[")
    assert watches(trees(inline={"*": "deny"}), "test")


def test_a_command_named_past_its_grammar_is_watched():
    rules = dataclasses.replace(trees({"rm": "deny"}), unread=frozenset({"x"}))
    assert watches(rules, "x")
