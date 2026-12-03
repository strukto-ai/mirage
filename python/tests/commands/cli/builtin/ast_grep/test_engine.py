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

import json
import subprocess
import sys

import pytest

from mirage.commands.cli.builtin.ast_grep.config import INITIAL, PAGE
from mirage.commands.cli.builtin.ast_grep.engine import EngineError, process
from mirage.commands.errors import UsageError
from mirage.io.errors import MemoryExhausted
from mirage.types import JsonValue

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


def test_a_request_the_room_cannot_hold_is_refused_before_it_runs() -> None:
    with pytest.raises(MemoryExhausted):
        process({"verb": "config"}, b"ruleDirs: []\n", 1024, 32 * 1024**2)


CEILING = 32 * 1024**2


def test_a_reply_the_room_cannot_hold_is_refused_after_it_runs() -> None:
    # The guest gets its first pages and a few bytes more, which no reply
    # fits in four times over once it has run.
    options: dict[str, JsonValue] = {"verb": "config"}
    data = b"ruleDirs: [rules]\n"
    header = len(json.dumps(options).encode())
    room = header * 3 + len(data) + INITIAL * PAGE + 8
    with pytest.raises(MemoryExhausted):
        process(options, data, room, CEILING)


def test_a_bare_refusal_has_no_causes_part_or_missing_capability() -> None:
    # A refusal that names no causes, no failed part and no missing
    # capability has none of them.
    error = EngineError({"error": "bad"})
    assert (str(error), error.lines, error.part, error.unsupported) == (
        "bad",
        ["bad"],
        None,
        False,
    )


@pytest.mark.parametrize(
    "options,data,part",
    [
        (
            {"verb": "check", "language": "TypeScript", "pattern": ""},
            b"",
            "pattern",
        ),
        (
            {"verb": "check", "language": "TypeScript", "kind": "nope"},
            b"",
            "selector",
        ),
        ({"verb": "rules", "id": None}, b"id: x\n\xff", "source"),
    ],
    ids=["pattern", "selector", "source"],
)
def test_a_refusal_names_the_part_that_failed(
    options: dict[str, JsonValue], data: bytes, part: str
) -> None:
    with pytest.raises(EngineError) as caught:
        process(options, data, CEILING, CEILING)
    assert caught.value.part == part
    assert not caught.value.unsupported


def test_a_project_asking_for_more_than_rule_dirs_is_unsupported() -> None:
    with pytest.raises(EngineError) as caught:
        process(
            {"verb": "config"},
            b"ruleDirs: [rules]\nutilDirs: [utils]\n",
            CEILING,
            CEILING,
        )
    assert caught.value.unsupported
    assert caught.value.lines == ["this build supports project ruleDirs only"]


def test_a_rule_stream_names_its_rules_and_its_glob_error() -> None:
    reply = process(
        {"verb": "rules", "id": "file"},
        b"{language: py, rule: {pattern: a}}\n---\n"
        b'{id: b, language: ts, rule: {pattern: a}, files: ["["]}\n',
        CEILING,
        CEILING,
    )
    assert reply["values"] == ["Python", "TypeScript"]
    assert reply["ids"] == ["file-0", "b"]
    assert reply["glob"] == [
        "error parsing glob '[': unclosed character class; missing ']'"
    ]


def test_it_runs_beside_a_wasm_runtime() -> None:
    # wasmtime aborts a process whose engines differ in their trap setting.
    ran = subprocess.run(
        [
            sys.executable,
            "-c",
            "from mirage.commands.cli.builtin.ast_grep.engine import _module\n"
            "from mirage.runtime.wasm import epoch_engine\n"
            "epoch_engine(), _module()",
        ],
        capture_output=True,
    )
    assert (ran.returncode, ran.stderr) == (0, b"")
