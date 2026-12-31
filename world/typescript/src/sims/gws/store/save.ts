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

import type { SQLInputValue } from 'node:sqlite'
import {
  BYTES,
  bytes,
  counted,
  quoted,
  stmt,
  tablesOf,
  transaction,
} from '../../../engine/index.ts'
import type { Table } from '../../../engine/index.ts'
import type { Db } from './client.ts'
import { SYSTEM_LABELS } from './constants.ts'
import type { GwsState } from './state.ts'
import type { DocTab, Revision } from './types.ts'

// Only file order and the order of each file's children matter to loadState.
// Deleting an early file therefore needn't rewrite every later file or BLOB.
// Before control routes expose seq, restore the same contiguous numbering as
// buildRows. Work from committed rows, even after a failed request evicted
// the cached world.
const FILE_KEYS = {
  files: 'id',
  parents: 'childId',
  revisions: 'fileId',
  permissions: 'fileId',
} as const

export function numberDriveRows(db: Db, tenant: string): void {
  transaction(db, () => {
    for (const [name, model] of TABLES) {
      if (!isFileTable(name)) continue
      const key = FILE_KEYS[name]
      const table = quoted(model)
      stmt(
        db,
        `WITH numbered AS MATERIALIZED (
        SELECT r.rowid AS rid, row_number() OVER (ORDER BY f.seq, r.seq) AS position
        FROM ${table} r JOIN DriveFile f ON f.tenant = r.tenant AND f.id = r.${key}
        WHERE r.tenant = ?
      )
      UPDATE ${table} SET seq = numbered.position FROM numbered
      WHERE ${table}.rowid = numbered.rid AND ${table}.seq != numbered.position`,
      ).run(tenant)
    }
  })
}

function isFileTable(name: keyof Rows): name is keyof typeof FILE_KEYS {
  return Object.hasOwn(FILE_KEYS, name)
}

// For Drive tables (`files`, `parents`, `revisions`, `permissions`), `changes`
// and `calendarChanges`, an incremental flush populates only the delta written by that
// request; those tables never pass through `diffTable`. Every other table holds
// the full row set from the last flush so `diffTable` can compare against it.
export interface Flushed {
  rows: Rows
  changeCount: number
  calendarChangeCount: number
  full: boolean
  needsNumbering: boolean
}

