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
import * as z from 'zod'
import { stderrStr, stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import type { Context } from '../../commands/types.ts'
import { Argument, CommandSpec, type FlagValue } from '../../commands/spec/types.ts'
import { LINE_STOP_SIGNAL } from '../../execution/constants.ts'
import { networkBound, type NetworkRule } from '../../io/network.ts'
import { IOResult } from '../../io/types.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { EVENT_COMMAND, EVENT_RESULT } from '../../observe/constants.ts'
import type { AskHandler } from '../../policy/decisions.ts'
import type { Action, CommandContext, Policy } from '../../policy/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import type { RouteContext } from '../../policy/types.ts'
import { Outcome, Scope, type Decision } from '../../policy/types.ts'
import { Runtime } from '../../runtime/base.ts'
import { LINE_EXECUTOR, type LineExecutorMixin } from '../../runtime/mixin.ts'
import type { RouteDecision } from '../../runtime/types.ts'
import { ScriptSource, type OutputFn, type RunResult } from '../../runtime/types.ts'
import { WorkspaceRuntime } from '../../runtime/workspace.ts'
import type { EnvEntries, SecretEntries } from '../../secrets/config.ts'
import { registerSecrets } from '../../secrets/registry.ts'
import type { ResolvedSecret } from '../../secrets/types.ts'
import { parse } from '../../shell/parse/parse.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { makeVar, VarAttr } from '../../shell/variable.ts'
import { Limit, MountMode, type PathSpec } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { toStateDict } from '../snapshot/state.ts'
import { RAMNamespaceStore } from '../mount/namespace/ram.ts'
import { SessionState } from '../session/session.ts'
import { captureLogs } from '../../test-utils.ts'
import {
  AtOnce,
  fillNames,
  guestBound,
  lineNodes,
  planningSession as sessionToPlan,
} from './fill.ts'
import { Workspace } from './workspace.ts'
import { type CommandFn } from '../../commands/types.ts'

vi.setConfig({ testTimeout: 30_000 })

const FakeConfig = z.strictObject({})

type FakeConfig = z.infer<typeof FakeConfig>

function countingSource(fields: Record<string, string>): {
  calls: string[]
  fetch: (config: FakeConfig, ref: string) => Promise<ResolvedSecret>
} {
  const calls: string[] = []
  return {
    calls,
    fetch: (_config, ref) => {
      calls.push(ref)
      return Promise.resolve({ fields: { ...fields } })
    },
  }
}

class DenyNamed implements Policy {
  private readonly name: string

  constructor(name: string) {
    this.name = name
  }

  preCommand(ctx: CommandContext): Action | null {
    if (ctx.command !== this.name) return null
    return { kind: 'deny', reason: `${this.name} is off` }
  }
}

class DenyLine implements Policy {
  private readonly name: string

  constructor(name: string) {
    this.name = name
  }

  preExecute(ctx: RouteContext): Action | null {
    if (!ctx.commands.some((c) => c.command === this.name)) return null
    return { kind: 'deny', reason: `${this.name} is off` }
  }
}

// A profile rule refusing or asking about one command. The profile's
// rules judge a line before it runs, so they keep a refused line's
// secrets unfetched.
function ruled(verb: 'deny' | 'ask', name: string, reason: string): SessionProfile {
  return SessionProfile({ commands: { [name]: { decision: verb, reason } } })
}

function makeWs(
  env: EnvEntries | undefined,
  guard?: Policy[] | SessionProfile,
  onAsk?: AskHandler,
  secrets?: SecretEntries,
): Workspace {
  return new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      ...(env !== undefined ? { env } : {}),
      ...(Array.isArray(guard) ? { policies: guard } : {}),
      ...(guard !== undefined && !Array.isArray(guard)
        ? { profiles: { p: guard }, profile: 'p' }
        : {}),
      ...(onAsk !== undefined ? { onAsk } : {}),
      ...(secrets !== undefined ? { secrets } : {}),
    },
  )
}

function envCliSpec(): CLI {
  const leaf: CommandFn = () => null
  return new CLI({
    spec: new CommandSpec({
      name: 'mycli',
      arguments: [new Argument('--token', { env: 'CLI_ROOT' })],
      subcommands: [
        new CommandSpec({ name: 'alpha', arguments: [new Argument('--a', { env: 'CLI_ALPHA' })] }),
        new CommandSpec({ name: 'beta', arguments: [new Argument('--b', { env: 'CLI_BETA' })] }),
      ],
    }),
    handlers: { alpha: new CLIHandler({ fn: leaf }), beta: new CLIHandler({ fn: leaf }) },
  })
}

class NiceBox extends Runtime implements LineExecutorMixin {
  readonly [LINE_EXECUTOR] = true as const
  readonly name = 'nicebox'

  constructor() {
    super({ captures: ['nice'] })
  }

  async runLine(
    _e: unknown,
    _p: PathSpec[],
    _t: string[],
    ctx: Context,
    output: OutputFn,
  ): Promise<RunResult> {
    await output(new TextEncoder().encode(`${String(ctx.env?.TOKEN)}\n`))
    return { exitCode: 0 }
  }
}

const printToken: CommandFn = (_config, _paths, _texts, ctx) => {
  const token = ctx.flags.token as string | undefined
  return [new TextEncoder().encode(`${String(token)}\n`), new IOResult()]
}

function probeCli(configModel?: typeof FakeConfig): CLI {
  return new CLI({
    spec: new CommandSpec({
      name: 'probe',
      arguments: [
        new Argument('--token', { env: 'CLI_ROOT' }),
        new Argument('texts', { metavar: '', nargs: '*' }),
      ],
    }),
    handlers: { '': new CLIHandler({ fn: printToken }) },
    ...(configModel === undefined ? {} : { configModel }),
  })
}

function sharedCliSpec(probe: CommandFn): CLI {
  return new CLI({
    spec: new CommandSpec({
      name: 'mycli',
      arguments: [new Argument('--token', { env: 'CLI_SHARED' })],
      subcommands: [
        new CommandSpec({ name: 'alpha', arguments: [new Argument('--a', { env: 'CLI_SHARED' })] }),
      ],
    }),
    handlers: { alpha: new CLIHandler({ fn: probe }) },
  })
}

