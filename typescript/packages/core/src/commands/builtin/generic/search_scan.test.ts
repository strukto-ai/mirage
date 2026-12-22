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

import { afterEach, expect, it, vi } from 'vitest'
import type { Context } from '../../config.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

// Each test starts before any command has opened the shared streams module.
async function freshSearch(name: 'grep' | 'rg') {
  vi.resetModules()
  const { StreamModule } = await import('../../../rs/stream.ts')
  const { PathSpec } = await import('../../../types.ts')
  const { materialize } = await import('../../../io/types.ts')
  const { grepGeneric } = await import('./grep.ts')
  const { rgGeneric } = await import('./rg.ts')
  const opened = vi.spyOn(StreamModule.prototype, 'openSync')
  const unused = (): never => {
    throw new Error('unexpected file access')
  }
  const run = async (signal?: AbortSignal, flags: Context['flags'] = {}) => {
    const ctx = {
      cwd: PathSpec.fromStrPath('/'),
      flags,
      stdin: new TextEncoder().encode('hit\n'),
      ...(signal === undefined ? {} : { signal }),
    }
    const result = await (name === 'grep'
      ? grepGeneric(name, [], ['hit'], ctx, unused, unused, unused)
      : rgGeneric([], ['hit'], ctx, unused, unused, unused))
    if (result === null) throw new Error('missing result')
    const output = await materialize(result[0])
    return [result[1].exitCode, new TextDecoder().decode(output)]
  }
  return { run, opened }
}

it.each(['grep', 'rg'] as const)(
  '%s services a due timer after its first option scan',
  async (name) => {
    const { run, opened } = await freshSearch(name)
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort('deadline')
    }, 0)
    try {
      await expect(run(controller.signal)).rejects.toMatchObject({
        name: 'AbortError',
        cause: 'deadline',
      })
      const streams = opened.mock.calls.map(([kind]) => kind)
      expect(streams).toContain('scan')
      expect(streams).not.toContain(name)
      const timers = vi.spyOn(globalThis, 'setTimeout')
      expect(await run()).toEqual([0, 'hit\n'])
      expect(timers).not.toHaveBeenCalled()
    } finally {
      clearTimeout(timer)
    }
  },
)

it('allows a second search to use the module while the first yields', async () => {
  const { run } = await freshSearch('grep')
  const timers = vi.spyOn(globalThis, 'setTimeout')
  const first = run()
  const second = run()
  expect(await Promise.all([first, second])).toEqual([
    [0, 'hit\n'],
    [0, 'hit\n'],
  ])
  expect(timers).toHaveBeenCalledTimes(1)
})

it('returns an option error without waiting or opening a matcher', async () => {
  const { run, opened } = await freshSearch('grep')
  const timers = vi.spyOn(globalThis, 'setTimeout')
  expect(await run(undefined, { max_count: 'bad' })).toEqual([2, ''])
  expect(opened.mock.calls.map(([kind]) => kind)).not.toContain('grep')
  expect(timers).not.toHaveBeenCalled()
})

it('preserves the first slice of a started job during cold setup', async () => {
  const { run } = await freshSearch('grep')
  const { runFirst } = await import('../../../io/yield_budget.ts')
  const timers = vi.spyOn(globalThis, 'setTimeout')
  const started = Promise.resolve().then(() => run())
  await runFirst()
  expect(await started).toEqual([0, 'hit\n'])
  expect(timers).not.toHaveBeenCalled()
})

it('stops a cancelled first search before loading the scanner', async () => {
  const { run, opened } = await freshSearch('grep')
  await expect(run(AbortSignal.abort('cancelled'))).rejects.toMatchObject({
    name: 'AbortError',
    cause: 'cancelled',
  })
  expect(opened).not.toHaveBeenCalled()
})
