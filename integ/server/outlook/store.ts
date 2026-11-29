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

// The run's file over node:sqlite (kit sql.ts). The tables are the ones
// prisma/outlook.prisma declares.
export type Db = DatabaseSync

export interface FolderRow {
  id: string
  parentId: string
  displayName: string
  seq: number
}

export interface MessageRow {
  id: string
  folderId: string
  receivedDateTime: string
  payload: string
  seq: number
}

export interface AttachmentRow {
  id: string
  messageId: string
  name: string
  contentType: string
  // SQLite has no boolean, so the column reads back as 0 or 1.
  isInline: number | boolean
  contentBytes: string
  seq: number
}

const FOLDER = 'SELECT id, parentId, displayName, seq FROM OutlookFolder'
const MESSAGE = 'SELECT id, folderId, receivedDateTime, payload, seq FROM OutlookMessage'
const ATTACHMENT =
  'SELECT id, messageId, name, contentType, isInline, contentBytes, seq FROM OutlookAttachment'

export function foldersUnder(db: Db, tenant: string, parentId: string): FolderRow[] {
  return all<FolderRow>(
    db,
    `${FOLDER} WHERE tenant = ? AND parentId = ? ORDER BY seq`,
    tenant,
    parentId,
  )
}

export function folderById(db: Db, tenant: string, id: string): FolderRow | null {
  return one<FolderRow>(db, `${FOLDER} WHERE tenant = ? AND id = ?`, tenant, id)
}

// Newest first, which is the order Graph lists a folder in by default.
export function messagesIn(db: Db, tenant: string, folderId: string): MessageRow[] {
  return all<MessageRow>(
    db,
    `${MESSAGE} WHERE tenant = ? AND folderId = ? ORDER BY receivedDateTime DESC, seq`,
    tenant,
    folderId,
  )
}

export function messageById(db: Db, tenant: string, id: string): MessageRow | null {
  return one<MessageRow>(db, `${MESSAGE} WHERE tenant = ? AND id = ?`, tenant, id)
}

export function attachmentsOf(db: Db, tenant: string, messageId: string): AttachmentRow[] {
  return all<AttachmentRow>(
    db,
    `${ATTACHMENT} WHERE tenant = ? AND messageId = ? ORDER BY seq`,
    tenant,
    messageId,
  )
}

export function attachmentById(
  db: Db,
  tenant: string,
  messageId: string,
  id: string,
): AttachmentRow | null {
  return one<AttachmentRow>(
    db,
    `${ATTACHMENT} WHERE tenant = ? AND messageId = ? AND id = ?`,
    tenant,
    messageId,
    id,
  )
}
