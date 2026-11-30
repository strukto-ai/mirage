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

import type { OneNoteAccessor } from '../../accessor/onenote.ts'
import { FileStat, FileType } from '../../types.ts'
import { NAME_MAX_BYTES, byteLength, pathSafeName, truncateBytes } from '../../utils/sanitize.ts'
import { graphGet, graphList } from '../msgraph/client.ts'
import { graphApi } from '../msgraph/config.ts'
import { detectScope } from './scope.ts'

export type OneNoteItem = Record<string, unknown>

export const NOTEBOOK = 'notebook'
export const SECTION_GROUP = 'sectionGroup'
export const SECTION = 'section'

// A notebook or a section group answered with the sections and section groups
// directly inside it, so listing one costs one request.
export const EXPAND = 'sections,sectionGroups'

/** The Graph URL of the OneNote the mount reads. */
export function onenoteRoot(accessor: OneNoteAccessor): string {
  const root = graphApi(accessor.config)
  const user = accessor.config.userId
  const owner = user !== null ? `${root}/users/${encodeURIComponent(user)}` : `${root}/me`
  return `${owner}/onenote`
}

/** Every notebook, each with the sections and section groups directly inside it. */
export async function listNotebooks(accessor: OneNoteAccessor): Promise<OneNoteItem[]> {
  return graphList(accessor.config, `${onenoteRoot(accessor)}/notebooks`, { $expand: EXPAND })
}

/**
 * A notebook (`kind` is `NOTEBOOK`) or a section group, with the sections and
 * section groups directly inside it.
 */
export async function getFolder(
  accessor: OneNoteAccessor,
  kind: string,
  folderId: string,
): Promise<OneNoteItem> {
  const collection = kind === NOTEBOOK ? 'notebooks' : 'sectionGroups'
  const url = `${onenoteRoot(accessor)}/${collection}/${encodeURIComponent(folderId)}`
  return graphGet(accessor.config, url, { $expand: EXPAND })
}

/**
 * A notebook's, section group's or section's directory name: its display
 * name, with `/` made safe, cut to NAME_MAX. One named like a page file would
 * read as a page, so it takes its id after a `__`, cut further to leave the id
 * room.
 */
export function folderName(item: OneNoteItem): string {
  const display = item.displayName
  const name = truncateBytes(
    pathSafeName(typeof display === 'string' ? display : ''),
    NAME_MAX_BYTES,
  )
  if (detectScope(`/folder/${name}`).kind === 'page') {
    const suffix = `__${String(item.id)}`
    const room = Math.max(NAME_MAX_BYTES - byteLength(suffix), 0)
    return `${truncateBytes(name, room)}${suffix}`
  }
  return name
}

/**
 * Sibling folders' listed rows, in Graph's order, each carrying its kind and
 * id. Two display names can make one directory name (a section and a section
 * group may share one, and `a/b` and `a∕b` do once `/` is made safe), so a
 * name already taken takes its item's id after a `__`, again until the name
 * is free, cut to keep it within NAME_MAX. Mirrors Python's `folder_rows`.
 */
export function folderRows(items: readonly (readonly [string, OneNoteItem])[]): FileStat[] {
  const rows: FileStat[] = []
  const taken = new Set<string>()
  for (const [kind, item] of items) {
    const modified = item.lastModifiedDateTime
    let row = new FileStat({
      name: folderName(item),
      type: FileType.DIRECTORY,
      modified: typeof modified === 'string' ? modified : null,
      extra: { folder_id: String(item.id), folder_kind: kind },
    })
    const base = row.name
    for (let times = 1; taken.has(row.name); times++) {
      const suffix = `__${String(item.id)}`.repeat(times)
      const room = Math.max(NAME_MAX_BYTES - byteLength(suffix), 0)
      row = row.with({ name: `${truncateBytes(base, room)}${suffix}` })
    }
    taken.add(row.name)
    rows.push(row)
  }
  return rows
}

/**
 * The rows of what a notebook or section group holds, as its expanded answer
 * names them: its sections, then its section groups.
 */
export function childrenRows(folder: OneNoteItem): FileStat[] {
  const sections = Array.isArray(folder.sections) ? (folder.sections as OneNoteItem[]) : []
  const groups = Array.isArray(folder.sectionGroups) ? (folder.sectionGroups as OneNoteItem[]) : []
  return folderRows([
    ...sections.map((s) => [SECTION, s] as const),
    ...groups.map((g) => [SECTION_GROUP, g] as const),
  ])
}
