// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { unnamedFsError } from '../../../../errors/fs.ts'
import { answeringFiles } from '../../../../test-utils.ts'
import { ConfigClient } from '../../../../core/api/base.ts'
import type { ByteSource } from '../../../../io/types.ts'
import { MountMode, PathSpec, type FileStat } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import type { Handed } from '../../../../vfs/types.ts'
import type { Context } from '../../../config.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { processor } from './engine.ts'
import { Mount } from '../../../../workspace/mount/spec.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { AstGrepConfig } from './config.ts'
import { AST_GREP, checkMatcher, osError, walkOf } from './index.ts'
import type * as Engine from './engine.ts'

// The room each outline parse is given; every request still runs.
const { rooms } = vi.hoisted(() => ({ rooms: [] as number[] }))
vi.mock('./engine.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof Engine>()
  return {
    ...actual,
    processor: (maxMemory: number, signal?: AbortSignal) => {
      const real = actual.processor(maxMemory, signal)
      return <V extends string>(options: Engine.Request<V>, data: Uint8Array, room: number) => {
        if (options.verb === 'outline') rooms.push(room)
        return real(options, data, room)
      }
    },
  }
})

const DEC = new TextDecoder()

// The repository integ/cli/ast_grep.json sets up, whose goldens both hosts
// print: a TypeScript, a Python and a JSX source, a rule, and a project. A
// setup that fails stops the test, so a search over a missing file never
// passes as one that found nothing.
const SETUP =
  'cd /repo && mkdir -p src rules && ' +
  "printf 'export function main() {\\n  console.log(42)\\n}\\n' > src/a.ts && " +
  "printf 'def main():\\n    print(42)\\n' > src/b.py && " +
  "printf 'console.log(42)\\n' > src/c.jsx && " +
  "printf '%s\\n' '{id: log, language: TypeScript, severity: warning, " +
  "message: log $A, rule: {pattern: console.log($A)}, fix: emit($A)}' " +
  "> rules/log.yml && printf 'ruleDirs: [rules]\\n' > sgconfig.yml"

let ws: Workspace

beforeEach(async () => {
  ws = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  ws.registerCli('ast-grep', AST_GREP, {})
  const io = await ws.shell(SETUP)
  expect(io.exitCode, DEC.decode(io.stderr)).toBe(0)
})

afterEach(async () => {
  await ws.close()
})

async function shell(line: string): Promise<[number, string, string]> {
  const io = await ws.shell(`cd /repo && ${line}`)
  return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
}

it.each([
  ['pattern', "ast-grep -p 'console.log($A)' -l ts src", 'src/a.ts:2:  console.log(42)\n'],
  ['kind', 'ast-grep run -k function_definition -l py --files-with-matches src', 'src/b.py\n'],
  ['globs', "ast-grep -p 'console.log($A)' --globs '*.jsx' src", 'src/c.jsx:1:console.log(42)\n'],
  ['project', 'ast-grep scan --report-style short src', 'src/a.ts:2:3: warning[log]: log 42\n'],
  [
    'rule',
    'ast-grep scan -r rules/log.yml --report-style short src/a.ts',
    'src/a.ts:2:3: warning[log]: log 42\n',
  ],
  [
    'inline',
    "ast-grep scan --inline-rules '{id: log, language: TypeScript, severity: warning, message: log $A, rule: {pattern: console.log($A)}}' --report-style short src/a.ts",
    'src/a.ts:2:3: warning[log]: log 42\n',
  ],
  ['stdin', "printf 'print(42)\\n' | ast-grep -l py --stdin -p 'print($A)'", 'STDIN:1:print(42)\n'],
  ['outline', 'ast-grep outline src/b.py --match main', 'src/b.py\n1: def main():\n'],
  [
    'outline-symbols',
    "ast-grep outline src/b.py --items all --view expanded --type 'FUNCTION, enum-member, Type_parameter' --match main",
    'src/b.py\n1: def main():\n',
  ],
])('prints a search like the integ goldens: %s', async (_name, line, stdout) => {
  expect(await shell(line)).toEqual([0, stdout, ''])
})

it('previews a rewrite without --update-all', async () => {
  const [code, out] = await shell(
    "ast-grep -p 'console.log($A)' -r 'emit($A)' -l ts src && cat src/a.ts",
  )
  expect(code).toBe(0)
  expect(out).toBe(
    'src/a.ts\n@@ -0,3 +0,3 @@\n1 1│ export function main() {\n' +
      '2  │-  console.log(42)\n  2│+  emit(42)\n3 3│ }\n' +
      'export function main() {\n  console.log(42)\n}\n',
  )
})

it('writes the rewrite back with --update-all', async () => {
  expect(
    await shell("ast-grep run -p 'console.log($A)' -l js -r 'emit($A)' -U src && cat src/c.jsx"),
  ).toEqual([0, 'emit(42)\n', 'Applied 1 changes\n'])
  expect(await shell('ast-grep scan -r rules/log.yml -U src && cat src/a.ts')).toEqual([
    0,
    'export function main() {\n  emit(42)\n}\n',
    'Applied 1 changes\n',
  ])
})

it('prints the rewrite of stdin', async () => {
  // ast-grep 0.51.3 prints the rewritten source and then a newline of its
  // own, so the source's last newline leaves a blank line.
  expect(
    await shell("printf 'print(1)\\n' | ast-grep -l py --stdin -p 'print($A)' -r 'log($A)' -U"),
  ).toEqual([0, 'log(1)\n\n', 'Applied 1 changes\n'])
})

it('exits one without a match', async () => {
  expect(await shell("ast-grep run -p 'missing($A)' -l ts src")).toEqual([1, '', ''])
})

