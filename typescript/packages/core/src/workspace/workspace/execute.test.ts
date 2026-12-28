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
import { CLIHandler } from '../../commands/cli/types.ts'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { CLI, type CLIVerbFn } from '../../commands/cli/types.ts'
import { Command } from '../../commands/config.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { IOResult } from '../../io/types.ts'
import * as scheduling from '../../io/yield_budget.ts'
import { currentProcessId } from '../../context/session_context.ts'
import { LineHandle } from '../../execution/line/handle.ts'
import { LineId } from '../../execution/types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Limit, MountMode, VFSName } from '../../types.ts'
import {
  Outcome,
  type Action,
  type CommandContext,
  type ExecuteResultContext,
  type Policy,
} from '../../policy/index.ts'
import {
  cachingRamWorkspace,
  captureMarks,
  type Mark,
  stderrStr,
  stdoutStr,
} from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { ABORT_JOIN_MS, sleep } from '../../utils/abort.ts'
import { concat } from '../../utils/bytes.ts'
import { Workspace } from './workspace.ts'
import { captureLogs, onLog } from '../../test-utils.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

const PROBE_SPEC = new CommandSpec({})

const open: Workspace[] = []

it('logs an unexpected execution failure and keeps the shell result', async () => {
  const error = new TypeError('broken routing invariant')
  const debug = vi.fn()
  const stopLog = onLog('mirage.workspace.workspace.failure', 'debug', debug)
  const ws = new Workspace(
    { '/ram': new RAMVFS() },
    {
      routePolicy: () => {
        throw error
      },
    },
  )
  open.push(ws)
  const result = await ws.shell('echo ok')
  expect(result.exitCode).toBe(1)
  expect(result.stderrText).toBe('broken routing invariant\n')
  expect(result.stdoutText).toBe('')
  expect(debug).toHaveBeenCalledWith(`workspace execution failed: ${String(error.stack)}`)
  expect(String(error.stack)).toContain('broken routing invariant\n    at ')
  expect(ws.getSession(ws.defaultSessionId).lastExitCode).toBe(1)
  stopLog()
})

it('links a pipeline CLI and operation history to the admitted execution', async () => {
  const ws = makeWs()
  const seen: (string | null)[] = []
  ws.registerCli(
    'probe',
    new CLI({
      spec: new CommandSpec({ name: 'probe' }),
      handlers: {
        '': new CLIHandler({
          fn: () => {
            seen.push(currentProcessId()?.toString() ?? null)
            return [ENC.encode('tracked\n'), new IOResult()]
          },
        }),
      },
    }),
  )
  const result = await ws.shell('probe | cat > /ram/tracked; cat /ram/tracked', {
    lineHandle: new LineHandle(new LineId('line-request'), 'default', 'probe'),
  })
  expect(result.stdoutText).toBe('tracked\n')
  expect(seen[0]).not.toBeNull()
  expect(seen[0]).not.toBe('line-request')
  const events = await ws.observer.events()
  expect([events[0]?.type, events[0]?.id]).toEqual(['command', 'line-request'])
  expect(events.slice(1).some((event) => event.type === 'vfs')).toBe(true)
  expect(events.slice(1).every((event) => event.parent === 'line-request')).toBe(true)
})

function makeWs(): Workspace {
  const r = new RAMVFS()
  r.store.dirs.add('/')
  r.store.dirs.add('/subdir')
  r.store.dirs.add('/other')
  const ws = new Workspace({ '/ram/': r }, { mode: MountMode.WRITE })
  open.push(ws)
  return ws
}

function makeTwoMounts(): Workspace {
  const a = new RAMVFS()
  a.store.dirs.add('/')
  const b = new RAMVFS()
  b.store.dirs.add('/')
  b.store.files.set('/y.txt', ENC.encode('secret\n'))
  const ws = new Workspace({ '/a': a, '/b': b }, { mode: MountMode.WRITE })
  open.push(ws)
  return ws
}

afterEach(async () => {
  for (const ws of open.splice(0)) await ws.close()
})

// A nested eval ($(), eval, source, xargs) re-enters execute and must
// continue in the LIVE session the outer line runs in. An id cannot say
// that: it names a registered session, never the ephemeral per-call
// fork, so these pin the cases only the ambient session context can
// answer.
describe('nested evals run in the live ambient session', () => {
  it('cmdsub reads the per-call fork cwd', async () => {
    const ws = makeWs()
    const io = await ws.shell('echo $(pwd)', { cwd: '/ram/subdir' })
    expect(stdoutStr(io).trim()).toBe('/ram/subdir')
  })

  it('eval moves the fork, not the default session', async () => {
    const ws = makeWs()
    const before = ws.getSession(ws.defaultSessionId).cwd
    const io = await ws.shell("eval 'cd /ram/other'; pwd", { cwd: '/ram/subdir' })
    expect(stdoutStr(io).trim()).toBe('/ram/other')
    expect(ws.getSession(ws.defaultSessionId).cwd).toBe(before)
  })

  it('cmdsub cd stays in the fork', async () => {
    const ws = makeWs()
    const before = ws.getSession(ws.defaultSessionId).cwd
    await ws.shell('echo $(cd /ram/other)', { env: { FOO: 'bar' } })
    expect(ws.getSession(ws.defaultSessionId).cwd).toBe(before)
  })

  it('cmdsub reads the named session cwd', async () => {
    const ws = makeWs()
    ws.createSession('agent')
    await ws.shell('cd /ram/subdir', { sessionId: 'agent' })
    const io = await ws.shell('echo $(pwd)', { sessionId: 'agent' })
    expect(stdoutStr(io).trim()).toBe('/ram/subdir')
  })

  it("cmdsub keeps the named session's hides", async () => {
    // A nested eval runs under the same session, so what the profile hides
    // is as absent inside `$()` as outside it.
    const ws = makeTwoMounts()
    ws.createSession('agent', { profile: { paths: { hide: ['/b'] } } })
    const io = await ws.shell('echo $(cat /b/y.txt)', { sessionId: 'agent' })
    expect(stdoutStr(io)).not.toContain('secret')
  })

  it('cmdsub cd is isolated from the live session', async () => {
    const ws = makeWs()
    const before = ws.getSession(ws.defaultSessionId).cwd
    const io = await ws.shell('echo $(cd /ram/subdir; pwd)')
    expect(stdoutStr(io)).toBe('/ram/subdir\n')
    expect(ws.getSession(ws.defaultSessionId).cwd).toBe(before)
  })
})