describe('fillEnv through execute', () => {
  // Twin of test_a_fetch_before_the_run_spends_the_line_deadline.
  it('spends the line deadline on a fetch before the run', async () => {
    registerSecrets('fake-slow', FakeConfig, async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
      return { fields: { TOKEN: 't0' } }
    })
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        env: { TOKEN: { from: 'fake-slow', ref: 'r' } },
        commandLimits: { '@line': new Limit({ timeoutSeconds: 0.2 }) },
      },
    )
    try {
      const io = await ws.shell('echo $TOKEN')
      expect([io.exitCode, stderrStr(io)]).toEqual([124, 'line: timed out after 0.2s\n'])
    } finally {
      await ws.close()
    }
  })

  it("fetches a managed value under the workspace's network", async () => {
    const bound: (NetworkRule | null)[] = []
    registerSecrets('fake-net', FakeConfig, () => {
      bound.push(networkBound())
      return Promise.resolve({ fields: { TOKEN: 't0' } })
    })
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.WRITE, env: { TOKEN: { from: 'fake-net', ref: 'r' } }, network: false },
    )
    try {
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('t0\n')
      expect(bound).toEqual([ws.registry.network])
      expect(bound[0]).not.toBeNull()
    } finally {
      await ws.close()
    }
  })

  // The session store is the host's own, which the workspace's lines may have
  // no way to reach.
  it("saves the question a managed line asks outside the workspace's network", async () => {
    registerSecrets('fake-saved', FakeConfig, countingSource({ TOKEN: 't0' }).fetch)
    const store = new RAMNamespaceStore()
    const casSet = store.casSet.bind(store)
    const bound: (NetworkRule | null)[] = []
    vi.spyOn(store, 'casSet').mockImplementation((...args) => {
      bound.push(networkBound())
      return casSet(...args)
    })
    const asked: (NetworkRule | null)[][] = []
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        env: { TOKEN: { from: 'fake-saved', ref: 'r' } },
        network: false,
        sessionStore: store,
        profiles: {
          p: SessionProfile({ commands: { printenv: { decision: 'ask', reason: 'why' } } }),
        },
        profile: 'p',
        onAsk: (record) => {
          asked.push([...bound])
          return Promise.resolve({ ...record, outcome: Outcome.ALLOW })
        },
      },
    )
    try {
      await ws.shell('true')
      bound.length = 0
      expect(stdoutStr(await ws.shell('printenv TOKEN'))).toBe('t0\n')
      expect(asked).toEqual([[null]])
    } finally {
      await ws.close()
    }
  })

  it('lazy fetches only when referenced and only once', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-lazy', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-lazy', ref: 'r' } })
    try {
      expect((await ws.shell('echo hi')).exitCode).toBe(0)
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('fetches once for the calls that run on copies of the session', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0', OTHER: 'o0' })
    registerSecrets('fake-copies', FakeConfig, fetch)
    const ws = makeWs({
      TOKEN: { from: 'fake-copies', ref: 'r' },
      OTHER: { from: 'fake-copies', ref: 'o' },
    })
    const call = async (line: string) => stdoutStr(await ws.shell(line, { env: {} }))
    let go = (): void => undefined
    const held = new Promise<void>((resolve) => {
      go = resolve
    })
    try {
      expect(await call('echo $TOKEN')).toBe('t0\n')
      expect(await call('echo $TOKEN')).toBe('t0\n')
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
      // Beside a line of the session's own, which is a copy of no other.
      const stdin = (async function* () {
        await held
        yield new TextEncoder().encode('x\n')
      })()
      const running = ws.shell('read x', { stdin })
      expect(await call('echo $OTHER')).toBe('o0\n')
      expect(await call('echo $OTHER')).toBe('o0\n')
      go()
      await running
      expect(await call('echo $OTHER')).toBe('o0\n')
      expect(calls).toEqual(['r', 'o'])
    } finally {
      await ws.close()
    }
  })

  it('fetches once for a call and the next, though a line of the session ends meanwhile', async () => {
    const waits: (() => void)[] = []
    const wait = () => new Promise<void>((resolve) => waits.push(resolve))
    const calls: string[] = []
    registerSecrets('fake-ended', FakeConfig, async (_config, ref) => {
      calls.push(ref)
      await wait()
      return { fields: { TOKEN: 't0' } }
    })
    const ws = makeWs({ TOKEN: { from: 'fake-ended', ref: 'r' } })
    const stdin = (async function* () {
      await wait()
      yield new TextEncoder().encode('x\n')
    })()
    const waiting = (count: number) =>
      vi.waitFor(() => {
        expect(waits).toHaveLength(count)
      })
    try {
      const running = ws.shell('read x', { stdin })
      await waiting(1)
      const call = ws.shell('echo $TOKEN', { env: {} })
      await waiting(2)
      waits[0]?.()
      await running
      waits[1]?.()
      expect(stdoutStr(await call)).toBe('t0\n')
      expect(stdoutStr(await ws.shell('echo $TOKEN', { env: {} }))).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('leaves the session the value it set while a call fetched one', async () => {
    let asked = (): void => undefined
    const asking = new Promise<void>((resolve) => {
      asked = resolve
    })
    let answer = (): void => undefined
    registerSecrets('fake-late', FakeConfig, async () => {
      asked()
      await new Promise<void>((resolve) => {
        answer = resolve
      })
      return { fields: { TOKEN: 't0' } }
    })
    const ws = makeWs({ TOKEN: { from: 'fake-late', ref: 'r' } })
    try {
      const call = ws.shell('echo $TOKEN', { env: {} })
      await asking
      await ws.shell('TOKEN=mine')
      answer()
      expect(stdoutStr(await call)).toBe('t0\n')
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('mine\n')
    } finally {
      await ws.close()
    }
  })

  it('a whole-env command fetches an unspelled name', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-whole', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-whole', ref: 'r' } })
    try {
      expect((await ws.shell('ls /')).exitCode).toBe(0)
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('env'))).toContain('TOKEN=t0')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('eager joins every line while a lazy sibling waits', async () => {
    const { calls, fetch } = countingSource({ E: 'ev', L: 'lv' })
    registerSecrets('fake-eager', FakeConfig, fetch)
    const ws = makeWs({
      E: { from: 'fake-eager', ref: 're', fetch: 'eager' },
      L: { from: 'fake-eager', ref: 'rl' },
    })
    try {
      expect((await ws.shell('echo hi')).exitCode).toBe(0)
      expect(calls).toEqual(['re'])
      const session = ws.getSession(ws.defaultSessionId)
      expect(session.vars.get('E')?.value).toBe('ev')
      expect(session.vars.get('L')?.value).toBeNull()
    } finally {
      await ws.close()
    }
  })

  it('two names off one secret is one fetch', async () => {
    const { calls, fetch } = countingSource({ user: 'u', pass: 'p' })
    registerSecrets('fake-group', FakeConfig, fetch)
    const ws = makeWs({
      DB_USER: { from: 'fake-group', ref: 'db', key: 'user' },
      DB_PASS: { from: 'fake-group', ref: 'db', key: 'pass' },
    })
    try {
      expect(stdoutStr(await ws.shell('echo $DB_USER:$DB_PASS'))).toBe('u:p\n')
      expect(calls).toEqual(['db'])
    } finally {
      await ws.close()
    }
  })

  it('key defaults to the variable name', async () => {
    const { fetch } = countingSource({ API: 'v' })
    registerSecrets('fake-key', FakeConfig, fetch)
    const ws = makeWs({ API: { from: 'fake-key', ref: 'r' } })
    try {
      expect(stdoutStr(await ws.shell('echo $API'))).toBe('v\n')
    } finally {
      await ws.close()
    }
  })

  it('a missing key names both sides', async () => {
    const { fetch } = countingSource({ a: '1', b: '2' })
    registerSecrets('fake-miss', FakeConfig, fetch)
    const ws = makeWs({ T: { from: 'fake-miss', ref: 'r', key: 'c' } })
    try {
      const io = await ws.shell('echo $T')
      expect(io.exitCode).toBe(1)
      const err = stderrStr(io)
      expect(err).toContain('T')
      expect(err).toContain("'c'")
      expect(err).toContain('a, b')
    } finally {
      await ws.close()
    }
  })

  it("a per-session env is that session's alone", async () => {
    const { calls, fetch } = countingSource({ S: 'sv' })
    registerSecrets('fake-session', FakeConfig, fetch)
    const ws = makeWs(undefined)
    try {
      ws.sessionManager.create('s2', { env: { S: { from: 'fake-session', ref: 'r' } } })
      const io = await ws.shell('echo $S', { sessionId: 's2' })
      expect(stdoutStr(io)).toBe('sv\n')
      expect(calls).toEqual(['r'])
      expect(ws.getSession(ws.defaultSessionId).vars.has('S')).toBe(false)
    } finally {
      await ws.close()
    }
  })

  it('a readonly preset refuses with bash wording', async () => {
    const ws = makeWs({ EDITOR: { value: 'vi', readonly: true } })
    try {
      let io = await ws.shell('EDITOR=x')
      expect(io.exitCode).toBe(1)
      expect(stderrStr(io)).toBe('bash: line 1: EDITOR: readonly variable\n')
      io = await ws.shell('unset EDITOR')
      expect(io.exitCode).toBe(1)
      expect(stderrStr(io)).toBe('bash: line 1: unset: EDITOR: cannot unset: readonly variable\n')
      expect(stdoutStr(await ws.shell('echo $EDITOR'))).toBe('vi\n')
    } finally {
      await ws.close()
    }
  })

  it('export -p renders an unfetched managed name unset', async () => {
    // Written straight into the session (no env block), so the fill
    // pass is off and the renderer meets the third state itself.
    const ws = makeWs(undefined)
    try {
      const session = ws.getSession(ws.defaultSessionId)
      session.vars.set('T', {
        value: null,
        attrs: new Set([VarAttr.Export]),
        managed: { source: 'fake', ref: 'r', key: 'T', eager: false },
      })
      expect(stdoutStr(await ws.shell('export -p'))).toContain('declare -x T\n')
    } finally {
      await ws.close()
    }
  })

  it('a command substitution fetches through the inner fill', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-cmdsub', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-cmdsub', ref: 'r' } })
    try {
      expect(stdoutStr(await ws.shell('x=$(echo $TOKEN); echo $x'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a subshell export detaches only the fork', async () => {
    const { fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-fork', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-fork', ref: 'r' } })
    try {
      expect(stdoutStr(await ws.shell('(export TOKEN=y; echo $TOKEN)'))).toBe('y\n')
      expect(ws.getSession(ws.defaultSessionId).vars.get('TOKEN')?.managed).not.toBeUndefined()
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('t0\n')
    } finally {
      await ws.close()
    }
  })

  it('a write detaches, the next read is session-served, the value serializes', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-write', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-write', ref: 'r' } })
    try {
      expect((await ws.shell('export TOKEN=mine')).exitCode).toBe(0)
      const afterWrite = calls.length
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('mine\n')
      expect(calls.length).toBe(afterWrite)
      const data = ws.getSession(ws.defaultSessionId).toDict()
      expect((data.env as Record<string, string>).TOKEN).toBe('mine')
      expect('managed' in data).toBe(false)
    } finally {
      await ws.close()
    }
  })

  it('a dead source fails only the command that needs it', async () => {
    registerSecrets('fake-dead', FakeConfig, () => Promise.reject(new Error('connection refused')))
    const ws = makeWs({ TOKEN: { from: 'fake-dead', ref: 'r' } })
    try {
      const io = await ws.shell('echo $TOKEN')
      expect(io.exitCode).toBe(1)
      // The source's own words stay host-side: the agent learns the
      // variable and the source name, never the exception text.
      expect(stderrStr(io)).toBe('TOKEN: cannot fetch from fake-dead\n')
      expect((await ws.shell('ls /')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('a failed fetch sets the exit status', async () => {
    registerSecrets('fake-exit', FakeConfig, () => Promise.reject(new Error('connection refused')))
    const ws = makeWs({ TOKEN: { from: 'fake-exit', ref: 'r' } })
    try {
      expect((await ws.shell('true')).exitCode).toBe(0)
      expect((await ws.shell('echo $TOKEN')).exitCode).toBe(1)
      expect(stdoutStr(await ws.shell('echo $?'))).toBe('1\n')
    } finally {
      await ws.close()
    }
  })

  it('an unknown source fails at construction', () => {
    expect(() => makeWs({ T: { from: 'nope-never', ref: 'r' } })).toThrow(/unknown secrets source/)
    const profile = SessionProfile({ env: { T: { from: 'nope-never', ref: 'r' } } })
    expect(() => makeWs(undefined, profile)).toThrow(/unknown secrets source/)
  })

  it('a snapshot profile naming an unknown source fails to load', async () => {
    registerSecrets('fake-snap', FakeConfig, () => Promise.reject(new Error('sealed')))
    const ws = makeWs(undefined, SessionProfile({ env: { T: { from: 'fake-snap', ref: 'r' } } }))
    const state = await toStateDict(ws)
    await ws.close()
    const p = state.profiles.p
    expect(p).toBeDefined()
    if (p === undefined) return
    state.profiles = {
      ...state.profiles,
      p: { ...p, env: { T: { from: 'nope-never', ref: 'r' } } },
    }
    await expect(Workspace.fromState(state)).rejects.toThrow(/unknown secrets source/)
  })

  // A profile's env speaks the workspace env grammar, so a credential a
  // profile names is a pointer: fetched when a line reads it, in the
  // default session and a created one alike, and written as its pointer by
  // the snapshot that carries every declared profile.
  it('a profile env pointer fetches and snapshots as a pointer', async () => {
    const { fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-profile', FakeConfig, fetch)
    const pointer = { from: 'fake-profile', ref: 'r' }
    const ws = makeWs(undefined, SessionProfile({ env: { TOKEN: pointer } }))
    try {
      ws.createSession('agent')
      for (const sessionId of [ws.defaultSessionId, 'agent']) {
        expect(stdoutStr(await ws.shell('echo $TOKEN', { sessionId }))).toBe('t0\n')
      }
      const state = await toStateDict(ws)
      expect(state.profiles.p?.env).toEqual({ TOKEN: pointer })
      expect(JSON.stringify([state.profiles, state.sessions])).not.toContain('t0')
    } finally {
      await ws.close()
    }
  })

  it('a mutating export detaches without fetching', async () => {
    registerSecrets('fake-detach', FakeConfig, () => Promise.reject(new Error('sealed')))
    const ws = makeWs({ TOKEN: { from: 'fake-detach', ref: 'r' } })
    try {
      expect((await ws.shell('export TOKEN=local')).exitCode).toBe(0)
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('local\n')
    } finally {
      await ws.close()
    }
  })

  it('mutating forms do not render the environment', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-mutate', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-mutate', ref: 'r' } })
    try {
      for (const line of ['set -u', 'set +u', 'declare -x OTHER=1', 'export OTHER=2']) {
        await ws.shell(line)
      }
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('declare -p TOKEN'))).toContain('t0')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('printenv of the name fetches it', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-printenv', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-printenv', ref: 'r' } })
    try {
      expect(stdoutStr(await ws.shell('printenv TOKEN'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a hidden managed name never fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-hidden', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-hidden', ref: 'r', fetch: 'eager' } })
    try {
      const session = ws.getSession(ws.defaultSessionId)
      session.visibility = { ...session.visibility, vars: { names: ['TOKEN'] } }
      const io = await ws.shell('env')
      expect(io.exitCode).toBe(0)
      expect(stdoutStr(io)).not.toContain('TOKEN')
      expect(stdoutStr(await ws.shell('echo [$TOKEN]'))).toBe('[]\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a stored function body fills across lines', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-fn', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-fn', ref: 'r' } })
    try {
      expect((await ws.shell('f() { echo "t:$TOKEN"; }')).exitCode).toBe(0)
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('f'))).toBe('t:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a function calling a function fills transitively', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-fn2', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-fn2', ref: 'r' } })
    try {
      await ws.shell('inner() { echo "i:$TOKEN"; }')
      await ws.shell('outer() { inner; }')
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('outer'))).toBe('i:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('an indirect expansion fetches the target', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-indirect', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-indirect', ref: 'r' } })
    try {
      expect((await ws.shell('name=TOKEN')).exitCode).toBe(0)
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('echo ${!name}'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a prior-line nameref fetches its target', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-nameref', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-nameref', ref: 'r' } })
    try {
      const session = ws.getSession(ws.defaultSessionId)
      // Written straight into the session so the declaring line's own
      // opaque-read fetch cannot mask the deref path.
      session.vars.set('r2', { value: 'TOKEN', attrs: new Set([VarAttr.Nameref]) })
      expect(stdoutStr(await ws.shell('echo $r2'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('an alias body fills on invocation', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-alias', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-alias', ref: 'r' } })
    try {
      expect((await ws.shell('shopt -s expand_aliases')).exitCode).toBe(0)
      expect((await ws.shell('alias show=\'echo "a:$TOKEN"\'')).exitCode).toBe(0)
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('show'))).toBe('a:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it.each([
    [['alias show=\'echo "a:$TOKEN"\'', 'f() { show; }', 'unalias show'], 'a:t0\n'],
    [
      [
        "alias show='echo b'",
        'f() { cat <(show); echo "$(show)"; }',
        'alias show=\'echo "a:$TOKEN"\'',
      ],
      'a:t0\na:t0\n',
    ],
  ])("a function's alias fills on invocation (%j)", async (lines, out) => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-alias-saved', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-alias-saved', ref: 'r' } })
    try {
      for (const line of ['shopt -s expand_aliases', ...lines])
        expect((await ws.shell(line)).exitCode).toBe(0)
      expect(stdoutStr(await ws.shell('f'))).toBe(out)
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it.each([
    [['alias echo=\'printf "$TOKEN"\'', 'f() { :; }', 'unalias echo'], 'echo ok'],
    [['alias a=\'echo "$TOKEN"\'', 'f() { echo "$(a)"; }', "alias a='echo ok'"], 'f'],
  ])('a saved alias fetches nothing where it is not read (%j)', async (lines, line) => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-alias-unread', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-alias-unread', ref: 'r' } })
    try {
      for (const setup of ['shopt -s expand_aliases', ...lines])
        expect((await ws.shell(setup)).exitCode).toBe(0)
      expect(stdoutStr(await ws.shell(line))).toBe('ok\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('the alias rest word is not a managed read', async () => {
    const { calls, fetch } = countingSource({ token: 'v' })
    registerSecrets('fake-alias-rest', FakeConfig, fetch)
    const ws = makeWs({
      __mirage_alias_rest__: { from: 'fake-alias-rest', ref: 'r', key: 'token' },
    })
    try {
      await ws.shell('shopt -s expand_aliases')
      await ws.shell("alias ll='echo hi'")
      expect(stdoutStr(await ws.shell('ll'))).toBe('hi\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('an alias never fetches while expansion is off', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-alias-off', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-alias-off', ref: 'r' } })
    try {
      await ws.shell("alias show='echo $TOKEN'")
      expect((await ws.shell('show')).exitCode).not.toBe(0)
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('an invocation before a redefinition fills the stored body', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-order', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-order', ref: 'r' } })
    try {
      expect((await ws.shell('f() { echo "t:$TOKEN"; }')).exitCode).toBe(0)
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('f; f() { :; }'))).toBe('t:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('every same-line redefinition body fills', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-redef-multi', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-redef-multi', ref: 'r' } })
    try {
      const io = await ws.shell('f() { :; }; f; f() { echo "e:$TOKEN"; }; f')
      expect(stdoutStr(io)).toBe('e:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a body local mask never fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-body-local', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-body-local', ref: 'r' } })
    try {
      const io = await ws.shell('f() { local TOKEN=shadow; echo "in:$TOKEN"; }; f')
      expect(stdoutStr(io)).toBe('in:shadow\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a body mask leaves the line read fetching', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-body-line', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-body-line', ref: 'r' } })
    try {
      const io = await ws.shell('f() { local TOKEN=shadow; }; f; echo "g:$TOKEN"')
      expect(stdoutStr(io)).toBe('g:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a body read before its mask fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-body-pre', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-body-pre', ref: 'r' } })
    try {
      const io = await ws.shell('f() { echo "pre:$TOKEN"; local TOKEN=shadow; }; f')
      expect(stdoutStr(io)).toBe('pre:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a body assignment masks its own read', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-body-assign', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-body-assign', ref: 'r' } })
    try {
      const io = await ws.shell('f() { TOKEN=w; echo "in:$TOKEN"; }; f')
      expect(stdoutStr(io)).toBe('in:w\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a body mask reading the standing value fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-body-pin', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-body-pin', ref: 'r' } })
    try {
      const io = await ws.shell('f() { local TOKEN=$TOKEN; echo "in:$TOKEN"; }; f')
      expect(stdoutStr(io)).toBe('in:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a stored body mask holds across lines', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-stored-mask', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-stored-mask', ref: 'r' } })
    try {
      // The stored statements keep their container, so the body's
      // leading local masks its later reads on a later line exactly
      // as it does when the definition and the call share one.
      const line = 'fshadow() { local TOKEN=shadow; echo "s:$TOKEN"; }'
      expect((await ws.shell(line)).exitCode).toBe(0)
      expect(stdoutStr(await ws.shell('fshadow'))).toBe('s:shadow\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a stored body read before its mask fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-stored-read', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-stored-read', ref: 'r' } })
    try {
      const line = 'fread() { echo "r:$TOKEN"; local TOKEN=shadow; }'
      expect((await ws.shell(line)).exitCode).toBe(0)
      expect(stdoutStr(await ws.shell('fread'))).toBe('r:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a top-level declaration masks', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-top-decl', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-top-decl', ref: 'r' } })
    try {
      const io = await ws.shell('export TOKEN=local; printenv TOKEN')
      expect(stdoutStr(io)).toBe('local\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a top-level local is not a mask', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-top-local', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-top-local', ref: 'r' } })
    try {
      const io = await ws.shell('local TOKEN=x; echo "t:$TOKEN"')
      expect(stdoutStr(io)).toBe('t:t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a tilde expansion fetches HOME', async () => {
    const { calls, fetch } = countingSource({ HOME: '/hh' })
    registerSecrets('fake-tilde', FakeConfig, fetch)
    const ws = makeWs({ HOME: { from: 'fake-tilde', ref: 'h' } })
    try {
      const io = await ws.shell('echo ~/logs')
      expect(stdoutStr(io)).toBe('/hh/logs\n')
      expect(calls).toEqual(['h'])
    } finally {
      await ws.close()
    }
  })

  it('a bare cd fetches HOME', async () => {
    const { calls, fetch } = countingSource({ HOME: '/d' })
    registerSecrets('fake-cd-home', FakeConfig, fetch)
    const ws = makeWs({ HOME: { from: 'fake-cd-home', ref: 'h' } })
    try {
      expect((await ws.shell('mkdir /d')).exitCode).toBe(0)
      const io = await ws.shell('cd; pwd')
      expect(stdoutStr(io)).toBe('/d\n')
      expect(calls).toEqual(['h'])
    } finally {
      await ws.close()
    }
  })

  it('cd dash fetches OLDPWD', async () => {
    const { calls, fetch } = countingSource({ OLDPWD: '/d' })
    registerSecrets('fake-cd-old', FakeConfig, fetch)
    const ws = makeWs({ OLDPWD: { from: 'fake-cd-old', ref: 'o' } })
    try {
      expect((await ws.shell('mkdir /d')).exitCode).toBe(0)
      const io = await ws.shell('cd -')
      expect(stdoutStr(io)).toBe('/d\n')
      expect(calls).toEqual(['o'])
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['cd sub', 'sub'],
    ['cd -- -src', '-src'],
  ])('%s fetches CDPATH', async (line, name) => {
    const { calls, fetch } = countingSource({ CDPATH: '/pp' })
    registerSecrets('fake-cd-path', FakeConfig, fetch)
    const ws = makeWs({ CDPATH: { from: 'fake-cd-path', ref: 'c' } })
    try {
      expect((await ws.shell(`mkdir -p /pp/${name}`)).exitCode).toBe(0)
      const io = await ws.shell(line)
      expect(stdoutStr(io)).toBe(`/pp/${name}\n`)
      expect(calls).toEqual(['c'])
    } finally {
      await ws.close()
    }
  })

  it('read fetches IFS', async () => {
    const { calls, fetch } = countingSource({ IFS: ' ' })
    registerSecrets('fake-read-ifs', FakeConfig, fetch)
    const ws = makeWs({ IFS: { from: 'fake-read-ifs', ref: 'i' } })
    try {
      const io = await ws.shell("echo 'a b' | read v")
      expect(io.exitCode).toBe(0)
      expect(calls).toEqual(['i'])
    } finally {
      await ws.close()
    }
  })

  it('getopts fetches OPTIND', async () => {
    const { calls, fetch } = countingSource({ OPTIND: '1' })
    registerSecrets('fake-getopts', FakeConfig, fetch)
    const ws = makeWs({ OPTIND: { from: 'fake-getopts', ref: 'g' } })
    try {
      const io = await ws.shell('getopts ab o')
      expect(io.exitCode).toBe(1)
      expect(calls).toEqual(['g'])
    } finally {
      await ws.close()
    }
  })

  it('a line mask beats an implicit read', async () => {
    const { calls, fetch } = countingSource({ HOME: '/hh' })
    registerSecrets('fake-mask-tilde', FakeConfig, fetch)
    const ws = makeWs({ HOME: { from: 'fake-mask-tilde', ref: 'h' } })
    try {
      const io = await ws.shell('HOME=/d; echo ~')
      expect(stdoutStr(io)).toBe('/d\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('an arithmetic read chases an earlier value', async () => {
    const { calls, fetch } = countingSource({ TOKEN: '7' })
    registerSecrets('fake-arith-chase', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-arith-chase', ref: 'r' } })
    try {
      expect((await ws.shell('name=TOKEN')).exitCode).toBe(0)
      expect(calls).toEqual([])
      const io = await ws.shell('echo $((name))')
      expect(stdoutStr(io)).toBe('7\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('an arithmetic read chases a same-line assignment', async () => {
    const { calls, fetch } = countingSource({ TOKEN: '7' })
    registerSecrets('fake-arith-line', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-arith-line', ref: 'r' } })
    try {
      const io = await ws.shell('name=TOKEN; echo $((name))')
      expect(stdoutStr(io)).toBe('7\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('the arithmetic chase respects a body mask', async () => {
    const { calls, fetch } = countingSource({ TOKEN: '7' })
    registerSecrets('fake-arith-mask', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-arith-mask', ref: 'r' } })
    try {
      const io = await ws.shell('f() { local TOKEN=5; echo $((TOKEN)); }; f')
      expect(stdoutStr(io)).toBe('5\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it("the arithmetic chase follows a body mask's value", async () => {
    const { calls, fetch } = countingSource({ TOKEN: '7' })
    registerSecrets('fake-arith-bodyval', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-arith-bodyval', ref: 'r' } })
    try {
      const io = await ws.shell('f() { local n=TOKEN; echo $((n)); }; f')
      expect(stdoutStr(io)).toBe('7\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a [[ numeric comparison chases', async () => {
    const { calls, fetch } = countingSource({ TOKEN: '7' })
    registerSecrets('fake-arith-test', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-arith-test', ref: 'r' } })
    try {
      expect((await ws.shell('name=TOKEN')).exitCode).toBe(0)
      const io = await ws.shell('[[ name -gt 5 ]]; echo $?')
      expect(stdoutStr(io)).toBe('0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a let operand chases', async () => {
    const { calls, fetch } = countingSource({ TOKEN: '7' })
    registerSecrets('fake-arith-let', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-arith-let', ref: 'r' } })
    try {
      expect((await ws.shell('name=TOKEN')).exitCode).toBe(0)
      const io = await ws.shell('let y=name+1; echo $y')
      expect(stdoutStr(io)).toBe('8\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('the arithmetic chase follows a dynamic assignment', async () => {
    const { calls, fetch } = countingSource({ TOKEN: '7' })
    registerSecrets('fake-arith-dyn', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-arith-dyn', ref: 'r' } })
    try {
      expect((await ws.shell('other=TOKEN')).exitCode).toBe(0)
      const io = await ws.shell('n=$other; echo $((n))')
      expect(stdoutStr(io)).toBe('7\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('the arithmetic chase replans after a fetch', async () => {
    const { calls, fetch } = countingSource({ A: 'B', B: '7' })
    registerSecrets('fake-arith-replan', FakeConfig, fetch)
    const ws = makeWs({
      A: { from: 'fake-arith-replan', ref: 'ra', key: 'A' },
      B: { from: 'fake-arith-replan', ref: 'rb', key: 'B' },
    })
    try {
      // A's fetched value names B, unknowable before the fetch: the
      // second planning pass is what reaches B.
      const io = await ws.shell('echo $((A + 1))')
      expect(stdoutStr(io)).toBe('8\n')
      expect(calls).toEqual(['ra', 'rb'])
    } finally {
      await ws.close()
    }
  })

  it('numeric arithmetic never fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: '7' })
    registerSecrets('fake-arith-num', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-arith-num', ref: 'r' } })
    try {
      const io = await ws.shell('echo $((2 + 2))')
      expect(stdoutStr(io)).toBe('4\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a dynamic head fetches everything pending', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-dyn', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-dyn', ref: 'r' } })
    try {
      expect((await ws.shell('h=echo')).exitCode).toBe(0)
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('$h hi'))).toBe('hi\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a copy carries the env template to new sessions', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-copy', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-copy', ref: 'r' }, MODE: 'prod' })
    try {
      const twin = await ws.copy()
      try {
        twin.createSession('later')
        const io = await twin.shell('echo $MODE:$TOKEN', { sessionId: 'later' })
        expect(stdoutStr(io)).toBe('prod:t0\n')
        expect(calls).toEqual(['r'])
      } finally {
        await twin.close()
      }
    } finally {
      await ws.close()
    }
  })

  it('a denied literal line never fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-denied', FakeConfig, fetch)
    const ws = makeWs(
      { TOKEN: { from: 'fake-denied', ref: 'r' } },
      ruled('deny', 'printenv', 'printenv is off'),
    )
    try {
      const io = await ws.shell('printenv TOKEN')
      expect(io.exitCode).toBe(126)
      expect(io.decision?.reason).toContain('printenv is off')
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a coded line deny never fetches', async () => {
    // A policy written in code answers preCommand once, as the command
    // runs, which is after the line's fetch; the line it refuses whole is
    // preExecute's, which answers before anything is fetched.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-line-deny', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-line-deny', ref: 'r' } }, [new DenyLine('printenv')])
    try {
      const io = await ws.shell('printenv TOKEN')
      expect(io.exitCode).toBe(126)
      expect(io.decision?.reason).toContain('printenv is off')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a coded command deny answers after the fetch', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-command-deny', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-command-deny', ref: 'r' } }, [
      new DenyNamed('printenv'),
    ])
    try {
      const io = await ws.shell('printenv TOKEN')
      expect(io.exitCode).toBe(126)
      expect(io.decision?.reason).toContain('printenv is off')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a dynamic-word deny fetches before the value gate', async () => {
    // The pre-pass reads a line's text; a command carrying a word only
    // expansion can produce is judged at the per-command gate, which
    // reads values. Expansion is what consumes the fetched value, so
    // for such a line the fetch precedes the verdict, the same way the
    // line's earlier commands would already have run.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-dynamic', FakeConfig, fetch)
    const ws = makeWs(
      { TOKEN: { from: 'fake-dynamic', ref: 'r' } },
      ruled('deny', 'echo', 'echo is off'),
    )
    try {
      const io = await ws.shell('echo $TOKEN')
      expect(io.exitCode).toBe(126)
      expect(io.decision?.reason).toContain('echo is off')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('an asked literal line fetches only after approval', async () => {
    // The fetch is itself an effect, so an ask is answered before it:
    // one question, then one fetch, and the gate spends the grant
    // rather than asking again.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-ask-allow', FakeConfig, fetch)
    const approve: AskHandler = (record: Decision) => {
      calls.push('ask')
      return Promise.resolve({ ...record, outcome: Outcome.ALLOW })
    }
    const ws = makeWs(
      { TOKEN: { from: 'fake-ask-allow', ref: 'r' } },
      ruled('ask', 'printenv', 'printenv needs sign-off'),
      approve,
    )
    try {
      const io = await ws.shell('printenv TOKEN')
      expect(stdoutStr(io)).toBe('t0\n')
      expect(calls).toEqual(['ask', 'r'])
      expect(ws.decisions.pending()).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('an asked literal line denied never fetches', async () => {
    // A host's no arrives before the source is contacted, and the
    // refusal still comes from the gate, in the deny voice.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-ask-deny', FakeConfig, fetch)
    const refuse: AskHandler = (record: Decision) => {
      calls.push('ask')
      return Promise.resolve({ ...record, outcome: Outcome.DENY })
    }
    const ws = makeWs(
      { TOKEN: { from: 'fake-ask-deny', ref: 'r' } },
      ruled('ask', 'printenv', 'printenv needs sign-off'),
      refuse,
    )
    try {
      const io = await ws.shell('printenv TOKEN')
      expect(io.exitCode).toBe(126)
      expect(io.decision?.reason).toContain('printenv needs sign-off')
      expect(calls).toEqual(['ask'])
    } finally {
      await ws.close()
    }
  })

  it('an asked literal line left pending never fetches', async () => {
    // With no host inline, the question is recorded once and the fetch
    // is skipped; the answered replay fetches and runs.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-ask-pending', FakeConfig, fetch)
    const ws = makeWs(
      { TOKEN: { from: 'fake-ask-pending', ref: 'r' } },
      ruled('ask', 'printenv', 'printenv needs sign-off'),
    )
    try {
      const io = await ws.shell('printenv TOKEN')
      expect(io.exitCode).toBe(126)
      expect(stderrStr(io)).toBe('printenv: Permission denied\n')
      expect(io.decision?.kind).toBe('pending')
      expect(calls).toEqual([])
      const pending = ws.decisions.pending()
      expect(pending).toHaveLength(1)
      await ws.decisions.answer(pending[0]?.id ?? '', Outcome.ALLOW, Scope.ONCE)
      const again = await ws.shell('printenv TOKEN')
      expect(stdoutStr(again)).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a denied function body never fetches', async () => {
    // The refusal walk covers the same nodes the read walk covers, so a
    // stored body whose one command is denied contributes no read; the
    // invocation still runs and is refused in place, and the pointer
    // stays live for an allowed line.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-body-deny', FakeConfig, fetch)
    const ws = makeWs(
      { TOKEN: { from: 'fake-body-deny', ref: 'r' } },
      ruled('deny', 'printenv', 'printenv is off'),
    )
    try {
      expect((await ws.shell('f() { printenv TOKEN; }')).exitCode).toBe(0)
      const io = await ws.shell('f')
      expect(io.exitCode).toBe(126)
      expect(io.decision?.reason).toContain('printenv is off')
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a denied transitive body never fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-body-trans', FakeConfig, fetch)
    const ws = makeWs(
      { TOKEN: { from: 'fake-body-trans', ref: 'r' } },
      ruled('deny', 'printenv', 'printenv is off'),
    )
    try {
      await ws.shell('inner() { printenv TOKEN; }')
      await ws.shell('outer() { inner; }')
      const io = await ws.shell('outer')
      expect(io.exitCode).toBe(126)
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a denied body statement keeps a sibling reader fetching', async () => {
    // A stored body joins the walk one statement per node, so a refusal
    // drops exactly the denied statement's reads and the sibling still
    // sees the value. Seeded directly: the prejudge pass refuses
    // defining such a body under the same policy, while a stored
    // function can predate it (per-session profiles).
    const { calls, fetch } = countingSource({ TOKEN: 't0', OTHER: 'o0' })
    registerSecrets('fake-body-mixed', FakeConfig, fetch)
    const ws = makeWs(
      {
        TOKEN: { from: 'fake-body-mixed', ref: 'r' },
        OTHER: { from: 'fake-body-mixed', ref: 'other' },
      },
      ruled('deny', 'printenv', 'printenv is off'),
    )
    try {
      const session = ws.getSession(ws.defaultSessionId)
      session.functions.f = 'f() { printenv OTHER; echo "e:$TOKEN"; }'
      const io = await ws.shell('f')
      expect(stdoutStr(io)).toBe('e:t0\n')
      expect(io.decision?.reason).toContain('printenv is off')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a denied invocation skips the body reads', async () => {
    // The line's own refusal drops the whole walked set: a body never
    // runs when its invocation is refused, so nothing fetches.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-inv-deny', FakeConfig, fetch)
    const ws = makeWs(
      { TOKEN: { from: 'fake-inv-deny', ref: 'r' } },
      ruled('deny', 'f', 'f is off'),
    )
    try {
      await ws.shell('f() { printenv TOKEN; }')
      const io = await ws.shell('f')
      expect(io.exitCode).toBe(126)
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('defining a denied body is not judged', async () => {
    // A definition stores text: the command inside it neither reads nor
    // answers for the line, so the eager name still fills and no gate
    // question fires for a command that only got stored.
    const { calls, fetch } = countingSource({ TOKEN: 't0', E: 'ev' })
    registerSecrets('fake-def-eager', FakeConfig, fetch)
    const ws = makeWs(
      {
        TOKEN: { from: 'fake-def-eager', ref: 'r' },
        EAGER: { from: 'fake-def-eager', ref: 're', key: 'E', fetch: 'eager' },
      },
      ruled('deny', 'printenv', 'printenv is off'),
    )
    try {
      const io = await ws.shell('g() { printenv TOKEN; }')
      expect(io.exitCode).toBe(0)
      expect(calls).toEqual(['re'])
    } finally {
      await ws.close()
    }
  })

  it('an asked function body fetches only after approval', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-body-ask', FakeConfig, fetch)
    const approve: AskHandler = (record: Decision) => {
      calls.push('ask')
      return Promise.resolve({ ...record, outcome: Outcome.ALLOW })
    }
    const ws = makeWs(
      { TOKEN: { from: 'fake-body-ask', ref: 'r' } },
      ruled('ask', 'printenv', 'printenv needs sign-off'),
      approve,
    )
    try {
      await ws.shell('f() { printenv TOKEN; }')
      const io = await ws.shell('f')
      expect(stdoutStr(io)).toBe('t0\n')
      expect(calls).toEqual(['ask', 'r'])
      expect(ws.decisions.pending()).toEqual([])
    } finally {
      await ws.close()
    }
  })

  // The statements of a body share the frame they are read in, and the
  // definition ahead of them, a place of its own, has no part in it.
  it('a body asks once for each command past a definition', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-past-definition', FakeConfig, fetch)
    const approve: AskHandler = (record: Decision) => {
      calls.push('ask')
      return Promise.resolve({ ...record, outcome: Outcome.ALLOW })
    }
    const ws = makeWs(
      { TOKEN: { from: 'fake-past-definition', ref: 'r' } },
      ruled('ask', 'printenv', 'printenv needs sign-off'),
      approve,
    )
    try {
      await ws.shell('f() { g() { printenv TOKEN; } > /o; printenv TOKEN; printenv TOKEN; }')
      calls.length = 0
      const io = await ws.shell('f')
      expect(stdoutStr(io)).toBe('t0\nt0\n')
      expect(calls).toEqual(['ask', 'ask', 'r'])
      expect(ws.decisions.pending()).toEqual([])
    } finally {
      await ws.close()
    }
  })

  // Each definition is a place of its own, read by the fill's pass under
  // the place its call runs it, so each asks once and the gate spends the
  // nod the pass claimed rather than asking again.
  it('two definitions of one text each ask before the fetch', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-two-defs', FakeConfig, fetch)
    const approve: AskHandler = (record: Decision) => {
      calls.push('ask')
      return Promise.resolve({ ...record, outcome: Outcome.ALLOW })
    }
    const ws = makeWs(
      { TOKEN: { from: 'fake-two-defs', ref: 'r' } },
      ruled('ask', 'printenv', 'printenv needs sign-off'),
      approve,
    )
    try {
      const io = await ws.shell('f() { printenv TOKEN; }; f; f() { printenv TOKEN; }; f')
      expect(stdoutStr(io)).toBe('t0\nt0\n')
      expect(calls).toEqual(['ask', 'ask', 'r'])
    } finally {
      await ws.close()
    }
  })

  it('an asked function body denied never fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-body-ask-deny', FakeConfig, fetch)
    const refuse: AskHandler = (record: Decision) => {
      calls.push('ask')
      return Promise.resolve({ ...record, outcome: Outcome.DENY })
    }
    const ws = makeWs(
      { TOKEN: { from: 'fake-body-ask-deny', ref: 'r' } },
      ruled('ask', 'printenv', 'printenv needs sign-off'),
      refuse,
    )
    try {
      await ws.shell('f() { printenv TOKEN; }')
      const io = await ws.shell('f')
      expect(io.exitCode).toBe(126)
      expect(io.decision?.reason).toContain('printenv needs sign-off')
      expect(calls).toEqual(['ask'])
    } finally {
      await ws.close()
    }
  })

  it('env ignore-environment never fetches', async () => {
    // `env -i` provably starts empty, so it selects nothing, and the
    // replaced scope drops a pending managed entry too: the inner line
    // must not fetch a name the flag just cleared. The flagless
    // invocation keeps the whole-environment read.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-env-i', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-env-i', ref: 'r' } })
    try {
      const io = await ws.shell('env -i')
      expect(io.exitCode).toBe(0)
      expect(stdoutStr(io)).toBe('')
      const inner = await ws.shell('env -i printenv TOKEN')
      expect(inner.exitCode).toBe(1)
      expect(stdoutStr(inner)).toBe('')
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('env printenv TOKEN'))).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a masked assignment never fetches', async () => {
    // The line replaces the name before anything can read it, so no
    // source is contacted, and the replacement persists.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-mask-assign', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-mask-assign', ref: 'r' } })
    try {
      const io = await ws.shell('TOKEN=local; printenv TOKEN')
      expect(stdoutStr(io)).toBe('local\n')
      expect(calls).toEqual([])
      const later = await ws.shell('printenv TOKEN')
      expect(stdoutStr(later)).toBe('local\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a masked unset never fetches', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-mask-unset', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-mask-unset', ref: 'r' } })
    try {
      const io = await ws.shell('unset TOKEN; printenv TOKEN')
      expect(io.exitCode).toBe(1)
      expect(stdoutStr(io)).toBe('')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('env removal and override never fetch', async () => {
    // `env -u TOKEN` and `env TOKEN=local` both hand the child an
    // environment that cannot observe the standing value, so neither
    // invocation selects the name; the pointer stays pending for a
    // later line that really reads it.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-env-excl', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-env-excl', ref: 'r' } })
    try {
      const removed = await ws.shell('env -u TOKEN printenv TOKEN')
      expect(removed.exitCode).toBe(1)
      expect(stdoutStr(removed)).toBe('')
      const overridden = await ws.shell('env TOKEN=local printenv TOKEN')
      expect(stdoutStr(overridden)).toBe('local\n')
      expect(calls).toEqual([])
      const real = await ws.shell('printenv TOKEN')
      expect(stdoutStr(real)).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a prefix override never fetches and keeps the pointer', async () => {
    // `TOKEN=local printenv TOKEN` overrides for that invocation only:
    // no fetch, "local" printed, and the pointer still fetches on the
    // next real read.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-prefix', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-prefix', ref: 'r' } })
    try {
      const io = await ws.shell('TOKEN=local printenv TOKEN')
      expect(stdoutStr(io)).toBe('local\n')
      expect(calls).toEqual([])
      const real = await ws.shell('echo $TOKEN')
      expect(stdoutStr(real)).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('conditional and background masks do not hold', async () => {
    // `A=1 && read` runs the read conditionally and `TOKEN=local &`
    // detaches to a subshell where nothing persists: neither position
    // proves a replacement, so the fetch stands.
    const first = countingSource({ TOKEN: 't0', A: 'a0' })
    registerSecrets('fake-cond', FakeConfig, first.fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-cond', ref: 'r' } })
    try {
      const io = await ws.shell('A=1 && printenv TOKEN')
      expect(stdoutStr(io)).toBe('t0\n')
      expect(first.calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
    const second = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-bg', FakeConfig, second.fetch)
    const ws2 = makeWs({ TOKEN: { from: 'fake-bg', ref: 'r' } })
    try {
      await ws2.shell('TOKEN=local & printenv TOKEN')
      expect(second.calls).toEqual(['r'])
    } finally {
      await ws2.close()
    }
  })

  it('a self read in the prefix keeps the fetch', async () => {
    // `TOKEN=$TOKEN` reads before it writes, so the mask may not spend
    // the name.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-selfread', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-selfread', ref: 'r' } })
    try {
      const io = await ws.shell('TOKEN=$TOKEN; printenv TOKEN')
      expect(stdoutStr(io)).toBe('t0\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it.each([false, true])(
    'a cli fetches only the invoked verb path (mounted=%s)',
    async (mounted) => {
      const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', CLI_ALPHA: 'a0', CLI_BETA: 'b0' })
      registerSecrets('fake-cli-path', FakeConfig, fetch)
      const ws = makeWs({
        CLI_ROOT: { from: 'fake-cli-path', ref: 'root' },
        CLI_ALPHA: { from: 'fake-cli-path', ref: 'alpha' },
        CLI_BETA: { from: 'fake-cli-path', ref: 'beta' },
      })
      try {
        if (mounted) ws.mount('/').registerCommands([envCliSpec()])
        else ws.registerCli('mycli', envCliSpec())
        await ws.shell('mycli alpha')
        expect([...calls].sort()).toEqual(['alpha', 'root'])
      } finally {
        await ws.close()
      }
    },
  )

  it('a cd on the line fetches for the tree it reaches', async () => {
    // /a/ and /b/ both serve mycli; only /b/'s reads managed names. /a/'s
    // fetches nothing, and a line that reaches /b/'s after starting on /a/
    // fetches what /b/'s reads.
    const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', CLI_ALPHA: 'a0' })
    registerSecrets('fake-cli-cd', FakeConfig, fetch)
    const plain = new CLI({
      spec: new CommandSpec({ name: 'mycli', subcommands: [new CommandSpec({ name: 'alpha' })] }),
      handlers: { alpha: new CLIHandler({ fn: () => null }) },
    })
    const ws = new Workspace(
      { '/a/': new RAMVFS(), '/b/': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        env: {
          CLI_ROOT: { from: 'fake-cli-cd', ref: 'root' },
          CLI_ALPHA: { from: 'fake-cli-cd', ref: 'alpha' },
        },
      },
    )
    try {
      ws.mount('/a/').registerCommands([plain])
      ws.mount('/b/').registerCommands([envCliSpec()])
      await ws.shell('cd /a')
      await ws.shell('mycli alpha')
      expect(calls).toEqual([])
      await ws.shell('cd /b && mycli alpha')
      expect([...calls].sort()).toEqual(['alpha', 'root'])
    } finally {
      await ws.close()
    }
  })

  it('fetches only the selected fallback tree environment before admission', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-tree-fallback', FakeConfig, fetch)
    const writes: string[] = []
    const ws = new Workspace(
      { '/reader': new RAMVFS(), '/write': new RAMVFS() },
      {
        mode: MountMode.WRITE,
        env: {
          TOKEN: { from: 'fake-tree-fallback', ref: 'selected' },
          UNUSED: { from: 'fake-tree-fallback', ref: 'must-not-fetch' },
        },
      },
    )
    try {
      for (const [prefix, variable, write] of [
        ['/reader', 'UNUSED', false],
        ['/write', 'TOKEN', true],
      ] as const) {
        ws.mount(prefix).registerCommands([
          new CLI({
            spec: new CommandSpec({
              name: 'remote',
              arguments: [new Argument('--token', { env: variable, required: true })],
              subcommands: [new CommandSpec({ name: 'send' })],
            }),
            handlers: {
              send: new CLIHandler({
                write,
                fn: () => {
                  writes.push(prefix)
                  return [null, new IOResult()]
                },
              }),
            },
          }),
        ])
      }
      const result = await ws.shell('remote send')
      expect([result.exitCode, stderrStr(result)]).toEqual([0, ''])
      expect(calls).toEqual(['selected'])
      expect(writes).toEqual(['/write'])
    } finally {
      await ws.close()
    }
  })

  // --token is required and comes from the managed TOKEN, so the gate's walk
  // reaches a leaf (its write, its files) only once TOKEN is fetched; a TOKEN
  // the line assigns is the invocation's and fetches nothing.
  it.each([
    ['tok create', [true, []], ['r']],
    ['tok show /x', [false, ['/x']], ['r']],
    ['TOKEN=local tok create', [true, []], []],
  ] as const)("admits a mount's tree under its managed values: %s", async (line, seen, fetched) => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-tree-gate', FakeConfig, fetch)
    const got: [boolean | undefined, string[]][] = []
    const policy: Policy = {
      preCommand: (ctx: CommandContext): Action | null => {
        got.push([ctx.write, ctx.paths.map((p) => p.virtual)])
        return null
      },
    }
    const tok = new CLI({
      spec: new CommandSpec({
        name: 'tok',
        arguments: [new Argument('--token', { env: 'TOKEN', required: true })],
        subcommands: [
          new CommandSpec({ name: 'create' }),
          new CommandSpec({
            name: 'show',
            arguments: [new Argument('paths', { type: 'path', nargs: '*' })],
          }),
        ],
      }),
      handlers: {
        create: new CLIHandler({ write: true, fn: () => null }),
        show: new CLIHandler({ fn: () => null }),
      },
    })
    const ws = makeWs({ TOKEN: { from: 'fake-tree-gate', ref: 'r' } }, [policy])
    try {
      ws.mount('/').registerCommands([tok])
      await ws.shell(line)
      expect([got, calls]).toEqual([[seen], fetched])
    } finally {
      await ws.close()
    }
  })

  it('a cli the allow list refuses never fetches', async () => {
    // The allow list refuses a command on its own words, whatever runs
    // before it, so nothing is fetched for it: here a CLI that reaches a
    // service, under hides, with no pattern naming it.
    const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', CLI_ALPHA: 'a0' })
    registerSecrets('fake-cli-refused', FakeConfig, fetch)
    const ws = makeWs(
      {
        CLI_ROOT: { from: 'fake-cli-refused', ref: 'root' },
        CLI_ALPHA: { from: 'fake-cli-refused', ref: 'alpha' },
      },
      SessionProfile({ paths: { hide: ['/secret'] }, commands: { '*': 'allow' } }),
    )
    try {
      const base = envCliSpec()
      ws.registerCli(
        'mycli',
        new CLI({ spec: base.spec, handlers: base.handlers, configModel: FakeConfig }),
        {},
      )
      const io = await ws.shell('mycli alpha')
      expect(io.exitCode).toBe(126)
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  })

  it('a glob a tree may admit keeps its fetch', async () => {
    // A tree reads a glob unexpanded, and the run may expand it to the
    // operand a tree names, so the command keeps its fetch.
    const { calls, fetch } = countingSource({ CLI_ROOT: 'r0' })
    registerSecrets('fake-cli-glob', FakeConfig, fetch)
    const ws = makeWs(
      { CLI_ROOT: { from: 'fake-cli-glob', ref: 'root' } },
      SessionProfile({
        commands: { '*': 'deny', probe: { operands: { '/open.txt': 'allow' } } },
      }),
    )
    try {
      await ws.vfs.write('/open.txt', new Uint8Array())
      ws.registerCli('probe', probeCli())
      const io = await ws.shell('probe /o*.txt')
      expect([io.exitCode, stdoutStr(io)]).toEqual([0, 'r0\n'])
      expect(calls).toEqual(['root'])
    } finally {
      await ws.close()
    }
  })

  it('fetches for the CLI a program line runs, not a function of its name', async () => {
    const { calls, fetch } = countingSource({ CLI_ROOT: 'r0' })
    registerSecrets('fake-program', FakeConfig, fetch)
    const ws = makeWs({ CLI_ROOT: { from: 'fake-program', ref: 'root' } })
    try {
      ws.registerCli('probe', probeCli())
      await ws.shell('probe() { echo function; }')
      expect(stdoutStr(await ws.shell('probe'))).toBe('function\n')
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('nice probe'))).toBe('r0\n')
      expect(calls).toEqual(['root'])
    } finally {
      await ws.close()
    }
  })

  it('a runtime line keeps its fetch past an inner refusal', async () => {
    // The pass leaves `env` to the gate where `nice` runs it, which refuses it
    // there, so the line's own command keeps its fetch.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-nice-box', FakeConfig, fetch)
    const ws = new Workspace(
      { '/': new RAMVFS() },
      {
        mode: MountMode.EXEC,
        machines: [new NiceBox()],
        env: { TOKEN: { from: 'fake-nice-box', ref: 'r' } },
        profiles: { p: SessionProfile({ commands: { '*': 'deny', nice: 'allow' } }) },
        profile: 'p',
      },
    )
    try {
      const io = await ws.shell('nice env')
      expect([io.exitCode, stderrStr(io)]).toEqual([126, 'env: Permission denied\n'])
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('a supplied cli option skips its env', async () => {
    const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', CLI_ALPHA: 'a0' })
    registerSecrets('fake-cli-supplied', FakeConfig, fetch)
    const ws = makeWs({
      CLI_ROOT: { from: 'fake-cli-supplied', ref: 'root' },
      CLI_ALPHA: { from: 'fake-cli-supplied', ref: 'alpha' },
    })
    try {
      ws.registerCli('mycli', envCliSpec())
      // Typed outranks environment: the parser never reads CLI_ROOT
      // when --token is on the line, so nothing may fetch it.
      await ws.shell('mycli --token explicit alpha')
      expect(calls).toEqual(['alpha'])
      await ws.shell('mycli --token explicit alpha --a explicit2')
      expect(calls).toEqual(['alpha'])
    } finally {
      await ws.close()
    }
  })

  it('an abbreviated option still fetches', async () => {
    const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', CLI_ALPHA: 'a0' })
    registerSecrets('fake-cli-abbrev', FakeConfig, fetch)
    const ws = makeWs({
      CLI_ROOT: { from: 'fake-cli-abbrev', ref: 'root' },
      CLI_ALPHA: { from: 'fake-cli-abbrev', ref: 'alpha' },
    })
    try {
      ws.registerCli('mycli', envCliSpec())
      // An abbreviation is never claimed as supplied: the scan stops
      // and the fetch keeps today's shape, over-fetching only.
      await ws.shell('mycli --tok explicit alpha')
      expect([...calls].sort()).toEqual(['alpha', 'root'])
    } finally {
      await ws.close()
    }
  })

  it('a group env option reaches the leaf', async () => {
    const seen: Record<string, FlagValue>[] = []
    const probe: CommandFn = (_config, _paths, _texts, ctx) => {
      seen.push({ ...ctx.flags })
      return null
    }
    const { calls, fetch } = countingSource({ CLI_ROOT: 'r0' })
    registerSecrets('fake-cli-group-env', FakeConfig, fetch)
    const ws = makeWs({ CLI_ROOT: { from: 'fake-cli-group-env', ref: 'root' } })
    try {
      ws.registerCli(
        'mycli',
        new CLI({
          spec: new CommandSpec({
            name: 'mycli',
            arguments: [new Argument('--token', { env: 'CLI_ROOT' })],
            subcommands: [new CommandSpec({ name: 'alpha' })],
          }),
          handlers: { alpha: new CLIHandler({ fn: probe }) },
        }),
      )
      const io = await ws.shell('mycli alpha')
      expect(io.exitCode).toBe(0)
      expect(calls).toEqual(['root'])
      // The walk fills the group level from the same environment the
      // leaf parse reads, so the fetched value reaches the handler.
      expect(seen).toEqual([{ token: 'r0' }])
    } finally {
      await ws.close()
    }
  })

  it('a shared env with an unsupplied reader still fetches', async () => {
    const seen: Record<string, FlagValue>[] = []
    const probe: CommandFn = (_config, _paths, _texts, ctx) => {
      seen.push({ ...ctx.flags })
      return null
    }
    const { calls, fetch } = countingSource({ CLI_SHARED: 's0' })
    registerSecrets('fake-cli-shared-one', FakeConfig, fetch)
    const ws = makeWs({ CLI_SHARED: { from: 'fake-cli-shared-one', ref: 'shared' } })
    try {
      ws.registerCli('mycli', sharedCliSpec(probe))
      // --token is typed, but --a still falls back to the variable the
      // two declare, so it must fetch.
      const io = await ws.shell('mycli --token typed alpha')
      expect(io.exitCode).toBe(0)
      expect(calls).toEqual(['shared'])
      expect(seen).toEqual([{ token: 'typed', a: 's0' }])
    } finally {
      await ws.close()
    }
  })

  it('a shared env with every reader supplied skips the fetch', async () => {
    const seen: Record<string, FlagValue>[] = []
    const probe: CommandFn = (_config, _paths, _texts, ctx) => {
      seen.push({ ...ctx.flags })
      return null
    }
    const { calls, fetch } = countingSource({ CLI_SHARED: 's0' })
    registerSecrets('fake-cli-shared-all', FakeConfig, fetch)
    const ws = makeWs({ CLI_SHARED: { from: 'fake-cli-shared-all', ref: 'shared' } })
    try {
      ws.registerCli('mycli', sharedCliSpec(probe))
      const io = await ws.shell('mycli --token typed alpha --a typed2')
      expect(io.exitCode).toBe(0)
      expect(calls).toEqual([])
      expect(seen).toEqual([{ token: 'typed', a: 'typed2' }])
    } finally {
      await ws.close()
    }
  })

  it('an append assignment fetches before extending', async () => {
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-append', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-append', ref: 'r' } })
    try {
      // The append alone on its line is a read: it starts from the
      // value it extends, then the write detaches the name.
      expect((await ws.shell('TOKEN+=x')).exitCode).toBe(0)
      expect(calls).toEqual(['r'])
      expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('t0x\n')
      expect(calls).toEqual(['r'])
    } finally {
      await ws.close()
    }
  })

  it('getopts consults a managed OPTERR', async () => {
    const { calls, fetch } = countingSource({ OPTERR: '0' })
    registerSecrets('fake-opterr', FakeConfig, fetch)
    const ws = makeWs({ OPTERR: { from: 'fake-opterr', ref: 'oe' } })
    try {
      const io = await ws.shell('getopts a opt -z')
      expect(calls).toEqual(['oe'])
      expect(stderrStr(io)).toBe('')
      expect(io.exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })

  it('an alias-invoked cli fetches its env', async () => {
    // The alias value is a textual prefix, so the verb is unknowable
    // until dispatch appends the rest; the walk falls back to the
    // whole spec tree rather than reading "no verb selected".
    const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', CLI_ALPHA: 'a0' })
    registerSecrets('fake-cli-alias', FakeConfig, fetch)
    const ws = makeWs({
      CLI_ROOT: { from: 'fake-cli-alias', ref: 'root' },
      CLI_ALPHA: { from: 'fake-cli-alias', ref: 'alpha' },
    })
    try {
      ws.registerCli('mycli', envCliSpec())
      await ws.shell('shopt -s expand_aliases')
      await ws.shell("alias n='mycli'")
      expect(calls).toEqual([])
      await ws.shell('n alpha')
      expect(calls).toContain('alpha')
      expect(calls).toContain('root')
    } finally {
      await ws.close()
    }
  })

  it('a shadowed cli head does not fetch', async () => {
    const { calls, fetch } = countingSource({ CLI_ROOT: 'r0' })
    registerSecrets('fake-cli-shadow', FakeConfig, fetch)
    const ws = makeWs({ CLI_ROOT: { from: 'fake-cli-shadow', ref: 'root' } })
    try {
      ws.registerCli('mycli', envCliSpec())
      await ws.shell('mycli() { echo shadowed; }')
      expect(stdoutStr(await ws.shell('mycli'))).toBe('shadowed\n')
      expect(calls).toEqual([])
      await ws.shell('unset -f mycli')
      await ws.shell('mycli')
      expect(calls).toEqual(['root'])
    } finally {
      await ws.close()
    }
  })
})

describe('guestBound', () => {
  it('a non-workspace binding on a line word counts; the workspace does not', async () => {
    const node = parse('python3 -c "print()"') as unknown as TSNodeLike
    const guest = { name: 'monty' } as unknown as Runtime
    const decided = (bindings: Record<string, Runtime | null>): RouteDecision<Runtime> => ({
      bindings,
      fallback: null,
    })
    expect(await guestBound([node], decided({ python3: guest }), new YieldBudget())).toBe(true)
    expect(
      await guestBound([node], decided({ python3: new WorkspaceRuntime() }), new YieldBudget()),
    ).toBe(false)
    expect(await guestBound([node], decided({ other: guest }), new YieldBudget())).toBe(false)
    expect(await guestBound([node], decided({ '@line': guest }), new YieldBudget())).toBe(true)
    expect(await guestBound([node], decided({ python3: null }), new YieldBudget())).toBe(false)
  })
})

const AccountConfig = z.strictObject({
  account: z.string().default('default'),
  token: z.string().optional(),
})

type AccountConfig = z.infer<typeof AccountConfig>

function accountSource(): (config: AccountConfig, ref: string) => Promise<ResolvedSecret> {
  return (config, ref) =>
    Promise.resolve({
      fields: { credential: `${config.account}:${ref}:${config.token ?? 'none'}` },
    })
}

describe('declared source instances', () => {
  it('carries an instance config to the fetch', async () => {
    registerSecrets('acct-one', AccountConfig, accountSource())
    const ws = makeWs(
      { TOKEN: { from: 'prod', ref: 'r', key: 'credential' } },
      undefined,
      undefined,
      { prod: { source: 'acct-one', config: { account: 'a1' } } },
    )
    try {
      expect(stdoutStr(await ws.shell('echo "$TOKEN"'))).toBe('a1:r:none\n')
    } finally {
      await ws.close()
    }
  })

  it('keeps two instances of one source apart', async () => {
    registerSecrets('acct-two', AccountConfig, accountSource())
    const ws = makeWs(
      {
        A: { from: 'prod', ref: 'r', key: 'credential' },
        B: { from: 'test', ref: 'r', key: 'credential' },
      },
      undefined,
      undefined,
      {
        prod: { source: 'acct-two', config: { account: 'a1' } },
        test: { source: 'acct-two', config: { account: 'a2' } },
      },
    )
    try {
      expect(stdoutStr(await ws.shell('echo "$A"; echo "$B"'))).toBe('a1:r:none\na2:r:none\n')
    } finally {
      await ws.close()
    }
  })

  it('reads an instance config from its bootstrap source', async () => {
    registerSecrets('acct-boot', AccountConfig, accountSource())
    registerSecrets('env', z.strictObject({}), () =>
      Promise.resolve({ fields: { FILL_PROBE_TOKEN: 's3cr3t' } }),
    )
    const ws = makeWs(
      { TOKEN: { from: 'prod', ref: 'r', key: 'credential' } },
      undefined,
      undefined,
      {
        prod: {
          source: 'acct-boot',
          config: { token: { from: 'env', key: 'FILL_PROBE_TOKEN' } },
        },
      },
    )
    try {
      expect(stdoutStr(await ws.shell('echo "$TOKEN"'))).toBe('default:r:s3cr3t\n')
    } finally {
      await ws.close()
    }
  })

  it('leaves a bare source name on ambient defaults', async () => {
    registerSecrets('acct-bare', AccountConfig, accountSource())
    const ws = makeWs(
      { TOKEN: { from: 'acct-bare', ref: 'r', key: 'credential' } },
      undefined,
      undefined,
      { prod: { source: 'acct-bare', config: { account: 'a1' } } },
    )
    try {
      expect(stdoutStr(await ws.shell('echo "$TOKEN"'))).toBe('default:r:none\n')
    } finally {
      await ws.close()
    }
  })

  it('refuses a non-mapping secrets block', () => {
    // An untyped REST override can hand over an array, and
    // Object.entries on one yields nothing -- the declarations would
    // vanish silently and every restored pointer would read as an
    // unknown source.
    expect(() => makeWs({}, undefined, undefined, [] as never)).toThrow(/must be a mapping/)
  })

  it('fails at construction for an instance naming an unknown source', () => {
    expect(() => makeWs({}, undefined, undefined, { prod: { source: 'nope' } })).toThrow(
      /unknown secrets source/,
    )
  })

  it('never resolves the block for a denied line', async () => {
    // The managed source was already out of reach for a refused line;
    // so is the bootstrap source the declarations themselves read.
    const calls: string[] = []
    registerSecrets('env', FakeConfig, (_config: unknown, ref: string) => {
      calls.push(ref)
      return Promise.resolve({ fields: { TOKEN: 't' } })
    })
    registerSecrets('acct-denied', AccountConfig, accountSource())
    const ws = makeWs(
      { TOKEN: { from: 'prod', ref: 'r', key: 'credential' } },
      ruled('deny', 'printenv', 'printenv is off'),
      undefined,
      { prod: { source: 'acct-denied', config: { token: { from: 'env', key: 'TOKEN' } } } },
    )
    try {
      const denied = await ws.shell('printenv TOKEN')
      expect(denied.exitCode).toBe(126)
      expect(calls).toEqual([])
      expect(stdoutStr(await ws.shell('echo "$TOKEN"'))).toBe('default:r:t\n')
      expect(calls).toEqual([''])
    } finally {
      await ws.close()
    }
  })

  it('redacts like env when an instance aliases it', async () => {
    // The summary is told the source behind the instance: an instance
    // name is the deployment's word, and `{prod: {source: env}}` must
    // hide the host's variable names however few of them there are.
    registerSecrets('env', FakeConfig, () => Promise.resolve({ fields: { HOME: '/root' } }))
    const ws = makeWs({ TOKEN: { from: 'prod', ref: '', key: 'NOPE' } }, undefined, undefined, {
      prod: { source: 'env' },
    })
    try {
      const io = await ws.shell('echo "$TOKEN"')
      expect(io.exitCode).toBe(1)
      const message = stderrStr(io)
      expect(message).toContain('1 fields')
      expect(message).not.toContain('HOME')
    } finally {
      await ws.close()
    }
  })

  it('resolves the block once for concurrent first lines', async () => {
    // The memo is written after an await, so caching only the result
    // lets both sessions read every bootstrap source, and a rotation
    // between the two reads leaves the loser's config on one line.
    const calls: string[] = []
    registerSecrets('env', FakeConfig, async (_config: unknown, ref: string) => {
      calls.push(ref)
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { fields: { TOKEN: 't' } }
    })
    registerSecrets('acct-race', AccountConfig, accountSource())
    const ws = makeWs(
      { TOKEN: { from: 'prod', ref: 'r', key: 'credential' } },
      undefined,
      undefined,
      {
        prod: { source: 'acct-race', config: { token: { from: 'env', key: 'TOKEN' } } },
      },
    )
    ws.createSession('a')
    ws.createSession('b')
    try {
      const [first, second] = await Promise.all([
        ws.shell('echo "$TOKEN"', { sessionId: 'a' }),
        ws.shell('echo "$TOKEN"', { sessionId: 'b' }),
      ])
      expect(stdoutStr(first)).toBe('default:r:t\n')
      expect(stdoutStr(second)).toBe('default:r:t\n')
      expect(calls).toEqual([''])
    } finally {
      await ws.close()
    }
  })

  it('a copy keeps the declared instances', async () => {
    registerSecrets('acct-copy', AccountConfig, accountSource())
    const ws = makeWs(
      { TOKEN: { from: 'prod', ref: 'r', key: 'credential' } },
      undefined,
      undefined,
      {
        prod: { source: 'acct-copy', config: { account: 'a1' } },
      },
    )
    try {
      const copy = await ws.copy()
      try {
        expect(stdoutStr(await copy.shell('echo "$TOKEN"'))).toBe('a1:r:none\n')
      } finally {
        await copy.close()
      }
    } finally {
      await ws.close()
    }
  })

  it('validates a pointer named after a prototype member', () => {
    expect(() => makeWs({ TOKEN: { from: 'constructor', ref: '', key: 'credential' } })).toThrow(
      /unknown secrets source/,
    )
  })

  it('needs no source of the instance name', async () => {
    registerSecrets('acct-named', AccountConfig, accountSource())
    const ws = makeWs(
      { TOKEN: { from: 'prod', ref: 'r', key: 'credential' } },
      undefined,
      undefined,
      { prod: { source: 'acct-named' } },
    )
    await ws.close()
  })

  it('fails the lines that read a bad instance config', async () => {
    // Only those lines: the declarations are read when an admitted
    // node wants a value, so a line naming no secret runs and one the
    // per-command gate refuses never reaches a bootstrap source. An
    // unknown source name still fails at construction; what is left
    // for resolution to find is a config the source refuses.
    registerSecrets('acct-bad', AccountConfig, accountSource())
    const ws = makeWs(
      { TOKEN: { from: 'prod', ref: 'r', key: 'credential' } },
      undefined,
      undefined,
      { prod: { source: 'acct-bad', config: { nonesuch: 'x' } } },
    )
    try {
      expect((await ws.shell('echo hi')).exitCode).toBe(0)
      const out = await ws.shell('echo "$TOKEN"')
      expect(out.exitCode).toBe(1)
      expect(stderrStr(out)).toContain('secrets.prod')
    } finally {
      await ws.close()
    }
  })
})

function scriptedWs(env: EnvEntries, method: 'preCommand', source: string): Workspace {
  return new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      env,
      profiles: {
        release: {
          policy: { [method]: [{ script: new ScriptSource(source, 'python'), runtime: 'monty' }] },
        },
      } as never,
      profile: 'release',
    },
  )
}

describe('fillEnv under a profile policy', () => {
  it('a profile policy keeps the masks', async () => {
    // The script policy stands at every entry point of every workspace, but
    // none of them refuses a session write, so the fill's masks hold and no
    // source is contacted.
    const { calls, fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-scripted-judge', FakeConfig, fetch)
    const ws = scriptedWs(
      { TOKEN: { from: 'fake-scripted-judge', ref: 'r' } },
      'preCommand',
      'def pre_command(ctx):\n    pass\n',
    )
    try {
      const io = await ws.shell('TOKEN=local; printenv TOKEN')
      expect(stdoutStr(io)).toBe('local\n')
      expect(calls).toEqual([])
    } finally {
      await ws.close()
    }
  }, 120000)
})

describe('a managed fetch under the invocation signal', () => {
  it.each([
    ['a line that names it', 'echo $CLI_ROOT'],
    ["a command of a mount's tree", 'mycli alpha'],
  ])('releases %s while the source stalls, and a late value is not written', async (_, line) => {
    const late = { release: (): void => undefined }
    registerSecrets(
      'fake-stalled',
      FakeConfig,
      () =>
        new Promise<ResolvedSecret>((resolve) => {
          late.release = () => {
            resolve({ fields: { CLI_ROOT: 'late' } })
          }
        }),
    )
    const ws = makeWs({ CLI_ROOT: { from: 'fake-stalled', ref: 'r' } })
    ws.mount('/').registerCommands([envCliSpec()])
    try {
      await expect(ws.shell(line, { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({
        name: 'AbortError',
      })
      late.release()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(ws.getSession(ws.defaultSessionId).vars.get('CLI_ROOT')?.value).toBeNull()
    } finally {
      await ws.close()
    }
  })
})

/** A budget that counts the turns planning asks it for. */
class CountingBudget extends YieldBudget {
  asked = 0

  override run(): Promise<void> | undefined {
    this.asked += 1
    return super.run()
  }
}

/** A session with one unfetched managed name and stored functions. */
function planningSession(bodies: Record<string, string>, size = 0): SessionState {
  const session = new SessionState({ sessionId: 's' })
  for (const key of ['TOKEN', ...Array.from({ length: size }, (_, at) => `P${String(at)}`)]) {
    session.vars.set(key, {
      ...makeVar(),
      managed: { source: 'fake', ref: 'r', key, eager: false },
    })
  }
  for (const [name, body] of Object.entries(bodies)) {
    session.functions[name] = `${name}() {\n${body}}`
  }
  return session
}

async function plan(
  session: SessionState,
  line: string,
  budget = new YieldBudget(),
  read = (nodes: TSNodeLike[]): TSNodeLike[] => nodes,
): Promise<ReadonlySet<string>> {
  const nodes = await lineNodes(parse(line), session, budget)
  return fillNames(session, read(nodes), false, new Set(), budget)
}

const repeat = (count: number, line: (at: number) => string): string =>
  Array.from({ length: count }, (_, at) => line(at)).join('')

/** Assignments that lead `x{length}` back to `x0`. */
const chain = (length: number): string =>
  `x0=1\n${repeat(length, (at) => `x${String(at + 1)}=x${String(at)}\n`)}`

/** Assignments that lead each `x` to its own managed name and the next. */
const managedChain = (length: number): string =>
  repeat(length, (at) => `x${String(at)}=P${String(at)}+x${String(at + 1)}\n`)

const LONG_BODIES: Record<string, (size: number) => Record<string, string>> = {
  assignments: (n) => ({ big: 'x=1\n'.repeat(n) }),
  'assignments after a command': (n) => ({ big: `cat /dev/null\n${'x=1\n'.repeat(n)}` }),
  'values and reads of one name': (n) => ({
    big: repeat(n, (at) => `x=${String(at)}\n`) + ': $((x))\n'.repeat(n),
  }),
  'reads of a chain': (n) => ({ big: chain(n) + `: $((x${String(n)}))\n`.repeat(n) }),
  'masked reads of a chain': (n) => ({
    big: chain(n) + `{ y=1; : $((x${String(n)})); }\n`.repeat(n),
  }),
  'one read of a chain through many managed names': (n) => ({
    big: managedChain(n) + ': $((x0))\n',
  }),
  'many reads of a chain to one managed name': (n) => ({
    big:
      'x0=TOKEN\n' +
      repeat(n, (at) => `x${String(at + 1)}=x${String(at)}\n`) +
      repeat(n, (at) => `: $((x${String(at)}))\n`),
  }),
  'one read of every name that leads to a managed one': (n) => ({
    big:
      managedChain(n) +
      `: $((${Array.from({ length: n }, (_, at) => `x${String(at)}`).join(' + ')}))\n`,
  }),
  'a read of each name that leads to a managed one': (n) => ({
    big: managedChain(n) + repeat(n, (at) => `: $((x${String(n - 1 - at)}))\n`),
  }),
  'values that each read the last, after their mask': (n) => ({
    big: 'TOKEN=1\nx0=$((TOKEN))\n' + repeat(n, (at) => `x${String(at + 1)}=$((x${String(at)}))\n`),
  }),
  'functions reading a chain': (n) => ({
    big: chain(n) + repeat(n, (at) => `f${String(at)}\n`),
    ...Object.fromEntries(
      Array.from({ length: n }, (_, at) => [`f${String(at)}`, `: $((x${String(n)}))\n`]),
    ),
  }),
}

/**
 * A stored statement seen through `fields`, which answers what a test
 * changes of it and, as `parent`, of the nodes it stands in.
 */
function seen(
  node: TSNodeLike,
  fields: (node: TSNodeLike, field: string | symbol) => unknown,
): TSNodeLike {
  return new Proxy(node, {
    get: (target, field) => {
      if (field === 'parent') {
        return target.parent == null ? null : seen(target.parent, fields)
      }
      const value = fields(target, field)
      return typeof value === 'function' ? (value.bind(target) as unknown) : value
    },
  })
}

describe('planning a long stored body', () => {
  it.each(Object.keys(LONG_BODIES))('grows with it, not its square: %s', async (shape) => {
    const asked: number[] = []
    for (const size of [100, 200]) {
      const budget = new CountingBudget()
      await plan(planningSession(LONG_BODIES[shape]?.(size) ?? {}, size), 'big', budget)
      asked.push(budget.asked)
    }
    const [small = 0, large = 0] = asked
    expect(small).toBeGreaterThan(100)
    expect(large).toBeLessThanOrEqual(2.1 * small)
  })

  // One as the name is followed, one as what it stands for is looked up.
  it('takes a turn for each name arithmetic follows', async () => {
    const asked: number[] = []
    for (const size of [100, 200]) {
      const budget = new CountingBudget()
      const names = Array.from({ length: size }, (_, at) => `x${String(at)}`)
      await plan(planningSession({ f: `: $((${names.join(' + ')}))\n` }), 'f', budget)
      asked.push(budget.asked)
    }
    const [small = 0, large = 0] = asked
    expect(large - small).toBe(2 * 100)
  })

  it('takes a turn for each function a statement names', async () => {
    const budget = new CountingBudget()
    const asked: number[] = []
    const names = Array.from({ length: 20 }, (_, at) => `f${String(at)}`)
    const session = planningSession(Object.fromEntries(names.map((name) => [name, 'x=1\n'])))
    session.functions = new Proxy(session.functions, {
      get: (stored, name) => {
        asked.push(budget.asked)
        return Reflect.get(stored, name) as unknown
      },
    })
    await lineNodes(parse(`{ ${names.join('; ')}; }`), session, budget)
    expect(asked).toHaveLength(20)
    expect(new Set(asked).size).toBe(20)
  })

  // The first read follows x to every managed name. Each later one asks for one
  // turn, beside one for its command word and one for its statement in each of
  // the plan's passes.
  it('does not follow a name arithmetic followed again', async () => {
    const asked: number[] = []
    for (const reads of [1, 101]) {
      const body = repeat(50, (at) => `x=P${String(at)}\n`) + ': $((x))\n'.repeat(reads)
      const budget = new CountingBudget()
      expect((await plan(planningSession({ f: body }, 50), 'f', budget)).size).toBe(50)
      asked.push(budget.asked)
    }
    const [once = 0, often = 0] = asked
    const passes = 4
    expect(often - once).toBe(100 * (passes + 2))
  })

  it.each(['', 'cat /dev/null\n'])("reads the body's statements once after %j", async (first) => {
    let reads = 0
    const counted = (node: TSNodeLike, field: string | symbol): unknown => {
      if (field === 'children' && node.type === 'compound_statement') reads += 1
      return Reflect.get(node, field)
    }
    const session = planningSession({ big: first + 'x=1\n'.repeat(20) })
    await plan(session, 'big', new YieldBudget(), (nodes) =>
      nodes.map((node, at) => (at === 0 ? node : seen(node, counted))),
    )
    expect(reads).toBe(1)
  })

  it.each([
    ['none', []],
    ['startIndex', ['TOKEN']],
    ['endIndex', ['TOKEN']],
  ])('fetches a name whose mask it cannot place, a node missing %s', async (missing, names) => {
    const without = (node: TSNodeLike, field: string | symbol): unknown => {
      if (field === missing) return undefined
      if (field === 'children') return node.children.map((child) => seen(child, without))
      return Reflect.get(node, field)
    }
    const session = planningSession({ f: 'TOKEN=1\n: $TOKEN\n' })
    const planned = await plan(session, 'f', new YieldBudget(), (nodes) =>
      nodes.map((node, at) => (at === 0 ? node : seen(node, without))),
    )
    expect([...planned]).toEqual(names)
  })

  it.each([
    ['f', []],
    ['f; g', ['TOKEN']],
  ])('keeps the masks of bodies that carry no id apart: %s', async (line, names) => {
    const without = (node: TSNodeLike, field: string | symbol): unknown =>
      field === 'id' && node.type === 'compound_statement' ? undefined : Reflect.get(node, field)
    const session = planningSession({ f: 'TOKEN=1\n: $TOKEN\n', g: ': a word\n: $TOKEN\n' })
    const planned = await plan(session, line, new YieldBudget(), (nodes) =>
      nodes.map((node, at) => (at === 0 ? node : seen(node, without))),
    )
    expect([...planned]).toEqual(names)
  })

  it('fetches an arithmetic read through a nameref', async () => {
    const session = planningSession({ f: 'TOKEN=1\n: $((x))\n' })
    session.vars.set('ref', makeVar('TOKEN', new Set([VarAttr.Nameref])))
    session.vars.set('x', makeVar('ref'))
    expect(await plan(session, 'f')).toEqual(new Set(['TOKEN']))
  })

  // The clock stands still while planning computes, so the call bound is
  // what gives the peer its turn.
  it('lets a ready peer run', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    try {
      const session = planningSession({ big: 'x=1\n'.repeat(2400) })
      const budget = new YieldBudget()
      const nodes = await lineNodes(parse('big'), session, budget)
      const order: string[] = []
      setImmediate(() => order.push('peer'))
      await fillNames(session, nodes, false, new Set(), budget)
      order.push('planned')
      expect(order).toEqual(['peer', 'planned'])
    } finally {
      clock.mockRestore()
    }
  })

  // The turns planning asks for are its own: short of its bound it takes
  // none, and the write after it still counts as the job's first work.
  it('keeps a job that plans ahead of what its line runs next', async () => {
    const { fetch } = countingSource({ TOKEN: 't0' })
    registerSecrets('fake-job', FakeConfig, fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-job', ref: 'r' } })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100)
    try {
      await ws.shell(`f() {\n${'x=1\n'.repeat(500)}}`)
      await ws.shell("eval 'echo hi > /a; f' &")
      expect(stdoutStr(await ws.shell('cat /a; wait'))).toBe('hi\n')
    } finally {
      clock.mockRestore()
      await ws.close()
    }
  })
})

// What a statement reads before a mask, or past one that is not its own, is
// the standing value; what it reads after its own mask is not.
describe('a stored statement reads past the masks before it', () => {
  it.each<[string[], string, string[]]>([
    [['f() { y=~; HOME=/b; : $y; }'], 'f', ['home']],
    [['f() { HOME=/b; y=~; : $y; }'], 'f', []],
    [['f() { y=$((x)); TOKEN=1; : $y; }'], 'f', ['token']],
    [['f() { TOKEN=1; y=$((x)); : $y; }'], 'f', []],
    [['f() { { TOKEN=1; : $((x)); }; }'], 'f', []],
    [['f() { { TOKEN=1; : $((x)); }; : $((x)); }'], 'f', ['token']],
    [['f() { TOKEN=1; : $((x)); }'], 'f', []],
    [['f() { TOKEN=1; : $((x)); }', 'g() { : $((x)); }'], 'f; g', ['token']],
    [['a=x; b=x', 'f() { { TOKEN=1; : $((a)); }; : $((b)); }'], 'f', ['token']],
    [['a=x', 'f() { TOKEN=1; : $((x)); : $((a)); g; }', 'g() { : $((a)); }'], 'f', ['token']],
  ])('%j then %s fetches %j', async (setup, line, fetched) => {
    const { calls, fetch } = countingSource({ TOKEN: '5', HOME: '/h' })
    registerSecrets('fake-stored', FakeConfig, fetch)
    const ws = makeWs({
      TOKEN: { from: 'fake-stored', ref: 'token', key: 'TOKEN' },
      HOME: { from: 'fake-stored', ref: 'home', key: 'HOME' },
    })
    try {
      for (const text of ['x=TOKEN', ...setup]) await ws.shell(text)
      expect(calls).toEqual([])
      expect((await ws.shell(line)).exitCode).toBe(0)
      expect(calls).toEqual(fetched)
    } finally {
      await ws.close()
    }
  })
})

// The line reads TOKEN in either state, so TOKEN is fetched whichever turn of
// planning the host first writes on, and however often it writes one state and
// puts the other back.
it.each<['variables' | 'functions' | 'saved aliases', string, Record<string, string>[]]>([
  [
    'variables',
    'echo $((a))',
    [
      { a: 'b', b: 'TOKEN' },
      { a: 'TOKEN', b: '1' },
    ],
  ],
  [
    'functions',
    'g; h',
    [
      { f: 'echo $TOKEN', g: ':' },
      { f: ':', g: 'echo $TOKEN' },
    ],
  ],
  [
    'saved aliases',
    'g; h',
    [
      { f: 'echo $TOKEN', g: ':' },
      { f: ':', g: 'echo $TOKEN' },
    ],
  ],
])('a host write never mixes two states into one plan: %s', async (kind, line, states) => {
  const { calls, fetch } = countingSource({ TOKEN: '7' })
  let asked = 0
  let planned = 0
  let writeFrom = 0
  let session: SessionState | null = null
  registerSecrets('fake-written', FakeConfig, (config, ref) => {
    planned = Math.max(planned, asked)
    writeFrom = 0
    return fetch(config, ref)
  })
  const write = (state: number): void => {
    if (session === null) return
    for (const [name, value] of Object.entries(states[state] ?? {})) {
      const site = session.functionSites.get(name)
      if (kind === 'variables') {
        session.vars.set(name, makeVar(value))
      } else if (kind === 'functions') {
        session.functions[name] = `${name}() { ${value}; }`
      } else if (site !== undefined) {
        session.functionSites.set(name, { ...site, aliases: { al: value } })
      }
    }
  }
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const run = YieldBudget.prototype.run
  const spy = vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (
    this: YieldBudget,
  ) {
    asked += 1
    if (writeFrom > 0 && asked >= writeFrom) write((asked - writeFrom + 1) % 2)
    return run.call(this)
  })
  try {
    for (let at = 0; at <= planned; at++) {
      const ws = makeWs({ TOKEN: { from: 'fake-written', ref: 'r' } })
      try {
        await ws.shell('f() { al; }; g() { al; }; h() { f; }')
        session = ws.getSession(ws.defaultSessionId)
        write(0)
        calls.length = 0
        asked = 0
        writeFrom = at
        expect(stdoutStr(await ws.shell(line))).toBe('7\n')
        expect(calls).toEqual(['r'])
      } finally {
        await ws.close()
      }
    }
    expect(planned).toBeGreaterThan(10)
  } finally {
    spy.mockRestore()
  }
})

it("a plan's session keeps what the line's session held", () => {
  const session = planningSession({ f: ':\n' })
  session.aliases.a = 'then'
  session.shopts.expand_aliases = true
  const held = sessionToPlan(session)
  try {
    session.vars.set('TOKEN', makeVar('now'))
    session.functions.f = 'f() { now; }'
    session.aliases.a = 'now'
    session.shopts.expand_aliases = false
    expect(held.vars.get('TOKEN')?.value).toBeNull()
    expect(held.functions.f).toBe('f() {\n:\n}')
    expect(held.aliases.a).toBe('then')
    expect(held.shopts.expand_aliases).toBe(true)
  } finally {
    held.vars.shell.close()
  }
})

// Planning checks the signal at every turn it asks for, so an abort at any of
// them ends the line there, a line `eval` runs included: nothing is fetched,
// nothing runs, and the caller finds its reason.
it.each([
  ['big', 'its caller'],
  ['eval big', 'its caller'],
  ['big', 'its session'],
])('an abort at any turn of planning ends the line: %s, by %s', async (line, by) => {
  const { calls, fetch } = countingSource({ TOKEN: 't0' })
  const reason = new Error('the caller left')
  let asked = 0
  let asksBeforeFetch = 0
  let abortAt = 0
  let controller = new AbortController()
  let stop = (): void => undefined
  registerSecrets('fake-aborted', FakeConfig, (config, ref) => {
    asksBeforeFetch = asked
    return fetch(config, ref)
  })
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const run = YieldBudget.prototype.run
  const spy = vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (
    this: YieldBudget,
  ) {
    asked += 1
    if (asked === abortAt) stop()
    return run.call(this)
  })
  const body = `big() {\necho effect > /made\n${'x=1\n'.repeat(4)}echo $TOKEN\n}`
  const logs = captureLogs()
  const fresh = async (): Promise<Workspace> => {
    const ws = makeWs({ TOKEN: { from: 'fake-aborted', ref: 'r' } })
    await ws.shell(body)
    await ws.shell('(exit 7)')
    asked = 0
    calls.length = 0
    controller = new AbortController()
    stop = () => {
      if (by === 'its caller') controller.abort(reason)
      else void ws.cancel()
    }
    return ws
  }
  try {
    const whole = await fresh()
    await whole.shell(line, { signal: controller.signal })
    await whole.close()
    const total = asksBeforeFetch
    expect(total).toBeGreaterThan(20)
    for (let at = 1; at <= total; at++) {
      const ws = await fresh()
      try {
        abortAt = at
        await expect(ws.shell(line, { signal: controller.signal })).rejects.toMatchObject({
          name: 'AbortError',
          ...(by === 'its caller' && { cause: reason }),
        })
        abortAt = 0
        expect(calls).toEqual([])
        expect(stdoutStr(await ws.shell('echo $?'))).toBe('7\n')
        expect((await ws.shell('test -e /made')).exitCode).toBe(1)
        expect(stdoutStr(await ws.shell('echo $TOKEN'))).toBe('t0\n')
        // Every line the observer saw start, it saw end, the aborted one with
        // its status. The first turn comes before the line is recorded.
        const events = await ws.observer.events()
        const ended = events.filter(({ type }) => type === EVENT_RESULT)
        expect(events.filter(({ type }) => type === EVENT_COMMAND)).toHaveLength(ended.length)
        expect(ended.map((event) => event.exit_code)).toEqual([
          0,
          7,
          ...(at === 1 ? [] : [130]),
          0,
          1,
          0,
        ])
      } finally {
        await ws.close()
      }
    }
    // A caller's reason is the caller's: it never reaches the host's log.
    expect(logs.records.filter(({ message }) => message.includes(reason.message))).toEqual([])
  } finally {
    logs.restore()
    spy.mockRestore()
  }
})

// The store refuses the end of the line's history entry. The line is still
// recorded as stopped, not as one the store's error failed.
it.each(['its caller', 'its session', 'a signal'])(
  'a line stopped by %s says so when its end is not recorded',
  async (by) => {
    registerSecrets('fake-unrecorded', FakeConfig, countingSource({ TOKEN: 't0' }).fetch)
    const ws = makeWs({ TOKEN: { from: 'fake-unrecorded', ref: 'r' } })
    await ws.shell(`big() {\n${'x=1\n'.repeat(20)}}`)
    const controller = new AbortController()
    const reason = new Error('the caller left')
    const stop = (): void => {
      if (by === 'its caller') controller.abort(reason)
      else if (by === 'its session') void ws.cancel()
      else for (const process of ws.processTable.live()) process.terminate(9)
    }
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const run = YieldBudget.prototype.run
    let asked = 0
    const spy = vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (
      this: YieldBudget,
    ) {
      asked += 1
      if (asked === 10) stop()
      return run.call(this)
    })
    const failed = vi.spyOn(ws.observer, 'logResult').mockRejectedValueOnce(new Error('no room'))
    const logs = captureLogs()
    try {
      const line = ws.shell('big', { signal: controller.signal })
      if (by === 'a signal') expect((await line).exitCode).toBe(137)
      else {
        const cause = by === 'its caller' ? { cause: reason } : {}
        await expect(line).rejects.toMatchObject({ name: 'AbortError', ...cause })
      }
      expect(failed).toHaveBeenCalledOnce()
      expect(ws.processTable.records().at(-1)).toMatchObject({ exit: 137, signal: 9, error: null })
      const exit = by === 'a signal' ? 137 : 128 + LINE_STOP_SIGNAL
      expect(ws.lineTable.lines().at(-1)).toMatchObject({ exit, error: null })
      // The store's error can quote a signed address.
      expect(logs.records).toEqual([
        {
          name: 'mirage.workspace.workspace.execute',
          level: 'debug',
          message: 'the end of a stopped line was not recorded',
        },
      ])
    } finally {
      logs.restore()
      failed.mockRestore()
      spy.mockRestore()
      await ws.close()
    }
  },
)

// The line is judged first, then planned, each asking about both commands. The
// host drops the function and puts the same text back during the plan's first
// question, so the definition the body was planned under is gone. The plan asks
// about `printenv` where its gate will look, and the gate spends that answer.
it('an approval names the definition as it is once the question before it was answered', async () => {
  const { calls, fetch } = countingSource({ TOKEN: 't0' })
  registerSecrets('fake-replaced', FakeConfig, fetch)
  const held: { session?: SessionState } = {}
  const ws = makeWs(
    { TOKEN: { from: 'fake-replaced', ref: 'r' } },
    SessionProfile({
      commands: {
        true: { decision: 'ask', reason: 'asked' },
        printenv: { decision: 'ask', reason: 'asked' },
      },
    }),
    (record) => {
      calls.push(record.command)
      const source = held.session?.functions.f
      if (calls.length === 3 && source !== undefined) {
        held.session?.removeFunction('f')
        if (held.session !== undefined) held.session.functions.f = source
      }
      return Promise.resolve({ ...record, outcome: Outcome.ALLOW })
    },
  )
  try {
    await ws.shell('f() { true; printenv TOKEN; }')
    held.session = ws.getSession(ws.defaultSessionId)
    expect(stdoutStr(await ws.shell('f'))).toBe('t0\n')
    expect(calls).toEqual(['true', 'printenv', 'true', 'printenv', 'r', 'true'])
  } finally {
    await ws.close()
  }
})

it('a CLI that a fetch uncovers gets its value', async () => {
  const { calls, fetch } = countingSource({ A: '1', CLI_ROOT: 'r0' })
  const held: { session?: SessionState } = {}
  registerSecrets('fake-uncovered', FakeConfig, (config, ref) => {
    held.session?.removeFunction('probe')
    return fetch(config, ref)
  })
  const ws = makeWs({
    A: { from: 'fake-uncovered', ref: 'a', key: 'A' },
    CLI_ROOT: { from: 'fake-uncovered', ref: 'root' },
  })
  try {
    await installProbe(ws)
    await ws.shell('probe() { :; }')
    held.session = ws.getSession(ws.defaultSessionId)
    const io = await ws.shell('echo "$A"; probe')
    expect(stdoutStr(io)).toBe('1\nr0\n')
    expect(calls).toEqual(['a', 'root'])
  } finally {
    await ws.close()
  }
})

it.each([
  ["f() { eval 'return 3'; }; f", 3],
  ["(eval 'exit 4')", 4],
])('a line that leaves through eval logs no failure: %s', async (line, exitCode) => {
  const ws = makeWs({})
  const logs = captureLogs()
  try {
    expect((await ws.shell(line)).exitCode).toBe(exitCode)
    expect(logs.records).toEqual([])
  } finally {
    logs.restore()
    await ws.close()
  }
})

it('a line aborted while its stored body is read is stopped, not failed', async () => {
  registerSecrets('fake-stopped', FakeConfig, countingSource({ TOKEN: 't0' }).fetch)
  const ws = makeWs({ TOKEN: { from: 'fake-stopped', ref: 'r' } })
  await ws.shell(`big() {\n${'x=1\n'.repeat(20)}}`)
  const controller = new AbortController()
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const run = YieldBudget.prototype.run
  let asked = 0
  const spy = vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (
    this: YieldBudget,
  ) {
    asked += 1
    if (asked === 10) controller.abort(new Error('the caller left'))
    return run.call(this)
  })
  try {
    await expect(ws.shell('big', { signal: controller.signal })).rejects.toThrow()
    expect(asked).toBe(10)
    expect(ws.lineTable.lines().at(-1)).toMatchObject({ signal: LINE_STOP_SIGNAL, error: null })
    expect(ws.processTable.records().filter(({ error }) => error !== null)).toEqual([])
  } finally {
    spy.mockRestore()
    await ws.close()
  }
})

it('a CLI refused in a stored body drops only its own reads', async () => {
  const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', TOKEN: 't0' })
  registerSecrets('fake-body-cli', FakeConfig, fetch)
  const ws = makeWs(
    {
      CLI_ROOT: { from: 'fake-body-cli', ref: 'root' },
      TOKEN: { from: 'fake-body-cli', ref: 'token' },
    },
    SessionProfile({ commands: { probe: 'deny' } }),
  )
  try {
    ws.registerCli('probe', probeCli())
    ws.getSession(ws.defaultSessionId).functions.f = 'f() { probe; echo "$TOKEN"; }'
    expect(stdoutStr(await ws.shell('f'))).toBe('t0\n')
    expect(calls).toEqual(['token'])
  } finally {
    await ws.close()
  }
})

type Act = (ws: Workspace) => Promise<void> | void

// Runs a line, calling `acts.get(n)` at its nth turn. Returns its turns.
async function runActing(
  ws: Workspace,
  line: string,
  acts: ReadonlyMap<number, Act>,
  owners: YieldBudget[] = [],
): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const run = YieldBudget.prototype.run
  let turns = 0
  const spy = vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(async function (
    this: YieldBudget,
  ) {
    turns += 1
    owners.push(this)
    await acts.get(turns)?.(ws)
    await run.call(this)
  })
  try {
    await ws.shell(line)
  } finally {
    spy.mockRestore()
  }
  return turns
}

const installProbe: Act = (ws) => {
  ws.registerCli('probe', probeCli(FakeConfig), {})
}

const uninstallProbe: Act = (ws) => ws.unregisterCli('probe')

const cliReading = (env?: string): CLI => {
  const token = new Argument('--token', env === undefined ? {} : { env })
  const spec = new CommandSpec({ name: 'probe', arguments: [token] })
  return new CLI({ spec, handlers: { '': new CLIHandler({ fn: printToken }) } })
}

const installOther: Act = (ws) => {
  ws.registerCli('probe', cliReading('OTHER_ROOT'))
}

const replaceProbe: Act = async (ws) => {
  await uninstallProbe(ws)
  await installOther(ws)
}

const rewriteBody: Act = (ws) => {
  ws.getSession(ws.defaultSessionId).functions.f = 'f() { : $OTHER_ROOT; }'
}

const pointX: Act = (ws) => {
  ws.getSession(ws.defaultSessionId).vars.set('x', makeVar('OTHER_ROOT'))
}

const shadowProbe: Act = (ws) => {
  ws.getSession(ws.defaultSessionId).functions.probe = 'probe() { x=1; }'
}

const uncoverProbe: Act = (ws) => {
  delete ws.getSession(ws.defaultSessionId).functions.probe
}

// The profile leaves the CLI out, and refuses printenv. While a function runs in
// the CLI's place, the policy pass judges that and lets it through. `again`
// installs the CLI anew two turns later, once the pass is over.
it.each<[string, string | null, string, Act, boolean]>([
  ['uninstalled', 'x=1', 'nice probe', uninstallProbe, false],
  ['installed anew', 'x=1', 'nice probe', uninstallProbe, true],
  ['installed anew past a refusal', 'printenv CLI_ROOT', 'nice probe', uninstallProbe, true],
  ['shadowed', null, 'probe', shadowProbe, false],
  ['uncovered', 'printenv CLI_ROOT', 'probe', uncoverProbe, false],
])('a CLI %s during the plan is never fetched for', async (_how, body, line, replace, again) => {
  const { calls, fetch } = countingSource({ CLI_ROOT: 'r0' })
  registerSecrets('fake-gone', FakeConfig, fetch)
  const turnsReplacedAt = async (at: number): Promise<number> => {
    const ws = makeWs(
      { CLI_ROOT: { from: 'fake-gone', ref: 'root' } },
      SessionProfile({
        paths: { hide: ['/secret'] },
        commands: { '*': 'allow', printenv: 'deny' },
      }),
    )
    try {
      await installProbe(ws)
      if (body !== null) {
        ws.getSession(ws.defaultSessionId).functions.probe = `probe() { ${body}; }`
      }
      const acts = new Map([[at, replace]])
      if (again && at > 0) acts.set(at + 2, installProbe)
      return await runActing(ws, line, acts)
    } finally {
      await ws.close()
    }
  }
  const alone = await turnsReplacedAt(0)
  expect(alone).toBeGreaterThan(1)
  for (let at = 1; at <= alone; at++) {
    await turnsReplacedAt(at)
    expect(calls, String(at)).toEqual([])
  }
})

// The host puts another CLI in the first one's place before it answers the
// question, or while the first one's value is fetched. The policies judge that
// one too, on the same approval.
it.each<[string, string[]]>([
  ['ask', ['ask', 'other']],
  ['root', ['ask', 'root', 'other']],
])('a CLI replaced while its line waits gets its value: %s', async (wait, waits) => {
  const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', OTHER_ROOT: 'o0' })
  registerSecrets('fake-asked', FakeConfig, async (config, ref) => {
    if (ref === wait) await replaceProbe(ws)
    return fetch(config, ref)
  })
  const ws = makeWs(
    {
      CLI_ROOT: { from: 'fake-asked', ref: 'root' },
      OTHER_ROOT: { from: 'fake-asked', ref: 'other' },
    },
    SessionProfile({ commands: { probe: { decision: 'ask', reason: 'probe needs sign-off' } } }),
    async (record) => {
      calls.push('ask')
      if (wait === 'ask') await replaceProbe(ws)
      return { ...record, outcome: Outcome.ALLOW }
    },
  )
  try {
    ws.registerCli('probe', probeCli())
    const io = await ws.shell('probe')
    expect(stdoutStr(io)).toBe('o0\n')
    expect(calls).toEqual(waits)
    expect(ws.decisions.pending()).toEqual([])
  } finally {
    await ws.close()
  }
})

// The first plan has a name to fetch, so a second one follows. The plans and the
// policy pass take their turns from one budget, the one with the most. After them,
// nothing is fetched for.
it('a body rewritten around a fetch is fetched for', async () => {
  const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', OTHER_ROOT: 'o0' })
  registerSecrets('fake-around', FakeConfig, fetch)
  const turnsRewrittenAt = async (at: number, owners?: YieldBudget[]): Promise<void> => {
    calls.length = 0
    const ws = makeWs({
      CLI_ROOT: { from: 'fake-around', ref: 'root' },
      OTHER_ROOT: { from: 'fake-around', ref: 'other' },
    })
    try {
      ws.getSession(ws.defaultSessionId).functions.f = 'f() { : $CLI_ROOT; }'
      await runActing(ws, "[ -n '' ] && f", new Map([[at, rewriteBody]]), owners)
    } finally {
      await ws.close()
    }
  }
  const owners: YieldBudget[] = []
  await turnsRewrittenAt(0, owners)
  expect(calls).toEqual(['root'])
  const turnsOf = (budget: YieldBudget): number => owners.filter((o) => o === budget).length
  const plan = owners.reduce((most, owner) => (turnsOf(owner) > turnsOf(most) ? owner : most))
  for (const [i, owner] of owners.entries()) {
    await turnsRewrittenAt(i + 1)
    if (owner === plan) expect(calls, String(i + 1)).toContain('other')
  }
})

// At a turn of the plan the body becomes one that reads nothing, so the line is
// planned again without turns. A microtask of the host can still run at an await
// there, and rewrites the body once more.
it('a body rewritten while the line is planned again is fetched for', async () => {
  const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', OTHER_ROOT: 'o0' })
  registerSecrets('fake-again', FakeConfig, fetch)
  const readNothing: Act = (ws) => {
    ws.getSession(ws.defaultSessionId).functions.f = 'f() { :; }'
  }
  const awaitsRewrittenAt = async (
    turn: number,
    at: number,
    owners?: YieldBudget[],
  ): Promise<number> => {
    calls.length = 0
    let awaits = 0
    const ws = makeWs({
      CLI_ROOT: { from: 'fake-again', ref: 'root' },
      OTHER_ROOT: { from: 'fake-again', ref: 'other' },
    })
    const again = vi.spyOn(AtOnce.prototype, 'run').mockImplementation(() => {
      awaits += 1
      if (awaits === at) void rewriteBody(ws)
      return undefined
    })
    try {
      ws.getSession(ws.defaultSessionId).functions.f = 'f() { : $CLI_ROOT; }'
      await runActing(ws, "[ -n '' ] && f", new Map([[turn, readNothing]]), owners)
    } finally {
      again.mockRestore()
      await ws.close()
    }
    return awaits
  }
  const owners: YieldBudget[] = []
  await awaitsRewrittenAt(0, 0, owners)
  const turnsOf = (budget: YieldBudget): number => owners.filter((o) => o === budget).length
  const plan = owners.reduce((most, owner) => (turnsOf(owner) > turnsOf(most) ? owner : most))
  const turn = owners.indexOf(plan) + 1
  const alone = await awaitsRewrittenAt(turn, 0)
  expect(alone).toBeGreaterThan(0)
  expect(calls).toEqual([])
  for (let at = 1; at <= alone; at++) {
    await awaitsRewrittenAt(turn, at)
    expect(calls, String(at)).toContain('other')
  }
})

// At each of the first 300 turns, the plan's and the pass's, another probe takes the
// place of the last. The line is planned, never run.
it('a CLI replaced in every policy pass does not hold the line', async () => {
  const { calls, fetch } = countingSource({ CLI_ROOT: 'r0', OTHER_ROOT: 'o0' })
  registerSecrets('fake-every', FakeConfig, fetch)
  let replaced = 0
  const replace: Act = async (ws) => {
    replaced += 1
    await ws.unregisterCli('probe')
    ws.registerCli('probe', cliReading(replaced % 2 === 1 ? 'OTHER_ROOT' : 'CLI_ROOT'))
  }
  const ws = makeWs({
    CLI_ROOT: { from: 'fake-every', ref: 'root' },
    OTHER_ROOT: { from: 'fake-every', ref: 'other' },
  })
  try {
    ws.registerCli('probe', cliReading('CLI_ROOT'))
    ws.getSession(ws.defaultSessionId).functions.f = 'f() { probe; }'
    const acts = new Map(Array.from({ length: 300 }, (_, i): [number, Act] => [i + 1, replace]))
    expect(await runActing(ws, "[ -n '' ] && f", acts)).toBeLessThan(300)
  } finally {
    await ws.close()
  }
  expect(calls).not.toEqual([])
})

// The refusal of printenv has the line planned again. The host uninstalls the CLI
// at each turn, those of the second plan too.
it('a source is never asked for a CLI that is gone', async () => {
  let gone = false
  const asked: boolean[] = []
  registerSecrets('fake-left', FakeConfig, () => {
    asked.push(gone)
    return Promise.resolve({ fields: { CLI_ROOT: 'r0' } })
  })
  const uninstall: Act = async (ws) => {
    gone = true
    await ws.unregisterCli('probe')
  }
  const turnsUninstalledAt = async (at: number): Promise<number> => {
    gone = false
    const ws = makeWs(
      {
        CLI_ROOT: { from: 'fake-left', ref: 'root' },
        TOKEN: { from: 'fake-left', ref: 'token' },
      },
      SessionProfile({ commands: { '*': 'allow', printenv: 'deny' } }),
    )
    try {
      ws.registerCli('probe', probeCli())
      ws.getSession(ws.defaultSessionId).functions.f = 'f() { printenv TOKEN; probe; }'
      return await runActing(ws, "[ -n '' ] && f", new Map([[at, uninstall]]))
    } finally {
      await ws.close()
    }
  }
  const alone = await turnsUninstalledAt(0)
  expect(asked).toEqual([false])
  for (let at = 1; at <= alone; at++) {
    await turnsUninstalledAt(at)
    expect(asked, String(at)).not.toContain(true)
  }
})

// The body is planned and never run: a CLI that runs cannot be uninstalled before
// it ends. The plan takes its turns from one budget, the one with the most. After
// the plan, nothing is fetched for.
it.each<[string, CLI | null, Act]>([
  ['CLI replaced', cliReading('CLI_ROOT'), replaceProbe],
  ['CLI replaced, read nothing', cliReading(), replaceProbe],
  ['CLI installed', null, installOther],
  ['body rewritten', null, rewriteBody],
  ['variable written', null, pointX],
])(
  'what the host changes at any turn of the plan is fetched for: %s',
  async (_name, first, act) => {
    let seen: string[] = []
    let replaced = false
    registerSecrets('fake-two', FakeConfig, (_config, ref) => {
      seen.push(`${ref} ${replaced ? 'after' : 'before'}`)
      return Promise.resolve({ fields: { CLI_ROOT: 'r0', OTHER_ROOT: 'o0' } })
    })
    const replace: Act = async (ws) => {
      await act(ws)
      replaced = true
    }
    const turnsReplacedAt = async (at: number, owners?: YieldBudget[]): Promise<number> => {
      replaced = false
      seen = []
      const ws = makeWs({
        CLI_ROOT: { from: 'fake-two', ref: 'root' },
        OTHER_ROOT: { from: 'fake-two', ref: 'other' },
      })
      try {
        if (first !== null) ws.registerCli('probe', first)
        ws.getSession(ws.defaultSessionId).functions.f = 'f() { probe; probe; : $((x)); }'
        return await runActing(ws, "[ -n '' ] && f", new Map([[at, replace]]), owners)
      } finally {
        await ws.close()
      }
    }
    const owners: YieldBudget[] = []
    await turnsReplacedAt(0, owners)
    const turnsOf = (budget: YieldBudget): number => owners.filter((o) => o === budget).length
    const plan = owners.reduce((most, owner) => (turnsOf(owner) > turnsOf(most) ? owner : most))
    for (const [i, owner] of owners.entries()) {
      await turnsReplacedAt(i + 1)
      expect(['root before', 'other after'], String(i + 1)).toEqual(expect.arrayContaining(seen))
      if (owner === plan) expect(seen, String(i + 1)).toContain('other after')
    }
  },
)

// Only a fetch needs the answer before the command runs.
it('no one is asked about a replaced CLI that reads nothing', async () => {
  registerSecrets('fake-unasked', FakeConfig, countingSource({ TOKEN: 't0' }).fetch)
  const asked: Decision[] = []
  const replace: Act = async (ws) => {
    await ws.unregisterCli('probe')
    ws.registerCli('probe', cliReading())
  }
  const turnsReplacedAt = async (at: number): Promise<number> => {
    const ws = makeWs(
      { TOKEN: { from: 'fake-unasked', ref: 'r' } },
      SessionProfile({ commands: { probe: { decision: 'ask', reason: 'why' } } }),
      (record) => {
        asked.push(record)
        return Promise.resolve({ ...record, outcome: Outcome.ALLOW })
      },
    )
    try {
      ws.registerCli('probe', cliReading())
      ws.getSession(ws.defaultSessionId).functions.f = 'f() { probe; }'
      return await runActing(ws, "[ -n '' ] && f", new Map([[at, replace]]))
    } finally {
      await ws.close()
    }
  }
  const alone = await turnsReplacedAt(0)
  for (let at = 1; at <= alone; at++) {
    await turnsReplacedAt(at)
    expect(asked, String(at)).toEqual([])
  }
})

it('a CLI that comes and goes during the plan is not fetched for', async () => {
  const source = countingSource({ OTHER_ROOT: 'o0' })
  registerSecrets('fake-gone', FakeConfig, source.fetch)
  const turnsInstalledAt = async (at: number): Promise<number> => {
    const ws = makeWs({ OTHER_ROOT: { from: 'fake-gone', ref: 'other' } })
    try {
      ws.getSession(ws.defaultSessionId).functions.f = 'f() { probe; probe; }'
      const acts = new Map<number, Act>([
        [at, installOther],
        [at + 1, uninstallProbe],
      ])
      return await runActing(ws, "[ -n '' ] && f", acts)
    } finally {
      await ws.close()
    }
  }
  const alone = await turnsInstalledAt(-1)
  for (let at = 1; at < alone; at++) {
    await turnsInstalledAt(at)
    expect(source.calls, String(at)).toEqual([])
  }
})

// A second plan takes no turn, so it would hold up every other session.
it.each(['f', 'x=3; f', 'echo $((x)) $TOKEN', "[ -n '' ] && f", 'al'])(
  'a line nobody changes is planned once: %s',
  async (line) => {
    registerSecrets('fake-once', FakeConfig, countingSource({ TOKEN: '7' }).fetch)
    const again = vi.spyOn(AtOnce.prototype, 'run')
    const ws = makeWs({ TOKEN: { from: 'fake-once', ref: 'r' } })
    try {
      await ws.shell('shopt -s expand_aliases; alias al=f; x=TOKEN')
      await ws.shell('f() { y=1; echo $((x)); }')
      await ws.shell(line)
      expect(again).not.toHaveBeenCalled()
    } finally {
      again.mockRestore()
      await ws.close()
    }
  },
)