it('fails a scan an error rule matches', async () => {
  const [code, out, err] = await shell(
    "printf '%s\\n' '{id: e, language: Ts, severity: error, message: found, rule: {pattern: \"console.log($A)\"}}' > rules/e.yml && " +
      'ast-grep scan -r rules/e.yml --report-style short src/a.ts',
  )
  expect(code).toBe(1)
  expect(out).toBe('src/a.ts:2:3: error[e]: found\n')
  expect(err.startsWith('Error: 1 error(s) found in code.\n')).toBe(true)
})

it("outlines each language's structure", async () => {
  const [code, out] = await shell(
    "mkdir -p outl && printf 'import os\\nfrom x import y\\n\\nclass A:\\n    def m(self): pass\\n    def _p(self): pass\\n\\ndef f():\\n    pass\\n' > outl/a.py && " +
      "printf 'export class C { m() {} private p() {} }\\n' > outl/c.ts && " +
      "printf 'use std::fmt;\\n\\npub struct S {\\n    pub a: u32,\\n    b: u8,\\n}\\n\\nimpl S {\\n    pub fn new() -> Self { S { a: 0, b: 0 } }\\n    fn hidden(&self) {}\\n}\\n\\nfn f() {}\\n' > outl/s.rs && " +
      'touch outl/empty.py && ast-grep outline --items all outl/a.py && ' +
      'ast-grep outline --items imports outl/a.py && ' +
      'ast-grep outline --pub-members --view expanded outl/c.ts && ' +
      'ast-grep outline outl/s.rs && ' +
      'ast-grep outline --items exports outl/s.rs && ' +
      'ast-grep outline outl/empty.py',
  )
  expect(code).toBe(0)
  expect(out).toBe(
    'outl/a.py\n1: import os\n2: from x import y\n4: class A:\n     method: m, _p\n8: def f():\n' +
      'outl/a.py\n1: import os\n2: from x import y\n' +
      'outl/c.ts\n1: export class C { m() {} private p() {} }\n1:   m() {}\n' +
      'outl/s.rs\n 3: pub struct S\n      field: a, b\n 8: impl S\n      method: new, hidden\n13: fn f()\n' +
      'outl/s.rs\n3: pub struct S\n     field: a, b\n9: pub fn new() -> Self\n' +
      'nothing found\n',
  )
})

it.each([
  [
    'outline files',
    'ast-grep outline polyglot/Counter.java polyglot/meter.go',
    'polyglot/Counter.java\n' +
      '1: public class Counter {\n' +
      '     method: read\n     constructor: Counter\n     field: value\n' +
      '8: interface Reader {}\n\n' +
      'polyglot/meter.go\n' +
      ' 3: type Meter struct {\n      field: value\n' +
      ' 7: type Reader interface {\n      method: Value\n' +
      '11: func (m Meter) Value() int { return m.value }\n' +
      '12: func Report() { println(7) }\n',
    '',
  ],
  [
    'outline folder',
    'ast-grep outline polyglot',
    'polyglot/Counter.java\nclass: Counter\n\n' +
      'polyglot/meter.go\nstruct: Meter\ninterface: Reader\nfunction: Report\nmethod: Value\n\n' +
      'polyglot/sample.ts\nfunction: main\n',
    '',
  ],
  [
    'java',
    "ast-grep run --lang java -p 'return $VALUE;' polyglot/Counter.java",
    'polyglot/Counter.java:5:        return value;\n',
    '',
  ],
  [
    'go',
    "ast-grep run --lang go -p 'println($VALUE)' polyglot",
    'polyglot/meter.go:12:func Report() { println(7) }\n',
    '',
  ],
  [
    'golang rewrite',
    "ast-grep run --lang golang -p 'println($VALUE)' -r 'print($VALUE)' " +
      '-U polyglot/meter.go && tail -n 1 polyglot/meter.go',
    'func Report() { print(7) }\n',
    'Applied 1 changes\n',
  ],
  [
    'scan',
    'ast-grep scan -r rules/returns.yml --report-style short polyglot',
    'polyglot/Counter.java:5:9: warning[returns]: found\n',
    '',
  ],
])('supports Java and Go: %s', async (_name, line, stdout, stderr) => {
  expect(
    await shell(
      'mkdir -p polyglot && ' +
        "printf 'public class Counter {\\n    private int value;\\n" +
        '    public Counter(int value) { this.value = value; }\\n' +
        '    public int read() {\\n        return value;\\n    }\\n}\\n' +
        "interface Reader {}\\n' > polyglot/Counter.java && " +
        "printf 'package demo\\n\\ntype Meter struct {\\n    value int\\n}\\n\\n" +
        'type Reader interface {\\n    Value() int\\n}\\n\\n' +
        'func (m Meter) Value() int { return m.value }\\n' +
        "func Report() { println(7) }\\n' > polyglot/meter.go && " +
        'cp src/a.ts polyglot/sample.ts && ' +
        "printf '%s\\n' '{id: returns, language: Java, severity: warning, " +
        'message: found, rule: {pattern: "return $VALUE;"}}\' > rules/returns.yml',
    ),
  ).toEqual([0, '', ''])
  expect(await shell(line)).toEqual([0, stdout, stderr])
})

it('hides what an ignore file names until --no-ignore', async () => {
  const [code, out, err] = await shell(
    "mkdir -p ignored && echo 'skip.ts' > ignored/.ignore && echo 'emit(99)' > ignored/skip.ts && " +
      "echo 'emit(42)' > ignored/keep.ts && ast-grep -p 'emit($A)' -r 'log($A)' -U ignored && " +
      "cat ignored/skip.ts ignored/keep.ts; ast-grep -p 'emit($A)' --no-ignore dot ignored",
  )
  expect([code, err]).toEqual([0, 'Applied 1 changes\n'])
  expect(out).toBe('emit(99)\nlog(42)\nignored/skip.ts:1:emit(99)\n')
})

