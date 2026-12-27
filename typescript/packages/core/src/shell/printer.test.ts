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

import { expect, it } from 'vitest'
import { parseShell, printShellNode, ShellTreeNode } from '../rs/shell.ts'
import { byteChar, encodeText } from './bytes.ts'
import { parseFunction } from './helpers.ts'
import { parse } from './parse/parse.ts'
import { ParseScope } from './parse/scope.ts'
import { commandText, functionText, jobTexts, loopHead, storedFunctionText } from './printer.ts'
import type { TSNodeLike } from './types.ts'

function storedText(name: string, source: string): string {
  const scope = new ParseScope()
  try {
    return storedFunctionText(name, source, scope)
  } finally {
    scope.release()
  }
}

it("reads the definition's redirects", () => {
  const source = 'f() { echo a; } >o 2>&1'
  expect(storedText('f', source)).toBe('f () \n{ \n    echo a\n} > o 2>&1')
})

it('prints a brace loop body as do and done', () => {
  const source = 'f() { for ((;;)); { a; }; for x in y; { b; }; }'
  expect(storedText('f', source)).toBe(
    'f () \n{ \n    for ((1; 1; 1))\n    do\n        a;\n    done;\n' +
      '    for x in y;\n    do\n        b;\n    done\n}',
  )
})

// bash prints a definition's heredoc bodies after its closing line.
it("prints the definition's own heredocs", () => {
  const source = 'f() { cat; } <<A >/dev/null <<B\na\nA\nb\nB'
  expect(storedText('f', source)).toBe('f () \n{ \n    cat\n} <<A > /dev/null <<B\na\nA\nb\nB\n')
})

it('preserves raw bytes after another WASM operation', () => {
  const large = 'x'.repeat(80 * 1024)
  const source = `f(){ echo '${byteChar(255)}' $'x\\céz' $'\\x27' ${large}; }`
  const printed = storedText('f', source)
  const other = parseShell('echo later')
  other.dispose()
  const expected = `f () \n{ \n    echo '${byteChar(255)}' 'x\x03${byteChar(169)}z' \\' ${large}\n}`
  expect(encodeText(printed)).toEqual(encodeText(expected))
})

it('rejects invalid indices, modes and released nodes and keeps later requests usable', () => {
  expect(() => storedText('f', 'echo no')).toThrow('stored function must contain one definition')
  const scope = new ParseScope()
  const node = scope.parse('echo ok >out').namedChildren[0]
  if (node === undefined) throw new Error('expected a parsed command')
  expect(() => loopHead(node)).toThrow('mode does not match')
  expect(commandText(node)).toBe('echo ok > out')
  scope.release()
  expect(() => commandText(node)).toThrow('released')

  const tree = parseShell('echo later')
  try {
    expect(() => printShellNode(new ShellTreeNode(tree, 9999), 'command')).toThrow(
      'invalid shell printer node',
    )
    const later = tree.rootNode.namedChildren[0]
    if (later === undefined) throw new Error('expected a parsed command')
    expect(commandText(later)).toBe('echo later')
  } finally {
    tree.dispose()
  }
})

it('keeps JavaScript arithmetic slot whitespace', () => {
  const source = 'f(){ for ((\x1ci=0; \x85x; \ufeffi++)); do :; done; }'
  expect(storedText('f', source)).toContain('for ((\x1ci=0; \x85x; i++))')
})

it('renders a stored definition through the scope and aliases signature', () => {
  const scope = new ParseScope()
  const source = 'f() { p ok; } > out'
  const aliases = new Map([['p', 'printf']])
  const expected = 'renamed () \n{ \n    printf ok\n} > out'
  expect(() => storedFunctionText('renamed', source)).toThrow(
    'function rendering requires a parse scope',
  )
  expect(storedFunctionText('renamed', source, scope, aliases)).toBe(expected)
  expect(scope.parse('echo still live').namedChildren[0]?.type).toBe('command')
  scope.release()
  expect(storedFunctionText('renamed', source, scope, aliases)).toBe(expected)
})

it('renders parsed bodies with aliases, raw bytes and definition redirects', () => {
  const scope = new ParseScope()
  const values = new Map([['p', 'printf']])
  const parse = (line: string) => scope.parse(line, new Set(values.keys()))
  const body = parseFunction(`f() { p '${byteChar(255)}'; } <<END >out 2>&1\ntext\nEND`, parse)
  const expected = `renamed () \n{ \n    printf '${byteChar(255)}'\n} <<END > out 2>&1\ntext\nEND\n`
  expect(encodeText(functionText('renamed', body, { values, parse }))).toEqual(encodeText(expected))
  scope.release()
  expect(() => functionText('renamed', body)).toThrow('released')
})

it('uses the enclosing definition and accepts bare parsed nodes', () => {
  const scope = new ParseScope()
  try {
    const body = parseFunction('f() { g() { echo inner; }; echo outer; }', (line) =>
      scope.parse(line),
    )
    expect(functionText('renamed', body)).toBe(
      'renamed () \n{ \n    function g () \n    { \n        echo inner\n    };\n    echo outer\n}',
    )
    expect(functionText('renamed', scope.parse('echo bare >a').namedChildren)).toBe(
      'renamed () \n{ \n    echo bare\n} > a',
    )
    expect(() => functionText('renamed', [])).toThrow('function: empty body')
  } finally {
    scope.release()
  }
})

it.each<[string, string[]]>([
  ['sleep 1 >/dev/null &', ['sleep 1 > /dev/null']],
  ['(sleep 1)&', ['( sleep 1 )']],
  ['! a &', ['a']],
  ['! { a;b; } &', ['! { a; b; }']],
  ['a|&b >f | c &', ['a 2>&1', 'b > f', 'c']],
  ['a && b|c &', ['a && b | c']],
  ['cat <<E | b &\nx\nE\n', ['cat <<E\nx\nE\n', 'b']],
])('names a job by the text of each of its stages: %s', (line, texts) => {
  const job = parse(line).namedChildren[0]
  if (job === undefined) throw new Error('expected a parsed job')
  expect(jobTexts(job)).toEqual(texts)
})

it('names a job from a parsed node alone', () => {
  expect(() => jobTexts({} as TSNodeLike)).toThrow('requires a parsed node')
})