// The first flush normalizes fixture or raw rows. Subsequent writes apply
// table-level Drive deltas (insert-only for new files, append/delete for
// revisions, targeted updates for modified files, parents and permissions) and
// append the change feed. The other tables retain the row diff for in-place
// edits. Every statement runs together before the cache advances.
export async function saveState(
  db: Db,
  tenant: string,
  st: GwsState,
  flushed?: Flushed,
  driveFilesOnly = false,
): Promise<Flushed> {
  const rows = buildRows(tenant, st, flushed, driveFilesOnly)
  const tables = tablesOf(db)
  const statements: Statement[] = []
  let needsNumbering = false
  if (flushed === undefined) {
    // Every table cleared of the tenant, as statements of this transaction.
    for (const table of tables) statements.push(...remove(table, tenant, 'all'))
    // One by one: a spread passes each as an argument, and a call takes only so many.
    for (const [name, model] of TABLES)
      for (const row of insert(model, rows[name])) statements.push(row)
  } else {
    const delta = st.driveChanges()
    needsNumbering =
      delta.createdFiles.size > 0 ||
      delta.replacedFiles.size > 0 ||
      delta.removedFiles.size > 0 ||
      delta.changedParents.size > 0 ||
      delta.addedRevisions.size > 0 ||
      delta.removedRevisions.length > 0 ||
      delta.changedPermissions.size > 0
    const inserts: Statement[] = []
    for (const [name, model] of TABLES) {
      if (name === 'files') {
        const sql = `DELETE FROM ${quoted(model)} WHERE tenant = ? AND id = ?`
        for (const id of delta.replacedFiles) statements.push({ sql, params: [tenant, id] })
        for (const id of delta.updatedFiles) statements.push({ sql, params: [tenant, id] })
        for (const id of delta.removedFiles) statements.push({ sql, params: [tenant, id] })
        inserts.push(...insert(model, rows.files))
        continue
      }
      if (name === 'parents') {
        const sql = `DELETE FROM ${quoted(model)} WHERE tenant = ? AND childId = ?`
        for (const id of delta.replacedFiles) statements.push({ sql, params: [tenant, id] })
        for (const id of delta.changedParents) statements.push({ sql, params: [tenant, id] })
        for (const id of delta.removedFiles) statements.push({ sql, params: [tenant, id] })
        inserts.push(...insert(model, rows.parents))
        continue
      }
      if (name === 'revisions') {
        const deleteByFile = `DELETE FROM ${quoted(model)} WHERE tenant = ? AND fileId = ?`
        for (const id of delta.replacedFiles) {
          statements.push({ sql: deleteByFile, params: [tenant, id] })
        }
        for (const id of delta.removedFiles) {
          statements.push({ sql: deleteByFile, params: [tenant, id] })
        }
        const deleteById = `DELETE FROM ${quoted(model)} WHERE tenant = ? AND fileId = ? AND id = ?`
        for (const [fileId, revisionId] of delta.removedRevisions) {
          statements.push({ sql: deleteById, params: [tenant, fileId, revisionId] })
        }
        inserts.push(...insert(model, rows.revisions))
        continue
      }
      if (name === 'permissions') {
        const sql = `DELETE FROM ${quoted(model)} WHERE tenant = ? AND fileId = ?`
        for (const id of delta.replacedFiles) statements.push({ sql, params: [tenant, id] })
        for (const id of delta.changedPermissions) statements.push({ sql, params: [tenant, id] })
        for (const id of delta.removedFiles) statements.push({ sql, params: [tenant, id] })
        inserts.push(...insert(model, rows.permissions))
        continue
      }
      if (name === 'changes' || name === 'calendarChanges') {
        for (const row of insert(model, rows[name])) inserts.push(row)
        continue
      }
      if (rows[name] === flushed.rows[name]) continue
      const table = tableNamed(tables, model)
      const change = diffTable(table, flushed.rows[name], rows[name])
      if (change === null) continue
      statements.push(...remove(table, tenant, change.gone), ...renumber(table, change.moved))
      for (const row of insert(model, change.put)) inserts.push(row)
    }
    for (const row of inserts) statements.push(row)
  }
  if (statements.length > 0) transact(db, statements)
  if (flushed === undefined) st.renumberFiles()
  st.clearDriveChanges()
  return {
    rows,
    changeCount: st.changes.length,
    calendarChangeCount: st.calendarChanges.length,
    full: flushed === undefined,
    needsNumbering,
  }
}

interface Statement {
  sql: string
  params: SQLInputValue[]
}

function transact(db: Db, statements: readonly Statement[]): void {
  transaction(db, () => {
    for (const s of statements) stmt(db, s.sql).run(...s.params)
  })
}

type Row = Readonly<Record<string, unknown>>

interface Change {
  gone: readonly Row[] | 'all'
  moved: readonly Row[]
  put: readonly Row[]
}

// The order rows have to be CREATED in, which is the order every flush has
// written them in.
export const TABLES: readonly (readonly [keyof Rows, string])[] = [
  ['meta', 'Meta'],
  ['counters', 'Counter'],
  ['changes', 'DriveChange'],
  ['gmailUsers', 'GmailUser'],
  ['gmailChanges', 'GmailChange'],
  ['calendarChanges', 'CalendarChange'],
  ['drives', 'Drive'],
  ['files', 'DriveFile'],
  ['parents', 'DriveParent'],
  ['revisions', 'Revision'],
  ['permissions', 'Permission'],
  ['uploads', 'DriveUpload'],
  ['docs', 'Doc'],
  ['docTabs', 'DocTab'],
  ['spreadsheets', 'Spreadsheet'],
  ['tabs', 'SheetTab'],
  ['cells', 'SheetCell'],
  ['presentations', 'Presentation'],
  ['slides', 'Slide'],
  ['elements', 'SlideElement'],
  ['labels', 'Label'],
  ['messages', 'Message'],
  ['headers', 'MessageHeader'],
  ['messageLabels', 'MessageLabel'],
  ['attachments', 'Attachment'],
  ['drafts', 'Draft'],
  ['calendars', 'Calendar'],
  ['calendarRules', 'CalendarRule'],
  ['calendarListings', 'CalendarListing'],
  ['events', 'Event'],
  ['forms', 'Form'],
  ['formItems', 'FormItem'],
  ['formResponses', 'FormResponse'],
  ['people', 'Person'],
  ['contactGroups', 'ContactGroup'],
]

