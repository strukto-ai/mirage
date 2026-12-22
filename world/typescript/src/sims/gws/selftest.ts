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

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import type { ChildProcessByStdio } from 'node:child_process'
import type { Readable } from 'node:stream'
import { ANNOUNCE_RE } from '../../engine/announce.ts'
import { start } from '../../engine/serve.ts'
import { count, select } from '../../engine/sql.ts'
import { DEFAULT_RUN, DEFAULT_TENANT } from '../../engine/tenant.ts'
import type { JsonValue } from '../../engine/types.ts'
import { gwsSim, gwsRoutes } from './sim.ts'
import { cachedState, dropState, flushedRows, withState } from './store/cache.ts'
import { loadState } from './store/load.ts'
import { TABLES, buildRows, saveState } from './store/save.ts'

import { ROOT_ID } from './drive/parents.ts'
import { asStr } from './wire/json.ts'
import { parseDriveQuery, matchQuery } from './drive/query.ts'
import { createDriveItem } from './drive/item.ts'
import { FOLDER_MIME, SLIDE_MIME } from './wire/mime.ts'
import { pdfOf, pdfText } from './drive/pdf.ts'
import { matchesQ } from './calendar/event.ts'
import { gmailQuery } from './gmail/query.ts'
import type { CalendarEvent } from './store/types.ts'
import { SYSTEM_LABELS } from './store/constants.ts'
import { GwsState } from './store/state.ts'
import { newTab, rangeValues, wholeTab, writeValues } from './sheets/grid.ts'
import { gridData } from './sheets/spreadsheet.ts'
import { sheetsBatchUpdate } from './sheets/batch.ts'
import { CELL_DATA, CELL_FORMAT, canonical } from './sheets/fields.ts'
import { badField, parseMask } from './sheets/mask.ts'
import { formatNumber } from './sheets/number.ts'
import { formatEventTime, slotMs } from './calendar/zone.ts'
import { PACKAGE, TSX, fixtures, serveArgv } from '../../paths.ts'

const FIXTURES = fixtures()

// The corpus exercises the SURFACES of this sim heavily -- seven vendor APIs
// across the gdrive, gdocs, gsheets, gslides, gmail and gcal targets -- so this
// battery deliberately does not re-test them. What it holds is everything the
// corpus cannot see, which is the whole of what moving gws onto the engine's store
// bought: state that survives between requests because it is in SQLite rather
// than in a Map, a /reset scoped to the tenants it names, a fresh run served by
// copying an already-seeded template, and mint counters that survive that copy.
//
// The last one is the subtle one and the reason sims/gws/schema.sql carries
// a Counter table at all. A template copy hands a new run rows that were minted
// during the seed; a counter living in memory would restart at zero there and
// hand out an id the copied rows already use.

const EPOCH = '2026-02-01T00:00:00Z'
const OTHER_EPOCH = '2031-07-04T00:00:00Z'

let checks = 0

function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  const line = `  ${ok ? 'ok  ' : 'FAIL'} ${String(checks).padStart(2, '0')} ${name}`
  process.stdout.write(detail === '' ? `${line}\n` : `${line}  [${detail}]\n`)
  if (!ok) throw new Error(`gws selftest failed: ${name} ${detail}`)
}

function eq(name: string, got: JsonValue, want: JsonValue): void {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  check(name, a === b, a === b ? a : `got ${a} want ${b}`)
}

interface Sim {
  child: ChildProcessByStdio<null, Readable, Readable>
  endpoint: string
  stderr: () => string
}

async function launch(): Promise<Sim> {
  const child = spawn(TSX, serveArgv('gws', '--port', '0'), {
    cwd: PACKAGE,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env },
  })
  let err = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (d: string) => {
    err += d
  })
  const first = await new Promise<string>((ok, bad) => {
    let out = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => {
      out += d
      const nl = out.indexOf('\n')
      if (nl !== -1) ok(out.slice(0, nl))
    })
    child.on('exit', (code) => {
      bad(new Error(`sim exited ${String(code)} before announcing\n${err}`))
    })
  })
  check('announce line matches ANNOUNCE_RE', ANNOUNCE_RE.test(first), first)
  return { child, endpoint: first.split('=').slice(1).join('='), stderr: () => err }
}

type Obj = Record<string, JsonValue>

function obj(value: JsonValue | undefined): Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Obj) : {}
}

function arr(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? value : []
}

function field(rows: JsonValue | undefined, name: string): string[] {
  return arr(rows).map((row) => String(obj(row)[name] ?? ''))
}

/** Each listed event's rendered `start.dateTime`, the zone check's subject. */
function startsOf(body: JsonValue): string[] {
  return arr(obj(body).items).map((row) => String(obj(obj(row).start)?.dateTime ?? ''))
}

async function api(
  url: string,
  tenant: string,
  init: RequestInit = {},
): Promise<{ status: number; body: JsonValue }> {
  const r = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      'x-simworld-tenant': tenant,
      Authorization: 'Bearer gws-integ-token',
      ...(init.headers ?? {}),
    },
  })
  const text = await r.text()
  let body: JsonValue = text
  try {
    body = JSON.parse(text) as JsonValue
  } catch {
    body = text
  }
  return { status: r.status, body }
}

const post = (url: string, tenant: string, body: JsonValue): ReturnType<typeof api> =>
  api(url, tenant, { method: 'POST', body: JSON.stringify(body) })

