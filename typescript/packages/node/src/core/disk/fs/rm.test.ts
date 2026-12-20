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

import { access, chmod, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DiskAccessor } from '../../../accessor/disk.ts'
import { spec, tmpRoot } from '../../../../tests/test-utils.ts'
import type { FsError } from '@struktoai/mirage-core/errors/types'
import { rmR } from './rm.ts'

let root: string
let accessor: DiskAccessor
let cleanup: () => void

beforeEach(() => {
  ;({ root, accessor, cleanup } = tmpRoot('mirage-core-disk-rmR-'))
})
afterEach(() => {
  cleanup()
})

describe('core/disk/fs/rm.rmR', () => {
  it('removes a directory recursively', async () => {
    await mkdir(join(root, 'd'))
    await writeFile(join(root, 'd', 'x'), 'x')
    await rmR(accessor, spec('/d'))
    await expect(access(join(root, 'd'))).rejects.toThrow()
  })
  it('removes a single file', async () => {
    await writeFile(join(root, 'x'), '')
    await rmR(accessor, spec('/x'))
    await expect(access(join(root, 'x'))).rejects.toThrow()
  })
  it('is a no-op on missing path (force:true)', async () => {
    await expect(rmR(accessor, spec('/missing'))).resolves.toBeUndefined()
  })
  // GNU rm names the entry it could not remove, so the error carries that
  // entry's virtual path, never the host's.
  it.skipIf(process.getuid?.() === 0)('names a refused entry below the operand', async () => {
    await mkdir(join(root, 'd', 'e'), { recursive: true })
    await writeFile(join(root, 'd', 'e', 'f'), 'a')
    await chmod(join(root, 'd', 'e'), 0o555)
    try {
      const err = await rmR(accessor, spec('/d')).then(
        () => null,
        (thrown: unknown) => thrown as FsError,
      )
      expect(err?.code).toBe('EACCES')
      expect(err?.virtualPath.startsWith('/d/e')).toBe(true)
      expect(err?.message).not.toContain(root)
    } finally {
      await chmod(join(root, 'd', 'e'), 0o755)
    }
  })
})
