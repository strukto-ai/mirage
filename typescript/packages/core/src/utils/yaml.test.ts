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

import { isAlias, isMap, isSeq, parseDocument } from 'yaml'
import { describe, expect, it } from 'vitest'

import { checkExpansion, parseYamlWith } from './yaml.ts'

const parse = (text: string): unknown =>
  parseYamlWith({ parseDocument, isAlias, isMap, isSeq }, text)

function aliased(uses: number): string {
  return `a: &a x\nb: [${Array.from({ length: uses }, () => '*a').join(', ')}]\n`
}

function nested(levels: number): string {
  const lines = ['a0: &a0 [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]']
  for (let i = 1; i < levels; i += 1) {
    lines.push(
      `a${String(i)}: &a${String(i)} [${Array(10)
        .fill(`*a${String(i - 1)}`)
        .join(', ')}]`,
    )
  }
  return `${lines.join('\n')}\nx: *a${String(levels - 1)}\n`
}

function selfAliased(uses: number): string {
  return `a: &a [${'*a, '.repeat(uses)}0]\n`
}

/** A spec as js-yaml writes one: an operation's security block anchored once and aliased by every other operation. */
function reusedBlock(uses: number): string {
  const first = '  /p0:\n    get:\n      security: &ref_0\n        - BasicAuth: []\n'
  let rest = ''
  for (let i = 1; i < uses; i += 1) rest += `  /p${String(i)}:\n    get:\n      security: *ref_0\n`
  return `paths:\n${first}${rest}`
}

describe('parseYamlWith', () => {
  it.each([
    ['1000 uses', aliased(1000)],
    ['a security block reused 132 times', reusedBlock(133)],
    ['5 levels', nested(5)],
  ])('loads aliases that add few nodes: %s', (_, text) => {
    expect(parse(text)).toBeTruthy()
  })

  it('reads a reused block as its value everywhere', () => {
    const doc = parse(reusedBlock(133)) as {
      paths: Record<string, { get: { security: unknown } }>
    }
    expect(doc.paths['/p132']?.get.security).toEqual([{ BasicAuth: [] }])
  })

  it.each([
    ['6 levels', nested(6)],
    ['9 levels', nested(9)],
  ])('refuses aliases adding more than the cap: %s', (_, text) => {
    expect(() => parse(text)).toThrow("the document's aliases add more than 1000000 nodes")
  })

  it.each([1, 100])('refuses an alias within its own anchor (%i uses)', (uses) => {
    expect(() => parse(selfAliased(uses))).toThrow('an alias names a node that holds it')
  })

  it.each([
    ['aliasing itself', `a: &a\n${'  <<: *a\n'.repeat(30)}  k: 0\n`],
    ['without aliases', 'x: {<<: {a: 1}, <<: {b: 2}}\n'],
    ['beside a shared node', 'bad: {<<: {a: 1}, <<: {b: 2}}\na: &a x\nb: *a\n'],
  ])('refuses a mapping merged more than once: %s', (_, text) => {
    expect(() => parse(text)).toThrow('Map keys must be unique')
  })

  it('throws the first error the parser reports', () => {
    expect(() => parse('a: [1, 2')).toThrow()
  })

  it('reads an empty document as null', () => {
    expect(parse('')).toBeNull()
  })
})

describe('checkExpansion', () => {
  it('counts a part met twice as two copies, and a tree without sharing as nothing added', () => {
    const leaf = { parts: [] as object[] }
    const shared = { parts: [leaf, leaf] }
    expect(() => {
      checkExpansion<{ parts: object[] }>(
        { parts: [shared, shared] },
        (node) => node.parts as { parts: object[] }[],
      )
    }).not.toThrow()
  })
})
