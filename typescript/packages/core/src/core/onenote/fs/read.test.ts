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
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { CONTENT, OneNoteNotebooks } from '../../../../tests/fixtures/onenote_notebooks.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { read } from './read.ts'

const DEC = new TextDecoder()
const SECTION = '/onenote/Research Desk/Standards'
const CONVENTIONS = `${SECTION}/Build_Conventions__0-std-conventions!1-01.html`

function spec(virtual: string): PathSpec {
  return new PathSpec({
    virtual,
    directory: virtual.slice(0, virtual.lastIndexOf('/')),
    vfsPath: mountKey(virtual, '/onenote'),
  })
}

function page(pageId: string): FileStat {
  return new FileStat({ name: 'x.html', type: FileType.FILE, extra: { page_id: pageId } })
}

describe('onenote read', () => {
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

  it('reads a page as its html', async () => {
    await notebooks.run.recordRequests()
    const html = DEC.decode(
      await read(notebooks.accessor(), spec(CONVENTIONS), page('0-std-conventions!1-01')),
    )
    expect(html.startsWith('<html lang="en-US">')).toBe(true)
    expect(html).toContain('<title>Build Conventions</title>')
    expect(html).toContain('<td>Debt schedule</td><td>Marcus Webb</td>')
    expect(html).toContain('<a href="https://intranet.contoso.com/models">')
    expect(await notebooks.routes()).toEqual([`GET ${CONTENT}`])
  })

  it('reads a page whose id holds a double underscore', async () => {
    const path = spec('/onenote/Project Falcon/Open Items/Open_items__0-falcon__open!1-09.html')
    const html = DEC.decode(await read(notebooks.accessor(), path, page('0-falcon__open!1-09')))
    expect(html).toContain('Confirm the revolver size')
  })

  it('reports a page no listing names as absent', async () => {
    await expect(read(notebooks.accessor(), spec(CONVENTIONS), null)).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})
