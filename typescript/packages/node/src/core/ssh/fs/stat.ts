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

import { eacces, enoent, exdev } from '@struktoai/mirage-core/errors/fs'
import { FileStat, FileType, type PathSpec } from '@struktoai/mirage-core/types'
import { epochToIso, wallNs } from '@struktoai/mirage-core/utils/dates'
import { contentTypeForPath } from '@struktoai/mirage-core/utils/filetype'
import { joinRoot } from '@struktoai/mirage-core/core/posix/utils'
import { mountedPath, rawPathOf } from '@struktoai/mirage-core/utils/key_prefix'
import { posixNormpath } from '@struktoai/mirage-core/utils/path'
import { rstripSlash } from '@struktoai/mirage-core/utils/slash'
import { modeType } from '@struktoai/mirage-core/utils/stat_view'
import type { Stats } from 'ssh2'
import type { SSHAccessor } from '../../../accessor/ssh.ts'
import { tokenOf } from '../fingerprint.ts'
import { isNoSuchFile, isPermissionDenied, sftpCall } from '../utils.ts'

export interface SshAttrs {
  size?: number
  mode?: number
  mtime?: number
  atime?: number
  uid?: number
  gid?: number
}

export function attrsToFileStat(name: string, attrs: SshAttrs, nowNs: bigint): FileStat {
  const modified = attrs.mtime !== undefined ? epochToIso(attrs.mtime) : null
  const extra: Record<string, unknown> = {}
  if (attrs.mode !== undefined) extra.mode = attrs.mode
  if (attrs.uid !== undefined) extra.uid = attrs.uid
  if (attrs.gid !== undefined) extra.gid = attrs.gid
  // Fields setattr applies natively (mode, times) surface from the
  // remote inode, so external chmod/utime stays visible, mirroring
  // disk. Ownership can never be applied natively (chown over SFTP
  // needs privileges), so it lives wholly in the namespace overlay;
  // server-side uid/gid stay in extra only.
  const mode = attrs.mode !== undefined ? attrs.mode & 0o7777 : null
  const atime = attrs.atime !== undefined ? epochToIso(attrs.atime) : null
  const type = modeType(attrs.mode) ?? FileType.FILE
  return new FileStat({
    name,
    size: type === FileType.DIRECTORY ? null : (attrs.size ?? null),
    modified,
    fingerprint:
      type === FileType.FILE ? tokenOf(attrs.size ?? null, attrs.mtime ?? null, nowNs) : null,
    type,
    content: type === FileType.FILE ? contentTypeForPath(name) : null,
    mode,
    atime,
    extra,
  })
}

export async function stat(accessor: SSHAccessor, p: PathSpec): Promise<FileStat> {
  const sftp = await accessor.sftp()
  const virtual = rawPathOf(p)
  const remote = joinRoot(accessor.config.root ?? '/', virtual)
  const nowNs = wallNs()
  const attrs = await new Promise<Stats>((resolveFn, rejectFn) => {
    // Follow symlinks (stat, not lstat), like the Python core: reads
    // follow the link, so the reported size must be the target's.
    sftp.stat(remote, (err, stats) => {
      if (err !== undefined) {
        if (isNoSuchFile(err)) rejectFn(enoent(p))
        else rejectFn(isPermissionDenied(err) ? eacces(p) : err)
        return
      }
      resolveFn(stats)
    })
  })
  const cleaned = rstripSlash(virtual)
  const name = cleaned.length === 0 ? '/' : (cleaned.split('/').pop() ?? '/')
  return attrsToFileStat(name, attrs, nowNs)
}

/** Return the remote link destination as a filterable virtual path. */
export async function realpath(accessor: SSHAccessor, path: PathSpec): Promise<[PathSpec]> {
  const sftp = await accessor.sftp()
  try {
    const root = posixNormpath(
      await sftpCall<string>((done) => {
        sftp.realpath(accessor.config.root ?? '/', done)
      }),
    )
    const remote = posixNormpath(
      await sftpCall<string>((done) => {
        sftp.realpath(joinRoot(root, rawPathOf(path)), done)
      }),
    )
    const prefix = rstripSlash(root) + '/'
    if (!root.startsWith('/') || (remote !== root && !remote.startsWith(prefix))) throw exdev(path)
    const key = remote === root ? '' : remote.slice(prefix.length)
    return [mountedPath(path, '/' + key)]
  } catch (err) {
    if (isNoSuchFile(err)) throw enoent(path)
    if (isPermissionDenied(err)) throw eacces(path)
    throw err
  }
}
