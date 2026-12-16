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

from typing import cast

import pytest
import pytest_asyncio

from mirage import Workspace
from mirage.accessor.base import NOOPAccessor
from mirage.commands.cli.builtin.ast_grep import (
    AST_GREP,
    _check_matcher,
    _FilesReader,
    _os_error,
)
from mirage.commands.cli.builtin.ast_grep.config import AstGrepConfig
from mirage.commands.cli.builtin.ast_grep.engine import Reply, process
from mirage.commands.config import Context
from mirage.commands.errors import UsageError
from mirage.commands.spec.flag_view import FlagView
from mirage.io.types import materialize
from mirage.types import FileStat, JsonValue, MountMode, PathSpec
from mirage.vfs.machine.config import MachineVFSConfig
from mirage.vfs.machine.machine import MachineVFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace.files import Files
from mirage.workspace.mount import Mount
from tests.fixtures.machine import ScriptedMachine
from tests.fixtures.machine_files import FakeFiles

# The repository integ/cli/ast_grep.json sets up, whose goldens both hosts
# print: a TypeScript, a Python and a JSX source, a rule, and a project. A
# setup that fails stops the test, so a search over a missing file never
# passes as one that found nothing.
SETUP = (
    "cd /repo && mkdir -p src rules && "
    "printf 'export function main() {\\n  console.log(42)\\n}\\n' > src/a.ts && "
    "printf 'def main():\\n    print(42)\\n' > src/b.py && "
    "printf 'console.log(42)\\n' > src/c.jsx && "
    "printf '%s\\n' '{id: log, language: TypeScript, severity: warning, "
    "message: log $A, rule: {pattern: console.log($A)}, fix: emit($A)}' "
    "> rules/log.yml && printf 'ruleDirs: [rules]\\n' > sgconfig.yml"
)


@pytest_asyncio.fixture
async def repo():
    ws = Workspace({"/repo": RAMVFS()}, mode=MountMode.WRITE)
    try:
        ws.register_cli("ast-grep", AST_GREP, {})
        io = await ws.shell(SETUP)
        assert io.exit_code == 0, (await materialize(io.stderr)).decode()
        yield ws
    finally:
        await ws.close()


async def shell(ws: Workspace, line: str) -> tuple[int, str, str]:
    io = await ws.shell(f"cd /repo && {line}")
    out = (await materialize(io.stdout)).decode()
    err = (await materialize(io.stderr)).decode()
    return io.exit_code, out, err


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        (
            "ast-grep -p 'console.log($A)' -l ts src",
            "src/a.ts:2:  console.log(42)\n",
        ),
        (
            "ast-grep run -k function_definition -l py --files-with-matches src",
            "src/b.py\n",
        ),
        (
            "ast-grep -p 'console.log($A)' --globs '*.jsx' src",
            "src/c.jsx:1:console.log(42)\n",
        ),
        (
            "ast-grep scan --report-style short src",
            "src/a.ts:2:3: warning[log]: log 42\n",
        ),
        (
            "ast-grep scan -r rules/log.yml --report-style short src/a.ts",
            "src/a.ts:2:3: warning[log]: log 42\n",
        ),
        (
            "ast-grep scan --inline-rules '{id: log, language: TypeScript, "
            "severity: warning, message: log $A, rule: {pattern: "
            "console.log($A)}}' --report-style short src/a.ts",
            "src/a.ts:2:3: warning[log]: log 42\n",
        ),
        (
            "printf 'print(42)\\n' | ast-grep -l py --stdin -p 'print($A)'",
            "STDIN:1:print(42)\n",
        ),
        (
            "ast-grep outline src/b.py --match main",
            "src/b.py\n1: def main():\n",
        ),
        (
            "ast-grep outline src/b.py --items all --view expanded "
            "--type 'FUNCTION, enum-member, Type_parameter' --match main",
            "src/b.py\n1: def main():\n",
        ),
    ],
    ids=[
        "pattern",
        "kind",
        "globs",
        "project",
        "rule",
        "inline",
        "stdin",
        "outline",
        "outline-symbols",
    ],
)
async def test_a_search_prints_like_the_integ_goldens(repo, line, stdout):
    assert await shell(repo, line) == (0, stdout, "")


@pytest.mark.asyncio
async def test_a_rewrite_previews_without_update(repo):
    code, out, _ = await shell(
        repo,
        "ast-grep -p 'console.log($A)' -r 'emit($A)' -l ts src && cat src/a.ts",
    )
    assert code == 0
    assert out == (
        "src/a.ts\n@@ -0,3 +0,3 @@\n1 1│ export function main() {\n"
        "2  │-  console.log(42)\n  2│+  emit(42)\n3 3│ }\n"
        "export function main() {\n  console.log(42)\n}\n"
    )


@pytest.mark.asyncio
async def test_update_writes_the_rewrite_back(repo):
    assert await shell(
        repo,
        "ast-grep run -p 'console.log($A)' -l js -r 'emit($A)' -U src && cat src/c.jsx",
    ) == (0, "emit(42)\n", "Applied 1 changes\n")
    assert await shell(
        repo, "ast-grep scan -r rules/log.yml -U src && cat src/a.ts"
    ) == (
        0,
        "export function main() {\n  emit(42)\n}\n",
        "Applied 1 changes\n",
    )


@pytest.mark.asyncio
async def test_a_rewrite_of_stdin_prints_the_result(repo):
    code, out, err = await shell(
        repo,
        "printf 'print(1)\\n' | ast-grep -l py --stdin -p 'print($A)' -r 'log($A)' -U",
    )
    # ast-grep 0.51.3 prints the rewritten source and then a newline of its
    # own, so the source's last newline leaves a blank line.
    assert (code, out, err) == (0, "log(1)\n\n", "Applied 1 changes\n")


@pytest.mark.asyncio
async def test_no_match_exits_one(repo):
    assert await shell(repo, "ast-grep run -p 'missing($A)' -l ts src") == (
        1,
        "",
        "",
    )


