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

import type { DiskAccessor } from '../../../accessor/disk.ts'
import { access, chmod, constants, copyFile, stat } from 'node:fs/promises'

import { record, startOp } from '@struktoai/mirage-core/observe/context'
import { VFSName } from '@struktoai/mirage-core/types'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { DEFAULT_FILE_MODE } from '@struktoai/mirage-core/utils/mode'
import { diskError } from '../errors.ts'
import { resolveInside } from '../utils.ts'

export async function copy(accessor: DiskAccessor, src: PathSpec, dst: PathSpec): Promise<void> {
  const s = await resolveInside(accessor.root, src)
  const d = await resolveInside(accessor.root, dst)
  const timer = startOp()
  try {
    try {
      // copyFile gives the copy its source's mode; a copy keeps the mode the
      // file it lands on had, and a new one a new file's, as cp's open does.
      const held = await stat(d).then(
        (st) => st.mode & 0o7777,
        () => DEFAULT_FILE_MODE,
      )
      await copyFile(s, d)
      await chmod(d, held)
    } catch (err) {
      // copyFile reports ENOENT and EACCES for either operand, so the operand
      // to blame is only knowable after the failure: probe whether the source
      // reads to tell them apart.
      let blame = dst
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'EACCES') {
        const srcUnreadable = await access(s, constants.R_OK).then(
          () => false,
          () => true,
        )
        if (srcUnreadable) blame = src
      }
      throw diskError(err, blame)
    }
  } finally {
    // Also when the copy raised: copyFile that fails part-way has already
    // written the destination, as on the object stores.
    record('copy', dst.virtual, VFSName.DISK, 0, timer)
  }
}
