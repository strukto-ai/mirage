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

import type { GDriveAccessor } from '../../../accessor/gdrive.ts'
import type { DriveFile } from '../../google/drive.ts'

export const PARENTS_PER_QUERY = 40

/**
 * The children of each folder of one level of a walk, by folder id.
 *
 * One query asks for the children of up to `PARENTS_PER_QUERY` folders of one
 * corpus, where a walk lists each folder on its own, and each child is filed
 * under every folder asked about that its `parents` name. A folder asked about
 * alone takes every child, so `root`, the alias Drive names My Drive by, lists
 * too. Once `limit` items are in hand no page or query more is asked, so the
 * level is then short. Mirrors Python's `list_level`.
 */
export async function listLevel(
  accessor: GDriveAccessor,
  folders: readonly (readonly [string, string | null])[],
  limit?: number,
): Promise<Map<string, DriveFile[]>> {
  const drive = accessor.drive
  const corpora = new Map<string | null, string[]>()
  const children = new Map<string, DriveFile[]>()
  for (const [folderId, driveId] of folders) {
    const ids = corpora.get(driveId) ?? []
    ids.push(folderId)
    corpora.set(driveId, ids)
    children.set(folderId, [])
  }
  let got = 0
  for (const [driveId, ids] of corpora) {
    for (let start = 0; start < ids.length; start += PARENTS_PER_QUERY) {
      if (limit !== undefined && got >= limit) return children
      const asked = ids.slice(start, start + PARENTS_PER_QUERY)
      const items = await (limit === undefined
        ? drive.listChildren(asked, driveId)
        : drive.listChildren(asked, driveId, limit - got))
      got += items.length
      for (const item of items) {
        const filed =
          asked.length === 1 ? asked : (item.parents ?? []).filter((p) => asked.includes(p))
        for (const parent of filed) children.get(parent)?.push(item)
      }
    }
  }
  return children
}
