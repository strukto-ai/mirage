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
import { eacces, eexist, enoent, fsError } from '../../errors/fs.ts'
import { FileType, PathSpec } from '../../types.ts'
import { Files } from '../../workspace/files.ts'
import { flagOccurrences, FlagView } from '../spec/flag_view.ts'
import type { FlagValue, ParsedFlagValue } from '../spec/types.ts'
import { ensureDir, firstText, flagObject, jsonObject, readOperand } from './operand.ts'
import type { FlagInput } from './types.ts'

const ENC = new TextEncoder()

function path(value: string): PathSpec {
  return PathSpec.fromStrPath(value)
}

// Mirrors python's _Files in tests/commands/cli/test_operand.py.
function files(known: Set<string>): { vfs: Files; created: string[] } {
  const created: string[] = []
  const vfs = {
    read(p: PathSpec) {
      if (p.virtual === '/f/x') return Promise.reject(fsError(p, 'ENOTDIR'))
      if (p.virtual === '/locked') return Promise.reject(eacces(p))
      if (!known.has(p.virtual)) return Promise.reject(enoent(p))
      return Promise.resolve(ENC.encode('data'))
    },
    stat(p: PathSpec) {
      if (p.virtual === '/locked') return Promise.reject(eacces(p))
      if (!known.has(p.virtual)) return Promise.reject(enoent(p))
      return Promise.resolve(null)
    },
    mkdir(p: PathSpec) {
      if (p.virtual === '/a/race') return Promise.reject(eexist(p))
      if (p.virtual === '/a/denied') return Promise.reject(eacces(p))
      created.push(p.virtual)
      return Promise.resolve()
    },
  } as unknown as Files
  return { vfs, created }
}

describe('firstText', () => {
  it('refuses nothing', () => {
    expect(firstText(['x'], 'id')).toBe('x')
    expect(() => firstText([''], 'id')).toThrow('id is required')
    expect(() => firstText([], 'id')).toThrow('id is required')
  })
})

describe('readOperand', () => {
  it('needs a workspace', async () => {
    await expect(readOperand(undefined, path('/a'), '--file')).rejects.toThrow(
      '--file needs a workspace',
    )
  })

  it('names a missing file', async () => {
    const { vfs } = files(new Set(['/a']))
    expect(new TextDecoder().decode(await readOperand(vfs, path('/a'), '--file'))).toBe('data')
    await expect(readOperand(vfs, path('/b'), '--file')).rejects.toThrow('read /b: No such file')
    await expect(readOperand(vfs, path('/f/x'), '--file', 'attach')).rejects.toThrow(
      /^attach \/f\/x: Not a directory$/,
    )
  })

  it('lets any other failure through', async () => {
    const { vfs } = files(new Set())
    await expect(readOperand(vfs, path('/locked'), '--file')).rejects.toMatchObject({
      code: 'EACCES',
    })
  })
})

describe('ensureDir', () => {
  it('creates parents first', async () => {
    const { vfs, created } = files(new Set(['/a']))
    await ensureDir(vfs, path('/a/b/c'))
    expect(created).toEqual(['/a/b', '/a/b/c'])
  })

  it('tolerates a lost race', async () => {
    const { vfs, created } = files(new Set(['/a']))
    await ensureDir(vfs, path('/a/race'))
    expect(created).toEqual([])
  })

  it('tolerates a parent another worker just made', async () => {
    // A parallel download fans out over files that share parents, so two
    // workers can read the same parent as missing and then both create it.
    // The loser's EEXIST must not reject the whole Promise.all.
    const dirs = new Set<string>()
    const dispatch = async (op: string, spec: PathSpec) => {
      if (op === 'stat') {
        // Yield here, so the second walk probes before the first has
        // created anything. Without it the two run to completion in turn
        // and the race the fix exists for never happens.
        await Promise.resolve()
        if (dirs.has(spec.virtual)) {
          return [{ name: spec.virtual, type: FileType.DIRECTORY }, null]
        }
        throw enoent(spec)
      }
      if (op === 'mkdir') {
        if (dirs.has(spec.virtual)) throw eexist(spec)
        dirs.add(spec.virtual)
        return [null, null]
      }
      throw new Error(`unexpected op ${op}`)
    }
    await Promise.all([
      ensureDir(new Files(dispatch as never), path('/work/out')),
      ensureDir(new Files(dispatch as never), path('/work/out')),
    ])
    expect([...dirs].sort()).toEqual(['/work', '/work/out'])
  })

  it('lets a refused stat or mkdir through', async () => {
    const { vfs, created } = files(new Set(['/a']))
    await expect(ensureDir(vfs, path('/locked/b'))).rejects.toMatchObject({ code: 'EACCES' })
    await expect(ensureDir(vfs, path('/a/denied'))).rejects.toMatchObject({ code: 'EACCES' })
    expect(created).toEqual([])
  })
})

describe('jsonObject', () => {
  it('reads one object', () => {
    expect(jsonObject(['{"b": [1, 2], "a": "x"}'])).toEqual({ b: [1, 2], a: 'x' })
  })

  it('reads a whole-number float as an integer', () => {
    expect(jsonObject(['{"a": 5.0, "b": 1e2, "c": 1.5}'])).toEqual({ a: 5, b: 100, c: 1.5 })
  })

  it('keeps the largest safe integer', () => {
    expect(jsonObject(['{"id": 9007199254740991}'])).toEqual({ id: Number.MAX_SAFE_INTEGER })
  })

  it('reads no operand as an empty object', () => {
    expect(jsonObject([])).toEqual({})
  })

  it.each([
    [['{}', '{}'], 'takes one JSON object'],
    [['{nope'], 'invalid JSON'],
    [['{"n": NaN}'], 'invalid JSON'],
    [['{"n": 1e999}'], 'invalid JSON'],
    [[`{"n": ${'1'.repeat(400)}}`], 'invalid JSON'],
    [['[1]'], 'JSON must be an object'],
    [['{"id": 9007199254740993}'], 'invalid JSON'],
    [['{"n": 1e20}'], 'invalid JSON'],
  ])('refuses %j: %s', (texts, reason) => {
    expect(() => jsonObject(texts)).toThrow(new Error(reason))
  })
})

