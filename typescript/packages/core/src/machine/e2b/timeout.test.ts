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
import { MachineName } from '../../execution/types.ts'
import { BUSY_REFRESH_SECONDS, BUSY_TIMEOUT_SECONDS, IDLE_MARGIN_SECONDS } from './constants.ts'
import { SandboxTimeout } from './timeout.ts'

const BOX = new MachineName('e2b', 'box')
const IDLE = 10

/**
 * The timeouts a SandboxTimeout sent E2B, in order: `hold` keeps one on its
 * way until it settles, and `fail` loses it.
 */
class Sent {
  readonly timeouts: [string, number][] = []
  sandbox: string | null = 'sb-1'
  hold: Promise<void> | null = null
  fail = false
  readonly timeout: SandboxTimeout

  constructor(idle = IDLE) {
    this.timeout = new SandboxTimeout(
      BOX,
      idle,
      () => this.sandbox,
      (id, seconds) => this.send(id, seconds),
    )
  }

  private async send(id: string, seconds: number): Promise<void> {
    if (this.hold !== null) await this.hold
    if (this.fail) throw new Error('no answer')
    this.timeouts.push([id, seconds])
  }
}

/** Let the timeouts under way reach the fake. */
async function settled(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

async function worked(sent: Sent): Promise<void> {
  await sent.timeout.becameBusy()
  sent.timeout.becameIdle()
  await settled()
}

describe('SandboxTimeout', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('sets the busy then the idle timeout around work', async () => {
    const sent = new Sent()
    await sent.timeout.becameBusy()
    await settled()
    expect(sent.timeouts).toEqual([['sb-1', BUSY_TIMEOUT_SECONDS]])
    sent.timeout.becameIdle()
    await settled()
    expect(sent.timeouts).toEqual([
      ['sb-1', BUSY_TIMEOUT_SECONDS],
      ['sb-1', IDLE],
    ])
  })

  it('sends the idle timeout it was given', async () => {
    const sent = new Sent(0.5)
    await worked(sent)
    expect(sent.timeouts.at(-1)).toEqual(['sb-1', 0.5])
  })

  it('collapses timeouts asked while one is sent to the newest', async () => {
    const sent = new Sent()
    let release = (): void => undefined
    sent.hold = new Promise((resolve) => {
      release = resolve
    })
    sent.timeout.push(600)
    await settled()
    sent.timeout.push(20)
    sent.timeout.push(30)
    release()
    await settled()
    expect(sent.timeouts.map(([, seconds]) => seconds)).toEqual([600, 30])
  })

  it('sends a sandbox not started yet no timeout', async () => {
    const sent = new Sent()
    sent.sandbox = null
    await worked(sent)
    expect(sent.timeouts).toEqual([])
  })

  it('pushes the busy timeout out again while the work lasts', async () => {
    vi.useFakeTimers()
    const sent = new Sent()
    const busy = () => sent.timeouts.filter(([, seconds]) => seconds === BUSY_TIMEOUT_SECONDS)
    await sent.timeout.becameBusy()
    await vi.advanceTimersByTimeAsync(BUSY_REFRESH_SECONDS * 1000 * 2)
    expect(busy()).toHaveLength(3)
    sent.timeout.becameIdle()
    await vi.advanceTimersByTimeAsync(BUSY_REFRESH_SECONDS * 1000 * 2)
    expect(busy()).toHaveLength(3)
    expect(sent.timeouts.at(-1)).toEqual(['sb-1', IDLE])
  })

  it('lapses a margin before the idle timeout', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const sent = new Sent()
    expect(sent.timeout.lapsed()).toBe(false)
    await worked(sent)
    now.mockReturnValue(1_000 + (IDLE - IDLE_MARGIN_SECONDS) * 1000 - 10)
    expect(sent.timeout.lapsed()).toBe(false)
    now.mockReturnValue(1_000 + (IDLE - IDLE_MARGIN_SECONDS) * 1000)
    expect(sent.timeout.lapsed()).toBe(true)
  })

  it('is stale once after its idle timeout lapsed', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const sent = new Sent()
    await worked(sent)
    expect(sent.timeout.stale()).toBe(false)
    now.mockReturnValue(1_000 + IDLE * 1000)
    expect(sent.timeout.stale()).toBe(true)
    expect(sent.timeout.stale()).toBe(false)
    expect(sent.timeout.sleeps()).toBe(false)
  })

  it('sends work that comes after the idle timeout no busy timeout', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const sent = new Sent()
    await worked(sent)
    const before = [...sent.timeouts]
    now.mockReturnValue(1_000 + IDLE * 1000)
    await sent.timeout.becameBusy()
    await settled()
    expect(sent.timeouts).toEqual(before)
    expect(sent.timeout.stale()).toBe(true)
    sent.timeout.stopRefresher()
  })

  it('may sleep only while its idle timeout runs', async () => {
    const sent = new Sent()
    expect(sent.timeout.sleeps()).toBe(false)
    await sent.timeout.becameBusy()
    expect(sent.timeout.sleeps()).toBe(false)
    sent.timeout.becameIdle()
    expect(sent.timeout.sleeps()).toBe(true)
    await settled()
  })

  it('holds work that comes out of idle until its busy timeout lands', async () => {
    const sent = new Sent()
    await worked(sent)
    let release = (): void => undefined
    sent.hold = new Promise((resolve) => {
      release = resolve
    })
    let woke = false
    const waking = sent.timeout.becameBusy().then(() => {
      woke = true
    })
    await settled()
    expect(woke).toBe(false)
    expect(sent.timeout.sleeps()).toBe(true)
    release()
    await waking
    expect(sent.timeouts.at(-1)).toEqual(['sb-1', BUSY_TIMEOUT_SECONDS])
    expect(sent.timeout.sleeps()).toBe(false)
    expect(sent.timeout.stale()).toBe(false)
    sent.timeout.stopRefresher()
  })

  it('holds work that comes after the idle timeout until a timeout on its way lands', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const sent = new Sent()
    await sent.timeout.becameBusy()
    await settled()
    let release = (): void => undefined
    sent.hold = new Promise((resolve) => {
      release = resolve
    })
    sent.timeout.becameIdle()
    await settled()
    now.mockReturnValue(1_000 + IDLE * 1000)
    let woke = false
    const waking = sent.timeout.becameBusy().then(() => {
      woke = true
    })
    await settled()
    expect(woke).toBe(false)
    release()
    await waking
    expect(sent.timeouts.at(-1)).toEqual(['sb-1', IDLE])
    expect(sent.timeout.stale()).toBe(true)
    sent.timeout.stopRefresher()
  })

  it('pushes the busy timeout out again from before work waits for its own to land', async () => {
    vi.useFakeTimers()
    const sent = new Sent()
    await sent.timeout.becameBusy()
    sent.timeout.becameIdle()
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
    let release = (): void => undefined
    sent.hold = new Promise((resolve) => {
      release = resolve
    })
    const waking = sent.timeout.becameBusy()
    expect(vi.getTimerCount()).toBe(1)
    release()
    await waking
    sent.timeout.stopRefresher()
  })

  it('is stale when the busy timeout of work out of idle misses', async () => {
    const sent = new Sent()
    await worked(sent)
    sent.fail = true
    await sent.timeout.becameBusy()
    expect(sent.timeout.sleeps()).toBe(true)
    expect(sent.timeout.stale()).toBe(true)
    expect(sent.timeout.stale()).toBe(false)
    sent.timeout.stopRefresher()
  })
})
