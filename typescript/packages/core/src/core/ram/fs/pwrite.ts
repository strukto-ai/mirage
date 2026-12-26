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
import type { RAMState } from '../client.ts'
import { VFSName, type PathSpec } from '../../../types.ts'
import { stampIso } from '../../../utils/dates.ts'
import { norm } from '../../../utils/path.ts'

import { activeDevice, activePipe, refuseTty } from '../../dev/device.ts'
import { checkCapacity, checkDestParents, checkWriteTarget, touchParent } from './dest.ts'

/**
 * Write bytes at an offset of one key. A live pipe has no offset: its bytes
 * go into the pipe, in the order they are written, which is how an open
 * descriptor delivers to a FIFO (`exec >"$1"` and a link to a substitution
 * write through here). A device that discards writes (`/dev/null`) keeps
 * nothing, so windows written into it pad nothing up to their offset. Mirrors
 * Python's pwrite.
 */
export async function pwrite(
  client: RAMState,
  path: PathSpec,
  data: Uint8Array,
  offset: number,
  signal?: AbortSignal,
): Promise<void> {
  const timer = startOp()
  const p = norm(path.mountPath)
  const pipe = activePipe(client, p)
  if (pipe !== null) {
    await pipe.write(data, path, signal)
    record('pwrite', path.virtual, VFSName.RAM, data.byteLength, timer)
    return
  }
  checkDestParents(client, path, p)
  checkWriteTarget(client, path, p)
  const device = activeDevice(client, p)
  refuseTty(device, path.virtual)
  const made = device === null && !client.store.files.has(p)
  if (device === null) {
    const size = client.store.files.get(p)?.byteLength ?? 0
    if (data.byteLength > 0) {
      const end = Math.max(size, offset + data.byteLength)
      checkCapacity(client, path, p, end)
    }
    client.store.files.splice(p, offset, data)
  }
  const now = stampIso(client.stamped())
  client.store.modified.set(p, now)
  if (made) touchParent(client.store, p, now)
  record('pwrite', path.virtual, VFSName.RAM, data.byteLength, timer)
}
