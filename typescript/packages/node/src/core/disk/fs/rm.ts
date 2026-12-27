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
import { lstat, readdir, rm, rmdir, unlink } from 'node:fs/promises'
import { sep } from 'node:path'

import { boundedMap } from '@struktoai/mirage-core/concurrency/limiter'
import { record, startOp } from '@struktoai/mirage-core/observe/context'
import { VFSName } from '@struktoai/mirage-core/types'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { diskWalkError } from '../errors.ts'
import { resolveInside } from '../utils.ts'

/**
 * Remove an entry and all under it, going on past each one that stays, and
 * answer the first one's error, null when all went. A directory that cannot
 * be listed goes all the same when it is empty, a link another process put in
 * a listed directory's place goes as a link, and an entry gone before its
 * turn is no failure. The answer waits for every removal started: Node's
 * recursive `rm` answers at its first refusal while the others run on, and
 * one of them can take a file written after the answer. Mirrors Python's
 * `_remove_tree`, which holds each directory it enters open; Node has only
 * their paths, so a swap of one already entered is beyond this walk, as it is
 * beyond `resolveInside`.
 *
 * @param host - the entry.
 * @param listed - whether it was listed as a directory. That may be old by
 *   the entry's turn, so it is asked again before the entry is entered.
 */
async function removeTree(host: Buffer, listed: boolean): Promise<unknown> {
  let unlisted: unknown = null
  try {
    if (listed && (await lstat(host)).isDirectory()) {
      const entries = await readdir(host, { withFileTypes: true, encoding: 'buffer' }).catch(
        (err: unknown) => {
          unlisted = err
          return []
        },
      )
      const below = Buffer.concat([host, Buffer.from(sep)])
      const stays = await boundedMap(
        entries,
        (entry) => removeTree(Buffer.concat([below, entry.name]), entry.isDirectory()),
        16,
      )
      const first = stays.find((err) => err !== null)
      if (first !== undefined) return first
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
  const full = await resolveInside(client.root, path)
  const timer = startOp()
  try {
    const stays = await removeTree(Buffer.from(full), true)
    if (stays !== null) throw diskWalkError(stays, full, path)
  } finally {
    // Also when an entry stayed: the rest of the tree has gone, as on the
    // object stores.
    record('rm_r', path.virtual, VFSName.DISK, 0, timer)
  }
}
