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
import { GoogleAccount } from '../../tests/core/google/account.ts'
import { serve } from '../../tests/fixtures/simworld_server.ts'
import { PathSpec } from '../types.ts'
import { mountKey } from '../utils/key_prefix.ts'
import type { BaseVFS } from './base.ts'
import { buildVfs } from './registry.ts'

const editors = [
  { name: 'gdocs', mime: 'application/vnd.google-apps.document', suffix: '.gdoc.json' },
  { name: 'gsheets', mime: 'application/vnd.google-apps.spreadsheet', suffix: '.gsheet.json' },
  { name: 'gslides', mime: 'application/vnd.google-apps.presentation', suffix: '.gslide.json' },
]

let origin: string

beforeAll(async () => {
  origin = await serve('gws')
})

describe.each(editors)('registered $name mount', ({ name, mime, suffix }) => {
  const prefix = `/${name}`
  let account: GoogleAccount
  let vfs: BaseVFS

  beforeEach(async () => {
    account = new GoogleAccount(origin)
    vfs = await buildVfs(name, account.fields())
  })

  afterEach(async () => {
    await vfs.close()
    await account.run.close()
  })

  function spec(virtual: string): PathSpec {
    return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, prefix) })
  }

  async function makeFile(title: string): Promise<string> {
    const id = await account.create(title, mime)
    await account.patch(id, { modifiedTime: '2026-04-01T00:00:00.000Z' })
    return id
  }

  it('redacts credentials in snapshots', async () => {
    expect(await vfs.getState()).toMatchObject({
      type: name,
      config: { apiBase: account.run.url, accessToken: '<REDACTED>' },
    })
  })

  it('queries Drive for whole words only under a walk limit', async () => {
    const owned = spec(`${prefix}/owned`)
    const id = await makeFile('wombat')
    await account.run.recordRequests()
    const options = { wholeWord: true, ignoreCase: false }
    expect(
      await vfs.filesContaining(owned, 'wombat', { wholeWord: false, ignoreCase: false }),
    ).toBeNull()
    vfs.walkLimit = -1
    expect(await vfs.filesContaining(owned, 'wombat', options)).toBeNull()
    expect(await account.log()).toEqual([])
    vfs.walkLimit = 1
    const found = await vfs.filesContaining(owned, 'wombat', options)
    expect(found?.map((p) => p.virtual)).toEqual([
      `${prefix}/owned/2026-04-01_wombat__${id}${suffix}`,
    ])
  })

  it('uses the listed entry to rename and remove its Drive file', async () => {
    const id = await makeFile('Draft')
    const src = spec(`${prefix}/owned/2026-04-01_Draft__${id}${suffix}`)
    const dst = spec(`${prefix}/owned/2026-04-01_Final__${id}${suffix}`)
    await expect(vfs.rename(src, dst)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(vfs.unlink(src)).rejects.toMatchObject({ code: 'ENOENT' })
    await vfs.rename(src, dst, { entry: await vfs.stat(src) })
    expect((await account.item(id)).name).toBe('Final')
    await vfs.unlink(dst, { entry: await vfs.stat(dst) })
    await expect(vfs.stat(dst)).rejects.toMatchObject({ code: 'ENOENT' })
  })
})