it('keeps a project rule to its files and suppressions', async () => {
  const [code, out] = await shell(
    'printf \'%s\\n\' \'{id: keep, language: Ts, severity: warning, message: found, rule: {pattern: "log($A)"}, fix: "emit($A)", files: ["src/*.ts"], ignores: ["src/omit.ts"]}\' > rules/keep.yml && ' +
      "printf 'log(0) // ast-grep-ignore: keep\\nlog(1)\\n' > src/keep.ts && " +
      "printf 'log(2)\\n' > src/omit.ts && " +
      'ast-grep scan --report-style short src/keep.ts src/omit.ts && ' +
      'ast-grep scan -U src/keep.ts src/omit.ts && cat src/keep.ts src/omit.ts',
  )
  expect(code).toBe(0)
  expect(out).toBe(
    'src/keep.ts:2:1: warning[keep]: found\nlog(0) // ast-grep-ignore: keep\nemit(1)\nlog(2)\n',
  )
})

it('prints the lines of every match of a kind', async () => {
  expect(
    await shell(
      "printf 'foo(\\n  bar(),\\n  baz()\\n)\\n' > nested.ts && ast-grep run -k call_expression nested.ts",
    ),
  ).toEqual([0, 'nested.ts:1:foo(\nnested.ts:2:  bar(),\nnested.ts:3:  baz()\nnested.ts:4:)\n', ''])
})

it('puts a blank line between two outlines', async () => {
  // As ast-grep 0.51.3 prints them.
  expect(await shell('ast-grep outline src/b.py src/a.ts')).toEqual([
    0,
    'src/b.py\n1: def main():\n\nsrc/a.ts\n1: export function main() {\n',
    '',
  ])
})

it('takes the language of its rule for a stdin scan', async () => {
  // As ast-grep 0.51.3 prints it.
  expect(
    await shell(
      "printf 'console.log(1)\\n' | ast-grep scan -r rules/log.yml --stdin --report-style short",
    ),
  ).toEqual([0, 'STDIN:1:1: warning[log]: log 1\n', ''])
})

it('reads only the YAML in the rule dirs of a project', async () => {
  expect(
    await shell("printf 'notes' > rules/notes.md && ast-grep scan --report-style short src"),
  ).toEqual([0, 'src/a.ts:2:3: warning[log]: log 42\n', ''])
})

it('reads max_memory as a size', () => {
  expect(AstGrepConfig.parse({ maxMemory: '32MB' }).maxMemory).toBe(32 * 1024 ** 2)
  expect(() => AstGrepConfig.parse({ maxMemory: 'bogus' })).toThrow(
    'expected a byte count or a size such as 32MB',
  )
})

it("reads an ignore file's encoding and skips an unknown extension", async () => {
  expect(
    await shell(
      "mkdir -p encoded && printf '\\357\\273\\277hidden.ts\\r\\n#\\377\\r\\nseen.ts\\r\\n' > encoded/.ignore && " +
        "printf 'log(1)' > encoded/hidden.ts && printf 'log(2)' > encoded/seen.ts && " +
        "printf 'log(3)' > encoded/a.constructor && ast-grep -p 'log($X)' encoded",
    ),
  ).toEqual([0, 'encoded/seen.ts:1:log(2)\n', ''])
})

const MATCHER = '<--pattern <PATTERN>|--selector <KIND>|--strictness <STRICTNESS>|--kind <KIND>>'
const HELP = "For more information, try '--help'.\n"

// As ast-grep 0.51.3's clap grammar refuses each line, exit 2: the usage line
// names what a typed option requires, then the options typed, in order, then
// what another option's presence requires, with the matcher group in place of
// its members.
it.each([
  [
    'unknown-language',
    "ast-grep -l constructor -p 'log($X)' src",
    `error: invalid value 'constructor' for '--lang <LANG>': constructor is not supported!\n\n${HELP}`,
  ],
  [
    'update-without-rewrite',
    "ast-grep run -p 'a($B)' -U -l ts src",
    'error: the following required arguments were not provided:\n  --rewrite <FIX>\n\n' +
      `Usage: ast-grep run --update-all --lang <LANG> --rewrite <FIX> ${MATCHER} <PATHS>...\n\n${HELP}`,
  ],
  [
    'requires-before-the-line-then-required-if',
    'ast-grep run -U --debug-query --selector call src',
    'error: the following required arguments were not provided:\n' +
      '  --lang <LANG>\n  --pattern <PATTERN>\n  --rewrite <FIX>\n\n' +
      'Usage: ast-grep run --lang <LANG> --update-all --debug-query[=<format>] --rewrite <FIX> ' +
      `${MATCHER} <PATHS>...\n\n${HELP}`,
  ],
  [
    'pattern-and-kind',
    'ast-grep run -l ts -p a -k b src',
    "error: the argument '--pattern <PATTERN>' cannot be used with '--kind <KIND>'\n\n" +
      `Usage: ast-grep run --lang <LANG> ${MATCHER} <PATHS>...\n\n${HELP}`,
  ],
  [
    'matcher-and-rewrite-missing',
    'ast-grep run -U src',
    `error: the following required arguments were not provided:\n  --rewrite <FIX>\n  ${MATCHER}\n\n` +
      `Usage: ast-grep run --update-all --rewrite <FIX> ${MATCHER} <PATHS>...\n\n${HELP}`,
  ],
  [
    'files-with-matches-and-update',
    "ast-grep run --files-with-matches --globs '*.ts' -U src",
    "error: the argument '--files-with-matches' cannot be used with '--update-all'\n\n" +
      `Usage: ast-grep run --files-with-matches --globs <GLOBS> ${MATCHER} <PATHS>...\n\n${HELP}`,
  ],
  [
    'two-rule-sources',
    "ast-grep scan -r rules/log.yml --inline-rules '{id: x}' src",
    "error: the argument '--rule <RULE_FILE>' cannot be used with '--inline-rules <RULE_TEXT>'\n\n" +
      `Usage: ast-grep scan --rule <RULE_FILE> <PATHS>...\n\n${HELP}`,
  ],
  [
    'scan-has-no-lang',
    'ast-grep scan -l ts -r rules/log.yml src',
    "error: unexpected argument '-l' found\n\n  tip: to pass '-l' as a value, use '-- -l'\n\n" +
      `Usage: ast-grep scan [OPTIONS] [PATHS]...\n\n${HELP}`,
  ],
  [
    'unknown-option-after-a-pattern',
    'ast-grep run -p a --bogus src',
    "error: unexpected argument '--bogus' found\n\n  tip: to pass '--bogus' as a value, use '-- --bogus'\n\n" +
      `Usage: ast-grep run ${MATCHER} [PATHS]...\n\n${HELP}`,
  ],
  [
    'unknown-option-at-the-root',
    'ast-grep --bogus',
    `error: unexpected argument '--bogus' found\n\nUsage: ast-grep [OPTIONS] <COMMAND>\n\n${HELP}`,
  ],
  [
    'outline-stdin-without-lang',
    "printf 'def f(): pass' | ast-grep outline --stdin",
    'error: the following required arguments were not provided:\n  --lang <LANG>\n\n' +
      `Usage: ast-grep outline --stdin --lang <LANG> [PATHS]...\n\n${HELP}`,
  ],
])("answers a line clap refuses in clap's words: %s", async (_name, line, stderr) => {
  expect(await shell(line)).toEqual([2, '', stderr])
})