// A background job forks the session, so it is the one mid-line point
// where the ambient session must be rebound: without that, a nested
// eval inside `... &` resolves the OUTER live session (the fork keeps
// its parent's id) and escapes the job's isolation.
describe('nested evals inside background jobs run in the job fork', () => {
  it('bg job cmdsub reads the job fork', async () => {
    const ws = makeWs()
    const io = await ws.shell('cd /ram/other && echo $(pwd) & wait %1')
    expect(stdoutStr(io).trim()).toBe('/ram/other')
  })

  it('bg job cmdsub cd stays in the job fork', async () => {
    const ws = makeWs()
    const before = ws.getSession(ws.defaultSessionId).cwd
    await ws.shell('echo $(cd /ram/other) & wait %1')
    expect(ws.getSession(ws.defaultSessionId).cwd).toBe(before)
  })
})

// $() must run its whole body: bash substitutes the output of the full
// statement list, not of the first simple command it contains.
describe('command substitution runs its whole body', () => {
  it('runs every statement', async () => {
    const ws = makeWs()
    const io = await ws.shell('echo $(echo a; echo b)')
    expect(stdoutStr(io).trim()).toBe('a b')
  })

  it('runs control flow', async () => {
    const ws = makeWs()
    const io = await ws.shell('echo $(if true; then echo yes; fi)')
    expect(stdoutStr(io).trim()).toBe('yes')
  })

  it('runs assignments', async () => {
    const ws = makeWs()
    const io = await ws.shell('echo $(X=5; echo $X)')
    expect(stdoutStr(io).trim()).toBe('5')
  })

  it('runs declarations', async () => {
    const ws = makeWs()
    const io = await ws.shell('echo $(export Y=7; echo $Y)')
    expect(stdoutStr(io).trim()).toBe('7')
  })
})

// The ambient session belongs to the workspace that published it. A
// callback fired mid-line reaching a SECOND workspace must not adopt
// it: that workspace's own session owns its cwd, env and mount grants,
// and an unrestricted session must never stand in for a restricted one.
describe('the ambient session is scoped to its workspace', () => {
  it('another workspace resolves its own session', async () => {
    const wsA = makeWs()
    const wsB = makeTwoMounts()
    const seen: string[] = []
    const rc = new Command({
      name: 'crossprobe',
      spec: PROBE_SPEC,
      vfs: VFSName.RAM,
      fn: async () => {
        const io = await wsB.shell('pwd')
        seen.push(stdoutStr(io).trim())
        return [new Uint8Array(), new IOResult()]
      },
    })
    wsA.registry.mountForPrefix('/ram/').register(rc)
    await wsA.shell('crossprobe', { cwd: '/ram/subdir' })
    expect(seen).toEqual(['/'])
  })

  it('the policy reads the ambient session cwd', async () => {
    // The policy decides about the line the session actually runs, so
    // it reads the resolved session's cwd, not the registered
    // session's: a re-entrant line runs in the live ambient fork.
    const seen: string[] = []
    const r = new RAMVFS()
    r.store.dirs.add('/')
    r.store.dirs.add('/subdir')
    const ws = new Workspace(
      { '/ram/': r },
      {
        mode: MountMode.WRITE,
        routePolicy: (ctx) => {
          seen.push(ctx.session?.cwd() ?? '')
          return null
        },
      },
    )
    open.push(ws)
    const rc = new Command({
      name: 'policyprobe',
      spec: PROBE_SPEC,
      vfs: VFSName.RAM,
      fn: async () => {
        await ws.shell('pwd')
        return [new Uint8Array(), new IOResult()]
      },
    })
    ws.registry.mountForPrefix('/ram/').register(rc)
    await ws.shell('policyprobe', { cwd: '/ram/subdir' })
    expect(seen).toEqual(['/ram/subdir', '/ram/subdir'])
  })
})

class DenySecret implements Policy {
  preCommand(ctx: CommandContext): Action | null {
    if (ctx.command === 'echo' && ctx.argv.includes('secret')) {
      return { kind: 'deny', reason: 'secrets stay put' }
    }
    return null
  }
}

function policedWs(): Workspace {
  const r = new RAMVFS()
  r.store.dirs.add('/')
  const ws = new Workspace({ '/ram/': r }, { mode: MountMode.WRITE, policies: [new DenySecret()] })
  open.push(ws)
  return ws
}

// A nested line ($(), eval, `command NAME`) re-enters execute and comes
// back as an ExecuteResult; the refusal it earned has to survive the
// trip back into the IOResult the tree reads, or the outer line says
// `Permission denied` beside a null record.
describe('a nested line carries its refusal out', () => {
  it('command NAME keeps the record the inner line earned', async () => {
    const ws = policedWs()
    const io = await ws.shell('V=secret; command echo "$V"')
    expect(io.exitCode).toBe(126)
    expect(stderrStr(io)).toBe('echo: Permission denied\n')
    expect(io.decision?.reason).toBe('secrets stay put')
  })

  it('eval keeps it too', async () => {
    const ws = policedWs()
    const io = await ws.shell('V=secret; eval "echo $V"')
    expect(io.exitCode).toBe(126)
    expect(io.decision?.reason).toBe('secrets stay put')
  })

  // A substitution keeps only the inner stdout, so its record has to
  // reach the line through the entry point every nested line re-enters by.
  it('a substitution keeps the record the inner line earned', async () => {
    const ws = policedWs()
    const io = await ws.shell('V=secret; X=$(echo "$V")')
    expect(io.exitCode).toBe(126)
    expect(io.decision?.reason).toBe('secrets stay put')
  })

  it('an unrefused outer command still reports the inner record', async () => {
    const ws = policedWs()
    const io = await ws.shell('V=secret; echo "[$(echo "$V")]"')
    expect(io.exitCode).toBe(0)
    expect(stdoutStr(io)).toBe('[]\n')
    expect(io.decision?.reason).toBe('secrets stay put')
  })
})

