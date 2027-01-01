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
import { stdoutStr } from '../../tests/workspace/fixtures/workspace_fixture.ts'
import { CLI, CLIHandler } from '../commands/cli/types.ts'
import { Command } from '../commands/types.ts'
import { Argument, CommandSpec } from '../commands/spec/types.ts'
import { IOResult } from '../io/types.ts'
import { RAMObserverStore } from '../observe/store.ts'
import { Runtime } from '../runtime/base.ts'
import { LINE_EXECUTOR, type LineExecutorMixin } from '../runtime/mixin.ts'
import type { OutputFn, RunResult } from '../runtime/types.ts'
import { Channel, type ConsoleChunk, JobConsole, RAMConsoleStore } from '../shell/console/index.ts'
import { dispatched } from '../test-utils.ts'
import { Limit, MountMode, VFSName } from '../types.ts'
import * as abort from '../utils/abort.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import { RAMNamespaceStore } from './mount/namespace/ram.ts'
import type { RecordFields } from './record/types.ts'
import type { ExecuteResult } from './workspace/types.ts'
import { Workspace } from './workspace/workspace.ts'

const DEC = new TextDecoder()

const ENC = new TextEncoder()

function heldInput(): {
  stdin: AsyncIterable<Uint8Array>
  reading: Promise<void>
  release: () => void
} {
  let read = (): void => undefined
  let release = (): void => undefined
  const reading = new Promise<void>((resolve) => {
    read = resolve
  })
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  async function* chunks(): AsyncGenerator<Uint8Array> {
    read()
    await released
    yield ENC.encode('go\n')
  }
  return { stdin: chunks(), reading, release }
}

class StalledConsole extends JobConsole {
  readonly reached: Promise<void>
  private reach = (): void => undefined

  constructor() {
    super()
    this.reached = new Promise<void>((resolve) => {
      this.reach = resolve
    })
  }

  override async emit(): Promise<void> {
    this.reach()
    await new Promise<void>(() => undefined)
  }
}

class HeldConsole extends JobConsole {
  readonly reached: Promise<void>
  release: () => void = () => undefined
  private reach = (): void => undefined
  private readonly released: Promise<void>

  constructor() {
    super()
    this.reached = new Promise<void>((resolve) => {
      this.reach = resolve
    })
    this.released = new Promise<void>((resolve) => {
      this.release = resolve
    })
  }

  override async emit(channel: Channel, data: Uint8Array): Promise<void> {
    this.reach()
    await this.released
    await super.emit(channel, data)
  }
}

function makeWs(): Workspace {
  const r = new RAMVFS()
  r.store.dirs.add('/')
  r.store.dirs.add('/subdir')
  r.store.dirs.add('/subdir/nested')
  r.store.files.set('/subdir/file.txt', ENC.encode('hello'))
  r.store.files.set('/subdir/nested/deep.txt', ENC.encode('deep'))

  return new Workspace({ '/ram/': r }, { mode: MountMode.WRITE })
}

describe('execute({ cwd }): bash subshell semantics', () => {
  it('runs the command in the override cwd, like (cd /ram/subdir && pwd)', async () => {
    const ws = makeWs()
    const r = await ws.shell('pwd', { cwd: '/ram/subdir' })
    expect(stdoutStr(r).trim()).toBe('/ram/subdir')
    await ws.close()
  })

  it('does not mutate session.cwd', async () => {
    const ws = makeWs()
    const before = ws.cwd
    await ws.shell('pwd', { cwd: '/ram/subdir' })
    expect(ws.cwd).toBe(before)
    await ws.close()
  })

  it('does not let `cd` inside the call leak back to session.cwd', async () => {
    const ws = makeWs()
    const before = ws.cwd
    await ws.shell('cd /ram/subdir', { cwd: '/ram' })
    expect(ws.cwd).toBe(before)
    await ws.close()
  })

  it('does not leak between parallel calls (isolation regression guard)', async () => {
    const ws = makeWs()
    const [a, b] = await Promise.all([
      ws.shell('pwd', { cwd: '/ram/subdir' }),
      ws.shell('pwd', { cwd: '/ram' }),
    ])
    expect(stdoutStr(a).trim()).toBe('/ram/subdir')
    expect(stdoutStr(b).trim()).toBe('/ram')
    await ws.close()
  })

  it('setup mutates session, per-call overrides inherit and do not leak', async () => {
    const ws = makeWs()
    const cwdBefore = ws.cwd
    await ws.shell('export DEBUG=1')
    const [a, b] = await Promise.all([
      ws.shell('printenv DEBUG; pwd', { cwd: '/ram/subdir' }),
      ws.shell('printenv DEBUG; pwd', { cwd: '/ram' }),
    ])
    expect(stdoutStr(a)).toContain('1')
    expect(stdoutStr(a)).toContain('/ram/subdir')
    expect(stdoutStr(b)).toContain('1')
    expect(stdoutStr(b)).toContain('/ram')
    expect(ws.env.DEBUG).toBe('1')
    expect(ws.cwd).toBe(cwdBefore)
    await ws.close()
  })

  it('propagates lastExitCode back to the persistent session', async () => {
    const ws = makeWs()
    await ws.shell('false', { cwd: '/ram/subdir' })
    expect(ws.sessionManager.get(ws.sessionManager.defaultId).lastExitCode).toBe(1)
    await ws.close()
  })

  it('does not let function definitions leak back to session.functions', async () => {
    const ws = makeWs()
    await ws.shell('greet() { echo hi; }', { cwd: '/ram' })
    const session = ws.sessionManager.get(ws.sessionManager.defaultId)
    expect(session.functions.greet).toBeUndefined()
  })
})

