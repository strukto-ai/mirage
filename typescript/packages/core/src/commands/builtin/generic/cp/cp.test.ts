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

import {
  specOf,
  makeBackend,
  runCp,
  copyCases,
  checkCopyCase,
} from '../../../../../tests/fixtures/copy_strategies.ts'
import { mountKey } from '../../../../utils/key_prefix.ts'
import { describe, expect, it } from 'vitest'
import { PathSpec } from '../../../../types.ts'
import { cpGeneric } from './cp.ts'
import { MountMode } from '../../../../types.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { cpFlags } from './types.ts'

describe('cpGeneric guards', () => {
  it('deep under a plain file still reports Not a directory', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/plain', new Uint8Array([2])],
    ])
    const [, io] = await runCp(files, new Set(['/']), ['/a.txt', '/plain/s/x.txt'])
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("cp: cannot stat '/plain/s/x.txt': Not a directory\n")
  })

  it('a SOURCE deep under a plain file reports Not a directory', async () => {
    const files = new Map([['/plain', new Uint8Array([2])]])
    const [, io] = await runCp(files, new Set(['/', '/d']), ['/plain/a/b', '/d'])
    expect(io.exitCode).toBe(1)
    expect(await io.stderrStr()).toBe("cp: cannot stat '/plain/a/b': Not a directory\n")
  })

  it('multiple sources with a slashed plain-file target report Not a directory', async () => {
    // GNU 9.7: `cp a b reg/` is `target 'reg/': Not a directory`, the
    // destination probe's verdict, where only a genuinely absent target is
    // `No such file or directory`.
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/b.txt', new Uint8Array([2])],
      ['/reg', new Uint8Array([3])],
    ])
    const { stat, copy, find } = makeBackend(files, new Set())
    await expect(
      cpGeneric(
        [specOf('/a.txt'), specOf('/b.txt'), slashed('/reg')],
        stat,
        { copy, find },
        cpFlags({}),
      ),
    ).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(
      cpGeneric(
        [specOf('/a.txt'), specOf('/b.txt'), slashed('/missing')],
        stat,
        { copy, find },
        cpFlags({}),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect([...files.keys()].sort()).toEqual(['/a.txt', '/b.txt', '/reg'])
  })

  it('refuses multiple sources when the target is not a directory', async () => {
    const files = new Map([
      ['/a.txt', new Uint8Array([1])],
      ['/b.txt', new Uint8Array([2])],
      ['/dst.txt', new Uint8Array([3])],
    ])
    await expect(runCp(files, new Set(), ['/a.txt', '/b.txt', '/dst.txt'])).rejects.toMatchObject({
      code: 'ENOTDIR',
    })
    expect(files.get('/dst.txt')).toEqual(new Uint8Array([3]))
  })
})

// The operand as the shell classifies `path/`: a normalized virtual path
// with the typed spelling, slash included, kept in rawPath.
function slashed(path: string): PathSpec {
  return new PathSpec({
    virtual: path,
    directory: path.slice(0, path.lastIndexOf('/')) || '/',
    resolved: false,
    vfsPath: mountKey(path, ''),
    rawPath: `${path}/`,
  })
}

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_cp.py.
it.each(copyCases.single_mount)('answers %s as GNU coreutils does', async (...row) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  await checkCopyCase(ws, row)
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory holding a directory m, which mirage mounts on its own; the
// hard-link rows were pinned with a tmpfs mounted at m. Mirrors test_cp.py.
it.each(copyCases.cross_mount)('answers %s across mounts as GNU coreutils does', async (...row) => {
  const ws = new Workspace(
    { '/data': new RAMVFS(), '/data/m': new RAMVFS() },
    { mode: MountMode.WRITE },
  )
  await checkCopyCase(ws, row)
})
