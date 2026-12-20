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

import type { SqlAccessor } from '../../../accessor/sql.ts'
import { record, startOp } from '../../../observe/context.ts'
import { VFSName, type PathSpec } from '../../../types.ts'
import { FILE } from '../constants.ts'
import { byIno, makeNode, nowStamp, resizedFrom } from '../inode.ts'
import {
  checkArchivePath,
  checkDestParents,
  checkWriteTarget,
  leaf,
  parentRef,
  target,
  walk,
} from '../path.ts'
import { landFresh } from './write.ts'

/** Make an empty file, or empty the one there. Mirrors Python's `create`. */
export async function create(accessor: SqlAccessor, path: PathSpec): Promise<void> {
  const timer = startOp()
  const w = await walk(accessor, path)
  checkDestParents(w, path)
  checkArchivePath(accessor, w, path)
  checkWriteTarget(w, path)
  const node = target(w)
  if (node === null) {
    await accessor.batch(makeNode(accessor, parentRef(w), leaf(w), FILE, 0, nowStamp(accessor)))
  } else {
    await landFresh(accessor, node, (n) =>
      Promise.resolve([
        { sql: `DELETE FROM fs_data WHERE ino = ${byIno(n.ino).sql}` },
        resizedFrom(n, 0, nowStamp(accessor, n)),
      ]),
    )
  }
  record('create', path.virtual, VFSName.SQL, 0, timer)
}
