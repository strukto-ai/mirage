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

import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { MountMode, PathSpec } from '../../../types.ts'
import { GoogleDriveVFS } from '../../../vfs/gdrive/gdrive.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { handedAt } from '../../../../tests/workspace/fixtures/handed.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { FOLDER_MIME, GoogleAccount } from '../../../../tests/core/google/account.ts'
import { readdir } from './readdir.ts'
import { mkdir } from './mkdir.ts'

let origin: string
let account: GoogleAccount

beforeAll(async () => {
  origin = await serve('gws')
})

beforeEach(() => {
  account = new GoogleAccount(origin)
})

afterEach(async () => {
  await account.run.close()
})

function workspace(): Workspace {
  return new Workspace({ '/d/': new GoogleDriveVFS(account.config()) }, { mode: MountMode.WRITE })
}

function spec(virtual: string): PathSpec {
  return PathSpec.fromStrPath(virtual)
}

describe('gdrive mkdir', () => {
  it('creates a folder', async () => {
    const client = account.driveClient()
    await mkdir(client, spec('/d'), false, await handedAt(readdir, client, spec('/d')))
    expect((await account.find('d'))?.mimeType).toBe(FOLDER_MIME)
  })

  // Twin of test_mkdir_stores_the_slash_a_stand_in_stands_for.
  it('stores the slash a stand-in stands for', async () => {
    const client = account.driveClient()
    const path = spec('/Q3∕Q4')
    const made = await mkdir(client, path, false, await handedAt(readdir, client, path))
    expect(made?.name).toBe('Q3∕Q4')
    expect((await account.item(String(made?.extra.file_id))).name).toBe('Q3/Q4')
  })

  it('missing parent raises ENOENT', async () => {
    const client = account.driveClient()
    await expect(
      mkdir(client, spec('/no/d'), false, await handedAt(readdir, client, spec('/no/d'))),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('-p builds the chain one level at a time and is idempotent', async () => {
    // -p is the mount's: it makes one level at a time, each handed the folder
    // the level above answered.
    const ws = workspace()
    try {
      await ws.dispatch('mkdir', '/d/a/b/c', [], { parents: true })
      const a = await account.find('a')
      const b = await account.find('b')
      const c = await account.find('c')
      expect(a && b && c).toBeTruthy()
      expect(b?.parents).toEqual([a?.id])
      expect(c?.parents).toEqual([b?.id])
      await ws.dispatch('mkdir', '/d/a/b/c', [], { parents: true })
      expect(await account.items()).toHaveLength(3)
    } finally {
      await ws.close()
    }
  })

  it('-p over a file raises EEXIST at the leaf and ENOTDIR mid-path', async () => {
    await account.upload('f.txt', 'x')
    const ws = workspace()
    try {
      await expect(ws.dispatch('mkdir', '/d/f.txt', [], { parents: true })).rejects.toMatchObject({
        code: 'EEXIST',
      })
      await expect(
        ws.dispatch('mkdir', '/d/f.txt/sub', [], { parents: true }),
      ).rejects.toMatchObject({ code: 'ENOTDIR' })
    } finally {
      await ws.close()
    }
  })
})
