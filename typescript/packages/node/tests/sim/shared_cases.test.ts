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

import { readFileSync } from 'node:fs'
import type { BaseVFS, Workspace } from '@struktoai/mirage-core'
import { type IdSource, SeededIdSource } from '@struktoai/mirage-core/utils/ids'
import type { ExecuteResult } from '@struktoai/mirage-core/workspace/workspace/types'
import { describe, expect, it } from 'vitest'

interface Gate {
  around: (store: BaseVFS) => BaseVFS
  lineReturned: () => void
}

interface Run {
  left: { byLines: string[]; requests: string[]; laterRequests: string[]; timers: number }
}

interface Sweep<T> {
  runs: Run[]
  outcomes: T[]
  faults: string[]
}

type Scenario<T> = (gate: Gate, afterwards: (cleanup: () => Promise<void>) => void) => Promise<T>

interface Step {
  expect?: { native_calls?: string[] }
}

/** What this test reads of a shared case. The runner reads the rest. */
interface Case {
  id: string
  hosts?: string[]
  runtime?: string
  requires?: string[]
  world?: { machines?: object; mounts?: Record<string, { vfs: string }> }
  steps?: Step[]
}

interface Handles {
  close: () => Promise<void>
}

interface Runner {
  suitePaths: () => [suite: string, path: string][]
  variants: (testCase: Case) => Case[]
  buildWorkspace: (
    world: NonNullable<Case['world']>,
    runId: string,
    simulated: { around: (store: BaseVFS) => BaseVFS; ids: IdSource },
  ) => Promise<Workspace>
  RetainedHandles: new (ws: Workspace) => Handles
  runSteps: (ws: Workspace, id: string, testCase: Case, handles: Handles) => Promise<string[]>
  nativeLogs: (ws: Workspace) => string[][]
  callsMatch: (made: readonly string[], expected: readonly string[]) => boolean
}

// Both sit outside this package's rootDir, so they are imported by URL.
const RUNNER = new URL('../../../../../integ/runtime/run.ts', import.meta.url)
const CHECKS = new URL('../../../core/tests/sim/checks.ts', import.meta.url)
const { suitePaths, variants, buildWorkspace, RetainedHandles, runSteps, nativeLogs, callsMatch } =
  (await import(RUNNER.href)) as Runner
const { sweep } = (await import(CHECKS.href)) as {
  sweep: <T>(
    scenario: Scenario<T>,
    options: { seeds: number; repeated: number },
  ) => Promise<Sweep<T>>
}

const ALL_SEEDS = 32
/** `SIM_SEEDS=32` is the long run, which also runs every seed twice. */
const LONG_RUN = process.env.SIM_SEEDS !== undefined
const SEEDS = LONG_RUN ? Number(process.env.SIM_SEEDS) : 4
const REPEATED = LONG_RUN ? SEEDS : 1

/** Any other kind is simulated, so one missing here fails with the wait it made. */
const REAL_STORES: ReadonlySet<string> = new Set([
  'disk',
  'gdrive',
  'machine',
  'mongodb',
  'redis',
  's3',
  'ssh',
])

const NOT_SIMULATED: ReadonlyMap<string, string> = new Map([
  ...[
    'file_cli_warm_read_obeys_current_policy@ram',
    'file_cli_warm_read_obeys_current_policy@ram+cache',
    'pinned_revisions_bypass_current_content_shortcuts',
  ].map((id): [string, string] => [id, 'git hashes and inflates on real threads']),
  [
    'redirected_background_output_keeps_the_job_deadline',
    'its command only computes, and computing takes no time on a virtual clock',
  ],
])

/** Cases that abandon a request on purpose, and the one request each may leave behind. */
const LEAVES_BEHIND: ReadonlyMap<string, RegExp> = new Map([
  // A search cut at its limit stops waiting for the next operand's stat, which
  // `operandStats` in core's crossmount/search.ts asked for ahead of its walk.
  ['a_search_cut_at_its_limit_says_so_and_keeps_its_status', /^stat \/b\/n$/],
])

/** The generated cases take longer than all the others, so a short run keeps those that caught a race. */
const GENERATED = 'policy/search_fault_mixes/'
const SHORT_RUN_PICK: ReadonlySet<string> = new Set([
  `${GENERATED}hook_denied_then_hook_fails`,
  `${GENERATED}hook_fails_then_hook_denied`,
])

function runsNow(name: string): boolean {
  return LONG_RUN || !name.startsWith(GENERATED) || SHORT_RUN_PICK.has(name)
}

function whyNotSimulated({ id, runtime, world, requires }: Case): string | undefined {
  if (runtime !== undefined || world?.machines !== undefined) return 'it starts a runtime'
  const mounts = Object.values(world?.mounts ?? {})
  if (mounts.some(({ vfs }) => REAL_STORES.has(vfs))) return 'it reads a real store'
  if (requires !== undefined && requires.length > 0) return `it needs ${requires.join(', ')}`
  return NOT_SIMULATED.get(id)
}

