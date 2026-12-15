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
import { serve } from '../../../tests/fixtures/simworld_server.ts'
import { OneNoteNotebooks } from '../../../tests/fixtures/onenote_notebooks.ts'
import type { FileStat } from '../../types.ts'
import { DirListing, PathSpec, VFSName } from '../../types.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { REGISTRY } from '../registry.ts'
import { OneNoteVFS, VFS_MD } from './onenote.ts'

const DEC = new TextDecoder()

function spec(virtual: string): PathSpec {
  return new PathSpec({ virtual, directory: virtual, vfsPath: mountKey(virtual, '/onenote') })
}

function named(listed: FileStat[] | DirListing, name: string): FileStat {
  const rows = listed instanceof DirListing ? listed.entries : listed
  const row = rows.find((r) => r.name === name)
  if (row === undefined) throw new Error(`${name} is not listed`)
  return row
}

describe('onenote vfs', () => {
  it('is registered by name', async () => {
    const factory = REGISTRY.onenote
    expect(factory).toBeDefined()
    const vfs = await factory?.({ access_token: 't', user_id: 'ann' })
    expect(vfs).toBeInstanceOf(OneNoteVFS)
    expect(vfs?.name).toBe(VFSName.ONENOTE)
    expect((vfs as OneNoteVFS).accessor.config.userId).toBe('ann')
  })

  it('does not know page sizes before a read', () => {
    const vfs = new OneNoteVFS({ accessToken: 't' })
    expect(vfs.sizesAlwaysKnown).toBe(false)
    expect(vfs.cachesReads).toBe(true)
  })

  it('keeps the user and redacts the token in its state', async () => {
    const state = await new OneNoteVFS({ accessToken: 't', userId: 'ann' }).getState()
    expect(state.type).toBe(VFSName.ONENOTE)
    expect(state.config.userId).toBe('ann')
    expect(state.config.accessToken).toBe('<REDACTED>')
  })

  it('names the layout and the page html', () => {
    const rendered = VFS_MD.replace(/\{prefix\}/g, '/onenote')
    expect(rendered).toContain('<title>__<page-id>.html')
    expect(rendered).toContain('data-tag="to-do:completed"')
    expect(rendered).toContain('read-only')
  })
})

describe('onenote vfs on the fake', () => {
  let origin: string
  let notebooks: OneNoteNotebooks

  beforeAll(async () => {
    origin = await serve('onenote')
  })

  beforeEach(async () => {
    notebooks = new OneNoteNotebooks(origin)
    await notebooks.reset()
  })

  afterEach(async () => {
    await notebooks.run.close()
  })

  it('lists, stats and reads a page by the rows its listings name', async () => {
    const vfs = new OneNoteVFS(notebooks.config())
    const desk = named(await vfs.readdir(spec('/onenote')), 'Research Desk')
    const deskPath = '/onenote/Research Desk'
    const standards = named(await vfs.readdir(spec(deskPath), { entry: desk }), 'Standards')
    const section = `${deskPath}/Standards`
    const page = named(
      await vfs.readdir(spec(section), { entry: standards }),
      'Build_Conventions__0-std-conventions!1-01.html',
    )
    const path = spec(`${section}/${page.name}`)
    expect(await vfs.stat(path, { entry: page })).toBe(page)
    const html = DEC.decode(await vfs.read(path, { entry: page }))
    expect(html).toContain('<title>Build Conventions</title>')
  })
})
