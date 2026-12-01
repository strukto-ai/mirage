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

from mirage.commands.cli.builtin.ast_grep.engine import process
from mirage.commands.errors import UsageError

pytest.importorskip("wasmtime")


def test_parser_uses_the_room_available_for_each_file() -> None:
    ceiling = 32 * 1024**2
    options: dict[str, str | bool | None] = {
        "verb": "run",
        "language": "TypeScript",
        "path": "input.ts",
        "pattern": "return $X",
        "view": "auto",
        "pub_members": False,
        "directory": False,
        "files_only": True,
        "update": False,
    }
    line = b"export function f(x:number){return x+1}\n"
    dense = line * 6000
    assert process(options, line, ceiling // 2, ceiling)["count"] == 1
    assert process(options, dense, ceiling * 2, ceiling)["count"] == 1
    with pytest.raises(UsageError, match="parser resource limit exceeded"):
        process(options, dense, ceiling // 2, ceiling)


def test_a_rust_file_is_outlined() -> None:
    # Pinned against ast-grep 0.51.3, which bundles the Rust grammar and
    # its default outline rules.
    options: dict[str, str | bool | None] = {
        "verb": "outline",
        "language": "Rust",
        "path": "s.rs",
        "view": "auto",
        "pub_members": False,
        "directory": False,
        "files_only": False,
        "update": False,
    }
    source = (
        b"pub struct S {\n    pub a: u32,\n    b: u8,\n}\n\n"
        b"impl S {\n    fn hidden(&self) {}\n}\n\nfn f() {}\n"
    )
    ceiling = 32 * 1024**2
    assert process(options, source, ceiling, ceiling)["output"] == (
        "s.rs\n 1: pub struct S\n      field: a, b\n"
        " 6: impl S\n      method: hidden\n10: fn f()\n"
    )


def test_a_markdown_file_is_outlined_by_its_headings() -> None:
    # Pinned against ast-grep 0.51.3: its Markdown outline rules list ATX
    # and setext headings, never a ``#`` line inside a fenced block.
    options: dict[str, str | bool | None] = {
        "verb": "outline",
        "language": "Markdown",
        "path": "a.md",
        "view": "auto",
        "pub_members": False,
        "directory": False,
        "files_only": False,
        "update": False,
    }
    source = (
        b"# Title\n\n## Part\n\n```sh\n# not a heading\n```\n\n"
        b"Setext\n======\n"
    )
    ceiling = 32 * 1024**2
    assert process(options, source, ceiling, ceiling)["output"] == (
        "a.md\n1: # Title\n3: ## Part\n9: Setext\n"
    )


@pytest.mark.parametrize(
    "source,output",
    [
        (b"# Title\n\ntext\n", "b.md:1:# Title\n"),
        (b"# Title\r\n\r\ntext\r\n", "b.md:1:# Title\r\n"),
        (b"# Title\ntext\n", "b.md:1:# Titletext\n"),
        (b"# A\n# B\n", "b.md:1:# A# B\n"),
        (b"# A\n\n# B\n\n# C\n", "b.md:1:# A\nb.md:2:# B\nb.md:5:# C\n"),
    ],
)
def test_run_prints_a_match_ending_with_its_newline_as_ast_grep_does(
    source: bytes, output: str
) -> None:
    # Pinned against ast-grep 0.51.3: a heading's node ends after its
    # newline, which the match's lines drop, and the rest of the line it
    # ends on follows; a match starting by the line the block's first ends
    # on joins that block.
    options: dict[str, str | bool | None] = {
        "verb": "run",
        "language": "Markdown",
        "path": "b.md",
        "pattern": "# $T",
        "view": "auto",
        "pub_members": False,
        "directory": False,
        "files_only": False,
        "update": False,
    }
    ceiling = 32 * 1024**2
    assert process(options, source, ceiling, ceiling)["output"] == output


def test_debug_query_dumps_the_pattern_and_its_tree() -> None:
    # Pinned against ast-grep 0.51.3's ``run --debug-query``, which prints
    # these on stderr before the search: the pattern's nodes, or the tree
    # its text parses to.
    ceiling = 32 * 1024**2

    def dump(format_: str, pattern: str) -> str:
        options: dict[str, str | bool | None] = {
            "verb": "debug",
            "language": "Python",
            "format": format_,
        }
        reply = process(options, pattern.encode(), ceiling, ceiling)
        return str(reply["values"][0])

    assert dump("pattern", "f($A)") == (
        "Debug Pattern:\ncall\n  identifier f\n  argument_list\n"
        "    (\n    MetaVar $A\n    )\n\n"
    )
    assert dump("cst", "f(x)") == (
        "Debug CST:\nmodule (0,0)-(0,4)\n  expression_statement (0,0)-(0,4)\n"
        "    call (0,0)-(0,4)\n      function: identifier (0,0)-(0,1)\n"
        "      arguments: argument_list (0,1)-(0,4)\n        ( (0,1)-(0,2)\n"
        "        identifier (0,2)-(0,3)\n        ) (0,3)-(0,4)\n\n"
    )
    assert dump("ast", "f(x)") == (
        "Debug AST:\nmodule (0,0)-(0,4)\n  expression_statement (0,0)-(0,4)\n"
        "    call (0,0)-(0,4)\n      function: identifier (0,0)-(0,1)\n"
        "      arguments: argument_list (0,1)-(0,4)\n"
        "        identifier (0,2)-(0,3)\n\n"
    )
    assert dump("sexp", "f(x)") == (
        "Debug Sexp:\n(module (expression_statement (call function: "
        "(identifier) arguments: (argument_list (identifier)))))\n"
    )
