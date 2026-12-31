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

import { createAsyncContext } from '../stdlib/contextvars.ts'

/**
 * Set while the workspace serves a call: what runs there is the workspace's
 * own code, so node's patched `fs` (`patchNodeFs`) sends its calls to node.
 * It follows the call through every await the workspace makes and ends where
 * the caller's own code resumes, an iterator the caller handed over included
 * (`callersOwn`). Mirrors Python's `SERVING`.
 */
export const SERVING = createAsyncContext<boolean>()

/**
 * `source`, an iterator a caller handed the workspace, pulled and closed as
 * the caller's own code whoever pulls it: a generator that reads a mounted
 * path finds the mount's file. Bytes, and an iterator the workspace's own
 * code hands on, are passed as they are. Mirrors Python's `callers_own`.
 */
export function callersOwn<S>(source: S): S {
  if (SERVING.getStore() === true || typeof source !== 'object' || source === null) return source
  if (!(Symbol.asyncIterator in source)) return source
  const asCaller = <R>(fn: () => R): R => SERVING.run(false, fn) as R
  const own = (iterator: AsyncIterator<unknown>): AsyncIterableIterator<unknown> => {
    const close = iterator.return?.bind(iterator)
    return {
      next: () => asCaller(() => iterator.next()),
      ...(close === undefined ? {} : { return: () => asCaller(() => close()) }),
      [Symbol.asyncIterator]() {
        return this
      },
    }
  }
  const given = source as AsyncIterable<unknown>
  if ('next' in given) return own(given as AsyncIterableIterator<unknown>) as S
  return { [Symbol.asyncIterator]: () => own(asCaller(() => given[Symbol.asyncIterator]())) } as S
}

/** Run `fn` marked as the workspace serving a call. Mirrors Python's `serving`. */
export function serving<T>(fn: () => T): T {
  return SERVING.run(true, fn) as T
}
