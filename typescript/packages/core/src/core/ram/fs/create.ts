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

import { record, startOp } from '../../../observe/context.ts'
import type { RAMAccessor } from '../../../accessor/ram.ts'
import { VFSName, type PathSpec } from '../../../types.ts'
import { stampIso } from '../../../utils/dates.ts'
import { norm } from '../../../utils/path.ts'

import { checkDestParents, touchParent } from './dest.ts'

export async function create(accessor: RAMAccessor, path: PathSpec): Promise<void> {
  // Not a delegation to writeBytes: that recorded the op as 'write',
  // so a guest creating a file and one writing one were the same row
  // in the op log.
  const timer = startOp()
  const p = norm(path.mountPath)
  checkDestParents(accessor, path, p)
  const made = !accessor.store.files.has(p)
  const now = stampIso(accessor.stamped())
  accessor.store.files.set(p, new Uint8Array())
  accessor.store.modified.set(p, now)
  if (made) touchParent(accessor.store, p, now)
  record('create', path.virtual, VFSName.RAM, 0, timer)
  return Promise.resolve()
}
