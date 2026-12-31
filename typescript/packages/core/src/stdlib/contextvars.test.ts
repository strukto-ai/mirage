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
import { FallbackStorage, asyncContextIsolatesTasks, createAsyncContext } from './contextvars.ts'
import { SERVING, callersOwn, serving } from '../context/serving.ts'

describe('the resolved storage on node', () => {
  it('isolates two overlapping runs, which is what the flag claims', async () => {
    expect(asyncContextIsolatesTasks).toBe(true)
    const ctx = createAsyncContext<number>()
    const reads = await Promise.all([
      ctx.run(1, async () => {
        await Promise.resolve()
        return ctx.getStore()
      }),
      ctx.run(2, async () => {
        await Promise.resolve()
        return ctx.getStore()
      }),
    ])
    expect(reads).toEqual([1, 2])
  })

  it('liveStores answers the current task alone', async () => {
    const ctx = createAsyncContext<string>()
    expect(ctx.liveStores()).toEqual([])
    await ctx.run('mine', async () => {
      await Promise.resolve()
      expect(ctx.liveStores()).toEqual(['mine'])
    })
    expect(ctx.liveStores()).toEqual([])
  })
})

describe('the fallback frame stack', () => {
  it('nested runs answer innermost and unwind outward', async () => {
    const ctx = new FallbackStorage<string>()
    await ctx.run('outer', async () => {
      expect(ctx.getStore()).toBe('outer')
      await ctx.run('inner', () => {
        expect(ctx.getStore()).toBe('inner')
        expect(ctx.liveStores()).toEqual(['outer', 'inner'])
        return Promise.resolve()
      })
      expect(ctx.getStore()).toBe('outer')
    })
    expect(ctx.getStore()).toBeUndefined()
  })

  it('an out-of-order settle neither wipes a live frame nor strands a stale one', async () => {
    // The single-slot restore this replaces failed both halves: the
    // first-bound run's settle blind-restored its saved value (wiping
    // the still-live second binding to undefined), and the second's
    // settle then restored the first's store into a context where
    // nothing ran any more.
    const ctx = new FallbackStorage<string>()
    let releaseFirst!: () => void
    const holdFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let seenAfterFirstSettled: string | undefined
    const first = ctx.run('first', async () => {
      await holdFirst
    })
    const second = ctx.run('second', async () => {
      releaseFirst()
      await first
      seenAfterFirstSettled = ctx.getStore()
    })
    await second
    expect(seenAfterFirstSettled).toBe('second')
    expect(ctx.getStore()).toBeUndefined()
    expect(ctx.liveStores()).toEqual([])
  })

  it('a throwing sync fn and a rejecting promise both drop their frames', async () => {
    const ctx = new FallbackStorage<string>()
    expect(() =>
      ctx.run('sync', () => {
        throw new Error('boom')
      }),
    ).toThrow('boom')
    expect(ctx.liveStores()).toEqual([])
    await expect(
      Promise.resolve(ctx.run('async', () => Promise.reject(new Error('boom')))),
    ).rejects.toThrow('boom')
    expect(ctx.liveStores()).toEqual([])
  })

  it('rebinding one value twice releases one frame per settle', async () => {
    const ctx = new FallbackStorage<string>()
    await ctx.run('same', async () => {
      await ctx.run('same', () => {
        expect(ctx.liveStores()).toEqual(['same', 'same'])
        return Promise.resolve()
      })
      expect(ctx.liveStores()).toEqual(['same'])
    })
    expect(ctx.liveStores()).toEqual([])
  })
})

// The bundler-shim shape: right constructor name, single slot. A
// constructor-identity check would trust it and disarm every
// fallback hardening; the behavioral probe must not.
class SlotShim<T> {
  private store: T | undefined

  run<R>(s: T, fn: () => R | Promise<R>): R | Promise<R> {
    const prev = this.store
    this.store = s
    const result = fn()
    if (result instanceof Promise) {
      return result.finally(() => {
        this.store = prev
      })
    }
    this.store = prev
    return result
  }

  getStore(): T | undefined {
    return this.store
  }
}

/** The process as a host that is not node shows it, or none. */
const NO_NODE = Object.create(process, { versions: { value: {} } }) as NodeJS.Process