const SEQ = 'seq'

function tableNamed(tables: readonly Table[], name: string): Table {
  const table = tables.find((t) => t.name === name)
  if (table === undefined) throw new Error(`gws store: no table ${name} in the schema`)
  return table
}

function rowKeyed(table: Table): boolean {
  const numbered = table.columns.some((c) => counted(table, c))
  return !numbered && table.columns.some((c) => c.name === SEQ)
}

function sameExcept(a: Row, b: Row, skip: string | null): boolean {
  for (const field of Object.keys(b)) {
    if (field === skip) continue
    const x = a[field]
    const y = b[field]
    if (x === y) continue
    if (x instanceof Uint8Array && y instanceof Uint8Array && Buffer.compare(x, y) === 0) continue
    return false
  }
  return true
}

function diffTable(table: Table, before: readonly Row[], after: readonly Row[]): Change | null {
  if (!rowKeyed(table)) {
    const same =
      before.length === after.length && after.every((r, i) => sameExcept(before[i]!, r, null))
    return same ? null : { gone: 'all', moved: [], put: after }
  }
  // Every row of one flush is the same tenant's, so the tenant is left out of
  // the identity, and a key that is then one column is used as it is.
  const key = table.key.filter((f) => f !== 'tenant')
  const only = key.length === 1 ? key[0]! : null
  const identity = (r: Row): unknown =>
    only === null ? JSON.stringify(key.map((f) => r[f])) : r[only]
  const old = new Map(before.map((r) => [identity(r), r]))
  const gone: Row[] = []
  const moved: Row[] = []
  const put: Row[] = []
  for (const row of after) {
    const id = identity(row)
    const was = old.get(id)
    old.delete(id)
    if (was === undefined) put.push(row)
    else if (!sameExcept(was, row, SEQ)) {
      gone.push(was)
      put.push(row)
    } else if (was[SEQ] !== row[SEQ]) moved.push(row)
  }
  for (const row of old.values()) gone.push(row)
  return gone.length + moved.length + put.length === 0 ? null : { gone, moved, put }
}

const DELETE_BATCH = 200

// A key or seq value as SQLite takes it: the world holds strings, numbers
// and booleans there, and a Boolean column stores 0 or 1.
function param(value: unknown): SQLInputValue {
  return typeof value === 'boolean' ? (value ? 1 : 0) : (value as SQLInputValue)
}

function remove(table: Table, tenant: string, gone: Change['gone']): Statement[] {
  const name = quoted(table.name)
  if (gone === 'all') {
    return [{ sql: `DELETE FROM ${name} WHERE "tenant" = ?`, params: [tenant] }]
  }
  const key = table.key
  const columns = key.map(quoted).join(', ')
  const tuple = `(${key.map(() => '?').join(', ')})`
  const out: Statement[] = []
  for (let offset = 0; offset < gone.length; offset += DELETE_BATCH) {
    const batch = gone.slice(offset, offset + DELETE_BATCH)
    out.push({
      sql: `DELETE FROM ${name} WHERE (${columns}) IN (VALUES ${batch.map(() => tuple).join(', ')})`,
      params: batch.flatMap((r) => key.map((f) => param(r[f]))),
    })
  }
  return out
}

function renumber(table: Table, moved: readonly Row[]): Statement[] {
  const key = table.key
  const where = key.map((f) => `${quoted(f)} = ?`).join(' AND ')
  const sql = `UPDATE ${quoted(table.name)} SET ${quoted(SEQ)} = ? WHERE ${where}`
  return moved.map((row) => ({
    sql,
    params: [param(row[SEQ]), ...key.map((f) => param(row[f]))],
  }))
}

