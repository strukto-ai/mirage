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
import {
  FIRST_CALLS,
  runFirst,
  turn,
  YIELD_CALLS,
  YIELD_INTERVAL,
  YieldBudget,
} from './yield_budget.ts'

describe('YieldBudget', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('starts at its first run', () => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const budget = new YieldBudget()
    now += YIELD_INTERVAL * 3
    expect(budget.run()).toBeUndefined()
    now += YIELD_INTERVAL
    expect(budget.run()).toBeInstanceOf(Promise)
  })

  it('yields within the call bound on a clock that stands still', async () => {
    vi.spyOn(performance, 'now').mockReturnValue(0)
    const budget = new YieldBudget()
    let calls = 0
    let pending: Promise<void> | undefined
    while (pending === undefined) {
      calls += 1
      pending = budget.run()
    }
    await pending
    expect(calls).toBe(YIELD_CALLS)
    expect(budget.run()).toBeUndefined()
  })

  // A Worker's clock stands still while a task computes and jumps at a turn:
  // a turn one stage of a pipe took leaves the next stage's interval spent.
  it('starts over after a turn another budget took', async () => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    const first = new YieldBudget()
    const second = new YieldBudget()
    expect(first.run()).toBeUndefined()
    expect(second.run()).toBeUndefined()
    now += YIELD_INTERVAL * 5
    const turn = first.run()
    expect(turn).toBeInstanceOf(Promise)
    await turn
    expect(second.run()).toBeUndefined()
    now += YIELD_INTERVAL
    expect(second.run()).toBeInstanceOf(Promise)
  })

  // What a caller started runs first: on a clock past the interval at every
  // read, its budget's first runs do not yield, and the next one does, so a
  // busy start still hands the caller its turn back.
  it('does not yield on its first runs while it runs first', async () => {
    let now = 0
    vi.spyOn(performance, 'now').mockImplementation(() => (now += YIELD_INTERVAL))
    const spin = async (): Promise<number> => {
      const budget = new YieldBudget()
      let calls = 0
      let pending: Promise<void> | undefined
      while (pending === undefined) {
        calls += 1
        pending = budget.run()
      }
      await pending
      return calls
    }
    expect(await spin()).toBe(2)
    const started = Promise.resolve().then(spin)
    await runFirst()
    expect(await started).toBe(FIRST_CALLS + 1)
    expect(await spin()).toBe(2)
  })

  it('skips setImmediate and yields through MessageChannel on Cloudflare Workers', async () => {
    const immediate = vi.fn()
    const timeout = vi.fn()
    vi.stubGlobal('navigator', { userAgent: 'Cloudflare-Workers' })
    vi.stubGlobal('setImmediate', immediate)
    vi.stubGlobal('setTimeout', timeout)
    try {
      await turn()
      expect(immediate).not.toHaveBeenCalled()
      expect(timeout).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
