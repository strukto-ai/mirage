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

import { describe, expect, it } from 'vitest'
import { backgroundPipeline, NodeKind, nodeKind, runsExitAction } from './node_kind.ts'
import { parse } from './parse/parse.ts'

// One snippet per statement kind. The map must cover the full enum
// (asserted below), so adding a NodeKind without deciding how it
// classifies fails here before it can drift between the walkers.
const SNIPPETS: Record<NodeKind, string> = {
  [NodeKind.COMMENT]: '# a comment',
  [NodeKind.PROGRAM]: 'true',
  [NodeKind.TIMED]: 'time cat /data/a.txt',
  [NodeKind.COMMAND]: 'cat /data/a.txt',
  [NodeKind.PIPELINE]: 'cat /data/a.txt | wc -l',
  [NodeKind.LIST]: 'true && false',
  [NodeKind.REDIRECT]: 'cat /data/a.txt > /data/b.txt',
  [NodeKind.SUBSHELL]: '(true)',
  [NodeKind.COMPOUND]: '{ true; }',
  [NodeKind.ARITH]: '(( 1 ))',
  [NodeKind.IF]: 'if true; then false; fi',
  [NodeKind.FOR]: 'for i in 1 2; do true; done',
  [NodeKind.SELECT]: 'select x in a b; do true; done',
  [NodeKind.WHILE]: 'while true; do false; done',
  [NodeKind.UNTIL]: 'until false; do true; done',
  [NodeKind.CASE]: 'case x in x) true;; esac',
  [NodeKind.FUNCTION_DEF]: 'f() { true; }',
  [NodeKind.DECLARATION]: 'export FOO=1',
  [NodeKind.UNSET]: 'unset FOO',
  [NodeKind.TEST]: '[[ -n x ]]',
  [NodeKind.NEGATED]: '! true',
  [NodeKind.VAR_ASSIGN]: 'FOO=1',
  [NodeKind.VAR_ASSIGNS]: 'FOO=1 BAR=2',
  [NodeKind.CFOR]: 'for ((i=0;i<2;i++)); do true; done',
  [NodeKind.UNSUPPORTED]: 'case x',
}

function firstStatement(snippet: string) {
  const root = parse(snippet)
  expect(root.type).toBe('program')
  const first = root.namedChildren[0]
  if (first === undefined) throw new Error('empty program')
  return first
}

describe('nodeKind', () => {
  it('snippets cover the full enum', () => {
    expect(new Set(Object.keys(SNIPPETS))).toEqual(new Set(Object.values(NodeKind)))
  })

  for (const kind of Object.values(NodeKind)) {
    it(`classifies ${kind}`, () => {
      const node =
        kind === NodeKind.PROGRAM ? parse(SNIPPETS[kind]) : firstStatement(SNIPPETS[kind])
      expect(nodeKind(node)).toBe(kind)
    })
  }
})

// Whether a shell forked for the statement runs the EXIT action it sets, as a
// foreground stage or a job, then as a stage of a background pipeline.
it.each<[string, boolean, boolean]>([
  ['a', true, true],
  ['a=1 > f', true, true],
  ['( a )', true, true],
  ['{ a; }', true, false],
  ['{ a; } > f', true, false],
  ['! { a; }', true, false],
  ['time { a; }', true, false],
  ['if a; then b; fi', false, false],
  ['for i in 1; do a; done > f', false, false],
  ['while a; do b; done', false, false],
  ['case a in a) b;; esac', false, false],
  ['(( 1 ))', false, false],
  ['a && b', false, false],
  ['a | b', false, false],
])('which forked shell runs its EXIT action: %s', (statement, alone, background) => {
  const node = firstStatement(statement)
  expect([runsExitAction(node), runsExitAction(node, true)]).toEqual([alone, background])
})

it.each<[string, boolean]>([
  ['a | b', true],
  ['a | b > f', true],
  ['a < f | b', true],
  ['a && b < f | c', false],
  ['a && b | c', false],
  ['{ a | b; }', false],
])('a job owns a pipeline that no list leads into: %s', (job, owns) => {
  expect(backgroundPipeline(firstStatement(job))).toBe(owns)
})