@pytest.mark.asyncio
async def test_an_error_rule_fails_the_scan(repo):
    code, out, err = await shell(
        repo,
        "printf '%s\\n' '{id: e, language: Ts, severity: error, message: found, "
        'rule: {pattern: "console.log($A)"}}\' > rules/e.yml && '
        "ast-grep scan -r rules/e.yml --report-style short src/a.ts",
    )
    assert code == 1
    assert out == "src/a.ts:2:3: error[e]: found\n"
    assert err.startswith("Error: 1 error(s) found in code.\n")


@pytest.mark.asyncio
async def test_outline_lists_each_language_s_structure(repo):
    code, out, _ = await shell(
        repo,
        "mkdir -p outl && printf 'import os\\nfrom x import y\\n\\nclass A:\\n"
        "    def m(self): pass\\n    def _p(self): pass\\n\\ndef f():\\n"
        "    pass\\n' > outl/a.py && printf 'export class C { m() {} "
        "private p() {} }\\n' > outl/c.ts && printf 'use std::fmt;\\n\\n"
        "pub struct S {\\n    pub a: u32,\\n    b: u8,\\n}\\n\\nimpl S {\\n"
        "    pub fn new() -> Self { S { a: 0, b: 0 } }\\n"
        "    fn hidden(&self) {}\\n}\\n\\nfn f() {}\\n' > outl/s.rs && "
        "touch outl/empty.py && ast-grep outline --items all outl/a.py && "
        "ast-grep outline --items imports outl/a.py && "
        "ast-grep outline --pub-members --view expanded outl/c.ts && "
        "ast-grep outline outl/s.rs && "
        "ast-grep outline --items exports outl/s.rs && "
        "ast-grep outline outl/empty.py",
    )
    assert code == 0
    assert out == (
        "outl/a.py\n1: import os\n2: from x import y\n4: class A:\n"
        "     method: m, _p\n8: def f():\n"
        "outl/a.py\n1: import os\n2: from x import y\n"
        "outl/c.ts\n1: export class C { m() {} private p() {} }\n1:   m() {}\n"
        "outl/s.rs\n 3: pub struct S\n      field: a, b\n 8: impl S\n"
        "      method: new, hidden\n13: fn f()\n"
        "outl/s.rs\n3: pub struct S\n     field: a, b\n9: pub fn new() -> Self\n"
        "nothing found\n"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout,stderr",
    [
        (
            "ast-grep outline polyglot/Counter.java polyglot/meter.go",
            "polyglot/Counter.java\n"
            "1: public class Counter {\n"
            "     method: read\n     constructor: Counter\n     field: value\n"
            "8: interface Reader {}\n\n"
            "polyglot/meter.go\n"
            " 3: type Meter struct {\n      field: value\n"
            " 7: type Reader interface {\n      method: Value\n"
            "11: func (m Meter) Value() int { return m.value }\n"
            "12: func Report() { println(7) }\n",
            "",
        ),
        (
            "ast-grep outline polyglot",
            "polyglot/Counter.java\nclass: Counter\n\n"
            "polyglot/meter.go\nstruct: Meter\ninterface: Reader\n"
            "function: Report\nmethod: Value\n\n"
            "polyglot/sample.ts\nfunction: main\n",
            "",
        ),
        (
            "ast-grep run --lang java -p 'return $VALUE;' polyglot/Counter.java",
            "polyglot/Counter.java:5:        return value;\n",
            "",
        ),
        (
            "ast-grep run --lang go -p 'println($VALUE)' polyglot",
            "polyglot/meter.go:12:func Report() { println(7) }\n",
            "",
        ),
        (
            "ast-grep run --lang golang -p 'println($VALUE)' -r 'print($VALUE)' "
            "-U polyglot/meter.go && tail -n 1 polyglot/meter.go",
            "func Report() { print(7) }\n",
            "Applied 1 changes\n",
        ),
        (
            "ast-grep scan -r rules/returns.yml --report-style short polyglot",
            "polyglot/Counter.java:5:9: warning[returns]: found\n",
            "",
        ),
    ],
    ids=[
        "outline-files",
        "outline-folder",
        "java",
        "go",
        "golang-rewrite",
        "scan",
    ],
)
async def test_java_and_go(repo, line, stdout, stderr):
    assert await shell(
        repo,
        "mkdir -p polyglot && "
        "printf 'public class Counter {\\n    private int value;\\n"
        "    public Counter(int value) { this.value = value; }\\n"
        "    public int read() {\\n        return value;\\n    }\\n}\\n"
        "interface Reader {}\\n' > polyglot/Counter.java && "
        "printf 'package demo\\n\\ntype Meter struct {\\n    value int\\n}\\n\\n"
        "type Reader interface {\\n    Value() int\\n}\\n\\n"
        "func (m Meter) Value() int { return m.value }\\n"
        "func Report() { println(7) }\\n' > polyglot/meter.go && "
        "cp src/a.ts polyglot/sample.ts && "
        "printf '%s\\n' '{id: returns, language: Java, severity: warning, "
        'message: found, rule: {pattern: "return $VALUE;"}}\' > rules/returns.yml',
    ) == (0, "", "")
    assert await shell(repo, line) == (0, stdout, stderr)


@pytest.mark.asyncio
async def test_two_outlines_are_a_blank_line_apart(repo):
    # As ast-grep 0.51.3 prints them.
    assert await shell(repo, "ast-grep outline src/b.py src/a.ts") == (
        0,
        "src/b.py\n1: def main():\n\nsrc/a.ts\n1: export function main() {\n",
        "",
    )


@pytest.mark.asyncio
async def test_a_stdin_scan_takes_the_language_of_its_rule(repo):
    # As ast-grep 0.51.3 prints it.
    assert await shell(
        repo,
        "printf 'console.log(1)\\n' | ast-grep scan -r rules/log.yml --stdin "
        "--report-style short",
    ) == (0, "STDIN:1:1: warning[log]: log 1\n", "")


@pytest.mark.asyncio
async def test_a_project_reads_only_the_yaml_in_its_rule_dirs(repo):
    assert await shell(
        repo,
        "printf 'notes' > rules/notes.md && "
        "ast-grep scan --report-style short src",
    ) == (0, "src/a.ts:2:3: warning[log]: log 42\n", "")


