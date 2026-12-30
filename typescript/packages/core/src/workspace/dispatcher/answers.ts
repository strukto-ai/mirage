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

import { sessionVisibility } from '../../context/session_context.ts'
import { rstripSlash } from '../../utils/slash.ts'
import { pathVisible } from '../../utils/hidden.ts'
import { type Visibility, PathSpec, FileStat, type FileEntry, FileType } from '../../types.ts'
import type { StatFields } from '../../rs/namespace.ts'
import { epochToIso } from '../../utils/dates.ts'
import type { MountEntry } from '../mount/mount.ts'

/**
 * Drop listing entries the bound session hides.
 *
 * Entry shapes vary by backend (bare names, trailing-slash names, full
 * paths), so each is keyed by its final segment against the listed
 * directory, the same normalization `mergeReaddir` dedups by.
 */
export function visibleEntries(
  entries: string[],
  parent: string,
  vis = sessionVisibility(),
): string[] {
  if (vis?.paths == null) return entries
  const base = rstripSlash(parent)
  return entries.filter((e) => {
    const trimmed = rstripSlash(e)
    const name = trimmed.slice(trimmed.lastIndexOf('/') + 1)
    return pathVisible(vis, `${base}/${name}`)
  })
}

/**
 * A one-call read's answer without the entries the session hides: what the
 * walk the read stands in for would see, since every call it makes reads a
 * hidden path as absent. A `read_tree` answer keeps the entries left visible,
 * keyed below `path`, and `files_containing` keeps the visible files.
 * Mirrors Python's `visible_answer`.
 */
export function visibleAnswer(
  name: string,
  vis: Visibility | null,
  path: PathSpec,
  result: unknown,
): unknown {
  if (name === 'read_tree') {
    const base = rstripSlash(path.virtual)
    return new Map(
      [...(result as Map<string, FileStat>)].filter(([key]) => pathVisible(vis, `${base}/${key}`)),
    )
  }
  return (result as PathSpec[]).filter((hit) => pathVisible(vis, hit.virtual))
}

/**
 * `row` with the fields the namespace sets on it, its modified time written as
 * the stamp a row carries. Mirrors Python's `patched`.
 */
export function patched(row: FileStat, fields: StatFields): FileStat {
  const { modified, ...rest } = fields
  return row.with(modified === undefined ? rest : { ...rest, modified: epochToIso(modified) })
}

/** A search hit's row without its bytes, once they are served or let go. */
export function withoutContent(entry: FileEntry): FileEntry {
  return entry.stat === undefined ? { path: entry.path } : { path: entry.path, stat: entry.stat }
}

/**
 * A stat row with the length the file cache holds, when the backend named
 * none. An API mount cannot size a file without fetching it, so once a read
 * kept its bytes, their length is the size, for every caller of the
 * dispatcher (a command, `ws.vfs`, FUSE, a runtime's `fs.stat`). The length
 * alone, read without revalidating: it serves no content. Mirrors Python's
 * `sized`.
 */
export async function sized(mount: MountEntry, path: PathSpec, row: unknown): Promise<unknown> {
  const manager = mount.cacheManager
  if (
    !(row instanceof FileStat) ||
    row.type !== FileType.FILE ||
    row.size !== null ||
    manager === null
  )
    return row
  const [size] = await manager.cachedSizes([path])
  return size == null ? row : row.with({ size })
}

/**
 * A subtree read with each row sized as `sized` sizes a stat, so a walk
 * answered from it reads the sizes its stats would, in one ask of the file
 * cache. Mirrors Python's `sized_tree`.
 */
export async function sizedTree(
  mount: MountEntry,
  path: PathSpec,
  tree: Map<string, FileStat>,
): Promise<Map<string, FileStat>> {
  const manager = mount.cacheManager
  const unsized = [...tree].filter(([, row]) => row.type === FileType.FILE && row.size === null)
  if (manager === null || unsized.length === 0) return tree
  const base = rstripSlash(path.virtual)
  const sizes = await manager.cachedSizes(
    unsized.map(([rel]) => PathSpec.fromStrPath(`${base}/${rel}`)),
  )
  const out = new Map(tree)
  unsized.forEach(([rel, row], i) => {
    const size = sizes[i]
    if (size != null) out.set(rel, row.with({ size }))
  })
  return out
}

/**
 * The virtual path each item of a custom function's answer names, null when
 * the answer is not a list of paths or of records with a `path`. Mirrors
 * Python's `answer_paths`.
 */
export function answerPaths(result: unknown): string[] | null {
  if (!Array.isArray(result)) return null
  const named: string[] = []
  for (const item of result as unknown[]) {
    const path =
      item instanceof PathSpec
        ? item
        : typeof item === 'object' && item !== null
          ? (item as { path?: unknown }).path
          : undefined
    if (!(path instanceof PathSpec)) return null
    named.push(path.virtual)
  }
  return named
}
