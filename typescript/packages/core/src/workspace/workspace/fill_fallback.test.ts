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

import { expect, it, vi } from 'vitest'
import * as z from 'zod'
import { stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { Argument, CommandSpec } from '../../commands/spec/types.ts'
import { currentCaller, setProgramInvocation } from '../../context/session_context.ts'
import { networkLets } from '../../io/network.ts'
import { IOResult } from '../../io/types.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { SessionProfile } from '../../policy/profile.ts'
import { registerSecrets } from '../../secrets/registry.ts'
import { MountMode } from '../../types.ts'
import type * as asyncContextModule from '../../stdlib/contextvars.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from './workspace.ts'
import { type CommandFn } from '../../commands/types.ts'

vi.setConfig({ testTimeout: 30_000 })

// The browser-runtime branch under node's test runner: no task isolation, so
// the newest frame can belong to another line.
vi.mock('../../stdlib/contextvars.ts', async (importOriginal) => {
  const real = await importOriginal<typeof asyncContextModule>()
  return {
    ...real,
    asyncContextIsolatesTasks: false,
    createAsyncContext<T>() {
      return new real.FallbackStorage<T>()
    },
  }
})

const Empty = z.strictObject({})

const printToken: CommandFn = (_config, _paths, _texts, ctx) => {
  const token = ctx.flags.token as string | undefined
  return [new TextEncoder().encode(`${String(token)}\n`), new IOResult()]
}

// A CLI that reaches a service, so a profile that hides paths must name it,
// and prints the managed CLI_ROOT.
const PROBE = new CLI({
  spec: new CommandSpec({
    name: 'probe',
    arguments: [new Argument('--token', { env: 'CLI_ROOT' })],
  }),
  handlers: { '': new CLIHandler({ fn: printToken }) },
  configModel: Empty,
})

interface Seen {
  readonly turns: number
  readonly fetches: number
  readonly printed: string
  readonly exit: number
}

// Runs `line`, a program run, after `setup`. Another session starts a program
// at the line's turn `at` and keeps it until the line fetches or ends, so its
// frame is the newest from there. Answers the turns the line took by its fetch,
// or by its end, and what came of it.
async function beside(
  at: number,
  line: string,
  setup: readonly string[],
  profile: SessionProfile,
): Promise<Seen> {
  const other = new SessionState({ sessionId: 'other' })
  let end = (): void => undefined
  const ended = new Promise<void>((resolve) => {
    end = resolve
  })
  let fetches = 0
  registerSecrets('fake-beside', Empty, () => {
    fetches += 1
    end()
    return Promise.resolve({ fields: { CLI_ROOT: 'r0', TOKEN: 't0' } })
  })
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      env: {
        CLI_ROOT: { from: 'fake-beside', ref: 'root' },
        TOKEN: { from: 'fake-beside', ref: 'token' },
      },
      profiles: { p: profile },
      profile: 'p',
    },
  )
  try {
    ws.registerCli('probe', PROBE, {})
    for (const defined of setup) expect((await ws.shell(defined)).exitCode).toBe(0)
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const run = YieldBudget.prototype.run
    let turns = 0
    vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (this: YieldBudget) {
      if (fetches === 0 && (turns > 0 || currentCaller().program !== null)) {
        turns += 1
        if (turns === at) void setProgramInvocation(other, () => ended)
      }
      return run.call(this)
    })
    const io = await ws.shell(line)
    return { turns, fetches, printed: stdoutStr(io), exit: io.exitCode }
  } finally {
    end()
    vi.restoreAllMocks()
    await ws.close()
  }
}

// Read at any of these turns, how the line runs would be the other session's
// answer: `probe` would be taken for the function and nothing fetched.
it("a program line fetches for its CLI while another session's program runs", async () => {
  const run = (at: number): Promise<Seen> =>
    beside(at, 'nice probe', ['probe() { echo function; }'], SessionProfile({}))
  const alone = await run(0)
  expect(alone.turns).toBeGreaterThan(1)
  for (let at = 0; at <= alone.turns; at++)
    expect(await run(at)).toMatchObject({ fetches: 1, printed: 'r0\n' })
})

const LEFT_OUT = SessionProfile({
  paths: { hide: ['/secret'] },
  commands: { '*': 'allow' },
})
const CLOSED = SessionProfile({ commands: { '*': 'deny', nice: 'allow' } })
const NO_PRINTENV = SessionProfile({ commands: { printenv: 'deny' } })
const folder = (name: string): SessionProfile =>
  SessionProfile({ mounts: { '/secret': { commands: { [name]: 'deny' } } } })

// A function shadows each of these commands, and a program line passes it by.
// Judged as the function, the command would skip the rule that refuses it, and
// what it or the function reads would be fetched.
it.each<[string, string, string[], SessionProfile]>([
  ['a service CLI left out', 'nice probe', ['probe() { echo function; }'], LEFT_OUT],
  ['a CLI off a closed list', 'nice probe', ['probe() { echo function; }'], CLOSED],
  [
    'a denied command in a stored body',
    'nice f',
    ['env() { echo function; }', "eval 'f() { env printenv TOKEN; }'"],
    NO_PRINTENV,
  ],
  ['a file in a denied folder', 'nice cat secret', ['cat() { echo $TOKEN; }'], folder('cat')],
  [
    'a search in a denied folder',
    'nice grep x secret',
    ['grep() { echo $TOKEN; }'],
    folder('grep'),
  ],
])(
  "%s is never fetched for while another session's program runs",
  async (_name, line, setup, profile) => {
    const alone = await beside(0, line, setup, profile)
    expect(alone.turns).toBeGreaterThan(1)
    for (let at = 0; at <= alone.turns; at++)
      expect((await beside(at, line, setup, profile)).fetches).toBe(0)
  },
)

// A browser cannot tell whose request it is, so a rule in force holds for all.
// The source's own config comes from another source, which can ask a service too.
it("a line's network rule holds for its fetches, not for its plan's turns", async () => {
  const lets = (): boolean => networkLets('api.github.com', '140.82.112.6')
  const fetching: [string, boolean][] = []
  const source = (name: string, fields: Record<string, string>) => () => {
    fetching.push([name, lets()])
    return Promise.resolve({ fields })
  }
  registerSecrets('env', Empty, source('env', { AUTH: 'a0' }))
  registerSecrets(
    'fake-net-turns',
    z.strictObject({ auth: z.string() }),
    source('store', { TOKEN: 't0' }),
  )
  const ws = new Workspace(
    { '/': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      env: { TOKEN: { from: 'store', ref: 'r' } },
      secrets: {
        store: { source: 'fake-net-turns', config: { auth: { from: 'env', key: 'AUTH' } } },
      },
      network: false,
    },
  )
  try {
    await ws.shell(`big() {\n${'x=1\n'.repeat(20)}echo $TOKEN\n}`)
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const run = YieldBudget.prototype.run
    const planning: boolean[] = []
    vi.spyOn(YieldBudget.prototype, 'run').mockImplementation(function (this: YieldBudget) {
      if (fetching.length === 0) planning.push(lets())
      return run.call(this)
    })
    expect(stdoutStr(await ws.shell('big'))).toBe('t0\n')
    expect(planning.length).toBeGreaterThan(20)
    expect(new Set(planning)).toEqual(new Set([true]))
    expect(fetching).toEqual([
      ['env', false],
      ['store', false],
    ])
  } finally {
    vi.restoreAllMocks()
    await ws.close()
  }
})
