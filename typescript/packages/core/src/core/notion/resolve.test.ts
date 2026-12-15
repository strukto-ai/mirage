import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { NotionVFS } from '../../vfs/notion/notion.ts'
import { Workspace } from '../../workspace/workspace/workspace.ts'
import {
  CHILD,
  CHILDREN,
  NotionWorkspace,
  OTHER_ROW,
  PAGE,
  ROW,
  ROW_DIR,
  SOURCE_DIR,
} from '../../../tests/core/notion/workspace.ts'
import { serve } from '../../../tests/fixtures/simworld_server.ts'

let origin = ''
let notion: NotionWorkspace

beforeAll(async () => {
  origin = await serve('notion')
})

beforeEach(async () => {
  notion = new NotionWorkspace(origin)
  await notion.reset()
})

afterEach(async () => {
  await notion.close()
})

function mounted(): Workspace {
  return new Workspace({ '/': new NotionVFS({ accessor: notion.accessor() }) })
}

const ENTRY_POINTS = [
  ['stat', ''],
  ['stat', '/page.json'],
  ['readdir', ''],
  ['read', '/page.json'],
  ['stat', `/Child__${CHILD}`],
  ['read', `/Child__${CHILD}/page.json`],
  ['readdir', `/Child__${CHILD}`],
] as const

// The row named under another title, a row of another data source under this
// one's name, the row in the trash (Notion answers `archived` and `in_trash`
// from that one state), and the row as older API versions flagged a trashed
// page: `archived` alone, which the row's retrieve is answered with.
describe.each(['title', 'parent', 'trash', 'archived'])('a row changed by %s', (change) => {
  it.each(ENTRY_POINTS)('is absent to %s at the row%s', async (op, suffix) => {
    let segment = `Row-A__${ROW}`
    if (change === 'title') {
      segment = `Wrong__${ROW}`
    } else if (change === 'parent') {
      segment = `Row-A__${OTHER_ROW}`
    } else if (change === 'trash') {
      await notion.trash(ROW)
    } else {
      const row = await notion.get('pages', ROW)
      delete row.in_trash
      row.archived = true
      await notion.run.answerNext('GET', PAGE, 200, row, 100, `/v1/pages/${ROW}`)
    }
    await expect(mounted().dispatch(op, `${SOURCE_DIR}/${segment}${suffix}`)).rejects.toMatchObject(
      { code: 'ENOENT' },
    )
    expect(await notion.count(PAGE)).toBeGreaterThanOrEqual(1)
  })
})

it('keeps the containing row identity when reading a child', async () => {
  await mounted().dispatch('read', `${ROW_DIR}/Child__${CHILD}/page.json`)
  const pages = await notion.paths(PAGE)
  expect(pages).toContain(`/v1/pages/${ROW}`)
  expect(pages.at(-1)).toBe(`/v1/pages/${CHILD}`)
})

it('rejects a missing child beneath a valid row', async () => {
  const missing = 'c0000000-0000-4000-8000-00000000dead'
  await expect(
    mounted().dispatch('stat', `${ROW_DIR}/Fabricated__${missing}`),
  ).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await notion.paths(CHILDREN)).toEqual([`/v1/blocks/${ROW}/children`])
})
