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

import type { DiskState } from '../client.ts'
import type { BigIntStats } from 'node:fs'
import { lstat, readdir, rm, rmdir, stat, unlink } from 'node:fs/promises'
import { dirname, sep } from 'node:path'

import { boundedMap } from '@struktoai/mirage-core/concurrency/limiter'
import { record, startOp } from '@struktoai/mirage-core/observe/context'
import { VFSName } from '@struktoai/mirage-core/types'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { diskWalkError } from '../errors.ts'
import { insidePath, resolveInside } from '../utils.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.core.disk.fs.rm')

/**
 * Refuses once a folder's path no longer names the folder it did: one another
 * process swapped for a link since leads elsewhere. Asked before each removal
 * in the folder, so a swap can lead astray only those already past it, not
 * all that are left. Python's walk holds its folders open and has no such
 * window; node:fs takes paths alone.
 *
 * @param folder - the folder's path.
 * @param was - what the path named when the walk came to it.
 * @param named - the path a refusal names.
 */
async function unmoved(
  folder: string | Buffer,
  was: BigIntStats | null,
  named: string | Buffer = folder,
): Promise<void> {
  const now = await stat(folder, { bigint: true })
  if (now.dev === was?.dev && now.ino === was.ino) return
  throw Object.assign(new Error(`${String(folder)} moved during the removal`), {
    code: 'ENOTDIR',
    path: String(named),
  })
}

/**
 * Remove an entry and all under it, going on past each one that stays, and
 * answer the first one's error, null when all went. A directory that cannot
 * be listed goes all the same when it is empty, a link another process put in
 * a listed directory's place goes as a link, and an entry gone before its
 * turn is no failure. The answer waits for every removal started: Node's
 * recursive `rm` answers at its first refusal while the others run on, and
 * one of them can take a file written after the answer. Mirrors Python's
 * `_remove_tree`.
 *
 * @param host - the entry.
 * @param listed - whether it was listed as a directory. That may be old by
 *   the entry's turn, so it is asked again before the entry is entered.
 * @param reached - refuses once the entry's folder is another (`unmoved`),
 *   asked anew to vouch for what was just looked up in it.
 */
async function removeTree(
  host: Buffer,
  listed: boolean,
  reached: (anew: boolean) => Promise<void>,
): Promise<unknown> {
  let unlisted: unknown = null
  try {
    const info = listed ? await lstat(host, { bigint: true }) : null
    await reached(listed)
    if (info?.isDirectory() === true) {
      const entries = await readdir(host, { withFileTypes: true, encoding: 'buffer' }).catch(
        (err: unknown) => {
          unlisted = err
          return []
        },
      )
      const below = Buffer.concat([host, Buffer.from(sep)])
      // One answer serves every removal waiting for it: each starts as it comes.
      let asked: Promise<void> | null = null
      const inside = (anew: boolean): Promise<void> => {
        if (asked !== null && !anew) return asked
        const asking = unmoved(host, info).finally(() => {
          if (asked === asking) asked = null
        })
        asked = asking
        return asking
      }
      const stays = await boundedMap(
        entries,
        (entry) => removeTree(Buffer.concat([below, entry.name]), entry.isDirectory(), inside),
        16,
      )
      const first = stays.find((err) => err !== null)
      if (first !== undefined) return first
      await reached(false)
      await rmdir(host)
    } else if (process.platform === 'win32') {
      // Windows unlinks no read-only file, and Node's own rm makes it writable.
      await rm(host, { force: true })
    } else {
      await unlink(host)
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return unlisted ?? err
  }
  return null
}

export async function rmR(client: DiskState, path: PathSpec): Promise<void> {
  const full = insidePath(client.root, path.mountPath)
  const folder = dirname(full)
  // Looked at before the path is proved, never after, so it is of what the
  // proof then finds no link on the way to (`folderInside`).
  const was = await stat(folder, { bigint: true }).catch((err: unknown) => {
    logger.debug?.(`rm: no stat for ${folder}: ${String(err)}`)
    return null
  })
  await resolveInside(client.root, path)
  const timer = startOp()
  try {
    const stays = await removeTree(Buffer.from(full), true, () => unmoved(folder, was, full))
    if (stays !== null) throw diskWalkError(stays, full, path)
  } finally {
    // Also when an entry stayed: the rest of the tree has gone, as on the
    // object stores.
    record('rm_r', path.virtual, VFSName.DISK, 0, timer)
  }
}