def test_max_memory_reads_a_size():
    assert AstGrepConfig(max_memory="32MB").max_memory == 32 * 1024**2
    with pytest.raises(ValueError):
        AstGrepConfig(max_memory="bogus")


@pytest.mark.asyncio
async def test_an_ignore_file_hides_paths_until_no_ignore(repo):
    code, out, err = await shell(
        repo,
        "mkdir -p ignored && echo 'skip.ts' > ignored/.ignore && "
        "echo 'emit(99)' > ignored/skip.ts && echo 'emit(42)' > "
        "ignored/keep.ts && ast-grep -p 'emit($A)' -r 'log($A)' -U ignored && "
        "cat ignored/skip.ts ignored/keep.ts; "
        "ast-grep -p 'emit($A)' --no-ignore dot ignored",
    )
    assert (code, err) == (0, "Applied 1 changes\n")
    assert out == "emit(99)\nlog(42)\nignored/skip.ts:1:emit(99)\n"


@pytest.mark.asyncio
async def test_a_project_rule_keeps_to_its_files_and_suppressions(repo):
    code, out, _ = await shell(
        repo,
        "printf '%s\\n' '{id: keep, language: Ts, severity: warning, message: "
        'found, rule: {pattern: "log($A)"}, fix: "emit($A)", files: '
        '["src/*.ts"], ignores: ["src/omit.ts"]}\' > rules/keep.yml && '
        "printf 'log(0) // ast-grep-ignore: keep\\nlog(1)\\n' > src/keep.ts && "
        "printf 'log(2)\\n' > src/omit.ts && "
        "ast-grep scan --report-style short src/keep.ts src/omit.ts && "
        "ast-grep scan -U src/keep.ts src/omit.ts && cat src/keep.ts src/omit.ts",
    )
    assert code == 0
    assert out == (
        "src/keep.ts:2:1: warning[keep]: found\n"
        "log(0) // ast-grep-ignore: keep\nemit(1)\nlog(2)\n"
    )


@pytest.mark.asyncio
async def test_every_match_of_a_kind_prints_its_lines(repo):
    assert await shell(
        repo,
        "printf 'foo(\\n  bar(),\\n  baz()\\n)\\n' > nested.ts && "
        "ast-grep run -k call_expression nested.ts",
    ) == (
        0,
        "nested.ts:1:foo(\nnested.ts:2:  bar(),\nnested.ts:3:  baz()\nnested.ts:4:)\n",
        "",
    )


@pytest.mark.asyncio
async def test_an_ignore_file_s_encoding_and_an_unknown_extension(repo):
    assert await shell(
        repo,
        "mkdir -p encoded && printf '\\357\\273\\277hidden.ts\\r\\n#\\377\\r\\n"
        "seen.ts\\r\\n' > encoded/.ignore && printf 'log(1)' > encoded/hidden.ts "
        "&& printf 'log(2)' > encoded/seen.ts && printf 'log(3)' > "
        "encoded/a.constructor && ast-grep -p 'log($X)' encoded",
    ) == (0, "encoded/seen.ts:1:log(2)\n", "")


# As ast-grep 0.51.3's clap grammar refuses each line, exit 2: the usage
# line names what a typed option requires, then the options typed, in
# order, then what another option's presence requires, with the matcher
# group in place of its members.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stderr",
    [
        (
            "ast-grep -l constructor -p 'log($X)' src",
            "error: invalid value 'constructor' for '--lang <LANG>': "
            "constructor is not supported!\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "ast-grep run -p 'a($B)' -U -l ts src",
            "error: the following required arguments were not provided:\n"
            "  --rewrite <FIX>\n\n"
            "Usage: ast-grep run --update-all --lang <LANG> --rewrite <FIX> "
            "<--pattern <PATTERN>|--selector <KIND>|--strictness <STRICTNESS>"
            "|--kind <KIND>> <PATHS>...\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "ast-grep run -U --debug-query --selector call src",
            "error: the following required arguments were not provided:\n"
            "  --lang <LANG>\n"
            "  --pattern <PATTERN>\n"
            "  --rewrite <FIX>\n\n"
            "Usage: ast-grep run --lang <LANG> --update-all "
            "--debug-query[=<format>] --rewrite <FIX> <--pattern <PATTERN>|"
            "--selector <KIND>|--strictness <STRICTNESS>|--kind <KIND>> "
            "<PATHS>...\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "ast-grep run -l ts -p a -k b src",
            "error: the argument '--pattern <PATTERN>' cannot be used with "
            "'--kind <KIND>'\n\n"
            "Usage: ast-grep run --lang <LANG> <--pattern <PATTERN>|"
            "--selector <KIND>|--strictness <STRICTNESS>|--kind <KIND>> "
            "<PATHS>...\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "ast-grep run -U src",
            "error: the following required arguments were not provided:\n"
            "  --rewrite <FIX>\n"
            "  <--pattern <PATTERN>|--selector <KIND>|--strictness "
            "<STRICTNESS>|--kind <KIND>>\n\n"
            "Usage: ast-grep run --update-all --rewrite <FIX> <--pattern "
            "<PATTERN>|--selector <KIND>|--strictness <STRICTNESS>|--kind "
            "<KIND>> <PATHS>...\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "ast-grep run --files-with-matches --globs '*.ts' -U src",
            "error: the argument '--files-with-matches' cannot be used with "
            "'--update-all'\n\n"
            "Usage: ast-grep run --files-with-matches --globs <GLOBS> "
            "<--pattern <PATTERN>|--selector <KIND>|--strictness "
            "<STRICTNESS>|--kind <KIND>> <PATHS>...\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "ast-grep scan -r rules/log.yml --inline-rules '{id: x}' src",
            "error: the argument '--rule <RULE_FILE>' cannot be used with "
            "'--inline-rules <RULE_TEXT>'\n\n"
            "Usage: ast-grep scan --rule <RULE_FILE> <PATHS>...\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "ast-grep scan -l ts -r rules/log.yml src",
            "error: unexpected argument '-l' found\n\n"
            "  tip: to pass '-l' as a value, use '-- -l'\n\n"
            "Usage: ast-grep scan [OPTIONS] [PATHS]...\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "ast-grep run -p a --bogus src",
            "error: unexpected argument '--bogus' found\n\n"
            "  tip: to pass '--bogus' as a value, use '-- --bogus'\n\n"
            "Usage: ast-grep run <--pattern <PATTERN>|--selector <KIND>|"
            "--strictness <STRICTNESS>|--kind <KIND>> [PATHS]...\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "ast-grep --bogus",
            "error: unexpected argument '--bogus' found\n\n"
            "Usage: ast-grep [OPTIONS] <COMMAND>\n\n"
            "For more information, try '--help'.\n",
        ),
        (
            "printf 'def f(): pass' | ast-grep outline --stdin",
            "error: the following required arguments were not provided:\n"
            "  --lang <LANG>\n\n"
            "Usage: ast-grep outline --stdin --lang <LANG> [PATHS]...\n\n"
            "For more information, try '--help'.\n",
        ),
    ],
    ids=[
        "unknown-language",
        "update-without-rewrite",
        "requires-before-the-line-then-required-if",
        "pattern-and-kind",
        "matcher-and-rewrite-missing",
        "files-with-matches-and-update",
        "two-rule-sources",
        "scan-has-no-lang",
        "unknown-option-after-a-pattern",
        "unknown-option-at-the-root",
        "outline-stdin-without-lang",
    ],
)
async def test_a_line_clap_refuses_answers_in_clap_s_words(repo, line, stderr):
    assert await shell(repo, line) == (2, "", stderr)


