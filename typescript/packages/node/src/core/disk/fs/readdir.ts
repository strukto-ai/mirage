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

import { lstat, type BigIntStats, type Dirent } from 'node:fs'
import nodePath from 'node:path'
import type { DiskAccessor } from '../../../accessor/disk.ts'
import {
  DirListing,
  type FileStat,
  MetadataFields,
  type PathSpec,
} from '@struktoai/mirage-core/types'
import { enoent, enotdir } from '@struktoai/mirage-core/errors/fs'
import { compareCodePoints } from '@struktoai/mirage-core/utils/sort'
import { diskError } from '../errors.ts'
import { wallNs } from '@struktoai/mirage-core/utils/dates'
import { folderVersion } from './listing_version.ts'
import { linkOf, statOf } from './stat.ts'
import { readEntries, resolveInside, shownTarget } from '../utils.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.core.disk.fs.readdir')

/**
 * An entry as `stat` answers it, null for a link the mount hides.
 */
async function rowOf(
  accessor: DiskAccessor,
  host: string,
  nowNs: bigint,
  name: string,
  st: BigIntStats,
  metadataFields: MetadataFields,
): Promise<FileStat | null> {
  if (!st.isSymbolicLink())
    return statOf(name, st, nowNs, accessor.folderVersions, host, metadataFields)
  const target = await shownTarget(accessor.root, host)
  return target === null ? null : linkOf(name, st, target)
}

/** Each slot owns the stat and row conversion through their completion. */
async function scan(
  accessor: DiskAccessor,
  full: string,
  nowNs: bigint,
  entries: readonly Dirent[],
  metadataFields: MetadataFields,
): Promise<(FileStat | null)[]> {
  const rows = new Array<FileStat | null>(entries.length)
  let failure: { reason: unknown } | undefined
  await new Promise<void>((resolve) => {
    let next = 0
    let active = 0
    let pumping = false

    function submit(index: number, entry: Dirent): void {
      let host = full
      const finish = (row: FileStat | null): void => {
        if (rows[index] !== undefined) return
        rows[index] = row
        active -= 1
        pump()
      }
      const failed = (err: unknown): void => {
        if (rows[index] !== undefined) return
        try {
          if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
            logger.debug?.(`${host} left during the scan: ${String(err)}`)
          } else {
            failure ??= { reason: err }
          }
        } catch (reason) {
          failure ??= { reason }
        }
        finish(null)
      }
      try {
        host = nodePath.join(full, entry.name)
        lstat(host, { bigint: true }, (err, st) => {
          if (err !== null) {
            failed(err)
            return
          }
          void rowOf(accessor, host, nowNs, entry.name, st, metadataFields).then(finish, failed)
        })
      } catch (err) {
        failed(err)
      }
    }

    function pump(): void {
      if (pumping) return
      pumping = true
      while (failure === undefined && active < 32) {
        const entry = entries[next]
        if (entry === undefined) break
        const index = next
        next += 1
        active += 1
        submit(index, entry)
      }
      pumping = false
      if (active === 0) resolve()
    }

    pump()
  })
  if (failure !== undefined) throw failure.reason
  return rows
}

export async function readdir(
  accessor: DiskAccessor,
  path: PathSpec,
  metadataFields: MetadataFields = MetadataFields.ALL,
): Promise<DirListing> {
  // A pattern spec addresses the directory whose entries the glob filters,
  // and the rest of this function works in mount-relative space, so the
  // directory has to be read off `dir` rather than off the virtual
  // `directory` string (python strips the prefix by hand for the same
  // reason).
  const target = path.pattern !== null ? path.dir : path
  const full = await resolveInside(accessor.root, path, target.mountPath)
  const nowNs = wallNs()
  try {
    // The version is read before the scan: a change landing during the scan
    // then leaves the stored version behind the folder's, and the next check
    // re-lists instead of serving rows that missed it.
    const version = accessor.folderVersions ? await folderVersion(full, nowNs) : null
    // A host link is listed unfollowed, or not at all when its target leaves
    // the root (shownTarget).
    const entries = await readEntries(full, true)
    const rows = await scan(accessor, full, nowNs, entries, metadataFields)
    const listed = rows.filter((row): row is FileStat => row !== null)
    listed.sort((a, b) => compareCodePoints(a.name, b.name))
    return new DirListing({ entries: listed, version })
  } catch (err) {
    // The kernel already separates ENOENT (a component does not exist) from
    // ENOTDIR (a component exists but is not a directory); keep that split
    // instead of collapsing both into one errno. Restamped onto the PathSpec
    // so the virtual path, never the real fs path, is reported.
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOTDIR') throw enotdir(path)
    if (code === 'ENOENT') throw enoent(path)
    throw diskError(err, path)
  }
}
