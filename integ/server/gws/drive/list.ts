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

import type { JsonValue, Reply } from '../../kit/typescript/index.ts'
import { may } from './access.ts'
import { docPlainText } from '../docs/body.ts'
import type { GwsState } from '../store/state.ts'
import type { DriveItem } from '../store/types.ts'
import type { JsonObj } from '../wire/json.ts'
import { DOC_MIME, FOLDER_MIME, SHEET_MIME } from '../wire/mime.ts'
import { driveError, googleError } from '../wire/reply.ts'
import { DEFAULTS, driveReply, listedFile, quotaBytes } from './resource.ts'
import { FILE_LIST } from './schema.ts'
import { pdfOf } from './pdf.ts'
import { matchQuery, parseDriveQuery } from './query.ts'
import { tabToCsv } from '../sheets/grid.ts'

export const DEFAULT_PAGE_SIZE = 100
export const MAX_PAGE_SIZE = 1000

type Compare = (a: DriveItem, b: DriveItem) => number

// Code-point order, which UTF-16's `<` breaks past U+FFFF: an emoji's
// surrogates sort before U+E000 there, after it here.
function codePoints(a: string, b: string): number {
  const x = Array.from(a, (c) => c.codePointAt(0) ?? 0)
  const y = Array.from(b, (c) => c.codePointAt(0) ?? 0)
  for (let i = 0; i < Math.min(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d
  }
  return x.length - y.length
}

const NATURAL = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

// Each orderBy key ascending, as live Drive sorts it: `name` by lowercased
// code points (so an accented letter sorts after z), `name_natural` by a
// locale collation that reads digit runs as numbers, folders first.
const KEYS: Readonly<Record<string, Compare>> = {
  name: (a, b) => codePoints(a.name.toLowerCase(), b.name.toLowerCase()),
  name_natural: (a, b) => NATURAL.compare(a.name, b.name),
  folder: (a, b) => Number(b.mimeType === FOLDER_MIME) - Number(a.mimeType === FOLDER_MIME),
  createdTime: (a, b) => codePoints(a.createdTime, b.createdTime),
  modifiedTime: (a, b) => codePoints(a.modifiedTime, b.modifiedTime),
  modifiedByMeTime: (a, b) => codePoints(a.modifiedTime, b.modifiedTime),
  viewedByMeTime: (a, b) => codePoints(a.modifiedTime, b.modifiedTime),
  recency: (a, b) => codePoints(a.modifiedTime, b.modifiedTime),
  sharedWithMeTime: (a, b) => codePoints(a.modifiedTime, b.modifiedTime),
  quotaBytesUsed: (a, b) => quotaBytes(a) - quotaBytes(b),
  starred: (a, b) => Number(b.starred) - Number(a.starred),
}

// Most recently modified first, which is the order Drive lists in when asked
// for none and how it breaks a tie in any other, whichever way that one runs.
const RECENT_FIRST: Compare = (a, b) =>
  codePoints(b.modifiedTime, a.modifiedTime) || codePoints(a.id, b.id)

/** The order an `orderBy` value names, or null for a key Drive refuses. */
function orderOf(raw: string | null): Compare | null {
  if (raw === null || raw.trim() === '') return RECENT_FIRST
  const keys: Compare[] = []
  for (const part of raw.split(',')) {
    const [key = '', direction = '', ...rest] = part.trim().split(/\s+/)
    const compare = KEYS[key]
    if (compare === undefined || rest.length > 0 || !['', 'asc', 'desc'].includes(direction)) {
      return null
    }
    keys.push(direction === 'desc' ? (a, b) => compare(b, a) : compare)
  }
  return (a, b) => {
    for (const compare of keys) {
      const got = compare(a, b)
      if (got !== 0) return got
    }
    return RECENT_FIRST(a, b)
  }
}

export function listFiles(st: GwsState, query: URLSearchParams): Reply {
  const q = query.get('q')
  let items = [...st.files.values()].filter((item) => may(st, item, 'reader'))
  // Real files.list hides shared-drive items unless the caller opts in, and
  // corpora=drive&driveId scopes to one drive.
  const driveId = query.get('driveId')
  if (driveId !== null) {
    items = items.filter((item) => item.driveId === driveId)
  } else if (query.get('includeItemsFromAllDrives') !== 'true') {
    items = items.filter((item) => item.driveId === undefined)
  }
  if (q !== null && q.trim() !== '') {
    // Matching sits inside the guard too: an unknown field surfaces from
    // matchQuery, and the live API answers a query it cannot interpret
    // with 400 invalid-query, never a 500.
    try {
      const clauses = parseDriveQuery(q)
      items = items.filter((item) => matchQuery(st, item, clauses))
    } catch (err) {
      return googleError(400, err instanceof Error ? err.message : String(err), 'INVALID_ARGUMENT')
    }
  } else {
    items = items.filter((item) => !item.trashed)
  }
  const order = orderOf(query.get('orderBy'))
  if (order === null) {
    return driveError(400, 'Invalid Value', 'invalid', 'orderBy')
  }
  items.sort(order)
  // Drive caps a page at pageSize (default 100) and hands back a token when
  // more remain. Backends that ignore it silently see a truncated listing.
  const rawSize = query.get('pageSize')
  const parsedSize = rawSize === null ? DEFAULT_PAGE_SIZE : Number.parseInt(rawSize, 10)
  const pageSize =
    Number.isNaN(parsedSize) || parsedSize < 1
      ? DEFAULT_PAGE_SIZE
      : Math.min(parsedSize, MAX_PAGE_SIZE)
  const rawToken = query.get('pageToken')
  const parsedStart = rawToken === null ? 0 : Number.parseInt(rawToken, 10)
  if (rawToken !== null && (Number.isNaN(parsedStart) || parsedStart < 0)) {
    return googleError(400, `Invalid page token: ${rawToken}`, 'INVALID_ARGUMENT')
  }
  const start = rawToken === null ? 0 : parsedStart
  const page = items.slice(start, start + pageSize)
  // The envelope in the order live Drive writes it.
  const body: JsonObj = {
    files: page.map((item) => listedFile(st, item)) as JsonValue[],
    kind: 'drive#fileList',
  }
  if (start + pageSize < items.length) {
    body.nextPageToken = String(start + pageSize)
  }
  body.incompleteSearch = false
  return driveReply(query, body, FILE_LIST, DEFAULTS.fileList)
}

const PDF = 'application/pdf'

export function exportFile(st: GwsState, item: DriveItem, mimeType: string): Reply {
  if (item.mimeType === DOC_MIME && ['text/plain', 'text/markdown', PDF].includes(mimeType)) {
    const doc = st.docs.get(item.id)
    const text = doc === undefined ? '' : docPlainText(doc)
    // An export is of the document, not of one tab, so every tab's text
    // is in it; a single-tab doc renders exactly as it always did.
    return {
      status: 200,
      body: mimeType === PDF ? pdfOf(text) : Buffer.from(text),
      headers: { 'Content-Type': mimeType },
    }
  }
  if (item.mimeType === SHEET_MIME && mimeType === 'text/csv') {
    const sheet = st.sheets.get(item.id)
    const tab = sheet?.tabs[0]
    return {
      status: 200,
      body: Buffer.from(tab === undefined ? '' : tabToCsv(tab, sheet?.tabs)),
      headers: { 'Content-Type': 'text/csv' },
    }
  }
  return googleError(
    400,
    `Export of ${item.mimeType} to ${mimeType} is not supported.`,
    'INVALID_ARGUMENT',
  )
}
