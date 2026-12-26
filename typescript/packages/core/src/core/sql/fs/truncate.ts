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

import type { SqlClient } from '../client.ts'
import { record, startOp } from '../../../observe/context.ts'
import { VFSName, type PathSpec } from '../../../types.ts'
import { FILE } from '../constants.ts'
import { cutBytes } from '../data.ts'
import { makeNode, nowStamp, resizedFrom } from '../inode.ts'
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

/**
 * Resize a file to `length` bytes: cut its rows, or grow it by its size alone,
 * which reads as zeros. A missing file is made at that size unless
 * `noCreate`. Mirrors Python's `truncate`.
 */
export async function truncate(
  client: SqlClient,
  path: PathSpec,
  length: number,
  noCreate = false,
): Promise<void> {
  const timer = startOp()
  const w = await walk(client, path)
  checkDestParents(w, path)
  checkArchivePath(client, w, path)
  checkWriteTarget(w, path)
  const node = target(w)
  if (node === null) {
    if (noCreate) return
    await client.batch(makeNode(client, parentRef(w), leaf(w), FILE, length, nowStamp(client)))
  } else {
    await landFresh(client, node, async (n) => [
      ...(await cutBytes(client, n, length)),
      resizedFrom(n, length, nowStamp(client, n)),
    ])
  }
  record('truncate', path.virtual, VFSName.SQL, 0, timer)
}
