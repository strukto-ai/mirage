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
import { PathSpec, type StatFn } from '../../../../types.ts'
import { enoent, fsError } from '../../../../errors/fs.ts'
import { destKind, sourceKind, targetDirError } from './operands.ts'
import { cpFlags } from './types.ts'

describe('cpGeneric -t/-T', () => {
  it('accepts the target directory as a PathSpec', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/d/keep', new Uint8Array([9])],
    ])
    const [, io] = await runCp(files, new Set(['/d']), ['/a.txt'], {
      flags: cpFlags({ targetDir: specOf('/d') }),
    })
    expect(io.exitCode).toBe(0)
    expect(files.get('/d/a.txt')).toEqual(new Uint8Array([1]))
  })

  it('a non-directory target directory fails the whole command', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/f.txt', new Uint8Array([2])],
    ])
    const [, io] = await runCp(files, new Set(), ['/a.txt'], {
      flags: cpFlags({ targetDir: PathSpec.fromStrPath('/f.txt') }),
    })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("cp: target directory '/f.txt': Not a directory\n")
  })

  it('refuses to overwrite a non-directory with a directory', async () => {
    const files = new Map([
      ['/f.txt', new Uint8Array([1])],
      ['/d/x.txt', new Uint8Array([2])],
    ])
    const [, io] = await runCp(files, new Set(['/d']), ['/d', '/f.txt'], { recursive: true })
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe(
      "cp: cannot overwrite non-directory '/f.txt' with directory '/d'\n",
    )
  })

  it('missing operands raise usage errors', async () => {
    await expect(runCp(new Map(), new Set(), [])).rejects.toThrow('cp: missing file operand')
    await expect(
      runCp(new Map([['/a.txt', new Uint8Array([1])]]), new Set(), ['/a.txt']),
    ).rejects.toThrow("missing destination file operand after '/a.txt'")
  })
})

// A probe refused in any way (a store's EACCES, EPERM, a read-only region)
// is GNU's Permission denied on the operand, at the operand or above it.
// Mirrors test_cp.py's test_a_refused_probe_reads_as_permission_denied.
describe('cp words a refused probe as Permission denied', () => {
  it.each(['EACCES', 'EPERM', 'EROFS'])('%s', async (code) => {
    const refused: StatFn = (p) => Promise.reject(fsError(keyOf(p), code))
    const above: StatFn = (p) =>
      Promise.reject(p.virtual === '/d/x' ? enoent(keyOf(p)) : fsError(keyOf(p), code))
    expect(await targetDirError('cp', refused, specOf('/d'))).toBe(
      "cp: target directory '/d': Permission denied",
    )
    for (const stat of [refused, above]) {
      expect(await destKind(stat, specOf('/d/x'))).toEqual({
        exists: false,
        isDir: false,
        condition: 'EACCES',
      })
      expect(await sourceKind(stat, specOf('/d/x'))).toEqual({ kind: null, condition: 'EACCES' })
    }
  })
})
