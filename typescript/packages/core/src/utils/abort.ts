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

import { asyncContextIsolatesTasks, createAsyncContext } from './async_context.ts'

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
// it is served by re-arming rather than by one timer. `tail`'s own pause
// (commands/builtin/generic/tail/follow.ts) documents the infinite case of
// the same trap.
const MAX_TIMEOUT_MS = 2_147_483_647

/** Whether `work` settled within `seconds`. Leaves no timer behind. */
export async function settledWithin(work: Promise<unknown>, seconds: number): Promise<boolean> {
  const timer = new AbortController()
  const expired = sleep(seconds * 1000, timer.signal).then(
    () => false,
    () => false,
  )
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      expired,
    ])
  } finally {
    timer.abort()
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(makeAbortError())
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    let left = ms
    const onAbort = (): void => {
      if (timer !== null) clearTimeout(timer)
      reject(makeAbortError())
    }
    const arm = (): void => {
      const step = Math.min(left, MAX_TIMEOUT_MS)
      left -= step
      timer = setTimeout(() => {
        if (left > 0) {
          arm()
          return
        }
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, step)
    }
    arm()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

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

/** How long a cancelled tree gets to unwind before the caller is released anyway. */
export const ABORT_JOIN_MS = 250

/**
 * The twin of Python's `run_cancellable`: cancel, then join. A cancelled
 * asyncio task unwinds at its next await, so Python joins it fully. A JS
 * promise cannot be cancelled, so once `signal` fires the tree is given
 * `graceMs` to reach a checkpoint, close its producers and settle with
 * its own error (which keeps the caller's abort reason); a leaf that is
 * blocked past that is left running and the caller is released. A
 * function is asked for the grace when the signal fires; it may answer with
 * a promise that resolves once the grace is over, and is told by its own
 * signal when nobody waits for that any more.
 */
export async function runCancellable<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  graceMs: number | ((done: AbortSignal) => number | Promise<void>) = ABORT_JOIN_MS,
): Promise<T> {
  if (signal === undefined) return promise
  try {
    return await abortable(promise, signal)
  } catch (error) {
    if (!signal.aborted) throw error
    const done = new AbortController()
    const left = typeof graceMs === 'function' ? graceMs(done.signal) : graceMs
    const over = typeof left === 'number' ? sleep(left, done.signal) : left
    const grace = over.then((): never => {
      throw makeAbortError(signal)
    })
    try {
      return await Promise.race([promise, grace])
    } finally {
      done.abort()
    }
  }
}