const SITE = 'https://ast-grep.github.io'
const PARSE_RULE_HELP =
  'Help: The file is not a valid ast-grep rule. Please refer to doc and fix the error.\n' +
  `See also: ${SITE}/guide/rule-config.html\n\n`
const READ_RULE_HELP =
  'Help: The rule file either does not exist or cannot be opened.\n' +
  `See also: ${SITE}/guide/rule-config.html\n\n`

// ast-grep 0.51.3's block for each error it ends a run with, at its exit
// code: 3 for what the line leaves out, 6 for a file it cannot read, 8 for one
// it cannot parse.
it.each([
  [
    'no-project',
    'rm sgconfig.yml && ast-grep scan src',
    3,
    'Error: No ast-grep project configuration is found.\n' +
      'Help: You need to create an ast-grep project for this command. Try `ast-grep new` to create one.\n' +
      `See also: ${SITE}/guide/scan-project.html\n\n`,
  ],
  [
    'stdin-without-lang',
    "printf 'x' | ast-grep run --stdin -p x",
    3,
    'Error: Language must be specified for code from StdIn.\n' +
      'Help: Please use `--lang` to specify the code language.\n' +
      `See also: ${SITE}/guide/tooling-overview.html#parse-code-from-stdin\n\n`,
  ],
  [
    'stdin-scan-without-rule',
    "printf 'console.log(1)' | ast-grep scan --stdin",
    3,
    'Error: Only one rule can scan code from StdIn.\n' +
      'Help: Please use `--rule path/to/rule.yml` to choose the rule.\n' +
      `See also: ${SITE}/guide/tooling-overview.html#parse-code-from-stdin\n\n`,
  ],
  [
    'rule-not-utf8',
    "printf '\\377' > invalid.yml && ast-grep scan -r invalid.yml src",
    6,
    `Error: Cannot read rule invalid.yml\n${READ_RULE_HELP}` +
      '✖ Caused by\n╰▻ stream did not contain valid UTF-8\n\n',
  ],
  [
    'missing-rule-file',
    'ast-grep scan -r nope.yml src',
    6,
    `Error: Cannot read rule nope.yml\n${READ_RULE_HELP}` +
      '✖ Caused by\n╰▻ No such file or directory (os error 2)\n\n',
  ],
  [
    'rule-name-taken-literally',
    "ast-grep scan -r 'cash$&.yml' src",
    6,
    `Error: Cannot read rule cash$&.yml\n${READ_RULE_HELP}` +
      '✖ Caused by\n╰▻ No such file or directory (os error 2)\n\n',
  ],
  [
    'rule-file-is-a-directory',
    'ast-grep scan -r rules src',
    6,
    `Error: Cannot read rule rules\n${READ_RULE_HELP}✖ Caused by\n╰▻ Is a directory (os error 21)\n\n`,
  ],
  [
    'missing-config-file',
    'ast-grep scan -c nope.yml src',
    6,
    'Error: Cannot read configuration.\n' +
      'Help: Please add an sgconfig.yml configuration file in the project root to run the scan command.\n' +
      `See also: ${SITE}/guide/rule-config.html\n\n` +
      '✖ Caused by\n╰▻ No such file or directory (os error 2)\n\n',
  ],
  [
    'broken-project-fails-any-verb',
    "printf 'ruleDirs: [' > sgconfig.yml && ast-grep run -p 'emit($A)' -l ts src",
    8,
    'Error: Cannot parse configuration\n' +
      'Help: The sgconfig.yml is not a valid configuration file. Please refer to doc and fix the error.\n' +
      `See also: ${SITE}/reference/sgconfig.html\n\n` +
      "✖ Caused by\n╰▻ error: line 1 column 11: unclosed bracket '['\n" +
      " --> <input>:1:11\n  |\n1 | ruleDirs: [\n  |           ^ unclosed bracket '['\n\n",
  ],
  [
    'rule-without-language',
    "ast-grep scan --inline-rules '{id: x}' src",
    8,
    `Error: Cannot parse rule INLINE_RULES\n${PARSE_RULE_HELP}` +
      '✖ Caused by\n╰▻ Fail to parse yaml as RuleConfig\n' +
      '╰▻ error: line 1 column 2: missing field `language`\n' +
      ' --> <input>:1:2\n  |\n1 | {id: x}\n  |  ^ missing field `language`\n\n',
  ],
  [
    'rule-in-an-unknown-language',
    "printf '{id: x, language: Cobol, rule: {pattern: a}}' > bad.yml && ast-grep scan -r bad.yml src",
    8,
    `Error: Cannot parse rule bad.yml\n${PARSE_RULE_HELP}` +
      '✖ Caused by\n╰▻ Fail to parse yaml as RuleConfig\n' +
      '╰▻ error: line 1 column 19: data did not match any variant of untagged enum SgLang\n' +
      ' --> <input>:1:19\n  |\n1 | {id: x, language: Cobol, rule: {pattern: a}}\n' +
      '  |                   ^ data did not match any variant of untagged enum SgLang\n\n',
  ],
  [
    'rule-with-an-empty-pattern',
    'printf \'{id: x, language: ts, rule: {pattern: ""}}\' > bad.yml && ast-grep scan -r bad.yml src',
    8,
    `Error: Cannot parse rule bad.yml\n${PARSE_RULE_HELP}` +
      '✖ Caused by\n╰▻ Fail to parse yaml as Rule.\n╰▻ `rule` is not configured correctly.\n' +
      '╰▻ Rule contains invalid pattern matcher.\n' +
      '╰▻ No AST root is detected. Please check the pattern source ``.\n\n',
  ],
  [
    'kind-that-does-not-parse',
    'ast-grep run -k nope -l ts src',
    8,
    'Error: Cannot parse kind as a valid selector.\n' +
      "Help: Please refer to ast-grep's ESQuery selector guide.\n" +
      `See also: ${SITE}/reference/rule/esquery.html\n\n` +
      '✖ Caused by\n╰▻ Invalid Kind\n╰▻ Kind `nope` is invalid.\n\n',
  ],
  [
    'empty-pattern',
    "ast-grep run -p '' -l ts src",
    8,
    'Error: Cannot parse query as a valid pattern.\n' +
      'Help: The pattern either fails to parse or contains error. Please refer to pattern syntax guide.\n' +
      `See also: ${SITE}/guide/pattern-syntax.html\n\n` +
      '✖ Caused by\n╰▻ No AST root is detected. Please check the pattern source ``.\n\n',
  ],
  [
    'stdin-not-utf8',
    "printf 'console.log(1)\\377' | ast-grep run --stdin -p 'console.log($A)' -l ts",
    1,
    'Error: stream did not contain valid UTF-8\n',
  ],
])("answers an error with ast-grep's block: %s", async (_name, line, code, stderr) => {
  expect(await shell(line)).toEqual([code, '', stderr])
})