# ast-grep 0.51.3's block for each error it ends a run with, at its exit
# code: 3 for what the line leaves out, 6 for a file it cannot read, 8 for
# one it cannot parse.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,code,stderr",
    [
        (
            "rm sgconfig.yml && ast-grep scan src",
            3,
            "Error: No ast-grep project configuration is found.\n"
            "Help: You need to create an ast-grep project for this command. "
            "Try `ast-grep new` to create one.\n"
            "See also: https://ast-grep.github.io/guide/scan-project.html\n\n",
        ),
        (
            "printf 'x' | ast-grep run --stdin -p x",
            3,
            "Error: Language must be specified for code from StdIn.\n"
            "Help: Please use `--lang` to specify the code language.\n"
            "See also: https://ast-grep.github.io/guide/tooling-overview.html"
            "#parse-code-from-stdin\n\n",
        ),
        (
            "printf 'console.log(1)' | ast-grep scan --stdin",
            3,
            "Error: Only one rule can scan code from StdIn.\n"
            "Help: Please use `--rule path/to/rule.yml` to choose the rule.\n"
            "See also: https://ast-grep.github.io/guide/tooling-overview.html"
            "#parse-code-from-stdin\n\n",
        ),
        (
            "printf '\\377' > invalid.yml && ast-grep scan -r invalid.yml src",
            6,
            "Error: Cannot read rule invalid.yml\n"
            "Help: The rule file either does not exist or cannot be opened.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ stream did not contain valid UTF-8\n\n",
        ),
        (
            "ast-grep scan -r nope.yml src",
            6,
            "Error: Cannot read rule nope.yml\n"
            "Help: The rule file either does not exist or cannot be opened.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ No such file or directory (os error 2)\n\n",
        ),
        (
            "ast-grep scan -r 'cash$&.yml' src",
            6,
            "Error: Cannot read rule cash$&.yml\n"
            "Help: The rule file either does not exist or cannot be opened.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ No such file or directory (os error 2)\n\n",
        ),
        (
            "ast-grep scan -r rules src",
            6,
            "Error: Cannot read rule rules\n"
            "Help: The rule file either does not exist or cannot be opened.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ Is a directory (os error 21)\n\n",
        ),
        (
            "ast-grep scan -c nope.yml src",
            6,
            "Error: Cannot read configuration.\n"
            "Help: Please add an sgconfig.yml configuration file in the "
            "project root to run the scan command.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ No such file or directory (os error 2)\n\n",
        ),
        (
            "printf 'ruleDirs: [' > sgconfig.yml && "
            "ast-grep run -p 'emit($A)' -l ts src",
            8,
            "Error: Cannot parse configuration\n"
            "Help: The sgconfig.yml is not a valid configuration file. "
            "Please refer to doc and fix the error.\n"
            "See also: https://ast-grep.github.io/reference/sgconfig.html\n\n"
            "✖ Caused by\n"
            "╰▻ error: line 1 column 11: unclosed bracket '['\n"
            " --> <input>:1:11\n  |\n1 | ruleDirs: [\n"
            "  |           ^ unclosed bracket '['\n\n",
        ),
        (
            "ast-grep scan --inline-rules '{id: x}' src",
            8,
            "Error: Cannot parse rule INLINE_RULES\n"
            "Help: The file is not a valid ast-grep rule. "
            "Please refer to doc and fix the error.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ Fail to parse yaml as RuleConfig\n"
            "╰▻ error: line 1 column 2: missing field `language`\n"
            " --> <input>:1:2\n  |\n1 | {id: x}\n"
            "  |  ^ missing field `language`\n\n",
        ),
        (
            "printf '{id: x, language: Cobol, rule: {pattern: a}}' > bad.yml "
            "&& ast-grep scan -r bad.yml src",
            8,
            "Error: Cannot parse rule bad.yml\n"
            "Help: The file is not a valid ast-grep rule. "
            "Please refer to doc and fix the error.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ Fail to parse yaml as RuleConfig\n"
            "╰▻ error: line 1 column 19: data did not match any variant of "
            "untagged enum SgLang\n --> <input>:1:19\n  |\n"
            "1 | {id: x, language: Cobol, rule: {pattern: a}}\n"
            "  |                   ^ data did not match any variant of "
            "untagged enum SgLang\n\n",
        ),
        (
            "printf '{id: x, language: ts, rule: {pattern: \"\"}}' > bad.yml "
            "&& ast-grep scan -r bad.yml src",
            8,
            "Error: Cannot parse rule bad.yml\n"
            "Help: The file is not a valid ast-grep rule. "
            "Please refer to doc and fix the error.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ Fail to parse yaml as Rule.\n"
            "╰▻ `rule` is not configured correctly.\n"
            "╰▻ Rule contains invalid pattern matcher.\n"
            "╰▻ No AST root is detected. Please check the pattern source "
            "``.\n\n",
        ),
        (
            "ast-grep run -k nope -l ts src",
            8,
            "Error: Cannot parse kind as a valid selector.\n"
            "Help: Please refer to ast-grep's ESQuery selector guide.\n"
            "See also: https://ast-grep.github.io/reference/rule/esquery.html"
            "\n\n✖ Caused by\n╰▻ Invalid Kind\n╰▻ Kind `nope` is invalid.\n\n",
        ),
        (
            "ast-grep run -p '' -l ts src",
            8,
            "Error: Cannot parse query as a valid pattern.\n"
            "Help: The pattern either fails to parse or contains error. "
            "Please refer to pattern syntax guide.\n"
            "See also: https://ast-grep.github.io/guide/pattern-syntax.html"
            "\n\n✖ Caused by\n╰▻ No AST root is detected. Please check the "
            "pattern source ``.\n\n",
        ),
        (
            "printf 'console.log(1)\\377' | "
            "ast-grep run --stdin -p 'console.log($A)' -l ts",
            1,
            "Error: stream did not contain valid UTF-8\n",
        ),
    ],
    ids=[
        "no-project",
        "stdin-without-lang",
        "stdin-scan-without-rule",
        "rule-not-utf8",
        "missing-rule-file",
        "rule-name-taken-literally",
        "rule-file-is-a-directory",
        "missing-config-file",
        "broken-project-fails-any-verb",
        "rule-without-language",
        "rule-in-an-unknown-language",
        "rule-with-an-empty-pattern",
        "kind-that-does-not-parse",
        "empty-pattern",
        "stdin-not-utf8",
    ],
)
async def test_an_error_answers_with_ast_grep_s_block(
    repo, line, code, stderr
):
    assert await shell(repo, line) == (code, "", stderr)