async function reset(base: string, body: JsonValue): Promise<number> {
  const r = await fetch(`${base}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return r.status
}

// Each file's name, oldest first: Drive lists the newest first unless asked.
async function fileNames(base: string, tenant: string): Promise<string[]> {
  const got = await api(`${base}/drive/v3/files?orderBy=createdTime`, tenant)
  return field(obj(got.body).files, 'name')
}

const FORMS: JsonValue = [
  {
    title: 'Recall Survey',
    items: [{ itemId: 'serial', title: 'Serial' }],
    responses: [{ responseId: 'resp1', answers: {} }],
  },
]

// One text as a message, an event and a file, and which of the three real Google
// finds by each search: m, e and f, or a dot where it finds nothing.
function searchesAsGoogle(): void {
  const text =
    'Rent $1,250.00 then $1,475 and $45.00 for unit 18A, e-sign by 6/30, call 555-123-4567, gates'
  const st = new GwsState(Date.parse(EPOCH))
  const file = createDriveItem(st, 'a.txt', 'text/plain', [])
  file.content = Buffer.from(text)
  const event = { summary: text } as CalendarEvent
  const message = {
    id: 'm1',
    threadId: 'm1',
    labelIds: ['INBOX'],
    internalDate: 0,
    headers: [],
    bodyText: text,
    attachments: [],
  }
  const finds: Record<string, string> = {
    '1,250.00': 'mf',
    '1250.00': 'mf',
    '$1,250.00': '.f',
    '1,250': '..',
    '1250': '..',
    '$1,475': '.f',
    $1475: 'mf',
    '1475': 'mf',
    '475': '..',
    '45.00': 'mf',
    '45': '..',
    '18A': 'mef',
    '8A': '...',
    gates: 'mef',
    gate: '..f',
    '"gate"': '...',
    gat: '...',
    ates: '...',
    'gates unit': 'mef',
    'e-sign': 'mef',
    sign: 'mef',
    esign: '..f',
    '30': 'mef',
    '5551234567': '..f',
  }
  for (const [q, want] of Object.entries(finds)) {
    const mail = gmailQuery(st, q)(message) ? 'm' : '.'
    const cal = matchesQ(event, q) ? 'e' : '.'
    const drive = matchQuery(st, file, parseDriveQuery(`fullText contains '${q}'`)) ? 'f' : '.'
    eq(`Google finds by ${q}`, want.length === 2 ? mail + drive : mail + cal + drive, want)
  }
}

function compatibilityDirect(): void {
  const st = new GwsState(Date.parse(EPOCH))
  const mime = 'application/vnd.google-apps.spreadsheet'
  const file = createDriveItem(st, "GDP2022 report and O'Brien", mime, [])
  let tab = newTab(0, 'Sheet1')
  tab.cells.set('0,0', 'a long headline for sizing')
  st.sheets.set(file.id, { title: file.name, tabs: [tab], nextSheetId: 1 })
  for (const [q, want] of [
    [`mimeType = '${mime}' and (name contains 'GDP2022' or fullText contains 'missing')`, true],
    ["name = 'absent' or name contains 'GDP2022' and trashed = false", true],
    ["(name = 'absent' or name contains 'GDP2022') and trashed = true", false],
    ["not (trashed = true or name = 'absent')", true],
    ["'root' in parents", true],
    ["not ('missing' in parents) and ('root' in parents or name = 'absent')", true],
    ["name contains 'O\\'Brien' and name contains ' and '", true],
    ["fullText contains 'headlines'", true],
    ["fullText contains 'eadline'", false],
    ["fullText contains 'headl'", false],
    ["name contains 'rep GDP'", true],
    ["name contains 'eport'", false],
    ["name contains '2022'", false],
    ['fullText contains \'"headlines"\'', false],
    ["not fullText contains 'headlines'", false],
    ['sharedWithMe', false],
    ["not sharedWithMe and name contains 'GDP2022'", true],
    ['sharedWithMe = false', true],
  ] as const)
    eq(`direct Drive: ${q}`, matchQuery(st, file, parseDriveQuery(q)), want)
  for (const q of [
    "name = 'x' or",
    "(name = 'x'",
    "name = 'x')",
    "name = 'x' or unknown = 'y'",
    "name = 'unterminated",
    '()',
    "trashed = 'true'",
    "parents in 'root'",
    "name = 'absent' and parents in 'root'",
    "not (parents in 'root')",
    "'root' in 'parents'",
    "'root' in name",
  ]) {
    let refused = false
    try {
      parseDriveQuery(q)
    } catch (err) {
      refused = err instanceof Error
    }
    check(`direct Drive rejects ${q}`, refused)
  }
  const resize = (dimensions: Obj) =>
    sheetsBatchUpdate(st, file.id, [{ autoResizeDimensions: { dimensions } }])
  eq(
    'direct Sheets accepts column resize',
    resize({ sheetId: 0, dimension: 'COLUMNS', startIndex: 0, endIndex: 8 }).status,
    200,
  )
  tab = st.sheets.get(file.id)!.tabs[0]!
  check('direct Sheets sizes content', Number(tab.columnMeta['0']?.pixelSize) > 100)
  eq(
    'direct Sheets leaves cells unchanged',
    tab.cells.get('0,0') ?? '',
    'a long headline for sizing',
  )
  eq('direct Sheets accepts row resize', resize({ dimension: 'ROWS' }).status, 200)
  tab = st.sheets.get(file.id)!.tabs[0]!
  for (const dimensions of [
    { sheetId: 9, dimension: 'COLUMNS' },
    { dimension: 'INVALID' },
    { dimension: 'COLUMNS', startIndex: -1 },
    { dimension: 'COLUMNS', endIndex: 27 },
    { dimension: 'COLUMNS', startIndex: 8, endIndex: 3 },
    { dimension: 'COLUMNS', startIndex: 0.5 },
  ]) {
    eq('direct Sheets rejects invalid dimension range', resize(dimensions).status, 400)
  }
  const whole = gridData({ tab, startRow: 0, startCol: 0, endRow: null, endCol: null })
  check('direct Sheets exposes pixel metadata', arr(whole.columnMetadata).length === 26)
  for (const failure of [
    { unsupported: {} },
    { constructor: {} },
    { autoResizeDimensions: { dimensions: { sheetId: 99, dimension: 'ROWS' } } },
  ]) {
    const before = structuredClone(st.sheets.get(file.id))
    const modified = file.modifiedTime
    const ticks = st.ticks
    const failed = sheetsBatchUpdate(st, file.id, [
      { updateSpreadsheetProperties: { properties: { title: 'must not persist' } } },
      { addSheet: { properties: { title: 'must not exist' } } },
      { deleteDimension: { range: { sheetId: 0, dimension: 'COLUMNS', endIndex: 1 } } },
      { autoResizeDimensions: { dimensions: { sheetId: 0, dimension: 'COLUMNS' } } },
      failure,
    ])
    eq('direct Sheets rejects entire mixed batch', failed.status, 400)
    check(
      'direct Sheets preserves all state on failure',
      isDeepStrictEqual(st.sheets.get(file.id), before),
    )
    eq(
      'direct Sheets preserves Drive metadata and clock',
      [file.name, file.modifiedTime, st.ticks],
      [before!.title, modified, ticks],
    )
  }
  const added = sheetsBatchUpdate(st, file.id, [
    { addSheet: { properties: { title: 'New tab' } } },
    {
      updateCells: {
        start: { sheetId: 1 },
        rows: [{ values: [{ userEnteredValue: { stringValue: 'new value' } }] }],
        fields: 'userEnteredValue',
      },
    },
    { autoResizeDimensions: { dimensions: { sheetId: 1, dimension: 'COLUMNS', endIndex: 1 } } },
  ])
  eq('direct Sheets commits dependent requests together', added.status, 200)
  eq(
    'direct Sheets reuses uncommitted sheet id and writes cells',
    st.sheets.get(file.id)!.tabs[1]!.cells.get('0,0') ?? '',
    'new value',
  )
  // Every row is what the live API answered on 2026-09-15: the offset is
  // the CALENDAR's, never the slot's, an already-offset value is re-rendered
  // rather than echoed, fractional seconds are dropped, and a slot with no
  // timeZone of its own is given the calendar's.
  for (const [calendarTz, slot, expected] of [
    // The issue's own payload: -12:00 in the slot, +08:00 on the wire.
    [
      'Asia/Hong_Kong',
      { timeZone: 'Etc/GMT+12', dateTime: '2026-09-25T20:59:00' },
      { timeZone: 'Etc/GMT+12', dateTime: '2026-09-26T16:59:00+08:00' },
    ],
    [
      'America/Los_Angeles',
      { timeZone: 'Etc/GMT+12', dateTime: '2026-09-25T20:59:00' },
      { timeZone: 'Etc/GMT+12', dateTime: '2026-09-26T01:59:00-07:00' },
    ],
    // DST is the calendar's, since the calendar is what renders.
    [
      'America/Los_Angeles',
      { timeZone: 'America/Los_Angeles', dateTime: '2026-01-01T10:00:00' },
      { timeZone: 'America/Los_Angeles', dateTime: '2026-01-01T10:00:00-08:00' },
    ],
    // An offset-bearing value is normalized too, not echoed.
    [
      'America/Los_Angeles',
      { timeZone: 'Etc/GMT+12', dateTime: '2026-09-26T08:59:00Z' },
      { timeZone: 'Etc/GMT+12', dateTime: '2026-09-26T01:59:00-07:00' },
    ],
    // No timeZone in the request: the calendar's fills it in.
    [
      'America/Los_Angeles',
      { dateTime: '2026-09-25T20:59:00+09:00' },
      // Key order is the spread's: a slot that named no zone gains one last.
      { dateTime: '2026-09-25T04:59:00-07:00', timeZone: 'America/Los_Angeles' },
    ],
    // Fractional seconds are dropped, and a half-hour zone still renders.
    [
      'Asia/Kolkata',
      { timeZone: 'Asia/Kolkata', dateTime: '2026-07-01T10:00:00.123' },
      { timeZone: 'Asia/Kolkata', dateTime: '2026-07-01T10:00:00+05:30' },
    ],
    // A zone whose historical offset carries SECONDS still renders a
    // valid RFC3339 offset. Europe/Paris ran at +00:09:21 until 1911,
    // which Intl reports as 9.35 minutes, and the raw value rendered
    // `+00:9.35` -- not a timestamp, and unparseable by every client.
    [
      'Europe/Paris',
      { timeZone: 'Europe/Paris', dateTime: '1900-01-01T00:00:00Z' },
      { timeZone: 'Europe/Paris', dateTime: '1900-01-01T00:09:00+00:09' },
    ],
  ] as const) {
    const result = formatEventTime(slot, calendarTz)
    eq('direct Calendar renders in the calendar zone', { ...result }, { ...expected })
    // To the SECOND, not the millisecond: Google drops the fraction, so a
    // rendering that kept it would be the divergence. Everything above the
    // fraction must survive, which is what a re-render could get wrong.
    eq(
      'direct Calendar preserves the instant to the second',
      Math.floor((slotMs(result, calendarTz) ?? 0) / 1000),
      Math.floor((slotMs(slot, calendarTz) ?? 0) / 1000),
    )
  }
  eq(
    'direct Calendar leaves all-day values alone',
    { ...formatEventTime({ date: '2026-07-01' }, 'Asia/Hong_Kong') },
    { date: '2026-07-01' },
  )
}

// The Sheets pieces every format request leans on, each pinned to what the
// live API answered on 2026-09-21.
function sheetsFormatsDirect(): void {
  eq(
    'direct Sheets mask distributes a parenthesized list',
    parseMask('userEnteredFormat(backgroundColor,textFormat.italic),note').map((p) => [...p]),
    [
      ['userEnteredFormat', 'backgroundColor'],
      ['userEnteredFormat', 'textFormat', 'italic'],
      ['note'],
    ],
  )
  eq(
    'direct Sheets mask names the first bad segment in snake_case',
    badField(parseMask('userEnteredFormat.textFormatX.bold'), CELL_DATA),
    'userEnteredFormat.text_format_x',
  )
  eq('direct Sheets mask accepts a whole message', badField(parseMask('*'), CELL_DATA), null)
  for (const [value, format, want] of [
    [0.685, { type: 'PERCENT', pattern: '0.0%' }, '68.5%'],
    [0.62, { type: 'PERCENT', pattern: '0.0%' }, '62.0%'],
    [0.62, { type: 'PERCENT' }, '62%'],
    [1234.5, { type: 'NUMBER', pattern: '#,##0.00' }, '1,234.50'],
    [-5, { type: 'CURRENCY' }, '-$5.00'],
    [12345, { type: 'SCIENTIFIC', pattern: '0.00E+00' }, '1.23E+04'],
    [1.005, { type: 'NUMBER', pattern: '0.00' }, '1.01'],
    [-3, { type: 'NUMBER', pattern: '0;(0)' }, '(3)'],
  ] as const) {
    eq(`direct Sheets formats ${String(value)} as ${want}`, formatNumber(value, format), want)
  }
  eq(
    'direct Sheets shows a NUMBER with no pattern plain',
    formatNumber(1234.5, { type: 'NUMBER' }),
    null,
  )
  eq('direct Sheets leaves dates unmodeled', formatNumber(1, { type: 'DATE' }), null)
  eq(
    'direct Sheets quantizes a color and mirrors its style',
    canonical({ backgroundColor: { red: 1, green: 0.9, blue: 0 } }, CELL_FORMAT),
    {
      backgroundColor: { red: 1, green: 0.8980392 },
      backgroundColorStyle: { rgbColor: { red: 1, green: 0.8980392 } },
    },
  )
}

async function compatibilityHttp(at: string): Promise<void> {
  const base = `${at}/_run/compat1077`
  check('compatibility world seeds', (await reset(base, { tenants: ['t1'], epoch: EPOCH })) === 200)
  const sheet = await post(`${base}/v4/spreadsheets`, 't1', {
    properties: { title: 'GDP2022 report' },
  })
  check('HTTP creates spreadsheet', sheet.status === 200)
  const id = String(obj(sheet.body).spreadsheetId)
  const q =
    "mimeType = 'application/vnd.google-apps.spreadsheet' and (name contains 'GDP2022' or fullText contains 'GDP2022')"
  const found = await api(`${base}/drive/v3/files?${new URLSearchParams({ q })}`, 't1')
  check('HTTP Drive accepts grouped query', found.status === 200)
  eq('HTTP Drive returns matching spreadsheet', field(obj(found.body).files, 'id'), [id])
  const invalid = await api(
    `${base}/drive/v3/files?${new URLSearchParams({ q: "name='x' or invalid='y'" })}`,
    't1',
  )
  eq('HTTP Drive validates every branch', invalid.status, 400)
  for (const q of ["parents in 'root'", "name = 'absent' and (parents in 'root')"]) {
    const reversed = await api(`${base}/drive/v3/files?${new URLSearchParams({ q })}`, 't1')
    eq('HTTP Drive rejects reversed membership', reversed.status, 400)
  }
  const member = await api(
    `${base}/drive/v3/files?${new URLSearchParams({ q: "'root' in parents" })}`,
    't1',
  )
  eq('HTTP Drive accepts value-first membership', field(obj(member.body).files, 'id'), [id])
  // A pinned presentationId is the deck's id, a taken one is refused rather
  // than replacing the file, and a minted id steps over a pinned one.
  const presentations = `${base}/v1/presentations`
  const pinned = await post(presentations, 't1', { title: 'Split', presentationId: 'ab__cd' })
  eq('HTTP Slides takes a pinned presentationId', obj(pinned.body).presentationId ?? null, 'ab__cd')
  const again = await post(presentations, 't1', { title: 'Other', presentationId: 'ab__cd' })
  eq('HTTP Slides refuses a taken presentationId', again.status, 409)
  eq(
    'HTTP Slides keeps the first deck',
    obj((await api(`${presentations}/ab__cd`, 't1')).body).title ?? null,
    'Split',
  )
  const ahead = await post(presentations, 't1', {
    title: 'Ahead',
    presentationId: 'pres0000000000000000000000000000000000000002',
  })
  check('HTTP Slides pins an id the mint would reach', ahead.status === 200)
  const minted = [
    obj((await post(presentations, 't1', { title: 'M1' })).body).presentationId ?? null,
    obj((await post(presentations, 't1', { title: 'M2' })).body).presentationId ?? null,
  ]
  eq('HTTP Slides mints past a pinned id', minted, [
    'pres0000000000000000000000000000000000000001',
    'pres0000000000000000000000000000000000000003',
  ])
  const fifth = 'pres0000000000000000000000000000000000000005'
  const pinnedFifth = await post(presentations, 't1', { title: 'Fifth', presentationId: fifth })
  check('HTTP Slides pins the id a Drive create would reach', pinnedFifth.status === 200)
  const viaDrive = []
  for (const name of ['D1', 'D2']) {
    const made = await post(`${base}/drive/v3/files`, 't1', { name, mimeType: SLIDE_MIME })
    viaDrive.push(obj(made.body).id ?? null)
  }
  eq('HTTP Drive mints a presentation past a pinned id', viaDrive, [
    'pres0000000000000000000000000000000000000004',
    'pres0000000000000000000000000000000000000006',
  ])
  eq(
    'HTTP Drive keeps the pinned deck',
    obj((await api(`${presentations}/${fifth}`, 't1')).body).title ?? null,
    'Fifth',
  )
  const written = await api(
    `${base}/v4/spreadsheets/${id}/values/Sheet1!A1?valueInputOption=USER_ENTERED`,
    't1',
    {
      method: 'PUT',
      body: JSON.stringify({ values: [['a long headline for sizing', 'untouched']] }),
    },
  )
  eq('HTTP writes cells', written.status, 200)
  const resized = await post(`${base}/v4/spreadsheets/${id}:batchUpdate`, 't1', {
    requests: [
      {
        autoResizeDimensions: {
          dimensions: { sheetId: 0, dimension: 'COLUMNS', startIndex: 0, endIndex: 1 },
        },
      },
    ],
  })
  eq('HTTP Sheets accepts resize and replies', obj(resized.body).replies ?? null, [{}])
  const read = await api(`${base}/v4/spreadsheets/${id}?includeGridData=true`, 't1')
  const data = obj(arr(obj(arr(obj(read.body).sheets)[0]).data)[0])
  const metadata = arr(data.columnMetadata)
  check('HTTP Sheets persists resized metadata', Number(obj(metadata[0]).pixelSize) > 100)
  eq('HTTP Sheets leaves the next column alone', obj(metadata[1]).pixelSize ?? null, 100)
  const values = await api(`${base}/v4/spreadsheets/${id}/values/Sheet1!A1:B1`, 't1')
  eq('HTTP Sheets preserves cell contents', obj(values.body).values ?? null, [
    ['a long headline for sizing', 'untouched'],
  ])
  const driveBefore = await api(`${base}/drive/v3/files/${id}`, 't1')
  const failedBatch = await post(`${base}/v4/spreadsheets/${id}:batchUpdate`, 't1', {
    requests: [
      { updateSpreadsheetProperties: { properties: { title: 'must not persist' } } },
      { addSheet: { properties: { title: 'must not exist' } } },
      {
        updateCells: {
          start: { sheetId: 0 },
          rows: [{ values: [{ userEnteredValue: { stringValue: 'short' } }] }],
          fields: 'userEnteredValue',
        },
      },
      { autoResizeDimensions: { dimensions: { sheetId: 0, dimension: 'COLUMNS', endIndex: 1 } } },
      { unsupported: {} },
    ],
  })
  eq('HTTP Sheets rejects a mixed batch', failedBatch.status, 400)
  eq(
    'HTTP Sheets does not persist failed batch changes',
    (await api(`${base}/v4/spreadsheets/${id}?includeGridData=true`, 't1')).body,
    read.body,
  )
  eq(
    'HTTP Sheets preserves linked Drive metadata on failure',
    (await api(`${base}/drive/v3/files/${id}`, 't1')).body,
    driveBefore.body,
  )
  const events = `${base}/calendar/v3/calendars/primary/events`
  const body = {
    summary: 'Deadline reminder',
    start: { dateTime: '2026-09-25T20:59:00', timeZone: 'Etc/GMT+12' },
    end: { dateTime: '2026-09-25T21:59:00', timeZone: 'Etc/GMT+12' },
  }
  const created = await post(events, 't1', body)
  const eventId = String(obj(created.body).id)
  // The seeded calendar is Asia/Hong_Kong, and the live API renders in the
  // CALENDAR's zone: 20:59 at UTC-12 is 08:59Z, which is 16:59 at +08:00.
  // The slot's own Etc/GMT+12 rides along as the event's declared zone.
  const expected = { dateTime: '2026-09-26T16:59:00+08:00', timeZone: 'Etc/GMT+12' }
  eq('HTTP Calendar insert returns an offset', obj(created.body).start ?? null, expected)
  const fetched = await api(`${events}/${eventId}`, 't1')
  eq('HTTP Calendar get returns the same offset', obj(fetched.body).start ?? null, expected)
  const listed = await api(
    `${events}?timeMin=2026-09-26T08:58:00Z&timeMax=2026-09-26T09:00:00Z`,
    't1',
  )
  eq(
    'HTTP Calendar list filters and returns the same instant',
    obj(arr(obj(listed.body).items)[0]).start ?? null,
    expected,
  )
  for (const method of ['PUT', 'PATCH']) {
    const updated = await api(`${events}/${eventId}`, 't1', { method, body: JSON.stringify(body) })
    eq(`HTTP Calendar ${method} returns an offset`, obj(updated.body).start ?? null, expected)
  }
  const tagged = async (extendedProperties: JsonValue): Promise<JsonValue> =>
    obj(
      (
        await api(`${events}/${eventId}`, 't1', {
          method: 'PATCH',
          body: JSON.stringify({ extendedProperties }),
        })
      ).body,
    ).extendedProperties ?? null
  await tagged({ private: { a: '1', b: '2' }, shared: { s: '1' } })
  eq(
    'HTTP Calendar PATCH keeps the properties it does not name and drops a null one',
    await tagged({ private: { a: '3', b: null } }),
    { private: { a: '3' }, shared: { s: '1' } },
  )
  eq(
    'HTTP Calendar PATCH drops a null property of a field the event did not have',
    obj(
      (
        await api(`${events}/${eventId}`, 't1', {
          method: 'PATCH',
          body: JSON.stringify({ source: { title: 'T', url: null } }),
        })
      ).body,
    ).source ?? null,
    { title: 'T' },
  )
  for (const method of ['PUT', 'PATCH']) {
    for (const status of ['tentative', 'cancelled']) {
      const updated = await api(`${events}/${eventId}`, 't1', {
        method,
        body: JSON.stringify(method === 'PUT' ? { ...body, status } : { status }),
      })
      eq(`HTTP Calendar ${method} accepts ${status}`, updated.status, 200)
      eq(
        `HTTP Calendar ${method} returns supplied status`,
        obj(updated.body).status ?? null,
        status,
      )
      const fetched = await api(`${events}/${eventId}`, 't1')
      eq(
        `HTTP Calendar ${method} persists supplied status`,
        obj(fetched.body).status ?? null,
        status,
      )
      const visible = await api(events, 't1')
      eq(
        'HTTP Calendar list respects cancellation',
        field(obj(visible.body).items, 'id'),
        status === 'cancelled' ? [] : [eventId],
      )
      const deleted = await api(`${events}?showDeleted=true`, 't1')
      eq(
        'HTTP Calendar showDeleted includes current status',
        field(obj(deleted.body).items, 'status'),
        [status],
      )
      const freeBusy = await post(`${base}/calendar/v3/freeBusy`, 't1', {
        timeMin: '2026-09-26T00:00:00Z',
        timeMax: '2026-09-27T00:00:00Z',
        items: [{ id: 'primary' }],
      })
      eq(
        'HTTP Calendar freeBusy respects cancellation',
        arr(obj(obj(obj(freeBusy.body).calendars).primary).busy).length,
        status === 'cancelled' ? 0 : 1,
      )
    }
    const before = (await api(`${events}/${eventId}`, 't1')).body
    for (const status of ['invalid', 7]) {
      const invalid = await api(`${events}/${eventId}`, 't1', {
        method,
        body: JSON.stringify({ ...body, status }),
      })
      eq(`HTTP Calendar ${method} rejects invalid status`, invalid.status, 400)
      eq(
        'HTTP Calendar invalid status preserves the event',
        (await api(`${events}/${eventId}`, 't1')).body,
        before,
      )
    }
    const omitted = await api(`${events}/${eventId}`, 't1', { method, body: JSON.stringify(body) })
    eq(
      `HTTP Calendar ${method} handles omitted status`,
      obj(omitted.body).status ?? null,
      method === 'PUT' ? 'confirmed' : 'cancelled',
    )
  }
  // Every wording below was read off the live API on 2026-09-15, because
  // each one is a distinct message and guessing them makes the sim teach
  // a caller to handle an error Google never sends.
  for (const [label, start, end, message] of [
    [
      'a dateTime with neither offset nor zone',
      { dateTime: '2026-09-25T20:59:00' },
      { dateTime: '2026-09-25T21:59:00' },
      'Missing time zone definition for start time.',
    ],
    [
      'an unreadable dateTime',
      { dateTime: 'not-a-time', timeZone: 'UTC' },
      { dateTime: '2026-09-25T21:59:00Z' },
      'Bad Request',
    ],
    [
      'a date the calendar does not have',
      { dateTime: '2026-02-30T20:59:00Z' },
      { dateTime: '2026-02-30T21:59:00Z' },
      'Bad Request',
    ],
    [
      'an end before its start',
      { dateTime: '2026-09-25T21:59:00Z' },
      { dateTime: '2026-09-25T20:59:00Z' },
      'The specified time range is empty.',
    ],
    [
      'an all-day end before its start',
      { date: '2026-09-26' },
      { date: '2026-09-25' },
      'The specified time range is empty.',
    ],
  ] as const) {
    const refused = await post(events, 't1', { summary: label, start, end })
    eq(`HTTP Calendar refuses ${label}`, refused.status, 400)
    eq(
      `HTTP Calendar names why it refused ${label}`,
      obj(obj(refused.body).error).message ?? null,
      message,
    )
  }
  // Equal ends are accepted, timed and all-day alike: the rule is `<`.
  for (const [label, slot] of [
    ['timed', { dateTime: '2026-09-25T10:00:00Z' }],
    ['all-day', { date: '2026-09-25' }],
  ] as const) {
    const flat = await post(events, 't1', {
      summary: `zero length ${label}`,
      start: slot,
      end: slot,
    })
    eq(`HTTP Calendar accepts a zero-length ${label} event`, flat.status, 200)
  }
  // A request that names no zone is answered with the calendar's.
  const bare = await post(events, 't1', {
    summary: 'zoneless request',
    start: { dateTime: '2026-09-25T20:59:00+09:00' },
    end: { dateTime: '2026-09-25T21:59:00+09:00' },
  })
  eq('HTTP Calendar fills timeZone from the calendar', obj(bare.body).start ?? null, {
    dateTime: '2026-09-25T19:59:00+08:00',
    timeZone: 'Asia/Hong_Kong',
  })
  // events.list renders in the zone its `timeZone` parameter asks for,
  // which is also the zone it reports. Rendering in the calendar's while
  // reporting the asked-for one hands a caller times it cannot group by
  // the local date it was told to read them in.
  const inUtc = await api(`${events}?timeZone=UTC&q=zoneless request`, 't1')
  eq(
    'HTTP Calendar list reports the zone it was asked for',
    obj(inUtc.body).timeZone ?? null,
    'UTC',
  )
  eq('HTTP Calendar list renders its items in that zone', startsOf(inUtc.body), [
    '2026-09-25T11:59:00+00:00',
  ])
  const perCal = await api(`${events}?q=zoneless request`, 't1')
  eq('and falls back to the calendar zone when none was asked for', startsOf(perCal.body), [
    '2026-09-25T19:59:00+08:00',
  ])
  // Rendering in a zone means handing it to Intl, which throws for one
  // it cannot resolve; the request is refused rather than crashing the read.
  const badZone = await api(`${events}?timeZone=Not/AZone`, 't1')
  eq('HTTP Calendar list refuses a zone it cannot resolve', badZone.status, 400)
}

// spreadsheets.get narrows to `ranges` the way the live API does: a small
// read of a big sheet stays small, an offset range says where it starts,
// each range gets its own GridData, and only the tabs asked for come back.
async function gridRangesHttp(at: string): Promise<void> {
  const base = `${at}/_run/ranges1151`
  check('ranges world seeds', (await reset(base, { tenants: ['t1'], epoch: EPOCH })) === 200)
  const made = await post(`${base}/v4/spreadsheets`, 't1', { properties: { title: 'Games' } })
  const id = String(obj(made.body).spreadsheetId)
  const games = Array.from({ length: 1313 }, (_, r) =>
    Array.from({ length: 8 }, (_, c) => `r${String(r + 1)}c${String(c + 1)}`),
  )
  const filled = await api(
    `${base}/v4/spreadsheets/${id}/values/Sheet1!A1?valueInputOption=USER_ENTERED`,
    't1',
    {
      method: 'PUT',
      body: JSON.stringify({ values: games }),
    },
  )
  eq('ranges: fills 1313 rows', filled.status, 200)
  const second = await post(`${base}/v4/spreadsheets/${id}:batchUpdate`, 't1', {
    requests: [{ addSheet: { properties: { title: 'Notes' } } }],
  })
  eq('ranges: adds a second tab', second.status, 200)
  await api(`${base}/v4/spreadsheets/${id}/values/Notes!A1?valueInputOption=USER_ENTERED`, 't1', {
    method: 'PUT',
    body: JSON.stringify({ values: [['note']] }),
  })
  const word = await api(`${base}/v4/spreadsheets/${id}/values/Notes`, 't1')
  eq('ranges: a lone word names a tab', obj(word.body).range ?? null, 'Notes!A1:Z1000')
  const unknown = await api(`${base}/v4/spreadsheets/${id}/values/August`, 't1')
  eq('ranges: a lone word no tab holds is refused', unknown.status, 400)
  const columns = await api(`${base}/v4/spreadsheets/${id}/values/A:B`, 't1')
  eq('ranges: a column span is still cells', columns.status, 200)
  const get = (query: string): ReturnType<typeof api> =>
    api(`${base}/v4/spreadsheets/${id}?${query}`, 't1')
  const sheetsOf = (body: JsonValue): Obj[] => arr(obj(body).sheets).map(obj)
  const formatted = (grid: Obj): JsonValue[] =>
    arr(grid.rowData).map((row) => field(obj(row).values, 'formattedValue'))

  const all = await get('includeGridData=true')
  eq('ranges: none asked returns every tab', sheetsOf(all.body).length, 2)
  eq(
    'ranges: and the whole grid',
    arr(obj(arr(sheetsOf(all.body)[0]?.data)[0]).rowData).length,
    1313,
  )

  const head = await get(`includeGridData=true&ranges=${encodeURIComponent('Sheet1!A1:H2')}`)
  eq('ranges: A1:H2 names one tab', sheetsOf(head.body).length, 1)
  const headGrid = obj(arr(sheetsOf(head.body)[0]?.data)[0])
  eq('ranges: A1:H2 returns two rows', arr(headGrid.rowData).length, 2)
  eq('ranges: of eight cells', arr(obj(arr(headGrid.rowData)[1]).values).length, 8)
  eq('ranges: with metadata for the range only', arr(headGrid.rowMetadata).length, 2)
  eq('ranges: in both dimensions', arr(headGrid.columnMetadata).length, 8)
  check(
    'ranges: a zero start is omitted',
    !('startRow' in headGrid) && !('startColumn' in headGrid),
  )
  check(
    'ranges: the reply stays small',
    JSON.stringify(head.body).length * 100 < JSON.stringify(all.body).length,
  )

  const offset = await get(`includeGridData=true&ranges=${encodeURIComponent('Sheet1!C5:D6')}`)
  const offsetGrid = obj(arr(sheetsOf(offset.body)[0]?.data)[0])
  eq('ranges: an offset range reports startRow', offsetGrid.startRow ?? null, 4)
  eq('ranges: and startColumn', offsetGrid.startColumn ?? null, 2)
  eq('ranges: and holds exactly its cells', formatted(offsetGrid), [
    ['r5c3', 'r5c4'],
    ['r6c3', 'r6c4'],
  ])

  const many = await get(
    `includeGridData=true&ranges=${encodeURIComponent('Sheet1!A1:B1')}&ranges=${encodeURIComponent('Sheet1!H1313:H1313')}&ranges=${encodeURIComponent('Notes!A1')}`,
  )
  eq(
    'ranges: two tabs named, in tab order',
    sheetsOf(many.body).map((t) => String(obj(t.properties).title)),
    ['Sheet1', 'Notes'],
  )
  const firstTab = arr(sheetsOf(many.body)[0]?.data).map(obj)
  eq('ranges: one GridData per range of a tab', firstTab.length, 2)
  eq('ranges: in request order', firstTab.map(formatted), [[['r1c1', 'r1c2']], [['r1313c8']]])
  eq('ranges: the last row keeps its offset', firstTab[1]?.startRow ?? null, 1312)

  const notes = await get(`includeGridData=true&ranges=Notes`)
  eq(
    'ranges: a bare tab name selects that tab',
    sheetsOf(notes.body).map((t) => String(obj(t.properties).title)),
    ['Notes'],
  )
  eq('ranges: keeping its real index', obj(sheetsOf(notes.body)[0]?.properties).index ?? null, 1)
  eq('ranges: whole', formatted(obj(arr(sheetsOf(notes.body)[0]?.data)[0])), [['note']])

  const beyond = await get(
    `includeGridData=true&ranges=${encodeURIComponent('Sheet1!A2000:B2001')}`,
  )
  eq(
    'ranges: past the data is an empty grid',
    arr(obj(arr(sheetsOf(beyond.body)[0]?.data)[0]).rowData),
    [],
  )

  const bare = await get(`ranges=${encodeURIComponent('Notes!A1')}`)
  eq('ranges: without includeGridData still selects tabs', sheetsOf(bare.body).length, 1)
  check('ranges: and still carries no data', !('data' in (sheetsOf(bare.body)[0] ?? {})))

  const bad = await get(`includeGridData=true&ranges=${encodeURIComponent('Missing!A1')}`)
  eq('ranges: an unknown tab is a 400', bad.status, 400)

  const mask = 'spreadsheetId,sheets(properties(title),data(rowData(values(formattedValue))))'
  const masked = await get(`includeGridData=true&fields=${encodeURIComponent(mask)}`)
  eq(
    'fields: a GET mask keeps only what it names',
    Object.keys(obj(masked.body)).join(','),
    'spreadsheetId,sheets',
  )
  for (const flag of ['', 'includeGridData=false&']) {
    const projected = await get(`${flag}fields=${encodeURIComponent(mask)}`)
    eq('fields: the mask alone selects grid data', projected.body, masked.body)
  }
  const titles = 'sheets(properties(sheetId,title,sheetType))'
  const metadata = await get(`includeGridData=true&fields=${encodeURIComponent(titles)}`)
  eq('fields: tab discovery omits cells and grid properties', obj(sheetsOf(metadata.body)[0]), {
    properties: { sheetId: 0, title: 'Sheet1', sheetType: 'GRID' },
  })
  const maskedGrid = obj(arr(sheetsOf(masked.body)[0]?.data)[0])
  eq(
    'fields: down to the cell',
    JSON.stringify(arr(obj(arr(maskedGrid.rowData)[0]).values)[0]),
    '{"formattedValue":"r1c1"}',
  )
  eq(
    'fields: through a message the sim keeps no tree for',
    JSON.stringify(sheetsOf(masked.body)[0]?.properties),
    '{"title":"Sheet1"}',
  )
  eq(
    'fields: a read mask splits on /',
    parseMask('sheets/properties', true).map((p) => [...p]),
    [['sheets', 'properties']],
  )
  check(
    'fields: a write mask keeps / in the name, so the check refuses it',
    badField(parseMask('userEnteredFormat/textFormat/bold'), CELL_DATA) !== null,
  )
  for (const whole of ['sheets/*', 'sheets(*)', 'sheets/data/rowData/*'])
    eq(
      `fields: ${whole} keeps the message whole`,
      (await get(`includeGridData=true&fields=${encodeURIComponent(whole)}`)).status,
      200,
    )
  eq(
    'fields: sheets/* keeps every sheet field',
    Object.keys(obj((await get(`fields=${encodeURIComponent('sheets/*')}`)).body)).join(','),
    'sheets',
  )
  for (const wrong of [
    'notAField',
    'sheets(propertis)',
    'sheets(data(rowData(values(formattedValu))))',
  ])
    eq(`fields: ${wrong} is a 400`, (await get(`fields=${encodeURIComponent(wrong)}`)).status, 400)
}

async function driveListingHttp(at: string): Promise<void> {
  const base = `${at}/_run/drivelisting`
  const send = (path: string, method: string, body?: JsonValue): ReturnType<typeof api> =>
    api(`${base}${path}`, 't1', {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const create = async (path: string, body: JsonValue): Promise<string> => {
    const result = await send(path, 'POST', body)
    assert.equal(result.status, 200, `create ${path}`)
    const id = asStr(obj(result.body).id)
    assert.ok(id, `id from ${path}`)
    return id
  }
  const files = '/drive/v3/files'
  const under = (parent: string): string => `'${parent}' in parents`
  const list = async (q: string, extra: Record<string, string> = {}) => {
    const query = new URLSearchParams({
      q,
      fields: 'files(id),nextPageToken',
      ...extra,
    })
    const result = await send(`${files}?${query.toString()}`, 'GET')
    assert.equal(result.status, 200, q)
    const body = obj(result.body)
    return { ids: field(body.files, 'id'), token: asStr(body.nextPageToken) }
  }
  const patch = async (id: string, body: JsonValue, query = ''): Promise<void> => {
    const result = await send(`${files}/${id}${query}`, 'PATCH', body)
    assert.equal(result.status, 200, `patch ${id}${query}`)
  }

  assert.equal(await reset(base, { tenants: ['t1'], epoch: EPOCH }), 200)
  const a = await create(files, { name: 'A', mimeType: FOLDER_MIME })
  const b = await create(files, { name: 'B', mimeType: FOLDER_MIME })
  const team = await create('/drive/v3/drives', { name: 'Team' })
  assert.deepEqual(
    await list(under(ROOT_ID), { includeItemsFromAllDrives: 'true' }),
    await list(under('root')),
    'both root spellings exclude the shared drive root',
  )

  const stamp = { modifiedTime: '2026-01-01T00:00:00Z' }
  const first = await create(files, { name: 'same', parents: [a] })
  const second = await create(files, { name: 'same', parents: [a] })
  await patch(first, stamp)
  await patch(second, stamp)
  const bmp = await create(files, { name: '\ue000', parents: [a] })
  const astral = await create(files, { name: '😀', parents: [b] })
  const batched = `(${under(a)} or ${under(b)} or ${under(a)}) and trashed = false`
  const orderBy = 'name'
  assert.deepEqual(
    await list(batched, { orderBy, pageSize: '2' }),
    { ids: [first, second], token: '2' },
    'equally named siblings retain the id tie break',
  )
  assert.deepEqual(
    await list(batched, { orderBy, pageSize: '2', pageToken: '2' }),
    { ids: [bmp, astral], token: undefined },
    'the parent union deduplicates and sorts by Unicode code point',
  )
  assert.deepEqual(
    (await list(`(${under('absent')} or name = 'same') and not (${under(b)})`, { orderBy })).ids,
    [first, second],
  )
  const invalid = new URLSearchParams({ q: `${under('absent')} and unknown = 'value'` })
  assert.equal((await send(`${files}?${invalid.toString()}`, 'GET')).status, 400)
  for (const badOrder of ['toString', '__proto__']) {
    const query = new URLSearchParams({ q: batched, orderBy: badOrder })
    assert.equal((await send(`${files}?${query.toString()}`, 'GET')).status, 400)
  }

  // Retyping a folder that still has a child folder must not bypass cycle checks.
  const outer = await create(files, { name: 'Outer', mimeType: FOLDER_MIME })
  const inner = await create(files, { name: 'Inner', mimeType: FOLDER_MIME, parents: [outer] })
  assert.equal(
    (
      await api(`${base}/upload/drive/v3/files/${outer}?uploadType=media`, 't1', {
        method: 'PATCH',
        body: 'now a blob',
        headers: { 'Content-Type': 'text/plain' },
      })
    ).status,
    200,
  )
  assert.equal((await send(`${files}/${outer}?addParents=${inner}`, 'PATCH', {})).status, 400)
  assert.equal((await send(`${files}/${outer}`, 'DELETE')).status, 204)

  await patch(first, { trashed: true })
  assert.deepEqual((await list(`${under(a)} and trashed = true`)).ids, [first])
  await patch(first, { trashed: false }, `?addParents=${team}`)
  assert.deepEqual((await list(under(team))).ids, [])
  assert.deepEqual((await list(under(team), { corpora: 'drive', driveId: team })).ids, [first])
  assert.deepEqual((await list(`${under(a)} and name = 'same'`)).ids, [second])
  await patch(first, { name: 'renamed' }, `?addParents=${b}`)
  assert.deepEqual(
    (await list("name = 'renamed'")).ids,
    [first],
    'name-only discovery sees a rename',
  )

  const changes = '/drive/v3/changes'
  const start = await send(`${changes}/startPageToken`, 'GET')
  const token = asStr(obj(start.body).startPageToken)
  assert.ok(token)
  assert.equal((await send(`${files}/${b}`, 'DELETE')).status, 204)
  const removed = await send(`${changes}?pageToken=${token}&fields=changes(fileId)`, 'GET')
  assert.deepEqual(field(obj(removed.body).changes, 'fileId'), [b, astral, first])
  assert.deepEqual((await list(under(b))).ids, [])
  assert.deepEqual((await list("name = 'renamed'")).ids, [])
}

async function drivePersistenceHttp(at: string): Promise<void> {
  const base = `${at}/_run/store`
  const files = `${base}/drive/v3/files`
  const runs = `${at}/_world/runs`
  const rows = `${base}/_world/rows/driveFiles`
  const t = 't1'
  assert.equal(await reset(base, { tenants: [t], epoch: EPOCH }), 200)
  const first = String(obj((await post(files, t, { name: 'first' })).body).id)
  const kept = String(obj((await post(files, t, { name: 'kept' })).body).id)
  assert.equal((await api(`${files}/${first}`, t, { method: 'DELETE' })).status, 204)
  const snapshot = await api(`${runs}/store/snapshot`, t)
  assert.equal(snapshot.status, 200)
  assert.equal((await post(`${runs}/restored/load`, t, snapshot.body)).status, 200)
  assert.deepEqual(await fileNames(`${at}/_run/restored`, t), ['kept'])
  const restored = await api(`${at}/_run/restored/_world/rows/driveFiles`, t)
  assert.deepEqual(
    arr(obj(restored.body).rows).map((r) => obj(r).seq),
    [1],
  )

  const next = String(obj((await post(files, t, { name: 'next' })).body).id)
  const reader = { role: 'reader', type: 'user', emailAddress: 'reader@example.com' }
  assert.equal(obj((await post(`${files}/${next}/permissions`, t, reader)).body).id, 'perm0001')
  // Create a sequence gap immediately before cloning, with no intervening rows read.
  assert.equal((await api(`${files}/${kept}`, t, { method: 'DELETE' })).status, 204)
  assert.equal((await post(`${runs}/store/clone`, t, { run: 'copy' })).status, 201)
  for (const table of ['driveFiles', 'driveParents', 'revisions', 'permissions']) {
    const cloned = await api(`${at}/_run/copy/_world/rows/${table}`, t)
    const seqs = arr(obj(cloned.body).rows).map((r) => obj(r).seq)
    assert.deepEqual(
      seqs,
      seqs.map((_, i) => i + 1),
      `clone normalizes ${table} seq`,
    )
  }
  const saved = arr(obj((await api(rows, t)).body).rows).map(obj)
  assert.deepEqual(
    saved.map((r) => [r.id, r.name, r.seq]),
    [[next, 'next', 1]],
  )
  const patch = await api(`${rows}?id=${next}`, t, {
    method: 'PATCH',
    body: JSON.stringify({ name: 'patched' }),
  })
  assert.deepEqual(patch.body, { changed: 1 })
  assert.deepEqual(await fileNames(base, t), ['patched'])
  assert.deepEqual(await fileNames(`${at}/_run/copy`, t), ['next'])

  // Malformed Unicode pinned ids are refused rather than colliding in SQLite UTF-8.
  const goodId = 'id-\ufffd'
  assert.equal((await post(files, t, { id: goodId, name: 'good' })).status, 200)
  assert.equal((await post(files, t, { id: 'id-\ud800', name: 'bad' })).status, 400)
  assert.equal(
    (await post(`${base}/v1/presentations`, t, { presentationId: 'pres-\ud800', title: 'bad' }))
      .status,
    400,
  )
  assert.equal((await api(`${files}/${encodeURIComponent(goodId)}`, t)).status, 200)
  assert.equal(
    (await api(`${files}/${encodeURIComponent(goodId)}`, t, { method: 'DELETE' })).status,
    204,
  )

  const permissions = `${files}/${next}/permissions`
  const gone = String(obj((await post(files, t, { name: 'temp' })).body).id)
  await post(files, t, { name: 'committed' })
  assert.equal((await api(`${files}/${gone}`, t, { method: 'DELETE' })).status, 204)
  // Converting the role to a string throws after the permission id was minted.
  assert.equal((await post(permissions, t, { role: { toString: null } })).status, 500)
  assert.deepEqual(
    arr(obj((await api(rows, t)).body).rows).map((r) => obj(r).seq),
    [1, 2],
  )
  assert.deepEqual(await fileNames(base, t), ['patched', 'committed'])
  assert.equal(obj((await post(permissions, t, reader)).body).id, 'perm0002')
  check('Drive writes survive snapshot, clone, rows and handler rollback', true)
}

async function driveMoveHttp(at: string): Promise<void> {
  const base = `${at}/_run/drivemove`
  check('drive move world seeds', (await reset(base, { tenants: ['t1'], epoch: EPOCH })) === 200)
  const FOLDER = 'application/vnd.google-apps.folder'
  const idOf = async (path: string, body: JsonValue): Promise<string> =>
    String(obj((await post(`${base}${path}`, 't1', body)).body).id)
  const patch = (id: string, query: string, body: JsonValue = {}): ReturnType<typeof api> =>
    api(`${base}/drive/v3/files/${id}?${query}`, 't1', {
      method: 'PATCH',
      body: JSON.stringify(body),
    })
  const listed = async (driveId?: string): Promise<string[]> => {
    const query = driveId === undefined ? '' : `?driveId=${driveId}&corpora=drive`
    const got = await api(`${base}/drive/v3/files${query}`, 't1')
    return field(obj(got.body).files, 'name')
      .filter((name) => name !== 'Team' && name !== 'Other')
      .sort()
  }
  const refusal = (reply: { status: number; body: JsonValue }): JsonValue => [
    reply.status,
    String(obj(arr(obj(obj(reply.body).error).errors)[0]).reason),
  ]
  const team = await idOf('/drive/v3/drives', { name: 'Team' })
  const other = await idOf('/drive/v3/drives', { name: 'Other' })
  const stay = await idOf('/drive/v3/files', { name: 'Stay', mimeType: FOLDER })
  const loose = await idOf('/drive/v3/files', { name: 'Loose', mimeType: 'text/plain' })
  const carry = await idOf('/drive/v3/files', { name: 'Carry', mimeType: FOLDER, parents: [team] })
  await idOf('/drive/v3/files', { name: 'Child', mimeType: 'text/plain', parents: [carry] })

  eq(
    'drive move: a My Drive folder cannot move into a shared drive',
    refusal(await patch(stay, `addParents=${team}`)),
    [403, 'teamDrivesFolderMoveInNotSupported'],
  )
  eq('drive move: a My Drive file can', (await patch(loose, `addParents=${team}`)).status, 200)
  eq('drive move: the shared drive lists it', await listed(team), ['Carry', 'Child', 'Loose'])
  eq('drive move: My Drive keeps the refused folder', await listed(), ['Stay'])
  const owned = async (scope: string): Promise<string[]> =>
    field(
      obj(
        (
          await api(
            `${base}/drive/v3/files?q=${encodeURIComponent("'me' in owners")}${scope}`,
            't1',
          )
        ).body,
      ).files,
      'name',
    )
  eq(
    "drive move: no one owns a shared drive's file",
    await owned(`&driveId=${team}&corpora=drive`),
    [],
  )
  eq('drive move: the account owns a My Drive file', await owned(''), ['Stay'])
  eq(
    'drive move: a folder moves between shared drives',
    (await patch(carry, `addParents=${other}`)).status,
    200,
  )
  eq('drive move: its child goes with it', await listed(other), ['Carry', 'Child'])
  eq('drive move: and leaves the drive it came from', await listed(team), ['Loose'])
  eq('drive move: it moves out to My Drive', (await patch(carry, 'addParents=root')).status, 200)
  eq('drive move: with its child', await listed(), ['Carry', 'Child', 'Stay'])
  eq(
    'drive move: files.update renames a drive root',
    (await patch(team, '', { name: 'Team' })).status,
    200,
  )
  eq('drive move: a drive root cannot move', refusal(await patch(team, 'addParents=root')), [
    403,
    'insufficientFilePermissions',
  ])
  eq('drive move: the drive still holds its files', await listed(team), ['Loose'])
  for (const id of [team, other]) {
    await api(`${base}/drive/v3/drives/${id}`, 't1', { method: 'DELETE' })
  }
  eq('drive move: deleting the drives keeps what left them', await listed(), [
    'Carry',
    'Child',
    'Stay',
  ])
}

// What live Drive answers, probed: a read names only kind, id, name and
// mimeType unless it asks for more, an octet-stream upload is typed by its
// name, an Office file opens in an editor, a plain one in the preview.
async function driveLinksHttp(at: string): Promise<void> {
  const base = `${at}/_run/drivelinks`
  const asked = 'fields=id,mimeType,webViewLink'
  check('drive links world seeds', (await reset(base, { tenants: ['t1'], epoch: EPOCH })) === 200)
  const made = async (body: JsonValue): Promise<Obj> =>
    obj((await post(`${base}/drive/v3/files?${asked}`, 't1', body)).body)
  const folder = await made({ name: 'F', mimeType: 'application/vnd.google-apps.folder' })
  const sheet = await made({ name: 'S', mimeType: 'application/vnd.google-apps.spreadsheet' })
  const form = await made({ name: 'Q', mimeType: 'application/vnd.google-apps.form' })
  const boundary = 'selftest-boundary'
  const uploaded = async (name: string, media: string, query = asked, bytes = 'PK'): Promise<Obj> =>
    obj(
      (
        await api(`${base}/upload/drive/v3/files?uploadType=multipart&${query}`, 't1', {
          method: 'POST',
          headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
          body:
            `--${boundary}\r\nContent-Type: application/json\r\n\r\n` +
            `${JSON.stringify({ name, description: 'signed copy' })}\r\n` +
            `--${boundary}\r\nContent-Type: ${media}\r\n\r\n${bytes}\r\n--${boundary}--\r\n`,
        })
      ).body,
    )
  const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  const typed = await uploaded('model.xlsx', xlsx)
  eq(
    'drive links: an upload whose metadata names no type takes its media type',
    typed.mimeType ?? null,
    xlsx,
  )
  const named = await uploaded('report.pdf', 'application/octet-stream')
  eq(
    'drive links: an octet-stream upload is typed by its name',
    named.mimeType ?? null,
    'application/pdf',
  )
  const bare = await uploaded('blob.weird', 'application/octet-stream')
  eq(
    'drive links: a name Drive has no type for stays octet-stream',
    bare.mimeType ?? null,
    'application/octet-stream',
  )
  const said = await uploaded('signed.txt', 'text/plain', 'fields=id,description')
  eq('drive links: an upload keeps its description', said.description ?? null, 'signed copy')
  const copied = async (body: JsonValue): Promise<JsonValue> =>
    obj(
      (await post(`${base}/drive/v3/files/${String(said.id)}/copy?fields=description`, 't1', body))
        .body,
    ).description ?? null
  eq("drive links: a copy keeps its source's description", await copied({}), 'signed copy')
  eq(
    'drive links: a copy takes the description it is given',
    await copied({ description: 'draft' }),
    'draft',
  )
  const torn = '%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\nxx\nendstream\nendobj'
  await uploaded('invoice.pdf', 'application/pdf', asked, torn)
  const found = await api(
    `${base}/drive/v3/files?q=${encodeURIComponent("fullText contains 'invoice'")}`,
    't1',
  )
  eq(
    'drive links: a PDF with a stream that does not inflate is still found by its name',
    [found.status, ...field(obj(found.body).files, 'name')],
    [200, 'invoice.pdf'],
  )
  eq(
    'drive links: a PDF string is read through its escapes',
    pdfText(
      Buffer.from('1 0 obj\n<< >>\nstream\nBT (c\\162ane \\(up\\)) Tj ET\nendstream', 'latin1'),
    ),
    'crane (up)',
  )
  eq(
    'drive links: an exported PDF draws a character past Latin-1 as ?',
    pdfText(pdfOf('東京 café')),
    '?? café',
  )
  const plain = await uploaded('notes.csv', 'text/csv')
  eq(
    'drive links: a plain file opens in the preview',
    plain.webViewLink ?? null,
    `https://drive.google.com/file/d/${String(plain.id)}/view?usp=drivesdk`,
  )
  eq(
    'drive links: an Office file opens in its editor',
    String(typed.webViewLink ?? ''),
    `https://docs.google.com/spreadsheets/d/${String(typed.id)}/edit?usp=drivesdk&ouid=100000000000000000001&rtpof=true&sd=true`,
  )
  eq(
    'drive links: a folder opens in the folder view',
    folder.webViewLink ?? null,
    `https://drive.google.com/drive/folders/${String(folder.id)}`,
  )
  eq(
    'drive links: a Sheets file opens in its editor',
    sheet.webViewLink ?? null,
    `https://docs.google.com/spreadsheets/d/${String(sheet.id)}/edit?usp=drivesdk`,
  )
  eq(
    'drive links: a Forms file opens in its editor',
    form.webViewLink ?? null,
    `https://docs.google.com/forms/d/${String(form.id)}/edit?usp=drivesdk`,
  )
  const narrow = await uploaded('narrow.txt', 'text/plain', '')
  eq('drive links: a read naming no fields gets kind, id, name and mimeType', Object.keys(narrow), [
    'kind',
    'id',
    'name',
    'mimeType',
  ])
  const refused = await api(`${base}/drive/v3/files/${String(plain.id)}?fields=bogus`, 't1')
  eq('drive links: a field the resource lacks is refused by name', refused.status, 400)
  const at1 = `${base}/drive/v3/files/${String(plain.id)}`
  const inside = await api(`${at1}?fields=name/typo`, 't1')
  eq('drive links: a field selected inside a scalar is refused', inside.status, 400)
  const keyed = await api(`${at1}?fields=appProperties/any`, 't1')
  eq('drive links: appProperties takes any key', keyed.status, 200)
  const rejected = await api(`${at1}?fields=bogus`, 't1', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'renamed.csv' }),
  })
  const kept = obj((await api(`${at1}?fields=name`, 't1')).body)
  eq(
    'drive links: a write whose fields are refused changes nothing',
    [rejected.status, kept.name ?? null],
    [400, 'notes.csv'],
  )
  await post(`${at1}/permissions`, 't1', { type: 'anyone', role: 'reader' })
  const shared = obj((await api(`${at1}?fields=shared`, 't1')).body)
  eq('drive links: a file granted to anyone is shared', shared.shared ?? null, true)
  await api(`${base}/upload/drive/v3/files/${String(plain.id)}?uploadType=media`, 't1', {
    method: 'PATCH',
    headers: { 'Content-Type': 'text/html' },
    body: '<p>x</p>',
  })
  const revisions = obj((await api(`${at1}/revisions?fields=revisions(mimeType)`, 't1')).body)
  eq(
    'drive links: each revision keeps the type its content arrived as',
    revisions.revisions ?? null,
    [{ mimeType: 'text/csv' }, { mimeType: 'text/html' }],
  )
  const order = async (by: string): Promise<JsonValue[]> =>
    arr(
      obj((await api(`${base}/drive/v3/files?orderBy=${by}&fields=files(name)`, 't1')).body).files,
    ).map((one) => obj(one).name ?? null)
  const bySize = await order('quotaBytesUsed')
  eq(
    'drive links: quota order reads a Sheets file as the 1024 bytes it reports',
    bySize.indexOf('S') > bySize.indexOf('notes.csv'),
    true,
  )
  await made({ name: '\u{1F600} smile' })
  await made({ name: ' private' })
  const byName = await order('name')
  eq(
    'drive links: name order runs by code point, an emoji after U+E000',
    byName.indexOf('\u{1F600} smile') > byName.indexOf(' private'),
    true,
  )
}

