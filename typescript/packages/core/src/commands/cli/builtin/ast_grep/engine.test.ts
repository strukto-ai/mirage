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
import { processor } from './engine.ts'

it('uses the room available for each file processed by the same command', async () => {
  const ceiling = 32 * 1024 ** 2
  const process = processor(ceiling)
  const options = {
    verb: 'run',
    language: 'TypeScript',
    path: 'input.ts',
    pattern: 'return $X',
    view: 'auto',
    pub_members: false,
    directory: false,
    files_only: true,
    update: false,
  }
  const line = 'export function f(x:number){return x+1}\n'
  const encoder = new TextEncoder()
  const dense = encoder.encode(line.repeat(6000))
  expect((await process(options, encoder.encode(line), ceiling / 2)).count).toBe(1)
  expect((await process(options, dense, ceiling * 2)).count).toBe(1)
  await expect(process(options, dense, ceiling / 2)).rejects.toThrow(
    'parser resource limit exceeded',
  )
})

// Pinned against ast-grep 0.51.3, which bundles the Rust grammar and its
// default outline rules.
it('outlines a Rust file', async () => {
  const ceiling = 32 * 1024 ** 2
  const process = processor(ceiling)
  const options = {
    verb: 'outline',
    language: 'Rust',
    path: 's.rs',
    view: 'auto',
    pub_members: false,
    directory: false,
    files_only: false,
    update: false,
  }
  const source = new TextEncoder().encode(
    'pub struct S {\n    pub a: u32,\n    b: u8,\n}\n\nimpl S {\n    fn hidden(&self) {}\n}\n\nfn f() {}\n',
  )
  expect((await process(options, source, ceiling)).output).toBe(
    's.rs\n 1: pub struct S\n      field: a, b\n 6: impl S\n      method: hidden\n10: fn f()\n',
  )
})

// Pinned against ast-grep 0.51.3: its Markdown outline rules list ATX and
// setext headings, never a `#` line inside a fenced block.
it('outlines a Markdown file by its headings', async () => {
  const ceiling = 32 * 1024 ** 2
  const process = processor(ceiling)
  const options = {
    verb: 'outline',
    language: 'Markdown',
    path: 'a.md',
    view: 'auto',
    pub_members: false,
    directory: false,
    files_only: false,
    update: false,
  }
  const source = new TextEncoder().encode(
    '# Title\n\n## Part\n\n```sh\n# not a heading\n```\n\nSetext\n======\n',
  )
  expect((await process(options, source, ceiling)).output).toBe(
    'a.md\n1: # Title\n3: ## Part\n9: Setext\n',
  )
})

// Pinned against ast-grep 0.51.3: a heading's node ends after its newline,
// which the match's lines drop, and the rest of the line it ends on follows;
// a match starting by the line the block's first ends on joins that block.
it.each([
  ['# Title\n\ntext\n', 'b.md:1:# Title\n'],
  ['# Title\r\n\r\ntext\r\n', 'b.md:1:# Title\r\n'],
  ['# Title\ntext\n', 'b.md:1:# Titletext\n'],
  ['# A\n# B\n', 'b.md:1:# A# B\n'],
  ['# A\n\n# B\n\n# C\n', 'b.md:1:# A\nb.md:2:# B\nb.md:5:# C\n'],
])('prints a match ending with its newline as ast-grep does: %j', async (text, output) => {
  const ceiling = 32 * 1024 ** 2
  const process = processor(ceiling)
  const options = {
    verb: 'run',
    language: 'Markdown',
    path: 'b.md',
    pattern: '# $T',
    view: 'auto',
    pub_members: false,
    directory: false,
    files_only: false,
    update: false,
  }
  const source = new TextEncoder().encode(text)
  expect((await process(options, source, ceiling)).output).toBe(output)
})

// Pinned against ast-grep 0.51.3's `run --debug-query`, which prints these on
// stderr before the search: the pattern's nodes, or the tree its text parses to.
it('dumps a pattern and its tree for --debug-query', async () => {
  const ceiling = 32 * 1024 ** 2
  const process = processor(ceiling)
  const dump = async (format: string, pattern: string) =>
    (
      await process(
        { verb: 'debug', language: 'Python', format },
        new TextEncoder().encode(pattern),
        ceiling,
      )
    ).values[0]
  expect(await dump('pattern', 'f($A)')).toBe(
    'Debug Pattern:\ncall\n  identifier f\n  argument_list\n    (\n    MetaVar $A\n    )\n\n',
  )
  expect(await dump('cst', 'f(x)')).toBe(
    'Debug CST:\nmodule (0,0)-(0,4)\n  expression_statement (0,0)-(0,4)\n' +
      '    call (0,0)-(0,4)\n      function: identifier (0,0)-(0,1)\n' +
      '      arguments: argument_list (0,1)-(0,4)\n        ( (0,1)-(0,2)\n' +
      '        identifier (0,2)-(0,3)\n        ) (0,3)-(0,4)\n\n',
  )
  expect(await dump('ast', 'f(x)')).toBe(
    'Debug AST:\nmodule (0,0)-(0,4)\n  expression_statement (0,0)-(0,4)\n' +
      '    call (0,0)-(0,4)\n      function: identifier (0,0)-(0,1)\n' +
      '      arguments: argument_list (0,1)-(0,4)\n        identifier (0,2)-(0,3)\n\n',
  )
  expect(await dump('sexp', 'f(x)')).toBe(
    'Debug Sexp:\n(module (expression_statement (call function: (identifier) arguments: (argument_list (identifier)))))\n',
  )
})