# ast-grep 0.51.3 knows these languages; this build has no grammar for
# them, so it refuses rather than find nothing.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stderr",
    [
        (
            "ast-grep run -p x -l Kotlin src",
            "ast-grep: unsupported language: Kotlin\n",
        ),
        (
            "ast-grep scan --inline-rules '{id: x, language: kt, "
            "rule: {pattern: a}}' src",
            "ast-grep: unsupported language: kt\n",
        ),
        (
            "printf 'x' > tool.sh && ast-grep run -p x tool.sh",
            "ast-grep: unsupported language: sh\n",
        ),
    ],
    ids=["lang", "rule", "file"],
)
async def test_a_language_without_a_grammar_is_refused(repo, line, stderr):
    assert await shell(repo, line) == (2, "", stderr)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "ast-grep run -p 'console.log(' -l ts src",
        "ast-grep run -p 'console.log(' -l ts --files-with-matches src",
    ],
    ids=["lines", "files"],
)
async def test_a_pattern_with_an_error_node_that_matches_nothing_warns(
    repo, line
):
    # ast-grep 0.51.3's soft error: a warning, and the run succeeds.
    assert await shell(repo, line) == (
        0,
        "",
        "Warning: Pattern contains an ERROR node and may cause unexpected "
        "results.\nHelp: ast-grep parsed the pattern but it matched nothing "
        "in this run. Try using playground to refine the pattern.\n"
        "See also: https://ast-grep.github.io/playground.html\n\n",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "ast-grep run -p 'console.log($A)' --selector call_expression -l ts src",
        "ast-grep run -p 'console.log(42)' --strictness ast -l ts src",
    ],
    ids=["selector", "strictness"],
)
async def test_a_selector_or_a_strictness_narrows_a_pattern(repo, line):
    assert await shell(repo, line) == (0, "src/a.ts:2:  console.log(42)\n", "")


@pytest.mark.asyncio
async def test_standard_input_leaves_the_paths_unread(repo):
    assert await shell(
        repo,
        "printf 'print(1)' | ast-grep run --stdin -p 'print($A)' -l py src",
    ) == (0, "STDIN:1:print(1)\n", "")


@pytest.mark.asyncio
async def test_files_with_matches_lists_a_rewrite_s_files_untouched(repo):
    assert await shell(
        repo,
        "ast-grep run -p 'console.log($A)' -r 'emit($A)' --files-with-matches "
        "-l ts src && cat src/a.ts",
    ) == (0, "src/a.ts\nexport function main() {\n  console.log(42)\n}\n", "")


@pytest.mark.asyncio
async def test_a_file_that_is_not_utf8_is_skipped_and_an_outline_says_so(repo):
    # ast-grep 0.51.3 drops such a file from a run or a scan without a
    # word; an outline reports it and goes on.
    assert await shell(
        repo,
        "printf 'console.log(1)\\377' > src/bad.ts && "
        "ast-grep run -p 'console.log($A)' -l ts src/bad.ts",
    ) == (1, "", "")
    assert await shell(repo, "ast-grep scan --report-style short src") == (
        0,
        "src/a.ts:2:3: warning[log]: log 42\n",
        "",
    )
    assert await shell(
        repo,
        "printf 'def f(): pass\\377' > bad.py && "
        "ast-grep outline ./bad.py src/b.py",
    ) == (
        0,
        "src/b.py\n1: def main():\n",
        "ERROR: Cannot extract outline from ./bad.py: Cannot read file "
        "./bad.py: stream did not contain valid UTF-8\n",
    )
    assert await shell(
        repo,
        "printf '\\377' > bad.sh && ast-grep outline bad.sh --items all",
    ) == (
        0,
        "nothing found\n",
        "ERROR: Cannot extract outline from bad.sh: Cannot read file "
        "bad.sh: stream did not contain valid UTF-8\n",
    )


@pytest.mark.asyncio
async def test_a_project_asking_for_more_than_rule_dirs(repo):
    # Every verb reads the project, but only a scan of its rules needs
    # what this build leaves out.
    assert await shell(
        repo,
        "printf 'ruleDirs: [rules]\\nutilDirs: [utils]\\n' > sgconfig.yml && "
        "ast-grep run -p 'console.log($A)' -l ts src",
    ) == (0, "src/a.ts:2:  console.log(42)\n", "")
    assert await shell(repo, "ast-grep scan src") == (
        2,
        "",
        "ast-grep: this build supports project ruleDirs only\n",
    )


