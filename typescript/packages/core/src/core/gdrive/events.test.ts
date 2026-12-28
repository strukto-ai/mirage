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
import { PathSpec, type Delta } from '../../types.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { serve, type JsonValue } from '../../../tests/fixtures/simworld_server.ts'
import { FILE, FILES, GoogleAccount } from '../../../tests/core/google/account.ts'
import { buildDeltaHook } from './events.ts'

const ROOT = new PathSpec({
  virtual: '/drive',
  directory: '/drive',
  vfsPath: mountKey('/drive', '/drive'),
})
const CHANGES = '/drive/v3/changes'
const DOC_MIME = 'application/vnd.google-apps.document'
// Stamped on an item to change it: an item whose modified time is no longer
// its creation time is an update, never a create.
const EDITED = '2030-01-01T00:00:00.000Z'
const EDITED_AGAIN = '2030-01-02T00:00:00.000Z'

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

function kinds(delta: Delta): string[][] {
  return delta.changes.map((c) => [c.kind, c.path.virtual])
}

async function pageToken(): Promise<string> {
  return (await account.run.call<{ startPageToken: string }>('GET', `${CHANGES}/startPageToken`))
    .startPageToken
}

// Twin of test_changes_are_placed_by_their_parents.
describe('GDriveDeltaHook', () => {
  it('places changes by their parents', async () => {
    const docs = await account.folder('Docs')
    const sub = await account.folder('Sub', docs)
    const doc = await account.create('b', DOC_MIME, sub)
    const elsewhere = await account.folder('Elsewhere')
    const stray = await account.upload('c.txt', 'c', elsewhere)
    // A My Drive folder takes the shared drive's name in the root listing.
    await account.folder('Team')
    const drive = await account.sharedDrive('Team')
    const inDrive = await account.upload('d.txt', 'd', drive)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)

    await account.patch(docs, { modifiedTime: EDITED })
    const made = await account.upload('a.txt', 'a', docs)
    for (const id of [doc, stray, inDrive]) await account.patch(id, { modifiedTime: EDITED })
    // A folder shared with the account rather than kept in its Drive: Drive
    // names no parent for it, so nothing in it is on the mount.
    const shared: Record<string, JsonValue> = { ...(await account.item(elsewhere)) }
    delete shared.parents
    await account.run.answerNext('GET', FILE, 200, shared, 1, `${FILES}/${elsewhere}`)
    const first = await hook.pull(ROOT, baseline.checkpoint)

    const afterFirst = await pageToken()
    await account.patch(docs, { name: 'Papers', modifiedTime: EDITED_AGAIN })
    await account.patch(made, { trashed: true })
    await account.delete(await account.upload('unseen.txt', 'u'))
    // The shared drive itself changed: the fake's feed names files only, so
    // its own page is answered with Drive's drive change added.
    const page = await account.run.call<{ [key: string]: JsonValue; changes: JsonValue[] }>(
      'GET',
      `${CHANGES}?pageToken=${afterFirst}&fields=*`,
    )
    page.changes.push({ kind: 'drive#change', changeType: 'drive', driveId: drive })
    await account.run.answerNext('GET', CHANGES, 200, page)
    const second = await hook.pull(ROOT, first.checkpoint)

    expect(baseline.changes).toEqual([])
    expect(kinds(first)).toEqual([
      ['update', '/drive/Docs'],
      ['create', '/drive/Docs/a.txt'],
      ['update', '/drive/Docs/Sub/b.gdoc.json'],
      ['update', '/drive/Team [Shared Drive]/d.txt'],
    ])
    expect(kinds(second)).toEqual([
      ['delete', '/drive/Docs'],
      ['create', '/drive/Papers'],
      ['delete', '/drive/Docs/a.txt'],
      ['unknown', '/drive'],
    ])
  })

  // Twin of test_a_child_listed_before_its_renamed_folder_lands_in_it.
  it('places a child listed before its renamed folder in that folder', async () => {
    const docs = await account.folder('Docs')
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(docs, { modifiedTime: EDITED })
    const first = await hook.pull(ROOT, baseline.checkpoint)
    // The new file is listed before the rename of the folder it is in.
    await account.upload('a.txt', 'a', docs)
    await account.patch(docs, { name: 'Papers', modifiedTime: EDITED_AGAIN })
    const second = await hook.pull(ROOT, first.checkpoint)
    expect(kinds(first)).toEqual([['update', '/drive/Docs']])
    expect(kinds(second)).toEqual([
      ['create', '/drive/Papers/a.txt'],
      ['delete', '/drive/Docs'],
      ['create', '/drive/Papers'],
    ])
  })

  // Twin of test_a_shared_drive_is_named_as_the_root_listing_names_it_now: a My
  // Drive folder named like the drive arrives between two reads, and the root
  // listing renames the drive "Team [Shared Drive]".
  it('names a shared drive as the root listing names it now', async () => {
    const drive = await account.sharedDrive('Team')
    const inDrive = await account.upload('d.txt', 'd', drive)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(inDrive, { modifiedTime: EDITED })
    const first = await hook.pull(ROOT, baseline.checkpoint)
    await account.folder('Team')
    await account.patch(inDrive, { modifiedTime: EDITED_AGAIN })
    const second = await hook.pull(ROOT, first.checkpoint)
    expect(kinds(first)).toEqual([['update', '/drive/Team/d.txt']])
    expect(kinds(second)).toEqual([
      ['create', '/drive/Team'],
      ['delete', '/drive/Team/d.txt'],
      ['create', '/drive/Team [Shared Drive]/d.txt'],
    ])
  })

  // Twin of test_a_folder_taking_anothers_name_keeps_its_own_children: A
  // renamed to Z and B renamed to A in one read, B's child listed first: the
  // child is in the new A, and stays there for the next read.
  it("keeps a child in the folder that took another folder's name", async () => {
    const firstFolder = await account.folder('A')
    const secondFolder = await account.folder('B')
    const child = await account.upload('c.txt', 'c', secondFolder)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    for (const id of [firstFolder, secondFolder, child]) {
      await account.patch(id, { modifiedTime: EDITED })
    }
    const first = await hook.pull(ROOT, baseline.checkpoint)
    await account.patch(child, { modifiedTime: EDITED_AGAIN })
    await account.patch(firstFolder, { name: 'Z', modifiedTime: EDITED_AGAIN })
    await account.patch(secondFolder, { name: 'A', modifiedTime: EDITED_AGAIN })
    const second = await hook.pull(ROOT, first.checkpoint)
    await account.patch(child, { trashed: true })
    const third = await hook.pull(ROOT, second.checkpoint)
    expect(kinds(second)).toEqual([
      ['delete', '/drive/B/c.txt'],
      ['create', '/drive/A/c.txt'],
      ['delete', '/drive/A'],
      ['create', '/drive/Z'],
      ['delete', '/drive/B'],
      ['create', '/drive/A'],
    ])
    expect(kinds(third)).toEqual([['delete', '/drive/A/c.txt']])
  })

  // Twin of test_a_newer_file_of_a_seen_name_reports_its_folder_unknown: a
  // newer a.txt takes the name from the one a read placed, whose path now
  // carries its id; the feed names only the new file, so the folder is
  // reported for a fresh inventory.
  it('reports a folder unknown when a newer file takes a seen name', async () => {
    const folder = await account.folder('docs')
    const old = await account.upload('a.txt', 'old', folder)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(old, { modifiedTime: EDITED })
    const first = await hook.pull(ROOT, baseline.checkpoint)
    const made = await account.upload('a.txt', 'new', folder)
    await account.patch(made, { modifiedTime: EDITED_AGAIN })
    const second = await hook.pull(ROOT, first.checkpoint)
    await account.patch(old, { name: 'b.txt', modifiedTime: '2030-01-03T00:00:00.000Z' })
    const third = await hook.pull(ROOT, second.checkpoint)
    expect(kinds(first)).toEqual([['update', '/drive/docs/a.txt']])
    expect(kinds(second)).toEqual([
      ['update', '/drive/docs/a.txt'],
      ['unknown', '/drive/docs'],
    ])
    expect(kinds(third)).toEqual([
      ['delete', `/drive/docs/a__${old}.txt`],
      ['create', '/drive/docs/b.txt'],
    ])
  })

  // Twin of test_a_change_in_an_older_folder_of_a_shared_name_is_at_its_id.
  it('places a change in an older folder of a shared name at its id', async () => {
    const old = await account.folder('twin')
    await account.patch(old, { modifiedTime: '2020-01-01T00:00:00.000Z' })
    await account.folder('twin')
    const inside = await account.upload('f.txt', 'f', old)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(inside, { modifiedTime: EDITED })
    const first = await hook.pull(ROOT, baseline.checkpoint)
    expect(kinds(first)).toEqual([['update', `/drive/twin__${old}/f.txt`]])
  })

  // Twin of test_an_older_folder_given_the_name_back_carries_its_children: the
  // newer twin trashed hands the name back to the older one, which the feed
  // does not name; its folder is reported for a fresh inventory, and what the
  // older one holds is found under the name.
  it('carries an older folder given the name back with its children', async () => {
    const old = await account.folder('twin')
    await account.patch(old, { modifiedTime: '2020-01-01T00:00:00.000Z' })
    const made = await account.folder('twin')
    const inside = await account.upload('f.txt', 'f', old)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(old, { modifiedTime: '2020-01-02T00:00:00.000Z' })
    await account.patch(inside, { modifiedTime: EDITED })
    const first = await hook.pull(ROOT, baseline.checkpoint)
    await account.patch(made, { trashed: true })
    const second = await hook.pull(ROOT, first.checkpoint)
    await account.patch(inside, { modifiedTime: EDITED_AGAIN })
    const third = await hook.pull(ROOT, second.checkpoint)
    // A change to either twin may reorder them, so the first read reports
    // their folder too.
    expect(kinds(first)).toEqual([
      ['update', `/drive/twin__${old}`],
      ['update', `/drive/twin__${old}/f.txt`],
      ['unknown', '/drive'],
    ])
    expect(kinds(second)).toEqual([
      ['delete', '/drive/twin'],
      ['unknown', '/drive'],
    ])
    expect(kinds(third)).toEqual([['update', '/drive/twin/f.txt']])
  })

  // Twin of test_a_child_beside_a_twin_follows_its_folder_renamed_in_one_read:
  // one read trashes the newer twin folder, which hands the older one its
  // name, and changes the newer of two g.txt inside the older twin; the older
  // g.txt, which the feed does not name, is carried below the folder's new
  // name, where a later trash finds it.
  it('carries a child beside a twin below its folder renamed in one read', async () => {
    const old = await account.folder('twin')
    await account.patch(old, { modifiedTime: '2020-01-01T00:00:00.000Z' })
    const made = await account.folder('twin')
    const firstG = await account.upload('g.txt', '1', old)
    await account.patch(firstG, { modifiedTime: '2020-01-01T00:00:00.000Z' })
    const secondG = await account.upload('g.txt', '2', old)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(old, { modifiedTime: '2020-01-02T00:00:00.000Z' })
    await account.patch(firstG, { modifiedTime: '2020-01-02T00:00:00.000Z' })
    const first = await hook.pull(ROOT, baseline.checkpoint)
    await account.patch(made, { trashed: true })
    await account.patch(secondG, { modifiedTime: EDITED })
    const second = await hook.pull(ROOT, first.checkpoint)
    await account.patch(firstG, { trashed: true })
    const third = await hook.pull(ROOT, second.checkpoint)
    expect(kinds(first)).toEqual([
      ['update', `/drive/twin__${old}`],
      ['update', `/drive/twin__${old}/g__${firstG}.txt`],
      ['unknown', '/drive'],
      ['unknown', `/drive/twin__${old}`],
    ])
    expect(kinds(second)).toEqual([
      ['delete', '/drive/twin'],
      ['update', '/drive/twin/g.txt'],
      ['unknown', '/drive'],
      ['unknown', '/drive/twin'],
    ])
    expect(kinds(third)).toEqual([
      ['delete', `/drive/twin/g__${firstG}.txt`],
      ['unknown', '/drive/twin'],
    ])
  })

  // Twin of test_a_slash_in_a_name_is_placed_as_the_listing_names_it.
  it('places a name with a slash as the listing names it', async () => {
    const folder = await account.folder('Q3/Q4')
    const made = await account.upload('1/2.txt', 'x', folder)
    const drive = await account.sharedDrive('Ops/EU')
    const inDrive = await account.upload('d.txt', 'd', drive)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(made, { modifiedTime: EDITED })
    await account.patch(inDrive, { modifiedTime: EDITED })
    const first = await hook.pull(ROOT, baseline.checkpoint)
    // The child is listed before the rename of the folder it is in.
    await account.patch(made, { modifiedTime: EDITED_AGAIN })
    await account.patch(folder, { name: 'Q4/Q1', modifiedTime: EDITED_AGAIN })
    const second = await hook.pull(ROOT, first.checkpoint)
    await account.patch(made, { trashed: true })
    const third = await hook.pull(ROOT, second.checkpoint)
    expect(kinds(first)).toEqual([
      ['update', '/drive/Q3∕Q4/1∕2.txt'],
      ['update', '/drive/Ops∕EU/d.txt'],
    ])
    expect(kinds(second)).toEqual([
      ['delete', '/drive/Q3∕Q4/1∕2.txt'],
      ['create', '/drive/Q4∕Q1/1∕2.txt'],
      ['delete', '/drive/Q3∕Q4'],
      ['create', '/drive/Q4∕Q1'],
    ])
    expect(kinds(third)).toEqual([['delete', '/drive/Q4∕Q1/1∕2.txt']])
  })

  // Twin of test_a_trashed_name_with_a_slash_leaves_the_path_it_listed_at.
  it('reports a trashed name with a slash at the path it listed at', async () => {
    const folder = await account.folder('Q3/Q4')
    const made = await account.upload('1/2.txt', 'x', folder)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(folder, { trashed: true })
    await account.patch(made, { trashed: true })
    expect(kinds(await hook.pull(ROOT, baseline.checkpoint))).toEqual([
      ['delete', '/drive/Q3∕Q4'],
      ['delete', '/drive/Q3∕Q4/1∕2.txt'],
    ])
  })

  // Twin of test_a_change_to_an_older_file_of_a_slash_name_is_at_its_id.
  it('reports an older file of a slash name at its id', async () => {
    const old = await account.upload('a/b.txt', 'old')
    await account.upload('a/b.txt', 'new')
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(old, { modifiedTime: '2020-01-01T00:00:00.000Z' })
    expect(kinds(await hook.pull(ROOT, baseline.checkpoint))).toEqual([
      ['update', `/drive/a∕b__${old}.txt`],
      ['unknown', '/drive'],
    ])
  })

  // Twin of test_a_folder_no_read_named_carries_its_children_to_its_name:
  // only the child was ever listed, so its folder is known by its lookup.
  it('carries the children of a folder no read named to its name', async () => {
    const old = await account.folder('Q3∕Q4')
    await account.patch(old, { modifiedTime: '2020-01-01T00:00:00.000Z' })
    const newer = await account.folder('Q3/Q4')
    const inside = await account.upload('f.txt', 'f', old)
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    await account.patch(inside, { modifiedTime: EDITED })
    const first = await hook.pull(ROOT, baseline.checkpoint)
    await account.patch(newer, { trashed: true })
    const second = await hook.pull(ROOT, first.checkpoint)
    await account.patch(inside, { trashed: true })
    const third = await hook.pull(ROOT, second.checkpoint)
    expect(kinds(first)).toEqual([['update', `/drive/Q3∕Q4__${old}/f.txt`]])
    expect(kinds(third)).toEqual([['delete', '/drive/Q3∕Q4/f.txt']])
  })

  // Twin of test_a_file_named_like_an_alias_reports_its_folder_unknown: it
  // takes the alias of a file the feed does not name, then frees it.
  it('reports the folder unknown when a file is named like an alias', async () => {
    const old = await account.upload('a/b.txt', 'old')
    await account.patch(old, { modifiedTime: '2020-01-01T00:00:00.000Z' })
    await account.upload('a∕b.txt', 'new')
    const hook = buildDeltaHook(account.driveClient())
    const baseline = await hook.pull(ROOT, null)
    const taker = await account.upload(`a∕b__${old}.txt`, 'taker')
    const first = await hook.pull(ROOT, baseline.checkpoint)
    await account.patch(taker, { trashed: true })
    const second = await hook.pull(ROOT, first.checkpoint)
    expect(kinds(first)).toEqual([
      ['create', `/drive/a∕b__${old}.txt`],
      ['unknown', '/drive'],
    ])
    expect(kinds(second)).toEqual([
      ['delete', `/drive/a∕b__${old}.txt`],
      ['unknown', '/drive'],
    ])
  })
})
