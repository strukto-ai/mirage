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

import type { DatabaseSync } from 'node:sqlite'
import { all, one } from '../kit/typescript/index.ts'

export type Db = DatabaseSync

export interface NotebookRow {
  id: string
  displayName: string
  // SQLite has no boolean, so the column reads back as 0 or 1.
  isDefault: number | boolean
  createdDateTime: string
  lastModifiedDateTime: string
}

export interface GroupRow {
  id: string
  notebookId: string
  parentId: string
  displayName: string
  createdDateTime: string
  lastModifiedDateTime: string
}

export interface SectionRow {
  id: string
  notebookId: string
  parentId: string
  displayName: string
  isDefault: number | boolean
  createdDateTime: string
  lastModifiedDateTime: string
}

export interface PageRow {
  id: string
  sectionId: string
  title: string
  level: number
  createdDateTime: string
  lastModifiedDateTime: string
  body: string
  seq: number
}

const NOTEBOOK =
  'SELECT id, displayName, isDefault, createdDateTime, lastModifiedDateTime FROM OneNoteNotebook'
const GROUP =
  'SELECT id, notebookId, parentId, displayName, createdDateTime, lastModifiedDateTime FROM OneNoteSectionGroup'
const SECTION =
  'SELECT id, notebookId, parentId, displayName, isDefault, createdDateTime, lastModifiedDateTime FROM OneNoteSection'
const PAGE =
  'SELECT id, sectionId, title, level, createdDateTime, lastModifiedDateTime, body, seq FROM OneNotePage'

export function notebooks(db: Db, tenant: string): NotebookRow[] {
  return all<NotebookRow>(db, `${NOTEBOOK} WHERE tenant = ? ORDER BY seq`, tenant)
}

export function notebookById(db: Db, tenant: string, id: string): NotebookRow | null {
  return one<NotebookRow>(db, `${NOTEBOOK} WHERE tenant = ? AND id = ?`, tenant, id)
}

// The section groups directly inside a notebook (parentId '') or a section
// group.
export function groupsIn(db: Db, tenant: string, notebookId: string, parentId: string): GroupRow[] {
  return all<GroupRow>(
    db,
    `${GROUP} WHERE tenant = ? AND notebookId = ? AND parentId = ? ORDER BY seq`,
    tenant,
    notebookId,
    parentId,
  )
}

export function groupById(db: Db, tenant: string, id: string): GroupRow | null {
  return one<GroupRow>(db, `${GROUP} WHERE tenant = ? AND id = ?`, tenant, id)
}

export function sectionsIn(
  db: Db,
  tenant: string,
  notebookId: string,
  parentId: string,
): SectionRow[] {
  return all<SectionRow>(
    db,
    `${SECTION} WHERE tenant = ? AND notebookId = ? AND parentId = ? ORDER BY seq`,
    tenant,
    notebookId,
    parentId,
  )
}

export function sectionById(db: Db, tenant: string, id: string): SectionRow | null {
  return one<SectionRow>(db, `${SECTION} WHERE tenant = ? AND id = ?`, tenant, id)
}

export function pagesIn(db: Db, tenant: string, sectionId: string): PageRow[] {
  return all<PageRow>(
    db,
    `${PAGE} WHERE tenant = ? AND sectionId = ? ORDER BY seq`,
    tenant,
    sectionId,
  )
}

export function pageById(db: Db, tenant: string, id: string): PageRow | null {
  return one<PageRow>(db, `${PAGE} WHERE tenant = ? AND id = ?`, tenant, id)
}
