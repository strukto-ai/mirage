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
import type { Context } from '../../commands/config.ts'
import { Runtime } from '../../runtime/base.ts'
import { LINE_EXECUTOR, type LineExecutorMixin } from '../../runtime/mixin.ts'
import { PythonRuntime } from '../../runtime/python/base.ts'
import type { OutputFn, Program, RunResult } from '../../runtime/types.ts'
import { Limit, MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from './workspace.ts'
import { onLog } from '../../test-utils.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

interface Latch {
  promise: Promise<void>
  open: () => void
}

function latch(): Latch {
  let open: () => void = () => undefined
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

class Engine extends PythonRuntime {
  closed = 0
  entered = latch()
  release: Promise<void> = Promise.resolve()

  constructor(readonly name: string) {
    super()
  }

  async interpret(
    _engine: unknown,
    _program: Program,
    ctx: Context,
    output: OutputFn,
  ): Promise<RunResult> {
    this.entered.open()
    await new Promise<void>((resolve) => {
      void this.release.then(resolve)
      ctx.signal?.addEventListener('abort', () => {
        resolve()
      })
    })
    await output(ENC.encode(`${this.name}\n`))
    return { exitCode: 0 }
  }

  override close(): Promise<void> {
    this.closed++
    return Promise.resolve()
  }
}

class Gate extends Runtime implements LineExecutorMixin {
  readonly [LINE_EXECUTOR] = true as const
  readonly name = 'gate'
  entered = latch()
  release = latch()

  constructor() {
    super({ captures: ['gate'] })
  }

  async runLine(): Promise<RunResult> {
    this.entered.open()
    await this.release.promise
    return { exitCode: 0 }
  }
}

function workspace(...runtimes: Runtime[]): Workspace {
  return new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [...runtimes],
    },
  )
}

async function python3(ws: Workspace, machine?: string): Promise<[number, string, string]> {
  const io = await ws.shell('python3 -c x', machine !== undefined ? { machine } : {})
  return [io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]
}

describe('the default world', () => {
  it.each([
    ['python3', '-c'],
    ['python', '-c'],
    ['node', '-e'],
    ['js', '-e'],
  ])('runs no %s', async (command, flag) => {
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC })
    try {
      const io = await ws.shell(`${command} ${flag} x`)
      expect([io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)]).toEqual([
        127,
        '',
        `bash: line 1: ${command}: command not found\n`,
      ])
    } finally {
      await ws.close()
    }
  })
})

