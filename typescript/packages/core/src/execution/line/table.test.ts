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
import { HISTORY_MAX_RECORDS } from '../constants.ts'
import { LineId } from '../types.ts'
import { ManualClock } from '../../utils/clock.ts'
import { LineHandle } from './handle.ts'
import { LineTable } from './table.ts'
import type { Line } from './types.ts'

function line(table: LineTable, name: string, sessionId = 's'): LineHandle {
  const handle = new LineHandle(new LineId(name), sessionId, name, undefined, () =>
    table.clock.now(),
  )
  table.start(handle)
  return handle
}

describe('LineTable', () => {
  it('lists lines by session', () => {
    const table = new LineTable(new ManualClock())
    const first = line(table, 'a', 's1')
    line(table, 'b', 's2')
    expect(table.lines().map((l) => l.id.value)).toEqual(['a', 'b'])
    expect(table.lines('s1').map((l) => l.id.value)).toEqual(['a'])
    expect(table.get(new LineId('a'))).toBe(first.record)
    expect(table.get(new LineId('missing'))).toBeNull()
  })

  it('keeps the original observer when admitting a waiting line', () => {
    const notes: Line[] = []
    const table = new LineTable(new ManualClock(), (record) => notes.push(record))
    const handle = line(table, 'a')
    const observer = handle.noted
    table.start(handle)
    expect(handle.noted).toBe(observer)
    expect(notes).toEqual([handle.record])
  })

  it('ignores a late stop and duplicate exit after completion', () => {
    const clock = new ManualClock()
    const notes: Line[] = []
    const table = new LineTable(clock, (record) => notes.push(record))
    const handle = line(table, 'a')
    handle.stop(15)
    const stopping = handle.record
    const notify = handle.noted
    handle.end(143)
    notify?.(stopping)
    expect(table.get(handle.id)).toBe(handle.record)
    notify?.(handle.record)
    expect(notes.slice(1)).toEqual([stopping, handle.record])
    clock.advance(3601)
    expect(table.lines()).toEqual([])
  })

  it('keeps the newest ended lines, breaking tied end times by read order', () => {
    const clock = new ManualClock()
    const table = new LineTable(clock)
    const running = line(table, 'running')
    const first = line(table, 'l0')
    line(table, 'l1').end(0)
    first.end(0)
    for (let index = 2; index <= HISTORY_MAX_RECORDS; index += 1) {
      line(table, `l${String(index)}`).end(0)
      clock.advance(0.001)
    }
    const ids = table.lines().map((l) => l.id.value)
    expect(ids.length).toBe(HISTORY_MAX_RECORDS + 1)
    expect(ids[0]).toBe(running.id.value)
    expect(ids).not.toContain('l0')
    expect(ids.at(-1)).toBe(`l${String(HISTORY_MAX_RECORDS)}`)
  })

  it('expires a line whose clock is behind the previous completion', () => {
    const table = new LineTable(new ManualClock(3601))
    const recent = line(table, 'recent')
    recent.end(0)
    const past = new LineHandle(new LineId('past'), 's', 'past', undefined, () => 0)
    table.start(past)
    past.end(0)
    expect(table.lines()).toEqual([recent.record])
  })

  it('lets ended lines go after an hour', () => {
    const clock = new ManualClock()
    const table = new LineTable(clock)
    const handle = line(table, 'a')
    handle.end(0)
    clock.advance(3601)
    expect(table.get(handle.id)).toBeNull()
  })
})