// ast-grep 0.51.3 knows these languages; this build has no grammar for them,
// so it refuses rather than find nothing.
it.each([
  ['lang', 'ast-grep run -p x -l Kotlin src', 'ast-grep: unsupported language: Kotlin\n'],
  [
    'rule',
    "ast-grep scan --inline-rules '{id: x, language: kt, rule: {pattern: a}}' src",
    'ast-grep: unsupported language: kt\n',
  ],
  [
    'file',
    "printf 'x' > tool.sh && ast-grep run -p x tool.sh",
    'ast-grep: unsupported language: sh\n',
  ],
])('refuses a language without a grammar: %s', async (_name, line, stderr) => {
  expect(await shell(line)).toEqual([2, '', stderr])
})

it.each([
  ['lines', "ast-grep run -p 'console.log(' -l ts src"],
  ['files', "ast-grep run -p 'console.log(' -l ts --files-with-matches src"],
])('warns when a pattern with an ERROR node matches nothing: %s', async (_name, line) => {
  // ast-grep 0.51.3's soft error: a warning, and the run succeeds.
  expect(await shell(line)).toEqual([
    0,
    '',
    'Warning: Pattern contains an ERROR node and may cause unexpected results.\n' +
      'Help: ast-grep parsed the pattern but it matched nothing in this run. Try using playground to refine the pattern.\n' +
      `See also: ${SITE}/playground.html\n\n`,
  ])
})

it.each([
  ['selector', "ast-grep run -p 'console.log($A)' --selector call_expression -l ts src"],
  ['strictness', "ast-grep run -p 'console.log(42)' --strictness ast -l ts src"],
])('narrows a pattern by a selector or a strictness: %s', async (_name, line) => {
  expect(await shell(line)).toEqual([0, 'src/a.ts:2:  console.log(42)\n', ''])
})

it('leaves the paths unread for standard input', async () => {
  expect(await shell("printf 'print(1)' | ast-grep run --stdin -p 'print($A)' -l py src")).toEqual([
    0,
    'STDIN:1:print(1)\n',
    '',
  ])
})

it("lists a rewrite's files untouched with --files-with-matches", async () => {
  expect(
    await shell(
      "ast-grep run -p 'console.log($A)' -r 'emit($A)' --files-with-matches -l ts src && cat src/a.ts",
    ),
  ).toEqual([0, 'src/a.ts\nexport function main() {\n  console.log(42)\n}\n', ''])
})

it('skips a file that is not UTF-8, which an outline reports', async () => {
  // ast-grep 0.51.3 drops such a file from a run or a scan without a word; an
  // outline reports it and goes on.
  expect(
    await shell(
      "printf 'console.log(1)\\377' > src/bad.ts && ast-grep run -p 'console.log($A)' -l ts src/bad.ts",
    ),
  ).toEqual([1, '', ''])
  expect(await shell('ast-grep scan --report-style short src')).toEqual([
    0,
    'src/a.ts:2:3: warning[log]: log 42\n',
    '',
  ])
  expect(
    await shell("printf 'def f(): pass\\377' > bad.py && ast-grep outline ./bad.py src/b.py"),
  ).toEqual([
    0,
    'src/b.py\n1: def main():\n',
    'ERROR: Cannot extract outline from ./bad.py: Cannot read file ./bad.py: stream did not contain valid UTF-8\n',
  ])
  expect(await shell("printf '\\377' > bad.sh && ast-grep outline bad.sh --items all")).toEqual([
    0,
    'nothing found\n',
    'ERROR: Cannot extract outline from bad.sh: Cannot read file bad.sh: stream did not contain valid UTF-8\n',
  ])
})

