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
import {
  CONTENT,
  CONVENTIONS,
  OneNoteNotebooks,
  PAGES,
  SCRATCH,
  STANDARDS,
} from '../../../tests/fixtures/onenote_notebooks.ts'
import { FileType } from '../../types.ts'
import { GraphError } from '../msgraph/client.ts'
import { PAGE_ORDER, listPages, pageContent, pageFilename, pageRows } from './pages.ts'

const DEC = new TextDecoder()

describe('onenote page names', () => {
  it('names a page file by its title and id', () => {
    expect(pageFilename('Build Conventions', '0-a!1-01')).toBe('Build_Conventions__0-a!1-01.html')
  })

  it('names an untitled page and makes a slash safe', () => {
    expect(pageFilename('', '0-a!1-02')).toBe('Untitled_Page__0-a!1-02.html')
    expect(pageFilename('Naming / Files', '0-a!1-03')).toBe('Naming_Files__0-a!1-03.html')
  })

  it('leaves a long title room for the id', () => {
    const name = pageFilename('年'.repeat(200), `0-${'a'.repeat(150)}`)
    expect(new TextEncoder().encode(name).length).toBeLessThanOrEqual(255)
    expect(name.endsWith(`__0-${'a'.repeat(150)}.html`)).toBe(true)
  })

  it('dates a row when last modified and gives it no size', () => {
    const [row] = pageRows([
      { id: '0-a!1-01', title: 'Naming', lastModifiedDateTime: '2026-01-02T03:04:05Z' },
    ])
    expect(row?.name).toBe('Naming__0-a!1-01.html')
    expect(row?.type).toBe(FileType.FILE)
    expect(row?.size).toBeNull()
    expect(row?.modified).toBe('2026-01-02T03:04:05Z')
    expect(row?.extra).toEqual({ page_id: '0-a!1-01' })
  })
})

describe('onenote page rows', () => {
  it('leaves a page with no title or time untitled and undated', () => {
    const [row] = pageRows([{ id: '0-b!1-02' }])
    expect(row?.name).toBe('Untitled_Page__0-b!1-02.html')
    expect(row?.modified).toBeNull()
  })
})

describe('onenote pages', () => {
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

  it('lists every page of a section', async () => {
    const accessor = notebooks.accessor()
    await notebooks.run.recordRequests()
    const pages = await listPages(accessor, STANDARDS)
    expect(pages.map((p) => String(p.title)).sort()).toEqual([
      'Build Conventions',
      'Naming',
      'Naming / Files',
    ])
    expect(Object.keys(pages[0] ?? {}).sort()).toEqual([
      'createdDateTime',
      'id',
      'lastModifiedDateTime',
      'title',
    ])
    expect(await listPages(accessor, SCRATCH)).toEqual([])
    expect(await notebooks.routes()).toEqual([`GET ${PAGES}`, `GET ${PAGES}`])
  })

  it('walks a section past one answer by skip', async () => {
    // 130 pages, each made before the last and edited after it, so the
    // oldest-first walk answers them in the reverse of Graph's default.
    const two = (n: number): string => String(n).padStart(2, '0')
    const bulk = Array.from({ length: 130 }, (_, at) => {
      const i = at + 1
      const made = 200 - i
      const three = String(i).padStart(3, '0')
      return {
        id: `0-bulk!1-${three}`,
        sectionId: SCRATCH,
        title: `Bulk ${three}`,
        createdDateTime: `2025-01-01T00:${two(Math.floor(made / 60))}:${two(made % 60)}Z`,
        lastModifiedDateTime: `2026-01-01T00:${two(Math.floor(i / 60))}:${two(i % 60)}Z`,
        seq: 1000 + i,
      }
    })
    await notebooks.run.addRows({ pages: bulk })
    await notebooks.run.recordRequests()
    const pages = await listPages(notebooks.accessor(), SCRATCH)
    expect(pages.map((p) => p.title)).toEqual(
      Array.from({ length: 130 }, (_, i) => `Bulk ${String(130 - i).padStart(3, '0')}`),
    )
    const asked = await notebooks.run.params('GET', PAGES)
    expect(asked.map((p) => [p.$skip, p.$top, p.$orderby])).toEqual([
      ['0', '100', PAGE_ORDER],
      ['100', '100', PAGE_ORDER],
    ])
  })

  it('reads a page as OneNote HTML', async () => {
    const accessor = notebooks.accessor()
    await notebooks.run.recordRequests()
    const html = DEC.decode(await pageContent(accessor, CONVENTIONS))
    expect(html).toContain('<title>Build Conventions</title>')
    expect(html).toContain('<meta name="created" content="2025-09-02T09:00:00.0000000" />')
    expect(html).toContain('<p data-tag="to-do">Review the scenario switch')
    expect(await notebooks.routes()).toEqual([`GET ${CONTENT}`])
  })

  it('reports a page Graph does not hold', async () => {
    await expect(pageContent(notebooks.accessor(), '0-missing!1-99')).rejects.toMatchObject({
      constructor: GraphError,
      status: 404,
      code: '20102',
    })
  })
})
