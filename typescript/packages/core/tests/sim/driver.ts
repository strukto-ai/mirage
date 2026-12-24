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

import { vi } from 'vitest'
import { MountMode } from '../../src/types.ts'
import type { BaseVFS } from '../../src/vfs/base.ts'
import { Workspace } from '../../src/workspace/workspace/workspace.ts'
import { type Answer, Gate } from './gate.ts'
import { RealWaits } from './real_waits.ts'

const realImmediate = setImmediate
const EPOCH = Date.UTC(2026, 0, 1)
const MAX_STEPS = 100_000
const MAX_LEFTOVER_STEPS = 1_000

/** A program to simulate. What it hands to `afterwards` runs once the leftovers are counted. */
export type Scenario<T> = (
  gate: Gate,
  afterwards: (cleanup: () => Promise<void>) => void,
) => Promise<T>

/** What was still pending when a shell line or the scenario returned, a request as `op path`. */
export interface Leftovers {
  /** Requests in flight as each shell line returned, over all the lines. */
  byLines: readonly string[]
  /** Requests in flight the moment the scenario returned. */
  requests: readonly string[]
  /** Requests in flight once the timers already due had run. */
  laterRequests: readonly string[]
  /** Timers that wait for time to pass. */
  timers: number
}

export interface Run<T> {
  seed: number
  outcome: T
  answers: readonly Answer[]
  /** Timers already due when the scenario returned, such as a pipe closing its reader. */
  dueTimers: number
  left: Leftovers
}

export type Line = [stdout: string, stderr: string, exitCode: number]

/** One line for each answered request, for a failure a person has to read. */
export function describeAnswers(answers: readonly Answer[]): string {
  return answers
    .map((a) => `  ${String(a.asked)} to ${String(a.answered)} ms  ${a.op} ${a.path}`)
    .join('\n')
}

/** One real turn of the event loop: everything that can run without time passing has run. */
function everythingRunnable(): Promise<void> {
  return new Promise((resolve) => {
    realImmediate(resolve)
  })
}

/** Runs `work` to its end, moving the clock only when nothing else can run. */
async function drive<T>(work: Promise<T>, gate: Gate, realWaits: RealWaits): Promise<T> {
  const state = { settled: false }
  const settle = (): void => {
    state.settled = true
  }
  work.then(settle, settle)
  for (let step = 0; step < MAX_STEPS; step += 1) {
    await everythingRunnable()
    realWaits.refuse()
    if (state.settled) return work
    if (vi.getTimerCount() === 0) {
      throw new Error(
        `deadlock, or a module loaded on first use: no timer is pending after\n${describeAnswers(gate.answers)}`,
      )
    }
    vi.advanceTimersToNextTimer()
  }
  throw new Error(`stall, still running after ${String(MAX_STEPS)} timers`)
}

/** Lets what a scenario left behind end, so that it does not reach the next run. */
async function finishLeftovers(): Promise<void> {
  for (let step = 0; step < MAX_LEFTOVER_STEPS && vi.getTimerCount() > 0; step += 1) {
    vi.advanceTimersToNextTimer()
    await everythingRunnable()
  }
}

/** Runs `scenario` to its end and counts what it left behind. */
async function observe<T>(
  seed: number,
  gate: Gate,
  realWaits: RealWaits,
  scenario: Scenario<T>,
  afterwards: (cleanup: () => Promise<void>) => void,
): Promise<Run<T>> {
  const outcome = await drive(scenario(gate, afterwards), gate, realWaits)
  const answers = [...gate.answers]
  const requests = gate.inFlight()
  const pending = vi.getTimerCount()
  vi.advanceTimersByTime(0)
  const dueTimers = pending - vi.getTimerCount()
  await everythingRunnable()
  const left = {
    byLines: [...gate.leftByLines],
    requests,
    laterRequests: gate.inFlight(),
    timers: vi.getTimerCount(),
  }
  return { seed, outcome, answers, dueTimers, left }
}

/**
 * Runs `scenario` on a virtual clock where the seed decides when each request
 * is answered. The same seed gives the same run, and a run that waits for the
 * real network, disk or a worker is refused. Every cleanup runs even when the
 * scenario or another cleanup fails, and the first failure is the one thrown.
 */
export async function simulate<T>(seed: number, scenario: Scenario<T>): Promise<Run<T>> {
  vi.useFakeTimers({ now: EPOCH })
  const gate = new Gate(seed)
  const realWaits = new RealWaits()
  const cleanups: (() => Promise<void>)[] = []
  const failures: unknown[] = []
  const noteFailure = (err: unknown): void => {
    failures.push(err)
  }
  try {
    return await realWaits.during(async () => {
      const run = observe(seed, gate, realWaits, scenario, (cleanup) => cleanups.push(cleanup))
      await run.catch(noteFailure)
      await finishLeftovers()
      for (const cleanup of cleanups) {
        try {
          await drive(cleanup(), gate, realWaits)
        } catch (err) {
          noteFailure(err)
        }
      }
      if (failures.length > 0) throw failures[0]
      realWaits.refuse()
      return await run
    })
  } catch (err) {
    throw new Error(`seed ${String(seed)}: ${String(err)}`, { cause: err })
  } finally {
    vi.useRealTimers()
  }
}

/** Shell lines run one after the other on a workspace over a new `store`. */
export function shellLines(store: () => BaseVFS, ...lines: string[]): Scenario<Line[]> {
  return async (gate, afterwards) => {
    const ws = new Workspace({ '/': gate.around(store()) }, { mode: MountMode.WRITE })
    afterwards(() => ws.close())
    const decoder = new TextDecoder()
    const results: Line[] = []
    for (const line of lines) {
      const done = await ws.shell(line)
      gate.lineReturned()
      results.push([decoder.decode(done.stdout), decoder.decode(done.stderr), done.exitCode])
    }
    return results
  }
}
