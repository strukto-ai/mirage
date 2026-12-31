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

// A row of each table, as the engine's `select` reads it (schema.sql).

export interface Meta {
  tenant: string
  epochMs: bigint
  ticks: number
}

export interface Counter {
  tenant: string
  kind: string
  n: number
}

export interface Drive {
  tenant: string
  id: string
  name: string
  seq: number
}

export interface DriveFile {
  tenant: string
  id: string
  name: string
  mimeType: string
  trashed: boolean
  starred: boolean
  createdTime: string
  modifiedTime: string
  version: number
  originalFilename: string
  description: string | null
  modifiedBy: string | null
  content: Uint8Array
  driveId: string | null
  seq: number
}

export interface DriveChange {
  tenant: string
  seq: number
  fileId: string
  time: string
  audience: string
}

export interface GmailChange {
  tenant: string
  seq: number
  kind: string
  messageId: string
  threadId: string
  labelIds: string
  mailbox: string | null
}

export interface GmailUser {
  tenant: string
  email: string
}

export interface CalendarChange {
  tenant: string
  seq: number
  calendarId: string
  eventId: string
}

export interface DriveParent {
  pk: number
  tenant: string
  childId: string
  parentId: string
  seq: number
}

export interface Revision {
  tenant: string
  id: string
  fileId: string
  modifiedTime: string
  md5Checksum: string
  mimeType: string
  originalFilename: string
  content: Uint8Array
  seq: number
}

export interface Permission {
  tenant: string
  id: string
  fileId: string
  role: string
  type: string
  emailAddress: string | null
  domain: string | null
  seq: number
}

export interface DriveUpload {
  tenant: string
  id: string
  fileId: string | null
  viewer: string | null
  total: number | null
  metadata: string
  mimeType: string
  content: Uint8Array
  seq: number
}

export interface Doc {
  tenant: string
  id: string
  title: string
  revision: number
}

export interface DocTab {
  tenant: string
  documentId: string
  tabId: string
  title: string
  text: string
  styles: string
  parentTabId: string | null
  seq: number
}

export interface Spreadsheet {
  tenant: string
  id: string
  title: string
  nextSheetId: number
  properties: string
}

export interface SheetTab {
  tenant: string
  spreadsheetId: string
  sheetId: number
  title: string
  rows: number
  cols: number
  rowMeta: string
  columnMeta: string
  bandedRanges: string
  basicFilter: string | null
  conditionalFormats: string
  properties: string
  seq: number
}

export interface SheetCell {
  tenant: string
  spreadsheetId: string
  sheetId: number
  row: number
  col: number
  text: string | null
  props: string
}

export interface Presentation {
  tenant: string
  id: string
  title: string
}

export interface Slide {
  tenant: string
  presentationId: string
  objectId: string
  seq: number
}

export interface SlideElement {
  tenant: string
  presentationId: string
  objectId: string
  slideObjectId: string
  text: string
  seq: number
}

export interface Label {
  tenant: string
  id: string
  name: string
  type: string
  mailbox: string | null
  seq: number
}

export interface Message {
  tenant: string
  id: string
  threadId: string
  internalDate: bigint
  bodyText: string
  mailbox: string | null
  seq: number
}

export interface MessageHeader {
  pk: number
  tenant: string
  messageId: string
  name: string
  value: string
  seq: number
}

export interface MessageLabel {
  pk: number
  tenant: string
  messageId: string
  labelId: string
  seq: number
}

export interface Attachment {
  tenant: string
  attachmentId: string
  messageId: string
  filename: string
  mimeType: string
  data: Uint8Array
  seq: number
}

export interface Draft {
  tenant: string
  id: string
  messageId: string
  seq: number
}

export interface Calendar {
  tenant: string
  id: string
  summary: string
  description: string | null
  location: string | null
  timeZone: string
  owner: string | null
  accessRole: string
  primary: boolean
  hidden: boolean
  seq: number
}

export interface CalendarRule {
  tenant: string
  calendarId: string
  scope: string
  value: string
  role: string
  seq: number
}

export interface CalendarListing {
  tenant: string
  calendarId: string
  person: string
  listed: boolean
  settings: string
  seq: number
}

export interface Event {
  tenant: string
  id: string
  calendarId: string
  status: string
  summary: string | null
  description: string | null
  location: string | null
  startDate: string | null
  startDateTime: string | null
  startTimeZone: string | null
  endDate: string | null
  endDateTime: string | null
  endTimeZone: string | null
  attendees: string | null
  details: string
  created: string
  updated: string
  seq: number
}

export interface Form {
  tenant: string
  id: string
  title: string
  documentTitle: string
  description: string | null
  revision: number
}

export interface FormItem {
  tenant: string
  itemId: string
  formId: string
  body: string
  seq: number
}

export interface FormResponse {
  pk: number
  tenant: string
  formId: string
  responseId: string
  body: string
  seq: number
}

export interface Person {
  tenant: string
  id: string
  source: string
  owner: string | null
  fields: string
  updated: string
  seq: number
}

export interface ContactGroup {
  tenant: string
  id: string
  name: string
  owner: string | null
  updated: string
  seq: number
}