function message(subject: string): JsonValue {
  return {
    raw: Buffer.from(`To: dana@example.com\r\nSubject: ${subject}\r\n\r\nhello\r\n`).toString(
      'base64url',
    ),
  }
}

function subjectOf(msg: Obj): JsonValue[] {
  return arr(obj(msg.payload).headers)
    .map(obj)
    .filter((h) => h.name === 'Subject')
    .map((h) => h.value ?? null)
}

async function draftsHttp(at: string): Promise<void> {
  const base = `${at}/_run/drafts`
  const gmail = `${base}/gmail/v1/users/me`
  check('drafts world seeds', (await reset(base, { tenants: ['t1'], epoch: EPOCH })) === 200)
  const put = (id: string, body: JsonValue): ReturnType<typeof api> =>
    api(`${gmail}/drafts/${id}`, 't1', { method: 'PUT', body: JSON.stringify(body) })
  const made = obj((await post(`${gmail}/drafts`, 't1', { message: message('Plan') })).body)
  const id = String(made.id)
  const first = String(obj(made.message).id)
  eq('drafts: a new draft holds a DRAFT message', obj(made.message).labelIds ?? null, ['DRAFT'])
  eq(
    'drafts: drafts.list lists it',
    field(obj((await api(`${gmail}/drafts`, 't1')).body).drafts, 'id'),
    [id],
  )
  eq(
    'drafts: messages.list has its message under DRAFT',
    field(obj((await api(`${gmail}/messages?labelIds=DRAFT`, 't1')).body).messages, 'id'),
    [first],
  )
  const second = String(obj(obj((await put(id, { message: message('Plan v2') })).body).message).id)
  check('drafts: drafts.update swaps in a new message', second !== first, second)
  eq(
    'drafts: and the one it held is gone',
    (await api(`${gmail}/messages/${first}`, 't1')).status,
    404,
  )
  const held = obj(obj((await api(`${gmail}/drafts/${id}`, 't1')).body).message)
  eq('drafts: drafts.get gives the message in full', subjectOf(held), ['Plan v2'])
  const raw = obj(obj((await api(`${gmail}/drafts/${id}?format=raw`, 't1')).body).message)
  eq(
    'drafts: format=raw gives the email in place of the payload',
    [raw.payload ?? null, Buffer.from(String(raw.raw), 'base64url').toString()],
    [null, 'To: dana@example.com\r\nSubject: Plan v2\r\n\r\nhello\r\n'],
  )
  eq(
    'drafts: and the raw email saves back',
    (await put(id, { message: { raw: String(raw.raw) } })).status,
    200,
  )
  eq(
    'drafts: the draft saved from it reads the same',
    subjectOf(obj(obj((await api(`${gmail}/drafts/${id}`, 't1')).body).message)),
    ['Plan v2'],
  )
  const added = obj((await post(`${gmail}/drafts`, 't1', { message: message('Extra') })).body)
  const extra = String(added.id)
  const page = obj((await api(`${gmail}/drafts?maxResults=1`, 't1')).body)
  const rest = obj(
    (await api(`${gmail}/drafts?maxResults=1&pageToken=${String(page.nextPageToken)}`, 't1')).body,
  )
  eq(
    'drafts: drafts.list pages on maxResults',
    [field(page.drafts, 'id'), field(rest.drafts, 'id'), rest.nextPageToken ?? null],
    [[extra], [id], null],
  )
  for (const size of [0, -1]) {
    const all = obj((await api(`${gmail}/drafts?maxResults=${size}`, 't1')).body)
    eq(
      `drafts: maxResults=${size} lists every draft on one page`,
      [field(all.drafts, 'id'), all.nextPageToken ?? null],
      [[extra, id], null],
    )
  }
  eq(
    'drafts: a page token that is not an offset is a 400',
    (await api(`${gmail}/drafts?pageToken=nope`, 't1')).status,
    400,
  )
  const replaced = obj(
    (await post(`${gmail}/drafts/send`, 't1', { id: extra, message: message('Extra v2') })).body,
  )
  const resent = obj((await api(`${gmail}/messages/${String(replaced.id)}`, 't1')).body)
  eq(
    'drafts: drafts.send with a message sends that message',
    [subjectOf(resent), resent.labelIds ?? null],
    [['Extra v2'], ['SENT']],
  )
  eq(
    'drafts: and the message and draft it replaced are gone',
    [
      (await api(`${gmail}/messages/${String(obj(added.message).id)}`, 't1')).status,
      (await api(`${gmail}/drafts/${extra}`, 't1')).status,
    ],
    [404, 404],
  )
  const current = String(obj(obj((await api(`${gmail}/drafts/${id}`, 't1')).body).message).id)
  const sent = obj((await post(`${gmail}/drafts/send`, 't1', { id })).body)
  eq(
    'drafts: drafts.send sends the message it holds',
    [sent.id ?? null, sent.labelIds ?? null],
    [current, ['SENT']],
  )
  eq('drafts: and the draft is gone', (await api(`${gmail}/drafts/${id}`, 't1')).status, 404)
  eq('drafts: drafts.list is then empty', (await api(`${gmail}/drafts`, 't1')).body, {
    resultSizeEstimate: 0,
  })
  const scrap = String(
    obj((await post(`${gmail}/drafts`, 't1', { message: message('Scrap') })).body).id,
  )
  eq(
    'drafts: drafts.delete answers 204',
    (await api(`${gmail}/drafts/${scrap}`, 't1', { method: 'DELETE' })).status,
    204,
  )
  eq(
    'drafts: a deleted draft cannot be sent',
    (await post(`${gmail}/drafts/send`, 't1', { id: scrap })).status,
    404,
  )
  eq('drafts: a draft needs a raw message', (await post(`${gmail}/drafts`, 't1', {})).status, 400)
}

