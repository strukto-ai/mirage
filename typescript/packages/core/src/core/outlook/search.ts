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

import type { OutlookAccessor } from '../../accessor/outlook.ts'
import { isEnoent } from '../../errors/fs.ts'
import { DirListing, type FileStat, type PathSpec } from '../../types.ts'
import { mountedPath } from '../../utils/key_prefix.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { rowAt, rowsOf } from '../hierarchy/probe.ts'
import { ROOT } from '../hierarchy/scope.ts'
import { GraphError } from '../msgraph/client.ts'
import { readdir } from './fs/readdir.ts'
import { detectScope } from './scope.ts'
import { stat } from './fs/stat.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.core.outlook.search')

// The directories above a message, walked down to its files.
const WALKED: ReadonlySet<string> = new Set([ROOT, 'folder', 'day'])

function childOf(directory: PathSpec, name: string): PathSpec {
  return mountedPath(directory, `${rstripSlash(directory.mountPath)}/${name}`)
}

function parentOf(path: PathSpec): PathSpec {
  const mount = rstripSlash(path.mountPath)
  return mountedPath(path, mount.slice(0, mount.lastIndexOf('/')) || '/')
}

/**
 * The message files under `under` whose text holds `text` in any case.
 *
 * Outlook's `$search` matches words, not substrings, and stops at 1,000
 * messages, so it is not asked. The listing fetches every message in full
 * anyway and, under a `walkLimit`, keeps each one's rendered text,
 * lowercased; a file holds only what a message says once it is delivered, so
 * that text stays the file's. A folder's listing seeds its days, so a seeded
 * day is not asked again. A day the folder's window does not list is still a
 * day, as `stat` answers, once its folder is there. null for a text that is
 * not ASCII, whose case a lowercased copy may not keep, when a listing kept no
 * text, or when a listing fails or a directory is not there. Mirrors Python's
 * `files_containing`.
 */
export async function filesContaining(
  accessor: OutlookAccessor,
  text: string,
  under: readonly PathSpec[],
): Promise<PathSpec[] | null> {
  if (/[\u0080-\uffff]/.test(text) || under.length === 0) return null
  const needle = text.toLowerCase()
  const found: PathSpec[] = []
  try {
    const pending: [PathSpec, FileStat | null, readonly FileStat[] | undefined][] = []
    for (const scope of under) {
      const kind = detectScope(scope).kind
      if (!WALKED.has(kind)) continue
      if (kind === 'day') {
        const [folder] = await rowAt(readdir, accessor, parentOf(scope))
        if (folder === null) return null
        pending.push([scope, await stat(accessor, scope, null, folder), undefined])
      } else {
        pending.push([scope, (await rowAt(readdir, accessor, scope))[0], undefined])
      }
    }
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const [current, row, seeded] = next
      const listed = seeded ?? (await readdir(accessor, current, row))
      const seeds =
        listed instanceof DirListing ? listed.seeds : new Map<string, readonly FileStat[]>()
      for (const childRow of rowsOf(listed)) {
        const child = childOf(current, childRow.name)
        const kind = detectScope(child).kind
        if (WALKED.has(kind)) pending.push([child, childRow, seeds.get(childRow.name)])
        else if (kind === 'message') {
          const kept = childRow.extra.text
          if (typeof kept !== 'string') return null
          if (kept.includes(needle)) found.push(child)
        }
      }
    }
  } catch (err) {
    // fetch rejects with a TypeError when the connection fails and a
    // DOMException when its timeout aborts it
    if (
      !(
        err instanceof GraphError ||
        err instanceof TypeError ||
        err instanceof DOMException ||
        isEnoent(err)
      )
    ) {
      throw err
    }
    logger.debug?.(`outlook listing failed (${String(err)}); reading every file`)
    return null
  }
  return found
}
