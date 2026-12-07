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

import '../runtime/engines.ts'

import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { z } from 'zod'
import { SpyMachine, type WakeCounts } from '../../tests/fixtures/machine_spy.ts'
import { stderrStr, stdoutStr } from '../../tests/workspace/fixtures/workspace_fixture.ts'
import type { Policy } from '../policy/base.ts'
import { SessionProfile } from '../policy/profile.ts'
import { MountMode } from '../types.ts'
import { MachineVFS } from '../vfs/machine/machine.ts'
import { RAMVFS } from '../vfs/ram/ram.ts'
import type { MountSpec } from './workspace/types.ts'
import { Workspace } from './workspace/workspace.ts'

const counts = z.strictObject({
  connects: z.number().int().nonnegative(),
  execs: z.number().int().nonnegative(),
  idle_resets: z.number().int().nonnegative(),
})
const strings = z.record(z.string(), z.string())
const action = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('shell'),
    line: z.string(),
    stdout: z.string(),
    stderr: z.string().optional(),
    exit_code: z.number().int().optional(),
    ran: z.array(z.string()).optional(),
  }),
  z.strictObject({ kind: z.literal('machines'), result: z.array(z.string()) }),
  z.strictObject({ kind: z.literal('doctor'), result: z.array(z.string()) }),
  z.strictObject({
    kind: z.literal('readdir'),
    path: z.string(),
    contains: z.array(z.string()),
  }),
])
const corpusSchema = z.strictObject({
  about: z.string(),
  workspace: z.string(),
  warm_up: z.string(),
  machine_files: strings,
  programs: strings,
  cases: z
    .array(
      z.strictObject({
        id: z.string(),
        layout: z.enum(['machine_root', 'ram_root', 'two_machines']).default('machine_root'),
        captures: z.array(z.string()).default(['@external']),
        loops: strings.default({}),
        deny: z.array(z.string()).default([]),
        commands: z
          .record(
            z.string(),
            z.union([
              z.enum(['allow', 'deny']),
              z.strictObject({ decision: z.enum(['allow', 'deny']), paths: z.array(z.string()) }),
            ]),
          )
          .optional(),
        action,
        runs: z
          .array(
            z.strictObject({
              state: z.enum(['cold', 'warm', 'paused', 'recreated']),
              counts: z.record(z.string(), counts),
            }),
          )
          .min(1),
      }),
    )
    .min(1),
})
type WakeAction = z.infer<typeof action>

const corpus = corpusSchema.parse(
  JSON.parse(
    readFileSync(new URL('../../../../../integ/machine_wake.json', import.meta.url), 'utf8'),
  ),
)
const runs = corpus.cases.flatMap((entry) =>
  entry.runs.map((run) => ({ id: `${entry.id}-${run.state}`, entry, run })),
)

function refuse(names: string[]): Policy {
  return {
    preCommand: ({ command }) =>
      names.includes(command) ? { kind: 'deny', reason: 'refused' } : null,
  }
}

async function assertAction(
  ws: Workspace,
  spy: SpyMachine,
  action: WakeAction,
  sessionId: string | undefined,
): Promise<void> {
  switch (action.kind) {
    case 'shell': {
      const result = await ws.shell(action.line, {
        ...(sessionId === undefined ? {} : { sessionId }),
        cwd: '/workspace',
      })
      expect(result.exitCode).toBe(action.exit_code ?? 0)
      expect(stdoutStr(result)).toBe(action.stdout)
      expect(stderrStr(result)).toBe(action.stderr ?? '')
      if (action.ran !== undefined) expect(spy.ranLines).toEqual(action.ran)
      break
    }
    case 'machines': {
      const machines = await ws.machines(spy.machine)
      expect(machines.map((m) => `${String(m.name)}: ${m.state}`)).toEqual(action.result)
      break
    }
    case 'doctor': {
      const findings = await ws.doctor(spy.machine)
      expect(findings.map((f) => `${f.check}: ${f.state}`)).toEqual(action.result)
      break
    }
    case 'readdir':
      expect(await ws.readdir(action.path)).toEqual(expect.arrayContaining(action.contains))
      break
  }
}

it.each(runs)('$id', async ({ entry, run }) => {
  const names = entry.layout === 'two_machines' ? ['a', 'b'] : ['dev']
  const spies = names.map(
    (name) =>
      new SpyMachine(name, {
        files: corpus.machine_files,
        programs: corpus.programs,
        loops: entry.loops,
        captures: entry.captures,
      }),
  )
  const mounts: Record<string, MountSpec> = { '/workspace': new RAMVFS() }
  if (entry.layout !== 'ram_root') mounts['/'] = new MachineVFS({ root: '/' })
  const ws = new Workspace(mounts, {
    mode: MountMode.WRITE,
    machines: Object.fromEntries(spies.map((spy) => [spy.name, spy])),
  })
  try {
    if (entry.deny.length > 0) ws.policies.add(refuse(entry.deny))
    const setup = await ws.shell(corpus.workspace, { cwd: '/workspace' })
    expect([setup.exitCode, stderrStr(setup)]).toEqual([0, ''])
    const zero: WakeCounts = { connects: 0, execs: 0, idleResets: 0 }
    expect(spies.map((spy) => spy.counts())).toEqual(spies.map(() => zero))
    if (run.state !== 'cold') {
      for (const spy of spies) {
        const warm = await ws.shell(corpus.warm_up, { cwd: '/workspace', machine: spy.name })
        expect([warm.exitCode, stdoutStr(warm), stderrStr(warm)]).toEqual([0, 'ran\n', ''])
        expect(spy.counts()).toEqual({ ...zero, connects: 1, execs: 2 })
      }
    }
    for (const spy of spies) {
      if (run.state === 'paused') spy.pauseIdle()
      if (run.state === 'recreated') spy.recreate('sbx-2')
      spy.zero()
    }

    let sessionId: string | undefined
    if (entry.commands !== undefined) {
      sessionId = 'restricted'
      ws.createSession(sessionId, { profile: SessionProfile({ commands: entry.commands }) })
    }
    const [primary] = spies
    if (primary === undefined) throw new Error('missing primary machine')
    await assertAction(ws, primary, entry.action, sessionId)
    const measured = Object.fromEntries(
      spies.map((spy) => {
        const { connects, execs, idleResets } = spy.counts()
        return [spy.name, { connects, execs, idle_resets: idleResets }]
      }),
    )
    expect(measured).toEqual(run.counts)
  } finally {
    await ws.close()
  }
})