// `!` negates the status, so a refused command reads as success (bash
// does the same for a command it may not run); the record of what was
// refused still has to ride the result.
describe('a negated command keeps its refusal', () => {
  it('for one command', async () => {
    const ws = policedWs()
    const io = await ws.shell('V=secret; ! echo "$V"')
    expect(io.exitCode).toBe(0)
    expect(stderrStr(io)).toBe('echo: Permission denied\n')
    expect(io.decision?.reason).toBe('secrets stay put')
  })

  it('for a pipeline', async () => {
    const ws = policedWs()
    const io = await ws.shell('V=secret; ! true | echo "$V"')
    expect(io.exitCode).toBe(0)
    expect(io.decision?.reason).toBe('secrets stay put')
  })
})

// One session is one shell: two top-level lines on it run one at a
// time, so a loop never reads the variable another line's loop set
// (#1144). A nested line is the same shell continuing and runs inline.
describe('same-session lines run one at a time', () => {
  const loopA = 'for f in A1 A2 A3; do sleep 0.01; echo "A:$f"; done'
  const loopB = 'for f in B1 B2 B3; do sleep 0.01; echo "B:$f"; done'

  it('two loops on the default session keep their own values', async () => {
    const ws = makeWs()
    const [a, b] = await Promise.all([ws.shell(loopA), ws.shell(loopB)])
    expect(stdoutStr(a)).toBe('A:A1\nA:A2\nA:A3\n')
    expect(stdoutStr(b)).toBe('B:B1\nB:B2\nB:B3\n')
  })

  it('two sessions each keep their own loop values', async () => {
    const ws = makeWs()
    ws.createSession('one')
    ws.createSession('two')
    const [a, b] = await Promise.all([
      ws.shell(loopA, { sessionId: 'one' }),
      ws.shell(loopB, { sessionId: 'two' }),
    ])
    expect(stdoutStr(a)).toBe('A:A1\nA:A2\nA:A3\n')
    expect(stdoutStr(b)).toBe('B:B1\nB:B2\nB:B3\n')
  })

  it('a line waits only for its own session to persist', async () => {
    const ws = makeWs()
    ws.createSession('slow')
    ws.createSession('fast')
    const store = ws.stateStore.sessions(ws.workspaceId)
    const casSet = store.casSet.bind(store)
    let stall!: () => void
    let release!: () => void
    const stalled = new Promise<void>((resolve) => {
      stall = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    vi.spyOn(store, 'casSet').mockImplementation(async (id, fields, expected) => {
      if (id === 'slow') {
        stall()
        await gate
      }
      return casSet(id, fields, expected)
    })
    const slow = ws.shell('X=1', { sessionId: 'slow' })
    try {
      await stalled
      expect(stdoutStr(await ws.shell('echo fast', { sessionId: 'fast' }))).toBe('fast\n')
    } finally {
      release()
      await slow
    }
  })

  it('nested lines keep running while the outer line holds the session', async () => {
    const ws = makeWs()
    await ws.shell('echo "echo deep" > /ram/f.sh')
    const io = await ws.shell('eval "source /ram/f.sh"; echo $(echo sub)')
    expect(stdoutStr(io)).toBe('deep\nsub\n')
  })

  it('a line saves its session once, at its end', async () => {
    const ws = makeWs()
    await ws.shell('x=0')
    const casSet = vi.spyOn(ws.stateStore.sessions(ws.workspaceId), 'casSet')
    await ws.shell("for i in 1 2 3; do x=$(echo $i); eval 'y=$x'; done")
    expect(casSet).toHaveBeenCalledTimes(1)
    expect(casSet.mock.calls[0]?.[1].env).toMatchObject({ x: '3', y: '3' })
  })

  it('a line that outlives its caller saves its session', async () => {
    const ws = makeWs()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const later: Promise<unknown>[] = []
    ws.registerCli(
      'spawn',
      new CLI({
        spec: new CommandSpec({ name: 'spawn' }),
        handlers: {
          '': new CLIHandler({
            fn: () => {
              later.push(gate.then(() => ws.shell('X=late', { record: false })))
              return null
            },
          }),
        },
      }),
    )
    await ws.shell('spawn')
    release()
    await later[0]
    const saved = await ws.stateStore.sessions(ws.workspaceId).load()
    expect(saved.get(ws.defaultSessionId)?.env).toMatchObject({ X: 'late' })
  })

  it('a task a substitution left runs in a subshell', async () => {
    const ws = makeWs()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const later: Promise<{ stdout: Uint8Array }>[] = []
    const handlers: Record<string, CLIVerbFn> = {
      spawn: () => {
        const line = 'echo "v=$V"; J=joined; echo "j=$J"; echo late & wait'
        later.push(gate.then(() => ws.shell(line, { record: false })))
        return null
      },
      await_late: async () => {
        release()
        return [(await later[0])?.stdout ?? new Uint8Array(), new IOResult()]
      },
    }
    for (const [name, fn] of Object.entries(handlers)) {
      ws.registerCli(
        name,
        new CLI({ spec: new CommandSpec({ name }), handlers: { '': new CLIHandler({ fn }) } }),
      )
    }
    ws.createSession('s')
    await ws.shell('V=outer', { sessionId: 's' })
    const io = await ws.shell('echo $(spawn); await_late; echo "J=$J"', { sessionId: 's' })
    expect(stdoutStr(io)).toBe('\nv=outer\nj=joined\nlate\nJ=\n')
  })

  it("a subshell task leaves the session jobs' output alone", async () => {
    const ws = makeWs()
    let release!: () => void
    let resume!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const hold = new Promise<void>((resolve) => {
      resume = resolve
    })
    const later: Promise<{ stdout: Uint8Array }>[] = []
    const handlers: Record<string, CLIVerbFn> = {
      spawn: () => {
        later.push(gate.then(() => ws.shell('release; sleep 0.2; echo cb', { record: false })))
        return null
      },
      held: async () => {
        await hold
        return null
      },
      release: () => {
        resume()
        return null
      },
    }
    for (const [name, fn] of Object.entries(handlers)) {
      ws.registerCli(
        name,
        new CLI({ spec: new CommandSpec({ name }), handlers: { '': new CLIHandler({ fn }) } }),
      )
    }
    await ws.shell('{ held; echo job; } &')
    await ws.shell('echo $(spawn)')
    release()
    expect(new TextDecoder().decode((await later[0])?.stdout)).toBe('cb\n')
    expect(stdoutStr(await ws.shell('echo next'))).toBe('job\nnext\n')
  })

  it('a host callback re-entering its own session runs inline', async () => {
    const ws = makeWs()
    ws.registerCli(
      'again',
      new CLI({
        spec: new CommandSpec({ name: 'again' }),
        handlers: {
          '': new CLIHandler({
            fn: async () => {
              const inner = await ws.shell('echo inner')
              return [inner.stdout, new IOResult({ exitCode: inner.exitCode })]
            },
          }),
        },
      }),
    )
    const io = await ws.shell('again')
    expect(stdoutStr(io)).toBe('inner\n')
  })

  it('a line queued behind a running one is refused once close starts', async () => {
    const ws = makeWs()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    ws.registerCli(
      'stall',
      new CLI({
        spec: new CommandSpec({ name: 'stall' }),
        handlers: {
          '': new CLIHandler({
            fn: async () => {
              await gate
              return null
            },
          }),
        },
      }),
    )
    const first = ws.shell('stall')
    const interrupted = expect(first).rejects.toMatchObject({ name: 'AbortError' })
    const queued = ws.shell('echo queued')
    const refused = expect(queued).rejects.toThrow('Workspace is closed')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const closing = ws.close()
    release()
    await interrupted
    await refused
    await closing
  })
})

describe('a nested line', () => {
  it('applies against only the writes since it began', async () => {
    // Neither the outer line's earlier write nor any read reaches the nested
    // apply: a concurrent sibling records into the same list, so a read token
    // there could label bytes it never described.
    const ws = cachingRamWorkspace()
    open.push(ws)
    // Seeded with no copy kept, so the first cat reads the backend.
    await ws.vfs.write('/r/f', new TextEncoder().encode('a\n'))
    await ws.cache.remove('/r/f')
    const captured = captureMarks(ws)
    const line = 'cat /r/f; echo b | tee /r/g; x=$(cat /r/f; echo c | tee /r/h)'
    expect((await ws.shell(line)).exitCode).toBe(0)
    const opPaths = (marks: Mark[] | undefined) => (marks ?? []).map(([op, path]) => [op, path])
    expect(opPaths(captured[0]?.[0])).toEqual([['write', '/r/h']])
    // The nested cat is served the entry the first one kept.
    expect(
      opPaths(captured[1]?.[0]).filter(([op, path]) => op === 'read' && path === '/r/f'),
    ).toHaveLength(1)
  })
})

it.each([':\n'.repeat(9000), '#'.repeat(9000)])(
  'cancels during script parsing and keeps the same session usable %#',
  async (padding) => {
    const ws = makeWs()
    const controller = new AbortController()
    await ws.vfs.write('/ram/script', ENC.encode('echo started > /ram/marker\n' + padding))
    let pause!: () => void
    let resume!: () => void
    const paused = new Promise<void>((resolve) => {
      pause = resolve
    })
    const resumed = new Promise<void>((resolve) => {
      resume = resolve
    })
    const step = vi.spyOn(scheduling, 'turn').mockImplementationOnce(() => {
      pause()
      return resumed
    })
    try {
      const running = ws.shell('sh /ram/script | tail -n 1', { signal: controller.signal })
      await paused
      const queued = ws.shell('echo next')
      controller.abort()
      resume()
      await expect(running).rejects.toMatchObject({ name: 'AbortError' })
      expect((await queued).stdoutText).toBe('next\n')
      expect(await ws.vfs.readdir('/ram')).not.toContain('/ram/marker')
    } finally {
      controller.abort()
      resume()
      step.mockRestore()
    }
  },
)

it('applies policy to the whole script after parse pauses', async () => {
  const ws = makeWs()
  ws.createSession('agent', {
    profile: SessionProfile({ commands: { rm: { decision: 'deny', reason: 'no' } } }),
  })
  const body = 'echo started > /ram/marker\n' + ':\n'.repeat(4300)
  await ws.vfs.write('/ram/script', ENC.encode(body + 'rm /ram/script\n'))
  const result = await ws.shell('sh /ram/script', { sessionId: 'agent' })
  expect(result.exitCode).toBe(126)
  const paths = await ws.vfs.readdir('/ram')
  expect(paths).toContain('/ram/script')
  expect(paths).not.toContain('/ram/marker')
})

type Answer = Action | null | ((ctx: ExecuteResultContext) => Promise<Action | null>)

/**
 * One that notes what it is asked about a line's output, and what the line
 * said on stderr, and gives `answer`, or what it resolves to when it is a
 * function.
 */
class Judge implements Policy {
  readonly asked: [string, number, string][] = []
  readonly said: string[] = []

  constructor(public answer: Answer = null) {}

  postExecute(ctx: ExecuteResultContext): Action | null | Promise<Action | null> {
    this.asked.push([ctx.line, ctx.exitCode, DEC.decode(ctx.output)])
    this.said.push(DEC.decode(ctx.stderr))
    return typeof this.answer === 'function' ? this.answer(ctx) : this.answer
  }
}

const DENY: Action = { kind: 'deny', reason: 'no' }

const holds = (ctx: ExecuteResultContext): Promise<Action | null> =>
  Promise.resolve(DEC.decode(concat([ctx.output, ctx.stderr])).includes('secret') ? DENY : null)
const broken = (): Promise<Action | null> => Promise.reject(new Error('broken policy'))
const never = (): Promise<Action | null> => new Promise(() => undefined)
const quotes = (ctx: ExecuteResultContext): Promise<Action | null> =>
  Promise.reject(new Error(DEC.decode(ctx.output)))
const handsBack = (ctx: ExecuteResultContext): Promise<Action | null> =>
  Promise.resolve(DEC.decode(ctx.output) as unknown as Action)
const RETURNED = 'postExecute of Judge returned string; legal kinds here: deny, ask, limit\n'

// What a line does that only its `@line` limit ends.
const ON_AND_ON = 'sleep 99'

/**
 * A workspace whose lines `policy` judges, for a test to run `line` in. The
 * `@line` limit is short where it is what ends that line, and otherwise longer
 * than a slow machine takes.
 */
function judgedWs(policy: Policy | null, line = ''): Workspace {
  const ws = new Workspace(
    { '/ram': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      policies: policy === null ? [] : [policy],
      maxMemory: 1 << 20,
      commandLimits: {
        '@line': new Limit({ timeoutSeconds: line.includes(ON_AND_ON) ? 1 : 10 }),
      },
    },
  )
  open.push(ws)
  return ws
}

async function answered(ws: Workspace, line: string): Promise<[number, string, string]> {
  const result = await ws.shell(line)
  return [result.exitCode, result.stdoutText, result.stderrText]
}

async function results(ws: Workspace): Promise<unknown[]> {
  return (await ws.history())
    .filter((e) => e.type === 'result')
    .map((e) => [e.exit_code, e.stdout ?? '', e.stderr ?? ''])
}

// A job that waits for the line to print, then acts on it.
const ONCE_PRINTED = 'until [ -e /ram/go ]; do sleep 0.01; done'

describe('a line that ends before its tree does', () => {
  // Each with its status and what the line says about it.
  it.each([
    ['echo secret; kill $$', 143, ''],
    ['echo secret; kill -9 $$', 137, ''],
    [`(${ONCE_PRINTED}; kill $$) & echo secret; : > /ram/go; sleep 9`, 143, ''],
    ['echo secret; sleep 99', 124, 'line: timed out after 1s\n'],
    ['echo secret; yes', 1, 'line: memory exhausted\n'],
  ])('is judged by its policies: %s', async (line, status, said) => {
    for (const answer of [null, DENY]) {
      const judge = new Judge(answer)
      const ws = judgedWs(judge, line)
      const got = await answered(ws, line)
      expect(judge.asked).toHaveLength(1)
      const [asked, heard, output] = judge.asked[0] ?? ['', 0, '']
      expect([asked, heard, judge.said]).toEqual([line, status, [said]])
      expect(output.startsWith('secret\n')).toBe(true)
      if (answer === null) {
        expect([got[0], got[2]]).toEqual([status, said])
        expect(got[1] === output).toBe(true)
      } else {
        const refused = [126, '', `${line.split(' ')[0] ?? ''}: Permission denied\n`]
        expect(got).toEqual(refused)
        expect(await results(ws)).toEqual([refused])
      }
      expect((await answered(ws, 'echo next'))[0]).toBe(answer === null ? 0 : 126)
      expect(judge.asked.slice(1)).toEqual([['echo next', 0, 'next\n']])
    }
  })

  it('names its command when it is one', async () => {
    const named: unknown[] = []
    const ws = judgedWs(
      new Judge((ctx) => {
        named.push([ctx.producer.command, ctx.producer.prefixes])
        return Promise.resolve(DENY)
      }),
      ON_AND_ON,
    )
    await ws.vfs.write('/ram/f', ENC.encode('secret\n'))
    await ws.shell('tail -f /ram/f')
    await ws.shell('cat /ram/f; kill $$')
    expect(named).toEqual([
      ['tail', ['/ram/']],
      ['', []],
    ])
  })

  it('streams only what its policies let through', async () => {
    const shown: unknown[] = []
    const line = 'echo secret; echo forbidden >&2; kill $$'
    for (const answer of [null, new Limit({ maxBytes: 4 }), DENY]) {
      const ws = judgedWs(new Judge(answer))
      const execution = await ws.shell(line, { stream: true })
      const data = { stdout: '', stderr: '' }
      for await (const event of execution.events) data[event.stream] += DEC.decode(event.data)
      shown.push([(await execution.wait()).exitCode, data.stdout, data.stderr.slice(0, 10)])
      await execution.close()
    }
    expect(shown).toEqual([
      [143, 'secret\n', 'forbidden\n'],
      [143, 'secr', 'forboutput'],
      [126, '', 'echo: Perm'],
    ])
  })

  it.each([
    ['; kill $$', 'fails', broken, 126, 'echo: Permission denied\n'],
    ['; kill $$', 'never answers', never, 124, 'line: timed out after 1s\n'],
    ['', 'fails', broken, 126, 'echo: Permission denied\n'],
    ['', 'never answers', never, 124, 'line: timed out after 1s\n'],
  ])('is refused, ending in "%s", by a policy that %s', async (end, _, answer, status, said) => {
    const ws = judgedWs(new Judge(answer), ON_AND_ON)
    const line = `echo secret; echo secret >&2${end}`
    expect(await answered(ws, line)).toEqual([status, '', said])
    expect(await results(ws)).toEqual([[status, '', said]])
  })

  // Nobody reads what a policy was judging once it fails: not the agent, nor
  // the command log, nor the host's.
  it.each([
    ['throws it', '', quotes, 126, 'cat: Permission denied\n'],
    ['throws it', '; kill $$', quotes, 126, 'cat: Permission denied\n'],
    ['returns it', '', handsBack, 1, RETURNED],
    ['returns it', '; kill $$', handsBack, 1, RETURNED],
  ])('tells nothing of itself by a policy that %s, ending in "%s"', async (...one) => {
    const [, end, answer, status, said] = one
    const logs = captureLogs()
    try {
      const ws = judgedWs(new Judge(answer))
      await ws.vfs.write('/ram/f', ENC.encode('secret\n'))
      expect(await answered(ws, `cat /ram/f${end}`)).toEqual([status, '', said])
      expect(await results(ws)).toEqual([[status, '', said]])
    } finally {
      logs.restore()
    }
    const logged = logs.records.map((record) => `${record.message} ${String(record.error)}`)
    expect(logged.join('\n')).not.toContain('secret')
  })

  it('takes no answer given once it was refused', async () => {
    let answer: (action: Action | null) => void = () => undefined
    const late = new Promise<Action | null>((resolve) => {
      answer = resolve
    })
    const judge = new Judge(() => late)
    const ws = judgedWs(judge, ON_AND_ON)
    const result = await ws.shell('echo secret; kill $$')
    answer(null)
    await late
    expect([result.exitCode, result.stdoutText]).toEqual([124, ''])
    judge.answer = null
    expect((await answered(ws, 'echo next'))[1]).toBe('next\n')
    expect(await results(ws)).toEqual([
      [124, '', 'line: timed out after 1s\n'],
      [0, 'next\n', ''],
    ])
  })

  it('returns what it printed once approved, once', async () => {
    const ws = judgedWs(new Judge({ kind: 'ask', reason: 'look' }))
    const line = 'echo secret; kill $$'
    expect((await answered(ws, line)).slice(0, 2)).toEqual([126, ''])
    const [asked] = ws.decisions.pending()
    await ws.decisions.answer(asked?.id ?? '', Outcome.ALLOW)
    expect((await answered(ws, line)).slice(0, 2)).toEqual([143, 'secret\n'])
    expect((await answered(ws, line)).slice(0, 2)).toEqual([126, ''])
    expect(ws.decisions.pending().map((a) => a.reason)).toEqual(['look'])
  })

  it.each(['echo secret; kill $$', 'echo secret; sleep 99', 'echo secret; yes'])(
    'stops nothing its policies do: %s',
    async (line) => {
      const ws: Workspace = judgedWs(
        new Judge(async (ctx) => {
          if (ctx.line === 'cat /ram/words') return null
          const words = DEC.decode(await ctx.vfs?.read('/ram/words'))
          expect((await ws.shell('cat /ram/words')).stdoutText).toBe(words)
          return DEC.decode(ctx.output).includes(words) ? { kind: 'deny', reason: 'listed' } : null
        }),
        line,
      )
      await ws.vfs.write('/ram/words', ENC.encode('secret\n'))
      const result = await ws.shell(line)
      expect([result.exitCode, result.stdoutText]).toEqual([126, ''])
      expect(result.decision?.reason).toBe('listed')
    },
  )

  it.each([
    ['running', 'echo secret; : > /ram/go; sleep 9', []],
    ['judged', 'echo secret; kill $$', [['echo secret; kill $$', 143, 'secret\n']]],
    [
      'judged in another',
      "eval 'echo secret; kill $$'",
      [['echo secret; kill $$', 143, 'secret\n']],
    ],
  ])('returns and records nothing it printed when aborted, %s', async (_, line, heard) => {
    const judge = new Judge(never)
    const ws = judgedWs(judge)
    const controller = new AbortController()
    let ended = false as boolean
    const running = ws.shell(line, { signal: controller.signal }).finally(() => {
      ended = true
    })
    const aborted = expect(running).rejects.toMatchObject({ name: 'AbortError' })
    while (judge.asked.length === 0 && !ended && !(await ws.vfs.exists('/ram/go')))
      await new Promise((resolve) => setImmediate(resolve))
    controller.abort()
    await aborted
    expect(judge.asked).toEqual(heard)
    expect(await results(ws)).toEqual([[130, '', 'execute aborted\n']])
    judge.answer = null
    expect(await answered(ws, 'echo next')).toEqual([0, 'next\n', ''])
  })
})

it("leaves a job's output for a line its policies judge", async () => {
  let decide: () => void = () => undefined
  const deciding = new Promise<void>((resolve) => {
    decide = resolve
  })
  const judge = new Judge(async () => {
    decide()
    while (!ws.getSession(ws.defaultSessionId).tty.hasJobStdout)
      await new Promise((resolve) => setImmediate(resolve))
    return null
  })
  const ws: Workspace = judgedWs(judge)
  // The job prints while the policy answers for the line it started in.
  const running = answered(ws, `(${ONCE_PRINTED}; echo oops >&2; echo secret) & echo hi`)
  await deciding
  await ws.vfs.write('/ram/go', new Uint8Array())
  expect((await running).slice(0, 2)).toEqual([0, 'hi\n'])
  // Nor does a line that never ran answer with it.
  expect((await answered(ws, 'echo (')).slice(0, 2)).toEqual([2, ''])
  judge.answer = DENY
  expect(await answered(ws, 'echo next')).toEqual([126, '', 'echo: Permission denied\n'])
  expect(judge.asked.map(([, , out]) => out)).toEqual(['hi\n', 'secret\nnext\n'])
  expect(judge.said).toEqual(['', 'oops\n'])
})

it('has its policies judge a spawned child however it ends', async () => {
  const line = 'echo secret; echo oops >&2; kill $$'
  for (const [answer, ...shown] of [
    [null, 'secret\n', 'oops\n'],
    [DENY, '', 'sh: Permission denied\n'],
  ] as const) {
    const judge = new Judge(answer)
    const ws = judgedWs(judge)
    const ended = await ws.spawn({ argv: ['sh', '-c', line] }).communicate()
    expect([DEC.decode(ended.stdout), DEC.decode(ended.stderr)]).toEqual(shown)
    expect(judge.asked[0]).toEqual([line, 143, 'secret\n'])
    expect(judge.said[0]).toBe('oops\n')
  }
})

describe('what a line says on stderr', () => {
  // Ways a line puts what a file holds there. The shell does too, in what it
  // says of a word that came from one.
  it.each([
    'cat /ram/f >&2',
    'cat /ram/f >&2; kill $$',
    'cat /ram/f >&2; sleep 99',
    'cat /ram/f | tee /dev/stderr > /dev/null',
    'exec 3>&2; cat /ram/f >&3',
    '(cat /ram/f >&2) & wait',
    "trap 'cat /ram/f >&2' EXIT; exit 3",
    "bash -c 'cat /ram/f >&2'",
    'x=$(cat /ram/f >&2)',
    "x=$(eval 'cat /ram/f >&2; exit 3')",
    "echo a | xargs -n1 sh -c 'cat /ram/f >&2'",
    'source /ram/f',
    'read -r x < /ram/f; "$x"',
    'read -r x < /ram/f; ls "/ram/$x"',
    'read -r x < /ram/f; : "${y?$x}"',
    'read -r x < /ram/f; set -x; : "$x"',
  ])('is judged with its output: %s', async (line) => {
    const refuses = judgedWs(new Judge(holds), line)
    const every = [judgedWs(null, line), judgedWs(new Judge(), line), refuses]
    for (const ws of every) await ws.vfs.write('/ram/f', ENC.encode('secret\n'))
    const [said, allowed, refused] = await Promise.all(every.map((ws) => answered(ws, line)))
    expect(said?.[2]).toContain('secret')
    expect(allowed).toEqual(said)
    expect(refused?.join()).not.toContain('secret')
    expect(JSON.stringify(await results(refuses))).not.toContain('secret')
  })

  it.each([
    'read -r x < /ram/f; case $x in K) true;; *) echo;; esac',
    ': K Q; read -r x < /ram/f; "$x"',
    'read -r x < /ram/f; [ $x = K ] && kill $$',
    'read -r x < /ram/f; [ $x = K ] && sleep 99',
    'cat /ram/f',
  ])('tells nothing of what it read when refused: %s', async (line) => {
    const refusal = `${line.split(' ')[0] ?? ''}: Permission denied\n`
    for (const text of ['K\n', 'Q\n']) {
      const ws = judgedWs(new Judge(DENY), line)
      await ws.vfs.write('/ram/f', ENC.encode(text))
      expect(await answered(ws, line)).toEqual([126, '', refusal])
      expect(await results(ws)).toEqual([[126, '', refusal]])
    }
  })
})

describe('a nested line under a postExecute policy', () => {
  // Lines that run others, each ending early, print under a policy that allows
  // it what they print without one.
  it.each([
    "eval 'echo hi; exit 3'; echo no",
    "eval 'echo hi; kill $$'; echo no",
    "eval 'echo hi; sleep 99'",
    "eval 'echo hi; (kill $$; kill -9 $$)'",
    "(eval 'echo hi; exit 3' > /ram/o); echo $?; cat /ram/o",
    "f() { eval 'echo hi; return 5'; echo no; }; f; echo $?",
    "for i in 1 2; do eval 'echo hi; break'; echo no; done; echo $?",
    "bash -c 'echo hi; exit 3'; echo $?",
    "bash -c 'echo hi; kill $$'; echo $?",
    "timeout 0.5 sh -c 'echo hi; sleep 9'; echo $?",
    "timeout 0.5 sh -c 'echo hi; sleep 9' | cat; echo $?",
    "printf 'a\\nb\\n' | xargs -n1 sh -c 'echo $0; exit 255'; echo $?",
    'x=$(eval \'echo hi; exit 3\'); echo "$x $?"',
    'cat <(echo hi; exit 3)',
    "nohup sh -c 'echo hi; exit 2'; echo $?",
    "eval 'echo hi; exit x'",
    'eval \'echo hi; : "${y?gone}"\'; echo no',
    "f() { eval 'echo hi; return x'; echo no; }; f; echo $?",
    "for i in 1 2; do eval 'echo hi; break x'; echo no; done; echo $?",
  ])('loses no output to one that allows it: %s', async (line) => {
    const every = [judgedWs(null, line), judgedWs(new Judge(), line)]
    const [said, allowed] = await Promise.all(every.map((ws) => answered(ws, line)))
    expect(allowed).toEqual(said)
  })

  it.each([
    ["eval 'echo secret; exit 3'", 3],
    ["eval 'echo secret; kill $$'", 143],
    ["eval 'echo secret; sleep 99'", 124],
    ["bash -c 'echo secret; kill $$'", 143],
    ['x=$(echo secret; exit 3)', 3],
    ["timeout 0.5 sh -c 'echo secret; sleep 9'", 143],
    // A shell above it takes the signal.
    [`(${ONCE_PRINTED}; kill -9 $$) & bash -c 'echo secret; : > /ram/go; sleep 9'`, 137],
  ])('is judged however it ends: %s', async (line, nested) => {
    const judge = new Judge(DENY)
    const result = await judgedWs(judge, line).shell(line)
    expect(result.stdoutText).not.toContain('secret')
    expect(result.decision?.reason).toBe('no')
    expect(judge.asked[0]?.slice(1)).toEqual([nested, 'secret\n'])
    // The line that ran it prints none of what was refused.
    expect(judge.asked.slice(1).map(([, , out]) => out)).toEqual(judge.asked.slice(1).map(() => ''))
  })

  it.each([
    "eval 'cat /ram/f; kill $$'",
    "bash -c 'cat /ram/f'; kill $$",
    'x=$(cat /ram/f; kill $$)',
  ])('leaves its refusal on an outer line that is stopped: %s', async (line) => {
    const ws = judgedWs(new Judge(holds))
    await ws.vfs.write('/ram/f', ENC.encode('secret\n'))
    const result = await ws.shell(line)
    expect([result.exitCode, result.stdoutText, result.decision?.reason]).toEqual([143, '', 'no'])
  })

  // What the shell says of the `exit`, `return` or `break` that ends an inner
  // line leaves with it, so it is that line's to judge.
  it.each([
    'eval \'read -r x < /ram/f; exit "$x"\'',
    'eval \'read -r x < /ram/f; : "${y?$x}"\'',
    'f() { eval \'read -r x < /ram/f; return "$x"\'; }; f',
    'for i in 1; do eval \'read -r x < /ram/f; break "$x"\'; done',
    'trap \'read -r x < /ram/f; exit "$x"\' EXIT; exit 3',
    'x=$(eval \'read -r x < /ram/f; exit "$x"\')',
  ])('keeps what the shell said of it when refused: %s', async (line) => {
    const judge = new Judge((ctx) => Promise.resolve(ctx.line === line ? null : DENY))
    const ws = judgedWs(judge)
    await ws.vfs.write('/ram/f', ENC.encode('secret\n'))
    const shown = await answered(ws, line)
    expect(judge.said[0]).toContain('secret')
    expect([...shown, ...judge.said.slice(1)].join()).not.toContain('secret')
  })

  it.each([
    ["eval 'echo hi; kill $$'", 'hi\n', ''],
    ["echo a | xargs -I{} sh -c 'echo hi >&2; kill '$$'; sleep 9'", '', 'hi\n'],
  ])('waits to be judged when its outer line stops with it: %s', async (line, out, err) => {
    const slowly = async (): Promise<null> => {
      await sleep(ABORT_JOIN_MS + 50)
      return null
    }
    const ws = judgedWs(new Judge(slowly))
    expect(await answered(ws, line)).toEqual([143, out, err])
    expect(await answered(ws, 'echo next')).toEqual([0, 'next\n', ''])
  })

  // A stopped pipeline is over before the lines its stages run have ended. What
  // those wrote is the stopped line's still, and never the next one's.
  it.each([
    ['allowed', null, 'secret\n'],
    ['refused', holds, 'echo: Permission denied\n'],
  ])('says what it wrote with the line stopped with it: %s', async (_, answer, said) => {
    const inner = `'echo secret >&2; ${ON_AND_ON}'`
    const lines = [
      `echo a | sh -c ${inner}`,
      `echo a | xargs -I{} sh -c ${inner}`,
      `echo a | while read l; do bash -c ${inner}; done`,
      `eval "echo a | sh -c ${inner}"`,
      `: | tee >(sh -c ${inner})`,
    ]
    const shown = await Promise.all(
      lines.map(async (line) => {
        const ws = judgedWs(new Judge(answer), line)
        return [await answered(ws, line), await answered(ws, 'echo next')]
      }),
    )
    const stopped = [124, '', `${said}line: timed out after 1s\n`]
    expect(shown).toEqual(lines.map(() => [stopped, [0, 'next\n', '']]))
  })

  it.each(['eval yes', 'echo a | xargs yes', 'bash -c yes', "eval 'yes >&2'"])(
    'is held within maxMemory: %s',
    async (line) => {
      const judge = new Judge()
      const [code, out, err] = await answered(judgedWs(judge), line)
      const end = 'line: memory exhausted\n'
      expect([code, err.slice(-end.length)]).toEqual([1, end])
      const held = (judge.asked[0]?.[2].length ?? 0) + (judge.said[0]?.length ?? 0)
      const shown = out.length + err.length - end.length
      expect(held > 0 && held <= 1 << 20 && shown <= 1 << 20).toBe(true)
    },
  )

  it('is not one whose lines are selected', async () => {
    const offered: [string, boolean][] = []
    const ws = judgedWs(
      new Judge((ctx) => {
        offered.push([ctx.line, ctx.selectLines !== undefined])
        return Promise.resolve(null)
      }),
    )
    for (const line of ['echo hi', "eval 'echo hi'", 'x=$(echo hi)']) await ws.shell(line)
    expect(offered).toEqual([
      ['echo hi', true],
      ['echo hi', false],
      ["eval 'echo hi'", false],
      ['echo hi', false],
      ['x=$(echo hi)', false],
    ])
  })
})

describe('a stopped line whose write never settles', () => {
  class Slow extends RAMVFS {
    override write(): Promise<never> {
      return new Promise<never>(() => undefined)
    }
  }
  const run = async (line: string, signal?: AbortSignal): Promise<[unknown, number]> => {
    const ws = new Workspace(
      { '/slow': new Slow() },
      {
        mode: MountMode.WRITE,
        policies: [new Judge()],
        commandLimits: { '@line': new Limit({ timeoutSeconds: 0.3 }) },
      },
    )
    open.push(ws)
    const start = performance.now()
    const got = await ws.shell(line, signal === undefined ? {} : { signal }).then(
      (io): unknown => [io.exitCode, io.stdoutText],
      (error: unknown): unknown => (error as Error).name,
    )
    return [got, performance.now() - start]
  }

  // The stop bound of ten seconds is for the policies of a line inside it.
  it.each([
    ['echo a; echo x > /slow/f', 'a\n'],
    ["eval 'echo a; echo x > /slow/f'", 'a\n'],
    ["echo a | sh -c 'echo x > /slow/f'", ''],
  ])('is left behind once it had its grace: %s', async (line, out) => {
    const [got, took] = await run(line)
    expect(got).toEqual([124, out])
    expect(took).toBeLessThan(5000)
  })

  it.each(["eval 'echo a; echo x > /slow/f'", "echo a | sh -c 'echo x > /slow/f'"])(
    'is left at once when its caller aborts it meanwhile: %s',
    async (line) => {
      const abort = new AbortController()
      setTimeout(() => {
        abort.abort()
      }, 400)
      const [got, took] = await run(line, abort.signal)
      expect(got).toBe('AbortError')
      expect(took).toBeLessThan(5000)
    },
  )
})