// One prepared INSERT per row: a column the row leaves undefined takes its
// default, and bytes go through BYTES.
function insert(table: string, rows: readonly Row[]): Statement[] {
  if (rows.length === 0) return []
  if (table === 'SheetCell') return insertCells(rows)
  return rows.map((row) => {
    const columns: string[] = []
    const marks: string[] = []
    const params: SQLInputValue[] = []
    for (const [field, value] of Object.entries(row)) {
      if (value === undefined) continue
      columns.push(quoted(field))
      if (value instanceof Uint8Array) {
        marks.push(BYTES)
        params.push(...bytes(value))
      } else {
        marks.push('?')
        params.push(param(value))
      }
    }
    return {
      sql: `INSERT INTO ${quoted(table)} (${columns.join(', ')}) VALUES (${marks.join(', ')})`,
      params,
    }
  })
}

function insertCells(rows: readonly Row[]): Statement[] {
  const out: Statement[] = []
  for (let offset = 0; offset < rows.length; offset += 10_000) {
    const cells = JSON.stringify(
      rows
        .slice(offset, offset + 10_000)
        .map((cell) => [
          cell.tenant,
          cell.spreadsheetId,
          cell.sheetId,
          cell.row,
          cell.col,
          cell.text,
          cell.props,
        ]),
    )
    // One bound JSON value for a whole batch of cells rather than a
    // statement each. SQLite still enforces the composite key.
    out.push({
      sql: `INSERT INTO "SheetCell" ("tenant", "spreadsheetId", "sheetId", "row", "col", "text", "props")
       SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'),
              json_extract(value, '$[2]'), json_extract(value, '$[3]'),
              json_extract(value, '$[4]'), json_extract(value, '$[5]'),
              json_extract(value, '$[6]')
       FROM json_each(?)`,
      params: [cells],
    })
  }
  return out
}

export interface Rows {
  meta: { tenant: string; epochMs: bigint; ticks: number }[]
  counters: { tenant: string; kind: string; n: number }[]
  changes: { tenant: string; seq: number; fileId: string; time: string; audience: string }[]
  gmailUsers: { tenant: string; email: string }[]
  gmailChanges: {
    tenant: string
    seq: number
    kind: string
    messageId: string
    threadId: string
    labelIds: string
    mailbox: string | null
  }[]
  calendarChanges: { tenant: string; seq: number; calendarId: string; eventId: string }[]
  drives: { tenant: string; id: string; name: string; seq: number }[]
  files: {
    tenant: string
    id: string
    name: string
    mimeType: string
    trashed: boolean
    starred: boolean
    createdTime: string
    modifiedTime: string
    version: number
    description: string | null
    originalFilename: string
    modifiedBy: string | null
    content: Uint8Array<ArrayBuffer>
    driveId: string | null
    seq: number
  }[]
  parents: { tenant: string; childId: string; parentId: string; seq: number }[]
  revisions: {
    tenant: string
    id: string
    fileId: string
    modifiedTime: string
    md5Checksum: string
    mimeType: string
    originalFilename: string
    content: Uint8Array<ArrayBuffer>
    seq: number
  }[]
  permissions: {
    tenant: string
    id: string
    fileId: string
    role: string
    type: string
    emailAddress: string | null
    domain: string | null
    seq: number
  }[]
  uploads: {
    tenant: string
    id: string
    fileId: string | null
    viewer: string | null
    total: number | null
    metadata: string
    mimeType: string
    content: Uint8Array<ArrayBuffer>
    seq: number
  }[]
  docs: { tenant: string; id: string; title: string; revision: number }[]
  docTabs: {
    tenant: string
    documentId: string
    tabId: string
    title: string
    text: string
    styles: string
    parentTabId: string | null
    seq: number
  }[]
  spreadsheets: {
    tenant: string
    id: string
    title: string
    nextSheetId: number
    properties: string
  }[]
  tabs: {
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
  }[]
  cells: {
    tenant: string
    spreadsheetId: string
    sheetId: number
    row: number
    col: number
    text: string | null
    props: string
  }[]
  presentations: { tenant: string; id: string; title: string }[]
  slides: { tenant: string; presentationId: string; objectId: string; seq: number }[]
  elements: {
    tenant: string
    presentationId: string
    objectId: string
    slideObjectId: string
    text: string
    seq: number
  }[]
  labels: {
    tenant: string
    id: string
    name: string
    type: string
    mailbox: string | null
    seq: number
  }[]
  messages: {
    tenant: string
    id: string
    threadId: string
    internalDate: bigint
    bodyText: string
    mailbox: string | null
    seq: number
  }[]
  headers: { tenant: string; messageId: string; name: string; value: string; seq: number }[]
  messageLabels: { tenant: string; messageId: string; labelId: string; seq: number }[]
  attachments: {
    tenant: string
    attachmentId: string
    messageId: string
    filename: string
    mimeType: string
    data: Uint8Array<ArrayBuffer>
    seq: number
  }[]
  drafts: { tenant: string; id: string; messageId: string; seq: number }[]
  calendars: {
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
  }[]
  calendarRules: {
    tenant: string
    calendarId: string
    scope: string
    value: string
    role: string
    seq: number
  }[]
  calendarListings: {
    tenant: string
    calendarId: string
    person: string
    listed: boolean
    settings: string
    seq: number
  }[]
  events: {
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
  }[]
  forms: {
    tenant: string
    id: string
    title: string
    documentTitle: string
    description: string | null
    revision: number
  }[]
  formItems: { tenant: string; itemId: string; formId: string; body: string; seq: number }[]
  formResponses: {
    tenant: string
    formId: string
    responseId: string
    body: string
    seq: number
  }[]
  people: {
    tenant: string
    id: string
    source: string
    owner: string | null
    fields: string
    updated: string
    seq: number
  }[]
  contactGroups: {
    tenant: string
    id: string
    name: string
    owner: string | null
    updated: string
    seq: number
  }[]
}

