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
import { MachineIdle } from './idle.ts'

/** What a MachineIdle told its provider, in order. */
function told(): { events: string[]; idle: MachineIdle } {
  const events: string[] = []
  const idle = new MachineIdle(
    () => {
      events.push('busy')
      return Promise.resolve()
    },
    () => {
      events.push('idle')
    },
  )
  return { events, idle }
}

describe('MachineIdle', () => {
  it('says busy as the first work starts and idle as the last ends', async () => {
    const { events, idle } = told()
    expect(idle.working).toBe(false)
    await idle.busyWith(() => {
      expect(idle.working).toBe(true)
      expect(events).toEqual(['busy'])
      return Promise.resolve()
    })
    expect(idle.working).toBe(false)
    await idle.busyWith(() => Promise.resolve())
    expect(events).toEqual(['busy', 'idle', 'busy', 'idle'])
  })

  it('counts work that overlaps as one busy spell', async () => {
    const { events, idle } = told()
    const piece = () => idle.busyWith(() => new Promise((resolve) => setTimeout(resolve, 10)))
    await idle.busyWith(async () => {
      await Promise.all([piece(), piece()])
      expect(events).toEqual(['busy'])
    })
    expect(events).toEqual(['busy', 'idle'])
  })

  it('holds every piece of work until busy is told', async () => {
    let ready = (): void => undefined
    const idle = new MachineIdle(
      () =>
        new Promise<void>((resolve) => {
          ready = resolve
        }),
      () => undefined,
    )
    const started: string[] = []
    const piece = (name: string) =>
      idle.busyWith(() => {
        started.push(name)
        return Promise.resolve()
      })
    const both = Promise.all([piece('first'), piece('second')])
    for (let i = 0; i < 5; i++) await Promise.resolve()
    expect(started).toEqual([])
    ready()
    await both
    expect(started.sort()).toEqual(['first', 'second'])
  })

  it('still ends idle when busy fails', async () => {
    const events: string[] = []
    const idle = new MachineIdle(
      () => Promise.reject(new Error('no sandbox')),
      () => {
        events.push('idle')
      },
    )
    await expect(
      idle.busyWith(() => {
        events.push('ran')
        return Promise.resolve()
      }),
    ).rejects.toThrow('no sandbox')
    expect(events).toEqual(['idle'])
    expect(idle.working).toBe(false)
  })
})