describe('execute({ env }): bash subshell semantics', () => {
  it('exposes override env to the command, like env FOO=bar printenv FOO', async () => {
    const ws = makeWs()
    const r = await ws.shell('printenv FOO', { env: { FOO: 'bar' } })
    expect(r.exitCode).toBe(0)
    expect(stdoutStr(r).trim()).toBe('bar')
    await ws.close()
  })

  it('does not mutate session.env', async () => {
    const ws = makeWs()
    const before = { ...ws.env }
    await ws.shell('printenv FOO', { env: { FOO: 'bar' } })
    expect(ws.env).toEqual(before)
    await ws.close()
  })

  it('does not let `export` inside the call leak back to session.env', async () => {
    const ws = makeWs()
    await ws.shell('export LEAKED=yes', { env: { FOO: 'bar' } })
    expect(ws.env.LEAKED).toBeUndefined()
    await ws.close()
  })

  it('layers onto, does not replace, session env', async () => {
    const ws = makeWs()
    await ws.shell('export BASE=keep')
    const r = await ws.shell('printenv BASE; printenv FOO', { env: { FOO: 'bar' } })
    expect(stdoutStr(r)).toContain('keep')
    expect(stdoutStr(r)).toContain('bar')
    expect(ws.env.BASE).toBe('keep')
    expect(ws.env.FOO).toBeUndefined()
    await ws.close()
  })

  it('does not leak between parallel calls (isolation regression guard)', async () => {
    const ws = makeWs()
    const [a, b] = await Promise.all([
      ws.shell('printenv X', { env: { X: 'one' } }),
      ws.shell('printenv X', { env: { X: 'two' } }),
    ])
    expect(stdoutStr(a).trim()).toBe('one')
    expect(stdoutStr(b).trim()).toBe('two')
    await ws.close()
  })
})

