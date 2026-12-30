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

import { keyOf, specOf, runCp } from '../../../../../tests/fixtures/copy_strategies.ts'
import { describe, expect, it } from 'vitest'
import { type StatFn } from '../../../../types.ts'
import { enoent } from '../../../../errors/fs.ts'
import { entryKind } from '../../utils/paths.ts'
import { targetDirError } from './operands.ts'
import { overwriteGate } from './overwrite.ts'
import { cpFlags } from './types.ts'

const OLD = '2020-01-01T00:00:00+00:00'

describe('cpGeneric --update', () => {
  // Freshness cannot be proven without mtimes: the copy proceeds.
  it.each([
    ['older', OLD, 2],
    ['older', undefined, 1],
    ['none', undefined, 2],
  ] as const)('%s with mtime %s keeps byte %d', async (update, stamp, kept) => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/b.txt', new Uint8Array([2])],
    ])
    const stamps: [string, string][] =
      stamp === undefined
        ? []
        : [
            ['/a.txt', stamp],
            ['/b.txt', stamp],
          ]
    const [, io] = await runCp(files, new Set(), ['/a.txt', '/b.txt'], {
      mtimes: new Map(stamps),
      flags: cpFlags({ update }),
    })
    expect([io.exitCode, io.stderr]).toEqual([0, null])
    expect(files.get('/b.txt')).toEqual(new Uint8Array([kept]))
  })
})

describe('cp path probes', () => {
  const policy = { cmdName: 'cp', noClobber: true, update: null, backup: null, suffix: '~' }
  const boom: StatFn = () => Promise.reject(new Error('401 Unauthorized'))
  const missing: StatFn = (p) => Promise.reject(enoent(keyOf(p)))

  it('overwriteGate reports the backend error and refuses the overwrite', async () => {
    const errors: string[] = []
    expect(await overwriteGate(policy, boom, specOf('/a.txt'), specOf('/dst.txt'), errors)).toBe(
      false,
    )
    expect(errors).toEqual(["cp: cannot stat '/dst.txt': 401 Unauthorized"])
  })

  it('overwriteGate allows writing to a missing destination', async () => {
    const errors: string[] = []
    expect(await overwriteGate(policy, missing, specOf('/a.txt'), specOf('/dst.txt'), errors)).toBe(
      true,
    )
    expect(errors).toEqual([])
  })

  it('overwriteGate propagates an abort', async () => {
    const abort = new DOMException('execute aborted', 'AbortError')
    const stat: StatFn = () => Promise.reject(abort)
    const errors: string[] = []
    await expect(overwriteGate(policy, stat, specOf('/src'), specOf('/dst'), errors)).rejects.toBe(
      abort,
    )
    expect(errors).toEqual([])
  })

  it('entryKind rethrows instead of reporting the path as absent', async () => {
    await expect(entryKind(boom, specOf('/a.txt'))).rejects.toThrow('401 Unauthorized')
    expect(await entryKind(missing, specOf('/a.txt'))).toEqual({ exists: false, isDir: false })
  })

  it('targetDirError rethrows instead of claiming No such file or directory', async () => {
    await expect(targetDirError('cp', boom, specOf('/d'))).rejects.toThrow('401 Unauthorized')
    expect(await targetDirError('cp', missing, specOf('/d'))).toBe(
      "cp: target directory '/d': No such file or directory",
    )
  })
})
