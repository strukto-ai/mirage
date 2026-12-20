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
import type { PathSpec } from '../../../types.ts'
import { storageUsage, type StorageUsage } from '../../../vfs/capacity.ts'
import type { SqlDriver } from '../../../vfs/sql/types.ts'
import { SQL } from '../constants.ts'
import { inodeOf, isDir, isFile, isLink } from '../inode.ts'
import { target, walk, type Walk } from '../path.ts'

// Mounts with the same driver and limit share one whole-database count.
const shared = new WeakMap<SqlDriver, Map<number, StorageUsage>>()

export function sharedUsage(
  name: string,
  driver: SqlDriver,
  capacity: number | string | null,
): StorageUsage | null {
  const usage = storageUsage(name, capacity)
  if (usage === null) return null
  const byLimit = shared.get(driver) ?? new Map<number, StorageUsage>()
  shared.set(driver, byLimit)
  const known = byLimit.get(usage.limit)
  if (known !== undefined) return known
  byLimit.set(usage.limit, usage)
  return usage
}

/** Recount mounted quotas after a write outside the VFS charge path. */
export function invalidateUsage(driver: SqlDriver): void {
  const byLimit = shared.get(driver)
  if (byLimit === undefined) return
  for (const usage of byLimit.values()) usage.stale()
}

/**
 * The bytes at `path`, a directory's files included; 0 for none. `found` is
 * the path already walked. Mirrors Python's `size_of`.
 */
export async function sizeOf(accessor: SqlAccessor, path: PathSpec, found?: Walk): Promise<number> {
  const node = target(found ?? (await walk(accessor, path)))
  if (node === null || isLink(node)) return 0
  if (!isDir(node)) return node.size
  let total = 0
  for (const row of await accessor.query(SQL.subtree, [node.ino])) {
    const child = inodeOf(row)
    if (child !== null && isFile(child)) total += child.size
  }
  return total
}

/**
 * The bytes every file of the database holds, excluding unnamed inodes from
 * incomplete publication on a synced store. Mirrors Python's `count`.
 */
export async function count(accessor: SqlAccessor): Promise<number> {
  const sql = accessor.synced()
    ? `${SQL.usedBytes} AND EXISTS (SELECT 1 FROM fs_dentry d WHERE d.ino = fs_inode.ino)`
    : SQL.usedBytes
  return Number((await accessor.query(sql))[0]?.n ?? 0)
}
