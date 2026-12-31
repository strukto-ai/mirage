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

import { createAsyncContext, asyncContextIsolatesTasks } from './contextvars.ts'

/**
 * The one error an aborted invocation rejects with. A signal's own reason
 * rides along as `cause` (a caller's `abort(x)`, a timeout's TimeoutError)
 * so every gate keys on one name and the caller still sees why.
 */
export function makeAbortError(signal?: AbortSignal): DOMException {
  const reason: unknown = signal?.aborted === true ? signal.reason : undefined
  // Always a fresh wrapper, even when the reason is itself an AbortError
  // (a plain `abort()`): the contract is one name and the reason under
  // `cause`, and a caller reading `cause` must find it on every path.
  const error = new DOMException('execute aborted', 'AbortError')
  if (reason !== undefined) {
    Object.defineProperty(error, 'cause', { value: reason, configurable: true, writable: true })
  }
  return error
}

/**
 * Whether the signal has fired. A call rather than a property read, so a
 * check that comes after an earlier one is not narrowed away as stale.
 */
export function hasAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

// One fold per pair of signals. A line folds the same two (its evaluation's and
// its own) on every read and write it makes (`callerSignal`), and Node keeps
// each signal AbortSignal.any made from a live source until that source goes,
// so folding afresh each time held millions of them over one clone.
const MERGED = new WeakMap<AbortSignal, WeakMap<AbortSignal, AbortSignal>>()

/** Fold two optional abort signals into one; either aborting aborts. */
export function mergeSignals(
  a: AbortSignal | null | undefined,
  b: AbortSignal | null | undefined,
): AbortSignal | undefined {
  if (a == null || b == null || a === b) return a ?? b ?? undefined
  let folds = MERGED.get(a)
  if (folds === undefined) {
    folds = new WeakMap()
    MERGED.set(a, folds)
  }
  let merged = folds.get(b)
  if (merged === undefined) {
    merged = AbortSignal.any([a, b])
    folds.set(b, merged)
  }
  return merged
}

// `setTimeout` holds a 32-bit signed delay, so anything longer is not merely
// imprecise: node warns (`TimeoutOverflowWarning`) and clamps it to 1ms, which
// turns a long wait into an immediate return. 2147483647ms is just under 25
// days, which python's `asyncio.sleep` reaches without a word, so a delay past
// it is served by re-arming rather than by one timer (`pause`).
export const MAX_TIMEOUT_MS = 2_147_483_647

/** A deadline a call runs under: when it falls on `performance.now()`'s clock, and what stops the call there. */
export interface Deadline {
  readonly at: number
  readonly fire: () => void
}

const deadlines = createAsyncContext<Deadline | null>()

/**
 * Run `fn` under the deadline `seconds` from now that `fire` stops, null
 * for none. The timer `atDeadline` arms is what stops it; a guest that
 * holds the thread the timer needs (monty in an edge isolate) reads it
 * through `boundDeadline` and stops itself there. A nested line runs under
 * the earlier of it and the deadline already bound; an `own` deadline (a
 * background job's, which runs to its own limit as the line's deadline
 * leaves the line's jobs alone) replaces the one bound.
 */
export function runWithDeadline<R>(
  seconds: number | null,
  fire: () => void,
  fn: () => R | Promise<R>,
  own = false,
): R | Promise<R> {
  const outer = own ? null : (deadlines.getStore() ?? null)
  const mine = seconds === null ? null : { at: performance.now() + seconds * 1000, fire }
  return deadlines.run(mine === null || (outer !== null && outer.at <= mine.at) ? outer : mine, fn)
}

/**
 * The deadline the running call is under: null for none, and null where
 * the host cannot tell one call's binding from another's, so no call
 * stops at a deadline that is not its own.
 */
export function boundDeadline(): Deadline | null {
  return asyncContextIsolatesTasks ? (deadlines.getStore() ?? null) : null
}

