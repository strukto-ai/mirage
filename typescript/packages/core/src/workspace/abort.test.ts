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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { IOResult } from '../io/types.ts'
import { YIELD_CALLS, YIELD_INTERVAL } from '../io/yield_budget.ts'
import type { DispatchFn } from '../runtime/types.ts'
import { PathSpec } from '../types.ts'
import { guardDispatch } from './abort.ts'

describe('guardDispatch', () => {
  const path = PathSpec.fromStrPath('/x')

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function recording(seen: string[]): DispatchFn {
    return (op) => {
      seen.push(op)
      return Promise.resolve([null, new IOResult()])
    }
  }

  it('forwards an op while the signal is quiet', async () => {
    const seen: string[] = []
    const guarded = guardDispatch(recording(seen), new AbortController().signal)
    await guarded('stat', path)
    expect(seen).toEqual(['stat'])
  })

  it('refuses to start an op once the signal fired', async () => {
    const seen: string[] = []
    const controller = new AbortController()
    const guarded = guardDispatch(recording(seen), controller.signal)
    controller.abort(new Error('released'))
    await expect(guarded('unlink', path)).rejects.toMatchObject({
      name: 'AbortError',
      cause: { message: 'released' },
    })
    expect(seen).toEqual([])
  })

  // A write closes its payload when it ends, however it ends, so a caller
  // hands a response body or an open file over and forgets it. The refusal
  // comes before the write begins and closes it too.
  it('closes the stream a refused write was handed', async () => {
    const seen: string[] = []
    const controller = new AbortController()
    const guarded = guardDispatch(recording(seen), controller.signal)
    let closed = false
    const payload: AsyncIterableIterator<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return this
      },
      next: () => Promise.resolve({ done: true, value: undefined }),
      return: () => {
        closed = true
        return Promise.resolve({ done: true, value: undefined })
      },
    }
    controller.abort()
    await expect(guarded('write', path, [payload])).rejects.toMatchObject({ name: 'AbortError' })
    expect(closed).toBe(true)
    expect(seen).toEqual([])
  })

  it.each([
    ['comes due between them', 1],
    ['was due before them', YIELD_INTERVAL + 1],
  ])('runs the ops issued at once in one turn when a yield %s', async (_, ahead) => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const seen: string[] = []
    const guarded = guardDispatch((op) => {
      seen.push(op)
      now += YIELD_INTERVAL
      return Promise.resolve([null, new IOResult()])
    }, undefined)
    await guarded('stat', path)
    now -= YIELD_INTERVAL - ahead
    const first = guarded('readdir', path)
    const second = guarded('files_containing', path)
    await first
    expect(seen).toEqual(['stat', 'readdir', 'files_containing'])
    await second
  })

  it.each([false, true])(
    'hands a timer a turn in a run of microtask ops, signal %s, and stops there',
    async (withSignal) => {
      const seen: string[] = []
      const controller = new AbortController()
      const guarded = guardDispatch(recording(seen), withSignal ? controller.signal : undefined)
      let fired = false
      setTimeout(() => {
        fired = true
        controller.abort(new Error('released'))
      }, 0)
      // Due before the run starts: an immediate yield goes on before the loop
      // reaches its timers, so a due timer runs at the second yield.
      const due = performance.now() + 2
      while (performance.now() < due) continue
      const run = async (): Promise<void> => {
        while (!fired) await guarded('stat', path)
        await guarded('stat', path)
      }
      if (withSignal) await expect(run()).rejects.toMatchObject({ name: 'AbortError' })
      else await run()
      expect(fired).toBe(true)
      expect(seen.length).toBeLessThanOrEqual(2 * YIELD_CALLS + 1)
    },
  )
})
