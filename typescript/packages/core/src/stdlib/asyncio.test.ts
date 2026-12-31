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

import { describe, it, expect, vi } from 'vitest'
import {
  mergeSignals,
  SignalStop,
  stopSignal,
  boundDeadline,
  runWithDeadline,
  atDeadline,
  makeAbortError,
  abortable,
  pause,
} from './asyncio.ts'
import type * as AsyncContext from './contextvars.ts'
import { sleep } from '../utils/abort.ts'

function never(): Promise<never> {
  return new Promise<never>(() => undefined)
}

describe('abortable', () => {
  it('settles with the promise when the signal stays quiet', async () => {
    await expect(abortable(Promise.resolve(7), new AbortController().signal)).resolves.toBe(7)
  })

  it('keeps a listener on a promise it abandons to an already-aborted signal', async () => {
    const controller = new AbortController()
    controller.abort()
    const late = new Promise<never>((_resolve, reject) => {
      setTimeout(() => {
        reject(new Error('settled after the caller left'))
      }, 10)
    })
    await expect(abortable(late, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    // Vitest reports an unhandled rejection as a run error; this wait gives it the chance.
    await new Promise<void>((resolve) => setTimeout(resolve, 40))
  })

  it('rejects and removes its listener before the abandoned operation settles', async () => {
    const controller = new AbortController()
    const removed = vi.spyOn(controller.signal, 'removeEventListener')
    const pending = abortable(never(), controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function))
  })
})

describe('makeAbortError', () => {
  it('carries the reason as the cause for a plain abort() too', () => {
    const controller = new AbortController()
    controller.abort()
    const error = makeAbortError(controller.signal)
    expect(error.name).toBe('AbortError')
    expect(error).not.toBe(controller.signal.reason)
    expect((error as { cause?: unknown }).cause).toBe(controller.signal.reason)
  })

  it('carries a custom reason as the cause', () => {
    const controller = new AbortController()
    controller.abort(new Error('stop'))
    const error = makeAbortError(controller.signal)
    expect(error.name).toBe('AbortError')
    expect((error as { cause?: unknown }).cause).toBe(controller.signal.reason)
  })
})

describe('atDeadline', () => {
  it('fires once its timer is due', async () => {
    let fired = 0
    atDeadline(0.02, () => {
      fired++
    })
    await sleep(60)
    expect(fired).toBe(1)
  })

  it('fires nothing once cancelled', async () => {
    let fired = 0
    const cancel = atDeadline(0.02, () => {
      fired++
    })
    cancel()
    await sleep(60)
    expect(fired).toBe(0)
  })
})

describe('runWithDeadline', () => {
  it('binds the earlier of a deadline and the one already bound', async () => {
    const outer = vi.fn()
    const inner = vi.fn()
    expect(boundDeadline()).toBeNull()
    await runWithDeadline(60, outer, async () => {
      expect(boundDeadline()?.fire).toBe(outer)
      await runWithDeadline(600, inner, () => {
        expect(boundDeadline()?.fire).toBe(outer)
      })
      await runWithDeadline(1, inner, () => {
        expect(boundDeadline()?.fire).toBe(inner)
      })
    })
    expect(boundDeadline()).toBeNull()
  })

  it("gives a job's own deadline in place of the line's, or none", async () => {
    const line = vi.fn()
    const job = vi.fn()
    await runWithDeadline(1, line, async () => {
      await runWithDeadline(
        600,
        job,
        () => {
          expect(boundDeadline()?.fire).toBe(job)
        },
        true,
      )
      await runWithDeadline(
        null,
        job,
        () => {
          expect(boundDeadline()).toBeNull()
        },
        true,
      )
      expect(boundDeadline()?.fire).toBe(line)
    })
  })

  it('binds nothing a host that cannot tell calls apart would lend another', async () => {
    vi.resetModules()
    vi.doMock('./contextvars.ts', async (importOriginal) => {
      const actual = await importOriginal<typeof AsyncContext>()
      return {
        ...actual,
        asyncContextIsolatesTasks: false,
        createAsyncContext: () => new actual.FallbackStorage(),
      }
    })
    try {
      const fresh = await import('./asyncio.ts')
      await fresh.runWithDeadline(1, vi.fn(), () => {
        expect(fresh.boundDeadline()).toBeNull()
      })
    } finally {
      vi.doUnmock('./contextvars.ts')
      vi.resetModules()
    }
  })
})

describe('SignalStop', () => {
  it('is the abort a signal check throws, and names its signal', () => {
    const controller = new AbortController()
    controller.abort(new SignalStop(15))
    let thrown: unknown
    try {
      controller.signal.throwIfAborted()
    } catch (err) {
      thrown = err
    }
    expect(thrown instanceof Error && thrown.name === 'AbortError').toBe(true)
    expect(stopSignal(controller.signal)).toBe(15)
    expect(stopSignal(AbortSignal.any([controller.signal]))).toBe(15)
  })
})

describe('mergeSignals', () => {
  it('hands back one fold per pair, so a run of ops builds none of its own', () => {
    const [a, b] = [new AbortController(), new AbortController()]
    const merged = mergeSignals(a.signal, b.signal)
    expect(mergeSignals(a.signal, b.signal)).toBe(merged)
    expect(mergeSignals(a.signal, null)).toBe(a.signal)
    expect(mergeSignals(undefined, b.signal)).toBe(b.signal)
    expect(mergeSignals(a.signal, a.signal)).toBe(a.signal)
    b.abort('stop')
    expect(merged?.aborted).toBe(true)
    expect(merged?.reason).toBe('stop')
  })
})

describe('pause', () => {
  it('ends with its timer, or at once when the signal fires', async () => {
    vi.useFakeTimers()
    try {
      const stop = new AbortController()
      const ends: string[] = []
      void pause(2).then(() => ends.push('timer'))
      void pause(60, stop.signal).then(() => ends.push('signal'))
      void pause(Infinity, stop.signal).then(() => ends.push('endless'))
      await vi.advanceTimersByTimeAsync(2000)
      expect(ends).toEqual(['timer'])
      stop.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(ends).toEqual(['timer', 'signal', 'endless'])
      await pause(60, stop.signal)
    } finally {
      vi.useRealTimers()
    }
  })
})
