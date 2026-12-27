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
import { constants } from 'node:fs'
import { access, lstat, open, readdir, rm, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import { basename, dirname, relative, resolve, sep } from 'node:path'

import { boundedMap } from '@struktoai/mirage-core/concurrency/limiter'
import { enotdir } from '@struktoai/mirage-core/errors/fs'
import { record, startOp } from '@struktoai/mirage-core/observe/context'
import { VFSName } from '@struktoai/mirage-core/types'
import type { PathSpec } from '@struktoai/mirage-core/types'
import { diskError, diskWalkError } from '../errors.ts'
import { resolveInside } from '../utils.ts'
import { getLogger } from '@struktoai/mirage-core/utils/log'

const logger = getLogger('mirage.core.disk.fs.rm')

/**
 * Run `use` on a folder below another, with a path that is the folder itself:
 * a link another process then puts in the place of its name, or of one above
 * it, leads nothing in it elsewhere. Each name on the way is entered from the
 * last and never through a link. node:fs takes paths alone, but Linux has such
 * a path for a folder held open, and macOS for a folder's ids; macOS looks
 * those up by name, so a prefix (since 15.4) has it refuse a link that comes in
 * between. Windows, and a system or volume without them, go by the name, where
 * a link put in a folder's place once it was entered can still lead astray, as
 * it can Node's own `rm`. Mirrors Python's `_opened`.
 *
 * @param top - the path that reaches the folder it starts from.
 * @param names - the names on the way, none for `top` itself.
 */
async function opened<T>(
  top: Buffer,
  names: readonly Buffer[],
  use: (folder: Buffer) => Promise<T>,
): Promise<T> {
  const [name, ...below] = names
  if (name === undefined) return use(top)
  const at = Buffer.concat([top, Buffer.from(sep), name])
  let reached = at
  let handle: FileHandle | null = null
  try {
    let own = ''
    if (process.platform === 'linux') {
      handle = await open(at, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      own = `/proc/self/fd/${String(handle.fd)}`
    } else {
      const info = await lstat(at, { bigint: true })
      if (!info.isDirectory()) throw enotdir(String(at))
      own = `/.nofollow/.vol/${String(info.dev)}/${String(info.ino)}`
    }
    if (process.platform !== 'win32') {
      try {
        await access(own)
        reached = Buffer.from(own)
      } catch (err) {
        logger.debug?.(`rm: ${String(at)} goes by its name: ${String(err)}`)
      }
    }
    return await opened(reached, below, use)
  } finally {
    await handle?.close()
  }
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
 * @param folder - the path that reaches the folder it is in (`opened`).
 * @param host - the entry's own path, which its error names.
 * @param width - how many folders to empty side by side. Each is held open with
 *   those above it, so the folders in one share its width.
 */
async function removeTree(
  folder: Buffer,
  name: Buffer,
  host: string,
  width: number,
): Promise<Error | null> {
  const at = Buffer.concat([folder, Buffer.from(sep), name])
  let isDirectory = true
  let unlisted: unknown = null
  try {
    try {
      const first = await opened(folder, [name], async (own) => {
        // What is no folder goes at once. Its type is not asked for: some disks
        // tell none, and there Node fails the listing and Bun sees only files.
        const tried = await boundedMap(
          await readdir(own, { encoding: 'buffer' }),
          async (entry) => {
            const below = Buffer.from(entry)
            try {
              await unlink(Buffer.concat([own, Buffer.from(sep), below]))
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return below
            }
            return null
          },
          16,
        )
        // Each a folder, or an entry that refuses and says why when asked again.
        const left = tried.filter((below) => below !== null)
        const share = Math.max(1, Math.floor(width / left.length))
        const stays = await boundedMap(
          left,
          (below) => removeTree(own, below, `${host}${sep}${String(below)}`, share),
          width,
        )
        return stays.find((err) => err !== null) ?? null
      })
      if (first !== null) return first
    } catch (err) {
      const { code } = err as NodeJS.ErrnoException
      isDirectory = code !== 'ENOTDIR' && code !== 'ELOOP'
      if (isDirectory && code !== 'ENOENT') unlisted = err
    }
    if (isDirectory) await rmdir(at)
    // Windows unlinks no read-only file, and Node's own rm makes it writable.
    else if (process.platform === 'win32') await rm(at, { force: true })
    else await unlink(at)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return Object.assign((unlisted ?? err) as Error, { path: host })
    }
  }
  return null
}

export async function rmR(client: DiskState, path: PathSpec): Promise<void> {
  const full = await resolveInside(client.root, path)
  const root = resolve(client.root)
  // From the root down, which may itself be a link, or for a mount's own root
  // from the folder it stands in.
  const top = full === root ? dirname(root) : root
  const above = relative(top, dirname(full)).split(sep)
  const names = above.filter((name) => name !== '').map((name) => Buffer.from(name))
  const timer = startOp()
  try {
    const stays = await opened(Buffer.from(top), names, (folder) =>
      removeTree(folder, Buffer.from(basename(full)), full, 16),
    ).catch((err: unknown) => {
      // On the way there: a folder gone took the operand with it, and any
      // other refusal is the operand's.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw diskError(err, path)
    })
    if (stays !== null) throw diskWalkError(stays, full, path)
  } finally {
    // Also when an entry stayed: the rest of the tree has gone, as on the
    // object stores.
    record('rm_r', path.virtual, VFSName.DISK, 0, timer)
  }
}
