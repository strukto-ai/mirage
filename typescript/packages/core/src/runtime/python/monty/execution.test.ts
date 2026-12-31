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

import { describe, expect, it, vi } from 'vitest'
import { CommandTimeoutError } from '../../../errors/types.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { filesOver } from '../../../../tests/runtime/fixtures/bridge.ts'
import { PrefixResolver } from '../../resolver.ts'
import type { BridgeDispatchFn, Program, RunAnswer } from '../../types.ts'
import { answerOf } from '../../binding.ts'
import type { RuntimeFiles } from '../../files.ts'
import type { Context } from '../../../commands/types.ts'
import { POOL_WORKERS, SHARED_THREAD_SECONDS } from './constants.ts'
import { MontyExecution, compileError } from './execution.ts'
import { MontyRuntime } from './runtime.ts'
import type * as loader from './loader.ts'
import { onLog } from '../../../test-utils.ts'
import { runWithDeadline } from '../../../stdlib/asyncio.ts'

const fake = vi.hoisted(() => ({ module: null as unknown, shared: false }))

vi.mock('./loader.ts', async (importOriginal) => {
  const original = await importOriginal<typeof loader>()
  return {
    ...original,
    loadMontyModule: (): Promise<loader.MontyModuleLike> =>
      fake.module === null
        ? original.loadMontyModule()
        : Promise.resolve(fake.module as loader.MontyModuleLike),
    sharesThread: () => fake.shared,
  }
})

/** One run, its answer kept whole. */
function runOf(
  execution: MontyExecution,
  program: Program,
  ctx: Context,
  files: RuntimeFiles | null,
): Promise<RunAnswer> {
  return answerOf((output, errors) => execution.run(program, ctx, files, output, errors))
}

interface PoolHooks {
  loadPool: () => Promise<unknown>
  ensurePool: () => Promise<unknown>
}