describe('execute({ cwd }): a process of its own', () => {
  for (const [label, own] of [
    ['a per-call line', { cwd: '/ram' }],
    ['a typed line', {}],
  ] as const) {
    it(`runs beside ${label} of the session`, async () => {
      const ws = makeWs()
      const input = heldInput()
      const slow = ws.shell('read x; echo got:$x', { ...own, stdin: input.stdin })
      await input.reading
      const fast = await ws.shell('echo fast', { cwd: '/ram' })
      input.release()
      expect(stdoutStr(await slow)).toBe('got:go\n')
      expect(stdoutStr(fast)).toBe('fast\n')
      await ws.close()
    })
  }

  it('waits only on the jobs it started', async () => {
    const ws = makeWs()
    const input = heldInput()
    const holder = ws.shell('sleep 30 & read x', { cwd: '/ram', stdin: input.stdin })
    await input.reading
    const done = await ws.shell('wait; echo done', { cwd: '/ram' })
    input.release()
    await holder
    expect(stdoutStr(done)).toBe('done\n')
    await ws.close()
  })

  it('reports the output of a job under the line that started it', async () => {
    const ws = makeWs()
    const input = heldInput()
    const a = ws.shell(
      '{ while [ ! -f /ram/go ]; do sleep 0.05; done; echo from-a; } & touch /ram/waiting; wait',
      { cwd: '/ram' },
    )
    while (!(await ws.vfs.exists('/ram/waiting'))) await new Promise((r) => setTimeout(r, 10))
    const b = ws.shell('read x; echo got:$x', { cwd: '/ram', stdin: input.stdin })
    await input.reading
    await ws.shell('touch /ram/go', { cwd: '/ram' })
    const outA = await a
    input.release()
    expect(stdoutStr(outA)).toBe('from-a\n')
    expect(stdoutStr(await b)).toBe('got:go\n')
    await ws.close()
  })

  it('lets a callback in it wait on its jobs', async () => {
    const ws = makeWs()
    ws.registerCli(
      'again',
      new CLI({
        spec: new CommandSpec({ name: 'again' }),
        handlers: {
          '': new CLIHandler({
            fn: async () => {
              const inner = await ws.shell('wait %1; echo $?')
              return [inner.stdout, new IOResult({ exitCode: inner.exitCode })]
            },
          }),
        },
      }),
    )
    const io = await ws.shell('sleep 0.1 & again', { cwd: '/ram' })
    expect(stdoutStr(io)).toBe('0\n')
    await ws.close()
  })

  it('hands what a job writes after its line ends to the next line', async () => {
    const ws = makeWs()
    await ws.shell(
      '{ while [ ! -f /ram/go ]; do sleep 0.01; done; echo late; touch /ram/done; } &',
      { cwd: '/ram' },
    )
    await ws.shell('touch /ram/go', { cwd: '/ram' })
    while (!(await ws.vfs.exists('/ram/done'))) await new Promise((r) => setTimeout(r, 10))
    const io = await ws.shell('echo next', { cwd: '/ram' })
    expect(stdoutStr(io)).toBe('late\nnext\n')
    await ws.close()
  })

  it("leaves a running line's output to it", async () => {
    const ws = makeWs()
    await ws.shell('{ sleep 0.05; echo late1; echo late2; touch /ram/done; } &')
    while (!(await ws.vfs.exists('/ram/done'))) await new Promise((r) => setTimeout(r, 10))
    const reader = new HeldConsole()
    const typed = ws.shell('echo typed', { sink: reader })
    await reader.reached
    const fast = await ws.shell('echo fast', { cwd: '/ram' })
    reader.release()
    await typed
    expect(stdoutStr(fast)).toBe('fast\n')
    expect(DEC.decode(await reader.snapshot(Channel.STDOUT))).toBe('late1\nlate2\ntyped\n')
    await ws.close()
  })

  it("hands its jobs' output on unheld when the caller aborts it", async () => {
    const ws = makeWs()
    await ws.shell(
      '{ sleep 0.05; echo w1; echo w2; touch /ram/j1; while [ ! -f /ram/go ]; do sleep 0.01; done; echo w3; touch /ram/j2; } &',
    )
    while (!(await ws.vfs.exists('/ram/j1'))) await new Promise((r) => setTimeout(r, 10))
    const own = new HeldConsole()
    const abort = new AbortController()
    const call = ws.shell('echo c', { cwd: '/ram', sink: own, signal: abort.signal })
    await own.reached
    await ws.vfs.write('/ram/go', '')
    while (!(await ws.vfs.exists('/ram/j2'))) await new Promise((r) => setTimeout(r, 10))
    const reader = new HeldConsole()
    const typed = ws.shell('echo typed', { sink: reader })
    await reader.reached
    abort.abort()
    await expect(call).rejects.toMatchObject({ name: 'AbortError' })
    reader.release()
    own.release()
    await typed
    expect(DEC.decode(await reader.snapshot(Channel.STDOUT))).toBe('w3\nw2\ntyped\n')
    await ws.close()
  })

  it('leaves the session status when the caller aborts it', async () => {
    const ws = makeWs()
    const sink = new StalledConsole()
    const abort = new AbortController()
    const call = ws.shell('echo $((', { cwd: '/ram', sink, signal: abort.signal })
    await sink.reached
    abort.abort()
    await expect(call).rejects.toThrow()
    expect(ws.sessionManager.get(ws.sessionManager.defaultId).lastExitCode).toBe(0)
    await ws.close()
  })

  it('leaves a running line its own status, and is the one of the session after it', async () => {
    const ws = makeWs()
    const session = ws.sessionManager.get(ws.sessionManager.defaultId)
    const input = heldInput()
    const typed = ws.shell('(exit 3); read x', { stdin: input.stdin })
    await input.reading
    await ws.shell('(exit 4)', { cwd: '/ram' })
    expect(session.lastExitCode).toBe(3)
    input.release()
    await typed
    await ws.shell('(exit 4)', { cwd: '/ram' })
    expect(session.lastExitCode).toBe(4)
    await ws.close()
  })

  it.each([
    ['whose output goes to a file', '{ read x; } > /ram/log', 'seq 5'],
    ['that is in a test', 'if read x; then :; fi', 'false; echo on'],
    [
      'that sets variables for a command',
      'MODE=prod TOKEN=secret read x',
      'echo "$MODE"; printenv TOKEN',
    ],
    ['that is in a function', 'f() { local x=prod; read y; }; f', 'echo "$x ${FUNCNAME[0]}"'],
    ['that has a file open', '{ read x; } 3> /ram/log', 'echo mine >&3'],
  ])('is the same beside a line %s', async (_where, typed, line) => {
    const commandLimits = { seq: new Limit({ maxLines: 2 }) }
    const ws = new Workspace({ '/ram/': new RAMVFS() }, { mode: MountMode.WRITE, commandLimits })
    await ws.shell('set -e; MODE=dev')
    const alone = await ws.shell(line, { cwd: '/ram' })
    const input = heldInput()
    const running = ws.shell(typed, { stdin: input.stdin })
    await input.reading
    const beside = await ws.shell(line, { cwd: '/ram' })
    input.release()
    await running
    expect(beside.stdoutText).toBe(alone.stdoutText)
    expect(beside.stderrText).toBe(alone.stderrText)
    expect(beside.exitCode).toBe(alone.exitCode)
    await ws.close()
  })

  it('may do what the session may now, though the line that its new profile stops has not ended', async () => {
    const ws = makeWs()
    await ws.shell('echo s > /ram/secret')
    const input = heldInput()
    const fn = async (): Promise<[null, IOResult]> => {
      await input.stdin[Symbol.asyncIterator]().next()
      return [null, new IOResult()]
    }
    const spec = new CommandSpec({ name: 'hold' })
    ws.registerCli('hold', new CLI({ spec, handlers: { '': new CLIHandler({ fn }) } }))
    const stopped = expect(ws.shell('hold')).rejects.toMatchObject({ name: 'AbortError' })
    await input.reading
    await ws.setSessionProfile(ws.defaultSessionId, { paths: { hide: ['/ram/secret'] } })
    const beside = await ws.shell('cat secret', { cwd: '/ram' })
    input.release()
    await stopped
    expect([beside.exitCode, beside.stdoutText]).toEqual([1, ''])
    await ws.close()
  })

  it('starts from what the host gives the session as a line of it runs', async () => {
    const ws = makeWs()
    const input = heldInput()
    const running = ws.shell('read x', { stdin: input.stdin })
    await input.reading
    ws.env = { MODE: 'given' }
    ws.cwd = '/ram'
    const beside = await ws.shell('pwd; echo $MODE', { env: {} })
    input.release()
    await running
    expect(beside.stdoutText).toBe('/ram\ngiven\n')
    await ws.close()
  })

  it('saves nothing of what a running line sets for its command', async () => {
    const store = new RAMNamespaceStore()
    const ws = new Workspace(
      { '/ram/': new RAMVFS() },
      { mode: MountMode.WRITE, sessionStore: store },
    )
    const saved = async () => JSON.stringify([...(await store.load()).values()])
    await ws.shell('KEPT=yes')
    const input = heldInput()
    const running = ws.shell('SHARED=now; TOKEN=secret read x', { stdin: input.stdin })
    await input.reading
    await ws.shell('true', { cwd: '/ram' })
    expect(await saved()).toContain('KEPT')
    expect(await saved()).not.toContain('secret')
    input.release()
    await running
    expect(await saved()).toContain('SHARED')
    expect(await saved()).not.toContain('secret')
    await ws.close()
  })

  it("runs none of the session's traps, and leaves it its `$$`", async () => {
    const ws = makeWs()
    await ws.shell("trap 'echo bye' EXIT; trap 'echo term' TERM")
    const pid = stdoutStr(await ws.shell('echo $$'))
    const input = heldInput()
    const beside = ws.shell('read x; kill -TERM $BASHPID; exit 0', {
      cwd: '/ram',
      stdin: input.stdin,
    })
    await input.reading
    expect(stdoutStr(await ws.shell('echo $$'))).toBe(pid)
    input.release()
    expect(stdoutStr(await beside)).toBe('')
    expect(stdoutStr(await ws.shell('echo $$'))).toBe(pid)
    expect(stdoutStr(await ws.shell('exit 0'))).toBe('bye\n')
    await ws.close()
  })
})

