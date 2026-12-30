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

import type { OutlookClient } from './client.ts'
import { FileStat, FileType } from '../../types.ts'
import { byteLength, pathSafeName, truncateBytes } from '../../utils/sanitize.ts'
import { isoDateShaped } from '../hierarchy/codec.ts'
import { graphList, idSegment } from '../msgraph/client.ts'
import { HEADERS, mailbox } from './messages.ts'
import { NAME_MAX_BYTES } from '../../utils/constants.ts'

export type MailFolder = Record<string, unknown>

export const FOLDER_FIELDS = 'id,displayName,childFolderCount'
export const FOLDER_PAGE = 100

/**
 * The mailbox's top-level folders, or one folder's child folders when
 * `parentId` names it.
 */
export async function listFolders(
  client: OutlookClient,
  parentId: string | null = null,
): Promise<MailFolder[]> {
  const base = `${mailbox(client)}/mailFolders`
  const url = parentId === null ? base : `${base}/${idSegment(parentId)}/childFolders`
  return graphList(client.config, url, { $select: FOLDER_FIELDS, $top: FOLDER_PAGE }, undefined, {
    ...HEADERS,
  })
}

/**
 * A folder's directory name: its display name, with `/` made safe. A child
 * folder shares its directory with the folder's day directories, so one whose
 * name reads as a date takes its id after a `__` and the date always names
 * the day.
 */
export function folderName(folder: MailFolder, nested: boolean): string {
  const display = folder.displayName
  const name = pathSafeName(typeof display === 'string' ? display : '')
  if (nested && isoDateShaped(name)) return `${name}__${String(folder.id)}`
  return name
}

/** A folder's listed row, carrying its id and child folder count. */
export function folderRow(folder: MailFolder, nested: boolean): FileStat {
  const count = folder.childFolderCount
  return new FileStat({
    name: folderName(folder, nested),
    type: FileType.DIRECTORY,
    extra: {
      folder_id: String(folder.id),
      child_folders: typeof count === 'number' ? count : 0,
    },
  })
}

/**
 * Sibling folders' listed rows, in Graph's order. Two display names can make
 * one directory name (`a/b` and `a∕b` once `/` is made safe), so a name
 * already taken takes its folder's id after a `__`, as a child folder named
 * like a date does, cut to keep it within NAME_MAX. Mirrors Python's
 * `folder_rows`.
 */
export function folderRows(folders: readonly MailFolder[], nested: boolean): FileStat[] {
  const rows: FileStat[] = []
  const taken = new Set<string>()
  for (const folder of folders) {
    let row = folderRow(folder, nested)
    const base = row.name
    for (let times = 1; taken.has(row.name); times++) {
      const suffix = `__${String(folder.id)}`.repeat(times)
      const room = Math.max(NAME_MAX_BYTES - byteLength(suffix), 0)
      row = row.with({ name: `${truncateBytes(base, room)}${suffix}` })
    }
    taken.add(row.name)
    rows.push(row)
  }
  return rows
}