/**
 * Call `fire` once `seconds` have passed, and return what cancels it. A
 * delay past what one timer takes is waited out in turns.
 */
export function atDeadline(seconds: number, fire: () => void): () => void {
  const at = performance.now() + seconds * 1000
  let timer: ReturnType<typeof setTimeout>
  const arm = (): void => {
    timer = setTimeout(
      () => {
        if (performance.now() < at) arm()
        else fire()
      },
      Math.min(Math.max(at - performance.now(), 0), MAX_TIMEOUT_MS),
    )
  }
  arm()
  return () => {
    clearTimeout(timer)
  }
}

/** A result one caller waits for and another gives, as Python's `asyncio.Future`. */
export class Future<T = void> {
  readonly promise: Promise<T>
  /** Give the result; a later one is dropped. */
  resolve: (value: T) => void = () => undefined

  constructor() {
    this.promise = new Promise((resolve) => {
      this.resolve = resolve
    })
  }
}

/** Whether `work` settled within `seconds`. Leaves no timer behind. */
export async function settledWithin(work: Promise<unknown>, seconds: number): Promise<boolean> {
  const timer = new AbortController()
  const settled = work.then(
    () => true,
    () => true,
  )
  try {
    return await Promise.race([settled, pause(seconds, timer.signal).then(() => false)])
  } finally {
    timer.abort()
  }
}

/**
 * What a stop that names a signal aborts with (`timeout`'s TERM): what the
 * stopped run started gets a stop's grace to finish, a guest landing the
 * file it left open, as one a `kill` stops does through its process's
 * signal. Python cancels the run and joins it whole, so it needs none.
 * It is an AbortError, as a plain `abort()` is, since `throwIfAborted`
 * throws the reason itself and every check keys on that name.
 */
export class SignalStop extends DOMException {
  /** @param sent the signal, or the process it stopped, which names the one it ends of. */
  constructor(
    private readonly sent:
      | number
      | { readonly stoppedBy: number | null; logSignal(): number | null },
  ) {
    super('execute aborted', 'AbortError')
  }

  get signal(): number {
    return typeof this.sent === 'number' ? this.sent : (this.sent.stoppedBy ?? 9)
  }

  /** The signal for the line's log, which no later one changes. */
  logged(): number {
    return typeof this.sent === 'number' ? this.sent : (this.sent.logSignal() ?? 9)
  }
}

/** The signal a stop named, through any signal merged over it; null for a plain abort. */
export function stopSignal(signal: AbortSignal | null | undefined): number | null {
  const reason: unknown = signal?.aborted === true ? signal.reason : undefined
  return reason instanceof SignalStop ? reason.signal : null
}

/** Settle with `promise`, or reject as an abort as soon as `signal` fires. */
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    // The promise is still ours to settle; a later rejection with no
    // listener would surface as an unhandled error.
    void promise.catch(() => undefined)
    return Promise.reject(makeAbortError(signal))
  }
  let onAbort = (): void => undefined
  return new Promise<T>((resolve, reject) => {
    onAbort = (): void => {
      reject(makeAbortError(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, reject)
  }).finally(() => {
    signal.removeEventListener('abort', onAbort)
  })
}

/**
 * Wait `seconds`, or until `signal` fires: a poll's interval, whose loop looks
 * at the signal itself. A wait past what one timer takes runs in turns, and an
 * infinite one on the signal alone, so with no signal it never ends, as
 * `asyncio.sleep(inf)` does not.
 */
export async function pause(seconds: number, signal?: AbortSignal): Promise<void> {
  if (hasAborted(signal)) return
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let left = seconds * 1000
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const arm = (): void => {
      const step = Math.min(left, MAX_TIMEOUT_MS)
      left -= step
      timer = setTimeout(() => {
        if (left > 0) arm()
        else done()
      }, step)
    }
    if (Number.isFinite(left)) arm()
    signal?.addEventListener('abort', done, { once: true })
  })
}