// What an outline reports for a file it cannot read is held with what it
// prints, so the room the next parse is given shrinks by the report's bytes,
// as it does by a printed line's: of two files that are not UTF-8, the second
// is parsed in exactly the first report's bytes less room.
it('counts what an outline reports against memory', async () => {
  rooms.length = 0
  const [code, out, err] = await shell(
    "mkdir bad && printf '\\377' > bad/x.py && printf '\\377' > bad/y.py && ast-grep outline bad",
  )
  const first = err.slice(0, err.indexOf('\n') + 1)
  expect([code, out]).toEqual([0, 'nothing found\n'])
  expect(first.startsWith('ERROR: Cannot extract outline from bad/x.py')).toBe(true)
  const [before = 0, after = 0] = rooms
  expect(before - after).toBe(new TextEncoder().encode(first).length)
})

it('reads a project asking for more than rule dirs, but scans none of it', async () => {
  // Every verb reads the project, but only a scan of its rules needs what
  // this build leaves out.
  expect(
    await shell(
      "printf 'ruleDirs: [rules]\\nutilDirs: [utils]\\n' > sgconfig.yml && ast-grep run -p 'console.log($A)' -l ts src",
    ),
  ).toEqual([0, 'src/a.ts:2:  console.log(42)\n', ''])
  expect(await shell('ast-grep scan src')).toEqual([
    2,
    '',
    'ast-grep: this build supports project ruleDirs only\n',
  ])
})

it('reads a null utilDirs as one left out, as ast-grep does', async () => {
  expect(
    await shell(
      "printf 'ruleDirs: [rules]\\nutilDirs: null\\n' > sgconfig.yml && ast-grep scan --report-style short src",
    ),
  ).toEqual([0, 'src/a.ts:2:3: warning[log]: log 42\n', ''])
})

// As ast-grep 0.51.3 answers: it reads standard input before it looks at the
// rules, so an empty rule stream finds nothing in input that is UTF-8 and
// still refuses input that is not.
it.each([
  ['empty', "printf 'x' | ast-grep scan --stdin --inline-rules ''", [0, '', '']],
  ['null', "printf 'x' | ast-grep scan --stdin --inline-rules null", [0, '', '']],
  [
    'empty-not-utf8',
    "printf '\\377' | ast-grep scan --stdin --inline-rules ''",
    [1, '', 'Error: stream did not contain valid UTF-8\n'],
  ],
  [
    'null-not-utf8',
    "printf '\\377' | ast-grep scan --stdin --inline-rules null",
    [1, '', 'Error: stream did not contain valid UTF-8\n'],
  ],
])(
  'scans standard input for nothing with an empty rule stream: %s',
  async (_name, line, answer) => {
    expect(await shell(line)).toEqual(answer)
  },
)

it.each([
  ['update', "ast-grep -p 'emit($A)' -r 'log($A)' -U /ro"],
  ['update-clustered-with-lang', "ast-grep run -p 'emit($A)' -r 'log($A)' -Ul ts /ro"],
])('refuses an update into a read-only mount: %s', async (_name, line) => {
  // -U is a write however it is spelled, clustered with -l included.
  const ro = new RAMVFS()
  ro.store.files.set('/a.ts', new TextEncoder().encode('emit(1)\n'))
  const mixed = new Workspace(
    { '/repo': new RAMVFS(), '/ro': new Mount(ro, { mode: MountMode.READ }) },
    { mode: MountMode.WRITE },
  )
  mixed.registerCli('ast-grep', AST_GREP, {})
  try {
    const io = await mixed.shell(line)
    expect([io.exitCode, DEC.decode(io.stderr)]).toEqual([
      1,
      'ast-grep run: /ro/a.ts: Read-only file system\n',
    ])
    expect(DEC.decode((await mixed.shell('cat /ro/a.ts')).stdout)).toBe('emit(1)\n')
  } finally {
    await mixed.close()
  }
})

// As ast-grep 0.51.3 loads rules and globs: 6 for a rule directory it cannot
// walk, 8 for a duplicate id or a rule that does not parse, 9 for a glob that
// does not build.
it.each([
  [
    'rule-glob',
    'ast-grep scan --inline-rules \'{id: x, language: ts, rule: {pattern: a}, files: ["["]}\' src',
    9,
    'Error: Cannot parse glob pattern in config\n' +
      'Help: The pattern in files/ignore is not a valid glob. Please refer to doc and fix the error.\n' +
      `See also: ${SITE}/guide/rule-config.html\n\n` +
      "✖ Caused by\n╰▻ error parsing glob '[': unclosed character class; missing ']'\n\n",
  ],
  [
    'globs-flag',
    "ast-grep run -p x --globs '[' src",
    9,
    'Error: Cannot build glob from CLI flag\n' +
      'Help: The patterns in --globs is invalid. Please refer to doc and fix the error.\n' +
      `See also: ${SITE}/reference/cli.html\n\n` +
      "✖ Caused by\n╰▻ error parsing glob '[': unclosed character class; missing ']'\n\n",
  ],
  [
    'missing-rule-directory',
    "printf 'ruleDirs: [nope]\\n' > sgconfig.yml && ast-grep scan src",
    6,
    'Error: Cannot read rule directory /repo/nope\nHelp: The rule directory cannot be read or traversed\n\n' +
      '✖ Caused by\n╰▻ /repo/nope: IO error for operation on /repo/nope: No such file or directory (os error 2)\n\n',
  ],
  [
    'duplicate-rule-id',
    "printf 'ruleDirs: [rules, rules/log.yml]\\n' > sgconfig.yml && ast-grep scan src",
    8,
    'Error: Duplicate rule id `log` is found\n' +
      'Help: Multiple rule files have the same id. Please add a unique `id` field to each rule.\n' +
      `See also: ${SITE}/guide/rule-config.html\n\n`,
  ],
  [
    'rule-directory-that-is-not-a-rule',
    "printf 'ruleDirs: [src/a.ts]\\n' > sgconfig.yml && ast-grep scan src",
    8,
    `Error: Cannot parse rule /repo/src/a.ts\n${PARSE_RULE_HELP}` +
      '✖ Caused by\n╰▻ Fail to parse yaml as RuleConfig\n' +
      '╰▻ error: line 1 column 1: expected mapping start\n' +
      ' --> <input>:1:1\n  |\n1 | export function main() {\n  | ^ expected mapping start\n' +
      '2 |   console.log(42)\n3 | }\n  |\n\n',
  ],
])('refuses loading rules and globs as ast-grep does: %s', async (_name, line, code, stderr) => {
  expect(await shell(line)).toEqual([code, '', stderr])
})

