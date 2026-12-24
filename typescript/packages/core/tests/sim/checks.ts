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

/** Fixed, so a pull request never fails for a seed nobody has seen. */
const SEEDS = Array.from({ length: 32 }, (_, seed) => seed)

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
  return left.requests === 0 && left.laterRequests === 0 && left.timers === 0
}

function describeRuns(runs: readonly Run<unknown>[]): string {
  const [first] = runs
  if (first === undefined) return 'no seed'
  const seeds = runs.map((run) => run.seed).join(', ')
  return [
    `${String(runs.length)} of ${String(SEEDS.length)} seeds (${seeds}), seed ${String(first.seed)}:`,
    `  outcome ${JSON.stringify(first.outcome)}`,
    `  left ${JSON.stringify(first.left)}`,
    describeAnswers(first.answers),
  ].join('\n')
}

/**
 * Runs `scenario` twice for each seed and checks that a seed always gives the
 * same run, that nothing is left once the scenario returns, and that every seed
 * gives the same outcome. `orderMatters` drops the last check, for a scenario
 * whose outcome rightly depends on which request is answered first.
 */
export async function sweep<T>(
  scenario: Scenario<T>,
  { orderMatters = false }: { orderMatters?: boolean } = {},
): Promise<Sweep<T>> {
  const runs: Run<T>[] = []
  const unstable: Run<T>[] = []
  for (const seed of SEEDS) {
    const run = await simulate(seed, scenario)
    const again = await simulate(seed, scenario)
    runs.push(run)
    if (JSON.stringify(run) !== JSON.stringify(again)) unstable.push(run)
  }
  const leaving = runs.filter((run) => !leavesNothing(run))
  const groups = groupByOutcome(runs)
  const faults: string[] = []
  if (unstable.length > 0) faults.push(`same seed, another run: ${describeRuns(unstable)}`)
  if (leaving.length > 0) faults.push(`something left behind: ${describeRuns(leaving)}`)
  if (groups.length > 1 && !orderMatters) {
    faults.push(`more than one outcome: ${groups.map(describeRuns).join('\n')}`)
  }
  const outcomes = groups.flatMap((group) => group.slice(0, 1)).map((run) => run.outcome)
  return { runs, outcomes, faults }
}