@pytest.mark.asyncio
async def test_a_null_util_dirs_reads_as_one_left_out(repo):
    assert await shell(
        repo,
        "printf 'ruleDirs: [rules]\\nutilDirs: null\\n' > sgconfig.yml && "
        "ast-grep scan --report-style short src",
    ) == (0, "src/a.ts:2:3: warning[log]: log 42\n", "")


# As ast-grep 0.51.3 answers: it reads standard input before it looks at
# the rules, so an empty rule stream finds nothing in input that is UTF-8
# and still refuses input that is not.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,answer",
    [
        ("printf 'x' | ast-grep scan --stdin --inline-rules ''", (0, "", "")),
        (
            "printf 'x' | ast-grep scan --stdin --inline-rules null",
            (0, "", ""),
        ),
        (
            "printf '\\377' | ast-grep scan --stdin --inline-rules ''",
            (1, "", "Error: stream did not contain valid UTF-8\n"),
        ),
        (
            "printf '\\377' | ast-grep scan --stdin --inline-rules null",
            (1, "", "Error: stream did not contain valid UTF-8\n"),
        ),
    ],
    ids=["empty", "null", "empty-not-utf8", "null-not-utf8"],
)
async def test_an_empty_rule_stream_scans_standard_input_for_nothing(
    repo, line, answer
):
    assert await shell(repo, line) == answer


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    [
        "ast-grep -p 'emit($A)' -r 'log($A)' -U /ro",
        "ast-grep run -p 'emit($A)' -r 'log($A)' -Ul ts /ro",
    ],
    ids=["update", "update-clustered-with-lang"],
)
async def test_an_update_into_a_read_only_mount_is_refused(line):
    # -U is a write however it is spelled, clustered with -l included.
    ro = RAMVFS()
    ro.accessor.store.files["/a.ts"] = b"emit(1)\n"
    ws = Workspace(
        {"/repo": RAMVFS(), "/ro": Mount(vfs=ro, mode=MountMode.READ)},
        mode=MountMode.WRITE,
    )
    ws.register_cli("ast-grep", AST_GREP, {})
    try:
        io = await ws.shell(line)
        assert io.exit_code == 1
        assert (await materialize(io.stderr)).decode() == (
            "ast-grep run: /ro/a.ts: Read-only file system\n"
        )
        assert ro.accessor.store.files["/a.ts"] == b"emit(1)\n"
    finally:
        await ws.close()


def test_a_failure_with_no_errno_is_worded_as_itself():
    assert _os_error(ValueError("not a file")) == "not a file"


# As ast-grep 0.51.3 loads rules and globs: 6 for a rule directory it
# cannot walk, 8 for a duplicate id or a rule that does not parse, 9 for a
# glob that does not build.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,code,stderr",
    [
        (
            "ast-grep scan --inline-rules '{id: x, language: ts, "
            'rule: {pattern: a}, files: ["["]}\' src',
            9,
            "Error: Cannot parse glob pattern in config\n"
            "Help: The pattern in files/ignore is not a valid glob. "
            "Please refer to doc and fix the error.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ error parsing glob '[': unclosed character "
            "class; missing ']'\n\n",
        ),
        (
            "ast-grep run -p x --globs '[' src",
            9,
            "Error: Cannot build glob from CLI flag\n"
            "Help: The patterns in --globs is invalid. "
            "Please refer to doc and fix the error.\n"
            "See also: https://ast-grep.github.io/reference/cli.html\n\n"
            "✖ Caused by\n╰▻ error parsing glob '[': unclosed character "
            "class; missing ']'\n\n",
        ),
        (
            "printf 'ruleDirs: [nope]\\n' > sgconfig.yml && ast-grep scan src",
            6,
            "Error: Cannot read rule directory /repo/nope\n"
            "Help: The rule directory cannot be read or traversed\n\n"
            "✖ Caused by\n╰▻ /repo/nope: IO error for operation on "
            "/repo/nope: No such file or directory (os error 2)\n\n",
        ),
        (
            "printf 'ruleDirs: [rules, rules/log.yml]\\n' > sgconfig.yml && "
            "ast-grep scan src",
            8,
            "Error: Duplicate rule id `log` is found\n"
            "Help: Multiple rule files have the same id. "
            "Please add a unique `id` field to each rule.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n",
        ),
        (
            "printf 'ruleDirs: [src/a.ts]\\n' > sgconfig.yml && "
            "ast-grep scan src",
            8,
            "Error: Cannot parse rule /repo/src/a.ts\n"
            "Help: The file is not a valid ast-grep rule. "
            "Please refer to doc and fix the error.\n"
            "See also: https://ast-grep.github.io/guide/rule-config.html\n\n"
            "✖ Caused by\n╰▻ Fail to parse yaml as RuleConfig\n"
            "╰▻ error: line 1 column 1: expected mapping start\n"
            " --> <input>:1:1\n  |\n1 | export function main() {\n"
            "  | ^ expected mapping start\n2 |   console.log(42)\n3 | }\n"
            "  |\n\n",
        ),
    ],
    ids=[
        "rule-glob",
        "globs-flag",
        "missing-rule-directory",
        "duplicate-rule-id",
        "rule-directory-that-is-not-a-rule",
    ],
)
async def test_loading_rules_and_globs_refuses_as_ast_grep_does(
    repo, line, code, stderr
):
    assert await shell(repo, line) == (code, "", stderr)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        (
            "printf 'x' | ast-grep run --stdin -p x -l ts --globs '['",
            "STDIN:1:x\n",
        ),
        (
            "printf 'x' | ast-grep scan --stdin --inline-rules '{id: x, "
            'language: ts, rule: {pattern: a}, files: ["["]}\'',
            "",
        ),
    ],
    ids=["globs-flag", "rule-glob"],
)
async def test_standard_input_never_builds_a_glob(repo, line, stdout):
    # ast-grep 0.51.3 walks nothing for standard input, so neither the
    # line's globs nor a rule's are built.
    assert await shell(repo, line) == (0, stdout, "")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        (
            "printf '{language: ts, severity: warning, message: m, rule: "
            "{pattern: console.log($A)}}' > noid.yml && "
            "ast-grep scan --report-style short -r noid.yml src",
            "src/a.ts:2:3: warning[noid]: m\n",
        ),
        (
            "printf '{language: ts, severity: info, message: n, rule: "
            "{pattern: zzz}}\\n---\\n{language: ts, severity: warning, "
            "message: m, rule: {pattern: console.log($A)}}\\n' > two.yml && "
            "ast-grep scan --report-style short -r two.yml src",
            "src/a.ts:2:3: warning[two-1]: m\n",
        ),
        (
            "printf '{language: ts, severity: warning, message: m, rule: "
            "{pattern: console.log($A)}}\\n' > rules/log.yml && "
            "ast-grep scan --report-style short src",
            "src/a.ts:2:3: warning[log]: m\n",
        ),
        (
            "ast-grep scan --report-style short --inline-rules '{language: "
            "ts, severity: warning, message: m, rule: {pattern: "
            "console.log($A)}}' src",
            "src/a.ts:2:3: warning: m\n",
        ),
        (
            "printf '{language: ts, severity: warning, message: m, rule: "
            "{pattern: console.log($A)}}' > norule && "
            "ast-grep scan --report-style short -r norule src",
            "src/a.ts:2:3: warning[norule]: m\n",
        ),
        (
            "printf '{language: ts, severity: warning, message: m, rule: "
            "{pattern: console.log($A)}}' > .hidden.yml && "
            "ast-grep scan --report-style short -r .hidden.yml src",
            "src/a.ts:2:3: warning[.hidden]: m\n",
        ),
    ],
    ids=[
        "rule-file",
        "rule-file-of-two",
        "project-rule",
        "inline",
        "rule-file-without-extension",
        "hidden-rule-file",
    ],
)
async def test_a_rule_without_an_id_is_named_after_its_file(
    repo, line, stdout
):
    # As ast-grep 0.51.3's read_rule_file names it: the file's stem, with
    # the rule's index once a file holds more; inline rules stay unnamed.
    assert await shell(repo, line) == (0, stdout, "")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stdout",
    [
        (
            "mv sgconfig.yml sgconfig.yaml && "
            "ast-grep scan --report-style short src",
            "src/a.ts:2:3: warning[log]: log 42\n",
        ),
        (
            "printf 'ruleDirs: []\\n' > sgconfig.yaml && "
            "ast-grep scan --report-style short src",
            "src/a.ts:2:3: warning[log]: log 42\n",
        ),
        (
            "printf 'ruleDirs: [rules/log.yml]\\n' > sgconfig.yml && "
            "ast-grep scan --report-style short src",
            "src/a.ts:2:3: warning[log]: log 42\n",
        ),
        ("printf 'utilDirs: []\\n' > sgconfig.yml && ast-grep scan src", ""),
    ],
    ids=[
        "sgconfig-yaml",
        "sgconfig-yml-first",
        "rule-directory-that-is-a-file",
        "no-rule-directories",
    ],
)
async def test_a_project_is_found_and_read_as_ast_grep_reads_it(
    repo, line, stdout
):
    assert await shell(repo, line) == (0, stdout, "")


