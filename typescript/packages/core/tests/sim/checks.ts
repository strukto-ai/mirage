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

import { describeAnswers, type Run, type Scenario, simulate } from './driver.ts'

const DEFAULT_SEEDS = 32

export interface Sweep<T> {
  runs: Run<T>[]
  /** Each distinct outcome, in the order the seeds met it. */
  outcomes: T[]
  /** What the checks found, empty for a scenario with no fault. */
  faults: string[]
}

function groupByOutcome<T>(runs: readonly Run<T>[]): Run<T>[][] {
  const groups = new Map<string, Run<T>[]>()
  for (const run of runs) {
    const key = JSON.stringify(run.outcome)
    groups.set(key, [...(groups.get(key) ?? []), run])
  }
  return [...groups.values()]
}

function leavesNothing({ left }: Run<unknown>): boolean {
  const requests = [left.byLines, left.requests, left.laterRequests].flat()
  return requests.length === 0 && left.timers === 0
}

function describeRuns(runs: readonly Run<unknown>[], seedCount: number): string {
  const [first] = runs
  if (first === undefined) return 'no seed'
  const seeds = runs.map((run) => run.seed).join(', ')
  return [
    `${String(runs.length)} of ${String(seedCount)} seeds (${seeds}), seed ${String(first.seed)}:`,
    `  outcome ${JSON.stringify(first.outcome)}`,
    `  left ${JSON.stringify(first.left)}`,
    describeAnswers(first.answers),
  ].join('\n')
}

export interface SweepOptions {
  /** Drops the check for one outcome, for a scenario whose outcome rightly depends on the order. */
  orderMatters?: boolean
  /** Runs seeds 0 up to this one, fixed so that no run fails for a seed nobody has seen. */
  seeds?: number
  /** How many of the seeds run twice, all of them unless said otherwise. */
  repeated?: number
}

/**
 * Runs `scenario` for each seed and checks that a seed always gives the same
 * run, that nothing is left once a shell line or the scenario returns, and that
 * every seed gives the same outcome.
 */
export async function sweep<T>(
  scenario: Scenario<T>,
  { orderMatters = false, seeds = DEFAULT_SEEDS, repeated = seeds }: SweepOptions = {},
): Promise<Sweep<T>> {
  const runs: Run<T>[] = []
  const unstable: Run<T>[] = []
  for (let seed = 0; seed < seeds; seed += 1) {
    const run = await simulate(seed, scenario)
    runs.push(run)
    if (seed >= repeated) continue
    const again = await simulate(seed, scenario)
    if (JSON.stringify(run) !== JSON.stringify(again)) unstable.push(run)
  }
  const leaving = runs.filter((run) => !leavesNothing(run))
  const groups = groupByOutcome(runs)
  const faults: string[] = []
  const describe = (some: readonly Run<T>[]): string => describeRuns(some, seeds)
  if (unstable.length > 0) {
    faults.push(
      `same seed, another run: ${describe(unstable)}\nA real wait does this, such as a module loaded on first use.`,
    )
  }
  if (leaving.length > 0) faults.push(`something left behind: ${describe(leaving)}`)
  if (groups.length > 1 && !orderMatters) {
    faults.push(`more than one outcome: ${groups.map(describe).join('\n')}`)
  }
  const outcomes = groups.flatMap((group) => group.slice(0, 1)).map((run) => run.outcome)
  return { runs, outcomes, faults }
}