async function formulasHttp(at: string): Promise<void> {
  const tenant = 'formulas'
  await reset(at, { tenants: [tenant], epoch: EPOCH })
  const made = await post(`${at}/v4/spreadsheets`, tenant, { properties: { title: 'Formulas' } })
  const base = `${at}/v4/spreadsheets/${String(obj(made.body).spreadsheetId)}`
  const put = async (
    range: string,
    values: JsonValue[][],
    option = 'USER_ENTERED',
  ): Promise<void> => {
    const response = await api(
      `${base}/values/${encodeURIComponent(range)}?valueInputOption=${option}`,
      tenant,
      { method: 'PUT', body: JSON.stringify({ values }) },
    )
    assert.equal(response.status, 200)
  }
  const get = async (range: string, render = 'FORMATTED_VALUE'): Promise<JsonValue> => {
    const response = await api(
      `${base}/values/${encodeURIComponent(range)}?valueRenderOption=${render}`,
      tenant,
    )
    assert.equal(response.status, 200)
    return obj(response.body).values ?? []
  }
  await put('Sheet1!A1:E1', [['1', '2', '=SUM(A1:B1)', '=A1*10', 'true']])
  assert.deepEqual(await get('Sheet1!A1:E1'), [['1', '2', '3', '10', 'TRUE']])
  assert.deepEqual(await get('Sheet1!A1:E1', 'UNFORMATTED_VALUE'), [[1, 2, 3, 10, true]])
  assert.deepEqual(await get('Sheet1!A1:E1', 'FORMULA'), [[1, 2, '=SUM(A1:B1)', '=A1*10', true]])
  const grid = await api(`${base}?includeGridData=true&ranges=Sheet1!C1`, tenant)
  const cell = obj(arr(obj(arr(obj(arr(obj(grid.body).sheets)[0]).data)[0]).rowData)[0])
  const value = obj(arr(cell.values)[0])
  assert.deepEqual(value.userEnteredValue, { formulaValue: '=SUM(A1:B1)' })
  assert.deepEqual(value.effectiveValue, { numberValue: 3 })
  assert.equal(value.formattedValue, '3')
  await put('Sheet1!A1', [[5]])
  assert.deepEqual(await get('Sheet1!C1:D1', 'UNFORMATTED_VALUE'), [[7, 50]])

  await post(`${base}:batchUpdate`, tenant, {
    requests: [
      { addSheet: { properties: { title: '2025Final' } } },
      { addSheet: { properties: { title: "2023'Final" } } },
    ],
  })
  await post(`${base}/values:batchUpdate`, tenant, {
    valueInputOption: 'USER_ENTERED',
    data: [
      { range: "'2025Final'!B2", values: [[20]] },
      { range: "'2023''Final'!B2", values: [[3]] },
      {
        range: 'Sheet1!A2:F2',
        values: [
          [
            "='2025Final'!$B$2-'2023''Final'!B2",
            '=AVERAGE(A1:B1)',
            '=MIN(A1:B1)',
            '=MAX(A1:B1)',
            '=COUNT(A1:E1)',
            '=-(2+3)*4/2+SUM(1,2)',
          ],
        ],
      },
    ],
  })
  assert.deepEqual(await get('Sheet1!A2:F2', 'UNFORMATTED_VALUE'), [[17, 3.5, 2, 5, 4, -7]])
  const batch = await api(
    `${base}/values:batchGet?ranges=Sheet1!A2:B2&valueRenderOption=UNFORMATTED_VALUE`,
    tenant,
  )
  assert.deepEqual(obj(arr(obj(batch.body).valueRanges)[0]).values, [[17, 3.5]])
  const formulaBatch = await api(
    `${base}/values:batchGet?ranges=Sheet1!A2&valueRenderOption=FORMULA`,
    tenant,
  )
  assert.deepEqual(obj(arr(obj(formulaBatch.body).valueRanges)[0]).values, [
    ["='2025Final'!$B$2-'2023''Final'!B2"],
  ])

  await put('Sheet1!X20:Y21', [['p', 'q'], ['r']], 'RAW')
  const byColumn = await api(
    `${base}/values/${encodeURIComponent('Sheet1!X20:Y21')}?majorDimension=COLUMNS`,
    tenant,
  )
  assert.deepEqual(obj(byColumn.body).values, [['p', 'r'], ['q']])
  await post(`${base}/values/${encodeURIComponent('Sheet1!X20:Y21')}:clear`, tenant, {})

  await put('Sheet1!A3:F3', [['=1+1', '007', 'true', 7, true, "'=2+2"]], 'RAW')
  assert.deepEqual(await get('Sheet1!A3:F3', 'UNFORMATTED_VALUE'), [
    ['=1+1', '007', 'true', 7, true, "'=2+2"],
  ])
  await put('Sheet1!A4:G4', [
    ['=UNKNOWN(1)', '=1/0', '=A4+1', '=D4', '=Missing!A1', '=1+', '=AVERAGE(Z1:Z2)'],
  ])
  assert.deepEqual(await get('Sheet1!A4:G4'), [
    ['#NAME?', '#DIV/0!', '#NAME?', '#REF!', '#REF!', '#ERROR!', '#DIV/0!'],
  ])
  const errorGrid = await api(`${base}?includeGridData=true&ranges=Sheet1!A4`, tenant)
  const errorCell = obj(
    arr(obj(arr(obj(arr(obj(arr(obj(errorGrid.body).sheets)[0]).data)[0]).rowData)[0]).values)[0],
  )
  assert.equal(obj(obj(errorCell.effectiveValue).errorValue).type, 'NAME')
  await put('Sheet1!D4', [[9]])
  assert.deepEqual(await get('Sheet1!D4', 'UNFORMATTED_VALUE'), [[9]])

  await post(`${base}:batchUpdate`, tenant, {
    requests: [
      {
        repeatCell: {
          range: {
            sheetId: 0,
            startRowIndex: 4,
            endRowIndex: 5,
            startColumnIndex: 0,
            endColumnIndex: 1,
          },
          cell: {
            userEnteredValue: { formulaValue: '=SUM(A1:B1)/10' },
            userEnteredFormat: { numberFormat: { type: 'PERCENT', pattern: '0.0%' } },
          },
          fields: 'userEnteredValue,userEnteredFormat.numberFormat',
        },
      },
    ],
  })
  assert.deepEqual(await get('Sheet1!A5'), [['70.0%']])
  assert.deepEqual(await get('Sheet1!A5', 'UNFORMATTED_VALUE'), [[0.7]])
  await post(`${base}/values/Sheet1!A6:append?valueInputOption=USER_ENTERED`, tenant, {
    values: [['=SUM(1,2)']],
  })
  assert.deepEqual(await get('Sheet1!A6', 'UNFORMATTED_VALUE'), [[3]])
  await post(`${base}/values/Sheet1!A5:clear`, tenant, {})
  assert.deepEqual(await get('Sheet1!A5'), [])
  await put('Sheet1!A5', [['007']], 'RAW')
  assert.deepEqual(await get('Sheet1!A5', 'UNFORMATTED_VALUE'), [['007']])
  await put('Sheet1!A10:B13', [
    ['Score', 'Label'],
    ["='2025Final'!$B$2", 'high'],
    ["='2023''Final'!$B$2", 'low'],
    [10, 'middle'],
  ])
  const range = {
    sheetId: 0,
    startRowIndex: 9,
    endRowIndex: 13,
    startColumnIndex: 0,
    endColumnIndex: 2,
  }
  const condition = { type: 'NUMBER_GREATER', values: [{ userEnteredValue: '5' }] }
  const filtered = await post(`${base}:batchUpdate`, tenant, {
    requests: [
      {
        setBasicFilter: {
          filter: {
            range,
            sortSpecs: [{ dimensionIndex: 0, sortOrder: 'ASCENDING' }],
            criteria: { '0': { condition } },
          },
        },
      },
      {
        addConditionalFormatRule: {
          index: 0,
          rule: {
            ranges: [{ ...range, startRowIndex: 10, endColumnIndex: 1 }],
            booleanRule: {
              condition: { type: 'NUMBER_GREATER', values: [{ userEnteredValue: '15' }] },
              format: { textFormat: { bold: true } },
            },
          },
        },
      },
    ],
  })
  assert.equal(filtered.status, 200)
  assert.deepEqual(await get('Sheet1!A11:B13', 'UNFORMATTED_VALUE'), [
    [3, 'low'],
    [10, 'middle'],
    [20, 'high'],
  ])
  const data = async (): Promise<Record<string, JsonValue>> => {
    const response = await api(`${base}?includeGridData=true&ranges=Sheet1!A10:B13`, tenant)
    assert.equal(response.status, 200)
    return obj(arr(obj(arr(obj(response.body).sheets)[0]).data)[0])
  }
  const filteredData = await data()
  assert.deepEqual(
    arr(filteredData.rowMetadata).map((row) => obj(row).hiddenByFilter ?? false),
    [false, true, false, false],
  )
  const high = obj(arr(obj(arr(filteredData.rowData)[3]).values)[0])
  assert.equal(obj(obj(high.effectiveFormat).textFormat).bold, true)
  const sorted = await post(`${base}:batchUpdate`, tenant, {
    requests: [
      {
        sortRange: {
          range: { ...range, startRowIndex: 10 },
          sortSpecs: [{ dimensionIndex: 0, sortOrder: 'DESCENDING' }],
        },
      },
    ],
  })
  assert.equal(sorted.status, 200)
  assert.deepEqual(await get('Sheet1!A11:B13', 'UNFORMATTED_VALUE'), [
    [3, 'low'],
    [20, 'high'],
    [10, 'middle'],
  ])
  const hidden = await post(`${base}:batchUpdate`, tenant, {
    requests: [
      { setBasicFilter: { filter: { range, criteria: { '0': { hiddenValues: ['20'] } } } } },
    ],
  })
  assert.equal(hidden.status, 200)
  assert.deepEqual(
    arr((await data()).rowMetadata).map((row) => obj(row).hiddenByFilter ?? false),
    [false, false, true, false],
  )
  await put("'2025Final'!B2", [[2]])
  const refreshed = await data()
  assert.deepEqual(
    arr(refreshed.rowMetadata).map((row) => obj(row).hiddenByFilter ?? false),
    [false, false, false, false],
  )
  const changed = obj(arr(obj(arr(refreshed.rowData)[2]).values)[0])
  assert.equal(obj(obj(changed.effectiveFormat).textFormat).bold, false)
  check('cross-sheet formulas drive sort, filters and conditional formatting and recalculate', true)

  const bulk = await post(`${base}:batchUpdate`, tenant, {
    requests: [{ addSheet: { properties: { title: 'Bulk' } } }],
  })
  assert.equal(bulk.status, 200)
  await put(
    'Bulk!A1:B1000',
    Array.from({ length: 1000 }, () => [1, '=SUM(A1:A100)']),
  )
  const expected = Array.from({ length: 1000 }, () => [100])
  assert.deepEqual(await get('Bulk!B1:B1000', 'UNFORMATTED_VALUE'), expected)
  assert.deepEqual(await get('Bulk!B1000', 'UNFORMATTED_VALUE'), [[100]])
  const bulkGrid = await api(`${base}?includeGridData=true&ranges=Bulk!B1:B1000`, tenant)
  assert.equal(bulkGrid.status, 200)
  const bulkData = obj(arr(obj(arr(obj(bulkGrid.body).sheets)[0]).data)[0])
  assert.deepEqual(
    arr(bulkData.rowData).map(
      (row) => obj(obj(arr(obj(row).values)[0]).effectiveValue).numberValue,
    ),
    Array.from({ length: 1000 }, () => 100),
  )
  check('large values and grid reads preserve every individually bounded formula result', true)
  check(
    'formulas: typed inputs, render options, recalculation, ranges, errors and write paths',
    true,
  )
}

function formulaLimitsDirect(): void {
  const tab = newTab(0, 'Limits', 100_001)
  writeValues(wholeTab(tab), [[1, '=SUM(A1:A100001)', '=SUM(A1:A10)', '=C1+1']], 0)
  const all = rangeValues({ ...wholeTab(tab), startCol: 1 }, [tab], 'UNFORMATTED_VALUE')
  assert.deepEqual(all, [['#ERROR!', 1, 2]])
  assert.deepEqual(rangeValues({ ...wholeTab(tab), startCol: 2 }, [tab], 'UNFORMATTED_VALUE'), [
    [1, 2],
  ])
  check('formula work limits apply per root cell without poisoning later reads', true)
}

async function gmailHistoryHttp(at: string): Promise<void> {
  const base = `${at}/_run/history`
  const gmail = `${base}/gmail/v1/users/me`
  check('history world seeds', (await reset(base, { tenants: ['t1'], epoch: EPOCH })) === 200)
  const profileOf = async (): Promise<Obj> => obj((await api(`${gmail}/profile`, 't1')).body)
  const start = String((await profileOf()).historyId)
  const since = async (from: string): Promise<Obj[]> =>
    arr(obj((await api(`${gmail}/history?startHistoryId=${from}`, 't1')).body).history).map(obj)
  const kinds = (records: Obj[]): string[] =>
    records.flatMap((r) =>
      ['messagesAdded', 'messagesDeleted', 'labelsAdded', 'labelsRemoved'].filter((k) => k in r),
    )
  const work = obj((await post(`${gmail}/labels`, 't1', { name: 'Work' })).body)
  eq(
    'history: labels.create makes a user label',
    [work.name ?? null, work.type ?? null],
    ['Work', 'user'],
  )
  eq(
    'history: a second label of that name, in any case, is a 409',
    (await post(`${gmail}/labels`, 't1', { name: 'work' })).status,
    409,
  )
  const made = obj(
    (await post(`${gmail}/messages`, 't1', { ...obj(message('Plan')), labelIds: ['INBOX'] })).body,
  )
  const id = String(made.id)
  eq('history: an insert is a message added', kinds(await since(start)), ['messagesAdded'])
  const after = String((await profileOf()).historyId)
  check('history: and moves the profile history id', Number(after) > Number(start), after)
  const modified = obj(
    (
      await post(`${gmail}/messages/${id}/modify`, 't1', {
        addLabelIds: [String(work.id)],
        removeLabelIds: ['INBOX'],
      })
    ).body,
  )
  eq('history: messages.modify answers the labels now', modified.labelIds ?? null, [
    String(work.id),
  ])
  const relabelled = await since(after)
  eq('history: and records the labels added and removed', kinds(relabelled), [
    'labelsAdded',
    'labelsRemoved',
  ])
  eq(
    'history: each record names its labels',
    relabelled.map((r) => arr(obj(arr(r.labelsAdded ?? r.labelsRemoved)[0]).labelIds)),
    [[String(work.id)], ['INBOX']],
  )
  eq(
    'history: modify refuses a label the mailbox has not',
    (await post(`${gmail}/messages/${id}/modify`, 't1', { addLabelIds: ['nope'] })).status,
    400,
  )
  eq(
    'history: a label named twice in one modify is held once',
    obj(
      (await post(`${gmail}/messages/${id}/modify`, 't1', { addLabelIds: ['INBOX', 'INBOX'] }))
        .body,
    ).labelIds ?? null,
    [String(work.id), 'INBOX'],
  )
  const renamed = obj(
    (
      await api(`${gmail}/labels/${String(work.id)}`, 't1', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Projects' }),
      })
    ).body,
  )
  eq('history: labels.patch renames a user label', renamed.name ?? null, 'Projects')
  eq(
    'history: a system label is not renamed',
    (
      await api(`${gmail}/labels/INBOX`, 't1', {
        method: 'PATCH',
        body: JSON.stringify({ name: 'Mail' }),
      })
    ).status,
    400,
  )
  const beforeDelete = String((await profileOf()).historyId)
  eq(
    'history: messages.delete answers 204',
    (await api(`${gmail}/messages/${id}`, 't1', { method: 'DELETE' })).status,
    204,
  )
  eq('history: and is a message deleted', kinds(await since(beforeDelete)), ['messagesDeleted'])
  eq('history: the message is gone', (await api(`${gmail}/messages/${id}`, 't1')).status, 404)
  eq(
    'history: labels.delete answers 204',
    (await api(`${gmail}/labels/${String(work.id)}`, 't1', { method: 'DELETE' })).status,
    204,
  )
  eq(
    'history: and the label is gone',
    (await api(`${gmail}/labels/${String(work.id)}`, 't1')).status,
    404,
  )
  eq(
    'history: a start that is not a history id is a 400',
    (await api(`${gmail}/history?startHistoryId=nope`, 't1')).status,
    400,
  )
  const page = obj((await api(`${gmail}/history?startHistoryId=${start}&maxResults=1`, 't1')).body)
  eq(
    'history: history.list pages on maxResults',
    [arr(page.history).length, typeof page.nextPageToken],
    [1, 'string'],
  )
}

async function calendarSyncHttp(at: string): Promise<void> {
  const base = `${at}/_run/sync`
  const events = `${base}/calendar/v3/calendars/integ@example.com/events`
  const teamEvent = {
    id: 'team1',
    summary: 'Standup',
    start: { dateTime: '2026-02-03T09:00:00Z' },
    end: { dateTime: '2026-02-03T09:15:00Z' },
  }
  const team = {
    id: 'team@group.calendar.google.com',
    summary: 'Team',
    accessRole: 'reader',
    events: [teamEvent],
  }
  const seed = {
    tenants: ['t1'],
    epoch: EPOCH,
    extras: {
      calendars: [
        team,
        { id: 'busy@group.calendar.google.com', summary: 'Busy', accessRole: 'freeBusyReader' },
      ],
    },
  }
  const twice = { ...seed, extras: { calendars: [{ ...team, events: [teamEvent, teamEvent] }] } }
  eq('sync: a seed naming one event id twice is a 400', await reset(base, twice), 400)
  check('sync world seeds', (await reset(base, seed)) === 200)
  eq(
    'sync: a seeded event keeps the id it names',
    field(
      obj((await api(`${base}/calendar/v3/calendars/${team.id}/events`, 't1')).body).items,
      'id',
    ),
    ['team1'],
  )
  const listed = async (role: string): Promise<string[]> =>
    field(
      obj((await api(`${base}/calendar/v3/users/me/calendarList?minAccessRole=${role}`, 't1')).body)
        .items,
      'id',
    )
  eq('sync: minAccessRole=reader leaves the free/busy calendar out', await listed('reader'), [
    'integ@example.com',
    'team@group.calendar.google.com',
  ])
  eq('sync: minAccessRole=owner keeps the owned calendar', await listed('owner'), [
    'integ@example.com',
  ])
  const slot = {
    start: { dateTime: '2026-02-02T09:00:00Z' },
    end: { dateTime: '2026-02-02T10:00:00Z' },
  }
  const pinned = obj((await post(events, 't1', { ...slot, id: 'aaaa1', summary: 'Pinned' })).body)
  eq('sync: an insert keeps the id the caller names', pinned.id ?? null, 'aaaa1')
  eq(
    'sync: and refuses that id again',
    (await post(events, 't1', { ...slot, id: 'aaaa1' })).status,
    409,
  )
  eq(
    'sync: and an id outside base32hex',
    (await post(events, 't1', { ...slot, id: 'ZZZZ1' })).status,
    400,
  )
  const full = obj((await api(events, 't1')).body)
  const token = String(full.nextSyncToken)
  check('sync: a listing hands out a sync token', /^\d+$/.test(token), token)
  const other = obj((await post(events, 't1', { ...slot, summary: 'Other' })).body)
  await api(`${events}/aaaa1`, 't1', {
    method: 'PATCH',
    body: JSON.stringify({ summary: 'Moved' }),
  })
  await api(`${events}/${String(other.id)}`, 't1', { method: 'DELETE' })
  const synced = obj((await api(`${events}?syncToken=${token}`, 't1')).body)
  eq(
    'sync: a listing from the token names each event changed since, a deleted one cancelled',
    arr(synced.items)
      .map(obj)
      .map((e) => [e.id ?? null, e.status ?? null, e.summary ?? null]),
    [
      ['aaaa1', 'confirmed', 'Moved'],
      [String(other.id), 'cancelled', null],
    ],
  )
  const next = String(synced.nextSyncToken)
  eq(
    'sync: and the token it hands out names nothing yet',
    arr(obj((await api(`${events}?syncToken=${next}`, 't1')).body).items),
    [],
  )
  eq(
    'sync: a token that is not one is a 400',
    (await api(`${events}?syncToken=nope`, 't1')).status,
    400,
  )
  const primary = `${base}/calendar/v3/calendars/integ@example.com`
  const patch = (url: string, body: Record<string, string>) =>
    api(url, 't1', { method: 'PATCH', body: JSON.stringify(body) })
  await patch(primary, { summary: 'Renamed', timeZone: 'America/Los_Angeles' })
  const renamed = obj((await api(primary, 't1')).body)
  eq(
    'calendars.patch: the owner renames its calendar and moves its zone',
    [renamed.summary ?? null, renamed.timeZone ?? null],
    ['Renamed', 'America/Los_Angeles'],
  )
  eq(
    'calendars.patch: and its events render in the new zone',
    obj(obj((await api(`${events}/aaaa1`, 't1')).body).start).dateTime ?? null,
    '2026-02-02T01:00:00-08:00',
  )
  eq(
    'calendars.patch: a zone that is not one is a 400',
    (await patch(primary, { timeZone: 'Not/AZone' })).status,
    400,
  )
  eq(
    'calendars.patch: a calendar shared with the account is a 403',
    (await patch(`${base}/calendar/v3/calendars/${team.id}`, { summary: 'Mine' })).status,
    403,
  )
  const minted = String(obj((await post(events, 't1', { ...slot, summary: 'Minted' })).body).id)
  const following = minted.replace(/\d+$/, (n) => String(Number(n) + 1).padStart(n.length, '0'))
  await post(events, 't1', { ...slot, id: following, summary: 'Taken' })
  const unpinned = obj((await post(events, 't1', { ...slot, summary: 'Unpinned' })).body)
  eq(
    'sync: an insert mints past an id a caller pinned in the minted shape',
    [
      unpinned.id === following,
      obj((await api(`${events}/${following}`, 't1')).body).summary ?? null,
    ],
    [false, 'Taken'],
  )
  const mark = String(obj((await api(events, 't1')).body).nextSyncToken)
  const first = obj((await post(events, 't1', { ...slot, summary: 'First' })).body)
  await post(events, 't1', { ...slot, summary: 'Second' })
  const pull = `${events}?syncToken=${mark}&maxResults=1`
  const page1 = obj((await api(pull, 't1')).body)
  await patch(`${events}/${String(first.id)}`, { summary: 'First again' })
  const page2 = obj((await api(`${pull}&pageToken=${String(page1.nextPageToken)}`, 't1')).body)
  const later = obj((await api(`${events}?syncToken=${String(page2.nextSyncToken)}`, 't1')).body)
  eq(
    'sync: an event changed between pages leaves the pull for the next, and the rest stay put',
    [field(page1.items, 'summary'), field(page2.items, 'summary'), field(later.items, 'summary')],
    [['First'], ['Second'], ['First again']],
  )
  eq(
    'sync: a page token that is not one is a 400',
    (await api(`${pull}&pageToken=nope`, 't1')).status,
    400,
  )
  const listing = `${events}?maxResults=1`
  let rest = obj((await api(listing, 't1')).body)
  const edited = obj(arr(rest.items)[0])
  await patch(`${events}/${String(edited.id)}`, { summary: 'Edited mid-listing' })
  while (rest.nextPageToken !== undefined) {
    rest = obj((await api(`${listing}&pageToken=${String(rest.nextPageToken)}`, 't1')).body)
  }
  eq(
    'sync: an event edited during a paged full listing reaches the next pull',
    field(
      obj((await api(`${events}?syncToken=${String(rest.nextSyncToken)}`, 't1')).body).items,
      'summary',
    ),
    ['Edited mid-listing'],
  )
  eq(
    'sync: a full listing refuses a page token that is not one',
    (await api(`${listing}&pageToken=nope`, 't1')).status,
    400,
  )
}

