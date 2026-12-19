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

import { describe, expect, it } from 'vitest'
import { Stage, StagedRoom } from '../../cache/staged/stage.ts'
import { bindCaller, currentCaller } from '../../context/session_context.ts'
import { RecentChanges } from '../../mount/changes.ts'
import { PathSpec } from '../../types.ts'
import { ManualClock } from '../../utils/clock.ts'
import { ReadBatch } from './read_batch.ts'

const ENC = new TextEncoder()

const batch = (changes: RecentChanges): ReadBatch =>
  new ReadBatch({
    holds: true,
    held: new Map([
      ['/r/a', { followed: '/r/a', data: ENC.encode('a\n') }],
      ['/r/link', { followed: '/r/real', data: ENC.encode('r\n') }],
    ]),
    changes,
    count: changes.count,
  })

describe('ReadBatch', () => {
  // Twin of test_a_held_file_is_handed_out_once.
  it('hands a held file out once', () => {
    const held = batch(new RecentChanges(new ManualClock(), 1))
    expect(held.take('/r/a')).toEqual(ENC.encode('a\n'))
    expect(held.take('/r/a')).toBeNull()
    expect(held.take('/r/other')).toBeNull()
    expect(held.holds).toBe(true)
  })

  // Twin of test_a_change_since_the_reads_drops_what_it_reached: a change to
  // the name the read reached through a link drops it too; one elsewhere drops
  // nothing.
  it('drops what a change since the reads reached', () => {
    const changes = new RecentChanges(new ManualClock(), 1)
    const held = batch(changes)
    changes.note('/r/real')
    changes.note('/r/b')
    expect(held.take('/r/link')).toBeNull()
    expect(held.take('/r/a')).toEqual(ENC.encode('a\n'))
  })

  // Twin of test_a_link_changed_since_the_reads_drops_every_held_file: a link
  // the read followed between its name and the file it reached is neither, so
  // a new link table drops every file held.
  it('drops every held file once a link changed since the reads', () => {
    const links = new Map([['/r/link', '/r/real']])
    const tables: ReadonlyMap<string, string>[] = [links]
    const changes = new RecentChanges(new ManualClock(), 1)
    const held = new ReadBatch({
      holds: true,
      held: new Map([
        ['/r/a', { followed: '/r/a', data: ENC.encode('a\n') }],
        ['/r/b', { followed: '/r/b', data: ENC.encode('b\n') }],
      ]),
      changes,
      count: changes.count,
      links,
      currentLinks: () => tables[tables.length - 1] ?? links,
    })
    expect(held.take('/r/a')).toEqual(ENC.encode('a\n'))
    tables.push(new Map([['/r/link', '/r/other']]))
    expect(held.take('/r/b')).toBeNull()
  })

  // Twin of
  // test_a_policy_or_visibility_changed_since_the_reads_drops_every_held_file:
  // held bytes were checked against the policies and the visibility of their
  // reads; once those change, each read is made and meets them.
  it('drops every held file once a policy or the visibility changed', () => {
    const stands = [true]
    const changes = new RecentChanges(new ManualClock(), 1)
    const held = new ReadBatch({
      holds: true,
      held: new Map([
        ['/r/a', { followed: '/r/a', data: ENC.encode('a\n') }],
        ['/r/b', { followed: '/r/b', data: ENC.encode('b\n') }],
      ]),
      changes,
      count: changes.count,
      checksStand: () => stands[stands.length - 1] ?? true,
    })
    expect(held.take('/r/a')).toEqual(ENC.encode('a\n'))
    stands.push(false)
    expect(held.take('/r/b')).toBeNull()
  })

  // Twin of test_a_batch_that_holds_nothing_hands_out_nothing.
  it('hands out nothing from a batch that holds nothing', () => {
    const held = new ReadBatch({ kept: true })
    expect([held.holds, held.take('/r/a')]).toEqual([false, null])
  })
})

describe('ReadBatch in a unit', () => {
  // Twin of test_a_file_the_callers_unit_holds_is_not_handed_out.
  it('hands out no file the caller unit holds', async () => {
    // The unit wrote the file after the batch read it, so its read is the
    // stage's, not the bytes the batch holds; a file reached through a link
    // counts by the name it reached.
    const stage = new Stage(new StagedRoom(1 << 20))
    stage.hold(PathSpec.fromStrPath('/r/a'), '/r/', ENC.encode('mine\n'), null)
    stage.hold(PathSpec.fromStrPath('/r/real'), '/r/', ENC.encode('mine\n'), null)
    const held = batch(new RecentChanges(new ManualClock(), 1))
    await bindCaller({ ...currentCaller(), stage }, () => {
      expect(held.take('/r/a')).toBeNull()
      expect(held.take('/r/link')).toBeNull()
      return Promise.resolve()
    })
  })
})