describe('MontyExecution.close', () => {
  it('waits for a pool still being opened and closes it', async () => {
    const execution = new MontyExecution()
    const hooks = execution as unknown as PoolHooks
    let release: (pool: unknown) => void = () => undefined
    const close = vi.fn(() => Promise.resolve())
    vi.spyOn(hooks, 'loadPool').mockReturnValue(
      new Promise((resolve) => {
        release = resolve
      }),
    )
    const opening = hooks.ensurePool()
    const closing = execution.close()
    release({ close })
    await Promise.all([opening, closing])
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('neither keeps nor rethrows a pool that failed to open', async () => {
    const execution = new MontyExecution()
    const hooks = execution as unknown as PoolHooks
    const loadPool = vi
      .spyOn(hooks, 'loadPool')
      .mockImplementation(() => Promise.reject(new Error('monty is not installed')))
    await expect(hooks.ensurePool()).rejects.toThrow('not installed')
    await expect(hooks.ensurePool()).rejects.toThrow('not installed')
    await expect(execution.close()).resolves.toBeUndefined()
    expect(loadPool).toHaveBeenCalledTimes(2)
  })

  it('closes cleanly when the pool it waits for fails to open', async () => {
    const execution = new MontyExecution()
    const hooks = execution as unknown as PoolHooks
    let fail: (err: Error) => void = () => undefined
    vi.spyOn(hooks, 'loadPool').mockReturnValue(
      new Promise((_, reject) => {
        fail = reject
      }),
    )
    const opening = hooks.ensurePool()
    const closing = execution.close()
    fail(new Error('monty is not installed'))
    await expect(opening).rejects.toThrow('not installed')
    await expect(closing).resolves.toBeUndefined()
  })
})

// A reader that holds a finished program's last prints back does not hold
// its kill back: the run ends at the abort.
describe('the shared pool', () => {
  it('serves every runtime and closes with the last one', async () => {
    const pools: { options: unknown; close: ReturnType<typeof vi.fn> }[] = []
    fake.module = {
      Monty: {
        create: (options: unknown) => {
          const pool = { options, close: vi.fn(() => Promise.resolve()) }
          pools.push(pool)
          return Promise.resolve(pool)
        },
      },
    }
    try {
      const first = new MontyExecution(null, true)
      const second = new MontyExecution(null, true)
      const one = await (first as unknown as PoolHooks).ensurePool()
      expect(await (second as unknown as PoolHooks).ensurePool()).toBe(one)
      expect(pools.map((pool) => pool.options)).toEqual([{ maxProcesses: POOL_WORKERS }])
      await first.close()
      expect(pools[0]?.close).not.toHaveBeenCalled()
      await second.close()
      expect(pools[0]?.close).toHaveBeenCalledTimes(1)
      const third = new MontyExecution(null, true)
      expect(await (third as unknown as PoolHooks).ensurePool()).not.toBe(one)
      await third.close()
    } finally {
      fake.module = null
    }
  })
})

describe('compileError', () => {
  it('finds nothing in a program monty would run, and runs none of it', async () => {
    expect(await compileError('1 / 0\ndef pre_command(ctx):\n    return None\n')).toBeNull()
  })

  it("names a syntax error at the program's own line", async () => {
    expect(await compileError('def pre_command(ctx)\n    return None\n')).toEqual({
      line: 1,
      message: 'Expected `:`, found newline',
    })
    expect(await compileError('def pre_command(ctx):\nreturn None\n')).toEqual({
      line: 2,
      message: 'Expected an indented block after function definition',
    })
  })

  it('names syntax monty does not support', async () => {
    expect(await compileError('x = 1\nyield x\n')).toEqual({
      line: 2,
      message: 'The monty syntax parser does not yet support yield expressions',
    })
  })
})

describe('MontyExecution.run', () => {
  it('allows the producer of piped stdin to use the last worker', async () => {
    const execution = new MontyExecution()
    const pool = vi.spyOn(execution as unknown as PoolHooks, 'loadPool')
    async function* producer() {
      expect(pool).not.toHaveBeenCalled()
      yield await Promise.resolve(new Uint8Array([42]))
    }
    try {
      const result = await runOf(
        execution,
        { code: 'print(stdin[0])', args: [], stdin: producer() },
        { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/') },
        null,
      )
      expect(result.exitCode).toBe(0)
      expect(pool).toHaveBeenCalledTimes(1)
    } finally {
      await execution.close()
    }
  })

  it('aborts a stalled pipe before checkout', async () => {
    const execution = new MontyExecution()
    const pool = vi.spyOn(execution as unknown as PoolHooks, 'loadPool')
    const controller = new AbortController()
    const stdin = {
      [Symbol.asyncIterator]() {
        return {
          next() {
            controller.abort()
            return new Promise<never>(() => undefined)
          },
        }
      },
    }
    try {
      const result = await runOf(
        execution,
        { code: 'pass', args: [], stdin },
        { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/'), signal: controller.signal },
        null,
      )
      expect(result.exitCode).toBe(1)
      expect(pool).not.toHaveBeenCalled()
    } finally {
      await execution.close()
    }
  })

  it('aborts while a rejected stdin chunk is stalled in iterator.return()', async () => {
    const execution = new MontyExecution()
    const pool = vi.spyOn(execution as unknown as PoolHooks, 'loadPool')
    const controller = new AbortController()
    let release!: () => void
    const closing = new Promise<void>((resolve) => {
      release = resolve
    })
    async function* producer() {
      try {
        yield new Uint8Array(2)
      } finally {
        controller.abort()
        await closing
      }
    }
    try {
      const result = await runWithMemory(new MemoryBudget(1, () => 0), () =>
        runOf(
          execution,
          { code: 'pass', args: [], stdin: producer() },
          { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/'), signal: controller.signal },
          null,
        ),
      )
      expect(result.exitCode).toBe(1)
      expect(pool).not.toHaveBeenCalled()
    } finally {
      release()
      await execution.close()
    }
  })

  it('stops at its deadline while it waits for a worker, and gives a late one back', async () => {
    const execution = new MontyExecution()
    const late = { workerPid: undefined, close: vi.fn(() => Promise.resolve()) }
    let arrive: (session: typeof late) => void = () => undefined
    vi.spyOn(execution as unknown as PoolHooks, 'loadPool').mockResolvedValue({
      checkout: () =>
        new Promise((resolve) => {
          arrive = resolve
        }),
      close: () => Promise.resolve(),
    })
    try {
      await expect(
        runOf(
          execution,
          { code: 'print(1)\n', args: [], stdin: null },
          { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/'), timeoutSeconds: 0.05 },
          null,
        ),
      ).rejects.toBeInstanceOf(CommandTimeoutError)
      expect(late.close).not.toHaveBeenCalled()
      arrive(late)
      await vi.waitFor(() => {
        expect(late.close).toHaveBeenCalledTimes(1)
      })
    } finally {
      await execution.close()
    }
  })

  it('redacts a remote refusal that arrives after cancellation', async () => {
    const execution = new MontyExecution(null, false, 'https://monty.example', 's3cret')
    let refuse!: (error: Error) => void
    const checkout = new Promise<never>((_, reject) => {
      refuse = reject
    })
    vi.spyOn(execution as unknown as PoolHooks, 'loadPool').mockResolvedValue({
      checkout: () => checkout,
      close: () => Promise.resolve(),
    })
    const debug = vi.fn()
    const stopLog = onLog('mirage.runtime.python.monty.execution', 'debug', debug)
    try {
      const result = await runOf(
        execution,
        { code: 'pass', args: [], stdin: null },
        { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/'), signal: AbortSignal.abort() },
        null,
      )
      expect(result.exitCode).toBe(1)
      refuse(new Error('denied:\r\nBearer s3cret'))
      await vi.waitFor(() => {
        expect(debug).toHaveBeenCalledWith(expect.stringContaining('denied: Bearer <redacted>'))
      })
      expect(debug.mock.calls.flat().join('\n')).not.toContain('s3cret')
    } finally {
      stopLog()
      await execution.close()
    }
  })

  it("holds a run on the host's thread to its deadline, or the cap if sooner", async () => {
    class RuntimeError extends Error {
      constructor(readonly exception: { typeName: string; message: string }) {
        super(exception.message)
      }
    }
    const limits: (number | undefined)[] = []
    fake.module = {
      MontyRuntimeError: RuntimeError,
      MontySyntaxError: class extends Error {},
      MontyCrashedError: class extends Error {},
    }
    const execution = new MontyExecution()
    vi.spyOn(execution as unknown as PoolHooks, 'loadPool').mockResolvedValue({
      checkout: (options: { limits: { maxFeedDurationSecs?: number } }) => {
        limits.push(options.limits.maxFeedDurationSecs)
        return Promise.resolve({
          workerPid: undefined,
          feedRun: () =>
            Promise.reject(
              new RuntimeError({
                typeName: 'TimeoutError',
                message: 'feed time limit exceeded: 2s',
              }),
            ),
          close: () => Promise.resolve(),
        })
      },
      close: () => Promise.resolve(),
    })
    const loop = { code: 'while True: pass\n', args: [], stdin: null }
    const ctx = { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/') }
    const fired = vi.fn()
    try {
      fake.shared = true
      const stopped = await runWithDeadline(2, fired, () => runOf(execution, loop, ctx, null))
      expect([stopped.exitCode, fired.mock.calls.length]).toEqual([1, 1])
      expect(limits[0]).toBeGreaterThan(1.9)
      expect(limits[0]).toBeLessThanOrEqual(2)
      const capped = await runWithDeadline(600, fired, () => runOf(execution, loop, ctx, null))
      expect([capped.exitCode, fired.mock.calls.length]).toEqual([1, 1])
      expect(new TextDecoder().decode(capped.stderr)).toContain('time limit')
      expect(limits[1]).toBe(SHARED_THREAD_SECONDS)
      fake.shared = false
      await runWithDeadline(2, fired, () => runOf(execution, loop, ctx, null))
      expect(limits[2]).toBeUndefined()
      expect(fired).toHaveBeenCalledTimes(1)
    } finally {
      fake.shared = false
      fake.module = null
      await execution.close()
    }
  })

  it('stops at an abort while it waits for a worker', async () => {
    const execution = new MontyExecution()
    const stop = new AbortController()
    vi.spyOn(execution as unknown as PoolHooks, 'loadPool').mockResolvedValue({
      checkout: () => new Promise(() => undefined),
      close: () => Promise.resolve(),
    })
    try {
      const run = runOf(
        execution,
        { code: 'print(1)\n', args: [], stdin: null },
        { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/'), signal: stop.signal },
        null,
      )
      stop.abort()
      expect((await run).exitCode).toBe(1)
    } finally {
      await execution.close()
    }
  })

  // The kill ends the worker, not the host callback: a walk whose
  // listing is in flight when the run stops must list nothing more. A
  // deadline stops the run through the same interruption.
  it('stops its file calls with the run, so a walk lists nothing more', async () => {
    const execution = new MontyExecution()
    const stop = new AbortController()
    const listed: string[] = []
    let release: (names: string[]) => void = () => undefined
    const dispatch = vi.fn<BridgeDispatchFn>((op, path) => {
      if (op === 'stat') {
        return Promise.resolve(new FileStat({ name: path, type: FileType.DIRECTORY }))
      }
      if (op === 'readdir') {
        listed.push(path)
        if (path === '/ram/') return Promise.resolve(['/ram/a/', '/ram/b/'])
        if (path === '/ram/b/') {
          return new Promise<string[]>((resolve) => {
            release = resolve
          })
        }
        return Promise.resolve([])
      }
      return Promise.reject(Object.assign(new Error(`EINVAL: ${path}`), { code: 'EINVAL' }))
    })
    const files = filesOver(dispatch, new PrefixResolver(() => ['/ram']))
    try {
      const run = runOf(
        execution,
        { code: "import os\nlist(os.walk('/ram'))\n", args: [], stdin: null },
        { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/'), signal: stop.signal },
        files,
      )
      await vi.waitFor(
        () => {
          expect(listed).toContain('/ram/b/')
        },
        { timeout: 20_000 },
      )
      stop.abort()
      expect((await run).exitCode).toBe(1)
      release([])
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(listed).toEqual(['/ram/', '/ram/b/'])
    } finally {
      await execution.close()
    }
  }, 30_000)

  it('stops at an abort while its reader holds the prints back', async () => {
    const execution = new MontyExecution()
    const stop = new AbortController()
    let taken = 0
    const output = (): Promise<void> => {
      taken += 1
      return new Promise<void>(() => undefined)
    }
    try {
      const run = execution.run(
        { code: 'print(1)\n', args: [], stdin: null },
        { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/'), signal: stop.signal },
        null,
        output,
        () => Promise.resolve(),
      )
      await vi.waitFor(() => {
        expect(taken).toBe(1)
      })
      stop.abort()
      const result = await run
      expect(result.exitCode).toBe(1)
    } finally {
      await execution.close()
    }
  }, 30_000)

  // A reader that falls behind holds nothing back, so the prints it has not
  // taken count against the workspace's memory room. The run ends as a
  // program out of memory does: its worker is stopped, so a program that
  // never ends does, and the write its sink still holds is not waited for.
  it.each(['print', 'notify'])(
    'ends %s past the memory room as out of memory',
    async (writer) => {
      const execution = new MontyExecution()
      let taken = 0
      const output = (): Promise<void> => {
        taken += 1
        return new Promise<void>(() => undefined)
      }
      let said = ''
      const errors = (data: Uint8Array): Promise<void> => {
        said += new TextDecoder().decode(data)
        return Promise.resolve()
      }
      try {
        const code = `while True:\n    try:\n        ${writer}("x" * 100000)\n    except Exception:\n        pass\n`
        const result = await runWithMemory(new MemoryBudget(8 << 20, () => 0), () =>
          new MontyRuntime().interpret(
            execution,
            { code, args: [], stdin: null },
            {
              stdin: null,
              flags: {},
              cwd: PathSpec.fromStrPath('/'),
              timeoutSeconds: 20,
              runtime: { execAllowed: true, codeControl: () => true },
            },
            output,
            errors,
          ),
        )
        expect(result.exitCode).toBe(1)
        expect(said).toBe('MemoryError: memory exhausted\n')
        expect(taken).toBe(1)
      } finally {
        await execution.close()
      }
    },
    30_000,
  )

  // What a sink has taken no longer counts: a reader that keeps up prints
  // many times the room.
  it('prints many times the memory room to a reader that keeps up', async () => {
    const execution = new MontyExecution()
    let taken = 0
    const output = (data: Uint8Array): Promise<void> => {
      taken += data.length
      return Promise.resolve()
    }
    const code = 'import os\nfor i in range(40):\n    print("x" * 999999)\n    os.getenv("X")\n'
    try {
      const result = await runWithMemory(new MemoryBudget(8 << 20, () => 0), () =>
        execution.run(
          { code, args: [], stdin: null },
          { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/') },
          null,
          output,
          () => Promise.resolve(),
        ),
      )
      expect(result.exitCode).toBe(0)
      expect(taken).toBe(40_000_000)
    } finally {
      await execution.close()
    }
  }, 30_000)
})