it.each([
  ['globs-flag', "printf 'x' | ast-grep run --stdin -p x -l ts --globs '['", 'STDIN:1:x\n'],
  [
    'rule-glob',
    "printf 'x' | ast-grep scan --stdin --inline-rules '{id: x, language: ts, rule: {pattern: a}, files: [\"[\"]}'",
    '',
  ],
])('never builds a glob for standard input: %s', async (_name, line, stdout) => {
  // ast-grep 0.51.3 walks nothing for standard input, so neither the line's
  // globs nor a rule's are built.
  expect(await shell(line)).toEqual([0, stdout, ''])
})

it.each([
  [
    'rule-file',
    "printf '{language: ts, severity: warning, message: m, rule: {pattern: console.log($A)}}' > noid.yml && " +
      'ast-grep scan --report-style short -r noid.yml src',
    'src/a.ts:2:3: warning[noid]: m\n',
  ],
  [
    'rule-file-of-two',
    "printf '{language: ts, severity: info, message: n, rule: {pattern: zzz}}\\n---\\n" +
      "{language: ts, severity: warning, message: m, rule: {pattern: console.log($A)}}\\n' > two.yml && " +
      'ast-grep scan --report-style short -r two.yml src',
    'src/a.ts:2:3: warning[two-1]: m\n',
  ],
  [
    'project-rule',
    "printf '{language: ts, severity: warning, message: m, rule: {pattern: console.log($A)}}\\n' > rules/log.yml && " +
      'ast-grep scan --report-style short src',
    'src/a.ts:2:3: warning[log]: m\n',
  ],
  [
    'inline',
    "ast-grep scan --report-style short --inline-rules '{language: ts, severity: warning, message: m, rule: {pattern: console.log($A)}}' src",
    'src/a.ts:2:3: warning: m\n',
  ],
  [
    'rule-file-without-extension',
    "printf '{language: ts, severity: warning, message: m, rule: {pattern: console.log($A)}}' > norule && " +
      'ast-grep scan --report-style short -r norule src',
    'src/a.ts:2:3: warning[norule]: m\n',
  ],
  [
    'hidden-rule-file',
    "printf '{language: ts, severity: warning, message: m, rule: {pattern: console.log($A)}}' > .hidden.yml && " +
      'ast-grep scan --report-style short -r .hidden.yml src',
    'src/a.ts:2:3: warning[.hidden]: m\n',
  ],
])('names a rule without an id after its file: %s', async (_name, line, stdout) => {
  // As ast-grep 0.51.3's read_rule_file names it: the file's stem, with the
  // rule's index once a file holds more; inline rules stay unnamed.
  expect(await shell(line)).toEqual([0, stdout, ''])
})

it.each([
  [
    'sgconfig-yaml',
    'mv sgconfig.yml sgconfig.yaml && ast-grep scan --report-style short src',
    'src/a.ts:2:3: warning[log]: log 42\n',
  ],
  [
    'sgconfig-yml-first',
    "printf 'ruleDirs: []\\n' > sgconfig.yaml && ast-grep scan --report-style short src",
    'src/a.ts:2:3: warning[log]: log 42\n',
  ],
  [
    'rule-directory-that-is-a-file',
    "printf 'ruleDirs: [rules/log.yml]\\n' > sgconfig.yml && ast-grep scan --report-style short src",
    'src/a.ts:2:3: warning[log]: log 42\n',
  ],
  ['no-rule-directories', "printf 'utilDirs: []\\n' > sgconfig.yml && ast-grep scan src", ''],
])('finds and reads a project as ast-grep does: %s', async (_name, line, stdout) => {
  expect(await shell(line)).toEqual([0, stdout, ''])
})

it('walks the working directory when a run names no path', async () => {
  expect(await shell("cd src && ast-grep run -p 'console.log($A)' -l ts")).toEqual([
    0,
    'a.ts:2:  console.log(42)\n',
    '',
  ])
})

it('passes over a file of no language ast-grep knows', async () => {
  expect(await shell("printf 'x' > noext && ast-grep run -p x noext")).toEqual([1, '', ''])
})

it('still matches a pattern whose fixed text is not plain ASCII', async () => {
  // No mount search is asked for such text; every file is parsed.
  expect(
    await shell('printf \'log("é")\\n\' > src/u.ts && ast-grep run -p \'log("é")\' src'),
  ).toEqual([0, 'src/u.ts:1:log("é")\n', ''])
})

it('words a failure with no errno as itself', () => {
  expect(osError(new Error('not a file'))).toBe('not a file')
  expect(osError('not a file')).toBe('not a file')
})

