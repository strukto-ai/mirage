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

import type { OneNoteAccessor } from '../../../accessor/onenote.ts'
import { DirListing, type FileStat } from '../../../types.ts'
import { makeReaddir, type Listed } from '../../hierarchy/fs/readdir.ts'
import type { ScopeMatch } from '../../hierarchy/scope.ts'
import {
  NOTEBOOK,
  SECTION,
  childrenRows,
  folderRows,
  getFolder,
  listNotebooks,
} from '../folders.ts'
import { listPages, pageRows } from '../pages.ts'
import { detectScope } from '../scope.ts'

async function listRoot(accessor: OneNoteAccessor, _match: ScopeMatch): Promise<Listed | null> {
  // The notebooks come expanded, so each notebook's own listing is seeded and
  // entering one costs no request.
  const notebooks = await listNotebooks(accessor)
  const rows = folderRows(notebooks.map((notebook) => [NOTEBOOK, notebook] as const))
  const seeds = new Map<string, FileStat[]>()
  rows.forEach((row, i) => {
    const notebook = notebooks[i]
    if (notebook !== undefined) seeds.set(row.name, childrenRows(notebook))
  })
  return new DirListing({ entries: rows, seeds })
}

async function listFolder(
  accessor: OneNoteAccessor,
  _match: ScopeMatch,
  own: FileStat,
): Promise<Listed> {
  const kind = String(own.extra.folder_kind)
  const folderId = String(own.extra.folder_id)
  if (kind === SECTION) return pageRows(await listPages(accessor, folderId))
  return childrenRows(await getFolder(accessor, kind, folderId))
}

export const readdir = makeReaddir<OneNoteAccessor>(detectScope, {
  listers: { root: listRoot },
  entryListers: { folder: listFolder },
})
