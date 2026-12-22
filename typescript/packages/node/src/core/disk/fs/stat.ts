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

import type { BigIntStats } from 'node:fs'
import type { DiskAccessor } from '../../../accessor/disk.ts'
import { readdir as fsReaddir, lstat as fsLstat, stat as fsStat } from 'node:fs/promises'
import path from 'node:path'
import { enoent } from '@struktoai/mirage-core/errors/fs'
import { encodeText } from '@struktoai/mirage-core/shell/bytes'
import { FileStat, FileType, LINK_TARGET_KEY, MetadataFields } from '@struktoai/mirage-core/types'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { contentTypeForPath } from '@struktoai/mirage-core/utils/filetype'
import { diskError } from '../errors.ts'
import { wallNs } from '@struktoai/mirage-core/utils/dates'
import { tokenOf } from '../fingerprint.ts'
import { resolveInside, shownTarget } from '../utils.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.core.disk.fs.stat')

// Linux counts a folder's links as itself, its "." and each subfolder's
// "..", and its blocks as ext4 allocates them. Other hosts count otherwise
// (APFS counts every entry and gives a folder no blocks), so there the
// folder's links are counted as Linux would and its blocks left to the ext4
// default.
const LINUX = process.platform === 'linux'

/** A folder's link count as Linux has it: 2, and 1 per subfolder; null for
 * one that went before it was counted. */
async function folderLinks(full: string): Promise<number | null> {
  try {
    const entries = await fsReaddir(full, { withFileTypes: true })
    return 2 + entries.filter((entry) => entry.isDirectory()).length
  } catch (err) {
    logger.debug?.(`${full}: links not counted: ${String(err)}`)
    return null
  }
}

/**
 * What `stat` answers for a host entry, from its host stat. `nowNs` is the
 * wall clock read before the stat; `versioned` is whether the mount stores
 * folder versions; `full` is where the entry is on the host, whose
 * subfolders give a folder its link count off Linux if requested.
 * Mirrors Python's `stat_of`.
 */
export async function statOf(
  name: string,
  st: BigIntStats,
  nowNs: bigint,
  versioned: boolean,
  full: string,
  metadataFields: MetadataFields = MetadataFields.ALL,
): Promise<FileStat> {
  const directory = st.isDirectory()
  const type = directory ? FileType.DIRECTORY : FileType.FILE
  // The host already returned the file size. Always keep it, even for
  // a names-only walk, as DiskVFS declares sizesAlwaysKnown.
  const size = directory ? null : Number(st.size)
  if (metadataFields === MetadataFields.BASIC) return new FileStat({ name, type, size })

  let nlink = null
  if (metadataFields & MetadataFields.NLINK) {
    nlink = directory && !LINUX ? await folderLinks(full) : Number(st.nlink)
  }
  let blocks = null
  if (metadataFields & MetadataFields.BLOCKS && (!directory || LINUX)) {
    const count = Number(st.blocks)
    if (Number.isFinite(count)) blocks = count
  }
  const birthtime =
    metadataFields & MetadataFields.BIRTHTIME && st.birthtimeMs > 0n
      ? new Date(Number(st.birthtimeMs)).toISOString()
      : null
  // The folder fingerprint is its listing version. Host uid/gid stay
  // out of the row because ownership lives in the namespace overlay.
  const fingerprint =
    metadataFields & MetadataFields.FINGERPRINT && (!directory || versioned)
      ? tokenOf(st, nowNs)
      : null
  const content =
    !directory && metadataFields & MetadataFields.CONTENT ? contentTypeForPath(name) : null
  return new FileStat({
    name,
    size,
    type,
    modified:
      metadataFields & MetadataFields.MODIFIED ? new Date(Number(st.mtimeMs)).toISOString() : null,
    fingerprint,
    content,
    mode: metadataFields & MetadataFields.MODE ? Number(st.mode & 0o7777n) : null,
    atime:
      metadataFields & MetadataFields.ATIME ? new Date(Number(st.atimeMs)).toISOString() : null,
    ctime:
      metadataFields & MetadataFields.CTIME ? new Date(Number(st.ctimeMs)).toISOString() : null,
    birthtime,
    nlink,
    blocks,
  })
}

/**
 * What `stat` answers for a host link the mount shows, as the namespace
 * answers for its own: the target travels in `extra`, the size is its byte
 * length and the mode is left to the formatter. Mirrors Python's `link_of`.
 */
export function linkOf(name: string, st: BigIntStats, target: string): FileStat {
  return new FileStat({
    name,
    size: encodeText(target).length,
    modified: new Date(Number(st.mtimeMs)).toISOString(),
    type: FileType.SYMLINK,
    atime: new Date(Number(st.atimeMs)).toISOString(),
    ctime: new Date(Number(st.ctimeMs)).toISOString(),
    extra: { [LINK_TARGET_KEY]: target },
  })
}

export async function stat(
  accessor: DiskAccessor,
  p: PathSpec,
  metadataFields: MetadataFields = MetadataFields.ALL,
): Promise<FileStat> {
  const full = await resolveInside(accessor.root, p, p.mountPath, undefined, true)
  const nowNs = wallNs()
  let st
  try {
    // Only the root, which may be an alias, is followed.
    st =
      full === path.resolve(accessor.root)
        ? await fsStat(full, { bigint: true })
        : await fsLstat(full, { bigint: true })
  } catch (err) {
    throw diskError(err, p)
  }
  if (!st.isSymbolicLink())
    return statOf(path.basename(full), st, nowNs, accessor.folderVersions, full, metadataFields)
  const target = await shownTarget(accessor.root, full)
  if (target === null) throw enoent(p)
  return linkOf(path.basename(full), st, target)
}
