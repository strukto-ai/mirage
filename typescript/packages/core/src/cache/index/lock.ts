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

import { KeyLock } from '../lock.ts'
import type { IndexCacheStore } from './store.ts'

const locks = new WeakMap<IndexCacheStore, KeyLock>()

/**
 * Serialize an in-process refresh and its lookup for one index scope. `signal`
 * takes a caller that is stopped while it waits out of the line; Python cancels
 * its task.
 */
export function indexLock<T>(
  index: IndexCacheStore,
  path: string,
  fn: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let lock = locks.get(index)
  if (lock === undefined) {
    lock = new KeyLock()
    locks.set(index, lock)
  }
  return lock.withLock(path, fn, signal)
}