describe('removeMachine', () => {
  it('swaps engines as remove then add and keeps a removed instance out', async () => {
    const alpha = new Engine('alpha')
    const ws = workspace(alpha, new Engine('beta'))
    try {
      expect(await python3(ws)).toEqual([0, 'alpha\n', ''])
      await ws.removeMachine('alpha')
      expect(await python3(ws)).toEqual([0, 'beta\n', ''])
      expect(alpha.closed).toBe(1)
      expect(() => ws.addMachine(alpha.name, alpha)).toThrow(/construct a new one/)
    } finally {
      await ws.close()
    }
    expect(alpha.closed).toBe(1)
  })

  it('leaves a runtime its name when adding it is refused', async () => {
    const alpha = new Engine('alpha')
    const first = workspace(alpha)
    const second = workspace()
    try {
      expect(() => second.addMachine('renamed', alpha)).toThrow(/another workspace/)
      expect(() => first.addMachine('again', alpha)).toThrow(/duplicate machine/)
      expect(alpha.name).toBe('alpha')
      expect(await python3(first, 'alpha')).toEqual([0, 'alpha\n', ''])
    } finally {
      await first.close()
      await second.close()
    }
  })

  it('waits for a running line before closing the runtime', async () => {
    const alpha = new Engine('alpha')
    const gate = latch()
    alpha.release = gate.promise
    const ws = workspace(alpha)
    try {
      const line = python3(ws)
      await alpha.entered.promise
      let removed = false
      const removing = ws.removeMachine('alpha').then(() => {
        removed = true
      })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect([removed, alpha.closed]).toEqual([false, 0])
      gate.open()
      expect(await line).toEqual([0, 'alpha\n', ''])
      await removing
      expect(alpha.closed).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('refuses a line that resolved the runtime before its removal', async () => {
    const alpha = new Engine('alpha')
    const gate = new Gate()
    const ws = workspace(gate, alpha)
    try {
      const line = ws.shell('gate; python3 -c x', { machine: 'alpha' })
      await gate.entered.promise
      await ws.removeMachine('alpha')
      gate.release.open()
      const io = await line
      expect(io.exitCode).toBe(1)
      expect(DEC.decode(io.stderr)).toBe('python3: alpha: runtime was removed from the workspace\n')
    } finally {
      await ws.close()
    }
  })

  it('close settles a removal and closes the runtime once', async () => {
    const alpha = new Engine('alpha')
    alpha.release = new Promise<void>(() => undefined)
    const ws = workspace(alpha)
    const line = ws.shell('python3 -c x').then(
      () => 'finished',
      (err: unknown) => (err instanceof Error ? err.name : String(err)),
    )
    await alpha.entered.promise
    const removing = ws.removeMachine('alpha')
    await Promise.resolve()
    await ws.close()
    await removing
    expect(await line).toBe('AbortError')
    expect(alpha.closed).toBe(1)
  })
})

class Box extends Runtime implements LineExecutorMixin {
  readonly [LINE_EXECUTOR] = true as const
  override readonly reach = 'remote'
  stderr = ''

  constructor(
    readonly name: string,
    ...captures: string[]
  ) {
    super({ captures: captures.length > 0 ? captures : ['@external'] })
  }

  async runLine(
    _e: unknown,
    _p: unknown,
    _t: unknown,
    _ctx: unknown,
    output: OutputFn,
    errors: OutputFn,
  ): Promise<RunResult> {
    await output(ENC.encode(`${this.name}\n`))
    if (this.stderr) await errors(ENC.encode(this.stderr))
    return { exitCode: 0 }
  }
}

it('selects terminal lines after a whole-line runtime finishes', async () => {
  const ws = workspace(new Box('box', '@line'))
  try {
    ws.policies.add({
      postExecute(ctx) {
        if (ctx.producer.command === 'python3') ctx.selectLines?.(() => [])
        return null
      },
    })
    expect(await python3(ws)).toEqual([0, '', ''])
    for (const line of ['LC_ALL=C python3 -c x', "'py'thon3 -c x", '\\python3 -c x']) {
      const result = await ws.shell(line)
      expect(result.exitCode).toBe(0)
      expect(result.stdoutText).toBe('')
    }
    expect((await ws.shell('python3 -c x 2>&1')).stdoutText).toBe('box\n')
    expect((await ws.shell('python3 -c "$($cmd 2)"')).stdoutText).toBe('box\n')
  } finally {
    await ws.close()
  }
})

it('preserves whole-line limits when a policy only observes output', async () => {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [new Box('box', '@line')],
      commandLimits: { python3: new Limit({ maxBytes: 1 }) },
    },
  )
  try {
    expect((await python3(ws))[1]).toBe('b')
    const line = 'LC_ALL=C python3 -c x'
    const before = await ws.shell(line)
    ws.policies.add({ postExecute: () => null })
    const after = await ws.shell(line)
    for (const result of [before, after]) {
      expect(result.exitCode).toBe(0)
      expect(result.stdoutText).toBe('box\n')
      expect(result.stderrText).toBe('')
    }
  } finally {
    await ws.close()
  }
})

it.each([
  ['python3', 'async'],
  ['python3', 'sync'],
  ['python3', 'invalid'],
  ['python3', 'raise'],
  ['@line', 'async'],
  ['@line', 'sync'],
  ['@line', 'invalid'],
  ['@line', 'raise'],
])('gives the %s %s selector only the remaining line budget', async (capture, mode) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const clock = vi.spyOn(performance, 'now')
  const started = latch()
  const box = new Box('box', capture)
  box.stderr = 'runtime warning\n'
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.EXEC,
      machines: [box],
      commandLimits: { '@line': new Limit({ timeoutSeconds: 1 }) },
    },
  )
  try {
    ws.policies.add({
      postExecute(ctx) {
        vi.advanceTimersByTime(750)
        ctx.selectLines?.(() => null)
        ctx.selectLines?.(() => {
          started.open()
          if (mode !== 'async') {
            clock.mockReturnValue(performance.now() + 500)
            if (mode === 'raise') throw new Error('late selector')
            return mode === 'invalid' ? [1] : [0]
          }
          return new Promise<number[]>((resolve) => setTimeout(resolve, 500, [0]))
        })
        return null
      },
    })
    const pending = ws.shell('python3 -c x')
    await started.promise
    if (mode === 'async') await vi.advanceTimersByTimeAsync(500)
    const result = await pending
    expect(result.exitCode).toBe(124)
    expect(result.decision).toBeNull()
    expect(result.stdoutText).toBe('')
    expect(result.stderrText).toBe('line: timed out after 1s\n')
  } finally {
    clock.mockRestore()
    vi.useRealTimers()
    await ws.close()
  }
})

/** One that prints, then fails or never ends. */
class Unfinished extends Box {
  constructor(readonly fails: boolean) {
    super('box', '@line')
  }

  override async runLine(...args: Parameters<Box['runLine']>): Promise<RunResult> {
    await super.runLine(...args)
    if (this.fails) throw new Error('box broke')
    return await new Promise<never>(() => undefined)
  }
}

it.each([
  [true, 1, 'box broke\n'],
  [false, 124, 'line: timed out after 1s\n'],
])(
  'has its policies judge a whole line its runtime does not finish: fails %s',
  async (fails, status, said) => {
    for (const answer of [null, { kind: 'deny', reason: 'no' }] as const) {
      const asked: [number, string, string][] = []
      const ws = new Workspace(
        { '/': new RAMVFS() },
        {
          mode: MountMode.EXEC,
          machines: [new Unfinished(fails)],
          policies: [
            {
              postExecute(ctx) {
                asked.push([ctx.exitCode, DEC.decode(ctx.output), DEC.decode(ctx.stderr)])
                return answer
              },
            },
          ],
          commandLimits: { '@line': new Limit({ timeoutSeconds: 1 }) },
        },
      )
      try {
        expect(await python3(ws)).toEqual(
          answer === null ? [status, 'box\n', said] : [126, '', 'python3: Permission denied\n'],
        )
        expect(asked).toEqual([[status, 'box\n', said]])
      } finally {
        await ws.close()
      }
    }
  },
)

