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

import type { JsonValue } from '../../../engine/index.ts'
import type { JsonObj } from '../wire/json.ts'

export interface Revision {
  id: string
  modifiedTime: string
  md5Checksum: string
  mimeType: string
  originalFilename: string
  content: Buffer
}

export interface Permission {
  id: string
  role: string
  type: string
  emailAddress?: string
  domain?: string
}

export interface DriveItem {
  id: string
  name: string
  mimeType: string
  parents: readonly string[]
  driveId?: string
  trashed: boolean
  starred: boolean
  createdTime: string
  modifiedTime: string
  // Drive's count of the item's changes: a rename, a star or a trash adds one,
  // new content two, as live Drive counts them.
  version: number
  // The name the content arrived under, which a rename keeps and new content
  // takes the current name for; empty means the item's name.
  description?: string | undefined
  originalFilename: string
  modifiedBy?: string
  content: Buffer
  revisions: Revision[]
  permissions: Permission[]
}

export interface DriveEntry {
  id: string
  name: string
}

// A resumable upload between the request that opened it and its last chunk:
// the file it changes (none for one that makes a file), who opened it, the
// file's length once a request has named it, the opening request's
// metadata, the media type it declared, and the bytes so far.
export interface DriveUpload {
  id: string
  fileId?: string
  viewer?: string
  total?: number
  metadata: JsonObj
  mimeType: string
  content: Buffer
}

export interface SheetTab {
  sheetId: number
  title: string
  cells: Map<string, string>
  props: Map<string, JsonObj>
  // The declared grid, which insertDimension and appendDimension grow and
  // deleteDimension shrinks. Kept beside the sparse cell map because the
  // grid is independent of what has been written: a new tab reports 1000
  // rows with nothing in it.
  rows: number
  cols: number
  rowMeta: Record<string, JsonObj>
  columnMeta: Record<string, JsonObj>
  bandedRanges: JsonObj[]
  basicFilter: JsonObj | null
  conditionalFormats: JsonObj[]
  // The rest of its SheetProperties, those at their default left out.
  properties: JsonObj
}

export interface Spreadsheet {
  title: string
  tabs: SheetTab[]
  nextSheetId: number
  // The rest of its SpreadsheetProperties, those at their default left out.
  properties: JsonObj
}

export interface SlidePage {
  objectId: string
  texts: Map<string, string>
}

export interface Presentation {
  title: string
  slides: SlidePage[]
}

// A stretch of a tab's text and the TextStyle it has.
export interface StyleRun {
  length: number
  style: JsonObj
}

// One tab of a document. `childTabs` is always present (empty for a leaf)
// so a walk never has to test for it; the wire shape omits it when empty,
// which is the renderer's business, not the store's.
export interface DocTab {
  tabId: string
  title: string
  text: string
  // How its text is styled, from the start; absent when no text is.
  styles?: StyleRun[]
  childTabs: DocTab[]
}

export interface DocBody {
  title: string
  tabs: DocTab[]
  revision: number
}

interface GmailAttachment {
  attachmentId: string
  filename: string
  mimeType: string
  data: Buffer
}

export interface GmailHeader {
  name: string
  value: string
}

export interface GmailMessage {
  id: string
  threadId: string
  labelIds: string[]
  internalDate: number
  headers: GmailHeader[]
  bodyText: string
  attachments: GmailAttachment[]
}

export interface GmailDraft {
  id: string
  messageId: string
}

export interface GmailLabel {
  id: string
  name: string
  type: string
}

// One change to a mailbox, the sim's own record of what history.list then
// names (Gmail has no resource for it): a message added or deleted, or labels
// added to or removed from one. `seq` is its history id.
export type GmailChangeKind = 'messagesAdded' | 'messagesDeleted' | 'labelsAdded' | 'labelsRemoved'

export interface GmailChange {
  seq: number
  kind: GmailChangeKind
  messageId: string
  threadId: string
  labelIds: string[]
}

// A timed event carries dateTime (RFC3339, offset mandatory) and may name its
// own IANA zone; an all-day event carries a floating `date` and no zone at all.
export interface EventTime {
  date?: string
  dateTime?: string
  timeZone?: string
}

export interface CalendarEvent {
  id: string
  status: string
  summary?: string
  description?: string
  location?: string
  start: EventTime
  end: EventTime
  // The guests as they came; an answer adds who each one is.
  attendees?: JsonValue
  // The other fields of the event, with who made it and the series it is of.
  details: JsonObj
  created: string
  updated: string
}

export interface CalendarRule {
  scope: string
  value: string
  role: string
}

export interface CalendarListing {
  listed: boolean
  settings: JsonObj
}

/** A calendar as the world holds it; `accessRole` and `hidden` are its own account's. */
export interface CalendarEntry {
  id: string
  summary: string
  description?: string
  location?: string
  timeZone: string
  // Who made it: undefined for the world's own account, and for a person's own calendar.
  owner?: string
  accessRole: string
  primary?: boolean
  hidden?: boolean
  // The sharing rules made, by id.
  rules: Map<string, CalendarRule>
  // What each person did to it in their list, by addressKey.
  listings: Map<string, CalendarListing>
}

export interface FormItem extends JsonObj {
  itemId: string
}

export interface FormDoc {
  formId: string
  title: string
  documentTitle: string
  description?: string
  items: FormItem[]
  responses: JsonObj[]
  revision: number
}

export type PersonSource = 'CONTACT' | 'OTHER_CONTACT' | 'DOMAIN_PROFILE' | 'PROFILE'

// `fields` is the person as a caller writes one: each field's list of entries,
// without the metadata and the read-only parts an answer adds.
export interface Person {
  id: string
  source: PersonSource
  // The address of the person whose it is, null for the world's own account.
  owner: string | null
  fields: JsonObj
  updated: string
}

export interface ContactGroup {
  name: string
  owner: string | null
  updated: string
}
