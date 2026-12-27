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
export const YIELD_INTERVAL = 2
export const YIELD_CALLS = 4096
export const FIRST_CALLS = 16

// How many callers wait for what they started to run first.
let firstRuns = 0

// How many turns of the loop have ended, whichever caller took them.
let turnsTaken = 0

/**
 * One turn of the loop, not Promise.resolve()'s microtask continuation: the
 * microtask queue drains first, and timers and I/O due by now run. A nested
 * setTimeout(0) idles 1 ms in Node and 4 ms in a page; an immediate (Node,
 * Bun) or a message a page posts itself goes on without that wait.
 * Use the timer queue before admission. An immediate scheduled from
 * an I/O callback can run ahead of timers already due.
 */
export function turn(queue: 'timer' | 'immediate' = 'immediate'): Promise<void> {
  return new Promise<void>((resolve) => {
    const taken = (): void => {
      turnsTaken += 1
      resolve()
    }
    const { setImmediate: immediate } = globalThis as {
      setImmediate?: (callback: () => void) => unknown
    }
    if (queue === 'immediate' && immediate !== undefined) {
      immediate(taken)
      return
    }
    if (queue === 'timer' || typeof MessageChannel === 'undefined') {
      setTimeout(taken, 0)
      return
    }
    const channel = new MessageChannel()
    channel.port1.onmessage = () => {
      channel.port1.close()
      taken()
    }
    channel.port2.postMessage(null)
  })
}

/**
 * Let what the caller just started run first, up to its first wait or for
 * one slice, as a forked child runs before its parent goes on. The caller
 * takes one turn of the loop. Until it is back a budget's first
 * `FIRST_CALLS` runs do not yield: a yield for time would hand the turn back
 * to the caller as soon as a slow host or another line had used the interval
 * up. Work that goes on past them yields as ever. The bound is each budget's
 * own, as short work spends a few runs of many budgets and long work many
 * runs of one. A started job runs first so (`handleBackground`): its redirect
 * lands before what its line runs next, the next line included, reads the
 * file.
 */
export async function runFirst(): Promise<void> {
  firstRuns += 1
  try {
    await turn()
  } finally {
    firstRuns -= 1
  }
}

/**
 * Let what the caller starts now run first (`runFirst`), for a caller that
 * goes on itself. Mirrors Python's let_run_first.
 */
export function letRunFirst(): void {
  void runFirst()
}

/**
 * Go on after what is ready to run by now, what runs first (`runFirst`)
 * included, as asyncio has a sleep that is over do. Node runs every timer due
 * before the turns taken by then.
 */
export async function runLast(): Promise<void> {
  await turn()
  if (firstRuns > 0) await turn()
}

/**
 * A per-consumer time budget between opportunities for timers and
 * cancellation. `check` runs beside the signal, for a deadline it does not
 * carry. A busy consumer yields every `YIELD_INTERVAL` ms, the turn Python's
 * twin takes under the daemon's 1 ms GIL switch interval: the twin yields every
 * two switch intervals, as a loop that yields more often keeps its other
 * threads from the GIL, while this one runs every workspace on one thread. A
 * budget also yields after `YIELD_CALLS` runs, whichever comes first, and
 * starts at its first `run`, as the twin does.
 * The interval is read on `performance.now()`, the clock fake timers replace
 * along with the timer its yield waits on; where that clock stands still while
 * a task computes, the call bound is what lets a busy line be cancelled.
 * A turn any caller takes gives timers and I/O their chance for every
 * consumer, so each budget starts over at its next run after one. A Worker's
 * clock stands still while a task computes and jumps at each turn: were each
 * budget to wait for its own, the stages of a pipe, which run in alternation,
 * would each find the interval spent at every run and take a turn apiece.
 * While something started runs first (`runFirst`) a budget's first runs do
 * not yield.
 */
export class YieldBudget {
  private nextYield: number | null = null
  private calls = 0
  private turns = 0

  constructor(
    private readonly signal?: AbortSignal,
    private readonly check?: () => void,
  ) {}

  run(): Promise<void> | undefined {
    this.signal?.throwIfAborted()
    this.check?.()
    if (this.nextYield === null || this.turns !== turnsTaken) {
      this.turns = turnsTaken
      this.calls = 1
      this.nextYield = performance.now() + YIELD_INTERVAL
      return
    }
    this.calls += 1
    if (firstRuns > 0 && this.calls <= FIRST_CALLS) return
    if (performance.now() < this.nextYield && this.calls < YIELD_CALLS) return
    return this.yield()
  }

  private async yield(): Promise<void> {
    await turn()
    this.turns = turnsTaken
    this.calls = 0
    this.nextYield = performance.now() + YIELD_INTERVAL
    this.signal?.throwIfAborted()
    this.check?.()
  }
}
