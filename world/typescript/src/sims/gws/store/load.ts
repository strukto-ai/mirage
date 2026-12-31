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

import { SeedError, select } from '../../../engine/index.ts'
import type { JsonValue } from '../../../engine/index.ts'
import {
  ROLES,
  SCOPES,
  calendarRow,
  holderOf,
  isPersonal,
  newCalendar,
  ruleId,
  same,
} from '../calendar/access.ts'
import { guestNamed } from '../calendar/guests.ts'
import { isRecurrence } from '../calendar/recurrence.ts'
import { asObj, asStr, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import type { Db } from './client.ts'
import { SYSTEM_LABELS } from './constants.ts'
import type * as Model from './rows.ts'
import { addressKey } from './mailbox.ts'
import type { Mailbox } from './mailbox.ts'
import { DEFAULT_CALENDAR_TZ, GwsState } from './state.ts'
import type {
  CalendarEntry,
  CalendarEvent,
  DocTab,
  DriveItem,
  EventTime,
  FormItem,
  GmailChangeKind,
  GmailMessage,
  Permission,
  PersonSource,
  Presentation,
  Revision,
  SheetTab,
  SlidePage,
  Spreadsheet,
} from './types.ts'

// One tenant's rows, read back into the shapes every handler already speaks.
// Each table is fetched once, in seq order, and joined in memory: reading the
// children of each parent would issue a query per parent, and gws's whole
// world is smaller than the round trips that would cost.

function json(text: string): JsonValue {
  return JSON.parse(text) as JsonValue
}

function obj(text: string): JsonObj {
  return asObj(json(text))
}

function objs(text: string): JsonObj[] {
  const parsed = json(text)
  if (!Array.isArray(parsed) || !parsed.every(isObj)) throw new Error('invalid stored list')
  return parsed
}

function byIndex(text: string): Record<string, JsonObj> {
  return Object.fromEntries(
    Object.entries(obj(text)).map(([key, value]) => {
      if (!isObj(value)) throw new Error('invalid stored dimension properties')
      return [key, value]
    }),
  )
}

// A tab's cell rows split back into the value map and the map of everything
// else a cell holds.
// A world may seed a cell past the grid it declares, which then holds it.
function tabCells(
  held: readonly { row: number; col: number; text: string | null; props: string }[],
  grid: { rows: number; cols: number },
): Pick<SheetTab, 'cells' | 'props' | 'rows' | 'cols'> {
  const cells = new Map<string, string>()
  const props = new Map<string, JsonObj>()
  let { rows, cols } = grid
  for (const r of held) {
    const key = `${String(r.row)},${String(r.col)}`
    rows = Math.max(rows, r.row + 1)
    cols = Math.max(cols, r.col + 1)
    if (r.text !== null) cells.set(key, r.text)
    const rest = obj(r.props)
    if (Object.keys(rest).length > 0) props.set(key, rest)
  }
  return { cells, props, rows, cols }
}

// SQLite hands a BLOB back as a Uint8Array, not a Buffer, and every consumer
// here calls a Buffer method on it (`toString('utf8')`, `subarray` for a Range,
// `length` for a Content-Length). Wrapping shares the memory rather than
// copying it.
function bytes(raw: Uint8Array): Buffer {
  return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
}

// A group-by that keeps the order the query already sorted in, so a caller
// never re-sorts and therefore can never re-sort differently.
function groupBy<T, K>(rows: readonly T[], key: (row: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>()
  for (const row of rows) {
    const k = key(row)
    const bucket = out.get(k)
    if (bucket === undefined) out.set(k, [row])
    else bucket.push(row)
  }
  return out
}

function eventTime(
  date: string | null,
  dateTime: string | null,
  timeZone: string | null,
): EventTime {
  return {
    ...(date === null ? {} : { date }),
    ...(dateTime === null ? {} : { dateTime }),
    ...(timeZone === null ? {} : { timeZone }),
  }
}

/** Reject unreadable rows before the engine commits the write. */
export function refuseUnreadable(db: Db, tenant: string, counts: Record<string, number>): void {
  for (const table of ['Person', 'ContactGroup']) {
    if (!counts[table]) continue
    const where = 'tenant = ? AND owner IS NOT NULL'
    for (const row of select<Model.Person | Model.ContactGroup>(db, table, where, tenant)) {
      personIn(row)
    }
  }
  for (const row of select<Model.Event>(db, 'Event', 'tenant = ?', tenant)) {
    const { recurrence = null } = obj(row.details)
    const start = eventTime(row.startDate, row.startDateTime, row.startTimeZone)
    const repeats = Array.isArray(recurrence) ? recurrence.length > 0 : recurrence !== null
    if (repeats && !isRecurrence(start, recurrence, 'UTC')) {
      const lines = JSON.stringify(recurrence)
      throw new SeedError(`events row ${row.id} repeats by lines the sim cannot read: ${lines}`)
    }
  }
}

// One tenant's rows of one table, every column typed (engine `select`). Read
// with no await, so the tables come from one consistent
// moment of a connection a write may share.
function rowsOf<T>(db: Db, model: string, tenant: string, bySeq: boolean): T[] {
  return select<T>(db, model, bySeq ? 'tenant = ? ORDER BY seq' : 'tenant = ?', tenant)
}

// The mailbox a row states, the world's own when it states none.
function ownerOf(st: GwsState, address: string | null): Mailbox {
  const box = address === null ? st.ownMailbox : st.mailboxOf(address)
  if (box === undefined) throw new SeedError(`a row names a mailbox gmailUsers lacks: ${address}`)
  return box
}

// Whose a contact or group is. One that is no address would be out of everybody's reach.
function personIn({ id, owner }: { id: string; owner: string | null }): string | null {
  if (owner === null || owner.includes('@')) return owner
  throw new SeedError(`${id} has an owner that is no address: ${owner}`)
}

// `epochMs` is for the one caller that KNOWS the epoch and is writing the Meta
// row rather than reading it: a seed. Every request leaves it out and resumes
// the stored clock.
export async function loadState(db: Db, tenant: string, epochMs?: number): Promise<GwsState> {
  const meta = rowsOf<Model.Meta>(db, 'Meta', tenant, false)[0] ?? null
  const counters = rowsOf<Model.Counter>(db, 'Counter', tenant, false)
  const changes = rowsOf<Model.DriveChange>(db, 'DriveChange', tenant, true)
  const gmailUsers = rowsOf<Model.GmailUser>(db, 'GmailUser', tenant, false)
  const gmailChanges = rowsOf<Model.GmailChange>(db, 'GmailChange', tenant, true)
  const calendarChanges = rowsOf<Model.CalendarChange>(db, 'CalendarChange', tenant, true)
  const drives = rowsOf<Model.Drive>(db, 'Drive', tenant, true)
  const files = rowsOf<Model.DriveFile>(db, 'DriveFile', tenant, true)
  const parents = rowsOf<Model.DriveParent>(db, 'DriveParent', tenant, true)
  const revisions = rowsOf<Model.Revision>(db, 'Revision', tenant, true)
  const permissions = rowsOf<Model.Permission>(db, 'Permission', tenant, true)
  const uploads = rowsOf<Model.DriveUpload>(db, 'DriveUpload', tenant, true)
  const docs = rowsOf<Model.Doc>(db, 'Doc', tenant, false)
  const docTabs = rowsOf<Model.DocTab>(db, 'DocTab', tenant, true)
  const spreadsheets = rowsOf<Model.Spreadsheet>(db, 'Spreadsheet', tenant, false)
  const tabs = rowsOf<Model.SheetTab>(db, 'SheetTab', tenant, true)
  const cells = rowsOf<Model.SheetCell>(db, 'SheetCell', tenant, false)
  const presentations = rowsOf<Model.Presentation>(db, 'Presentation', tenant, false)
  const slides = rowsOf<Model.Slide>(db, 'Slide', tenant, true)
  const elements = rowsOf<Model.SlideElement>(db, 'SlideElement', tenant, true)
  const labels = rowsOf<Model.Label>(db, 'Label', tenant, true)
  const messages = rowsOf<Model.Message>(db, 'Message', tenant, true)
  const headers = rowsOf<Model.MessageHeader>(db, 'MessageHeader', tenant, true)
  const messageLabels = rowsOf<Model.MessageLabel>(db, 'MessageLabel', tenant, true)
  const attachments = rowsOf<Model.Attachment>(db, 'Attachment', tenant, true)
  const drafts = rowsOf<Model.Draft>(db, 'Draft', tenant, true)
  const calendars = rowsOf<Model.Calendar>(db, 'Calendar', tenant, true)
  const calendarRules = rowsOf<Model.CalendarRule>(db, 'CalendarRule', tenant, true)
  const calendarListings = rowsOf<Model.CalendarListing>(db, 'CalendarListing', tenant, true)
  const events = rowsOf<Model.Event>(db, 'Event', tenant, true)
  const forms = rowsOf<Model.Form>(db, 'Form', tenant, false)
  const formItems = rowsOf<Model.FormItem>(db, 'FormItem', tenant, true)
  const formResponses = rowsOf<Model.FormResponse>(db, 'FormResponse', tenant, true)
  const people = rowsOf<Model.Person>(db, 'Person', tenant, true)
  const contactGroups = rowsOf<Model.ContactGroup>(db, 'ContactGroup', tenant, true)

  // A tenant with no Meta row has never been seeded, so there is nothing to
  // resume: the epoch is now and the tick count is zero, which is what the
  // in-memory version did on first sight of a run.
  const st = new GwsState(
    epochMs ?? (meta === null ? Date.now() : Number(meta.epochMs)),
    meta?.ticks ?? 0,
  )
  for (const row of counters) st.counters.set(row.kind, row.n)
  for (const row of changes) {
    const at = [row.seq, row.fileId, row.time] as const
    st.changes.push(
      row.audience === '' ? [...at] : [...at, JSON.parse(row.audience) as Permission[]],
    )
  }
  for (const row of calendarChanges) {
    st.calendarChanges.push([row.seq, row.calendarId, row.eventId])
  }

  for (const row of drives) st.drives.set(row.id, { id: row.id, name: row.name })

  const parentsOf = groupBy(parents, (r) => r.childId)
  const revisionsOf = groupBy(revisions, (r) => r.fileId)
  const permissionsOf = groupBy(permissions, (r) => r.fileId)
  for (const row of files) {
    const item: DriveItem = {
      id: row.id,
      name: row.name,
      mimeType: row.mimeType,
      parents: (parentsOf.get(row.id) ?? []).map((p) => p.parentId),
      trashed: row.trashed,
      starred: row.starred,
      createdTime: row.createdTime,
      modifiedTime: row.modifiedTime,
      version: row.version,
      ...(row.description === null ? {} : { description: row.description }),
      originalFilename: row.originalFilename,
      content: bytes(row.content),
      revisions: (revisionsOf.get(row.id) ?? []).map((r): Revision => ({
        id: r.id,
        modifiedTime: r.modifiedTime,
        md5Checksum: r.md5Checksum,
        mimeType: r.mimeType,
        originalFilename: r.originalFilename,
        content: bytes(r.content),
      })),
      permissions: (permissionsOf.get(row.id) ?? []).map((p): Permission => ({
        id: p.id,
        role: p.role,
        type: p.type,
        ...(p.emailAddress === null ? {} : { emailAddress: p.emailAddress }),
        ...(p.domain === null ? {} : { domain: p.domain }),
      })),
      ...(row.driveId === null ? {} : { driveId: row.driveId }),
      ...(row.modifiedBy === null ? {} : { modifiedBy: row.modifiedBy }),
    }
    st.putFile(item)
  }
  for (const row of uploads) {
    st.uploads.set(row.id, {
      id: row.id,
      ...(row.fileId === null ? {} : { fileId: row.fileId }),
      ...(row.viewer === null ? {} : { viewer: row.viewer }),
      ...(row.total === null ? {} : { total: row.total }),
      metadata: obj(row.metadata),
      mimeType: row.mimeType,
      content: bytes(row.content),
    })
  }

  // Flat rows back into the childTabs tree. Rows arrive in `seq` order, so
  // a parent is always seen before its children within one document and a
  // single pass suffices; a child whose parent is missing is dropped
  // rather than silently promoted to the root, which would turn a broken
  // fixture into a plausible-looking document.
  const docTabsOf = groupBy(docTabs, (r) => r.documentId)
  for (const row of docs) {
    const built = new Map<string, DocTab>()
    const roots: DocTab[] = []
    for (const tabRow of docTabsOf.get(row.id) ?? []) {
      const tab: DocTab = {
        tabId: tabRow.tabId,
        title: tabRow.title,
        text: tabRow.text,
        childTabs: [],
      }
      const styles = objs(tabRow.styles)
      if (styles.length > 0)
        tab.styles = styles.map((run) => ({ length: Number(run.length), style: asObj(run.style) }))
      built.set(tab.tabId, tab)
      if (tabRow.parentTabId === null) {
        roots.push(tab)
        continue
      }
      built.get(tabRow.parentTabId)?.childTabs.push(tab)
    }
    st.docs.set(row.id, { title: row.title, tabs: roots, revision: row.revision })
  }

  const cellsOf = groupBy(cells, (r) => `${r.spreadsheetId} ${String(r.sheetId)}`)
  const tabsOf = groupBy(tabs, (r) => r.spreadsheetId)
  for (const row of spreadsheets) {
    st.sheets.set(row.id, {
      title: row.title,
      nextSheetId: row.nextSheetId,
      properties: obj(row.properties),
      tabs: (tabsOf.get(row.id) ?? []).map((t): SheetTab => ({
        sheetId: t.sheetId,
        title: t.title,
        rowMeta: byIndex(t.rowMeta),
        columnMeta: byIndex(t.columnMeta),
        bandedRanges: objs(t.bandedRanges),
        basicFilter: t.basicFilter === null ? null : obj(t.basicFilter),
        conditionalFormats: objs(t.conditionalFormats),
        properties: obj(t.properties),
        ...tabCells(cellsOf.get(`${t.spreadsheetId} ${String(t.sheetId)}`) ?? [], t),
      })),
    } satisfies Spreadsheet)
  }

  const elementsOf = groupBy(elements, (r) => `${r.presentationId} ${r.slideObjectId}`)
  const slidesOf = groupBy(slides, (r) => r.presentationId)
  for (const row of presentations) {
    st.presentations.set(row.id, {
      title: row.title,
      slides: (slidesOf.get(row.id) ?? []).map((s): SlidePage => ({
        objectId: s.objectId,
        texts: new Map(
          (elementsOf.get(`${s.presentationId} ${s.objectId}`) ?? []).map((e) => [
            e.objectId,
            e.text,
          ]),
        ),
      })),
    } satisfies Presentation)
  }

  const rulesOf = groupBy(calendarRules, (r) => addressKey(r.calendarId))
  const listingsOf = groupBy(calendarListings, (r) => addressKey(r.calendarId))
  const sharedAs = (id: string): Pick<CalendarEntry, 'listings' | 'rules'> => ({
    rules: new Map(
      (rulesOf.get(addressKey(id)) ?? []).map(({ scope, value, role }) => {
        if (!SCOPES.includes(scope))
          throw new SeedError(`${id} has a rule of no such scope: ${scope}`)
        if (role !== 'none' && !ROLES.includes(role)) {
          throw new SeedError(`${id} has a rule of no such role: ${role}`)
        }
        const rule = { scope, value, role }
        return [ruleId(rule), rule]
      }),
    ),
    listings: new Map(
      (listingsOf.get(addressKey(id)) ?? []).map(({ person, listed, settings }) => [
        addressKey(person),
        { listed, settings: obj(settings) },
      ]),
    ),
  })
  for (const row of calendars) {
    st.calendars.set(row.id, {
      id: row.id,
      summary: row.summary,
      ...(row.description === null ? {} : { description: row.description }),
      ...(row.location === null ? {} : { location: row.location }),
      ...(row.owner === null ? {} : { owner: row.owner }),
      ...sharedAs(row.id),
      timeZone: row.timeZone === '' ? DEFAULT_CALENDAR_TZ : row.timeZone,
      accessRole: row.accessRole,
      ...(row.primary ? { primary: true } : {}),
      ...(row.hidden ? { hidden: true } : {}),
    })
    st.events.set(row.id, new Map())
  }
  // After the calendars, which name the world's own account.
  const own = st.calendars.get(st.defaultAccount().emailAddress)
  for (const { email } of gmailUsers) {
    st.declareMailbox(email)
    if (calendarRow(st, email) !== undefined) continue
    const timeZone = own?.timeZone ?? DEFAULT_CALENDAR_TZ
    st.calendars.set(
      email,
      newCalendar({ id: email, summary: email, timeZone, ...sharedAs(email) }),
    )
    st.events.set(email, new Map())
  }
  for (const row of events) {
    const cal = calendarRow(st, row.calendarId)
    const bucket = st.events.get(cal?.id ?? '')
    // An event whose calendar the tenant no longer has is not reachable by any
    // route, so it is dropped rather than given a bucket of its own: a bucket
    // keyed by a calendar nobody can name would be flushed straight back and
    // would keep the row alive forever.
    if (cal === undefined || bucket === undefined) continue
    const ev: CalendarEvent = {
      id: row.id,
      status: row.status,
      ...(row.summary === null ? {} : { summary: row.summary }),
      ...(row.description === null ? {} : { description: row.description }),
      ...(row.location === null ? {} : { location: row.location }),
      start: eventTime(row.startDate, row.startDateTime, row.startTimeZone),
      end: eventTime(row.endDate, row.endDateTime, row.endTimeZone),
      ...(row.attendees === null ? {} : { attendees: json(row.attendees) }),
      details: obj(row.details),
      created: row.created,
      updated: row.updated,
    }
    // What a person organizes on a calendar they made is that calendar's.
    const organizer = asStr(asObj(ev.details.organizer).email)
    if (
      organizer !== undefined &&
      !isPersonal(cal) &&
      same(organizer, holderOf(st, cal)) &&
      guestNamed(ev, cal.id) === undefined
    ) {
      const { organizer: _, ...details } = ev.details
      ev.details = details
    }
    bucket.set(ev.id, ev)
  }

  for (const row of gmailChanges) {
    ownerOf(st, row.mailbox).changes.push({
      seq: row.seq,
      kind: row.kind as GmailChangeKind,
      messageId: row.messageId,
      threadId: row.threadId,
      labelIds: row.labelIds === '' ? [] : row.labelIds.split(','),
    })
  }
  for (const row of labels) {
    const box = ownerOf(st, row.mailbox)
    // A declared person's system labels are built in, whatever a row calls them.
    if (box.address !== null && SYSTEM_LABELS.includes(row.id)) continue
    box.labels.set(row.id, { id: row.id, name: row.name, type: row.type })
  }

  const headersOf = groupBy(headers, (r) => r.messageId)
  const labelsOf = groupBy(messageLabels, (r) => r.messageId)
  const attachmentsOf = groupBy(attachments, (r) => r.messageId)
  const holder = new Map<string, Mailbox>()
  for (const row of messages) {
    const msg: GmailMessage = {
      id: row.id,
      threadId: row.threadId,
      labelIds: (labelsOf.get(row.id) ?? []).map((l) => l.labelId),
      internalDate: Number(row.internalDate),
      headers: (headersOf.get(row.id) ?? []).map((h) => ({ name: h.name, value: h.value })),
      bodyText: row.bodyText,
      attachments: (attachmentsOf.get(row.id) ?? []).map((a) => ({
        attachmentId: a.attachmentId,
        filename: a.filename,
        mimeType: a.mimeType,
        data: bytes(a.data),
      })),
    }
    const box = ownerOf(st, row.mailbox)
    box.messages.set(msg.id, msg)
    holder.set(msg.id, box)
  }
  for (const row of drafts) {
    const box = holder.get(row.messageId) ?? st.ownMailbox
    box.drafts.set(row.id, { id: row.id, messageId: row.messageId })
  }

  const itemsOf = groupBy(formItems, (r) => r.formId)
  const responsesOf = groupBy(formResponses, (r) => r.formId)
  for (const row of forms) {
    st.forms.set(row.id, {
      formId: row.id,
      title: row.title,
      documentTitle: row.documentTitle,
      ...(row.description === null ? {} : { description: row.description }),
      // `itemId` first and the stored body after it, which is the order
      // newFormItem builds an item in and therefore the order it renders in.
      items: (itemsOf.get(row.id) ?? []).map((i): FormItem => ({
        itemId: i.itemId,
        ...obj(i.body),
      })),
      responses: (responsesOf.get(row.id) ?? []).map((r) => obj(r.body)),
      revision: row.revision,
    })
  }
  for (const row of people) {
    st.people.set(row.id, {
      id: row.id,
      source: row.source as PersonSource,
      owner: personIn(row),
      fields: obj(row.fields),
      updated: row.updated,
    })
  }
  for (const row of contactGroups) {
    st.contactGroups.set(row.id, { name: row.name, owner: personIn(row), updated: row.updated })
  }
  st.syncRevisionOrder(revisions.at(-1)?.seq ?? 0)
  st.clearDriveChanges()
  return st
}