async function main(): Promise<void> {
  compatibilityDirect()
  searchesAsGoogle()
  sheetsFormatsDirect()
  formulaLimitsDirect()
  const sim = await launch()
  const at = sim.endpoint
  const seed = { tenants: ['t1'], epoch: EPOCH, extras: { forms: FORMS } }
  try {
    await formulasHttp(at)
    await compatibilityHttp(at)
    await gridRangesHttp(at)
    await driveMoveHttp(at)
    await driveListingHttp(at)
    await drivePersistenceHttp(at)
    await driveLinksHttp(at)
    await draftsHttp(at)
    await gmailHistoryHttp(at)
    await calendarSyncHttp(at)
    // ---- the base world is fixture rows, not constructor state
    check('a bare /reset seeds', (await reset(at, { tenants: ['t1'], epoch: EPOCH })) === 200)
    const labels = await api(`${at}/gmail/v1/users/me/labels`, 't1')
    eq('the system labels are fixture rows', field(obj(labels.body).labels, 'id'), SYSTEM_LABELS)
    const cals = await api(`${at}/calendar/v3/users/me/calendarList`, 't1')
    eq('the primary calendar is a fixture row', field(obj(cals.body).items, 'id'), [
      'integ@example.com',
    ])
    eq('and carries the non-UTC default zone', field(obj(cals.body).items, 'timeZone'), [
      'Asia/Hong_Kong',
    ])

    // ---- extras: the two states no API call can produce
    check('extras seed a form', (await reset(at, seed)) === 200)
    eq('the seeded form is a Drive file', await fileNames(at, 't1'), ['Recall Survey'])
    const form = await api(`${at}/v1/forms/form0000000000000000000000000000000000000001`, 't1')
    eq(
      'whose formId is its Drive file id',
      String(obj(form.body).formId),
      'form0000000000000000000000000000000000000001',
    )
    const responses = await api(
      `${at}/v1/forms/form0000000000000000000000000000000000000001/responses`,
      't1',
    )
    eq('readable through responses.list', field(obj(responses.body).responses, 'responseId'), [
      'resp1',
    ])
    eq(
      'and the seeded item keeps the itemId the fixture gave it',
      field(obj(form.body).items, 'itemId'),
      ['serial'],
    )
    const badExtras = await reset(at, { tenants: ['t1'], extras: { calendars: 7 } })
    check('extras.calendars that is not a list is a 400', badExtras === 400, String(badExtras))
    const unknown = await reset(at, { tenants: ['t1'], extras: { workspace: 'x' } })
    check('an unknown extras key is a 400', unknown === 400, String(unknown))
    // Every timed event renders in its calendar's zone, so a zone Intl
    // cannot resolve would throw a RangeError out of a later read. Both
    // reset fields that set one refuse it here instead.
    const badDefault = await reset(at, {
      tenants: ['t1'],
      extras: { calendarTimeZone: 'Not/AZone' },
    })
    check('a calendarTimeZone that is not a zone is a 400', badDefault === 400, String(badDefault))
    const badCalZone = await reset(at, {
      tenants: ['t1'],
      extras: { calendars: [{ id: 'z@example.com', summary: 'z', timeZone: 'Not/AZone' }] },
    })
    check(
      'a seeded calendar zone that is not a zone is a 400',
      badCalZone === 400,
      String(badCalZone),
    )

    // ---- the clock is pinned and PERSISTED, which is what makes it resume
    check('reseed', (await reset(at, seed)) === 200)
    const made = await post(`${at}/v1/documents`, 't1', { title: 'A' })
    const files = await api(
      `${at}/drive/v3/files?orderBy=createdTime&fields=files(createdTime)`,
      't1',
    )
    const times = field(obj(files.body).files, 'createdTime')
    eq('the seed consumed the first tick, the doc the second', times, [
      '2026-02-01T00:00:01.000Z',
      '2026-02-01T00:00:02.000Z',
    ])
    check(
      'the document minted from the persisted counter',
      String(obj(made.body).documentId) === 'doc00000000000000000000000000000000000000001',
      String(obj(made.body).documentId),
    )

    // ---- state survives BETWEEN requests, which is the whole port
    eq('a write in one request is visible in the next', await fileNames(at, 't1'), [
      'Recall Survey',
      'A',
    ])

    // ---- generateIds is a GET that writes, so its advance has to persist
    const g1 = await api(`${at}/drive/v3/files/generateIds?count=2`, 't1')
    const g2 = await api(`${at}/drive/v3/files/generateIds?count=2`, 't1')
    const ids1 = arr(obj(g1.body).ids).map(String)
    const ids2 = arr(obj(g2.body).ids).map(String)
    check(
      'generateIds never repeats across requests',
      ids1.every((id) => !ids2.includes(id)),
      `${ids1.join(',')} then ${ids2.join(',')}`,
    )

    // ---- one run, two tenants
    check('a second tenant seeds', (await reset(at, { ...seed, tenants: ['t2'] })) === 200)
    eq('the second tenant sees only its own seed', await fileNames(at, 't2'), ['Recall Survey'])
    eq('and the first tenant still has its doc', await fileNames(at, 't1'), ['Recall Survey', 'A'])
    // This is the one gws could not do at all before: its /reset replaced the
    // whole run's world, so a second host resetting wiped the first host's.
    check('resetting t2 again', (await reset(at, { ...seed, tenants: ['t2'] })) === 200)
    eq("a scoped reset leaves the other tenant's world", await fileNames(at, 't1'), [
      'Recall Survey',
      'A',
    ])

    // ---- two runs, same tenant name
    const ra = `${at}/_run/ra`
    const rb = `${at}/_run/rb`
    check('run ra seeds', (await reset(ra, seed)) === 200)
    check('run rb seeds', (await reset(rb, seed)) === 200)
    await post(`${ra}/v1/documents`, 't1', { title: 'only-in-ra' })
    eq('a run is its own world', await fileNames(rb, 't1'), ['Recall Survey'])
    eq('run ra kept its own', await fileNames(ra, 't1'), ['Recall Survey', 'only-in-ra'])

    // ---- a fresh run is a COPY of the seeded template
    const rc = `${at}/_run/rc`
    check('run rc seeds from the cached template', (await reset(rc, seed)) === 200)
    eq('the copy holds the seeded rows', await fileNames(rc, 't1'), ['Recall Survey'])
    const copied = await post(`${rc}/v1/forms`, 't1', { info: { title: 'Fresh' } })
    // The whole reason Counter is a table. An in-memory minter restarts at zero
    // inside the copy and hands out form0000000000000000000000000000000000000001, which the copied rows already use.
    check(
      'a mint counter survives into the copy',
      String(obj(copied.body).formId) === 'form0000000000000000000000000000000000000002',
      String(obj(copied.body).formId),
    )
    const direct = await post(`${ra}/v1/forms`, 't1', { info: { title: 'Fresh' } })
    eq(
      'and the copy agrees with the run that built the template',
      String(obj(copied.body).formId),
      String(obj(direct.body).formId),
    )

    // ---- the epoch is part of the template key
    const rd = `${at}/_run/rd`
    check(
      'a run on another epoch seeds',
      (await reset(rd, { ...seed, epoch: OTHER_EPOCH })) === 200,
    )
    const other = await api(`${rd}/drive/v3/files?fields=files(createdTime)`, 't1')
    eq(
      'a second epoch does not reuse the first epoch template',
      field(obj(other.body).files, 'createdTime'),
      ['2031-07-04T00:00:01.000Z'],
    )

    // ---- gws keeps its own path compiler, and both divergences are load-bearing
    const slashed = await api(`${at}/drive/v3/files/`, 't1')
    check('a trailing slash is not the same route', slashed.status === 404, String(slashed.status))
    const colon = await post(`${at}/v1/documents/a:b:batchUpdate`, 't1', { requests: [] })
    check('an id holding a colon is not read as one', colon.status === 404, String(colon.status))
    // One 404 shape, google's, whether the path matched no route at all or
    // matched one whose in-segment verb is not served. The engine's own `unrouted`
    // body would have been a second shape for the same condition.
    eq(
      'an unrouted path answers in google envelope',
      String(obj(obj(slashed.body).error).message),
      'Unknown route: GET /drive/v3/files/',
    )
    eq(
      'and so does an unserved in-segment verb',
      String(obj(obj(colon.body).error).message),
      'Unknown route: POST /v1/documents/a:b:batchUpdate',
    )

    // ---- an event time is validated on arrival, never stored as typed
    const rv = `${at}/_run/rv`
    check('run rv seeds', (await reset(rv, seed)) === 200)
    const events = `${rv}/calendar/v3/calendars/primary/events`
    const timed = (summary: string, start: JsonValue, end: JsonValue): JsonValue => ({
      summary,
      start,
      end,
    })
    const zulu = await post(
      events,
      't1',
      timed('zulu', { dateTime: '2026-02-03T10:00:00Z' }, { dateTime: '2026-02-03T11:00:00Z' }),
    )
    check('an RFC3339 time with Z is accepted', zulu.status === 200, JSON.stringify(zulu.body))
    const offset = await post(
      events,
      't1',
      timed(
        'offset',
        { dateTime: '2026-02-03T18:30:00+08:00' },
        { dateTime: '2026-02-03T06:00:00-05:00' },
      ),
    )
    check('numeric offsets are accepted', offset.status === 200, JSON.stringify(offset.body))
    const zoned = await post(
      events,
      't1',
      timed(
        'zoned',
        { dateTime: '2026-02-03T09:00:00', timeZone: 'Europe/Paris' },
        { dateTime: '2026-02-03T09:30:00', timeZone: 'Europe/Paris' },
      ),
    )
    check(
      'an offset-free time naming an IANA zone is accepted',
      zoned.status === 200,
      JSON.stringify(zoned.body),
    )
    const listed = async (): Promise<number> =>
      arr(obj((await api(events, 't1')).body).items).length
    const before = await listed()
    const refused = async (
      name: string,
      start: JsonValue,
      end: JsonValue,
      message: string,
    ): Promise<void> => {
      const r = await post(events, 't1', timed('refused', start, end))
      const err = obj(obj(r.body).error)
      check(
        name,
        r.status === 400 &&
          err.status === 'INVALID_ARGUMENT' &&
          String(err.message).includes(message),
        `${String(r.status)} ${JSON.stringify(r.body)}`,
      )
    }
    await refused(
      'a string that is not a date is a 400',
      { dateTime: 'not-a-date' },
      { dateTime: 'not-a-date' },
      // A value the parser cannot read at all earns a bare `Bad Request`:
      // Google names neither the field nor the value.
      'Bad Request',
    )
    await refused(
      'a day February does not have is a 400',
      { dateTime: '2026-02-30T10:00:00Z' },
      { dateTime: '2026-02-30T11:00:00Z' },
      'Bad Request',
    )
    await refused(
      'an offset-free time with no zone is a 400',
      { dateTime: '2026-02-03T10:00:00' },
      { dateTime: '2026-02-03T11:00:00' },
      // A readable wall clock with nothing to resolve it by is its own
      // refusal, distinct from an unreadable value.
      'Missing time zone definition for start time.',
    )
    await refused(
      'a zone IANA does not know is a 400',
      { dateTime: '2026-02-03T10:00:00', timeZone: 'Mars/Olympus' },
      { dateTime: '2026-02-03T11:00:00', timeZone: 'Mars/Olympus' },
      'Invalid time zone definition for start time.',
    )
    await refused(
      'an all-day date not spelled yyyy-mm-dd is a 400',
      { date: '2026-2-3' },
      { date: '2026-02-04' },
      'Bad Request',
    )
    await refused(
      'an all-day date the calendar does not have is a 400',
      { date: '2026-02-30' },
      { date: '2026-03-01' },
      'Bad Request',
    )
    await refused(
      'a slot naming both date and dateTime is a 400',
      { date: '2026-02-03', dateTime: '2026-02-03T10:00:00Z' },
      { dateTime: '2026-02-03T11:00:00Z' },
      'Invalid start time.',
    )
    eq('a refused create left nothing behind', await listed(), before)

    const id = String(obj(zulu.body).id)
    const patched = await api(`${events}/${id}`, 't1', {
      method: 'PATCH',
      body: JSON.stringify({ start: { dateTime: 'not-a-date' } }),
    })
    check('a patch to a malformed time is a 400', patched.status === 400, String(patched.status))
    const kept = await api(`${events}/${id}`, 't1')
    // The stored instant is untouched; the rendering is the calendar's, as
    // it is on every read (10:00Z is 18:00 in Asia/Hong_Kong).
    eq('and the stored event is unchanged', obj(kept.body).start ?? null, {
      dateTime: '2026-02-03T18:00:00+08:00',
      timeZone: 'Asia/Hong_Kong',
    })

    const window = await api(
      `${events}?timeMin=2026-02-03T00:00:00Z&timeMax=2026-02-04T00:00:00Z&orderBy=startTime`,
      't1',
    )
    eq(
      'a bounded, sorted list orders the three by instant',
      field(obj(window.body).items, 'summary'),
      ['zoned', 'zulu', 'offset'],
    )
    const fb = await post(`${rv}/calendar/v3/freeBusy`, 't1', {
      timeMin: '2026-02-03T00:00:00Z',
      timeMax: '2026-02-04T00:00:00Z',
      items: [{ id: 'primary' }],
    })
    eq(
      'and free/busy reports each as a finite block',
      arr(obj(obj(obj(fb.body).calendars).primary).busy).map(
        (b) => `${String(obj(b).start)}/${String(obj(b).end)}`,
      ),
      [
        '2026-02-03T08:00:00.000Z/2026-02-03T08:30:00.000Z',
        '2026-02-03T10:00:00.000Z/2026-02-03T11:00:00.000Z',
        '2026-02-03T10:30:00.000Z/2026-02-03T11:00:00.000Z',
      ],
    )

    // ---- the cached tenant world, and the four ways it can go stale
    //
    // Every check above already rides the cache. What they cannot see is it
    // going WRONG, which needs the sim IN THIS PROCESS: what these assert is
    // what the cache HOLDS, and a request answers from the world in its own
    // hand either way.
    const rw = `${at}/_run/rw`
    check('run rw seeds', (await reset(rw, seed)) === 200)
    await post(`${rw}/v1/documents`, 't1', { title: 'before-reset' })
    // Way one: /reset replaces the rows with no route involved, which is
    // what `Sim.afterReset` exists for.
    check('resetting run rw again', (await reset(rw, seed)) === 200)
    eq('a scoped reset drops the cached world', await fileNames(rw, 't1'), ['Recall Survey'])

    const home = await start(gwsSim, { fixtureRoot: FIXTURES })
    try {
      const at2 = home.endpoint
      check('the in-process sim seeds', (await reset(at2, seed)) === 200)
      const db = home.runtime.pool.sql(DEFAULT_RUN)
      const T = DEFAULT_TENANT

      // A malformed MIME boundary throws before minting. Check eviction
      // directly, alongside the mid-mutation throw in drivePersistenceHttp.
      await api(`${at2}/drive/v3/files`, T)
      check('a read left a world cached', cachedState(db, T) !== undefined)
      const headless = Buffer.from(
        'From: a@example.com\r\nTo: b@example.com\r\nSubject: boom\r\n' +
          'Content-Type: multipart/mixed\r\n\r\nbody\r\n',
        'utf8',
      )
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
      const boom = await post(`${at2}/gmail/v1/users/me/messages/send`, T, { raw: headless })
      check('a write route that throws is a 500', boom.status === 500, String(boom.status))
      check('and its half-applied world is evicted', cachedState(db, T) === undefined)

      // Way three: a read that missed can still be inside loadState when a
      // /reset drops the entry, or when a write that missed alongside it
      // flushes its own copy; see `Cached` in store/cache.ts.
      //
      // Driven by suspending a real load inside `withState`, because the
      // window needs a ~10ms load to outlive a ~100ms reset or write and a
      // race fired from a client would pass either way. The write arm goes
      // through the REAL write route, not the cache primitive under it.
      const stale = await loadState(db, T)
      dropState(db, T)
      const overtaken = await withState(db, T, async () => {
        await post(`${at2}/v1/documents`, T, { title: 'overtaking-write' })
        return stale
      })
      check('a load a write overtook still answers its own snapshot', overtaken === stale)
      check('but is not what stays cached', cachedState(db, T) !== stale)
      const named = await fileNames(at2, T)
      check(
        'and the write it was overtaken by survives',
        named.includes('overtaking-write'),
        named.join(','),
      )
      dropState(db, T)
      const dropped = await loadState(db, T)
      const raced = await withState(db, T, async () => {
        dropState(db, T)
        return dropped
      })
      check('a load a reset overtook answers its own snapshot too', raced === dropped)
      check('and leaves the cache empty rather than stale', cachedState(db, T) === undefined)
      // The positive control: every check above would also pass against a
      // `withState` that simply never installed anything.
      const fresh = await loadState(db, T)
      check(
        'while an uncontested load does install',
        (await withState(db, T, async () => fresh)) === fresh && cachedState(db, T) === fresh,
      )
    } finally {
      await home.close()
    }

    // ---- incremental Drive flushes and row-diffed non-Drive flushes
    //
    // After the first normalizing flush, Drive writes apply table-level deltas
    // (restoring contiguous `seq` on `beforeSqlRead`) and other tables diff
    // against the prior flush (store/save.ts). After each kind of write, the
    // normalized rows in SQLite must match what a full rewrite would write.
    const diffed = await start(gwsSim, { fixtureRoot: FIXTURES })
    try {
      const base = diffed.endpoint
      check('the diff flush sim seeds', (await reset(base, seed)) === 200)
      const db = diffed.runtime.pool.sql(DEFAULT_RUN)
      const T = DEFAULT_TENANT
      // Each table as a sorted set of rows with sorted keys: an ordered
      // table's order is its `seq` column, which is compared, and storage
      // order is not what a rewrite promises either. A surrogate `pk` is
      // the one column no world names.
      const render = (row: Record<string, unknown>): string =>
        JSON.stringify(
          Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1))),
          (_key, v: unknown) =>
            typeof v === 'bigint'
              ? v.toString()
              : v instanceof Uint8Array
                ? Buffer.from(v).toString('base64')
                : v,
        )
      const agree = (label: string): void => {
        gwsSim.beforeSqlRead?.(db, T)
        const world = cachedState(db, T)
        const built = world === undefined ? undefined : buildRows(T, world)
        const want: [string, string[]][] = []
        const have: [string, string[]][] = []
        for (const [name, model] of TABLES) {
          want.push([name, (built?.[name] ?? []).map((row) => render(row)).sort()])
          const rows = select<Record<string, unknown>>(db, model, 'tenant = ?', T)
          have.push([name, rows.map(({ pk: _pk, ...row }) => render(row)).sort()])
        }
        const cached = JSON.stringify(want)
        const stored = JSON.stringify(have)
        let at = 0
        while (at < cached.length && cached[at] === stored[at]) at += 1
        check(
          `after ${label}, SQLite holds the rows a rewrite would write`,
          world !== undefined && cached === stored,
          cached === stored
            ? ''
            : `rewrite …${cached.slice(at, at + 120)} stored …${stored.slice(at, at + 120)}`,
        )
      }
      const upload = async (body: string): Promise<string> => {
        const made = await api(`${base}/upload/drive/v3/files?uploadType=media`, T, {
          method: 'POST',
          body,
          headers: { 'Content-Type': 'text/plain' },
        })
        return String(obj(made.body).id)
      }
      const early = await upload('first one')
      check('a diff needs a flush to diff against', flushedRows(db, T) !== undefined)
      const middle = await upload('second one')
      const late = await upload('third one')
      await agree('uploads')
      await api(`${base}/upload/drive/v3/files/${early}?uploadType=media`, T, {
        method: 'PATCH',
        body: 'first one, rewritten',
        headers: { 'Content-Type': 'text/plain' },
      })
      await agree("an early file's new revision")
      await api(`${base}/drive/v3/files/${middle}`, T, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'renamed' }),
      })
      await agree('a rename')
      const folder = String(
        obj(
          (
            await post(`${base}/drive/v3/files`, T, {
              name: 'Folder',
              mimeType: 'application/vnd.google-apps.folder',
            })
          ).body,
        ).id,
      )
      await api(`${base}/drive/v3/files/${late}?addParents=${folder}`, T, {
        method: 'PATCH',
        body: '{}',
      })
      await agree('a move')
      await post(`${base}/drive/v3/files/${early}/permissions`, T, {
        role: 'reader',
        type: 'user',
        emailAddress: 'reader@example.com',
      })
      await agree('a permission')
      await post(`${base}/drive/v3/files/${early}/copy`, T, { name: 'copied' })
      await agree('a copy')
      await api(`${base}/drive/v3/files/${middle}`, T, { method: 'DELETE' })
      await agree('a delete')
      const opened = await fetch(`${base}/upload/drive/v3/files?uploadType=resumable`, {
        method: 'POST',
        body: JSON.stringify({ name: 'resumed.txt' }),
        headers: {
          'Content-Type': 'application/json',
          'X-Upload-Content-Type': 'text/plain',
          'x-simworld-tenant': T,
          Authorization: 'Bearer gws-integ-token',
        },
      })
      const session = opened.headers.get('location') ?? ''
      check('a resumable upload opens a session', opened.status === 200 && session !== '')
      const part = await api(session, T, {
        method: 'PUT',
        body: 'resumed ',
        headers: { 'Content-Range': 'bytes 0-7/*' },
      })
      check('a part short of the total is 308', part.status === 308)
      await agree('a resumable upload part way')
      const refused = async (range: string, body: string): Promise<number> =>
        (await api(session, T, { method: 'PUT', body, headers: { 'Content-Range': range } })).status
      check('a range that does not parse is 400', (await refused('bytes=8-11/12', 'once')) === 400)
      check('a range longer than its body is 400', (await refused('bytes 8-12/13', 'once')) === 400)
      check('a total short of what is held is 400', (await refused('bytes */4', '')) === 400)
      check('a status question with a body is 400', (await refused('bytes */12', 'x')) === 400)
      check('a reversed range is 400', (await refused('bytes 9-8/12', '')) === 400)
      const asked = await api(session, T, {
        method: 'PUT',
        body: '',
        headers: { 'Content-Range': 'bytes */12' },
      })
      check('a status question that names the total is 308', asked.status === 308)
      check('a total other than the one named is 400', (await refused('bytes */8', '')) === 400)
      const last = await api(session, T, {
        method: 'PUT',
        body: 'once',
        headers: { 'Content-Range': 'bytes 8-11/12' },
      })
      check('the last part makes the file', obj(last.body).name === 'resumed.txt')
      await agree('a resumable upload done')
      await post(`${base}/v1/documents`, T, { title: 'diffed doc' })
      const sheet = String(
        obj((await post(`${base}/v4/spreadsheets`, T, { properties: { title: 'diffed' } })).body)
          .spreadsheetId,
      )
      await api(
        `${base}/v4/spreadsheets/${sheet}/values/Sheet1!A1?valueInputOption=USER_ENTERED`,
        T,
        {
          method: 'PUT',
          body: JSON.stringify({ values: [['a', 'b']] }),
        },
      )
      await agree('a doc, a sheet and its cells')

      // Verify incremental writes do not rewrite untouched revisions or file rows.
      db.exec(`
        CREATE TEMP TABLE write_counts (op TEXT NOT NULL);
        CREATE TEMP TRIGGER count_file_ins AFTER INSERT ON DriveFile BEGIN INSERT INTO write_counts VALUES ('file_ins'); END;
        CREATE TEMP TRIGGER count_file_del AFTER DELETE ON DriveFile BEGIN INSERT INTO write_counts VALUES ('file_del'); END;
        CREATE TEMP TRIGGER count_parent_ins AFTER INSERT ON DriveParent BEGIN INSERT INTO write_counts VALUES ('parent_ins'); END;
        CREATE TEMP TRIGGER count_rev_ins AFTER INSERT ON Revision BEGIN INSERT INTO write_counts VALUES ('rev_ins'); END;
        CREATE TEMP TRIGGER count_rev_del AFTER DELETE ON Revision BEGIN INSERT INTO write_counts VALUES ('rev_del'); END;
        CREATE TEMP TRIGGER count_perm_ins AFTER INSERT ON Permission BEGIN INSERT INTO write_counts VALUES ('perm_ins'); END;
      `)
      const counts = (): Record<string, number> => {
        const out: Record<string, number> = {}
        for (const row of db
          .prepare('SELECT op, COUNT(*) AS n FROM write_counts GROUP BY op')
          .all() as { op: string; n: number }[]) {
          out[row.op] = row.n
        }
        db.exec('DELETE FROM write_counts')
        return out
      }
      const revTarget = await upload('v0')
      for (let i = 1; i <= 5; i += 1) {
        await api(`${base}/upload/drive/v3/files/${revTarget}?uploadType=media`, T, {
          method: 'PATCH',
          body: `v${String(i)}`,
          headers: { 'Content-Type': 'text/plain' },
        })
      }
      assert.deepEqual(counts(), { file_ins: 6, file_del: 5, parent_ins: 1, rev_ins: 6 })
      await api(`${base}/drive/v3/files/${revTarget}`, T, {
        method: 'PATCH',
        body: JSON.stringify({ name: 'meta-only' }),
      })
      assert.deepEqual(counts(), { file_ins: 1, file_del: 1 })
      await post(`${base}/drive/v3/files/${revTarget}/permissions`, T, {
        role: 'reader',
        type: 'user',
        emailAddress: 'counted@example.com',
      })
      assert.deepEqual(counts(), { perm_ins: 1 })
      assert.equal(
        (await api(`${base}/drive/v3/files/${revTarget}/revisions/nope`, T, { method: 'DELETE' }))
          .status,
        404,
      )
      assert.deepEqual(counts(), {})
      assert.equal(
        (
          await api(`${base}/drive/v3/files/${revTarget}/revisions/${revTarget}-r2`, T, {
            method: 'DELETE',
          })
        ).status,
        204,
      )
      assert.deepEqual(counts(), { rev_del: 1 })
      // Uploading after deleting an intermediate revision mints a fresh revision id.
      assert.equal(
        (
          await api(`${base}/upload/drive/v3/files/${revTarget}?uploadType=media`, T, {
            method: 'PATCH',
            body: 'v6-after-delete',
            headers: { 'Content-Type': 'text/plain' },
          })
        ).status,
        200,
      )
      assert.deepEqual(counts(), { file_ins: 1, file_del: 1, rev_ins: 1 })
      const reloadedRev = (await loadState(db, T)).files.get(revTarget)
      assert.equal(reloadedRev?.content.toString('utf8'), 'v6-after-delete')
      assert.equal(reloadedRev?.revisions.at(-1)?.id, `${revTarget}-r7`)
      // Large numeric revision suffixes must increment accurately past MAX_SAFE_INTEGER.
      const bigFile = createDriveItem(
        cachedState(db, T)!,
        'big-rev',
        'text/plain',
        [],
        Buffer.from('hi'),
      )
      bigFile.revisions[0]!.id = `${bigFile.id}-r9007199254740992`
      await saveState(db, T, cachedState(db, T)!, flushedRows(db, T), true)
      dropState(db, T)
      assert.equal(
        (
          await api(`${base}/upload/drive/v3/files/${bigFile.id}?uploadType=media`, T, {
            method: 'PATCH',
            body: 'hi-2',
            headers: { 'Content-Type': 'text/plain' },
          })
        ).status,
        200,
      )
      assert.equal(
        (await loadState(db, T)).files.get(bigFile.id)?.revisions.at(-1)?.id,
        `${bigFile.id}-r9007199254740993`,
      )
      assert.equal(
        (await api(`${base}/drive/v3/files/${bigFile.id}`, T, { method: 'DELETE' })).status,
        204,
      )
      // Pinned ids matching a generator prefix must not be overwritten by shared-drive or slides creation.
      assert.equal(
        (await post(`${base}/drive/v3/files`, T, { id: 'drive0001', name: 'pinned' })).status,
        200,
      )
      assert.equal(
        (await post(`${base}/drive/v3/files`, T, { id: 'pres0001', name: 'pinned-pres' })).status,
        200,
      )
      const slideCreated = await post(`${base}/v1/presentations`, T, { title: 'Deck' })
      assert.equal(slideCreated.status, 200)
      assert.notEqual(obj(slideCreated.body).presentationId, 'pres0001')
      assert.equal(
        (await api(`${base}/drive/v3/files/pres0001`, T, { method: 'DELETE' })).status,
        204,
      )
      assert.equal(
        (
          await api(`${base}/upload/drive/v3/files/drive0001?uploadType=media`, T, {
            method: 'PATCH',
            body: 'pinned-body',
            headers: { 'Content-Type': 'text/plain' },
          })
        ).status,
        200,
      )
      assert.equal(
        (
          await post(`${base}/drive/v3/files/drive0001/permissions`, T, {
            role: 'reader',
            type: 'user',
            emailAddress: 'pinned@example.com',
          })
        ).status,
        200,
      )
      const sharedDrive = await post(`${base}/drive/v3/drives`, T, { name: 'Team' })
      assert.equal(sharedDrive.status, 200)
      assert.notEqual(obj(sharedDrive.body).id, 'drive0001')
      const pinnedReloaded = (await loadState(db, T)).files.get('drive0001')
      assert.equal(pinnedReloaded?.name, 'pinned')
      assert.equal(pinnedReloaded?.content.toString('utf8'), 'pinned-body')
      // Same-flush remove + recreate must clear prior child rows rather than resurrecting them.
      const cached = cachedState(db, T)
      assert.ok(cached)
      const prevFlushed = flushedRows(db, T)
      assert.ok(prevFlushed)
      cached.removeFile('drive0001')
      const replaced = createDriveItem(
        cached,
        'recreated',
        FOLDER_MIME,
        [],
        Buffer.alloc(0),
        'drive0001',
      )
      const nextFlushed = await saveState(db, T, cached, prevFlushed, true)
      assert.ok(nextFlushed.needsNumbering)
      const replacedReloaded = (await loadState(db, T)).files.get(replaced.id)
      assert.equal(replacedReloaded?.name, 'recreated')
      assert.deepEqual(replacedReloaded?.revisions, [])
      assert.deepEqual(replacedReloaded?.permissions, [])
      dropState(db, T)
      assert.equal((await api(`${base}/drive/v3/files/drive0001`, T)).status, 200)
      assert.equal((await api(`${base}/drive/v3/files/generateIds?count=2`, T)).status, 200)
      assert.equal(flushedRows(db, T)?.needsNumbering, false)
      counts()
      await agree('counted incremental revision, metadata and permission writes')
      db.exec(`
        DROP TRIGGER count_file_ins;
        DROP TRIGGER count_file_del;
        DROP TRIGGER count_parent_ins;
        DROP TRIGGER count_rev_ins;
        DROP TRIGGER count_rev_del;
        DROP TRIGGER count_perm_ins;
        DROP TABLE write_counts;
      `)

      const prior = await upload('survives')
      const before = await loadState(db, T)
      db.exec(`CREATE TEMP TRIGGER refuse_file BEFORE INSERT ON DriveFile
               BEGIN SELECT RAISE(ABORT, 'refused by test'); END`)
      const failed = await api(`${base}/upload/drive/v3/files/${prior}?uploadType=media`, T, {
        method: 'PATCH',
        body: 'must roll back',
        headers: { 'Content-Type': 'text/plain' },
      })
      db.exec('DROP TRIGGER refuse_file')
      assert.equal(failed.status, 500)
      assert.deepEqual(buildRows(T, await loadState(db, T)), buildRows(T, before))
      assert.equal((await api(`${base}/drive/v3/files/${prior}?alt=media`, T)).body, 'survives')
      check('a failed incremental transaction preserves prior writes and counters', true)
    } finally {
      await diffed.close()
    }

    const bulk = await start(gwsSim, { fixtureRoot: FIXTURES })
    try {
      await reset(bulk.endpoint, seed)
      const db = bulk.runtime.pool.sql(DEFAULT_RUN)
      const st = await loadState(db, 't1')
      const file = createDriveItem(
        st,
        'large workbook',
        'application/vnd.google-apps.spreadsheet',
        [],
      )
      const tab = newTab(0, 'Data', 20_001, 1)
      const samples = ['', 'quote" and apostrophe\'', 'line\nfeed', '音楽', '\\', '\u0000']
      for (let row = 0; row < 20_001; row += 1)
        tab.cells.set(`${String(row)},0`, samples[row % samples.length] ?? '')
      tab.props.set('10000,0', { userEnteredFormat: { textFormat: { bold: true } } })
      tab.cells.delete('10001,0')
      tab.props.set('10001,0', { note: 'formatted, no value' })
      const formulas = newTab(1, 'Formulas')
      writeValues(wholeTab(formulas), [[2, '=A1*5', '=1+1', '007', true]], 0)
      writeValues({ ...wholeTab(formulas), startCol: 2 }, [['=1+1', '007']], 0, 'RAW')
      st.sheets.set(file.id, { title: file.name, tabs: [tab, formulas], nextSheetId: 2 })
      await saveState(db, 't1', st)
      const restored = await loadState(db, 't1')
      check(
        'bulk cell persistence preserves text across chunk boundaries',
        isDeepStrictEqual(restored.sheets.get(file.id)?.tabs[0]?.cells, tab.cells),
      )
      check(
        'bulk cell persistence preserves formats, a formatted blank cell included',
        isDeepStrictEqual(restored.sheets.get(file.id)?.tabs[0]?.props, tab.props),
      )
      const restoredFormulas = restored.sheets.get(file.id)?.tabs[1]
      assert.ok(restoredFormulas)
      assert.deepEqual(
        rangeValues(wholeTab(restoredFormulas), [restoredFormulas], 'UNFORMATTED_VALUE'),
        [[2, 10, '=1+1', '007', true]],
      )
      assert.deepEqual(rangeValues(wholeTab(restoredFormulas), [restoredFormulas], 'FORMULA'), [
        [2, '=A1*5', '=1+1', '007', true],
      ])
      check('formula and RAW value types survive database reload', true)
      tab.cells.set('00,0', 'duplicate primary key')
      let refusal = ''
      try {
        await saveState(db, 't1', st)
      } catch (err) {
        refusal = err instanceof Error ? err.message : String(err)
      }
      check(
        'an invalid bulk cell write fails on the composite key',
        refusal.includes('UNIQUE constraint failed'),
        refusal.replaceAll('\n', ' ').trim().slice(0, 160),
      )
      const rolledBack = await loadState(db, 't1')
      check(
        'a failed bulk write restores the entire previous workbook',
        isDeepStrictEqual(rolledBack.sheets, restored.sheets),
      )
      await bulk.runtime.reset({ tenants: ['t2'], fixture: 'v1' })
      await bulk.runtime.reset({ tenants: ['t1'], fixture: 'v1' })
      const counted = bulk.runtime.pool.sql(DEFAULT_RUN)
      check(
        'reset clears a large workbook through the shared engine',
        count(counted, 'SheetCell', 'tenant = ?', 't1') === 0,
      )
      check('reset retains another tenant', count(counted, 'Meta', 'tenant = ?', 't2') === 1)
    } finally {
      await bulk.close()
    }

    // Way four: keyed by the run's connection, not its name, so two servers in
    // ONE process cannot reach each other's worlds. A map keyed by
    // `run|tenant` passes every other check here and fails this one.
    const a = await start(gwsSim, { fixtureRoot: FIXTURES })
    const b = await start(gwsSim, { fixtureRoot: FIXTURES })
    try {
      check('two in-process sims seed the same run name', (await reset(a.endpoint, seed)) === 200)
      check('both of them', (await reset(b.endpoint, seed)) === 200)
      await post(`${a.endpoint}/v1/documents`, 't1', { title: 'only-in-a' })
      eq('a world belongs to one runtime', await fileNames(b.endpoint, 't1'), ['Recall Survey'])
      eq('and the other runtime kept its own', await fileNames(a.endpoint, 't1'), [
        'Recall Survey',
        'only-in-a',
      ])
    } finally {
      await a.close()
      await b.close()
    }

    // ---- a read route must never be the only place a counter moved
    check(
      'no read route dropped a clock or counter advance',
      !sim.stderr().includes('read route advanced'),
      sim.stderr().slice(0, 200),
    )
    process.stdout.write(`gws selftest: ${String(checks)} checks passed\n`)
  } finally {
    sim.child.kill('SIGTERM')
  }
}

