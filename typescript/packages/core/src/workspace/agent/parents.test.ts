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

import { expect, it, vi } from 'vitest'
import { eacces, eexist } from '../../errors/fs.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { ensureParents } from './parents.ts'

it('creates only missing directories', async () => {
  const ws = new Workspace({ '/tmp': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    const path = '/tmp/a/b/file.txt'
    await ensureParents(ws.vfs, path)
    await ensureParents(ws.vfs, path)

    expect(await ws.vfs.isDir('/tmp/a/b')).toBe(true)
    expect(await ws.vfs.exists(path)).toBe(false)
  } finally {
    await ws.close()
  }
})

it('accepts a parent created by another writer', async () => {
  const exists = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true)
  const mkdir = vi.fn().mockRejectedValue(eexist('/shared'))

  await ensureParents({ exists, mkdir }, '/shared/file.txt')

  expect(mkdir).toHaveBeenCalledExactlyOnceWith('/shared')
})

it('propagates mkdir failure when the parent is still missing', async () => {
  const denied = eacces('/private')
  const exists = vi.fn().mockResolvedValue(false)
  const mkdir = vi.fn().mockRejectedValue(denied)

  await expect(ensureParents({ exists, mkdir }, '/private/file.txt')).rejects.toBe(denied)
})