// A row types its bytes as `Uint8Array<ArrayBuffer>` where Node's Buffer is
// `Uint8Array<ArrayBufferLike>`, which is wider by exactly SharedArrayBuffer.
// It is a copy rather than a cast because the difference is real: a Buffer from
// `Buffer.concat` or a pooled allocation is a VIEW into a larger buffer, and
// handing the driver the view without its offset would store the pool.
//
// The copy is kept per source buffer. Handlers replace a buffer
// rather than writing into one, which is what makes the copy safe to keep.
const COPIES = new WeakMap<Buffer, Uint8Array<ArrayBuffer>>()

function blob(data: Buffer): Uint8Array<ArrayBuffer> {
  const kept = COPIES.get(data)
  if (kept !== undefined) return kept
  const copy = new Uint8Array(data)
  COPIES.set(data, copy)
  return copy
}

// `undefined` is not `null` here: a row with an absent optional column takes
// the column default, while an explicit null stores one.
// The two agree for every field below, but writing the null keeps the row
// shape a function of the state rather than of the schema.
function orNull(value: string | undefined): string | null {
  return value === undefined ? null : value
}

function editorFilesChanged(st: GwsState, before: Rows): boolean {
  if (
    st.docs.size !== before.docs.length ||
    st.sheets.size !== before.spreadsheets.length ||
    st.presentations.size !== before.presentations.length
  )
    return true
  return st.hasTouchedEditorFile()
}

