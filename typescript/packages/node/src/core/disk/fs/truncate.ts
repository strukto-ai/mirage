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

import type { DiskState } from '../client.ts'
import { open } from 'node:fs/promises'
import { constants } from 'node:fs'

import { record, startOp } from '@struktoai/mirage-core/observe/context'
import { VFSName } from '@struktoai/mirage-core/types'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { diskError } from '../errors.ts'
import { resolveInside } from '../utils.ts'

export async function truncate(
  client: DiskState,
  path: PathSpec,
  length: number,
  noCreate = false,
): Promise<void> {
  const timer = startOp()
  const full = await resolveInside(client.root, path)
  const flags = constants.O_WRONLY | (noCreate ? 0 : constants.O_CREAT)
  let handle
  try {
    handle = await open(full, flags, 0o666)
  } catch (err) {
    if (noCreate && (err as NodeJS.ErrnoException).code === 'ENOENT') return
    throw diskError(err, path)
  }
  try {
    await handle.truncate(length)
  } catch (err) {
    throw diskError(err, path)
  } finally {
    await handle.close()
  }
  record('truncate', path.virtual, VFSName.DISK, 0, timer)
}
