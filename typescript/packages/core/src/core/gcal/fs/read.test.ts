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
import type { GCalAccessor } from '../../../accessor/gcal.ts'
import type { Workspace } from '../../../workspace/workspace/workspace.ts'
import { MountMode, type PathSpec } from '../../../types.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import type { GoogleAccount } from '../../../../tests/fixtures/google_account.ts'
import {
  HK,
  calendarAccount,
  eventListings,
  makeAccessor,
  spec,
} from '../../../../tests/fixtures/gcal_seed.ts'

const { batchRead } = await import('./read.ts')
const { GCalVFS } = await import('../../../vfs/gcal/gcal.ts')
const { Workspace: MountWorkspace } = await import('../../../workspace/workspace/workspace.ts')
const MOUNTS = new WeakMap<GCalAccessor, Workspace>()

// The one mount a test asks an accessor through, at /m, so the listings one
// call keeps answer the next, as they do for a command.
function mounted(accessor: GCalAccessor): Workspace {
  let ws = MOUNTS.get(accessor)
  if (ws === undefined) {
    const vfs = Object.assign(new GCalVFS(accessor.config), { accessor })
    ws = new MountWorkspace({ '/m/': vfs }, { mode: MountMode.WRITE })
    MOUNTS.set(accessor, ws)
  }
  return ws
}

// The mounted spelling of a path below the mount.
function at(path: PathSpec): string {
  return path.virtual === '/' ? '/m' : `/m${path.virtual}`
}

async function read(accessor: GCalAccessor, path: PathSpec): Promise<Uint8Array> {
  return (await mounted(accessor).dispatch('read', at(path))) as Uint8Array
}

const WEEK = '/primary/2026-08-10--2026-08-16'
const PHD = 'aaaa1__0900-1030_PhD_Defense.gcal.json'
const DATED_PHD = 'aaaa1__2026-08-11_0900-1030_PhD_Defense.gcal.json'

let origin: string
let account: GoogleAccount

beforeAll(async () => {
  origin = await serve('gws')
})

beforeEach(async () => {
  account = await calendarAccount(origin)
})

afterEach(async () => {
  await account.run.close()
})

function parsed(bytes: Uint8Array): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
}

describe('gcal read', () => {
  it.each([
    [1, `/primary/2026-08-11/${PHD}`],
    [7, `${WEEK}/${DATED_PHD}`],
    [30, `/primary/2026-08-09--2026-09-07/${DATED_PHD}`],
  ])('serves the unmodified API payload on a %i-day mount', async (size, path) => {
    // The names are a view; the payload, original offsets included, is what
    // an absolute-instant comparison is made against.
    const body = await read(makeAccessor(account, { bucket_days: size }), spec(path))
    expect(parsed(body)).toEqual(await account.eventItem('aaaa1'))
    // Only the day the name is on is queried, whatever the bucket's size:
    // 2026-08-11 in Hong Kong, sent in UTC.
    expect(await eventListings(account)).toEqual([
      ['integ@example.com', '2026-08-10T16:00:00.000Z', '2026-08-11T16:00:00.000Z'],
    ])
  })

  // The reader calendar lives in Los Angeles, but every calendar is bucketed
  // mount-wide so each 2026-08-11 is the same window.
  it.each([
    [
      '/primary/calendar.json',
      { id: 'integ@example.com', accessRole: 'owner', primary: true, bucketTimeZone: HK },
    ],
    [
      '/Engineering__team@group.calendar.google.com/calendar.json',
      { calendarTimeZone: 'America/Los_Angeles', bucketTimeZone: HK },
    ],
  ])('renders %s with the role and bucket zone', async (path, fields) => {
    expect(parsed(await read(makeAccessor(account), spec(path)))).toMatchObject(fields)
  })

  it('reports a directory read as EISDIR once its stat proves it', async () => {
    // A probed directory shape is no proof the node exists, so the read
    // reports absence; the dispatcher's stat proves a calendar that exists,
    // and the read through the mount answers EISDIR, as the mount root does.
    // A calendar that does not exist stays absent.
    await expect(read(makeAccessor(account), spec('/primary'))).rejects.toMatchObject({
      code: 'EISDIR',
    })
    await expect(read(makeAccessor(account), spec('/'))).rejects.toMatchObject({
      code: 'EISDIR',
    })
    await expect(read(makeAccessor(account), spec('/nope'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  // A name carries its day exactly on a multi-day mount, and only a day of
  // its own bucket.
  it.each([
    [1, '/nope/calendar.json'],
    [1, '/primary/2026-08-11/zzzz9__0000-0100_Nope.gcal.json'],
    [1, '/primary/2026-08-11/notes.txt'],
    [1, `/primary/2026-08-11/${DATED_PHD}`],
    [7, `${WEEK}/${PHD}`],
    [7, `${WEEK}/aaaa1__2026-08-18_0900-1030_PhD_Defense.gcal.json`],
    [7, `/primary/2026-08-11/${PHD}`],
  ])('is ENOENT on a %i-day mount for %s', async (size, path) => {
    await expect(read(makeAccessor(account, { bucket_days: size }), spec(path))).rejects.toThrow()
  })
})

// Twin of test_a_batch_lists_each_day_once.
it('lists each day of a batch once', async () => {
  const day = '/primary/2026-08-11'
  const paths = [
    `${day}/${PHD}`,
    `${day}/bbbb2__1500-1600_Committee_Meeting.gcal.json`,
    `${day}/zzzz9__0000-0100_Nope.gcal.json`,
    '/primary/calendar.json',
  ]
  const answers = await batchRead(
    makeAccessor(account),
    paths.map((path) => spec(path)),
    1 << 20,
  )
  expect(new Map([...answers].map(([path, body]) => [path, parsed(body)]))).toEqual(
    new Map([
      [paths[0], await account.eventItem('aaaa1')],
      [paths[1], await account.eventItem('bbbb2')],
    ]),
  )
  expect(await eventListings(account)).toHaveLength(1)
  // An event past the limit is left out for its own read.
  const [small] = [...answers].sort(([, a], [, b]) => a.byteLength - b.byteLength)
  if (small === undefined) throw new Error('two events answered')
  const capped = await batchRead(
    makeAccessor(account),
    paths.map((path) => spec(path)),
    small[1].byteLength,
  )
  expect([...capped.keys()]).toEqual([small[0]])
})
