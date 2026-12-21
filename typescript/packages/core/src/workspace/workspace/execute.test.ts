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
import { MountMode, VFSName } from '../../types.ts'
import type { Action, CommandContext, Policy } from '../../policy/index.ts'
import {
  cachingRamWorkspace,
  captureMarks,
  type Mark,
  stderrStr,
  stdoutStr,
} from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { Workspace } from './workspace.ts'
import { onLog } from '../../test-utils.ts'

const ENC = new TextEncoder()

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
