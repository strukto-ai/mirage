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
import { placeBytes } from '../data.ts'
import { byEntry, byIno, makeNode, nowStamp, resizedFrom, type Inode } from '../inode.ts'
import {
  checkArchivePath,
  checkDestParents,
  checkWriteTarget,
  leaf,
  parentRef,
  target,
  walk,
  type Walk,
} from '../path.ts'
import { landFresh } from './write.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.core.sql.fs.pwrite')

// Make the file `data` lands in and answer null, or answer the file another
// writer made at its name after the walk read it, which the write then lands
// on instead.
async function made(
  accessor: SqlAccessor,
  path: PathSpec,
  w: Walk,
  data: Uint8Array,
  offset: number,
): Promise<Inode | null> {
  const size = data.byteLength === 0 ? 0 : offset + data.byteLength
  try {
    await accessor.batch([
      ...makeNode(accessor, parentRef(w), leaf(w), FILE, size, nowStamp(accessor)),
      ...(await placeBytes(accessor, byEntry(parentRef(w), leaf(w)), null, offset, data)),
    ])
    return null
  } catch (err) {
    const again = await walk(accessor, path)
    const now = target(again)
    if (now === null) throw err
    checkWriteTarget(again, path)
    logger.debug?.(`${path.virtual} was made under a pwrite; landing on it: ${String(err)}`)
    return now
  }
}

/**
 * Write `data` at `offset` of a file, keeping every byte outside it, and
 * answer the file's size after. Only the rows `data` spans are rewritten, so
 * a file written a window at a time costs each window its own rows, whatever
 * the file's length. A gap past the end reads back as zeros; a missing file
 * is made, as pwrite(2) does under O_CREAT, and no bytes leave an existing
 * one as it was. Retried on the inode as it is now when another writer
 * changed it after the walk read it, or made it after the walk found none.
 * `walked` is the path as its caller walked it a step ago, which saves
 * walking it again. Mirrors Python's `pwrite`.
 */
export async function pwrite(
  accessor: SqlAccessor,
  path: PathSpec,
  data: Uint8Array,
  offset: number,
  walked?: Walk,
): Promise<number> {
  const timer = startOp()
  const w = walked ?? (await walk(accessor, path))
  checkDestParents(w, path)
  checkArchivePath(accessor, w, path)
  checkWriteTarget(w, path)
  const end = offset + data.byteLength
  let node = target(w)
  let size = data.byteLength === 0 ? 0 : end
  node ??= await made(accessor, path, w, data, offset)
  if (node !== null) {
    size = node.size
    if (data.byteLength > 0) {
      const used = await landFresh(accessor, node, async (n) => [
        ...(await placeBytes(accessor, byIno(n.ino), n, offset, data)),
        resizedFrom(n, Math.max(n.size, end), nowStamp(accessor, n)),
      ])
      size = Math.max(used.size, end)
    }
  }
  record('pwrite', path.virtual, VFSName.SQL, data.byteLength, timer)
  return size
}
