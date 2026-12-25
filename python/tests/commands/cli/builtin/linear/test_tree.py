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

from mirage.commands.cli.builtin.linear import LINEAR
from mirage.commands.spec.compile import compile_spec
from mirage.core.linear.config import LinearConfig

NOUNS = ["issue", "project", "cycle", "document", "label", "team", "user"]


def leaf(*path: str):
    node = LINEAR.spec
    for name in path:
        node = next(c for c in node.subcommands if c.name == name)
    return node


def test_tree_uses_linear_cli_commands():
    assert LINEAR.spec.name == "linear"
    assert LINEAR.config_model is LinearConfig
    assert [g.name for g in LINEAR.spec.subcommands] == NOUNS
    assert [v.name for v in leaf("issue").subcommands] == [
        "list",
        "query",
        "view",
        "create",
        "update",
        "comment",
        "relation",
    ]
    assert [v.name for v in leaf("issue", "comment").subcommands] == [
        "list",
        "add",
        "update",
    ]


def test_write_classification():
    assert {
        name for name, handler in LINEAR.handlers.items() if handler.write
    } == {
        "issue create",
        "issue update",
        "issue comment add",
        "issue comment update",
        "issue relation add",
        "issue relation delete",
    }


def test_issue_operand_is_positional():
    assert leaf("issue", "view").arguments[0].names == ("issue",)
    assert leaf("issue", "update").arguments[0].names == ("issue",)
    assert compile_spec(leaf("issue", "list")).rest is None
