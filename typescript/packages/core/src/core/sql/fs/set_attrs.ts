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
import { einval } from '../../../errors/fs.ts'
import { record, startOp } from '../../../observe/context.ts'
import { VFSName, type PathSpec, type SetAttrFields } from '../../../types.ts'
import type { SqlStatement } from '../../../vfs/sql/types.ts'
import { MAX_SYNC_MTIME_NS } from '../constants.ts'
import { byIno, stampOf, touched } from '../inode.ts'
import { found, refuseLink, walk } from '../path.ts'

/**
 * Set an entry's mtime in its inode, to the nanosecond the time gives, and
 * hand back every other field, which the store keeps no column for. A synced
 * database also keeps the permission bits, and counts each mtime set by
 * hand, so a time set back to an earlier one still reads as a change.
 * Mirrors Python's `set_attrs`.
 *
 * @param accessor the mount's database.
 * @param path the entry.
 * @param fields the mode, owners and ISO times asked for.
 * @returns the fields not applied here.
 */
export async function setAttrs(
  accessor: SqlAccessor,
  path: PathSpec,
  fields: SetAttrFields,
): Promise<Record<string, number | string>> {
  const timer = startOp()
  const w = await walk(accessor, path)
  const node = found(w, path)
  refuseLink(node, path)
  const synced = accessor.synced()
  const statements: SqlStatement[] = []
  if (fields.mtime !== undefined) {
    const stamp = stampOf(fields.mtime)
    statements.push(touched(byIno(node.ino), stamp))
    if (synced) {
      const [seconds, nanoseconds] = stamp
      if (!Number.isFinite(seconds)) throw einval(path)
      const ns = BigInt(seconds) * 1_000_000_000n + BigInt(nanoseconds)
      if (ns < 0n || ns > MAX_SYNC_MTIME_NS) {
        throw einval(path, 'Modification time is outside the sync archive range')
      }
      statements.push({
        sql: `INSERT INTO sync_attr (ino, mtime_generation) VALUES (?, 1)
          ON CONFLICT(ino) DO UPDATE SET mtime_generation = mtime_generation + 1`,
        params: [node.ino],
      })
    }
  }
  if (fields.mode !== undefined && synced) {
    statements.push({
      sql: `INSERT INTO sync_attr (ino, perm) VALUES (?, ?)
        ON CONFLICT(ino) DO UPDATE SET perm = excluded.perm`,
      params: [node.ino, fields.mode & 0o7777],
    })
  }
  await accessor.batch(statements)
  record('setattr', path.virtual, VFSName.SQL, 0, timer)
  const rest: Record<string, number | string> = {}
  if (fields.mode !== undefined && !synced) rest.mode = fields.mode
  if (fields.uid !== undefined) rest.uid = fields.uid
  if (fields.gid !== undefined) rest.gid = fields.gid
  if (fields.atime !== undefined) rest.atime = fields.atime
  return rest
}
