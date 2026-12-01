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
import { PathSpec } from '../../types.ts'
import type { Files } from '../../workspace/files.ts'
import { ensureDir, firstText, jsonObject, readOperand } from './operand.ts'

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
