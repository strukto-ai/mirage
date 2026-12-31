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
import { CLI, CLIHandler } from '../../commands/cli/types.ts'
import { Argument, CommandSpec } from '../../commands/spec/types.ts'
import { IOResult } from '../../io/types.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import type { AskHandler } from '../../policy/decisions.ts'
import type { Policy } from '../../policy/index.ts'
import { SessionProfile } from '../../policy/profile.ts'
import type { EnvEntries, SecretEntries } from '../../secrets/config.ts'
import { parse } from '../../shell/parse/parse.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { makeVar } from '../../shell/variable.ts'
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { unrefusedNodes } from './unrefused.ts'
import { SessionState } from '../session/session.ts'
import { lineNodes } from '../workspace/fill.ts'
import { Workspace } from '../workspace/workspace.ts'
import { type CommandFn } from '../../commands/types.ts'

vi.setConfig({ testTimeout: 30_000 })

const FakeConfig = z.strictObject({})

type FakeConfig = z.infer<typeof FakeConfig>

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

const CAT_REFUSED = { mounts: { '/secret': { commands: { cat: 'deny' } } } }

// A function shadows the command, so only a program run is refused.
it.each([
  ['probe', 'probe', { paths: { hide: ['/secret'] }, commands: { '*': 'allow' } }],
  ['probe', 'probe', { commands: { '*': 'deny' } }],
  ['timeout 5 printenv TOKEN', 'timeout', { commands: { printenv: 'deny' } }],
  ['cat secret', 'cat', CAT_REFUSED],
  ['timeout 5 cat secret', 'cat', CAT_REFUSED],
  ["eval 'cat secret'", 'cat', CAT_REFUSED],
  ['/tmp/cat secret', 'cat', CAT_REFUSED],
])('the policy pass takes how the line runs: %s', async (line, shadowed, profile) => {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.WRITE, profiles: { p: SessionProfile(profile) } },
  )
  try {
    ws.registerCli('probe', probeCli(FakeConfig), {})
    const session = ws.createSession('s', { profile: 'p' })
    await ws.shell(`${shadowed}() { :; }`, { sessionId: 's' })
    expect(session.functions).toHaveProperty(shadowed)
    const root = parse(line)
    const served = (asProgram: boolean): Promise<TSNodeLike[]> =>
      unrefusedNodes(
        [root],
        session,
        ws.registry,
        ws.namespace,
        { claimed: [], parent: null, origin: null },
        (text) => parse(text),
        new YieldBudget(),
        asProgram,
      )
    expect(await served(false)).toEqual([root])
    expect(await served(true)).toEqual([])
  } finally {
    await ws.close()
  }
})

describe('planning a long stored body', () => {
  it('is placed once by the policy pass', async () => {
    const ws = makeWs(undefined, ruled('deny', 'printenv', 'printenv is off'))
    try {
      const counts: number[] = []
      for (const size of [5, 50]) {
        let reads = 0
        const counted = (node: TSNodeLike, field: string | symbol): unknown => {
          if (field === 'text' && node.type === 'function_definition') reads += 1
          return Reflect.get(node, field)
        }
        const session = planningSession({ f: 'echo $TOKEN\ng() { :; }\n'.repeat(size) })
        const budget = new YieldBudget()
        const nodes = (await lineNodes(parse('f'), session, budget)).map((node, at) =>
          at === 0 ? node : seen(node, counted),
        )
        const served = await unrefusedNodes(
          nodes,
          session,
          ws.registry,
          ws.namespace,
          { claimed: [], parent: null, origin: null },
          (text) => parse(text),
          budget,
          false,
        )
        expect(served).toHaveLength(2 * size + 1)
        counts.push(reads)
      }
      expect(counts[0]).toBeGreaterThan(0)
      expect(counts[1]).toBe(counts[0])
    } finally {
      await ws.close()
    }
  })
})
