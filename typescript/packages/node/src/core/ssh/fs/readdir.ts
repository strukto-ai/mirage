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

import { modeType, S_IFDIR, S_IFREG } from '@struktoai/mirage-core/utils/stat_view'
import type { FileEntryWithStats, Stats } from 'ssh2'
import { FileStat, FileType, type PathSpec } from '@struktoai/mirage-core/types'
import { eacces, listingError } from '@struktoai/mirage-core/errors/fs'
import { mountPrefixOf, rawPathOf } from '@struktoai/mirage-core/utils/key_prefix'
import { wallNs } from '@struktoai/mirage-core/utils/dates'
import { rstripSlash } from '@struktoai/mirage-core/utils/slash'
import { compareCodePoints } from '@struktoai/mirage-core/utils/sort'
import type { SSHAccessor } from '../../../accessor/ssh.ts'
import { attrsToFileStat, type SshAttrs } from './stat.ts'
import { parseEntries, treeCommand } from '@struktoai/mirage-core/core/posix/fs/stat'
import { joinRoot } from '@struktoai/mirage-core/core/posix/utils'
import { isNoSuchFile, isPermissionDenied } from '../utils.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.core.ssh.fs.readdir')

const FIND_TYPES: Readonly<Record<string, number>> = { d: S_IFDIR, f: S_IFREG }

async function attrsOrNull(accessor: SSHAccessor, key: string): Promise<Stats | null> {
  const sftp = await accessor.sftp()
  const remote = joinRoot(accessor.config.root ?? '/', key)
  return await new Promise<Stats | null>((resolveFn, rejectFn) => {
    sftp.stat(remote, (err, stats) => {
      if (err !== undefined) {
        // SFTP 3 has one code for every unresolvable name, so a component
        // under a file arrives as NO_SUCH_FILE just like one that is simply
        // absent. Both mean "this name does not resolve", which is what a
        // probe asks.
        if (isNoSuchFile(err)) resolveFn(null)
        else rejectFn(err)
        return
      }
      resolveFn(stats)
    })
  })
}

async function isFile(accessor: SSHAccessor, key: string): Promise<boolean> {
  const attrs = await attrsOrNull(accessor, key)
  return attrs !== null && modeType(attrs.mode) !== FileType.DIRECTORY
}

async function isDir(accessor: SSHAccessor, key: string): Promise<boolean> {
  const attrs = await attrsOrNull(accessor, key)
  return attrs !== null && modeType(attrs.mode) === FileType.DIRECTORY
}

/**
 * A listed entry as `stat` answers it. Readdir attrs are lstat-style, so a
 * link or entry without type bits is stat'ed
 * once more, links followed, as `stat` reads it. A link that resolves to
 * nothing the session may read keeps its listed name as a file. Mirrors
 * Python's `_row_of`.
 */
async function rowOf(
  accessor: SSHAccessor,
  key: string,
  entry: FileEntryWithStats,
  nowNs: bigint,
): Promise<FileStat> {
  // ssh2 types every field as present, but a server may leave the times (or
  // size) out of a readdir entry; read them as optional.
  const attrs: SshAttrs = entry.attrs
  const kind = modeType(attrs.mode)
  if (kind !== undefined && kind !== FileType.SYMLINK) {
    return attrsToFileStat(entry.filename, attrs, nowNs)
  }
  const followed = await attrsOrNull(accessor, key).catch((err: unknown) => {
    if (isPermissionDenied(err)) return null
    throw err
  })
  if (followed === null) return new FileStat({ name: entry.filename, type: FileType.FILE })
  return attrsToFileStat(entry.filename, followed, nowNs)
}

export async function readdir(accessor: SSHAccessor, p: PathSpec): Promise<FileStat[]> {
  const mountPrefix = mountPrefixOf(p.virtual, p.vfsPath)
  const virtual = p.pattern !== null ? p.directory.slice(mountPrefix.length) || '/' : rawPathOf(p)
  const sftp = await accessor.sftp()
  const remote = joinRoot(accessor.config.root ?? '/', virtual)
  const nowNs = wallNs()
  const list = await new Promise<FileEntryWithStats[] | null>((resolveFn, rejectFn) => {
    sftp.readdir(remote, (err, entries) => {
      if (err !== undefined) {
        if (isNoSuchFile(err)) resolveFn(null)
        else rejectFn(isPermissionDenied(err) ? eacces(p) : err)
        return
      }
      resolveFn(entries)
    })
  })
  if (list === null) {
    throw await listingError(
      p,
      virtual,
      (key) => isFile(accessor, key),
      (key) => isDir(accessor, key),
    )
  }
  const base = rstripSlash(virtual)
  const found = list
    .filter((entry) => entry.filename !== '.' && entry.filename !== '..')
    .sort((x, y) => compareCodePoints(x.filename, y.filename))
  return Promise.all(
    found.map((entry) => rowOf(accessor, `${base}/${entry.filename}`, entry, nowNs)),
  )
}

/**
 * Every file and directory under a directory, each as `stat` answers it, from
 * one find on the server, where a walk sends a readdir per directory.
 *
 * Only an exit of 0 with nothing on stderr, a directory at `p`, and entries
 * that are each a directory or a regular file answer: a server that runs no
 * commands, a find without `-printf` (busybox, BSD), an entry it could not
 * read, a link loop, a broken link or a special file leaves the walk to
 * readdir, which reports each as it does today. Mirrors Python's `read_tree`.
 */
export async function readTree(
  accessor: SSHAccessor,
  p: PathSpec,
): Promise<Map<string, FileStat> | null> {
  const scope = joinRoot(accessor.config.root ?? '/', rawPathOf(p))
  let status: number | null
  let out: Uint8Array
  let err: Uint8Array
  const nowNs = wallNs()
  try {
    ;[status, out, err] = await accessor.run(treeCommand(scope))
  } catch (error) {
    logger.debug?.(`ssh tree left to the walk: ${String(error)}`)
    return null
  }
  const found = status === 0 && err.length === 0 ? parseEntries(out) : null
  if (found === null) return null
  const rows = new Map<string, FileStat>()
  let top = false
  for (const row of found) {
    const type = FIND_TYPES[row.kind]
    if (type === undefined) return null
    if (row.rel === '') {
      top = type === S_IFDIR
      continue
    }
    rows.set(
      row.rel,
      attrsToFileStat(
        row.rel.split('/').pop() ?? row.rel,
        {
          mode: type | row.mode,
          size: row.size,
          mtime: row.mtime,
          atime: row.atime,
        },
        nowNs,
      ),
    )
  }
  return top ? rows : null
}
