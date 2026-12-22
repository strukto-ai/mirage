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

import { FileStat, FileType } from '../../../types.ts'
import type { PathSpec } from '../../../types.ts'
import { lookupError } from './dest.ts'
import { contentTypeForPath } from '../../../utils/filetype.ts'
import type { RedisAccessor } from '../../../accessor/redis.ts'
import type { RedisStoreLike } from '../../../vfs/redis/store.ts'
import { gnuBasename, norm } from '../../../utils/path.ts'
import { rstripSlash } from '../../../utils/slash.ts'

function decodeAttrs(raw: Record<string, string>): {
  mode?: number
  uid?: number | string
  gid?: number | string
  atime?: string
} {
  const out: { mode?: number; uid?: number | string; gid?: number | string; atime?: string } = {}
  if (raw.mode !== undefined) out.mode = parseInt(raw.mode, 10)
  for (const key of ['uid', 'gid'] as const) {
    const val = raw[key]
    if (val !== undefined) out[key] = /^\d+$/.test(val) ? parseInt(val, 10) : val
  }
  if (raw.atime !== undefined) out.atime = raw.atime
  return out
}

// The stat of the normalized key `p` from what the store holds for it.
// Mirrors Python's `_from_fields`.
function fromFields(
  p: string,
  isDir: boolean,
  raw: Record<string, string>,
  size: number | null,
  modified: string | null,
): FileStat {
  const attrs = decodeAttrs(raw)
  if (isDir) {
    return new FileStat({
      name: gnuBasename(p),
      modified,
      type: FileType.DIRECTORY,
      mode: attrs.mode ?? null,
      uid: attrs.uid ?? null,
      gid: attrs.gid ?? null,
      atime: attrs.atime ?? null,
    })
  }
  return new FileStat({
    name: gnuBasename(p),
    size,
    modified,
    type: FileType.FILE,
    content: contentTypeForPath(p),
    mode: attrs.mode ?? null,
    uid: attrs.uid ?? null,
    gid: attrs.gid ?? null,
    atime: attrs.atime ?? null,
  })
}

/**
 * What `stat` answers for each normalized key the store holds, in one
 * pipeline. Mirrors Python's `key_stats`.
 */
export async function keyStats(
  store: RedisStoreLike,
  keys: readonly [string, boolean][],
): Promise<FileStat[]> {
  const fields = await store.statMany(keys)
  return keys.map(([p, isDir], i) => {
    const [raw, size, modified] = fields[i] ?? [{}, null, null]
    return fromFields(p, isDir, raw, size, modified)
  })
}

// A key may have been replaced since the listing. Ask for all the fields
// and permissions of stat together, including the existence of an empty file.
export async function confirmListingStats(
  store: RedisStoreLike,
  path: PathSpec,
  rows: readonly FileStat[],
): Promise<boolean> {
  if (!store.statManyAt) return false
  const base = rstripSlash(norm(path.mountPath))
  const stats = await store.statManyAt(rows.map((row) => `${base}/${row.name}`))
  if (stats.length !== rows.length) return false
  return rows.every((row, i) => {
    const fields = stats[i]
    if (fields === undefined) return false
    const [isDir, isFile, raw, size, modified] = fields
    if (isDir || !isFile || row.size !== size || row.modified !== modified) return false
    const attrs = decodeAttrs(raw)
    return (
      row.mode === (attrs.mode ?? null) &&
      row.uid === (attrs.uid ?? null) &&
      row.gid === (attrs.gid ?? null) &&
      row.atime === (attrs.atime ?? null)
    )
  })
}

/**
 * What is at a path, asked in one round trip: whether a directory or a file is
 * there and the fields either keeps under its name go out in one pipeline
 * (`statAt`), rather than each waiting for the one before, and on one
 * connection. Mirrors Python's `stat`.
 */
export async function stat(accessor: RedisAccessor, path: PathSpec): Promise<FileStat> {
  const p = norm(path.mountPath)
  const store = accessor.store
  const [isDir, isFile, raw, size, modified] = await store.statAt(p)
  if (isDir) return fromFields(p, true, raw, null, modified)
  if (isFile) return fromFields(p, false, raw, size, modified)
  throw await lookupError(store, path, p)
}
