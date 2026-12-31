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

import { currentCaller } from '../../context/session_context.ts'
import { isFsError } from '../../errors/fs.ts'
import { walkBound } from '../../policy/builtin/output_cap.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { type FileStat, FileType } from '../../types.ts'
import { pathVisible } from '../../utils/hidden.ts'
import { getLogger } from '../../utils/log.ts'
import type { VFS } from '../../vfs/base.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import type { Call, DispatcherView } from './call.ts'

const logger = getLogger('mirage.workspace.dispatcher.full_walk')

/**
 * Whether a mount may refuse a command that reads every file under a
 * directory: its VFS defines `beforeFullWalk`, or the command walks it
 * under a `walkLimit` (`limit`). Mirrors Python's `guards_walks`.
 */
export function guardsWalks(vfs: VFS, limit: number): boolean {
  return vfs.supports('before_full_walk') || limit >= 0
}

/**
 * The files a command that reads a whole tree would open, counted
 * against its limit before its mount is asked whether it may.
 * Mirrors Python's `FullWalk`.
 */
export class FullWalk {
  constructor(private readonly namespace: Namespace) {}

  /**
   * The running command's `walkLimit` on `mount` (walkBound): its entry,
   * its declared limit and the session's profile over the mount's and the
   * workspace's. Mirrors Python's FullWalk.bound.
   */
  bound(mount: MountEntry, view: DispatcherView): number {
    const caller = view.caller ?? currentCaller()
    return walkBound(
      mount,
      caller.command,
      caller.declared,
      this.namespace.commandLimits,
      caller.session?.commandLimits ?? {},
    )
  }

  /**
   * The files a walk guard's path holds, once the command's own `walkLimit`
   * lets the walk run: past it the walk is refused before any backend rule
   * is asked. Mirrors Python's FullWalk.files.
   */
  async files(mount: MountEntry, call: Call): Promise<number | null> {
    const limit = this.bound(mount, call.view)
    const files = await this.visibleFiles(mount, call, limit)
    if (limit >= 0 && files !== null && files > limit) {
      throw new Error(`more than ${String(limit)} files in scope (walk_limit); narrow the path`)
    }
    return files
  }

  /**
   * How many files the session sees under a walk guard's path, counted off
   * the mount's `readTree` with every hidden file dropped, and every file a
   * nested mount covers, so a guard's refusal never counts what the command
   * would not read. Without one, or where
   * it cannot read the whole tree, a mount with a `walkLimit` is walked
   * listing by listing, hidden entries skipped, until one file past the
   * limit; a folder below the path it cannot open counts nothing, as the
   * command reports it itself. null otherwise. Mirrors Python's
   * FullWalk._visible_files.
   */
  private async visibleFiles(mount: MountEntry, call: Call, limit: number): Promise<number | null> {
    const root = call.path.virtual
    const own = `${rstripSlash(mount.prefix)}/`
    const covered = this.namespace
      .mountPrefixes()
      .map((p) => `${rstripSlash(p)}/`)
      .filter((p) => p !== own && p.startsWith(own))
    const counted = (virtual: string): boolean =>
      pathVisible(call.vis, virtual) &&
      !covered.some((p) => `${rstripSlash(virtual)}/`.startsWith(p))
    if (mount.vfs.supports('read_tree')) {
      let found: Map<string, FileStat> | null
      try {
        found = (await mount.call(
          'read_tree',
          root,
          [],
          limit < 0 ? {} : { limit: limit + 1 },
        )) as Map<string, FileStat> | null
      } catch (err) {
        if (!isFsError(err)) throw err
        logger.debug?.(`walk count of ${root} lists instead: ${String(err)}`)
        found = null
      }
      if (found !== null) {
        const base = rstripSlash(root)
        let files = 0
        for (const [key, st] of found) {
          if (st.type === FileType.FILE && counted(`${base}/${key}`)) files += 1
        }
        return files
      }
    }
    if (limit < 0) return null
    let count = 0
    const pending: [string, boolean][] = [[root, false]]
    const seen = new Map<string, Set<string>>()
    for (let next = pending.pop(); next !== undefined && count <= limit; next = pending.pop()) {
      const [directory, whole] = next
      const asked = whole ? null : limit - count + 1
      let entries: string[]
      try {
        entries = (await mount.call(
          'readdir',
          directory,
          [],
          asked === null ? {} : { limit: asked },
        )) as string[]
      } catch (err) {
        if (directory === root || !isFsError(err)) throw err
        logger.debug?.(`walk count skips ${directory}: ${String(err)}`)
        continue
      }
      // Maybe cut: listed in full once what is below it is counted, if the
      // count is still short then.
      if (asked !== null && entries.length >= asked) pending.push([directory, true])
      const known = seen.get(directory) ?? new Set<string>()
      seen.set(directory, known)
      for (const entry of entries) {
        const child = rstripSlash(entry)
        if (known.has(child)) continue
        known.add(child)
        if (!counted(child)) continue
        let row: FileStat
        try {
          row = (await mount.call('stat', child)) as FileStat
        } catch (err) {
          if (!isFsError(err)) throw err
          logger.debug?.(`walk count skips ${child}: ${String(err)}`)
          continue
        }
        if (row.type === FileType.DIRECTORY) pending.push([child, false])
        else if (row.type === FileType.FILE) {
          count += 1
          if (count > limit) break
        }
      }
    }
    return count
  }
}