@pytest.mark.asyncio
async def test_a_run_without_a_path_walks_the_working_directory(repo):
    assert await shell(
        repo, "cd src && ast-grep run -p 'console.log($A)' -l ts"
    ) == (0, "a.ts:2:  console.log(42)\n", "")


@pytest.mark.asyncio
async def test_a_file_of_no_language_ast_grep_knows_is_passed_over(repo):
    assert await shell(
        repo, "printf 'x' > noext && ast-grep run -p x noext"
    ) == (
        1,
        "",
        "",
    )


@pytest.mark.asyncio
async def test_a_pattern_whose_fixed_text_is_not_plain_ascii_still_matches(
    repo,
):
    # No mount search is asked for such text; every file is parsed.
    assert await shell(
        repo,
        "printf 'log(\"é\")\\n' > src/u.ts && ast-grep run -p 'log(\"é\")' src",
    ) == (0, 'src/u.ts:1:log("é")\n', "")


@pytest.mark.asyncio
async def test_a_pattern_no_inferred_language_parses_skips_every_file(repo):
    # With no language given, ast-grep 0.51.3 skips each file whose
    # language cannot build the pattern, without a word.
    assert await shell(repo, "ast-grep run -p '' src") == (1, "", "")


@pytest.mark.asyncio
async def test_an_ignore_entry_that_is_a_directory_ignores_nothing(repo):
    assert await shell(
        repo,
        "mkdir -p ig/.ignore && echo 'emit(1)' > ig/a.ts && "
        "ast-grep run -p 'emit($A)' ig",
    ) == (0, "ig/a.ts:1:emit(1)\n", "")


class _Unreadable:
    async def is_file(self, path: PathSpec) -> bool:
        raise PermissionError(13, "Permission denied")

    async def dispatch(
        self, op: str, path: PathSpec
    ) -> tuple[list[str], None]:
        raise PermissionError(13, "Permission denied")


@pytest.mark.asyncio
async def test_an_ignore_file_that_cannot_be_read_is_passed_over():
    # ast-grep's walker goes on past an ignore file or a directory it
    # cannot read.
    reader = _FilesReader(cast(Files, _Unreadable()), 1024)
    assert await reader.read("/repo/.ignore") is None
    assert await reader.names("/repo") is None