describe('the isolation probe', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it("takes node's own where the one on globalThis does not isolate", async () => {
    vi.stubGlobal('AsyncLocalStorage', SlotShim)
    vi.resetModules()
    const fresh = await import('./contextvars.ts')
    expect(fresh.asyncContextIsolatesTasks).toBe(true)
    const storage = fresh.createAsyncContext<string>()
    let release = (): void => undefined
    const held = storage.run(
      'held',
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    expect(storage.getStore()).toBeUndefined()
    release()
    await held
  })

  it('refuses a non-isolating AsyncLocalStorage polyfill on globalThis', async () => {
    vi.stubGlobal('process', NO_NODE)
    vi.stubGlobal('AsyncLocalStorage', SlotShim)
    vi.resetModules()
    const fresh = await import('./contextvars.ts')
    expect(fresh.asyncContextIsolatesTasks).toBe(false)
    expect(fresh.createAsyncContext()).toBeInstanceOf(fresh.FallbackStorage)
  })

  it('refuses a polyfill that throws', async () => {
    class ThrowingShim {
      run(): never {
        throw new Error('not implemented')
      }

      getStore(): never {
        throw new Error('not implemented')
      }
    }
    vi.stubGlobal('process', NO_NODE)
    vi.stubGlobal('AsyncLocalStorage', ThrowingShim)
    vi.resetModules()
    const fresh = await import('./contextvars.ts')
    expect(fresh.asyncContextIsolatesTasks).toBe(false)
    expect(fresh.createAsyncContext()).toBeInstanceOf(fresh.FallbackStorage)
  })
})

describe.each([
  ['isolated', createAsyncContext<string>],
  ['fallback', () => new FallbackStorage<string>()],
] as const)('captured %s callbacks', (_name, makeStorage) => {
  it('re-enters the captured binding and clears a captured empty context', async () => {
    const storage = makeStorage()
    const empty = storage.capture()
    const captured = await storage.run('original', () => storage.capture())
    await storage.run('other', async () => {
      expect(
        await captured(async () => {
          await Promise.resolve()
          return storage.getStore()
        }),
      ).toBe('original')
      expect(empty(() => storage.getStore())).toBeUndefined()
      expect(storage.getStore()).toBe('other')
      await expect(captured(() => Promise.reject(new Error('fail')))).rejects.toThrow('fail')
      expect(storage.getStore()).toBe('other')
    })
    expect(storage.liveStores()).toEqual([])
  })
})

it('fallback captures retain all conservative gates, including duplicate bindings', async () => {
  const storage = new FallbackStorage<string>()
  const capture = await storage.run('outer', () => storage.run('inner', () => storage.capture()))
  expect(capture(() => storage.liveStores())).toEqual(['outer', 'inner'])
  let release!: () => void
  const pending = storage.run(
    'same',
    () =>
      new Promise<void>((resolve) => {
        release = resolve
      }),
  )
  const captured = storage.capture()
  await storage.run('middle', async () => {
    await captured(async () => {
      release()
      await pending
      expect(storage.getStore()).toBe('same')
    })
    expect(storage.getStore()).toBe('middle')
  })
  expect(storage.liveStores()).toEqual([])
})

describe('an iterator a caller handed over', () => {
  async function* source(seen: unknown[]): AsyncGenerator<number> {
    try {
      seen.push(await Promise.resolve(SERVING.getStore()))
      yield 1
      yield 2
    } finally {
      seen.push(SERVING.getStore())
    }
  }

  it.each<[string, (seen: unknown[]) => AsyncIterable<number>]>([
    ['iterator', source],
    ['iterable', (seen) => ({ [Symbol.asyncIterator]: () => source(seen) })],
  ])('runs an %s as the caller, whoever pulls and closes it', async (_name, make) => {
    const seen: unknown[] = []
    const given = callersOwn(make(seen))
    await serving(async () => {
      for await (const part of given) {
        seen.push(part, SERVING.getStore())
        break
      }
    })
    expect(seen).toEqual([false, 1, true, false])
  })

  it('passes on bytes, and what the workspace’s own code hands on', () => {
    const bytes = new Uint8Array(1)
    expect(callersOwn(bytes)).toBe(bytes)
    const own = source([])
    serving(() => {
      expect(callersOwn(own)).toBe(own)
    })
  })
})