const listed = suitePaths()
  .filter(([suite]) => suite.startsWith('policy/'))
  .flatMap(([suite, path]) =>
    (JSON.parse(readFileSync(path, 'utf8')) as { cases: Case[] }).cases
      .filter(({ hosts }) => hosts?.includes('typescript') ?? true)
      .flatMap(variants)
      .map((testCase): [name: string, testCase: Case] => [`${suite}/${testCase.id}`, testCase]),
  )
const simulated = listed.filter(
  ([name, testCase]) => runsNow(name) && whyNotSimulated(testCase) === undefined,
)

type Line = [stdout: string, stderr: string, exitCode: number]

/** Every shell line's result, in the order the lines began. A line that threw stays null. */
function recordLines(ws: Workspace): (Line | null)[] {
  const lines: (Line | null)[] = []
  const decoder = new TextDecoder()
  const shell = ws.shell.bind(ws) as (...args: unknown[]) => Promise<ExecuteResult>
  const recorded = async (...args: unknown[]) => {
    const at = lines.push(null) - 1
    const done = await shell(...args)
    lines[at] = [decoder.decode(done.stdout), decoder.decode(done.stderr), done.exitCode]
    return done
  }
  Object.assign(ws, { shell: recorded })
  return lines
}

/** Whether a store got the expected calls, in any order: calls made at once have none. */
function sameCalls(made: readonly string[], expected: readonly string[]): boolean {
  const wildcards = (call: string): number => call.split('?').length
  const unclaimed = [...made]
  for (const want of [...expected].sort((a, b) => wildcards(a) - wildcards(b))) {
    const at = unclaimed.findIndex((call) => callsMatch([call], [want]))
    if (at === -1) return false
    unclaimed.splice(at, 1)
  }
  return unclaimed.length === 0
}

interface Outcome {
  lines: (Line | null)[]
  problems: string[]
}

function sharedCase(name: string, testCase: Case): Scenario<Outcome> {
  return async (gate, afterwards) => {
    const ws = await buildWorkspace(testCase.world ?? {}, 'sim', {
      around: (store) => gate.around(store),
      ids: new SeededIdSource(0),
    })
    const handles = new RetainedHandles(ws)
    afterwards(async () => {
      await handles.close()
      await ws.close()
    })
    const lines = recordLines(ws)
    const problems: string[] = []
    for (const [index, step] of (testCase.steps ?? []).entries()) {
      const { native_calls: expected, ...expect } = step.expect ?? {}
      const before = nativeLogs(ws).map((log) => log.length)
      const alone = { ...testCase, steps: [{ ...step, expect }] }
      problems.push(...(await runSteps(ws, `${name} line ${String(index)}`, alone, handles)))
      gate.lineReturned()
      const made = nativeLogs(ws).flatMap((log, i) => log.slice(before[i]))
      if (expected !== undefined && !sameCalls(made, expected)) {
        problems.push(
          `${name} line ${String(index)}: native calls ${JSON.stringify(made)}, expected in any order ${JSON.stringify(expected)}`,
        )
      }
    }
    return { lines, problems }
  }
}

describe('shared policy cases, whatever the order of answers', { timeout: 120_000 }, () => {
  it.each(simulated.filter(([, testCase]) => !LEAVES_BEHIND.has(testCase.id)))(
    '%s',
    async (name, testCase) => {
      const { outcomes, faults } = await sweep(sharedCase(name, testCase), {
        seeds: SEEDS,
        repeated: REPEATED,
      })
      expect(faults).toEqual([])
      expect(outcomes.map(({ problems }) => problems)).toEqual([[]])
    },
  )

  it.each(simulated.filter(([, testCase]) => LEAVES_BEHIND.has(testCase.id)))(
    '%s, but for the request it abandons',
    async (name, testCase) => {
      const { runs, outcomes, faults } = await sweep(sharedCase(name, testCase), {
        seeds: ALL_SEEDS,
        repeated: REPEATED,
      })
      expect(faults).toEqual([expect.stringContaining('something left behind')])
      expect(outcomes.map(({ problems }) => problems)).toEqual([[]])
      for (const { left } of runs) {
        expect(left.timers).toBe(left.laterRequests.length)
        for (const request of [left.byLines, left.requests, left.laterRequests].flat()) {
          expect(request).toMatch(LEAVES_BEHIND.get(testCase.id) ?? /^$/)
        }
      }
    },
  )

  it('are all simulated but for those that say why not', () => {
    const ids = new Set(listed.map(([, testCase]) => testCase.id))
    const named = [...NOT_SIMULATED.keys(), ...LEAVES_BEHIND.keys()]
    expect(named.filter((id) => !ids.has(id))).toEqual([])
    const names = new Set(listed.map(([name]) => name))
    expect([...SHORT_RUN_PICK].filter((name) => !names.has(name))).toEqual([])
  })
})
