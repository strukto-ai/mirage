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

import { createHash } from 'node:crypto'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { DirListing, FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { ManualClock } from '../../../utils/clock.ts'
import { GoogleDriveVFS } from '../../../vfs/gdrive/gdrive.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { GoogleApiError } from '../../google/errors.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import {
  DRIVES,
  FILES,
  FOLDER_MIME,
  GoogleAccount,
  UNTIL_CLEARED,
  type DriveListing,
} from '../../../../tests/core/google/account.ts'
import { entryAt } from '../../../../tests/workspace/fixtures/handed.ts'
import { itemsNaming, listedNames, liveRow, readdir, statFromItem, vfsName } from './readdir.ts'

const DOC_MIME = 'application/vnd.google-apps.document'
const ROOT = new PathSpec({ vfsPath: '', virtual: '/', directory: '/' })
const TIMEOUT = 0.2
const EARLY = '2026-01-05T09:00:00.000Z'
const LATE = '2026-01-06T09:00:00.000Z'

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

function rows(listed: readonly FileStat[] | DirListing): Map<string, FileStat> {
  const found = listed instanceof DirListing ? listed.entries : listed
  return new Map(found.map((row) => [row.name, row]))
}

/**
 * `listing` with `fields` set on the row named `name`, a field set to null
 * taken off it.
 */
function withFields(
  listing: DriveListing,
  name: string,
  fields: Record<string, string | null>,
): DriveListing {
  return {
    ...listing,
    files: listing.files.map((row) => {
      if (row.name !== name) return row
      const changed = Object.fromEntries(
        Object.entries({ ...row, ...fields }).filter(([key]) => fields[key] !== null),
      )
      return changed as typeof row
    }),
  }
}

function md5(data: string): string {
  return createHash('md5').update(data).digest('hex')
}

// Mirrors python's test_a_stat_after_the_listings_drop_lists_the_ids_again.
describe('a stat after the listings drop', () => {
  it.each(['updated', 'deleted', 'renamed-folder'])('lists the ids again: %s', async (change) => {
    const oldFolder = await account.folder('docs')
    await account.upload('report.pdf', 'old', oldFolder)
    const vfs = new GoogleDriveVFS(account.config())
    const ws = new Workspace({ '/drive/': vfs }, { mode: MountMode.READ })
    try {
      await ws.dispatch('readdir', '/drive/docs')
      await ws.mount('/drive/').indexStore.invalidate()
      await account.delete(oldFolder)
      const newFolder = await account.folder(change === 'renamed-folder' ? 'renamed' : 'docs')
      const newFile =
        change === 'deleted' ? null : await account.upload('report.pdf', 'x'.repeat(42), newFolder)
      await account.run.recordRequests()
      if (change === 'updated') {
        const result = (await ws.dispatch('stat', '/drive/docs/report.pdf')) as FileStat
        expect(result.extra.file_id).toBe(newFile)
        expect(result.size).toBe(42)
      } else {
        await expect(ws.dispatch('stat', '/drive/docs/report.pdf')).rejects.toMatchObject({
          code: 'ENOENT',
        })
      }
      const listed = (await account.log()).filter(([name]) => name === 'list').map(([, d]) => d)
      expect(listed[0]).toBe('root')
      expect(listed).not.toContain(oldFolder)
    } finally {
      await ws.close()
    }
  })
})

describe('gdrive readdir', () => {
  it('lists the root', async () => {
    const made = await account.upload('readme.txt', 'hi')
    const listed = rows(await readdir(account.driveClient(), ROOT))
    expect(listed.get('readme.txt')?.extra.file_id).toBe(made)
  })

  it('lists a folder by the id its row names, in its shared drive', async () => {
    // The row names the folder "docs" but carries the id of "other": the
    // listing follows the id and the drive, never the name.
    const drive = await account.sharedDrive('Team')
    await account.upload('notes.txt', 'n', await account.folder('docs', drive))
    const other = await account.folder('other', drive)
    await account.upload('x.txt', 'x', other)
    const folder = new FileStat({
      name: 'docs',
      type: FileType.DIRECTORY,
      extra: { file_id: other, drive_id: drive },
    })
    await account.run.recordRequests()
    const listed = rows(
      await readdir(
        account.driveClient(),
        new PathSpec({ vfsPath: 'docs', virtual: '/docs', directory: '/docs' }),
        folder,
      ),
    )
    expect([...listed.keys()]).toEqual(['x.txt'])
    expect((await account.listings()).map((l) => [l.folders, l.drive])).toEqual([[[other], drive]])
  })

  it('answers ENOENT for nothing', async () => {
    await expect(
      readdir(
        account.driveClient(),
        new PathSpec({ vfsPath: 'docs', virtual: '/docs', directory: '/docs' }),
      ),
    ).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('answers ENOTDIR under a file', async () => {
    // Listing a file's own id answers with an empty child set rather than an
    // error, so the row has to refuse at the file itself or `/a.txt/x` comes
    // back ENOENT where opendir(2) says ENOTDIR.
    const made = await account.upload('a.txt', 'a')
    const row = new FileStat({ name: 'a.txt', type: FileType.FILE, extra: { file_id: made } })
    await account.run.recordRequests()
    await expect(
      readdir(
        account.driveClient(),
        new PathSpec({ vfsPath: 'a.txt', virtual: '/a.txt', directory: '/a.txt' }),
        row,
      ),
    ).rejects.toMatchObject({ code: 'ENOTDIR' })
    expect(await account.log()).toEqual([])
  })
})

describe('readdir shared drives', () => {
  it('surfaces shared drives as top-level directories', async () => {
    await account.upload('readme.txt', 'hi')
    const drive = await account.sharedDrive('Team Drive')
    const listed = rows(await readdir(account.driveClient(), ROOT))
    expect(listed.has('readme.txt')).toBe(true)
    expect(listed.get('Team Drive')?.type).toBe(FileType.DIRECTORY)
    expect(listed.get('Team Drive')?.extra.drive_id).toBe(drive)
  })

  it('uniquifies duplicate shared drive names', async () => {
    const first = await account.sharedDrive('Team')
    const second = await account.sharedDrive('Team')
    const third = await account.sharedDrive('Team')
    const listed = rows(await readdir(account.driveClient(), ROOT))
    expect([...listed.keys()]).toEqual(['Team', 'Team [Shared Drive 2]', 'Team [Shared Drive]'])
    expect(listed.get('Team')?.extra.file_id).toBe(first)
    expect(listed.get('Team [Shared Drive]')?.extra.file_id).toBe(second)
    expect(listed.get('Team [Shared Drive 2]')?.extra.file_id).toBe(third)
  })

  // Twin of test_a_slash_in_a_shared_drive_name_lists_as_its_stand_in.
  it('lists a slash in a shared drive name as its stand-in', async () => {
    const folder = await account.folder('Ops/EU')
    const drive = await account.sharedDrive('Ops/EU')
    const listed = rows(await readdir(account.driveClient(), ROOT))
    expect(listed.get('Ops∕EU')?.extra.file_id).toBe(folder)
    expect(listed.get('Ops∕EU [Shared Drive]')?.extra.file_id).toBe(drive)
  })

  it.each(['forbidden', 'dropped', 'timeout'])(
    'answers a root short of its shared drives as partial: %s',
    async (failure) => {
      // A short root listing must not be kept as the directory: it would hold
      // the mount My-Drive-only until it expires, long after the cause (a
      // missing scope) is fixed. The rows are real, so they come back as a
      // partial listing, and the next readdir retries enumeration.
      const made = await account.upload('readme.txt', 'hi')
      await account.sharedDrive('Team')
      if (failure === 'forbidden') {
        await account.refuse('GET', DRIVES, 403, 'Insufficient scope')
      } else {
        await account.run.answerNext(
          'GET',
          DRIVES,
          failure === 'timeout' ? 200 : null,
          undefined,
          UNTIL_CLEARED,
          undefined,
          undefined,
          failure === 'timeout' ? TIMEOUT * 5000 : 0,
        )
      }
      const refused = account.driveClient(new ManualClock(), { timeout: TIMEOUT })
      const short = await readdir(refused, ROOT)
      expect(short).toBeInstanceOf(DirListing)
      expect((short as DirListing).partial).toBe(true)
      expect(rows(short).get('readme.txt')?.extra.file_id).toBe(made)
      expect(rows(short).has('Team')).toBe(false)
      await account.run.clearAnswers()
      const full = await readdir(account.driveClient(), ROOT)
      expect(full).not.toBeInstanceOf(DirListing)
      expect(rows(full).has('Team')).toBe(true)
    },
  )

  it('raises any other fault in listing the shared drives', async () => {
    // Only Drive refusing or the network failing makes the root partial; any
    // other fault is raised, not hidden behind a My-Drive-only listing. A row
    // that is no drive at all fails as it is read, after the listing.
    await account.upload('readme.txt', 'hi')
    await account.run.answerNext('GET', DRIVES, 200, { drives: [null] })
    await expect(readdir(account.driveClient(), ROOT)).rejects.toThrow(TypeError)
  })

  it('leaves a shared drive root without a token', async () => {
    await account.sharedDrive('Team Drive')
    const row = rows(await readdir(account.driveClient(), ROOT)).get('Team Drive')
    expect(row?.extra.md5_checksum).toBeUndefined()
    expect(row?.fingerprint).toBeNull()
  })
})

describe('readdir rows', () => {
  it('render google-apps files with their extensions', async () => {
    await account.create('My Document', DOC_MIME)
    await account.create('My Sheet', 'application/vnd.google-apps.spreadsheet')
    await account.create('My Slides', 'application/vnd.google-apps.presentation')
    const listed = rows(await readdir(account.driveClient(), ROOT))
    expect([...listed.keys()].sort()).toEqual([
      'My Document.gdoc.json',
      'My Sheet.gsheet.json',
      'My Slides.gslide.json',
    ])
  })

  it('keep Drive size for binaries and move google-apps source size to extra', async () => {
    await account.upload('report.pdf', 'p'.repeat(2048))
    await account.create('My Document', DOC_MIME)
    const listed = rows(await readdir(account.driveClient(), ROOT))
    // Binary files download raw: Drive's size is the rendered byte length.
    expect(listed.get('report.pdf')?.size).toBe(2048)
    // Google-apps files render to JSON: Drive's source size must not become
    // the row's size, it lives in extra only.
    // Drive sizes a settled Docs file at 1024 bytes.
    const doc = listed.get('My Document.gdoc.json')
    expect(doc?.size).toBeNull()
    expect(doc?.extra.source_size).toBe(1024)
  })

  it.each([
    ['', '0', 0],
    ['x'.repeat(42), '42', 42],
    ['x'.repeat(42), null, null],
  ])('keep a binary size and never use the quota (%#)', async (data, reported, expected) => {
    await account.upload('file.txt', data)
    // Drive's quotaBytesUsed beside the size, and no size at all for the last
    // case: neither is a state the fake reaches, so its own listing is
    // answered with those fields changed.
    await account.run.answerNext(
      'GET',
      FILES,
      200,
      withFields(await account.listing(), 'file.txt', { quotaBytesUsed: '99', size: reported }),
    )
    const listed = rows(await readdir(account.driveClient(), PathSpec.fromStrPath('/drive', '')))
    expect(listed.get('file.txt')?.size).toBe(expected)
  })

  it('carry both content tokens for a binary file', async () => {
    const data = 'p'.repeat(2048)
    const made = await account.upload('report.pdf', data)
    const revision = (await account.item(made)).headRevisionId
    const row = rows(await readdir(account.driveClient(), ROOT)).get('report.pdf')
    expect(row?.extra.md5_checksum).toBe(md5(data))
    expect(row?.extra.head_revision_id).toBe(revision)
    expect(row?.fingerprint).toBe(md5(data))
  })

  it('omit what a native file does not have, and keep the drive beside the tokens', async () => {
    const drive = await account.sharedDrive('Team')
    const data = 'p'.repeat(2048)
    await account.upload('report.pdf', data, drive)
    await account.create('My Document', DOC_MIME, drive)
    const client = account.driveClient()
    const path = PathSpec.fromStrPath('/Team')
    const folder = await entryAt(readdir, client, path)
    const listed = rows(await readdir(client, path, folder))
    const binary = listed.get('report.pdf')
    expect(binary?.extra.drive_id).toBe(drive)
    expect(binary?.extra.md5_checksum).toBe(md5(data))
    const native = listed.get('My Document.gdoc.json')
    expect(native?.extra.drive_id).toBe(drive)
    expect(native?.extra.source_size).toBe(1024)
    expect('md5_checksum' in (native?.extra ?? {})).toBe(false)
    expect('head_revision_id' in (native?.extra ?? {})).toBe(false)
  })

  it('list a scoped mount from its folder', async () => {
    const scope = await account.folder('scope')
    await account.upload('in.txt', 'x', scope)
    await account.upload('out.txt', 'y')
    const listed = rows(await readdir(account.driveClient(undefined, { folderId: scope }), ROOT))
    expect([...listed.keys()]).toEqual(['in.txt'])
  })
})

// Mirrors python's test_a_listed_file_deleted_since_is_looked_up_again.
describe('a listed file deleted since', () => {
  it.each([true, false])('is looked up again (replaced: %s)', async (replaced) => {
    // Once another client deletes the file a listing named, the folder's
    // items of its name no longer give the path to it; the folder is listed
    // again, and what it names at the path now answers, null for nothing.
    const folder = await account.folder('docs')
    const listedId = await account.upload('a.txt', 'old', folder)
    const client = account.driveClient()
    const path = PathSpec.fromStrPath('/docs/a.txt')
    const listed = await entryAt(readdir, client, path)
    await account.delete(listedId)
    const made = replaced ? await account.upload('a.txt', 'new', folder) : null
    const row = await liveRow(client, path, listed)
    if (made === null) expect(row).toBeNull()
    else expect(row?.extra.file_id).toBe(made)
  })

  it('raises a refused lookup of a listed file', async () => {
    // A refusal of the query that confirms a listed row reaches the caller
    // as it is.
    const folder = await account.folder('docs')
    await account.upload('a.txt', 'a', folder)
    const client = account.driveClient()
    const path = PathSpec.fromStrPath('/docs/a.txt')
    const listed = await entryAt(readdir, client, path)
    await account.refuse('GET', FILES, 403, 'Forbidden')
    const raised = liveRow(client, path, listed)
    await expect(raised).rejects.toBeInstanceOf(GoogleApiError)
    await expect(raised).rejects.toMatchObject({ status: 403, message: 'Forbidden' })
  })
})

describe('a name two items of a folder share', () => {
  it('renders a native suffix in the vfs name', () => {
    expect(vfsName({ id: 'd', name: 'Report', mimeType: DOC_MIME })).toBe('Report.gdoc.json')
    expect(vfsName({ id: 'a', name: 'a.txt', mimeType: 'text/plain' })).toBe('a.txt')
  })

  // Twin of test_a_slash_in_a_drive_name_lists_as_its_stand_in.
  it.each([
    ['Lease 7/1.txt', 'text/plain', 'Lease 7∕1.txt'],
    ['/a//b/', FOLDER_MIME, '∕a∕∕b∕'],
    ['Q3/Q4', DOC_MIME, 'Q3∕Q4.gdoc.json'],
    ['.env', 'text/plain', '.env'],
  ])('lists the Drive name %s with its slashes as stand-ins', (name, mimeType, listed) => {
    const item = { id: 'i', name, mimeType }
    expect(vfsName(item)).toBe(listed)
    expect(statFromItem(item).name).toBe(listed)
  })

  it('finds a file below names with slashes', async () => {
    const folder = await account.folder('Q3/Q4')
    const made = await account.upload('Lease 7/1.txt', 'x', folder)
    const path = PathSpec.fromStrPath('/Q3∕Q4/Lease 7∕1.txt')
    const found = await entryAt(readdir, account.driveClient(), path)
    expect(found?.extra.file_id).toBe(made)
  })

  // Twin of test_a_slash_and_its_stand_in_share_a_name: both render a∕b.txt,
  // so the older one lists with its id, and a lookup of the name reads the
  // folder rather than ask for one of them.
  it('is shared by a slash and its stand-in', async () => {
    const standIn = await account.upload('a∕b.txt', 'stand-in')
    const slash = await account.upload('a/b.txt', 'slash')
    await account.patch(slash, { modifiedTime: EARLY })
    await account.patch(standIn, { modifiedTime: LATE })
    const client = account.driveClient()
    const listed = rows(await readdir(client, ROOT))
    expect(listed.get('a∕b.txt')?.extra.file_id).toBe(standIn)
    expect(listed.get(`a∕b__${slash}.txt`)?.extra.file_id).toBe(slash)
    const [items, whole] = await itemsNaming(client.drive, 'root', null, new Set(['a∕b.txt']))
    expect(new Set(items.map((item) => item.id))).toEqual(new Set([standIn, slash]))
    expect(whole).toBe(true)
  })

  it.each(['first', 'second'])('is kept by the newest, listed %s', async (newest) => {
    // Two uploads of one name are two Drive files with ids of their own; the
    // most recently modified lists under the name, whichever Drive answers
    // first, and the other under the name with its id.
    const first = await account.upload('report.xlsx', 'one')
    const second = await account.upload('report.xlsx', 'two')
    const [old, made] = newest === 'first' ? [second, first] : [first, second]
    await account.patch(old, { modifiedTime: EARLY })
    await account.patch(made, { modifiedTime: LATE })
    const listed = rows(await readdir(account.driveClient(), ROOT))
    expect([...listed.keys()].sort()).toEqual(['report.xlsx', `report__${old}.xlsx`].sort())
    expect(listed.get('report.xlsx')?.extra.file_id).toBe(made)
    expect(listed.get(`report__${old}.xlsx`)?.extra.file_id).toBe(old)
    expect(listed.get(`report__${old}.xlsx`)?.size).toBe(3)
  })

  it('takes the id before a native suffix, and on a folder', async () => {
    const oldDoc = await account.create('Plan', DOC_MIME)
    const newDoc = await account.create('Plan', DOC_MIME)
    const oldDir = await account.folder('docs')
    const newDir = await account.folder('docs')
    for (const [made, when] of [
      [oldDoc, EARLY],
      [newDoc, LATE],
      [oldDir, EARLY],
      [newDir, LATE],
    ] as const) {
      await account.patch(made, { modifiedTime: when })
    }
    const listed = rows(await readdir(account.driveClient(), ROOT))
    expect(listed.get('Plan.gdoc.json')?.extra.file_id).toBe(newDoc)
    expect(listed.get(`Plan__${oldDoc}.gdoc.json`)?.extra.file_id).toBe(oldDoc)
    expect(listed.get('docs')?.extra.file_id).toBe(newDir)
    expect(listed.get(`docs__${oldDir}`)?.type).toBe(FileType.DIRECTORY)
  })

  it('still fits NAME_MAX with the id', () => {
    const name = `${'x'.repeat(250)}.xlsx`
    const listed = listedNames([
      { id: 'old', name, modifiedTime: EARLY },
      { id: 'new', name, modifiedTime: LATE },
    ])
    expect(listed[1]).toBe(name)
    expect(listed[0]).toBe(`${'x'.repeat(245)}__old.xlsx`)
    expect(new TextEncoder().encode(listed[0]).length).toBe(255)
  })

  it('confirms a listed older file under the name with its id', async () => {
    // The id a row names is confirmed under the name the listing gave it, the
    // id included, by one query for the items of the name it shares, so a
    // write to it goes to that file.
    const folder = await account.folder('docs')
    const old = await account.upload('a.txt', 'old', folder)
    const made = await account.upload('a.txt', 'new', folder)
    await account.patch(old, { modifiedTime: EARLY })
    await account.patch(made, { modifiedTime: LATE })
    const client = account.driveClient()
    const path = PathSpec.fromStrPath(`/docs/a__${old}.txt`)
    const listed = await entryAt(readdir, client, path)
    await account.run.recordRequests()
    const row = await liveRow(client, path, listed)
    expect(row?.name).toBe(`a__${old}.txt`)
    expect(row?.extra.file_id).toBe(old)
    expect(row?.extra.shared_name).toBe('a.txt')
    expect(await account.log()).toEqual([['list', folder]])
  })

  it('gives the path to a newer file of the name filed since', async () => {
    // Another client filing a newer file of a listed name takes the name: the
    // path names the newer file now, and a change to the path lands on it.
    const folder = await account.folder('docs')
    const listedId = await account.upload('a.txt', 'old', folder)
    await account.patch(listedId, { modifiedTime: EARLY })
    const client = account.driveClient()
    const path = PathSpec.fromStrPath('/docs/a.txt')
    const listed = await entryAt(readdir, client, path)
    const newer = await account.upload('a.txt', 'new', folder)
    await account.patch(newer, { modifiedTime: LATE })
    const row = await liveRow(client, path, listed)
    expect(row?.extra.file_id).toBe(newer)
  })

  it("drops an older file's path once the newer one is gone", async () => {
    // An older file's path carries its id only while a newer file holds the
    // name: once the newer one is gone the path with its id names nothing.
    const folder = await account.folder('docs')
    const old = await account.upload('a.txt', 'old', folder)
    const made = await account.upload('a.txt', 'new', folder)
    await account.patch(old, { modifiedTime: EARLY })
    await account.patch(made, { modifiedTime: LATE })
    const client = account.driveClient()
    const path = PathSpec.fromStrPath(`/docs/a__${old}.txt`)
    const listed = await entryAt(readdir, client, path)
    await account.delete(made)
    expect(await liveRow(client, path, listed)).toBeNull()
  })

  it('never gives a name held outright as an alias', () => {
    // A file literally named like another's alias keeps its name; the alias
    // takes a count after the id, the next free one.
    const listed = listedNames([
      { id: 'X', name: 'a.txt', modifiedTime: EARLY },
      { id: 'Y', name: 'a.txt', modifiedTime: LATE },
      { id: 'Z', name: 'a__X.txt', modifiedTime: EARLY },
      { id: 'W', name: 'a__X__2.txt', modifiedTime: EARLY },
    ])
    expect(listed).toEqual(['a__X__3.txt', 'a.txt', 'a__X.txt', 'a__X__2.txt'])
  })

  it('finds a free alias past NAME_MAX', () => {
    // Each candidate alias of a 255-byte name is cut to fit and differs from
    // the others, so a free one is found however many are held.
    const name = `${'x'.repeat(250)}.xlsx`
    const items: { id: string; name: string; modifiedTime: string }[] = [
      { id: 'old', name, modifiedTime: EARLY },
      { id: 'new', name, modifiedTime: LATE },
    ]
    const held = new Set<string>()
    for (let n = 0; n < 12; n += 1) {
      const alias = listedNames(items)[0] ?? ''
      expect(held.has(alias)).toBe(false)
      expect(new TextEncoder().encode(alias).length).toBeLessThanOrEqual(255)
      held.add(alias)
      items.push({ id: `h${String(n)}`, name: alias, modifiedTime: EARLY })
    }
  })

  // Twin of test_a_path_two_groups_alias_alike_names_the_listed_file: folders
  // named `docs__<B>.txt` and files named `docs.txt__<F>` both alias their older
  // item to `docs__<B>.txt__<F>`; only the whole folder settles which takes it,
  // so every listed path still names the file the listing gave it.
  it('resolves a path two groups alias alike to the listed file', async () => {
    const folder = await account.folder('docs')
    const oldDir = await account.folder('tmp-a', folder)
    const newDir = await account.folder('tmp-b', folder)
    const oldFile = await account.upload('tmp-c', 'old', folder)
    const newFile = await account.upload('tmp-d', 'new', folder)
    for (const [made, name, when] of [
      [oldDir, `docs__${oldFile}.txt`, EARLY],
      [newDir, `docs__${oldFile}.txt`, LATE],
      [oldFile, `docs.txt__${oldDir}`, EARLY],
      [newFile, `docs.txt__${oldDir}`, LATE],
    ] as const) {
      await account.patch(made, { name, modifiedTime: when })
    }
    const client = account.driveClient()
    const docs = await entryAt(readdir, client, PathSpec.fromStrPath('/docs'))
    const listed = rows(await readdir(client, PathSpec.fromStrPath('/docs'), docs))
    expect(listed.size).toBe(4)
    for (const [name, row] of listed) {
      const live = await liveRow(client, PathSpec.fromStrPath(`/docs/${name}`), row)
      expect(live?.extra.file_id).toBe(row.extra.file_id)
    }
  })
})