it('passes over an ignore file or a directory that cannot be read', async () => {
  // ast-grep's walker goes on past an ignore file or a directory it cannot
  // read; anything else is not the walk's to swallow.
  const refusing = (error: Error) =>
    answeringFiles({
      stat: () => {
        throw error
      },
      readdir: () => {
        throw error
      },
    })
  const unreadable = walkOf(new Set(), refusing(unnamedFsError('EACCES', 'denied')), 1024)
  expect(await unreadable.reader.read('/repo/.ignore')).toBeNull()
  expect(await unreadable.reader.names('/repo')).toBeNull()
  const broken = walkOf(new Set(), refusing(new Error('boom')), 1024)
  await expect(broken.reader.read('/repo/.ignore')).rejects.toThrow('boom')
  await expect(broken.reader.names('/repo')).rejects.toThrow('boom')
})

it.each([
  [
    'project',
    "printf 'ruleDirs: []\\n' > sgconfig.yml && ast-grep run -p 'log($A)' src",
    'ast-grep run: memory exhausted\n',
  ],
  [
    'rules',
    "ast-grep scan --inline-rules '{id: x, language: ts, rule: {pattern: a}}' src",
    'ast-grep scan: memory exhausted\n',
  ],
  ['matcher', "ast-grep run -p 'log($A)' -l ts src", 'ast-grep run: memory exhausted\n'],
  ['literal', "ast-grep run -p 'log($A)' src", 'ast-grep run: memory exhausted\n'],
  [
    'file',
    "ast-grep run -p 'log($A)' --selector call_expression src",
    'ast-grep run: memory exhausted\n',
  ],
])(
  'runs out of memory in a workspace too small for the parser: %s',
  async (_name, line, stderr) => {
    // Each request of the engine needs more than this budget leaves, and none
    // of them words the failure as ast-grep's own.
    const small = new Workspace(
      { '/repo': new RAMVFS() },
      { mode: MountMode.WRITE, maxMemory: '2MB' },
    )
    small.registerCli('ast-grep', AST_GREP, {})
    try {
      await small.shell("mkdir -p /repo/src && printf 'log(1)\\n' > /repo/src/a.ts")
      const io = await small.shell(`cd /repo && ${line}`)
      expect([io.exitCode, DEC.decode(io.stderr)]).toEqual([1, stderr])
    } finally {
      await small.close()
    }
  },
)

class FailingRAM extends RAMVFS {
  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (path.virtual.endsWith('bad.yml')) return Promise.reject(new Error('disk on fire'))
    return super.read(path, handed, offset, size, signal)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    if (path.virtual.endsWith('/broken')) return Promise.reject(new Error('disk on fire'))
    return super.stat(path)
  }
}

it.each([
  ['config-read', 'ast-grep run -p x -l ts -c bad.yml src', 'ast-grep run: disk on fire\n'],
  [
    'rule-directory-stat',
    "printf 'ruleDirs: [broken]\\n' > sgconfig.yml && ast-grep scan src",
    'ast-grep scan: disk on fire\n',
  ],
])('does not reword a failure that is not an OS error: %s', async (_name, line, stderr) => {
  // Only what Rust's io::Error would say is worded as ast-grep's block.
  const failing = new Workspace({ '/repo': new FailingRAM() }, { mode: MountMode.WRITE })
  failing.registerCli('ast-grep', AST_GREP, {})
  try {
    await failing.shell(
      "mkdir -p /repo/src && printf 'log(1)\\n' > /repo/src/a.ts && printf 'x' > /repo/bad.yml",
    )
    const io = await failing.shell(`cd /repo && ${line}`)
    expect([io.exitCode, DEC.decode(io.stderr)]).toEqual([1, stderr])
  } finally {
    await failing.close()
  }
})

it('fails a verb called without workspace files', async () => {
  const run = AST_GREP.handlers.run?.fn
  if (run == null) throw new Error('ast-grep has a run handler')
  const ctx = { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/') } as Context
  await expect(run(new ConfigClient(), [], [], ctx)).rejects.toThrow(
    'ast-grep needs workspace files',
  )
})

it('refuses a matcher with neither pattern nor kind in its own words', async () => {
  // The line's grammar never lets one through; the engine's own words stand
  // if one ever does, and a failure that is not the engine's is not reworded.
  const run = AST_GREP.spec.subcommands[0]
  if (run === undefined) throw new Error('ast-grep has a run verb')
  const fl = new FlagView({}, run)
  await expect(checkMatcher(processor(16 * 1024 ** 2), 'TypeScript', fl)).rejects.toThrow(
    'ast-grep: a pattern or a kind is required',
  )
  await expect(
    checkMatcher(() => Promise.reject(new Error('boom')), 'TypeScript', fl),
  ).rejects.toThrow('boom')
})

it('skips every file when no inferred language parses the pattern', async () => {
  // With no language given, ast-grep 0.51.3 skips each file whose language
  // cannot build the pattern, without a word.
  expect(await shell("ast-grep run -p '' src")).toEqual([1, '', ''])
})

it('ignores nothing for an ignore entry that is a directory', async () => {
  expect(
    await shell("mkdir -p ig/.ignore && echo 'emit(1)' > ig/a.ts && ast-grep run -p 'emit($A)' ig"),
  ).toEqual([0, 'ig/a.ts:1:emit(1)\n', ''])
})

it('refuses a file larger than the memory cap', async () => {
  const big = new Workspace({ '/repo': new RAMVFS() }, { mode: MountMode.WRITE })
  big.registerCli('ast-grep', AST_GREP, { maxMemory: '7MB' })
  try {
    await big.shell("head -c 8388608 /dev/zero | tr '\\0' x > /repo/big.ts")
    const io = await big.shell("cd /repo && ast-grep run -p 'emit($A)' -l ts big.ts")
    expect([io.exitCode, DEC.decode(io.stderr)]).toEqual([1, 'ast-grep run: memory exhausted\n'])
  } finally {
    await big.close()
  }
})
