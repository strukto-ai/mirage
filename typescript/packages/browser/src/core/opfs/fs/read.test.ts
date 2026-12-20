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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordingScope } from '@struktoai/mirage-core/observe/context'
import { makeMockAccessor, spec } from '../../../../tests/test-utils.ts'
import { read, batchRead } from './read.ts'
import { mkdir } from './mkdir.ts'
import { write } from './write.ts'

let accessor: ReturnType<typeof makeMockAccessor>
beforeEach(() => {
  accessor = makeMockAccessor()
})
afterEach(() => undefined)

describe('opfs/read', () => {
  it('returns file bytes', async () => {
    await write(accessor, spec('/x'), new TextEncoder().encode('hello'))
    expect(new TextDecoder().decode(await read(accessor, spec('/x')))).toBe('hello')
  })
  it('throws "file not found" on missing', async () => {
    await expect(read(accessor, spec('/nope'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  it('slices the window off the File rather than reading the whole thing', async () => {
    await write(accessor, spec('/w'), new TextEncoder().encode('0123456789'))
    const dec = new TextDecoder()
    expect(dec.decode(await read(accessor, spec('/w'), { offset: 2, size: 3 }))).toBe('234')
    expect(dec.decode(await read(accessor, spec('/w'), { offset: 7 }))).toBe('789')
    expect(dec.decode(await read(accessor, spec('/w'), { size: 4 }))).toBe('0123')
  })
  it('clamps a window past EOF instead of throwing', async () => {
    await write(accessor, spec('/s'), new TextEncoder().encode('abc'))
    const dec = new TextDecoder()
    expect(dec.decode(await read(accessor, spec('/s'), { size: 100 }))).toBe('abc')
    expect((await read(accessor, spec('/s'), { offset: 99, size: 5 })).byteLength).toBe(0)
  })
})

// OPFS raises one TypeMismatchError for a plain file in the chain and for a
// directory at the leaf, where open(2) answers ENOTDIR and EISDIR.
describe('opfs/read tells a file in the chain from a directory leaf', () => {
  it('is ENOTDIR under a plain file and EISDIR for a directory', async () => {
    const accessor = makeMockAccessor()
    await write(accessor, spec('/plain'), new TextEncoder().encode('p'))
    await mkdir(accessor, spec('/d'))
    const codeOf = async (p: string): Promise<unknown> =>
      read(accessor, spec(p)).then(
        () => null,
        (e: unknown) => (e as { code?: string }).code,
      )
    expect(await codeOf('/plain/x')).toBe('ENOTDIR')
    expect(await codeOf('/plain/x/y')).toBe('ENOTDIR')
    expect(await codeOf('/d')).toBe('EISDIR')
    expect(await codeOf('/nope/x')).toBe('ENOENT')
  })
})

describe('opfs/batchRead', () => {
  it('resolves each folder once and answers only what its own reads would', async () => {
    // A directory, a file gone or longer than the limit, and a folder that
    // is not there are left for their own reads; each folder handle is taken
    // once for the whole batch, /a once for both folders in it too, and a
    // file named twice is read and recorded once.
    const enc = new TextEncoder()
    await mkdir(accessor, spec('/a'))
    await mkdir(accessor, spec('/a/sub'))
    await mkdir(accessor, spec('/a/p'))
    await mkdir(accessor, spec('/a/r'))
    await mkdir(accessor, spec('/b'))
    await write(accessor, spec('/a/x'), enc.encode('x\n'))
    await write(accessor, spec('/a/y'), enc.encode('y\n'))
    await write(accessor, spec('/a/long'), enc.encode('z'.repeat(9)))
    await write(accessor, spec('/a/p/q'), enc.encode('q\n'))
    await write(accessor, spec('/a/r/s'), enc.encode('s\n'))
    await write(accessor, spec('/b/c'), enc.encode('c\n'))
    const proto = Object.getPrototypeOf(await accessor.root()) as FileSystemDirectoryHandle
    const folders = vi.spyOn(proto, 'getDirectoryHandle')
    const keys = [
      '/a/x',
      '/a/sub',
      '/a/gone',
      '/a/long',
      '/gone/x',
      '/a/p/q',
      '/a/r/s',
      '/a/y',
      '/b/c',
      '/a/x',
    ]
    const [got, records] = await recordingScope(() => batchRead(accessor, keys.map(spec), 8))
    expect(got).toEqual(
      new Map([
        ['/a/x', enc.encode('x\n')],
        ['/a/p/q', enc.encode('q\n')],
        ['/a/r/s', enc.encode('s\n')],
        ['/a/y', enc.encode('y\n')],
        ['/b/c', enc.encode('c\n')],
      ]),
    )
    expect(folders.mock.calls.map(([name]) => name).sort()).toEqual(['a', 'b', 'gone', 'p', 'r'])
    expect(records.map((r) => [r.path, r.bytes, r.complete])).toEqual([
      ['/a/x', 2, true],
      ['/a/p/q', 2, true],
      ['/a/r/s', 2, true],
      ['/a/y', 2, true],
      ['/b/c', 2, true],
    ])
    folders.mockRestore()
  })

  it('keeps the files that fit its room', async () => {
    // A file that would take the batch past its room is left out before its
    // bytes are read, and a smaller one after it still fits.
    for (const [p, size] of [
      ['/f', 16],
      ['/g', 16],
      ['/h', 4],
    ] as const) {
      await write(accessor, spec(p), new Uint8Array(size))
    }
    const files = ['/f', '/g', '/h'].map(spec)
    expect([...(await batchRead(accessor, files, 64, 20)).keys()]).toEqual(['/f', '/h'])
    expect((await batchRead(accessor, files, 64, -1)).size).toBe(0)
    expect((await batchRead(accessor, files, 64)).size).toBe(3)
  })
})
