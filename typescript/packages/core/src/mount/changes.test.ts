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
import { RecentChanges, SERVED_BY } from './changes.ts'
import { ManualClock } from '../utils/clock.ts'

const SERVED = new Map([['/data', 0]])

describe('RecentChanges', () => {
  it('waits out a change another made to the window', async () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note('/data/f')
    clock.advance(0.25)
    await changes.waitOut(SERVED, 'box')
    expect(clock.monotonic()).toBe(1)
  })

  it("leaves a machine's own change to the others to wait out", async () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    await SERVED_BY.run('box', () => {
      changes.note('/data/f')
    })
    await changes.waitOut(SERVED, 'box')
    expect(clock.monotonic()).toBe(0)
    await changes.waitOut(SERVED, 'gpu')
    expect(clock.monotonic()).toBe(1)
  })

  it.each([
    ['/data', true],
    ['/data/a/b', true],
    ['/', true],
    ['/database/x', false],
    ['/dev/null', false],
    ['/tmp/x', false],
  ])('waits out a change at %s only when it reaches a served prefix', async (path, waited) => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note(path)
    await changes.waitOut(SERVED, 'box')
    expect(clock.monotonic()).toBe(waited ? 1 : 0)
  })

  it('does not wait out a change older than the window', async () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note('/data/f')
    clock.advance(1)
    await changes.waitOut(SERVED, 'box')
    expect(clock.monotonic()).toBe(1)
  })

  it('does not wait out a change made before its mount began', async () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note('/data/f')
    clock.advance(0.25)
    await changes.waitOut(new Map([['/data', changes.now()]]), 'box')
    expect(clock.monotonic()).toBe(0.25)
  })

  it('ends the wait at once on a line already stopped', async () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note('/data/f')
    await expect(changes.waitOut(SERVED, 'box', AbortSignal.abort())).rejects.toThrow()
    expect(clock.monotonic()).toBe(0)
  })

  it('keeps answering past a long run of expired changes', async () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    for (let at = 0; at < 1000; at += 1) {
      changes.note('/data/f')
      clock.advance(0.01)
    }
    await changes.waitOut(SERVED, 'box')
    expect(clock.monotonic()).toBeCloseTo(10.99)
  })

  // Twin of test_a_change_since_the_count_reaches_the_file_it_overlaps.
  it.each([
    ['/data/f', true],
    ['/data', true],
    ['/', true],
    ['/data/f/x', true],
    ['/data/g', false],
    ['/data/f2', false],
  ])('counts a change at %s since the count as reaching /data/f: %s', (path, reached) => {
    for (const age of [0, 1]) {
      const clock = new ManualClock()
      const changes = new RecentChanges(clock, 1)
      changes.note('/elsewhere')
      const count = changes.count
      changes.note(path)
      clock.advance(age)
      expect(changes.reachedSince(count, ['/data/f'])).toBe(reached)
    }
  })

  it.each([
    ['/', true],
    ['/data', true],
    ['/data/d/', true],
    ['/data/d/f', false],
    ['/data/dd', false],
  ])('tells a change of %s at or above a path from one below it', (changed, reached) => {
    for (const age of [0, 1]) {
      const clock = new ManualClock()
      const changes = new RecentChanges(clock, 1)
      changes.note(changed)
      clock.advance(age)
      expect(changes.reachedSince(0, ['/data/d'], true)).toBe(reached)
    }
  })

  // Twin of test_a_change_before_the_count_reaches_nothing_read_after_it.
  it('counts no change before the count as reaching what was read after it', () => {
    const changes = new RecentChanges(new ManualClock(), 1)
    changes.note('/data/f')
    const count = changes.count
    expect(changes.reachedSince(count, ['/data/f'])).toBe(false)
    changes.note('/data/g')
    expect(changes.reachedSince(count, ['/data/f'])).toBe(false)
  })

  // Twin of test_a_hosts_own_drop_is_waited_out_and_reaches_no_reader.
  it.each(['/', '/data'])("counts a host's own drop at %s for a machine alone", async (path) => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note('/data/g')
    const count = changes.count
    clock.advance(0.5)
    changes.note(path, true)
    expect(changes.count).toBe(count)
    expect(changes.reachedSince(0, ['/data/f'])).toBe(false)
    expect(changes.reachedSince(0, ['/data/g'])).toBe(true)
    await changes.waitOut(SERVED, 'box')
    expect(clock.monotonic()).toBe(1.5)
    changes.note('/data/f')
    expect(changes.reachedSince(0, ['/other'])).toBe(false)
    expect(changes.reachedSince(count, ['/data/f'])).toBe(true)
  })

  it.each(['/data/link', '/other/real'])('reaches both spellings %s', (spelling) => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note(spelling)
    expect(changes.reachedSince(0, ['/data/link', '/other/real'])).toBe(true)
    clock.advance(1)
    expect(changes.reachedSince(0, ['/data/link', '/other/real'])).toBe(true)
  })

  it('moves an expired path to the newest position on repeat', () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note('/data/hot/')
    for (let index = 0; index < 127; index++) changes.note(`/other${String(index)}`)
    changes.note('/data/hot')
    clock.advance(1)
    expect(changes.reachedSince(0, ['/untouched'])).toBe(false)

    changes.note('/other-new')
    clock.advance(1)
    expect(changes.reachedSince(1, ['/untouched'])).toBe(true)
    expect(changes.reachedSince(2, ['/untouched'])).toBe(false)
    expect(changes.reachedSince(2, ['/data/hot'])).toBe(true)
  })

  it('folds expired siblings into their directory', () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    for (let index = 0; index < 200; index++) changes.note(`/w/f${String(index)}`)
    clock.advance(1)
    expect(changes.reachedSince(0, ['/m'])).toBe(false)
    expect(changes.reachedSince(0, ['/w/f0'])).toBe(true)
    expect(changes.reachedSince(199, ['/w/f199'])).toBe(true)
    expect(changes.reachedSince(200, ['/w'])).toBe(false)
  })

  it('forgets expired paths that share only the root', () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    for (let index = 0; index < 129; index++) changes.note(`/top${String(index)}`)
    clock.advance(1)
    expect(changes.reachedSince(0, ['/untouched'])).toBe(true)
    expect(changes.reachedSince(1, ['/untouched'])).toBe(false)
    expect(changes.reachedSince(1, ['/top1'])).toBe(true)
  })

  it('bounds the expired paths by UTF-8 bytes', () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note('/one/' + 'é'.repeat(16 * 1024))
    const newest = '/two/' + 'é'.repeat(16 * 1024)
    changes.note(newest)
    clock.advance(1)
    expect(changes.reachedSince(0, ['/untouched'])).toBe(true)
    expect(changes.reachedSince(1, ['/untouched'])).toBe(false)
    expect(changes.reachedSince(1, [newest])).toBe(true)
  })

  it('keeps later evictions conservative after an unretainable path', () => {
    const clock = new ManualClock()
    const changes = new RecentChanges(clock, 1)
    changes.note('/old')
    changes.note('/' + 'é'.repeat(32 * 1024))
    clock.advance(1)
    expect(changes.reachedSince(1, ['/untouched'])).toBe(true)
    expect(changes.reachedSince(2, ['/untouched'])).toBe(false)

    for (let index = 0; index < 128; index++) changes.note(`/other/${String(index)}`)
    clock.advance(1)
    expect(changes.reachedSince(1, ['/untouched'])).toBe(true)
    expect(changes.reachedSince(2, ['/untouched'])).toBe(false)
    expect(changes.reachedSince(2, ['/other/0'])).toBe(true)
  })
})