function input(option: string, key: string, kind: FlagInput['kind'], extra = {}): FlagInput {
  return {
    option,
    key,
    kind,
    many: false,
    bareWhenOne: false,
    negation: null,
    required: false,
    ...extra,
  }
}

const INPUTS: FlagInput[] = [
  input('--name', 'name', 'str'),
  input('--count', 'count', 'int'),
  input('--ratio', 'ratio', 'float'),
  input('--tags', 'tags', 'str', { many: true }),
  input('--meta', 'meta', 'json'),
  input('--draft', 'isDraft', 'bool', { negation: '--no-draft' }),
]

function view(...typed: [string, ParsedFlagValue][]): FlagView {
  const bag: Record<string, FlagValue> = {}
  for (const [dest, value] of typed) {
    if (dest === 'tags')
      bag[dest] = [...((bag[dest] as string[] | undefined) ?? []), value as string]
    else bag[dest] = value
    flagOccurrences(bag).push([dest, value])
  }
  return new FlagView(bag)
}

describe('flagObject', () => {
  it('reads each kind under its property', () => {
    const flags = view(
      ['name', 'pear'],
      ['count', '7'],
      ['ratio', '2.0'],
      ['tags', 'a'],
      ['tags', 'b,c'],
      ['meta', '{"k": [1, null]}'],
      ['draft', true],
    )
    expect(flagObject(INPUTS, flags, [])).toEqual({
      name: 'pear',
      count: 7,
      ratio: 2,
      tags: ['a', 'b,c'],
      meta: { k: [1, null] },
      isDraft: true,
    })
  })

  it.each([
    [['a "b" c'], 'a "b" c'],
    [
      ['a', 'b'],
      ['a', 'b'],
    ],
  ])('sends one value alone where the schema takes either (%j)', (words, value) => {
    const inputs = [input('--tags', 'tags', 'str', { many: true, bareWhenOne: true })]
    const flags = view(...words.map((word): [string, ParsedFlagValue] => ['tags', word]))
    expect(flagObject(inputs, flags, [])).toEqual({ tags: value })
  })

  it('keeps one value after the no spelling a list of one', () => {
    const inputs = [
      input('--tags', 'tags', 'str', { many: true, bareWhenOne: true, negation: '--no-tags' }),
    ]
    expect(flagObject(inputs, view(['no_tags', true], ['tags', 'a']), [])).toEqual({ tags: ['a'] })
    expect(flagObject(inputs, view(['tags', 'a']), [])).toEqual({ tags: 'a' })
  })

  it('leaves out what was not typed', () => {
    expect(flagObject(INPUTS, view(), [])).toEqual({})
  })

  it('sends a list empty by its no spelling, which counts as given', () => {
    const inputs = [
      input('--tags', 'tags', 'str', { many: true, negation: '--no-tags', required: true }),
    ]
    expect(flagObject(inputs, view(['no_tags', true]), [])).toEqual({ tags: [] })
    expect(flagObject(inputs, view(['tags', 'a'], ['no_tags', true]), [])).toEqual({
      tags: ['a'],
    })
    expect(() => flagObject(inputs, view(), [])).toThrow("'--tags' or '--no-tags'")
  })

  it.each([
    ['true', true],
    ['false', false],
  ])('reads a boolean without a negation by its word (%s)', (word, value) => {
    const inputs = [input('--draft', 'isDraft', 'bool')]
    expect(flagObject(inputs, view(['draft', word]), [])).toEqual({ isDraft: value })
  })

  it.each([
    [
      [
        ['draft', true],
        ['no_draft', true],
      ] as [string, ParsedFlagValue][],
      false,
    ],
    [
      [
        ['no_draft', true],
        ['draft', true],
      ] as [string, ParsedFlagValue][],
      true,
    ],
  ])('takes the last spelling of a boolean (%j)', (typed, value) => {
    expect(flagObject(INPUTS, view(...typed), [])).toEqual({ isDraft: value })
  })

  it.each([
    [INPUTS, [], ['extra'], 'unrecognized arguments: extra'],
    [
      [input('--draft', 'd', 'bool', { negation: '--no-draft', required: true })],
      [],
      [],
      "option '--draft' or '--no-draft' is required",
    ],
    [
      INPUTS,
      [['count', '9007199254740993']],
      [],
      '--count: 9007199254740993 is past the largest safe integer',
    ],
    [INPUTS, [['ratio', '1e400']], [], '--ratio: 1e400 is not a finite number'],
    [INPUTS, [['meta', '{']], [], '--meta: invalid JSON'],
  ] as [FlagInput[], [string, ParsedFlagValue][], string[], string][])(
    'refuses %#',
    (inputs, typed, texts, reason) => {
      expect(() => flagObject(inputs, view(...typed), texts)).toThrow(reason)
    },
  )
})

it('reads a value that is not UTF-8 as text', () => {
  expect(jsonObject(['{"q\udcff": "a\udcff"}'])).toEqual({ 'q\ufffd': 'a\ufffd' })
  const flags = new FlagView({ q: 'a\udcff' })
  expect(flagObject([input('--q', 'q', 'str')], flags, [])).toEqual({ q: 'a\ufffd' })
})