async function testCredentialRuns(): Promise<void> {
  const pattern = '^draw:(?<run>[^:]+):(?<tenant>[^:]+)$'
  const home = await start(
    {
      ...gwsSim,
      config: { ...gwsSim.config, runTokenPattern: pattern },
      routes: () => gwsRoutes(pattern),
    },
    { fixtureRoot: FIXTURES },
  )
  try {
    for (const run of ['a', 'b']) await home.runtime.reset({ run, tenants: ['ws'] })
    const exchange = await fetch(`${home.endpoint}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: 'id',
        client_secret: 'secret',
        refresh_token: 'draw:a:ws',
      }),
    })
    assert.equal(exchange.status, 200)
    const { access_token: token } = (await exchange.json()) as { access_token: string }
    assert.equal(token, 'draw:a:ws')
    const made = await fetch(`${home.endpoint}/drive/v3/files`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'only-in-a', mimeType: 'text/plain' }),
    })
    assert.equal(made.status, 200)
    for (const run of ['a', 'b']) {
      const refreshed = await fetch(`${home.endpoint}/token`, {
        method: 'POST',
        body: new URLSearchParams({ refresh_token: `draw:${run}:ws` }),
      })
      assert.equal(refreshed.status, 200)
      const files = (await (
        await fetch(`${home.endpoint}/drive/v3/files`, {
          headers: { Authorization: `Bearer draw:${run}:ws` },
        })
      ).json()) as { files: { name: string }[] }
      assert.equal(
        files.files.some((file) => file.name === 'only-in-a'),
        run === 'a',
      )
    }
    // A credential opens the world it was exchanged in and no other.
    assert.equal(
      (
        await fetch(`${home.endpoint}/_run/b/drive/v3/files`, {
          headers: { Authorization: 'Bearer draw:a:ws' },
        })
      ).status,
      401,
    )
    assert.equal(
      (
        await fetch(`${home.endpoint}/drive/v3/files`, {
          headers: { Authorization: 'Bearer draw:a:ws', 'x-simworld-tenant': 'other' },
        })
      ).status,
      401,
    )
    // Credential routing exchanges its own credentials, not any string.
    const invented = await fetch(`${home.endpoint}/token`, {
      method: 'POST',
      body: new URLSearchParams({ refresh_token: 'invented' }),
    })
    assert.equal(invented.status, 400)
    process.stdout.write('gws credential run regressions passed\n')
  } finally {
    await home.close()
  }
}

// Each tab's properties in a spreadsheet a create answered.
function props(made: Obj): Obj[] {
  return arr(made.sheets).map((one) => obj(obj(one).properties))
}

// The shared world's document's permission `id`.
function perm(id: string): string {
  return `/drive/v3/files/doc/permissions/${id}`
}

type Answer = { status: number; body: Obj }

// A sim whose keys name the person holding them; a `who` with no address is a key as it stands.
async function keyedSim(): Promise<{
  home: Awaited<ReturnType<typeof start>>
  as: (who: string, method: string, path: string, body?: JsonValue) => Promise<Answer>
}> {
  const pattern = '^(?<run>default):\\S+@\\S+$'
  const home = await start(
    {
      ...gwsSim,
      config: { ...gwsSim.config, runTokenPattern: pattern },
      routes: () => gwsRoutes(pattern),
    },
    { fixtureRoot: FIXTURES },
  )
  const as = async (
    who: string,
    method: string,
    path: string,
    body?: JsonValue,
  ): Promise<Answer> => {
    const key = who.includes('@') ? `default:${who}` : who
    const answer = await fetch(`${home.endpoint}${path}`, {
      method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await answer.text()
    return { status: answer.status, body: text === '' ? {} : (JSON.parse(text) as Obj) }
  }
  return { home, as }
}

// A key that ends in an address makes its request that person's: they see what
// is theirs or shared with them, and change only what they may.
async function testSharedWorld(): Promise<void> {
  const { home, as } = await keyedSim()
  const [ana, ben, eve] = ['ana.ruiz@acme.test', 'ben.low@acme.test', 'eve@other.test']
  const names = async (who: string): Promise<string[]> =>
    field((await as(who, 'GET', '/drive/v3/files')).body.files, 'name').sort()
  try {
    const times = { createdTime: '2026-01-01T00:00:00Z', modifiedTime: '2026-01-01T00:00:00Z' }
    const rows = {
      driveFiles: [
        { id: 'fol', name: 'Plans', mimeType: 'application/vnd.google-apps.folder', ...times },
        { id: 'doc', name: 'Budget', mimeType: 'application/vnd.google-apps.document', ...times },
        { id: 'own', name: 'Diary', mimeType: 'text/plain', ...times },
        { id: 'orphan', name: 'Orphan', mimeType: 'text/plain', ...times },
      ],
      driveParents: [
        { childId: 'fol', parentId: 'root' },
        { childId: 'doc', parentId: 'fol' },
        { childId: 'own', parentId: 'root' },
        { childId: 'orphan', parentId: 'root' },
      ],
      permissions: [
        ...['fol', 'doc', 'own'].map((id) => ({
          id: `o-${id}`,
          fileId: id,
          role: 'owner',
          type: 'user',
          emailAddress: ana,
        })),
        { id: 'd-fol', fileId: 'fol', role: 'reader', type: 'domain', domain: 'acme.test' },
      ],
      docs: [{ id: 'doc', title: 'Budget' }],
      docTabs: [{ documentId: 'doc', tabId: 't.0', title: 'Tab 1', text: 'rent\n' }],
    }
    const loaded = await fetch(`${home.endpoint}/_world/rows`, {
      method: 'PUT',
      body: JSON.stringify(rows),
    })
    assert.equal(loaded.status, 200, await loaded.text())
    const integ = 'integ@example.com'
    for (const who of [ana, ben, eve, integ]) {
      const body = new URLSearchParams({ refresh_token: `default:${who}` })
      assert.equal((await fetch(`${home.endpoint}/token`, { method: 'POST', body })).status, 200)
    }

    assert.deepEqual(await names(ana), ['Budget', 'Diary', 'Plans'])
    assert.deepEqual(await names(ben), ['Budget', 'Plans'], 'a folder shares what is in it')
    assert.deepEqual(await names(eve), [])
    const children = '/drive/v3/files?q=' + encodeURIComponent("'fol' in parents")
    assert.deepEqual(field((await as(ben, 'GET', children)).body.files, 'name'), ['Budget'])
    assert.deepEqual(field((await as(eve, 'GET', children)).body.files, 'name'), [])
    assert.equal((await as(ben, 'GET', '/drive/v3/files/own')).status, 404)
    const orphan = await as(integ, 'GET', '/drive/v3/files/orphan?fields=ownedByMe')
    assert.equal(orphan.body.ownedByMe, true, "an ownerless file is the world's own account's")
    assert.equal((await as(eve, 'GET', '/drive/v3/files/orphan')).status, 404)
    const folder = await as(ben, 'GET', '/drive/v3/files/fol?fields=capabilities')
    const can = obj(folder.body.capabilities)
    assert.deepEqual([can.canListChildren, can.canEdit, can.canTrash], [true, false, false])
    assert.equal((await as(ben, 'GET', '/v1/documents/doc')).status, 200)
    assert.equal((await as(eve, 'GET', '/v1/documents/doc')).status, 403)

    const insert = { requests: [{ insertText: { location: { index: 1 }, text: 'July ' } }] }
    const edit = '/v1/documents/doc:batchUpdate'
    assert.equal((await as(ben, 'POST', edit, insert)).status, 403, 'a reader changes nothing')
    assert.equal((await as(ben, 'POST', '/drive/v3/files/doc/copy', {})).status, 200)
    const share = { role: 'writer', type: 'user', emailAddress: ben }
    const shared = await as(ana, 'POST', '/drive/v3/files/doc/permissions', share)
    assert.equal(shared.status, 200)
    const bens = String(shared.body.id)
    const now = '2026-07-01T17:00:00.000Z'
    await fetch(`${home.endpoint}/_world/clock`, { method: 'POST', body: JSON.stringify({ now }) })
    assert.equal((await as(ben, 'POST', edit, insert)).status, 200)
    assert.equal((await as(ben, 'DELETE', '/drive/v3/files/doc')).status, 403)
    assert.equal((await as(ben, 'DELETE', '/drive/v3/files/%64oc')).status, 403, 'however spelled')

    const { body } = await as(ana, 'GET', '/drive/v3/files/doc?fields=*')
    assert.equal(obj(body.lastModifyingUser).displayName, 'Ben Low')
    assert.equal(body.ownedByMe, true)
    assert.equal(body.shared, true, "shared through its folder's domain permission")
    assert.ok(
      String(body.modifiedTime) >= now,
      `on the engine's clock: ${String(body.modifiedTime)}`,
    )
    const made = await as(ben, 'POST', '/drive/v3/files', { name: 'Notes', mimeType: 'text/plain' })
    assert.equal(made.status, 200)
    assert.ok(!(await names(ana)).includes('Notes'), 'a new file is its maker alone')

    const sheet = async (who: string): Promise<string> =>
      String(
        (await as(who, 'POST', '/v4/spreadsheets', { properties: { title: who } })).body
          .spreadsheetId,
      )
    const [anas, benSheet] = [await sheet(ana), await sheet(ben)]
    const copyTo = (id: string, to: string): Promise<{ status: number; body: Obj }> =>
      as(ben, 'POST', `/v4/spreadsheets/${id}/sheets/0:copyTo`, { destinationSpreadsheetId: to })
    assert.equal((await copyTo(benSheet, anas)).status, 403, "no copy lands in another's sheet")
    const reader = { role: 'reader', type: 'user', emailAddress: ben }
    assert.equal((await as(ana, 'POST', `/drive/v3/files/${anas}/permissions`, reader)).status, 200)
    assert.equal((await copyTo(anas, benSheet)).status, 200, 'reading the source is enough')
    const sneak = `/v4/spreadsheets/${anas}/values/Sheet1!A1:copyTo?valueInputOption=RAW`
    assert.equal(
      (await as(ben, 'PUT', sneak, { values: [['x']] })).status,
      403,
      'a write is no copy',
    )

    const tabs = async (sheets: JsonValue[]): Promise<{ status: number; body: Obj }> =>
      as(ana, 'POST', '/v4/spreadsheets', { properties: { title: 'tabs' }, sheets })
    const titled = await tabs([
      { properties: { title: 'Sheet2' } },
      { properties: {} },
      { properties: { title: '' } },
    ])
    assert.deepEqual(
      props(titled.body).map((one) => one.title),
      ['Sheet2', 'Sheet3', 'Sheet4'],
      'a tab with no title takes a name no other tab holds',
    )
    const kept = await tabs([
      { properties: { sheetId: 42, title: 'A' } },
      { properties: { title: 'B' } },
    ])
    assert.deepEqual(
      props(kept.body).map((one) => one.sheetId),
      [42, 1],
    )
    const sheetsNamedTabs = async (): Promise<number> =>
      (await names(ana)).filter((name) => name === 'tabs').length
    const before = await sheetsNamedTabs()
    const twice = await tabs([{ properties: { title: 'A' } }, { properties: { title: 'A' } }])
    assert.equal(twice.status, 400)
    assert.equal(await sheetsNamedTabs(), before, 'a refused create leaves no file')

    const token = String(
      (await as(ana, 'GET', '/drive/v3/changes/startPageToken')).body.startPageToken,
    )
    assert.equal((await as(ana, 'PATCH', '/drive/v3/files/own', { trashed: true })).status, 200)
    assert.ok((await names(ana)).includes('Diary'), 'files.list includes trash by default')
    assert.ok(!(await names(ben)).includes('Diary'), 'trash keeps its access rules')
    const active = await as(ana, 'GET', '/drive/v3/files?q=trashed%3Dfalse')
    assert.equal(active.status, 200)
    assert.ok(!field(active.body.files, 'name').includes('Diary'))
    const trash = await as(ana, 'GET', '/drive/v3/files?q=trashed%3Dtrue')
    assert.equal(trash.status, 200)
    assert.deepEqual(field(trash.body.files, 'name'), ['Diary'])
    assert.equal((await as(ben, 'DELETE', '/drive/v3/files/trash')).status, 204)
    assert.equal(
      (await as(ana, 'GET', '/drive/v3/files/own')).status,
      200,
      "another's trash keeps it",
    )
    assert.equal((await as(ana, 'DELETE', '/drive/v3/files/trash')).status, 204)
    assert.equal((await as(ana, 'GET', '/drive/v3/files/own')).status, 404)
    const removed = async (who: string): Promise<string[]> =>
      arr((await as(who, 'GET', `/drive/v3/changes?pageToken=${token}&fields=*`)).body.changes)
        .filter((change) => obj(change).removed === true)
        .map((change) => String(obj(change).fileId))
    assert.deepEqual(await removed(ana), ['own'])
    assert.deepEqual(await removed(ben), [], 'a removal shows only to who could read the file')

    assert.equal((await as(ben, 'PATCH', perm(bens), { role: 'owner' })).status, 403, 'a writer')
    assert.equal((await as(ana, 'PATCH', perm('o-doc'), { role: 'writer' })).status, 403)
    assert.equal((await as(ana, 'DELETE', perm('o-doc'))).status, 403, 'the owner stays one')
    assert.equal((await as(ana, 'PATCH', perm(bens), { role: 'owner' })).status, 200)
    assert.equal((await as(ben, 'GET', perm(bens))).status, 200, "the new owner's id still reads")
    const listed = await as(ben, 'GET', '/drive/v3/files/doc/permissions?fields=*')
    const roles = Object.fromEntries(
      arr(listed.body.permissions).map((p) => [String(obj(p).emailAddress), String(obj(p).role)]),
    )
    assert.deepEqual([roles[ana], roles[ben]], ['writer', 'owner'], 'one owner, handed on')

    const handed = await as(integ, 'POST', '/drive/v3/files/orphan/permissions', {
      role: 'owner',
      type: 'user',
      emailAddress: ben,
    })
    assert.equal(handed.status, 200)
    const mine = await as(ben, 'GET', '/drive/v3/files/orphan?fields=ownedByMe')
    assert.equal(mine.body.ownedByMe, true)
    const stays = await as(integ, 'GET', '/drive/v3/files/orphan?fields=capabilities')
    assert.equal(stays.status, 200, 'the implicit owner keeps the file it handed on')
    assert.equal(obj(stays.body.capabilities).canEdit, true, 'as a writer')

    const root = await as(ben, 'GET', '/drive/v3/files/root?fields=ownedByMe,owners,capabilities')
    assert.equal(root.body.ownedByMe, true, "My Drive is the caller's own")
    assert.deepEqual(field(root.body.owners, 'emailAddress'), [ben])
    assert.equal(obj(root.body.capabilities).canEdit, true)
    const discovery = await as(ben, 'POST', '/drive/v3/files/doc/permissions', {
      type: 'anyone',
      role: 'reader',
      allowFileDiscovery: true,
    })
    assert.equal(discovery.status, 200)
    assert.deepEqual(field((await as(eve, 'GET', children)).body.files, 'name'), ['Budget'])

    // A resumable session answers only whoever opened it: the sim counts its
    // ids, so another person could otherwise finish one they only guessed.
    // The length it opened with is the file's, which a part cannot change.
    const opened = await fetch(`${home.endpoint}/upload/drive/v3/files?uploadType=resumable`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer default:${ana}`,
        'Content-Type': 'application/json',
        'X-Upload-Content-Length': '6',
      },
      body: JSON.stringify({ name: 'Staged' }),
    })
    const session = opened.headers.get('location') ?? ''
    const put = (who: string): Promise<Response> =>
      fetch(session, {
        method: 'PUT',
        headers: { Authorization: `Bearer default:${who}`, 'Content-Range': 'bytes 0-5/6' },
        body: 'staged',
      })
    assert.equal((await put(ben)).status, 404, "another's session is not there")
    const shorter = await fetch(session, {
      method: 'PUT',
      headers: { Authorization: `Bearer default:${ana}`, 'Content-Range': 'bytes 0-4/5' },
      body: 'stage',
    })
    assert.equal(shorter.status, 400, 'a total other than the length it opened with')
    const longer = await fetch(session, {
      method: 'PUT',
      headers: { Authorization: `Bearer default:${ana}`, 'Content-Range': 'bytes 0-7/*' },
      body: 'stagedxx',
    })
    assert.equal(longer.status, 400, 'a part past the length it opened with, its total open')
    assert.equal((await put(ana)).status, 200, 'its opener finishes it')
    assert.ok((await names(ana)).includes('Staged'), 'as hers')
    assert.ok(!(await names(ben)).includes('Staged'), 'not shared with him')
    process.stdout.write('gws shared world regressions passed\n')
  } finally {
    await home.close()
  }
}

// A Docs batch moves the document a revision on and answers with it; one
// whose writeControl names a revision that is not the latest writes nothing.
async function testDocsRevisions(): Promise<void> {
  const home = await start(gwsSim, { fixtureRoot: FIXTURES })
  try {
    const at = home.endpoint
    const made = await post(`${at}/v1/documents`, 'default', { title: 'Plan' })
    const id = String(obj(made.body).documentId)
    const batch = `${at}/v1/documents/${id}:batchUpdate`
    const insert = (text: string): JsonValue[] => [{ insertText: { text, location: { index: 1 } } }]
    const read = async (): Promise<Obj> =>
      obj((await api(`${at}/v1/documents/${id}`, 'default')).body)
    assert.equal((await read()).revisionId, 'rev-0')
    const first = await post(batch, 'default', {
      requests: insert('one '),
      writeControl: { requiredRevisionId: 'rev-0' },
    })
    assert.deepEqual(obj(first.body).writeControl, { requiredRevisionId: 'rev-1' })
    assert.equal((await read()).revisionId, 'rev-1')
    const stale = await post(batch, 'default', {
      requests: insert('two '),
      writeControl: { requiredRevisionId: 'rev-0' },
    })
    assert.equal(stale.status, 400)
    assert.equal(
      String(obj(obj(stale.body).error).message),
      'The required revision ID is not the latest revision of the document; the request was not processed.',
    )
    const refused = [
      { requiredRevisionId: 'rev-1', targetRevisionId: 'rev-1' },
      { requiredRevisionId: '' },
      { revision: 'rev-1' },
    ]
    for (const writeControl of refused) {
      const answer = await post(batch, 'default', { requests: insert('x'), writeControl })
      assert.equal(answer.status, 400, JSON.stringify(writeControl))
    }
    assert.equal((await read()).revisionId, 'rev-1', 'refused batches write nothing')
    const target = await post(batch, 'default', {
      requests: insert('three '),
      writeControl: { targetRevisionId: 'rev-0' },
    })
    const bare = await post(batch, 'default', { requests: insert('four ') })
    assert.deepEqual(
      [obj(target.body).writeControl, obj(bare.body).writeControl],
      [{ requiredRevisionId: 'rev-2' }, { requiredRevisionId: 'rev-3' }],
    )
    const copied = await post(`${at}/drive/v3/files/${id}/copy`, 'default', { name: 'Copy' })
    const copy = obj(
      (await api(`${at}/v1/documents/${String(obj(copied.body).id)}`, 'default')).body,
    )
    assert.equal(copy.revisionId, 'rev-0', 'a copy starts its own revisions')
    process.stdout.write('  ok   docs revisions: writeControl, refusals, copies\n')
  } finally {
    await home.close()
  }
}

async function testAuthentication(): Promise<void> {
  const home = await start(gwsSim, { fixtureRoot: FIXTURES })
  try {
    const made = await post(`${home.endpoint}/v4/spreadsheets`, 'default', {
      properties: { title: 'private' },
    })
    assert.equal(made.status, 200)
    const id = String(obj(made.body).spreadsheetId)
    const values = `${home.endpoint}/v4/spreadsheets/${id}/values/Sheet1!A1?valueInputOption=RAW`
    assert.equal(
      (
        await api(values, 'default', {
          method: 'PUT',
          body: JSON.stringify({ values: [['secret']] }),
        })
      ).status,
      200,
    )
    for (const authorization of ['', 'Bearer nope', 'Basic nope', 'Bearer']) {
      for (const method of ['GET', 'PUT']) {
        const response = await fetch(values, {
          method,
          headers: {
            ...(authorization === '' ? {} : { Authorization: authorization }),
            'Content-Type': 'application/json',
          },
          ...(method === 'PUT' ? { body: JSON.stringify({ values: [['overwritten']] }) } : {}),
        })
        assert.equal(response.status, authorization === '' ? 403 : 401)
        const body = (await response.json()) as { error: { code: number; status: string } }
        assert.equal(body.error.code, response.status)
        assert.equal(
          body.error.status,
          authorization === '' ? 'PERMISSION_DENIED' : 'UNAUTHENTICATED',
        )
      }
    }
    assert.deepEqual(obj((await api(values, 'default')).body).values, [['secret']])
    for (const path of [
      '/drive/v3/files',
      '/gmail/v1/users/me/messages',
      '/calendar/v3/calendars/primary/events',
      '/v1/documents/missing',
      '/v1/presentations/missing',
      '/v1/forms/missing',
    ]) {
      assert.equal((await fetch(`${home.endpoint}${path}`)).status, 403)
      assert.equal(
        (await fetch(`${home.endpoint}${path}`, { headers: { Authorization: 'Bearer nope' } }))
          .status,
        401,
      )
    }
    // A refresh token the sim never issued is not exchanged, so the bearer a
    // caller spells from it opens nothing either.
    const invented = await fetch(`${home.endpoint}/token`, {
      method: 'POST',
      body: new URLSearchParams({ refresh_token: 'test-refresh' }),
    })
    assert.equal(invented.status, 400)
    assert.equal(obj((await invented.json()) as JsonValue).error, 'invalid_grant')
    assert.equal(
      (await fetch(values, { headers: { Authorization: 'Bearer test-refresh' } })).status,
      401,
    )
    const exchange = await fetch(`${home.endpoint}/token`, {
      method: 'POST',
      body: new URLSearchParams({ refresh_token: 'gws-integ-token' }),
    })
    assert.equal(exchange.status, 200)
    const token = String(obj((await exchange.json()) as JsonValue).access_token)
    assert.equal(
      (await fetch(values, { headers: { Authorization: `Bearer ${token}` } })).status,
      200,
    )
    assert.equal((await fetch(`${home.endpoint}/token`, { method: 'POST' })).status, 400)
    process.stdout.write('gws authentication regressions passed\n')
  } finally {
    await home.close()
  }
}

function raw(headers: Record<string, string>, type = ''): string {
  const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`)
  return Buffer.from(`${lines.join('')}${type}\r\nhello\r\n`).toString('base64url')
}

function head(msg: Obj, name: string): string | undefined {
  const all = arr(obj(msg.payload).headers).map(obj)
  const values = all.filter((h) => String(h.name).toLowerCase() === name).map((h) => h.value)
  assert.ok(values.length < 2, `${name} appears once`)
  return values[0] === undefined ? undefined : String(values[0])
}

function labels(msg: Obj): string[] {
  return arr(msg.labelIds).map(String).sort()
}

// Sending, delivery and threading are checked against what real Gmail did on 2026-12-21.
async function testMailboxes(): Promise<void> {
  const { home, as } = await keyedSim()
  const [carlos, teresa, eve, dan] = ['carlos', 'teresa', 'eve', 'dan'].map(
    (name) => `${name}@acme.test`,
  ) as [string, string, string, string]
  const [brook, stranger, integ] = ['b.rook@gmail.com', 'zoe@acme.test', 'integ@example.com']
  const nameless = 'gws-integ-token'
  const box = '/gmail/v1/users/me'
  const add = (rows: JsonValue): Promise<Response> =>
    fetch(`${home.endpoint}/_world/rows`, { method: 'POST', body: JSON.stringify(rows) })
  const read = async (who: string, id: JsonValue | undefined): Promise<Obj> =>
    (await as(who, 'GET', `${box}/messages/${String(id)}`)).body
  const send = async (
    who: string,
    headers: Record<string, string>,
    threadId?: JsonValue,
  ): Promise<Obj> => {
    const body = { raw: raw(headers), ...(threadId === undefined ? {} : { threadId }) }
    const sent = await as(who, 'POST', `${box}/messages/send`, body)
    assert.equal(sent.status, 200, JSON.stringify(sent.body))
    return read(who, sent.body.id)
  }
  const find = async (who: string, q = 'in:anywhere'): Promise<Obj[]> => {
    const listed = await as(who, 'GET', `${box}/messages?q=${encodeURIComponent(q)}`)
    assert.equal(listed.status, 200)
    return Promise.all(field(listed.body.messages, 'id').map((id) => read(who, id)))
  }
  const newest = async (who: string, q?: string): Promise<Obj> => (await find(who, q))[0] ?? {}
  const historyId = async (who: string): Promise<JsonValue | undefined> =>
    (await as(who, 'GET', `${box}/profile`)).body.historyId
  const ARRIVED = ['CATEGORY_PERSONAL', 'INBOX', 'UNREAD']
  try {
    const time = 1_767_225_600_000
    const loaded = await add({
      gmailUsers: [carlos, teresa, eve, dan, brook].map((email) => ({ email })),
      labels: [{ id: 'leases', mailbox: eve, name: 'Leases', type: 'user' }],
      messages: [
        { id: 'seeded', mailbox: eve, threadId: 'seeded', internalDate: time, bodyText: 'rent' },
      ],
      messageHeaders: [
        { messageId: 'seeded', name: 'Subject', value: 'Rent' },
        { messageId: 'seeded', name: 'Message-ID', value: '<seeded@acme.test>' },
      ],
      messageLabels: [{ messageId: 'seeded', labelId: 'leases' }],
    })
    assert.equal(loaded.status, 200, await loaded.text())
    for (const who of [carlos, teresa, eve, dan, brook, stranger, integ]) {
      const body = new URLSearchParams({ refresh_token: `default:${who}` })
      assert.equal((await fetch(`${home.endpoint}/token`, { method: 'POST', body })).status, 200)
    }

    const refused = await as(stranger, 'GET', `${box}/profile`)
    assert.deepEqual([refused.status, obj(refused.body.error).status], [401, 'UNAUTHENTICATED'])
    assert.equal((await as(stranger, 'GET', '/drive/v3/files')).status, 200, 'Drive still answers')
    const other = await as(carlos, 'GET', `/gmail/v1/users/${teresa}/messages`)
    assert.equal(other.status, 403)
    assert.equal(obj(other.body.error).message, `Delegation denied for ${carlos}`)
    const own = await as(carlos, 'GET', `/gmail/v1/users/${carlos.toUpperCase()}/profile`)
    assert.equal(own.body.emailAddress, carlos)
    for (const [user, why] of [
      ['carlos%2Bx@acme.test', `Delegation denied for ${carlos}`],
      ['carlos', 'Invalid user id specified in request/Delegation denied'],
    ] as const) {
      const denied = await as(carlos, 'GET', `/gmail/v1/users/${user}/profile`)
      assert.deepEqual([denied.status, obj(denied.body.error).message], [403, why])
    }

    const quiet = await historyId(dan)
    const sent = await send(carlos, {
      From: 'Someone Else <someone@example.org>',
      To: `"${dan}, T" <${teresa.toUpperCase()}>, out@else.test`,
      Cc: 'Teresa+rent@acme.test',
      Bcc: `${eve}, hidden@else.test`,
      Subject: 'Rent',
      Date: 'Tue, 01 Dec 2020 09:00:00 +0000',
      'Message-ID': '<mine@acme.test>',
    })
    assert.deepEqual(labels(sent), ['SENT'])
    assert.deepEqual(await find(carlos, 'in:inbox'), [], 'a quoted name is no address')
    assert.equal(head(sent, 'from'), `Carlos <${carlos}>`)
    assert.equal(head(sent, 'bcc'), `${eve}, hidden@else.test`, 'the sender keeps the whole Bcc')
    assert.notEqual(head(sent, 'message-id'), '<mine@acme.test>')
    const at = Math.floor(Number(sent.internalDate) / 1000) * 1000
    assert.equal(Date.parse(head(sent, 'date') ?? ''), at, 'its own Date is replaced')
    const [got, ...more] = await find(teresa)
    assert.ok(got !== undefined && more.length === 0, 'named twice, one copy')
    assert.deepEqual(labels(got), ARRIVED)
    assert.notEqual(got.id, sent.id)
    assert.notEqual(got.threadId, sent.threadId)
    assert.equal(head(got, 'bcc'), undefined, 'nobody else learns of a Bcc')
    assert.equal(head(got, 'delivered-to'), 'teresa+rent@acme.test')
    assert.equal(head(got, 'message-id'), head(sent, 'message-id'))
    const hidden = await newest(eve, 'in:inbox')
    assert.equal(head(hidden, 'bcc'), eve, "a Bcc'd person sees only themselves")
    assert.deepEqual(labels(hidden), ARRIVED)
    assert.notEqual(hidden.threadId, 'seeded', 'a subject alone joins no thread')
    assert.equal((await find(teresa, 'deliveredto:teresa')).length, 1)
    assert.deepEqual(await find(teresa, 'deliveredto:me'), [], 'Gmail takes no `me` here')
    const mail = { raw: raw({ To: dan, Subject: 'Astray' }) }
    for (const threadId of ['nowhere', String(got.threadId)]) {
      for (const [path, body] of [
        ['messages/send', { ...mail, threadId }],
        ['messages', { ...mail, threadId }],
        ['drafts', { message: { ...mail, threadId } }],
      ] as const) {
        const astray = await as(carlos, 'POST', `${box}/${path}`, body)
        assert.equal(astray.status, 404, `${path} into a thread carlos does not have`)
      }
    }
    assert.deepEqual(await find(carlos, 'subject:astray'), [], 'and nothing is kept')

    assert.deepEqual(await find(dan), [])
    assert.equal(await historyId(dan), quiet, "another's mail is no change to this mailbox")
    for (const [method, path] of [
      ['GET', 'messages'],
      ['GET', 'threads'],
      ['DELETE', 'messages'],
    ] as const) {
      const answer = await as(dan, method, `${box}/${path}/${String(got.id)}`)
      assert.equal(answer.status, 404, `${method} ${path} of another's mail`)
    }
    await as(dan, 'POST', `${box}/messages/batchModify`, {
      ids: [String(got.id)],
      removeLabelIds: ['INBOX'],
    })
    assert.deepEqual(labels(await read(teresa, got.id)), ARRIVED)
    const kinds = await as(dan, 'GET', `${box}/labels`)
    assert.deepEqual(field(kinds.body.labels, 'id'), SYSTEM_LABELS, "not eve's Leases")

    const about = (msg: Obj): Record<string, string> => ({
      Subject: `Re: ${head(msg, 'subject') ?? ''}`,
      References: head(msg, 'message-id') ?? '',
    })
    const reply = await send(teresa, { To: carlos, ...about(got) }, got.threadId)
    assert.equal(reply.threadId, got.threadId)
    const back = await newest(carlos)
    assert.deepEqual([back.threadId, labels(back)], [sent.threadId, ARRIVED])
    await send(carlos, { To: teresa, ...about(back) }, sent.threadId)
    assert.equal((await newest(teresa)).threadId, got.threadId)
    const thread = await as(teresa, 'GET', `${box}/threads/${String(got.threadId)}`)
    assert.equal(arr(thread.body.messages).length, 3)
    const old = {
      To: eve,
      Subject: 'Fwd: RE: Rent',
      References: '<gone@x.test> <seeded@acme.test>',
    }
    await send(carlos, old)
    assert.equal((await newest(eve)).threadId, 'seeded', 'a reply to an old mail joins it')
    await send(carlos, { To: eve, Subject: 'Rent?', References: '<seeded@acme.test>' })
    const alone = await newest(eve)
    assert.equal(alone.threadId, alone.id, 'another subject starts a thread')

    // What an arrival from teresa joins in dan's mailbox: the subject and headers of an earlier
    // mail, how many hours ago it came, and what hers has.
    const now = Number(alone.internalDate)
    const early = (References = '<early@acme.test>'): Record<string, string> => ({ References })
    const joining: [string, Record<string, string>, number, Record<string, string>, boolean][] = [
      ['again', { From: teresa }, 5, { Subject: 'again' }, true],
      ['later', { From: teresa }, 12, { Subject: 'later' }, false],
      ['tag', { From: 'teresa+x@acme.test' }, 1, { Subject: 'tag' }, false],
      ['answer', { From: teresa }, 167, { Subject: 'Re: answer' }, true],
      ['late answer', { From: teresa }, 169, { Subject: 'Re: late answer' }, false],
      ['stranger', { From: eve, To: dan }, 1, { Subject: 'Re: stranger' }, false],
      ['copied', { From: eve, To: dan, Cc: teresa }, 1, { Subject: 'Re: copied' }, true],
      ['copied plain', { From: eve, To: dan, Cc: teresa }, 1, { Subject: 'copied plain' }, false],
      ['asked', { From: dan, To: teresa }, 1, { Subject: 'Fwd: asked' }, true],
      ['asked plain', { From: dan, To: teresa }, 1, { Subject: 'asked plain' }, false],
      ['astray', { From: teresa }, 1, { Subject: 'Re: astray', ...early('<x@acme.test>') }, false],
      ['', { From: teresa }, 1, { Subject: '' }, false],
      ['old', { From: eve }, 999, { Subject: 'old', ...early() }, true],
      ['Aw', { From: eve }, 999, { Subject: 'Aw: Aw', ...early() }, true],
      ['count', { From: eve }, 999, { Subject: 'RE[2]: count', ...early() }, true],
      ['[a] list', { From: eve }, 999, { Subject: '回复: [b] list', ...early() }, true],
      ['two  spaces', { From: eve }, 999, { Subject: 'Re: two spaces', ...early() }, true],
      ['fyi', { From: eve }, 999, { Subject: 'FYI: fyi', ...early() }, false],
      ['Case', { From: eve }, 999, { Subject: 'Re: case', ...early() }, false],
    ]
    for (const [subject, headers, hours, hers, joins] of joining) {
      const id = `early-${subject}`
      const all = { Subject: subject, 'Message-ID': '<early@acme.test>', ...headers }
      const placed = await add({
        messages: [{ id, mailbox: dan, threadId: id, internalDate: now - hours * 3_600_000 }],
        messageHeaders: Object.entries(all).map(([name, value]) => ({
          messageId: id,
          name,
          value,
        })),
      })
      assert.equal(placed.status, 200, await placed.text())
      await send(teresa, { To: dan, ...hers })
      const came = await newest(dan)
      assert.equal(came.threadId, joins ? id : came.id, `${subject}: ${JSON.stringify(hers)}`)
    }
    const lost = { To: dan, Subject: 'Lost', 'In-Reply-To': '<never@acme.test>' }
    await send(carlos, lost)
    const first = await newest(dan)
    await send(teresa, lost)
    assert.equal((await newest(dan)).threadId, first.threadId, 'both name one mail dan never had')

    const twice = { Subject: 'Twice', References: '<twice@acme.test>' }
    await send(teresa, { To: 'out@else.test', ...twice })
    const later = await send(teresa, { To: 'out@else.test', ...twice })
    const unsent = { message: { raw: raw({ To: carlos, ...twice }) } }
    await as(teresa, 'POST', `${box}/drafts`, unsent)
    await as(teresa, 'POST', `${box}/messages`, { ...unsent.message, labelIds: ['DRAFT'] })
    await send(carlos, { To: teresa, ...twice })
    const joined = await newest(teresa)
    assert.equal(joined.threadId, later.threadId, 'the newest thread wins, never a draft')
    const log = await as(teresa, 'GET', `${box}/history?startHistoryId=0`)
    const added = arr(log.body.history).flatMap((h) => arr(obj(h).messagesAdded))
    const ids = added.map((one) => String(obj(obj(one).message).id))
    assert.equal(ids.at(-1), joined.id, 'an arrival is in its own mailbox history')

    await as(teresa, 'POST', `${box}/messages/${String(got.id)}/trash`)
    assert.equal((await as(carlos, 'DELETE', `${box}/messages/${String(sent.id)}`)).status, 204)
    assert.deepEqual(labels(await read(teresa, got.id)), ['CATEGORY_PERSONAL', 'TRASH', 'UNREAD'])
    assert.deepEqual(labels(await read(eve, hidden.id)), ARRIVED)

    const before = (await find(carlos)).length
    await send(carlos, { To: `out@else.test, no.one@gmail.com`, Subject: 'Outside' })
    assert.equal((await find(carlos)).length, before + 1, 'an outside address is not judged')
    const wrong = await send(carlos, { To: `${stranger}, ${eve}`, Subject: 'Typo' })
    const bounce = await newest(carlos, 'in:inbox')
    assert.equal(bounce.threadId, wrong.threadId)
    assert.equal(head(bounce, 'x-failed-recipients'), stranger)
    assert.equal(head(bounce, 'in-reply-to'), head(wrong, 'message-id'))
    assert.equal(head(bounce, 'subject'), 'Delivery Status Notification (Failure)')
    assert.deepEqual(labels(bounce), ['CATEGORY_UPDATES', 'INBOX', 'UNREAD'])
    assert.equal(head(await newest(eve), 'subject'), 'Typo', 'the others still get theirs')

    for (const nobody of ['ev.e@acme.test', 'no.one@example.com']) {
      await send(carlos, { To: nobody, Subject: 'Typo' })
      assert.equal(head(await newest(carlos), 'x-failed-recipients'), nobody)
    }
    const forms = `Eve (${dan}) <${eve}>; team: ${teresa} (6" \\) (T (W)) ${dan}), ${dan} <${brook}> (6");`
    const formed = await send(carlos, { To: forms, Subject: 'Forms' })
    for (const who of [eve, teresa, brook]) {
      assert.equal(head(await newest(who), 'subject'), 'Forms', who)
    }
    assert.deepEqual(await find(dan, 'forms'), [], 'a comment or a name is no address')
    assert.equal((await newest(carlos)).id, formed.id, 'and none of it bounces')
    for (const From of [
      `${carlos}, ${teresa}`,
      `<${carlos}> <${teresa}>`,
      `carlos+x ${teresa}`,
      `${teresa}: ${carlos}`,
      '',
    ]) {
      const posed = await send(carlos, { From, To: 'out@else.test' })
      assert.equal(head(posed, 'from'), `Carlos <${carlos}>`, `not sent from ${From}`)
    }
    const mine = await send(carlos, { From: `C <${carlos}>`, To: dan, Subject: 'Mine' })
    assert.equal(head(mine, 'from'), `C <${carlos}>`, 'their own From is kept as written')

    const note = await send(carlos, { To: carlos, Cc: 'carlos+note@acme.test', Subject: 'Note' })
    assert.deepEqual(labels(note), ['INBOX', 'SENT', 'UNREAD'], 'one message, both ways')
    assert.equal((await find(carlos, 'subject:note')).length, 1)
    await send(carlos, { To: 'Br.ook+x@gmail.com', Subject: 'Dots' })
    assert.equal(head(await newest(brook), 'subject'), 'Dots', 'gmail.com ignores dots')

    const lines = { raw: raw({ To: eve, Subject: 'Two lines' }, `To: ${brook}\r\n`) }
    assert.equal((await as(carlos, 'POST', `${box}/messages/send`, lines)).status, 200)
    for (const who of [eve, brook]) {
      for (const words of ['to:me', who]) {
        const found = (await newest(who, `subject:"two lines" ${words}`)).snippet
        assert.equal(found, 'hello', `${who} is on a To line of its own, found by ${words}`)
      }
    }

    // A snippet is escaped, and ends at the last word that leaves it 201 long;
    // a first word longer than that leaves none.
    const twelve = Array<string>(20).fill("it's 9 chars").join(' ')
    for (const [subject, text, want] of [
      ['Escaped', 'a <b> & "c"\r\nd\'s', 'a &lt;b&gt; &amp; &quot;c&quot; d&#39;s'],
      ['Long', `${'word '.repeat(39)}sixsix end`, `${'word '.repeat(39)}sixsix`],
      ['Longer', `${'word '.repeat(39)}sevenn7 end`, 'word '.repeat(39).trim()],
      ['Word', 'x'.repeat(300), ''],
      ['Second', `hi ${'x'.repeat(300)}`, 'hi'],
      ['Marks', '&'.repeat(300), ''],
      ['Typeset', 'It’s “soft\u00adly” put', 'It&#39;s “softly” put'],
      ['Unspaced', '摘要长度，'.repeat(60), `${'摘要长度，'.repeat(40)}摘`],
      ['Mixed', `hi ${'摘要'.repeat(150)}`, `hi ${'摘要'.repeat(99)}`],
      ['Halfwidth', `hi ${'ｶﾀｶﾅ'.repeat(75)}`, `hi ${'ｶﾀｶﾅ'.repeat(49)}ｶﾀ`],
      ['Quoted', twelve, `${'it&#39;s 9 chars '.repeat(11)}it&#39;s 9`],
    ] as const) {
      await as(carlos, 'POST', `${box}/messages/send`, {
        raw: Buffer.from(`To: ${eve}\r\nSubject: ${subject}\r\n\r\n${text}`).toString('base64url'),
      })
      assert.equal((await newest(eve, `subject:${subject}`)).snippet, want)
    }

    const total = (await find(carlos)).length
    const nobody = await as(carlos, 'POST', `${box}/messages/send`, { raw: raw({ Subject: 'x' }) })
    assert.deepEqual(
      [nobody.status, obj(nobody.body.error).message],
      [400, 'Recipient address required'],
    )
    assert.equal((await find(carlos)).length, total, 'and nothing is kept')
    const draft = { message: { raw: raw({ To: dan, Subject: 'Plan' }) } }
    const made = (await as(carlos, 'POST', `${box}/drafts`, draft)).body
    const kept = await read(carlos, obj(made.message).id)
    assert.equal(head(kept, 'from'), `Carlos <${carlos}>`, 'a draft is from its writer already')
    assert.ok(head(kept, 'date') !== undefined && head(kept, 'message-id') !== undefined)
    const out = (await as(carlos, 'POST', `${box}/drafts/send`, { id: made.id ?? '' })).body
    assert.notEqual(out.id, obj(made.message).id, 'a sent draft is a new message')
    assert.equal(out.threadId, obj(made.message).threadId)
    assert.deepEqual(out.labelIds, ['SENT'])
    assert.equal((await as(carlos, 'GET', `${box}/drafts/${String(made.id)}`)).status, 404)
    assert.equal((await read(carlos, obj(made.message).id)).id, undefined)
    assert.equal(head(await newest(dan), 'subject'), 'Plan')
    const bare = { message: { raw: raw({ Subject: 'Bare' }) } }
    const held = (await as(carlos, 'POST', `${box}/drafts`, bare)).body
    const sendDraft = (body: Obj): Promise<Answer> =>
      as(carlos, 'POST', `${box}/drafts/send`, { id: held.id ?? '', ...body })
    for (const [body, why] of [
      [{}, 'Recipient address required'],
      [{ message: {} }, "'raw' RFC822 payload is required"],
    ] as const) {
      assert.match(String(obj((await sendDraft(body)).body.error).message), new RegExp(why))
      const still = await as(carlos, 'GET', `${box}/drafts/${String(held.id)}`)
      assert.equal(still.status, 200, 'a draft that is not sent is kept')
    }
    const swap = { raw: raw({ To: dan, Subject: 'Swapped' }), threadId: out.threadId ?? '' }
    assert.equal((await sendDraft({ message: swap })).body.threadId, out.threadId)
    assert.equal(head(await newest(dan), 'subject'), 'Swapped')
    const insert = async (
      who: string,
      From: string,
      labelIds: string[] = [],
    ): Promise<JsonValue> => {
      const body = { raw: raw({ From, To: dan, Subject: 'Kept' }), labelIds }
      return (await as(who, 'POST', `${box}/messages`, body)).body.labelIds ?? null
    }
    assert.deepEqual(await insert(carlos, carlos), ['SENT'])
    assert.deepEqual(await insert(carlos, carlos, ['SENT']), ['SENT'])
    assert.deepEqual(await insert(carlos, `${teresa}, ${carlos}`), ['SENT'])
    assert.equal(await insert(carlos, teresa), null, 'a mail with no label states no labelIds')
    assert.equal(head(await newest(dan), 'subject'), 'Swapped', 'an insert sends nothing')

    const boundary = 'Content-Type: multipart/mixed; boundary="b"\r\n'
    const file =
      '--b\r\nContent-Type: text/csv\r\nContent-Disposition: attachment; filename="r.csv"\r\n' +
      'Content-Transfer-Encoding: base64\r\n\r\nYSxi\r\n--b--\r\n'
    const mixed = Buffer.from(`To: ${dan}\r\nSubject: File\r\n${boundary}\r\n${file}`)
    await as(carlos, 'POST', `${box}/messages/send`, { raw: mixed.toString('base64url') })
    const attached = await newest(dan, 'has:attachment')
    const part = obj(arr(obj(attached.payload).parts)[1])
    const path = `${box}/messages/${String(attached.id)}/attachments/`
    const data = await as(dan, 'GET', `${path}${String(obj(part.body).attachmentId)}`)
    assert.equal(data.body.data, 'YSxi')

    const pair = ['one', 'two']
    const b64 = (text: string): string => Buffer.from(text).toString('base64')
    const repeated = await add({
      messages: pair.map((id) => ({ id, mailbox: dan, threadId: id, internalDate: time })),
      attachments: pair.map((id) => ({
        messageId: id,
        attachmentId: 'att-1',
        filename: `${id}.txt`,
        mimeType: 'text/plain',
        data: b64(id),
      })),
    })
    assert.equal(repeated.status, 200, await repeated.text())
    const fileOf = async (id: string): Promise<JsonValue | undefined> =>
      (await as(dan, 'GET', `${box}/messages/${id}/attachments/att-1`)).body.data
    assert.deepEqual([await fileOf('one'), await fileOf('two')], pair.map(b64))
    assert.equal((await as(dan, 'DELETE', `${box}/messages/one`)).status, 204)
    assert.equal((await as(dan, 'GET', `${box}/messages/one/attachments/att-1`)).status, 404)
    assert.equal((await add({ gmailUsers: [{ email: 'new@acme.test' }] })).status, 200)
    assert.equal(await fileOf('two'), b64('two'), 'an attachment id is named with its message')

    for (const who of [carlos, teresa]) {
      const label = await as(who, 'POST', `${box}/labels`, { name: 'Leases' })
      assert.equal(label.status, 200, 'a label name is taken in one mailbox only')
    }
    const plain = await as(nameless, 'POST', `${box}/messages/send`, {
      raw: raw({ To: dan, Subject: 'Nameless' }),
    })
    assert.equal(plain.status, 200)
    assert.equal(head(await newest(dan), 'subject'), 'File', 'a key naming no one delivers nothing')
    const everyone = [carlos, teresa, eve, dan, brook, nameless]
    const world = async (): Promise<JsonValue> =>
      Promise.all(
        everyone.map(async (who) => [
          await find(who),
          (await as(who, 'GET', `${box}/labels`)).body,
          (await as(who, 'GET', `${box}/drafts`)).body,
          (await as(who, 'GET', `${box}/profile`)).body,
          (await as(who, 'GET', `${box}/history?startHistoryId=0`)).body,
        ]),
      )
    const stored = await world()
    assert.equal((await add({ gmailUsers: [{ email: integ }] })).status, 200)
    assert.deepEqual(await world(), stored, 'every mailbox reads back from its rows the same')
    assert.deepEqual(
      (await find(integ)).map((msg) => msg.id),
      [plain.body.id],
      "and acts on the world's own mailbox, which its account's key opens too",
    )
    await send(teresa, { To: integ, Subject: 'Hello' })
    assert.equal(head(await newest(nameless), 'subject'), 'Hello')
    assert.equal((await as(nameless, 'GET', `/gmail/v1/users/${integ}/profile`)).status, 404)
    assert.deepEqual(await find(nameless, 'deliveredto:integ'), [], 'it searches as it always did')
    assert.equal(await insert(nameless, integ), null)
    const plan = { method: 'GET', route: `${box}/profile`, status: 503, times: 1 }
    const faults = { method: 'POST', body: JSON.stringify({ plans: [plan] }) }
    assert.equal((await fetch(`${home.endpoint}/_world/faults`, faults)).status, 200)
    assert.equal((await as(nameless, 'GET', `${box}/profile`)).status, 503)

    const system = await fetch(`${home.endpoint}/_world/rows/labels?type=system`, {
      method: 'DELETE',
    })
    assert.equal(system.status, 200, await system.text())
    const renamed = { labels: [{ id: 'INBOX', mailbox: eve, name: 'Mine', type: 'user' }] }
    assert.equal((await add(renamed)).status, 200)
    const fixed = (await as(eve, 'GET', `${box}/labels/INBOX`)).body
    assert.deepEqual([fixed.name, fixed.type], ['INBOX', 'system'], 'a row cannot rename it')
    assert.deepEqual(await insert(nameless, integ, ['INBOX']), ['INBOX'])
    await send(teresa, { To: integ, Subject: 'Unlabelled' })
    const placed = labels(await newest(nameless, 'in:inbox'))
    assert.deepEqual(placed, ARRIVED, 'in a world that states no system label')
    const topic = { Subject: 'Topic', References: '<topic@acme.test>' }
    const stale = { id: 'old', threadId: 'old', internalDate: time, bodyText: 'rent' }
    const drafted = await add({
      labels: [{ id: 'label-old', name: 'DRAFT', type: 'user' }],
      messages: [stale],
      messageHeaders: Object.entries(topic).map(([name, value]) => ({
        messageId: 'old',
        name,
        value,
      })),
      messageLabels: [{ messageId: 'old', labelId: 'label-old' }],
      drafts: [{ id: 'draft-old', messageId: 'old' }],
    })
    assert.equal(drafted.status, 200, await drafted.text())
    await send(teresa, { To: integ, ...topic })
    const arrived = await newest(nameless, 'in:inbox')
    assert.equal(arrived.threadId, arrived.id, 'a draft gives no thread, whatever its label id')

    const alias = 'Teresa+x@acme.test'
    assert.equal((await add({ gmailUsers: [{ email: alias }] })).status, 200)
    const twins = await as(carlos, 'GET', `${box}/profile`)
    assert.equal(twins.status, 500)
    assert.match(JSON.stringify(twins.body), /Teresa\+x@acme\.test/)
    const gone = `${home.endpoint}/_world/rows/gmailUsers?email=${encodeURIComponent(alias)}`
    assert.equal((await fetch(gone, { method: 'DELETE' })).status, 200)
    const rows = { labels: [{ id: 'x', mailbox: 'ghost@acme.test', name: 'X', type: 'user' }] }
    assert.equal((await add(rows)).status, 200)
    const lostOwner = await as(carlos, 'GET', `${box}/profile`)
    assert.equal(lostOwner.status, 500)
    assert.match(JSON.stringify(lostOwner.body), /ghost@acme\.test/)
    process.stdout.write('gws mailbox regressions passed\n')
  } finally {
    await home.close()
  }
}

await main()
await testCredentialRuns()
await testSharedWorld()
await testMailboxes()
await testAuthentication()
await testDocsRevisions()