describe('addMachine', () => {
  it.each([
    [() => [new Engine('a')], () => [new Box('b1'), new Box('b2')], ['b1', 'b2', 'a']],
    [() => [new Engine('a'), new Box('b1')], () => [new Box('b2')], ['a', 'b1', 'b2']],
    [() => [new Engine('a')], () => [new Engine('b'), new Box('b1')], ['b1', 'a', 'b']],
    [() => [new Gate(), new Engine('a')], () => [new Box('b1')], ['gate', 'b1', 'a']],
    [() => [new Gate()], () => [new Box('b1')], ['gate', 'b1']],
  ] as [() => Runtime[], () => Runtime[], string[]][])(
    'places an added sandbox after the last sandbox or before the languages (%#)',
    async (listed, added, order) => {
      const ws = workspace(...listed())
      try {
        for (const entry of added()) ws.addMachine(entry.name, entry)
        expect(ws.engines().map((r) => r.name)).toEqual(order)
      } finally {
        await ws.close()
      }
    },
  )

  it('runs a python3 captured on an added sandbox there', async () => {
    const ws = workspace(new Engine('monty'))
    try {
      ws.addMachine('box', new Box('box', 'python3'))
      expect(await python3(ws)).toEqual([0, 'box\n', ''])
    } finally {
      await ws.close()
    }
  })
})

describe('shadowed captures', () => {
  it('logs a capture that never wins', async () => {
    const said: string[] = []
    const stopLog = onLog('mirage.workspace.workspace.runtimes', 'warn', (message) =>
      said.push(message),
    )
    const ws = workspace(new Engine('a'), new Engine('b'))
    try {
      ws.addMachine('box', new Box('box', 'python3'))
      expect(said).toEqual([
        "machine 'b' runs 'python3' only when a route names it: 'a', listed before it, takes it",
        "machine 'b' runs 'python' only when a route names it: 'a', listed before it, takes it",
        "machine 'a' runs 'python3' only when a route names it: 'box', listed before it, takes it",
        "machine 'b' runs 'python3' only when a route names it: 'box', listed before it, takes it",
        "machine 'b' runs 'python' only when a route names it: 'a', listed before it, takes it",
      ])
    } finally {
      stopLog()
      await ws.close()
    }
  })

  it('logs a capture only while no route policy can reach it', async () => {
    const said: string[] = []
    const stopLog = onLog('mirage.workspace.workspace.runtimes', 'warn', (message) =>
      said.push(message),
    )
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [new Engine('a'), new Engine('b')],
        routePolicy: (ctx) => (ctx.line.includes('fast') ? 'b' : null),
      },
    )
    try {
      expect(said).toEqual([])
      ws.policies.place(null)
      ws.addMachine('box', new Box('box', 'python'))
      expect(said[0]).toBe(
        "machine 'a' runs 'python' only when a route names it: 'box', listed before it, takes it",
      )
    } finally {
      stopLog()
      await ws.close()
    }
  })
})

/** One that goes on past its stop: it prints again once told to. */
class Late extends Box {
  readonly printed = latch()
  readonly again = latch()
  readonly refused: unknown[] = []
  private runs = 0

  override async runLine(...args: Parameters<Box['runLine']>): Promise<RunResult> {
    const [, , , , output, errors] = args
    await super.runLine(...args)
    if (this.runs++ > 0) return { exitCode: 0 }
    this.printed.open()
    await this.again.promise
    for (const write of [errors, output]) {
      await write(ENC.encode('late\n')).catch((error: unknown) => this.refused.push(error))
    }
    return { exitCode: 0 }
  }
}

it.each([
  ['its deadline', true],
  ['its deadline', false],
  ['its caller', true],
  ['its caller', false],
])(
  'keeps what a runtime prints after %s stopped its line from the next one, judged %s',
  async (stopped, judged) => {
    const box = new Late('box', '@line')
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [box],
        policies: judged ? [{ postExecute: () => null }] : [],
        commandLimits: { '@line': new Limit({ timeoutSeconds: 1 }) },
      },
    )
    const abort = new AbortController()
    try {
      const first = ws.shell('python3 -c x', { signal: abort.signal }).then(
        (io) => io.exitCode,
        (error: unknown) => (error as Error).name,
      )
      await box.printed.promise
      if (stopped === 'its caller') abort.abort()
      expect(await first).toBe(stopped === 'its caller' ? 'AbortError' : 124)
      box.again.open()
      await vi.waitFor(() => {
        expect(box.refused).toHaveLength(2)
      })
      expect(await python3(ws)).toEqual([0, 'box\n', ''])
    } finally {
      await ws.close()
    }
  },
)
