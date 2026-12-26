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
import { ParseScope } from './parse/scope.ts'
import { commandText, loopHead, storedFunctionText } from './printer.ts'

it("reads the definition's redirects", () => {
  const source = 'f() { echo a; } >o 2>&1'
  expect(storedFunctionText('f', source)).toBe('f () \n{ \n    echo a\n} > o 2>&1')
})

it('prints a brace loop body as do and done', () => {
  const source = 'f() { for ((;;)); { a; }; for x in y; { b; }; }'
  expect(storedFunctionText('f', source)).toBe(
    'f () \n{ \n    for ((1; 1; 1))\n    do\n        a;\n    done;\n' +
      '    for x in y;\n    do\n        b;\n    done\n}',
  )
})

// bash prints a definition's heredoc bodies after its closing line.
it("prints the definition's own heredocs", () => {
  const source = 'f() { cat; } <<A >/dev/null <<B\na\nA\nb\nB'
  expect(storedFunctionText('f', source)).toBe(
    'f () \n{ \n    cat\n} <<A > /dev/null <<B\na\nA\nb\nB\n',
  )
})

it('preserves raw bytes after another WASM operation', () => {
  const large = 'x'.repeat(80 * 1024)
  const source = `f(){ echo '${byteChar(255)}' $'x\\céz' $'\\x27' ${large}; }`
  const printed = storedFunctionText('f', source)
  const other = parseShell('echo later')
  other.dispose()
  const expected = `f () \n{ \n    echo '${byteChar(255)}' 'x\x03${byteChar(169)}z' \\' ${large}\n}`
  expect(encodeText(printed)).toEqual(encodeText(expected))
})

it('rejects invalid indices, modes and released nodes and keeps later requests usable', () => {
  expect(() => storedFunctionText('f', 'echo no')).toThrow(
    'stored function must contain one definition',
  )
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
  expect(storedFunctionText('f', source)).toContain('for ((\x1ci=0; \x85x; i++))')
})