describe('execute({ signal }): concurrent lines on one session', () => {
  // One session runs one line at a time (#1144): B waits for A, so A's
  // abort restores the `$?` it found before B ever stamps its own, and
  // the shell ends on B's status, never on a resurrected older one.
  it('a queued line runs after the aborted one and keeps its status', async () => {
    const ws = makeWs()
    await ws.shell('true')

    const ac = new AbortController()
    const blocked = ws.shell('sleep 5', { signal: ac.signal })
    const settled = blocked.catch(() => undefined)
    // Let the blocked line reach its snapshot before the other queues.
    await new Promise((r) => setTimeout(r, 50))

    const queued = ws.shell('false')

    ac.abort()
    await settled
    await queued

    expect(stdoutStr(await ws.shell('echo $?')).trim()).toBe('1')
  })

  it('releases a caller that aborts while queued and never runs its line', async () => {
    const ws = makeWs()
    const ac = new AbortController()
    const blocked = ws.shell('sleep 5', { signal: ac.signal })
    const settled = blocked.catch(() => undefined)
    await new Promise((r) => setTimeout(r, 50))

    const t0 = Date.now()
    await expect(
      ws.shell('echo ran > /ram/mark', { signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - t0).toBeLessThan(1000)

    ac.abort()
    await settled
    expect(stdoutStr(await ws.shell('ls /ram')).includes('mark')).toBe(false)
  })
})

describe('execute({ signal }): mid-flight cancellation', () => {
  it('rejects with AbortError when signal is pre-aborted (regression guard)', async () => {
    const ws = makeWs()
    const ac = new AbortController()
    ac.abort()
    await expect(ws.shell('echo hi', { signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    await ws.close()
  })

  it('aborts a sleeping command within ~timeout window', async () => {
    const ws = makeWs()
    const t0 = Date.now()
    await expect(ws.shell('sleep 5', { signal: AbortSignal.timeout(100) })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(Date.now() - t0).toBeLessThan(1000)
    await ws.close()
  })

  it('aborts inside a for loop within one iteration', async () => {
    const ws = makeWs()
    const t0 = Date.now()
    const ac = new AbortController()
    setTimeout(() => {
      ac.abort()
    }, 100)
    await expect(
      ws.shell('for i in 1 2 3 4 5 6 7 8 9 10; do sleep 1; done', {
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - t0).toBeLessThan(1500)
    await ws.close()
  })

  it('aborts between LIST stages', async () => {
    const ws = makeWs()
    const t0 = Date.now()
    const ac = new AbortController()
    setTimeout(() => {
      ac.abort()
    }, 100)
    await expect(
      ws.shell('sleep 1 && sleep 1 && sleep 1 && echo done', {
        signal: ac.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - t0).toBeLessThan(2000)
    await ws.close()
  })

  it('aborts inside a while loop', async () => {
    const ws = makeWs()
    const t0 = Date.now()
    const ac = new AbortController()
    setTimeout(() => {
      ac.abort()
    }, 100)
    await expect(
      ws.shell('while true; do sleep 1; done', { signal: ac.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - t0).toBeLessThan(1500)
    await ws.close()
  })

  it('aborts mid-pipeline', async () => {
    const ws = makeWs()
    const t0 = Date.now()
    const ac = new AbortController()
    setTimeout(() => {
      ac.abort()
    }, 100)
    await expect(
      ws.shell('sleep 1 | sleep 1 | sleep 1', { signal: ac.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(Date.now() - t0).toBeLessThan(1500)
    await ws.close()
  })

  it('aborts inside a command substitution', async () => {
    const ws = makeWs()
    const ac = new AbortController()
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    let exited = false
    const originalSleep = abort.sleep
    const spy = vi.spyOn(abort, 'sleep').mockImplementation(async (ms, signal) => {
      entered()
      try {
        await originalSleep(ms, signal)
      } finally {
        exited = true
      }
    })
    try {
      const pending = ws.shell('echo "$(sleep 3600)"', { signal: ac.signal })
      const settled = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      // Synchronize on the inner command, not parsing/runner wall time.
      await started
      ac.abort()
      await settled
      expect(exited).toBe(true)
    } finally {
      ac.abort()
      spy.mockRestore()
      await ws.close()
    }
  }, 10_000)

  it('aborts on manual AbortController.abort() during sleep', async () => {
    const ws = makeWs()
    const t0 = Date.now()
    const ac = new AbortController()
    setTimeout(() => {
      ac.abort()
    }, 100)
    await expect(ws.shell('sleep 5', { signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(Date.now() - t0).toBeLessThan(1000)
    await ws.close()
  })

  it('aborts inside a shell-syntax subshell (sleep 5)', async () => {
    const ws = makeWs()
    const t0 = Date.now()
    await expect(ws.shell('(sleep 5)', { signal: AbortSignal.timeout(100) })).rejects.toMatchObject(
      { name: 'AbortError' },
    )
    expect(Date.now() - t0).toBeLessThan(1000)
    await ws.close()
  })

  it('aborts inside a user-defined function body', async () => {
    const ws = makeWs()
    await ws.shell('loopy() { while true; do sleep 1; done; }')
    const t0 = Date.now()
    await expect(ws.shell('loopy', { signal: AbortSignal.timeout(100) })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(Date.now() - t0).toBeLessThan(1500)
    await ws.close()
  })

  it('workspace remains usable after an aborted command', async () => {
    const ws = makeWs()
    await expect(ws.shell('sleep 5', { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
      name: 'AbortError',
    })
    const r = await ws.shell('echo recovered')
    expect(r.exitCode).toBe(0)
    expect(stdoutStr(r).trim()).toBe('recovered')
    await ws.close()
  })

  it('does not pollute session.lastExitCode on abort', async () => {
    const ws = makeWs()
    await ws.shell('true')
    expect(ws.sessionManager.get(ws.sessionManager.defaultId).lastExitCode).toBe(0)
    await expect(ws.shell('sleep 5', { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(ws.sessionManager.get(ws.sessionManager.defaultId).lastExitCode).toBe(0)
    const results = (await ws.observer.events()).filter((e) => e.type === 'result')
    expect(results.at(-1)?.exit_code).toBe(130)
    await ws.close()
  })

  it('undoes a status stamped by a statement before the abort', async () => {
    const ws = makeWs()
    await ws.shell('false')
    await expect(
      ws.shell('true; sleep 5', { signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(ws.sessionManager.get(ws.sessionManager.defaultId).lastExitCode).toBe(1)
    await ws.close()
  })

  it('refuses the status of a statement that settles after the release', async () => {
    // The leaf returns at once with a lazy stream that ignores the signal
    // and yields past the grace, so the drain settles on a shell the
    // caller was already released from.
    const ws = makeWs()
    const late = new Command({
      name: 'latecmd',
      spec: new CommandSpec({
        arguments: [new Argument('paths', { metavar: '', type: 'path', nargs: '*' })],
      }),
      vfs: VFSName.RAM,
      fn: () => [
        (async function* () {
          await new Promise((resolve) => setTimeout(resolve, 450))
          yield ENC.encode('late\n')
        })(),
        new IOResult(),
      ],
    })
    ws.registry.mountForPrefix('/ram').register(late)
    await ws.shell('false')
    const session = ws.sessionManager.get(ws.sessionManager.defaultId)
    await expect(
      ws.shell('latecmd /ram/x', { signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(session.lastExitCode).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(session.lastExitCode).toBe(1)
    await ws.close()
  })

  it('releases the caller when the session store stalls before the line runs', async () => {
    class Stalled extends RAMNamespaceStore {
      override load(): Promise<Map<string, RecordFields>> {
        return new Promise<never>(() => undefined)
      }
    }
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, sessionStore: new Stalled() },
    )
    await expect(ws.shell('echo hi', { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
      name: 'AbortError',
    })
    // A line is recorded once it has been parsed; one that never got past
    // the loading of workspace state leaves no history entry, as in Python.
    expect(await ws.observer.commandEvents()).toEqual([])
  })

  it('restores the status when a stalled flush outlives the grace', async () => {
    // The line stamped its status and then its flush never settles: the
    // caller is released after the grace, and `$?` is what the line found.
    class Stalled extends RAMNamespaceStore {
      stall = false
      override casSet(
        sessionId: string,
        fields: RecordFields,
        expectedGeneration: number,
      ): Promise<boolean> {
        if (this.stall) return new Promise<never>(() => undefined)
        return super.casSet(sessionId, fields, expectedGeneration)
      }
    }
    const store = new Stalled()
    const ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.EXEC, sessionStore: store })
    // The first line persists the fresh session; after it, status is not
    // a durable field, so only the env write below has a flush to stall.
    await ws.shell('false')
    store.stall = true
    const session = ws.sessionManager.get(ws.sessionManager.defaultId)
    await expect(
      ws.shell('export MARK=1', { signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(session.lastExitCode).toBe(1)
  })

  it('answers an abort that lands on the session flush with the abort', async () => {
    // The line finished; the flush of its status is what the abort lands
    // on, and it settles inside the grace. The answer is still the abort,
    // and `$?` is what the line found.
    class Slow extends RAMNamespaceStore {
      override async casSet(
        sessionId: string,
        fields: RecordFields,
        expectedGeneration: number,
      ): Promise<boolean> {
        await new Promise((resolve) => setTimeout(resolve, 120))
        return super.casSet(sessionId, fields, expectedGeneration)
      }
    }
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, sessionStore: new Slow() },
    )
    await ws.shell('false')
    // An env write is durable, so this line has a flush to land on.
    await expect(
      ws.shell('export MARK=1', { signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(ws.sessionManager.get(ws.sessionManager.defaultId).lastExitCode).toBe(1)
    await ws.close()
  })

  it('releases the caller when the history store stalls after a whole-line runtime', async () => {
    class Answers extends Runtime implements LineExecutorMixin {
      readonly name = 'answers'
      readonly [LINE_EXECUTOR] = true as const
      constructor() {
        super({ captures: ['anscmd'] })
      }
      async runLine(
        _e: unknown,
        _p: unknown,
        _t: unknown,
        _ctx: unknown,
        output: OutputFn,
      ): Promise<RunResult> {
        await output(ENC.encode('ok\n'))
        return { exitCode: 0 }
      }
    }
    class Stalled extends RAMObserverStore {
      override append(): Promise<never> {
        return new Promise<never>(() => undefined)
      }
    }
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [new Answers()],
        observe: new Stalled(),
      },
    )
    // The runtime answered; the record of the line is what stalls.
    await expect(ws.shell('anscmd now', { signal: AbortSignal.timeout(50) })).rejects.toMatchObject(
      { name: 'AbortError' },
    )
  })

  it('keeps the abort of one line out of another on the same session', async () => {
    // The status write reads the signal of the line that produced the
    // statement, so an aborted sibling cannot make this line throw or
    // stop early.
    const ws = makeWs()
    const kept = ws.shell('sleep 0.4; echo kept')
    await expect(ws.shell('sleep 5', { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
      name: 'AbortError',
    })
    const result = await kept
    expect(result.exitCode).toBe(0)
    expect(stdoutStr(result).trim()).toBe('kept')
    await ws.close()
  })

  it('starts no further op after the release of a namespace-routed line', async () => {
    // `rm l1 l2` on two links: the first unlink is held at the dispatcher
    // past the grace, so the caller is released. The held unlink then
    // completes and the handler resumes; the second operand must not
    // reach the dispatcher. Python's cancelled task never gets there.
    const ram = new RAMVFS()
    const seen: string[] = []
    const held: { armed: boolean; release: () => void } = { armed: false, release: () => undefined }
    const first = new Promise<void>((resolve) => {
      held.release = resolve
    })
    const ws = new Workspace({ '/ram/': ram }, { mode: MountMode.WRITE })
    dispatched(ws, async (name, path) => {
      if (!held.armed || name !== 'unlink') return
      seen.push(path.virtual)
      if (seen.length === 1) await first
    })
    await ws.shell('echo a > /ram/a; echo b > /ram/b; ln -s /ram/a /ram/l1; ln -s /ram/b /ram/l2')
    held.armed = true
    const controller = new AbortController()
    const run = ws.shell('rm /ram/l1 /ram/l2', { signal: controller.signal })
    while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
    held.release()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(seen).toEqual(['/ram/l1'])
    expect(stdoutStr(await ws.shell('readlink /ram/l2'))).toBe('/ram/b\n')
    await ws.close()
  })

  it('starts no further backend write after the release of a mount command', async () => {
    // The same shape for a generic-bound command: `rm a b` on two files,
    // the first unlink held at the dispatcher past the grace.
    // The handler resumes after the release; the second file must keep
    // its bytes.
    const ram = new RAMVFS()
    const seen: string[] = []
    const held: { armed: boolean; release: () => void } = { armed: false, release: () => undefined }
    const first = new Promise<void>((resolve) => {
      held.release = resolve
    })
    const ws = new Workspace({ '/ram/': ram }, { mode: MountMode.WRITE })
    dispatched(ws, async (name, path) => {
      if (!held.armed || name !== 'unlink') return
      seen.push(path.virtual)
      if (seen.length === 1) await first
    })
    await ws.shell('echo a > /ram/a; echo b > /ram/b')
    held.armed = true
    const controller = new AbortController()
    const run = ws.shell('rm /ram/a /ram/b', { signal: controller.signal })
    while (seen.length === 0) await new Promise((resolve) => setTimeout(resolve, 5))
    controller.abort()
    await expect(run).rejects.toMatchObject({ name: 'AbortError' })
    held.release()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(seen).toEqual(['/ram/a'])
    expect(stdoutStr(await ws.shell('cat /ram/b'))).toBe('b\n')
    await ws.close()
  })

  it('aborts a whole-line runtime that never answers', async () => {
    class Hanging extends Runtime implements LineExecutorMixin {
      readonly name = 'hanging'
      readonly [LINE_EXECUTOR] = true as const
      constructor() {
        super({ captures: ['hangcmd'] })
      }
      runLine(): Promise<RunResult> {
        return new Promise<never>(() => undefined)
      }
    }
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new Hanging()] },
    )
    await expect(
      ws.shell('hangcmd now', { signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({
      name: 'AbortError',
    })
    await ws.close()
  })

  it('aborts while the file cache is being filled', async () => {
    const ws = makeWs()
    await ws.shell('false')
    const controller = new AbortController()
    const dispatcher = (ws as unknown as { dispatcher: { keepVersions: () => Promise<void> } })
      .dispatcher
    dispatcher.keepVersions = async () => {
      controller.abort()
      await new Promise<never>(() => undefined)
    }
    await expect(ws.shell('echo hi', { signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    })
    const results = (await ws.observer.events()).filter((e) => e.type === 'result')
    expect(results.at(-1)?.exit_code).toBe(130)
    expect(ws.sessionManager.get(ws.sessionManager.defaultId).lastExitCode).toBe(1)
    await ws.close()
  })
})

describe('execute(): agent harness pattern', () => {
  async function toolCall(
    ws: Workspace,
    cmd: string,
    cwd: string,
    env: Record<string, string>,
    timeoutMs: number,
  ): Promise<ExecuteResult> {
    return ws.shell(cmd, { cwd, env, signal: AbortSignal.timeout(timeoutMs) })
  }

  it('parallel toolCalls with their own cwd+env+timeout all succeed', async () => {
    const ws = makeWs()
    const [a, b] = await Promise.all([
      toolCall(ws, 'pwd; printenv DEBUG', '/ram/subdir', { DEBUG: 'one' }, 5000),
      toolCall(ws, 'pwd; printenv DEBUG', '/ram', { DEBUG: 'two' }, 5000),
    ])
    expect(stdoutStr(a)).toContain('/ram/subdir')
    expect(stdoutStr(a)).toContain('one')
    expect(stdoutStr(b)).toContain('/ram')
    expect(stdoutStr(b)).toContain('two')
    expect(ws.cwd).not.toBe('/ram/subdir')
    expect(ws.env.DEBUG).toBeUndefined()
    await ws.close()
  })

  it('one parallel toolCall aborts on its own timeout while siblings continue', async () => {
    const ws = makeWs()
    const settled = await Promise.allSettled([
      toolCall(ws, 'sleep 5', '/ram/subdir', { DEBUG: 'one' }, 100),
      toolCall(ws, 'echo ok', '/ram', { DEBUG: 'two' }, 5000),
    ])
    expect(settled[0].status).toBe('rejected')
    if (settled[0].status === 'rejected') {
      expect(settled[0].reason).toMatchObject({ name: 'AbortError' })
    }
    expect(settled[1].status).toBe('fulfilled')
    if (settled[1].status === 'fulfilled') {
      expect(stdoutStr(settled[1].value).trim()).toBe('ok')
    }
    await ws.close()
  })
})

describe('execute({ sink }): streaming output to a console', () => {
  it('streams the output to the console and returns empty stdout', async () => {
    const ws = makeWs()
    const console_ = new JobConsole()
    const result = await ws.shell('echo hello', { sink: console_ })
    // The bytes went to the console, so the result carries only the code.
    expect(result.exitCode).toBe(0)
    expect(stdoutStr(result)).toBe('')
    const streamed = DEC.decode(await console_.snapshot(Channel.STDOUT))
    expect(streamed.trim()).toBe('hello')
    await ws.close()
  })

  it('emits each statement of a compound line as its own chunk', async () => {
    // Each statement the host runs lands as it ends. A line the shell runs
    // whole (quick statements, none waiting on anything) lands at once.
    const ws = makeWs()
    const console_ = new JobConsole()
    await ws.shell('echo a >&1; echo b >&1; echo c >&1', { sink: console_ })
    const [chunks] = await console_.readFrom(0)
    const stdout = chunks.filter((c) => c.channel === Channel.STDOUT)
    expect(stdout.length).toBe(3)
    expect(stdout.map((c) => DEC.decode(c.data).trim())).toEqual(['a', 'b', 'c'])
    await ws.close()
  })

  it('routes stderr to the console on its own channel', async () => {
    const ws = makeWs()
    const console_ = new JobConsole()
    const result = await ws.shell('echo oops >&2', { sink: console_ })
    expect(result.exitCode).toBe(0)
    expect(DEC.decode(await console_.snapshot(Channel.STDERR)).trim()).toBe('oops')
    await ws.close()
  })

  it('sends a syntax error to the console, not the result', async () => {
    const ws = makeWs()
    const console_ = new JobConsole()
    // The syntax gate answers before the walk that emits, so this is
    // output the console would never see without the drain.
    const result = await ws.shell('case x', { sink: console_ })
    expect(result.exitCode).toBe(2)
    expect(stdoutStr(result)).toBe('')
    expect(DEC.decode(result.stderr)).toBe('')
    expect(DEC.decode(await console_.snapshot(Channel.STDERR))).toContain('syntax error')
    await ws.close()
  })

  it('releases the caller when the sink store stalls on a buffered result', async () => {
    class Stalled extends RAMConsoleStore {
      override append(): Promise<never> {
        return new Promise<never>(() => undefined)
      }
    }
    const ws = makeWs()
    const console_ = new JobConsole(new Stalled())
    // The syntax gate answers with bytes in hand, so the only await left
    // after the tree is the drain into the store.
    await expect(
      ws.shell('case x', { sink: console_, signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await ws.close()
  })

  it('answers an abort that lands on the sink drain with the abort', async () => {
    class Slow extends RAMConsoleStore {
      override async append(channel: Channel, data: Uint8Array): Promise<ConsoleChunk> {
        await new Promise((resolve) => setTimeout(resolve, 120))
        return super.append(channel, data)
      }
    }
    const ws = makeWs()
    await ws.shell('false')
    // The syntax gate stamps 2 and answers with bytes in hand; the abort
    // lands on their drain, which settles inside the grace.
    await expect(
      ws.shell('case x', { sink: new JobConsole(new Slow()), signal: AbortSignal.timeout(50) }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(ws.sessionManager.get(ws.sessionManager.defaultId).lastExitCode).toBe(1)
    await ws.close()
  })

  it("sends a failed command's stderr to the console", async () => {
    const ws = makeWs()
    const console_ = new JobConsole()
    const result = await ws.shell('cat /ram/missing.txt', { sink: console_ })
    expect(result.exitCode).not.toBe(0)
    expect(DEC.decode(result.stderr)).toBe('')
    expect(DEC.decode(await console_.snapshot(Channel.STDERR))).toContain('missing.txt')
    await ws.close()
  })
})

it.each([
  ['f() {\n printf \'%s\\n\' "$LINENO"\n}\n', '2\n'],
  ["f() { cat <<E\n$(printf 'é😀')\nE\n}\n", 'é😀\n'],
  ["f() { cat <<'E'\n$LINENO\nE\n}\n", '$LINENO\n'],
])('runs a function after defining program release %s', async (definition, expected) => {
  const ws = makeWs()
  try {
    expect((await ws.shell(definition)).exitCode).toBe(0)
    const result = await ws.shell('f')
    expect(result.exitCode).toBe(0)
    expect(stdoutStr(result)).toBe(expected)
  } finally {
    await ws.close()
  }
})

it('uses original source for LINENO after a continuation', async () => {
  const ws = makeWs()
  try {
    const result = await ws.shell('echo é\\\n😀\nprintf \'%s\\n\' "$LINENO"')
    expect(result.exitCode).toBe(0)
    expect(stdoutStr(result)).toBe('é😀\n3\n')
  } finally {
    await ws.close()
  }
})