export function buildRows(
  tenant: string,
  st: GwsState,
  flushed?: Flushed,
  driveFilesOnly = false,
): Rows {
  const rows: Rows = {
    meta: [{ tenant, epochMs: BigInt(st.epochMs), ticks: st.ticks }],
    counters: [],
    changes: [],
    gmailUsers: [],
    gmailChanges: [],
    calendarChanges: [],
    drives: [],
    files: [],
    parents: [],
    revisions: [],
    permissions: [],
    uploads: [],
    docs: [],
    docTabs: [],
    spreadsheets: [],
    tabs: [],
    cells: [],
    presentations: [],
    slides: [],
    elements: [],
    labels: [],
    messages: [],
    headers: [],
    messageLabels: [],
    attachments: [],
    drafts: [],
    calendars: [],
    calendarRules: [],
    calendarListings: [],
    events: [],
    forms: [],
    formItems: [],
    formResponses: [],
    people: [],
    contactGroups: [],
  }
  for (const [kind, n] of st.counters) rows.counters.push({ tenant, kind, n })
  for (const [seq, fileId, time, audience] of st.changes.slice(flushed?.changeCount ?? 0)) {
    const who = audience === undefined ? '' : JSON.stringify(audience)
    rows.changes.push({ tenant, seq, fileId, time, audience: who })
  }
  const calendarChanges = st.calendarChanges.slice(flushed?.calendarChangeCount ?? 0)
  for (const [seq, calendarId, eventId] of calendarChanges) {
    rows.calendarChanges.push({ tenant, seq, calendarId, eventId })
  }
  let seq = 0
  let parentSeq = 0
  let revisionSeq = 0
  let permissionSeq = 0
  const pushFileRow = (id: string, full: boolean): void => {
    const item = st.files.get(id)
    if (item === undefined) return
    rows.files.push({
      tenant,
      id: item.id,
      name: item.name,
      mimeType: item.mimeType,
      trashed: item.trashed,
      starred: item.starred,
      createdTime: item.createdTime,
      modifiedTime: item.modifiedTime,
      version: item.version,
      description: orNull(item.description),
      originalFilename: item.originalFilename,
      modifiedBy: orNull(item.modifiedBy),
      content: blob(item.content),
      driveId: orNull(item.driveId),
      seq: full ? (seq += 1) : st.fileSequence(item),
    })
  }
  const pushParentRows = (id: string): void => {
    const item = st.files.get(id)
    if (item === undefined) return
    for (const parentId of item.parents) {
      rows.parents.push({ tenant, childId: item.id, parentId, seq: (parentSeq += 1) })
    }
  }
  const pushRevisionRows = (
    fileId: string,
    revisions: readonly Revision[],
    full: boolean,
  ): void => {
    for (const revision of revisions) {
      rows.revisions.push({
        tenant,
        id: revision.id,
        fileId,
        modifiedTime: revision.modifiedTime,
        md5Checksum: revision.md5Checksum,
        mimeType: revision.mimeType,
        originalFilename: revision.originalFilename,
        content: blob(revision.content),
        seq: full ? (revisionSeq += 1) : st.nextRevisionSequence(),
      })
    }
  }
  const pushPermissionRows = (id: string): void => {
    const item = st.files.get(id)
    if (item === undefined) return
    for (const permission of item.permissions) {
      rows.permissions.push({
        tenant,
        id: permission.id,
        fileId: item.id,
        role: permission.role,
        type: permission.type,
        emailAddress: orNull(permission.emailAddress),
        domain: orNull(permission.domain),
        seq: (permissionSeq += 1),
      })
    }
  }

  if (flushed === undefined) {
    for (const item of st.files.values()) {
      pushFileRow(item.id, true)
      pushParentRows(item.id)
      pushRevisionRows(item.id, item.revisions, true)
      pushPermissionRows(item.id)
    }
  } else {
    const delta = st.driveChanges()
    for (const set of [delta.createdFiles, delta.replacedFiles]) {
      for (const id of set) {
        const item = st.files.get(id)
        if (item === undefined) continue
        pushFileRow(id, false)
        pushParentRows(id)
        pushRevisionRows(id, item.revisions, false)
        pushPermissionRows(id)
      }
    }
    for (const id of delta.updatedFiles) pushFileRow(id, false)
    for (const id of delta.changedParents) pushParentRows(id)
    for (const [fileId, added] of delta.addedRevisions) pushRevisionRows(fileId, added, false)
    for (const id of delta.changedPermissions) pushPermissionRows(id)
  }

  let uploadSeq = 0
  for (const upload of st.uploads.values()) {
    rows.uploads.push({
      tenant,
      id: upload.id,
      fileId: orNull(upload.fileId),
      viewer: orNull(upload.viewer),
      total: upload.total ?? null,
      metadata: JSON.stringify(upload.metadata),
      mimeType: upload.mimeType,
      content: blob(upload.content),
      seq: (uploadSeq += 1),
    })
  }

  // Drive also creates, renames, copies and deletes linked editor resources.
  // Reuse unrelated tables only when no such resource was touched.
  if (driveFilesOnly && flushed !== undefined && !editorFilesChanged(st, flushed.rows)) {
    return {
      ...flushed.rows,
      meta: rows.meta,
      counters: rows.counters,
      changes: rows.changes,
      calendarChanges: rows.calendarChanges,
      files: rows.files,
      parents: rows.parents,
      revisions: rows.revisions,
      permissions: rows.permissions,
      uploads: rows.uploads,
    }
  }

  // Every mailbox, never the asker's alone, the world's own first.
  const boxes = st.allMailboxes()
  for (const box of boxes) {
    if (box.address !== null) rows.gmailUsers.push({ tenant, email: box.address })
    for (const c of box.changes) {
      rows.gmailChanges.push({
        tenant,
        seq: c.seq,
        kind: c.kind,
        messageId: c.messageId,
        threadId: c.threadId,
        labelIds: c.labelIds.join(','),
        mailbox: box.address,
      })
    }
  }

  seq = 0
  for (const drive of st.drives.values()) {
    rows.drives.push({ tenant, id: drive.id, name: drive.name, seq: (seq += 1) })
  }

  // Pre-order, so `seq` puts a parent before its children and loadState
  // can rebuild the tree in one pass.
  for (const [id, doc] of st.docs) {
    rows.docs.push({ tenant, id, title: doc.title, revision: doc.revision })
    let docTabSeq = 0
    const emit = (tabs: DocTab[], parentTabId: string | null): void => {
      for (const tab of tabs) {
        rows.docTabs.push({
          tenant,
          documentId: id,
          tabId: tab.tabId,
          title: tab.title,
          text: tab.text,
          styles: JSON.stringify(tab.styles ?? []),
          parentTabId,
          seq: docTabSeq++,
        })
        emit(tab.childTabs, tab.tabId)
      }
    }
    emit(doc.tabs, null)
  }

  let tabSeq = 0
  for (const [id, sheet] of st.sheets) {
    rows.spreadsheets.push({
      tenant,
      id,
      title: sheet.title,
      nextSheetId: sheet.nextSheetId,
      properties: JSON.stringify(sheet.properties),
    })
    for (const tab of sheet.tabs) {
      rows.tabs.push({
        tenant,
        spreadsheetId: id,
        sheetId: tab.sheetId,
        title: tab.title,
        rows: tab.rows,
        cols: tab.cols,
        rowMeta: JSON.stringify(tab.rowMeta),
        columnMeta: JSON.stringify(tab.columnMeta),
        bandedRanges: JSON.stringify(tab.bandedRanges),
        basicFilter: tab.basicFilter === null ? null : JSON.stringify(tab.basicFilter),
        conditionalFormats: JSON.stringify(tab.conditionalFormats),
        properties: JSON.stringify(tab.properties),
        seq: (tabSeq += 1),
      })
      for (const key of new Set([...tab.cells.keys(), ...tab.props.keys()])) {
        const [row, col] = key.split(',')
        rows.cells.push({
          tenant,
          spreadsheetId: id,
          sheetId: tab.sheetId,
          row: Number(row),
          col: Number(col),
          text: tab.cells.get(key) ?? null,
          props: JSON.stringify(tab.props.get(key) ?? {}),
        })
      }
    }
  }

  let slideSeq = 0
  let elementSeq = 0
  for (const [id, pres] of st.presentations) {
    rows.presentations.push({ tenant, id, title: pres.title })
    for (const slide of pres.slides) {
      rows.slides.push({
        tenant,
        presentationId: id,
        objectId: slide.objectId,
        seq: (slideSeq += 1),
      })
      for (const [objectId, text] of slide.texts) {
        rows.elements.push({
          tenant,
          presentationId: id,
          objectId,
          slideObjectId: slide.objectId,
          text,
          seq: (elementSeq += 1),
        })
      }
    }
  }

  let userLabelSeq = 0
  let headerSeq = 0
  let labelSeq = 0
  let attachmentSeq = 0
  let draftSeq = 0
  seq = 0
  for (const box of boxes) {
    const mailbox = box.address
    for (const label of box.labels.values()) {
      if (mailbox !== null && SYSTEM_LABELS.includes(label.id)) continue
      rows.labels.push({
        tenant,
        id: label.id,
        name: label.name,
        type: label.type,
        mailbox,
        seq: (userLabelSeq += 1),
      })
    }
    for (const msg of box.messages.values()) {
      rows.messages.push({
        tenant,
        id: msg.id,
        threadId: msg.threadId,
        internalDate: BigInt(msg.internalDate),
        bodyText: msg.bodyText,
        mailbox,
        seq: (seq += 1),
      })
      for (const header of msg.headers) {
        rows.headers.push({
          tenant,
          messageId: msg.id,
          name: header.name,
          value: header.value,
          seq: (headerSeq += 1),
        })
      }
      for (const labelId of msg.labelIds) {
        rows.messageLabels.push({ tenant, messageId: msg.id, labelId, seq: (labelSeq += 1) })
      }
      for (const attachment of msg.attachments) {
        rows.attachments.push({
          tenant,
          attachmentId: attachment.attachmentId,
          messageId: msg.id,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          data: blob(attachment.data),
          seq: (attachmentSeq += 1),
        })
      }
    }
    for (const draft of box.drafts.values()) {
      rows.drafts.push({ tenant, id: draft.id, messageId: draft.messageId, seq: (draftSeq += 1) })
    }
  }

  seq = 0
  let eventSeq = 0
  let ruleSeq = 0
  let listingSeq = 0
  for (const cal of st.calendars.values()) {
    rows.calendars.push({
      tenant,
      id: cal.id,
      summary: cal.summary,
      description: orNull(cal.description),
      location: orNull(cal.location),
      timeZone: cal.timeZone,
      owner: orNull(cal.owner),
      accessRole: cal.accessRole,
      primary: cal.primary === true,
      hidden: cal.hidden === true,
      seq: (seq += 1),
    })
    for (const rule of cal.rules.values()) {
      rows.calendarRules.push({ tenant, calendarId: cal.id, ...rule, seq: (ruleSeq += 1) })
    }
    for (const [person, { listed, settings }] of cal.listings) {
      rows.calendarListings.push({
        tenant,
        calendarId: cal.id,
        person,
        listed,
        settings: JSON.stringify(settings),
        seq: (listingSeq += 1),
      })
    }
    for (const ev of st.events.get(cal.id)?.values() ?? []) {
      rows.events.push({
        tenant,
        id: ev.id,
        calendarId: cal.id,
        status: ev.status,
        summary: orNull(ev.summary),
        description: orNull(ev.description),
        location: orNull(ev.location),
        startDate: orNull(ev.start.date),
        startDateTime: orNull(ev.start.dateTime),
        startTimeZone: orNull(ev.start.timeZone),
        endDate: orNull(ev.end.date),
        endDateTime: orNull(ev.end.dateTime),
        endTimeZone: orNull(ev.end.timeZone),
        attendees: ev.attendees === undefined ? null : JSON.stringify(ev.attendees),
        details: JSON.stringify(ev.details),
        created: ev.created,
        updated: ev.updated,
        seq: (eventSeq += 1),
      })
    }
  }

  let itemSeq = 0
  let responseSeq = 0
  for (const [id, form] of st.forms) {
    rows.forms.push({
      tenant,
      id,
      title: form.title,
      documentTitle: form.documentTitle,
      description: orNull(form.description),
      revision: form.revision,
    })
    for (const item of form.items) {
      // The id rides its own column, so the body holds everything else, in the
      // order it arrived. loadState puts the two back together with itemId
      // first, which is the order newFormItem builds one in.
      const { itemId, ...body } = item
      rows.formItems.push({
        tenant,
        itemId,
        formId: id,
        body: JSON.stringify(body),
        seq: (itemSeq += 1),
      })
    }
    for (const response of form.responses) {
      rows.formResponses.push({
        tenant,
        formId: id,
        responseId: String(response.responseId ?? `r${String(responseSeq + 1)}`),
        body: JSON.stringify(response),
        seq: (responseSeq += 1),
      })
    }
  }
  let personSeq = 0
  for (const person of st.people.values()) {
    rows.people.push({
      tenant,
      id: person.id,
      source: person.source,
      owner: person.owner,
      fields: JSON.stringify(person.fields),
      updated: person.updated,
      seq: (personSeq += 1),
    })
  }
  let groupSeq = 0
  for (const [id, group] of st.contactGroups) {
    rows.contactGroups.push({ tenant, id, ...group, seq: (groupSeq += 1) })
  }
  return rows
}
