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

import { ABORT_JOIN_MS } from './constants.ts'
import { abortable, hasAborted, makeAbortError, pause } from '../stdlib/asyncio.ts'

/** Wait `ms`, and reject with an AbortError once `signal` fires. */
export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  await pause(ms / 1000, signal)
  if (hasAborted(signal)) throw makeAbortError()
}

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