@pytest.mark.asyncio
async def test_a_file_larger_than_the_memory_cap_is_refused():
    ram = RAMVFS()
    ws = Workspace({"/repo": ram}, mode=MountMode.WRITE)
    ws.register_cli("ast-grep", AST_GREP, {"max_memory": "7MB"})
    try:
        await ws.shell("echo 'emit(1)' > /repo/big.ts")
        ram.accessor.store.files["/big.ts"] = b"x" * (8 * 1024**2)
        io = await ws.shell(
            "cd /repo && ast-grep run -p 'emit($A)' -l ts big.ts"
        )
        assert io.exit_code == 1
        assert (await materialize(io.stderr)).decode() == (
            "ast-grep run: memory exhausted\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stderr",
    [
        (
            "printf 'ruleDirs: []\\n' > sgconfig.yml && "
            "ast-grep run -p 'log($A)' src",
            "ast-grep run: memory exhausted\n",
        ),
        (
            "ast-grep scan --inline-rules '{id: x, language: ts, "
            "rule: {pattern: a}}' src",
            "ast-grep scan: memory exhausted\n",
        ),
        (
            "ast-grep run -p 'log($A)' -l ts src",
            "ast-grep run: memory exhausted\n",
        ),
        ("ast-grep run -p 'log($A)' src", "ast-grep run: memory exhausted\n"),
        (
            "ast-grep run -p 'log($A)' --selector call_expression src",
            "ast-grep run: memory exhausted\n",
        ),
    ],
    ids=["project", "rules", "matcher", "literal", "file"],
)
async def test_a_workspace_too_small_for_the_parser_runs_out_of_memory(
    line, stderr
):
    # Each request of the engine needs more than this budget leaves, and
    # none of them words the failure as ast-grep's own.
    ws = Workspace({"/repo": RAMVFS()}, mode=MountMode.WRITE, max_memory="2MB")
    ws.register_cli("ast-grep", AST_GREP, {})
    try:
        await ws.shell(
            "mkdir -p /repo/src && printf 'log(1)\\n' > /repo/src/a.ts"
        )
        io = await ws.shell(f"cd /repo && {line}")
        assert io.exit_code == 1
        assert (await materialize(io.stderr)).decode() == stderr
    finally:
        await ws.close()


# What an outline reports for a file it cannot read is held with what it
# prints, so the room the next parse is given shrinks by the report's
# bytes, as it does by a printed line's: of two files that are not UTF-8,
# the second is parsed in exactly the first report's bytes less room.
@pytest.mark.asyncio
async def test_an_outline_counts_what_it_reports_against_memory(
    repo, monkeypatch
):
    rooms: list[int] = []
    real = process

    def recorded(
        options: dict[str, JsonValue], data: bytes, room: int, max_memory: int
    ) -> Reply:
        if options["verb"] == "outline":
            rooms.append(room)
        return real(options, data, room, max_memory)

    monkeypatch.setattr(
        "mirage.commands.cli.builtin.ast_grep.process", recorded
    )
    code, out, err = await shell(
        repo,
        "mkdir bad && printf '\\377' > bad/x.py && printf '\\377' > bad/y.py "
        "&& ast-grep outline bad",
    )
    first = err.splitlines(keepends=True)[0]
    assert (code, out) == (0, "nothing found\n")
    assert first.startswith("ERROR: Cannot extract outline from bad/x.py")
    assert rooms[0] - rooms[1] == len(first.encode())


class _FailingRAM(RAMVFS):
    def read(self, path: PathSpec, offset: int = 0, size: int | None = None):
        if path.virtual.endswith("bad.yml"):
            raise RuntimeError("disk on fire")
        return super().read(path, offset, size)

    async def stat(self, path: PathSpec) -> FileStat:
        if path.virtual.endswith("/broken"):
            raise RuntimeError("disk on fire")
        return await super().stat(path)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line,stderr",
    [
        (
            "ast-grep run -p x -l ts -c bad.yml src",
            "ast-grep run: disk on fire\n",
        ),
        (
            "printf 'ruleDirs: [broken]\\n' > sgconfig.yml && ast-grep scan src",
            "ast-grep scan: disk on fire\n",
        ),
    ],
    ids=["config-read", "rule-directory-stat"],
)
async def test_a_failure_that_is_not_an_os_error_is_not_reworded(line, stderr):
    # Only what Rust's io::Error would say is worded as ast-grep's block.
    ws = Workspace({"/repo": _FailingRAM()}, mode=MountMode.WRITE)
    ws.register_cli("ast-grep", AST_GREP, {})
    try:
        await ws.shell(
            "mkdir -p /repo/src && printf 'log(1)\\n' > /repo/src/a.ts && "
            "printf 'x' > /repo/bad.yml"
        )
        io = await ws.shell(f"cd /repo && {line}")
        assert io.exit_code == 1
        assert (await materialize(io.stderr)).decode() == stderr
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_verb_called_without_workspace_files_fails():
    with pytest.raises(RuntimeError, match="ast-grep needs workspace files"):
        await AST_GREP.handlers["run"].fn(NOOPAccessor(), [], [], Context())


@pytest.mark.asyncio
async def test_a_matcher_with_neither_pattern_nor_kind_is_refused_as_itself():
    # The line's grammar never lets one through; the engine's own words
    # stand if one ever does.
    run = AST_GREP.spec.subcommands[0]
    with pytest.raises(UsageError) as caught:
        await _check_matcher("TypeScript", FlagView({}, run), 16 * 1024**2)
    assert str(caught.value) == "ast-grep: a pattern or a kind is required"


@pytest.mark.asyncio
async def test_ast_grep_leaves_the_machine_above_the_mount_asleep():
    files = FakeFiles(
        {"/.ignore": b"a.py\n", "/sgconfig.yml": b"ruleDirs: [\n"}
    )
    box = ScriptedMachine("box", files.answer)
    ws = Workspace(
        {"/": MachineVFS(MachineVFSConfig(root="/")), "/workspace": RAMVFS()},
        mode=MountMode.WRITE,
        machines={"box": box},
        env={"PATH": "/usr/bin"},
    )
    try:
        ws.register_cli("ast-grep", AST_GREP, {})
        setup = await ws.shell(
            "mkdir /workspace/d && printf 'print(1)\\n' > /workspace/d/a.py"
            " && printf 'print(2)\\n' > /workspace/d/b.py"
        )
        assert setup.exit_code == 0
        before = box.exec_calls
        result = await ws.shell(
            "ast-grep run -l py -p 'print($A)' --files-with-matches d",
            cwd="/workspace",
        )
        assert await result.stderr_str() == ""
        assert result.exit_code == 0
        assert sorted((await result.stdout_str()).splitlines()) == [
            "d/a.py",
            "d/b.py",
        ]
        assert box.exec_calls == before
    finally:
        await ws.close()
