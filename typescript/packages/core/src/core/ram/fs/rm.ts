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
import { norm } from '../../../utils/path.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { touchParent } from './dest.ts'

export async function rmR(client: RAMState, path: PathSpec): Promise<void> {
  const p = norm(path.mountPath)
  const prefix = rstripSlash(p) + '/'
  if (client.store.files.has(p) || client.store.dirs.has(p)) touchParent(client.store, p)
  for (const key of [...client.store.files.keys()]) {
    if (key === p || key.startsWith(prefix)) {
      client.store.files.delete(key)
      client.store.modified.delete(key)
      client.store.attrs.delete(key)
    }
  }
  for (const key of [...client.store.dirs]) {
    if (key === p || key.startsWith(prefix)) {
      client.store.dirs.delete(key)
      client.store.modified.delete(key)
      client.store.attrs.delete(key)
    }
  }
  return Promise.resolve()
}
