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

import type { RAMState } from '../client.ts'
import type { PathSpec } from '../../../types.ts'
import { nowIso } from '../../../utils/dates.ts'
import { norm } from '../../../utils/path.ts'
import { stripSlash } from '../../../utils/slash.ts'

import { checkDestParents, checkMkdirTarget, touchParent } from './dest.ts'

export async function mkdir(client: RAMState, path: PathSpec, parents = false): Promise<void> {
  const p = norm(path.mountPath)
  checkMkdirTarget(client, path, p, parents)
  if (parents) {
    const parts = stripSlash(p).split('/').filter(Boolean)
    let current = ''
    const now = nowIso()
    for (const part of parts) {
      current += `/${part}`
      if (!client.store.dirs.has(current)) {
        client.store.dirs.add(current)
        touchParent(client.store, current, now)
      }
      if (!client.store.modified.has(current)) {
        client.store.modified.set(current, now)
      }
    }
    return Promise.resolve()
  }
  checkDestParents(client, path, p)
  const now = nowIso()
  client.store.dirs.add(p)
  client.store.modified.set(p, now)
  touchParent(client.store, p, now)
  return Promise.resolve()
}
