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
import { isDeepStrictEqual } from 'node:util'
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
import { DOC_MIME, FOLDER_MIME, SHEET_MIME, SLIDE_MIME } from './wire/mime.ts'
import { pdfOf, pdfText } from './drive/pdf.ts'
import { calendarOr404, isPersonal, newCalendar } from './calendar/access.ts'
import { matchesQ } from './calendar/event.ts'
import { gmailQuery } from './gmail/query.ts'
import type { CalendarEvent } from './store/types.ts'
import { SYSTEM_LABELS } from './store/constants.ts'
import { GwsState } from './store/state.ts'
import { wholeTab } from './sheets/a1.ts'
import { newTab, rangeValues, writeValues } from './sheets/grid.ts'
import { gridData } from './sheets/spreadsheet.ts'
import { sheetsBatchUpdate } from './sheets/batch.ts'
import { CELL_DATA, CELL_FORMAT, canonical } from './sheets/fields.ts'
import { badField, parseMask } from './sheets/mask.ts'
import { holds } from './sheets/conditional.ts'
import { formatNumber } from './sheets/number.ts'
import { sheetsDirect, sheetsHttp } from './sheets/checks.ts'
import { formatEventTime, slotMs } from './calendar/zone.ts'
import { fixtures } from '../../paths.ts'
import { check, eq, passed, serving, simOf } from '../../testkit.ts'
import { arr, obj } from '../../engine/json.ts'

const FIXTURES = fixtures()

// The corpus exercises the SURFACES of this sim heavily -- seven vendor APIs
// across the gdrive, gapps, gmail and cli-gws targets -- so this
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

type Obj = Record<string, JsonValue>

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
  const event = { summary: text, details: {} } as CalendarEvent
  st.calendars.set('team', newCalendar({ id: 'team', summary: 'Team', timeZone: 'UTC' }))
  const calendar = calendarOr404(st, 'team')
  if (calendar === null) throw new Error('no calendar')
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
    const cal = matchesQ(calendar, event, q) ? 'e' : '.'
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
  st.sheets.set(file.id, { title: file.name, tabs: [tab], nextSheetId: 1, properties: {} })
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
    { dimension: 'COLUMNS', startIndex: 26, endIndex: 27 },
    { dimension: 'COLUMNS', startIndex: 8, endIndex: 3 },
  ]) {
    eq('direct Sheets rejects invalid dimension range', resize(dimensions).status, 400)
  }
  const whole = gridData(wholeTab(tab))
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
  // The examples of Google's date format guide, and of its NumberFormatType.
  const april = (Date.UTC(2016, 3, 5, 16, 8, 53, 528) - Date.UTC(1899, 11, 30)) / 86_400_000
  const lasted = (3 * 3600 + 13 * 60 + 41.255) / 86_400
  for (const [serial, type, pattern, want] of [
    [april, 'DATE_TIME', 'h:mm:ss.00 a/p', '4:08:53.53 p'],
    [april, 'DATE_TIME', 'hh:mm A/P".M."', '04:08 P.M.'],
    [april, 'DATE_TIME', 'yyyy-mm-dd', '2016-04-05'],
    [april, 'DATE_TIME', 'mmmm d \\[dddd\\]', 'April 5 [Tuesday]'],
    [april, 'DATE_TIME', 'h PM, ddd mmm dd', '4 PM, Tue Apr 05'],
    [april, 'DATE_TIME', 'dddd, m/d/yy at h:mm', 'Tuesday, 4/5/16 at 16:08'],
    [lasted, 'TIME', '[hh]', '03'],
    [lasted, 'TIME', '[mmmm]', '0193'],
    [lasted, 'TIME', '[ss]', '11621'],
    [april, 'DATE', 'mmmmm h M y;@', 'A 16 4 16'],
    [-1.5 / 24, 'TIME', '[h]:mm', '-1:30'],
    [39717, 'DATE', '', '9/26/2008'],
    [39717 + 57540 / 86_400, 'TIME', '', '3:59:00 PM'],
    [39717 + 57540 / 86_400, 'DATE_TIME', '', '9/26/2008 15:59:00'],
  ] as const) {
    eq(`direct Sheets shows ${type} ${pattern}`, formatNumber(serial, { type, pattern }), want)
  }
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
  // events.list renders in the zone its `timeZone` parameter asks for, and
  // reports the calendar's own whatever was asked (live, 2026-12-28).
  const inUtc = await api(`${events}?timeZone=UTC&q=zoneless request`, 't1')
  eq(
    'HTTP Calendar list reports the zone of the calendar',
    obj(inUtc.body).timeZone ?? null,
    'Asia/Hong_Kong',
  )
  eq('HTTP Calendar list renders its items in that zone', startsOf(inUtc.body), [
    '2026-09-25T11:59:00Z',
  ])
  const perCal = await api(`${events}?q=zoneless request`, 't1')
  eq('and falls back to the calendar zone when none was asked for', startsOf(perCal.body), [
    '2026-09-25T19:59:00+08:00',
  ])
  const badZone = await api(`${events}?timeZone=Not/AZone&q=zoneless request`, 't1')
  eq('HTTP Calendar list does not read a zone it cannot resolve', startsOf(badZone.body), [
    '2026-09-25T19:59:00+08:00',
  ])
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
  const blank = async (meta: JsonValue): Promise<JsonValue> => {
    const made = await post(`${base}/drive/v3/files?fields=description`, 't1', meta)
    return 'description' in obj(made.body)
  }
  eq(
    'drive links: a description is there once it is said, if only to be empty',
    [await blank({ name: 'a' }), await blank({ name: 'b', description: '' })],
    [false, true],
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
  eq(
    'drive links: an exported PDF keeps dashes, curly quotes, bullets and tabs',
    pdfText(pdfOf('•\tMove-out – “August 7”…')),
    '•    Move-out – “August 7”…',
  )
  const drawn = [
    ...pdfOf(`${'(ok) '.repeat(40)}\n  ${'x'.repeat(200)}\n\n  end`)
      .toString('latin1')
      .matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g),
  ].map(([, line = '']) => line.replace(/\\(.)/g, '$1'))
  eq(
    'drive links: an exported PDF wraps a line longer than its page',
    [drawn.every((line) => line.length <= 80), drawn[0] ?? null, drawn.slice(3)],
    [
      true,
      '(ok) '.repeat(16).trim(),
      [`  ${'x'.repeat(78)}`, 'x'.repeat(80), 'x'.repeat(42), '', '  end'],
    ],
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
  const opened = await fetch(`${base}/upload/drive/v3/files?uploadType=resumable&fields=bogus`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-simworld-tenant': 't1',
      Authorization: 'Bearer gws-integ-token',
    },
    body: JSON.stringify({ name: 'once.txt' }),
  })
  const session = opened.headers.get('location') ?? ''
  const sends = []
  for (let i = 0; i < 2; i += 1)
    sends.push((await api(session, 't1', { method: 'PUT', body: 'hello' })).status)
  const once = await api(
    `${base}/drive/v3/files?q=${encodeURIComponent("name = 'once.txt'")}`,
    't1',
  )
  eq(
    'drive links: an upload whose fields are refused is made once',
    [sends, arr(obj(once.body).files).length],
    [[400, 404], 1],
  )
  const kept = obj((await api(`${at1}?fields=name`, 't1')).body)
  eq(
    'drive links: a write whose fields are refused is made, as live Drive makes it',
    [rejected.status, kept.name ?? null],
    [400, 'renamed.csv'],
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
    bySize.filter((name) => name === 'S' || name === 'renamed.csv'),
    ['renamed.csv', 'S'],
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

  // A write by column, by each of the three methods that take one.
  const across = { majorDimension: 'COLUMNS', values: [['a', 'b', 'c'], ['d']] }
  const written = [
    await api(`${base}/values/Sheet1!X20?valueInputOption=RAW`, tenant, {
      method: 'PUT',
      body: JSON.stringify(across),
    }),
    await post(`${base}/values:batchUpdate`, tenant, {
      valueInputOption: 'RAW',
      data: [{ range: 'Sheet1!X30', ...across }],
    }),
    await post(`${base}/values/Sheet1!X40:append?valueInputOption=RAW`, tenant, across),
  ].map((response) => obj(response.body))
  const updates = [written[0]!, obj(arr(written[1]!.responses)[0]), obj(written[2]!.updates)]
  for (const update of updates) {
    const { updatedRange, updatedRows, updatedColumns, updatedCells } = update
    assert.deepEqual([updatedRows, updatedColumns, updatedCells], [3, 2, 4])
    assert.deepEqual(await get(String(updatedRange)), [['a', 'd'], ['b'], ['c']])
    await post(`${base}/values/${String(updatedRange)}:clear`, tenant, {})
  }

  // What a write asks to be told back: the cells after it, over the whole range
  // it named when that is larger than what it wrote.
  await put('Sheet1!X51:Y51', [['kept', 'too']])
  const told = async (range: string, query: string, values: JsonValue[][]): Promise<JsonValue> => {
    const url = `${base}/values/${range}?valueInputOption=USER_ENTERED${query}`
    const response = await api(url, tenant, { method: 'PUT', body: JSON.stringify({ values }) })
    return obj(response.body).updatedData ?? null
  }
  assert.equal(await told('Sheet1!X50', '', [['=1+1']]), null)
  assert.equal(await told('Sheet1!X50', '&includeValuesInResponse=false', [['=1+1']]), null)
  const asked = '&includeValuesInResponse=true'
  assert.deepEqual(await told('Sheet1!X50:Z52', asked, [['=1+1', 'b']]), {
    range: 'Sheet1!X50:Z52',
    majorDimension: 'ROWS',
    values: [
      ['2', 'b'],
      ['kept', 'too'],
    ],
  })
  assert.deepEqual(
    await told('Sheet1!X50', `${asked}&responseValueRenderOption=FORMULA`, [['=1+1', 7]]),
    { range: 'Sheet1!X50:Y50', majorDimension: 'ROWS', values: [['=1+1', 7]] },
  )
  const several = await post(`${base}/values:batchUpdate`, tenant, {
    valueInputOption: 'USER_ENTERED',
    includeValuesInResponse: true,
    responseValueRenderOption: 'UNFORMATTED_VALUE',
    data: [
      { range: 'Sheet1!X50', values: [['=Y50+1']] },
      { range: 'Sheet1!Y50:Y51', majorDimension: 'COLUMNS', values: [[4, 5]] },
    ],
  })
  assert.deepEqual(
    arr(obj(several.body).responses).map((response) => obj(response).updatedData ?? null),
    [
      { range: 'Sheet1!X50', majorDimension: 'ROWS', values: [[5]] },
      { range: 'Sheet1!Y50:Y51', majorDimension: 'COLUMNS', values: [[4, 5]] },
    ],
  )
  assert.deepEqual(await told('Sheet1!X50', asked, [[1], [2]]), {
    range: 'Sheet1!X50:X51',
    majorDimension: 'ROWS',
    values: [['1'], ['2']],
  })
  // Only a row or column a cell was updated in counts.
  const gaps = await post(`${base}/values:batchUpdate`, tenant, {
    valueInputOption: 'RAW',
    data: [
      { range: 'Sheet1!X50', majorDimension: 'COLUMNS', values: [['a'], [], ['c']] },
      { range: 'Sheet1!X50', values: [[null, ''], [], [null]] },
    ],
  })
  const counted = (of: JsonValue): JsonValue => {
    const { updatedRows, updatedColumns, updatedCells } = obj(of)
    return [updatedRows ?? null, updatedColumns ?? null, updatedCells ?? null]
  }
  const { responses, totalUpdatedRows, totalUpdatedColumns, totalUpdatedCells } = obj(gaps.body)
  assert.deepEqual(arr(responses).map(counted), [
    [1, 2, 2],
    [1, 1, 1],
  ])
  assert.deepEqual([totalUpdatedRows, totalUpdatedColumns, totalUpdatedCells], [1, 3, 3])
  const added = await post(
    `${base}/values/Sheet1!X50:Z70:append?valueInputOption=USER_ENTERED${asked}`,
    tenant,
    { values: [['=2+3', 'end']] },
  )
  const { updatedRange: addedAt, updatedData: addedData } = obj(obj(added.body).updates)
  assert.deepEqual(addedData, { range: addedAt, majorDimension: 'ROWS', values: [['5', 'end']] })
  await post(`${base}/values/Sheet1!X50:Z60:clear`, tenant, {})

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
    // A filter hides rows as it is set, and a later write leaves them (live Sheets, 2026-12-28).
    [false, false, true, false],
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
  writeValues(wholeTab(tab), [[1, '=SUM(A1:A100001)', '=SUM(A1:A10)', '=C1+1']], 0, 2026)
  const all = rangeValues({ ...wholeTab(tab), startCol: 1 }, [tab], 'UNFORMATTED_VALUE')
  assert.deepEqual(all, [['#ERROR! (Formula evaluation limit exceeded.)', 1, 2]])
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

// Every answer here is one live Sheets gave to the same requests on 2026-12-22.
async function rangesHttp(at: string): Promise<void> {
  const tenant = 'ranges'
  await reset(at, { tenants: [tenant], epoch: EPOCH })
  const tab = (title: string, rowCount = 1000, columnCount = 26): JsonValue => ({
    properties: {
      title,
      gridProperties: { rowCount, columnCount },
    },
  })
  const made = await post(`${at}/v4/spreadsheets`, tenant, { properties: { title: 'Ranges' } })
  const base = `${at}/v4/spreadsheets/${String(obj(made.body).spreadsheetId)}`
  const add = async (...sheets: JsonValue[]): Promise<void> => {
    const requests = sheets.map((addSheet) => ({ addSheet }))
    assert.equal((await post(`${base}:batchUpdate`, tenant, { requests })).status, 200)
  }
  const refusal = (body: JsonValue): JsonValue => obj(obj(body).error).message ?? null
  const url = (range: string, query = ''): string =>
    `${base}/values/${encodeURIComponent(range)}${query}`
  const put = async (range: string, values: JsonValue, more: Obj = {}): Promise<Obj> => {
    const body = JSON.stringify({ values, ...more })
    return obj(
      (await api(url(range, '?valueInputOption=RAW'), tenant, { method: 'PUT', body })).body,
    )
  }
  const wrote = async (range: string, values: JsonValue, more: Obj = {}): Promise<JsonValue> => {
    const body = await put(range, values, more)
    return body.updatedRange ?? refusal(body)
  }
  const read = async (range: string): Promise<JsonValue> => {
    const { body } = await api(url(range), tenant)
    return obj(body).range ?? refusal(body)
  }
  const sizeOf = async (title: string): Promise<JsonValue> => {
    const sheets = arr(obj((await api(base, tenant)).body).sheets).map((one) => obj(one).properties)
    return obj(sheets.map(obj).find((one) => one.title === title)).gridProperties ?? null
  }

  // A write past the range it names is refused, but one cell is where it starts.
  await add(tab('Over', 20, 8))
  const beyond = (range: string, where: string): string =>
    `Requested writing within range [Over!${range}], but tried writing to ${where}`
  for (const [range, values, want] of [
    ['A1:B2', [[1, 2, 3], [1], [1]], beyond('A1:B2', 'column [C]')],
    ['A1:B2', [[1], [1], [1, 2, 3]], beyond('A1:B2', 'row [3]')],
    ['A1:B1', [['a', 'b', '']], beyond('A1:B1', 'column [C]')],
    ['A1:B1', [['a', 'b', null, 'x']], beyond('A1:B1', 'column [D]')],
    ['A:B', [[1, 2, 3]], beyond('A:B', 'column [C]')],
    ['A1:A1', [[1, 2]], beyond('A1', 'column [B]')],
    ['2:2', [[1], [2]], beyond('2', 'row [3]')],
    ['B2:C', [[1, 2, 3]], beyond('B2:C', 'column [D]')],
    ['A1:B2', [[1, 2, null]], 'Over!A1:B1'],
    ['A1:B2', [[1, 2], [1], []], 'Over!A1:B2'],
    ['A1:B2', [[1, 2], [1], [null]], 'Over!A1:B2'],
    ['H20', [[1, 2]], 'Over!H20:I20'],
    ['A20', [[1], [2]], 'Over!A20:A21'],
  ] as const) {
    assert.deepEqual(await wrote(`Over!${range}`, values as unknown as JsonValue), want)
  }
  assert.equal(
    await wrote('Over!A1:B2', [[1, 2, 3]], { majorDimension: 'COLUMNS' }),
    beyond('A1:B2', 'row [3]'),
  )
  assert.equal(
    await wrote('Over!A1', [['a']], { range: 'Over!B1' }),
    "Request range[Over!A1] does not match value's range[Over!B1]",
  )
  assert.equal(
    await wrote('Over!A1', [['a']], { range: 'over!a1' }),
    "Request range[Over!A1] does not match value's range[over!a1]",
  )

  // The grid grows for a write that starts inside it, and a clear leaves it so.
  assert.deepEqual(await sizeOf('Over'), { rowCount: 21, columnCount: 9 })
  await post(url('Over', ':clear'), tenant, {})
  assert.deepEqual(await sizeOf('Over'), { rowCount: 21, columnCount: 9 })
  await add(tab('Small', 5, 4))
  const outside = (range: string): string =>
    `Range (Small!${range}) exceeds grid limits. Max rows: 5, max columns: 4`
  for (const [range, reads, writes] of [
    ['E1', outside('E1'), outside('E1')],
    ['A6', outside('A6'), outside('A6')],
    ['E:F', outside('E:F'), outside('E:F')],
    ['D5:F9', 'Small!D5', 'Small!D5'],
    ['A1:Z99', 'Small!A1:D5', 'Small!A1'],
    ['C:H', 'Small!C1:D5', 'Small!C1'],
    ['3:9', 'Small!A3:D5', 'Small!A3'],
  ] as const) {
    assert.equal(await read(`Small!${range}`), reads)
    assert.equal(await wrote(`Small!${range}`, [['w']]), writes)
  }
  assert.equal(refusal((await post(url('Small!A90', ':clear'), tenant, {})).body), outside('A90'))

  // A batch says which entry it refuses, and writes none of them.
  const batch = async (...data: JsonValue[]): Promise<Obj> =>
    obj((await post(`${base}/values:batchUpdate`, tenant, { valueInputOption: 'RAW', data })).body)
  await put('Over!D1', [['before']])
  const wrong: [JsonValue, string][] = [
    [{ range: 'Over!E1:E1', values: [[1, 2]] }, beyond('E1', 'column [F]')],
    [{ range: 'Nope!E1', values: [[1]] }, 'Unable to parse range: Nope!E1'],
  ]
  for (const [entry, want] of wrong) {
    const refused = await batch({ range: 'Over!D1', values: [['after']] }, entry)
    assert.equal(refusal(refused), `Invalid data[1]: ${want}`)
  }
  assert.deepEqual(obj((await api(url('Over!D1'), tenant)).body).values, [['before']])

  // What a write counts: the cells it set, each once, and no count that is zero.
  const { spreadsheetId: _, ...nothing } = await put('Over!A9:B10', [[null, null]])
  assert.deepEqual(nothing, { updatedRange: 'Over!A9' })
  const { totalUpdatedRows, totalUpdatedColumns, totalUpdatedCells } = await batch(
    { range: 'Over!A9', values: [[1]] },
    { range: 'Over!B9', values: [[4]] },
    { range: 'Over!A9:B9', values: [[null, 5]] },
  )
  assert.deepEqual([totalUpdatedRows, totalUpdatedColumns, totalUpdatedCells], [1, 2, 2])

  // A bare name shaped like a cell is that cell of the first tab, whatever tabs
  // there are, and such a title is quoted.
  const named = ['Q1', 'Tab1', 'ABCD1', 'AAA', '2027', 'My Tab', "It's", 'Tab_1', 'A1B', 'Tab-1']
  await add(...[...named, 'Tab.1', 'Café'].map((title) => tab(title)))
  const cannot = (range: string): string => `Unable to parse range: ${range}`
  for (const [range, want] of [
    ['Q1', 'Sheet1!Q1'],
    ["'Q1'", "'Q1'!A1:Z1000"],
    ['Tab1', 'Range (Sheet1!TAB1) exceeds grid limits. Max rows: 1000, max columns: 26'],
    ['ABCD1', 'ABCD1!A1:Z1000'],
    ['R1C1', 'Sheet1!A1'],
    ['AAA', 'AAA!A1:Z1000'],
    ['2027', "'2027'!A1:Z1000"],
    ['My Tab', "'My Tab'!A1:Z1000"],
    ["It's", "'It''s'!A1:Z1000"],
    ['Tab_1', 'Tab_1!A1:Z1000'],
    ['Café', "'Café'!A1:Z1000"],
    ['A1B', 'A1B!A1:Z1000'],
    ['Tab-1', "'Tab-1'!A1:Z1000"],
    ['Tab.1', 'Tab.1!A1:Z1000'],
    ['q1!A1', "'Q1'!A1"],
    ['sheet1!a1', 'Sheet1!A1'],
    ['!A1', 'Sheet1!A1'],
    ['Sheet1!B2:A1', 'Sheet1!A1:B2'],
    ['Sheet1!$A$1', 'Sheet1!A1'],
    ['Sheet1!R1C1:R2C2', 'Sheet1!A1:B2'],
    ['R01C01', 'Sheet1!A1'],
    ['A$02', 'Sheet1!A2'],
    ['$01:$02', 'Sheet1!A1:Z2'],
    ['A:B2', 'Sheet1!A2:B1000'],
    ['B02:$A', 'Sheet1!A2:B1000'],
    ['C:B2', 'Sheet1!B2:C1000'],
    ['2:B4', 'Sheet1!B2:Z4'],
    ['3:B2', 'Sheet1!B2:Z3'],
    ['B02:03', 'Sheet1!B2:Z3'],
    ['2:B', cannot('2:B')],
    ['B:2', cannot('B:2')],
    ['A$:$B', cannot('A$:$B')],
    ['$$1:2', cannot('$$1:2')],
    ['A0000', cannot('A0000')],
    ['Sheet1!', cannot('Sheet1!')],
    ['Sheet1!A1:', cannot('Sheet1!A1:')],
    ['Sheet1!foo', cannot('Sheet1!foo')],
    ['Sheet1!A0', cannot('Sheet1!A0')],
    ['NOPE1', cannot('NOPE1')],
  ] as const) {
    assert.equal(await read(range), want)
  }

  // A value that is none of an option's.
  for (const [asked, name, type] of [
    ['?majorDimension=WHAT', 'major_dimension', 'Dimension'],
    ['?valueRenderOption=WHAT', 'value_render_option', 'ValueRenderOption'],
  ] as const) {
    const { status, body } = await api(url('Over!A1', asked), tenant)
    const description = `Invalid value at '${name}' (type.googleapis.com/google.apps.sheets.v4.${type}), "WHAT"`
    const [detail] = arr(obj(obj(body).error).details)
    assert.deepEqual([status, refusal(body)], [400, description])
    assert.deepEqual(obj(detail).fieldViolations, [{ field: name, description }])
    const many = await api(`${base}/values:batchGet${asked}&ranges=Over!A1`, tenant)
    assert.equal(refusal(many.body), description)
  }
  for (const [asked, name] of [
    [':append?valueInputOption=WHAT', 'value_input_option'],
    [':append?valueInputOption=RAW&insertDataOption=WHAT', 'insert_data_option'],
    [':append?valueInputOption=RAW&responseValueRenderOption=WHAT', 'response_value_render_option'],
  ] as const) {
    const { body } = await post(url('Over!A1', asked), tenant, { values: [[1]] })
    assert.match(String(refusal(body)), new RegExp(`^Invalid value at '${name}' .*"WHAT"$`))
  }
  const data = [{ range: 'Over!A1', values: [[1]] }]
  for (const [how, name] of [
    [{ valueInputOption: 'WHAT' }, 'value_input_option'],
    [
      { valueInputOption: 'RAW', responseValueRenderOption: 'WHAT' },
      'response_value_render_option',
    ],
  ] as const) {
    const { body } = await post(`${base}/values:batchUpdate`, tenant, { ...how, data })
    assert.match(String(refusal(body)), new RegExp(`^Invalid value at '${name}' .*"WHAT"$`))
  }
  assert.equal(await wrote('Over!A1', [[1]], { range: 'Over!A1' }), 'Over!A1')
  const sideways = { majorDimension: 'SIDEWAYS' }
  const badWay = (name: string): string =>
    `Invalid value at '${name}' (type.googleapis.com/google.apps.sheets.v4.Dimension), "SIDEWAYS"`
  assert.equal(await wrote('Over!A1', [[1]], sideways), badWay('data.major_dimension'))
  assert.equal(
    refusal(await batch({ range: 'Over!A1', values: [[1]], ...sideways })),
    badWay('data[0].major_dimension'),
  )

  // The table an append goes under: the filled cells a range holds, and every
  // one beside them; with several, the lowest, and of those the rightmost.
  const appended = async (range: string, values: JsonValue, query = ''): Promise<JsonValue> => {
    const body = obj(
      (await post(url(range, `:append?valueInputOption=RAW${query}`), tenant, { values })).body,
    )
    const cells = (label: JsonValue | undefined): JsonValue =>
      label === undefined ? null : (String(label).split('!').at(-1) ?? null)
    return [cells(body.tableRange), cells(obj(body.updates).updatedRange)]
  }
  const layouts: [string[], string, string | null, string][] = [
    [['A1:B1'], 'A2', null, 'A2:B2'],
    [['A1:B1'], 'A5', null, 'A5:B5'],
    [['A1:B1'], 'C1', null, 'C1:D1'],
    [['A1:C1'], 'B2', null, 'B2:C2'],
    [['A1:A3', 'B3:C3', 'D1:D1'], 'A1', 'A1:D3', 'A4:B4'],
    [['A1:A3', 'B3:C3'], 'C1', null, 'C1:D1'],
    [['A1:A1', 'B2:B2'], 'A1', 'A1', 'A2:B2'],
    [['A1:B2', 'D1:E2'], '', 'D1:E2', 'D3:E3'],
    [['A1:B5', 'D1:E2'], '', 'A1:B5', 'A6:B6'],
    [['A1:B2', 'D1:E5'], 'A1:E1', 'D1:E5', 'D6:E6'],
    [['A1:B5', 'D1:E2'], 'A1:E1', 'A1:B5', 'A6:B6'],
    [['A1:B2', 'A4:B5'], 'A1', 'A1:B2', 'A3:B3'],
    [['A1:B2', 'A4:B5'], 'A:B', 'A4:B5', 'A6:B6'],
    [['B1:C2'], 'A:A', null, 'A1:B1'],
    [['A1:B3'], 'A1:A', 'A1:B3', 'A4:B4'],
    [['A1:C5'], 'B2:B3', 'A1:C5', 'A6:B6'],
    [['B2:C3'], 'A1:F20', 'B2:C3', 'B4:C4'],
  ]
  await add(...layouts.map((_, i) => tab(`Layout_${String(i)}`)))
  for (const [i, [blocks, range, table, landed]] of layouts.entries()) {
    const title = `Layout_${String(i)}`
    for (const block of blocks) {
      const [left = 0, top = 0, right = 0, bottom = 0] = [...block.replace(':', '')].map((c) =>
        /\d/.test(c) ? Number(c) : c.charCodeAt(0),
      )
      const row = Array<string>(right - left + 1).fill('v')
      await put(`${title}!${block}`, Array<string[]>(bottom - top + 1).fill(row))
    }
    const got = await appended(range === '' ? title : `${title}!${range}`, [['N', 'M']])
    assert.deepEqual(got, [table, landed], `${blocks.join()} ${range}`)
  }
  // It writes over what is below, unless it is asked for rows of its own.
  const three = [['N'], ['N'], ['N']]
  await add(tab('Stack', 5, 2), tab('Stack2', 5, 2), tab('Loose', 4, 4), tab('Tiny', 3, 3))
  for (const title of ['Stack', 'Stack2'])
    await put(`${title}!A1:A5`, [['v'], ['v'], [], ['w'], ['w']])
  assert.deepEqual(await appended('Stack!A1', three), ['A1:A2', 'A3:A5'])
  assert.deepEqual(await appended('Stack2!A1', three, '&insertDataOption=INSERT_ROWS'), [
    'A1:A2',
    'A3:A5',
  ])
  const column = async (title: string): Promise<JsonValue> =>
    obj((await api(url(title, '?majorDimension=COLUMNS'), tenant)).body).values ?? null
  assert.deepEqual(await column('Stack'), [['v', 'v', 'N', 'N', 'N']])
  assert.deepEqual(await column('Stack2'), [['v', 'v', 'N', 'N', 'N', '', 'w', 'w']])
  assert.deepEqual(await sizeOf('Stack2'), { rowCount: 8, columnCount: 2 })
  await put('Loose!B2', [['x']])
  await appended('Loose!A1', [['K']], '&insertDataOption=INSERT_ROWS')
  assert.deepEqual(await column('Loose'), [['K'], ['', '', 'x']])
  // An empty string is no part of a table, and columns sent count as rows.
  await add(tab('Blank', 5, 3))
  await put('Blank!A1:A3', [['v'], [''], ['w']])
  assert.deepEqual(await appended('Blank!A1', [['N']]), ['A1', 'A2'])
  const down = { values: [['1', '2']], majorDimension: 'COLUMNS' }
  const query = ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS'
  await post(url('Blank!A1', query), tenant, down)
  assert.deepEqual(await sizeOf('Blank'), { rowCount: 7, columnCount: 3 })
  // Nor does the grid bound where one starts.
  assert.deepEqual(await appended('Tiny!A50', [['N']]), [null, 'A50'])
  assert.deepEqual(await sizeOf('Tiny'), { rowCount: 50, columnCount: 3 })
}

// Every answer here is one live Sheets, in en_US, gave on 2026-12-22 to the same
// text typed into a cell.
async function typedHttp(at: string): Promise<void> {
  const tenant = 'typed'
  await reset(at, { tenants: [tenant], epoch: EPOCH })
  const made = await post(`${at}/v4/spreadsheets`, tenant, { properties: { title: 'Typed' } })
  const base = `${at}/v4/spreadsheets/${String(obj(made.body).spreadsheetId)}`
  const type = async (range: string, values: JsonValue): Promise<void> => {
    const url = `${base}/values/${range}?valueInputOption=USER_ENTERED`
    const { status } = await api(url, tenant, { method: 'PUT', body: JSON.stringify({ values }) })
    assert.equal(status, 200)
  }
  const cells = async (range: string): Promise<JsonValue[][]> => {
    const { body } = await api(`${base}?includeGridData=true&ranges=${range}`, tenant)
    const [data] = arr(obj(arr(obj(body).sheets)[0]).data)
    return arr(obj(data).rowData).map((row) =>
      arr(obj(row).values).map((cell) => {
        const { effectiveValue, formattedValue, effectiveFormat } = obj(cell)
        const pattern = obj(obj(effectiveFormat).numberFormat).pattern ?? null
        return [Object.values(obj(effectiveValue))[0] ?? null, formattedValue ?? null, pattern]
      }),
    )
  }
  const typed: [text: string, value: JsonValue, shown: string, pattern?: string][] = [
    ['Jan 2', 46024, 'Jan 2', 'mmm d'],
    ['January 2, 2027', 46389, 'January 2, 2027', 'mmmm d, yyyy'],
    ['2 Jan 2027', 46389, '2 Jan 2027', 'd mmm yyyy'],
    ['2-Jan-2027', 46389, '2-Jan-2027', 'd-mmm-yyyy'],
    ['2-Jan', 46024, '2-Jan', 'd-mmm'],
    ['Jan 2027', 46388, 'Jan 2027', 'mmm yyyy'],
    ['1/2/27', 46389, '1/2/27', 'm/d/yy'],
    ['1/13/2027', 46400, '1/13/2027', 'm/d/yyyy'],
    ['2027/01/02', 46389, '2027/01/02', 'yyyy/mm/dd'],
    ['2027-1-2', 46389, '2027-1-2', 'yyyy-m-d'],
    ['1-2-2027', 46389, '1-2-2027', 'm-d-yyyy'],
    ['2027-01', 46388, '2027-01', 'yyyy-mm'],
    ['2027-01-02T10:30:00', 46389.4375, '2027-01-02 10:30:00', 'yyyy-mm-dd h:mm:ss'],
    ['2027-01-02 10:30:15', 46389.43767361111, '2027-01-02 10:30:15', 'yyyy-mm-dd h:mm:ss'],
    ['1/2/2027 10:30', 46389.4375, '1/2/2027 10:30', 'm/d/yyyy h:mm'],
    ['1/2/2027 10:30 AM', 46389.4375, '1/2/2027 10:30 AM', 'm/d/yyyy h:mm am/pm'],
    ['1/2/2027 10:30:15 PM', 46389.93767361111, '1/2/2027 10:30:15 PM', 'm/d/yyyy h:mm:ss am/pm'],
    ['Jan 2, 2027 10:30 AM', 46389.4375, 'Jan 2, 2027 10:30 AM', 'mmm d, yyyy h:mm am/pm'],
    ['Sat, Jan 2, 2027', 46389, 'Sat, Jan 2, 2027', 'ddd, mmm d, yyyy'],
    ['Saturday, January 2, 2027', 46389, 'Saturday, January 2, 2027', 'dddd, mmmm d, yyyy'],
    ['10 AM', 0.4166666666666667, '10:00 AM', 'h:mm am/pm'],
    ['10am', 0.4166666666666667, '10:00 AM', 'h:mm am/pm'],
    ['10:30am', 0.4375, '10:30 AM', 'h:mm am/pm'],
    ['10:30 pm', 0.9375, '10:30 PM', 'h:mm am/pm'],
    ['22:30', 0.9375, '22:30', 'h:mm'],
    ['24:00', 1, '24:00:00', '[h]:mm:ss'],
    ['25:30', 1.0625, '25:30:00', '[h]:mm:ss'],
    ['10:60', 0.4583333333333333, '11:00', 'h:mm'],
    ['9:05', 0.3784722222222222, '9:05', 'h:mm'],
    ['09:05', 0.3784722222222222, '9:05', 'h:mm'],
    ['10:30:15 AM', 0.43767361111111114, '10:30:15 AM', 'h:mm:ss am/pm'],
    ['0:45', 0.03125, '0:45', 'h:mm'],
    ['-5%', -0.05, '-5%', '0%'],
    ['0.5%', 0.005, '0.50%', '0.00%'],
    ['50.5%', 0.505, '50.50%', '0.00%'],
    ['50.55%', 0.5055, '50.55%', '0.00%'],
    ['50.555%', 0.50555, '50.56%', '0.00%'],
    ['1,234%', 12.34, '1234%', '0%'],
    ['%5', 0.05, '5%', '0%'],
    ['$1,234.5', 1234.5, '$1,234.50', '"$"#,##0.00'],
    ['$1,234.567', 1234.567, '$1,234.57', '"$"#,##0.00'],
    ['$0.5', 0.5, '$0.50', '"$"#,##0.00'],
    ['$-5', -5, '-$5', '"$"#,##0'],
    ['($5)', -5, '-$5', '"$"#,##0'],
    ['(5.25)', -5.25, '-5.25'],
    ['(1,234)', -1234, '-1,234', '#,##0'],
    ['5$', 5, '5$', '#,##0"$"'],
    ['$ 5', 5, '$5', '"$"#,##0'],
    ['€1.234', 1.234, '€1.23', '"€"#,##0.00'],
    ['1,234,567.891', 1234567.891, '1,234,567.89', '#,##0.00'],
    ['1234.50', 1234.5, '1234.5'],
    ['1.50', 1.5, '1.5'],
    ['1.0', 1, '1'],
    ['.50', 0.5, '0.5'],
    ['-.5', -0.5, '-0.5'],
    ['1e-3', 0.001, '1.00E-03', '0.00E+00'],
    ['1.5E3', 1500, '1.50E+03', '0.00E+00'],
    ['1E5', 100000, '1.00E+05', '0.00E+00'],
    ['-1,234', -1234, '-1,234', '#,##0'],
    ['- 5', -5, '-5'],
    ['10-12', 46307, '10-12', 'm-d'],
    ['3/4', 46085, '3/4', 'm/d'],
    ['1:2:3', 0.043090277777777776, '1:02:03', 'h:mm:ss'],
    ['1/2/3', 37623, '1/2/2003', 'm/d/yyyy'],
    ['10/2027', 46661, '10/2027', 'm/yyyy'],
    ['2027', 2027, '2027'],
    ['12/31/1899', 1, '12/31/1899', 'm/d/yyyy'],
    ['1/1/1900', 2, '1/1/1900', 'm/d/yyyy'],
    ['12/30/1899', 0, '12/30/1899', 'm/d/yyyy'],
    ['1/1/1800', -36522, '1/1/1800', 'm/d/yyyy'],
    ['2027-01-02 ', 46389, '2027-01-02', 'yyyy-mm-dd'],
    [' $5', 5, '$5', '"$"#,##0'],
    ['may 5', 46147, 'May 5', 'mmmm d'],
    ['5 May', 46147, '5 May', 'd mmmm'],
    ['Sep 5, 2027', 46635, 'Sep 5, 2027', 'mmm d, yyyy'],
    ['2027-01-02 10:30 PM', 46389.9375, '2027-01-02 10:30 PM', 'yyyy-mm-dd h:mm am/pm'],
    ['50%', 0.5, '50%', '0%'],
    ['12.5%', 0.125, '12.50%', '0.00%'],
    ['1,234', 1234, '1,234', '#,##0'],
    ['1,234.5', 1234.5, '1,234.50', '#,##0.00'],
    ['$5', 5, '$5', '"$"#,##0'],
    ['-$5.25', -5.25, '-$5.25', '"$"#,##0.00'],
    ['$1,000', 1000, '$1,000', '"$"#,##0'],
    ['1/2/2027', 46389, '1/2/2027', 'm/d/yyyy'],
    ['2027-01-02', 46389, '2027-01-02', 'yyyy-mm-dd'],
    ['Jan 2, 2027', 46389, 'Jan 2, 2027', 'mmm d, yyyy'],
    ['10:30', 0.4375, '10:30', 'h:mm'],
    ['10:30 AM', 0.4375, '10:30 AM', 'h:mm am/pm'],
    ['2027-01-02 10:30', 46389.4375, '2027-01-02 10:30', 'yyyy-mm-dd h:mm'],
    ['1e3', 1000, '1.00E+03', '0.00E+00'],
    ['007', 7, '7'],
    ['+5', 5, '5'],
    [' 5 ', 5, '5'],
    ['TRUE', true, 'TRUE'],
    ['true', true, 'TRUE'],
    ['(5)', -5, '-5'],
    ['.5', 0.5, '0.5'],
    ['5.', 5, '5'],
    ['1/2', 46024, '1/2', 'm/d'],
    ['€5', 5, '€5', '"€"#,##0'],
    ['12:30:15', 0.5210069444444444, '12:30:15', 'h:mm:ss'],
  ]
  await type(
    `A1:A${String(typed.length)}`,
    typed.map(([text]) => [text]),
  )
  const got = await cells(`Sheet1!A1:A${String(typed.length)}`)
  for (const [i, [text, value, shown, pattern = null]] of typed.entries()) {
    assert.deepEqual(got[i]?.[0], [value, shown, pattern], text)
  }
  const plain = [
    'January',
    '13/1/2027',
    '2027-02-30',
    '2/30/2027',
    '1.2.2027',
    '2027-01-02T10:30:00Z',
    'Saturday',
    '5 %',
    '£5',
    '¥5',
    '₫5',
    'USD 5',
    '1,23',
    '12,34,567',
    '--5',
    '0x10',
    '1 000',
    '1_000',
    '#1',
    'TRUE ',
    'yes',
    'T',
    '  ',
    '1:2',
    '555-1234',
    '(555) 123-4567',
    '5 items',
    '1.2.3',
    'Q1 2027',
    'May',
    'Sept 5, 2027',
    'noon',
    '5p',
    '1/2/2027 10',
  ]
  await type(
    `B1:B${String(plain.length)}`,
    plain.map((text) => [text]),
  )
  const kept = await cells(`Sheet1!B1:B${String(plain.length)}`)
  for (const [i, text] of plain.entries()) assert.deepEqual(kept[i]?.[0], [text, text, null], text)

  // Typed again over each of these: a currency, a plain or a scientific number
  // format stays; a percent, a date or a time does only for its own.
  const kinds = ['7', '7.5', '50%', '$5', '1/2/2027', '10:30', '1,234', '1e3', 'abc', 'TRUE']
  const unlike: [shown: string, pattern: string | null][] = [
    ['7', null],
    ['7.5', null],
    ['50%', '0%'],
    ['$5', '"$"#,##0'],
    ['1/2/2027', 'm/d/yyyy'],
    ['10:30', 'h:mm'],
    ['1,234', '#,##0'],
    ['1.00E+03', '0.00E+00'],
    ['abc', null],
    ['TRUE', null],
  ]
  const over: [was: string, now: [shown: string, pattern: string | null][]][] = [
    ['7', unlike],
    ['50%', unlike],
    [
      '$5',
      [
        ['$7', '"$"#,##0'],
        ['$8', '"$"#,##0'],
        ['50%', '0%'],
        ['$5', '"$"#,##0'],
        ['1/2/2027', 'm/d/yyyy'],
        ['10:30', 'h:mm'],
        ['$1,234', '"$"#,##0'],
        ['$1,000', '"$"#,##0'],
        ['abc', '"$"#,##0'],
        ['TRUE', '"$"#,##0'],
      ],
    ],
    ['1/2/2027', unlike],
    ['10:30', unlike],
    [
      '1,234',
      [
        ['7', '#,##0'],
        ['8', '#,##0'],
        ['50%', '0%'],
        ['5', '#,##0'],
        ['1/2/2027', 'm/d/yyyy'],
        ['10:30', 'h:mm'],
        ['1,234', '#,##0'],
        ['1,000', '#,##0'],
        ['abc', '#,##0'],
        ['TRUE', '#,##0'],
      ],
    ],
    [
      '1e3',
      [
        ['7.00E+00', '0.00E+00'],
        ['7.50E+00', '0.00E+00'],
        ['50%', '0%'],
        ['5.00E+00', '0.00E+00'],
        ['1/2/2027', 'm/d/yyyy'],
        ['10:30', 'h:mm'],
        ['1.23E+03', '0.00E+00'],
        ['1.00E+03', '0.00E+00'],
        ['abc', '0.00E+00'],
        ['TRUE', '0.00E+00'],
      ],
    ],
    ['abc', unlike],
  ]
  const again = `D1:M${String(over.length)}`
  await type(
    again,
    over.map(([was]) => kinds.map(() => was)),
  )
  await type(
    again,
    over.map(() => kinds),
  )
  const retyped = await cells(`Sheet1!${again}`)
  for (const [i, [was, now]] of over.entries()) {
    assert.deepEqual(
      retyped[i]?.map((cell) => arr(cell).slice(1)),
      now,
      was,
    )
  }

  // Over a format the cell was given.
  const given: [
    type: string,
    pattern: string,
    now: [value: JsonValue, shown: string, pattern: string | null][],
  ][] = [
    [
      'NUMBER',
      '0.000',
      [
        [7, '7.000', '0.000'],
        [7.5, '7.500', '0.000'],
        [0.5, '50%', '0%'],
        [5, '5.000', '0.000'],
        [46389, '1/2/2027', 'm/d/yyyy'],
        [0.4375, '10:30', 'h:mm'],
        [1234, '1234.000', '0.000'],
        [1000, '1000.000', '0.000'],
        ['abc', 'abc', '0.000'],
        [true, 'TRUE', '0.000'],
      ],
    ],
    [
      'PERCENT',
      '0.0%',
      [
        [7, '7', null],
        [7.5, '7.5', null],
        [0.5, '50.0%', '0.0%'],
        [5, '$5', '"$"#,##0'],
        [46389, '1/2/2027', 'm/d/yyyy'],
        [0.4375, '10:30', 'h:mm'],
        [1234, '1,234', '#,##0'],
        [1000, '1.00E+03', '0.00E+00'],
        ['abc', 'abc', null],
        [true, 'TRUE', null],
      ],
    ],
    [
      'DATE',
      'yyyy-mm-dd',
      [
        [7, '7', null],
        [7.5, '7.5', null],
        [0.5, '50%', '0%'],
        [5, '$5', '"$"#,##0'],
        [46389, '2027-01-02', 'yyyy-mm-dd'],
        [0.4375, '10:30', 'h:mm'],
        [1234, '1,234', '#,##0'],
        [1000, '1.00E+03', '0.00E+00'],
        ['abc', 'abc', null],
        [true, 'TRUE', null],
      ],
    ],
    [
      'TEXT',
      '@',
      [
        ['7', '7', '@'],
        ['7.5', '7.5', '@'],
        ['50%', '50%', '@'],
        ['$5', '$5', '@'],
        ['1/2/2027', '1/2/2027', '@'],
        ['10:30', '10:30', '@'],
        ['1,234', '1,234', '@'],
        ['1e3', '1e3', '@'],
        ['abc', 'abc', '@'],
        ['TRUE', 'TRUE', '@'],
      ],
    ],
    [
      'CURRENCY',
      '"$"#,##0.00',
      [
        [7, '$7.00', '"$"#,##0.00'],
        [7.5, '$7.50', '"$"#,##0.00'],
        [0.5, '50%', '0%'],
        [5, '$5.00', '"$"#,##0.00'],
        [46389, '1/2/2027', 'm/d/yyyy'],
        [0.4375, '10:30', 'h:mm'],
        [1234, '$1,234.00', '"$"#,##0.00'],
        [1000, '$1,000.00', '"$"#,##0.00'],
        ['abc', 'abc', '"$"#,##0.00'],
        [true, 'TRUE', '"$"#,##0.00'],
      ],
    ],
  ]
  const requests = given.map(([type, pattern], row) => ({
    repeatCell: {
      range: {
        sheetId: 0,
        startRowIndex: 20 + row,
        endRowIndex: 21 + row,
        startColumnIndex: 3,
        endColumnIndex: 13,
      },
      cell: { userEnteredFormat: { numberFormat: { type, pattern } } },
      fields: 'userEnteredFormat.numberFormat',
    },
  }))
  assert.equal((await post(`${base}:batchUpdate`, tenant, { requests })).status, 200)
  await type(
    'D21:M25',
    given.map(() => kinds),
  )
  const styled = await cells('Sheet1!D21:M25')
  for (const [i, [, pattern, now]] of given.entries()) assert.deepEqual(styled[i], now, pattern)

  // A formula is shown as what it reads is.
  await type('P1:P8', [
    ['$5'],
    ['7'],
    ['50%'],
    ['1/2/2027'],
    ['1/5/2027'],
    ['10:30'],
    ['1,234'],
    ['1e3'],
  ])
  const formulas: [formula: string, shown: string, pattern: string | null][] = [
    ['=P1', '$5', '"$"#,##0'],
    ['=P1+1', '$6', '"$"#,##0'],
    ['=P1+P2', '$12', '"$"#,##0'],
    ['=P2+P1', '$12', '"$"#,##0'],
    ['=P3', '50%', '0%'],
    ['=P3+1', '150%', '0%'],
    ['=P3*2', '1', null],
    ['=P3+P1', '550%', '0%'],
    ['=SUM(P1:P3)', '$13', '"$"#,##0'],
    ['=SUM(P2:P3)', '7.5', null],
    ['=SUM(P3:P4)', '4638950%', '0%'],
    ['=AVERAGE(P1:P2)', '$6', '"$"#,##0'],
    ['=MAX(P3:P3)', '50%', '0%'],
    ['=P4', '1/2/2027', 'm/d/yyyy'],
    ['=P4+1', '1/3/2027', 'm/d/yyyy'],
    ['=P4-P5', '-3', null],
    ['=P5-P4', '3', null],
    ['=P1/P2', '$1', '"$"#,##0'],
    ['=P1*P3', '$3', '"$"#,##0'],
    ['=P6', '10:30', 'h:mm'],
    ['=P6*2', '21:00', 'h:mm'],
    ['=P7', '1,234', '#,##0'],
    ['=P7+1', '1,235', '#,##0'],
    ['=P8', '1.00E+03', '0.00E+00'],
    ['=P8*2', '2.00E+03', '0.00E+00'],
    ['=COUNT(P1:P8)', '8', null],
    ['=MIN(P1:P2)', '$5', '"$"#,##0'],
    ['=-P1', '-$5', '"$"#,##0'],
    ['=(P1)', '$5', '"$"#,##0'],
    ['=1+P1', '$6', '"$"#,##0'],
  ]
  await type(
    `Q1:Q${String(formulas.length)}`,
    formulas.map(([formula]) => [formula]),
  )
  const read = await cells(`Sheet1!Q1:Q${String(formulas.length)}`)
  for (const [i, [formula, shown, pattern]] of formulas.entries()) {
    assert.deepEqual(arr(read[i]?.[0]).slice(1), [shown, pattern], formula)
  }
  await type('S1:T1', [['1/2/2027 9:00', '1/2/2027 17:00']])
  await type('S2:T2', [['=T1-S1', '=(T1-S1)*24']])
  const [between, hours] = (await cells('Sheet1!S2:T2'))[0] ?? []
  assert.deepEqual([arr(between)[2], Math.round(Number(arr(hours)[1]))], [null, 8])
  // Years so early are no dates, and a long run of spaces is read at once.
  const early = ['0042-07', '0001-01-01', `-${' '.repeat(49_000)}x`]
  const began = Date.now()
  await type(
    'U1:U3',
    early.map((text) => [text]),
  )
  assert.ok(Date.now() - began < 10_000)
  assert.deepEqual(
    (await cells('Sheet1!U1:U3')).map((row) => arr(row[0])[0]),
    early,
  )
  // What a condition compares with is read as typed, and a CSV quotes commas.
  const than = (kind: string, userEnteredValue: string, numberValue: number): boolean | undefined =>
    holds(
      { type: kind, values: [{ userEnteredValue }] },
      { effectiveValue: { numberValue } },
      () => ({}),
    )
  assert.ok(than('NUMBER_EQ', '$5', 5) && !than('NUMBER_NOT_EQ', '$5', 5))
  assert.ok(than('NUMBER_GREATER', '50%', 0.6) && than('NUMBER_LESS', '1,000', 999))
  const file = String(obj((await post(`${at}/v4/spreadsheets`, tenant, {})).body).spreadsheetId)
  await api(`${at}/v4/spreadsheets/${file}/values/A1:C1?valueInputOption=USER_ENTERED`, tenant, {
    method: 'PUT',
    body: JSON.stringify({ values: [['$1234.5', 'Jan 2, 2027', 'a "b"']] }),
  })
  const exported = await api(`${at}/drive/v3/files/${file}/export?mimeType=text/csv`, tenant)
  assert.equal(exported.body, '"$1,234.50","Jan 2, 2027","a ""b"""')
  // A date with no year is in the world's.
  await type('R1', [['3/4']])
  assert.deepEqual((await cells('Sheet1!R1'))[0]?.[0], [46085, '3/4', 'm/d'])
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
    'sync: a token that is not one is a 410',
    (await api(`${events}?syncToken=nope`, 't1')).status,
    410,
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

const calendarPage = (url: string): Promise<Obj> => good(api(url, 't1'))

const patchCalendar = (url: string, body: Obj): Promise<Obj> =>
  good(api(url, 't1', { method: 'PATCH', body: JSON.stringify(body) }))

// Live Calendar resumes an ordered listing past the last event shown, even when
// it moved or disappeared between pages.
async function calendarPagesHttp(at: string): Promise<void> {
  const base = `${at}/_run/pages`
  await reset(base, { tenants: ['t1'], epoch: EPOCH })
  const v3 = `${base}/calendar/v3`
  const cal = `${v3}/calendars/primary`
  const events = `${cal}/events`
  const slot = { start: { date: '2027-04-01' }, end: { date: '2027-04-02' } }
  for (const id of ['aaaa1', 'bbbb2', 'cccc3']) {
    assert.equal((await post(events, 't1', { ...slot, id, summary: id })).status, 200)
  }
  const ordered = `${events}?orderBy=updated&maxResults=1`
  let page = await calendarPage(ordered)
  const seen = field(page.items, 'summary')
  await patchCalendar(`${events}/aaaa1`, { summary: 'Edited' })
  while (page.nextPageToken !== undefined) {
    page = await calendarPage(`${ordered}&pageToken=${String(page.nextPageToken)}`)
    seen.push(...field(page.items, 'summary'))
    assert.ok(seen.length <= 4)
  }
  eq('pages: editing the first event leaves the second in the listing', seen, [
    'aaaa1',
    'bbbb2',
    'cccc3',
    'Edited',
  ])
  const synced = await calendarPage(`${events}?syncToken=${String(page.nextSyncToken)}`)
  assert.deepEqual(synced.items, [])

  const byStart = `${events}?orderBy=startTime&singleEvents=true&maxResults=1`
  const first = await calendarPage(byStart)
  const [removed] = field(first.items, 'id')
  assert.equal((await api(`${events}/${removed}`, 't1', { method: 'DELETE' })).status, 204)
  const second = await calendarPage(`${byStart}&pageToken=${String(first.nextPageToken)}`)
  const third = await calendarPage(`${byStart}&pageToken=${String(second.nextPageToken)}`)
  eq(
    'pages: deleting one of three events at the same time leaves both others',
    [removed ?? null, ...field(second.items, 'id'), ...field(third.items, 'id')],
    ['aaaa1', 'bbbb2', 'cccc3'],
  )
  assert.equal(third.nextPageToken, undefined)
  const delta = await calendarPage(`${events}?syncToken=${String(third.nextSyncToken)}`)
  assert.deepEqual(field(delta.items, 'id'), [removed])
  assert.equal((await api(`${byStart}&pageToken=invalid`, 't1')).status, 400)

  const description = 'Team calendar'
  const defaultReminders = [{ method: 'popup', minutes: 9 }]
  await patchCalendar(cal, { description })
  await patchCalendar(`${v3}/users/me/calendarList/primary`, { defaultReminders })
  const series = await good(
    post(events, 't1', { ...slot, recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] }),
  )
  const instances = await calendarPage(`${events}/${String(series.id)}/instances`)
  assert.deepEqual(field(instances.items, 'recurringEventId'), [series.id, series.id, series.id])
  for (const list of [await calendarPage(events), instances]) {
    assert.equal(list.description, description)
    assert.deepEqual(list.defaultReminders, defaultReminders)
  }
}

// Every answer here is one live Calendar gave to the same requests on 2026-12-22.
async function calendarEditsHttp(at: string): Promise<void> {
  const base = `${at}/_run/edits`
  await reset(base, { tenants: ['t1'], epoch: EPOCH })
  const events = `${base}/calendar/v3/calendars/primary/events`
  const at9 = (day: string, from = '09:00', to = '10:00'): Obj => ({
    start: { dateTime: `2026-05-${day}T${from}:00Z`, timeZone: 'UTC' },
    end: { dateTime: `2026-05-${day}T${to}:00Z`, timeZone: 'UTC' },
  })
  const make = async (body: Obj): Promise<string> =>
    String(obj((await post(events, 't1', body)).body).id)
  const send = (method: string, id: string, body?: Obj): ReturnType<typeof api> =>
    api(`${events}/${id}`, 't1', {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  const listed = async (query: string): Promise<Obj[]> =>
    arr(obj((await api(`${events}?timeZone=UTC&${query}`, 't1')).body).items).map(obj)
  const refusal = async (query: string): Promise<JsonValue> => {
    const { status, body } = await api(`${events}?${query}`, 't1')
    return [status, obj(obj(body).error).message ?? null]
  }
  const five = { recurrence: ['RRULE:FREQ=DAILY;COUNT=5'], summary: 'S', description: 'base' }

  // An edit of a series reaches a changed instance in what it really changes.
  const s1 = await make({ ...at9('03'), ...five })
  const of = (day: string): string => `${s1}_202605${day}T090000Z`
  await send('PATCH', of('04'), { summary: 'mine' })
  await send('PATCH', of('05'), { description: 'mine' })
  await send('PATCH', of('06'), at9('06', '15:00', '16:00'))
  const shown = async (): Promise<JsonValue> =>
    (await listed('singleEvents=true&orderBy=startTime')).map((ev) => [
      ev.summary ?? null,
      ev.description ?? null,
      ev.location ?? null,
      String(obj(ev.start).dateTime).slice(8, 16),
      String(obj(ev.end).dateTime).slice(11, 16),
    ])
  const rows = (notes: [string, string][], end = '10:00', late = '16:00'): JsonValue =>
    notes.map(([summary, description], i) =>
      i === 3
        ? [summary, description, 'Room 1', '06T15:00', late]
        : [summary, description, 'Room 1', `0${String(i + 3)}T09:00`, end],
    )
  await send('PATCH', s1, { location: 'Room 1', summary: 'S' })
  const own: [string, string][] = [
    ['S', 'base'],
    ['mine', 'base'],
    ['S', 'mine'],
    ['S', 'base'],
    ['S', 'base'],
  ]
  assert.deepEqual(await shown(), rows(own))
  await send('PATCH', s1, { description: 'new' })
  const told = own.map(([summary]): [string, string] => [summary, 'new'])
  assert.deepEqual(await shown(), rows(told))
  await send('PATCH', s1, { end: { dateTime: '2026-05-03T09:30:00Z', timeZone: 'UTC' } })
  assert.deepEqual(await shown(), rows(told, '09:30', '15:30'))
  await send('PATCH', s1, { summary: 'all' })
  const same = told.map(([, description]): [string, string] => ['all', description])
  assert.deepEqual(await shown(), rows(same, '09:30', '15:30'))

  // A list of whole series has one where an instance was due, and a changed
  // instance where it was due and where it is. A cancelled one is a stub.
  await send('DELETE', of('07'))
  await send('PATCH', of('06'), at9('20'))
  const day = (from: string, to: string): string =>
    `timeMin=2026-05-${from}:00Z&timeMax=2026-05-${to}:00Z`
  const ids = (found: Obj[]): JsonValue[] => found.map((ev) => ev.id ?? null)
  assert.deepEqual(ids(await listed(day('04T00:00', '05T00:00'))), [s1, of('04')])
  assert.deepEqual(ids(await listed(day('04T12:00', '05T00:00'))), [])
  assert.deepEqual(ids(await listed(day('06T00:00', '07T00:00'))), [s1, of('06')])
  assert.deepEqual(ids(await listed(day('20T00:00', '21T00:00'))), [of('06')])
  const [, stub] = await listed(day('07T00:00', '08T00:00'))
  assert.deepEqual(stub, {
    kind: 'calendar#event',
    etag: stub?.etag ?? null,
    id: of('07'),
    status: 'cancelled',
    recurringEventId: s1,
    originalStartTime: { dateTime: '2026-05-07T09:00:00Z', timeZone: 'UTC' },
  })
  assert.match(String(stub?.etag), /^"\d+"$/)
  const [, whole] = await listed(`showDeleted=true&${day('07T00:00', '08T00:00')}`)
  assert.equal(whole?.summary, 'all')

  // A deleted event is still there to be read, but not to be deleted again.
  const once = await make({ ...at9('10'), summary: 'once' })
  for (const id of [once, of('03'), s1]) {
    assert.equal((await send('DELETE', id)).status, 204)
    const again = await send('DELETE', id)
    assert.deepEqual(
      [again.status, obj(obj(again.body).error).message],
      [410, 'Resource has been deleted'],
    )
    const read = await api(`${events}/${id}`, 't1')
    assert.deepEqual([read.status, obj(read.body).status], [200, 'cancelled'])
  }
  assert.deepEqual([await listed(''), await listed('singleEvents=true')], [[], []])
  // With the changed instances, which stay as cancelled events of their own.
  const all = [s1, ...['04', '05', '06', '07'].map(of), once, of('03')]
  assert.deepEqual(ids(await listed('showDeleted=true')), all)
  await send('PATCH', once, { summary: 'renamed' })
  assert.deepEqual(await listed(''), [])

  // An all-day series hands on its guests and its color too, and stays all-day.
  const allDay = (day: string, to: string): Obj => ({
    start: { date: `2026-06-${day}` },
    end: { date: `2026-06-${to}` },
  })
  const days = await make({ ...allDay('01', '02'), recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] })
  const second = `${days}_20260602`
  await send('PATCH', second, { summary: 'mine' })
  const guests = [{ email: 'guest@example.com' }]
  await send('PATCH', days, { attendees: guests, colorId: '5', end: { date: '2026-06-03' } })
  const { summary, attendees, colorId, end } = obj((await send('GET', second)).body)
  assert.deepEqual(
    [summary, attendees, colorId, end],
    ['mine', [{ ...guests[0], responseStatus: 'needsAction' }], '5', { date: '2026-06-04' }],
  )

  // A series is not due on a day it leaves out, its first one too.
  await make({ ...at9('28'), recurrence: ['RRULE:FREQ=DAILY;COUNT=3', 'EXDATE:20260528T090000Z'] })
  const on = (day: string): string =>
    `timeMin=2026-05-${day}T00:00:00Z&timeMax=2026-05-${day}T23:00:00Z`
  assert.equal((await listed(on('28'))).length, 0)
  assert.equal((await listed(on('29'))).length, 1)

  assert.equal(arr(await refusal('syncToken=0&maxResults=abc'))[0], 400)
  for (const [query, message] of [
    ['orderBy=startTime', 'The requested ordering is not available for the particular query.'],
    ['orderBy=bogus', "Invalid string value: 'bogus'. Allowed values: [startTime, updated]"],
    ['timeMin=2026-05-01', 'Bad Request'],
    ['timeMax=2026-05-01T00:00:00', 'Bad Request'],
    ['maxResults=0', "Invalid value '0'. Values must be within the range: [1, ∞)"],
    ['syncToken=0&maxResults=0', "Invalid value '0'. Values must be within the range: [1, ∞)"],
  ] as const) {
    assert.deepEqual(await refusal(query), [400, message])
  }
}

// What Google's reference gives each parameter and field of Calendar's methods,
// and what live Calendar answered on 2026-12-22 where the note says so.
async function calendarAsksHttp(at: string): Promise<void> {
  const base = `${at}/_run/asks`
  const v3 = `${base}/calendar/v3`
  const events = `${v3}/calendars/primary/events`
  const shared = (id: string, accessRole: string): Obj => ({
    id: `${id}@group.calendar.google.com`,
    summary: id,
    timeZone: 'UTC',
    accessRole,
    events: ['default', 'private', 'public', 'confidential'].map((visibility, i) => ({
      id: `${id.replaceAll(/[^a-v]/g, '')}${visibility.replaceAll(/[^a-v]/g, '')}`,
      summary: `Budget ${visibility}`,
      visibility,
      extendedProperties: { private: { team: visibility } },
      recurrence: ['RRULE:FREQ=DAILY;COUNT=2'],
      start: { dateTime: `2026-03-0${String(i + 1)}T09:00:00Z`, timeZone: 'UTC' },
      end: { dateTime: `2026-03-0${String(i + 1)}T10:00:00Z`, timeZone: 'UTC' },
    })),
  })
  const calendars = [
    shared('busy', 'freeBusyReader'),
    shared('read', 'reader'),
    shared('half', 'writerWithoutPrivateAccess'),
    { ...shared('hid', 'owner'), hidden: true },
  ]
  await reset(base, { tenants: ['t1'], epoch: EPOCH, extras: { calendars } })
  const get = async (url: string): Promise<Obj> => obj((await api(url, 't1')).body)
  const send = async (method: string, url: string, body?: Obj): Promise<Obj> => {
    const init = body === undefined ? { method } : { method, body: JSON.stringify(body) }
    return obj((await api(url, 't1', init)).body)
  }
  const make = (body: Obj, query = ''): Promise<Obj> => send('POST', `${events}?${query}`, body)
  const summaries = async (query: string): Promise<string[]> =>
    field((await get(`${events}?${query}`)).items, 'summary')
  const show = (...held: (JsonValue | undefined)[]): JsonValue[] => held.map((one) => one ?? null)
  const refusal = (body: Obj): JsonValue => {
    const { code, errors } = obj(body.error)
    return [code ?? null, obj(arr(errors)[0]).reason ?? null]
  }
  const timed = (day: string, hour = '09'): Obj => ({
    start: { dateTime: `2026-05-${day}T${hour}:00:00Z`, timeZone: 'UTC' },
    end: { dateTime: `2026-05-${day}T${hour}:30:00Z`, timeZone: 'UTC' },
  })

  // The fields every event answers with. Live, an etag is twice the update's
  // time in microseconds, the organizer is the calendar and the link names both.
  const plain = await make({ ...timed('01'), id: 'plain', summary: 'Plain' })
  const whose = (ev: Obj): JsonValue => [ev.creator ?? null, ev.organizer ?? null]
  eq('asks: an event has the fields Google gives it', show(plain.etag, plain.eventType), [
    `"${String(Date.parse(String(plain.updated)) * 2000)}"`,
    'default',
  ])
  eq('asks: its reminders and its sequence', show(plain.reminders, plain.sequence), [
    { useDefault: true },
    0,
  ])
  const me = { email: 'integ@example.com', self: true }
  eq('asks: its creator and its organizer', whose(plain), [me, me])
  const eid = String(plain.htmlLink).split('eid=')[1] ?? ''
  eq(
    'asks: its link names it and its calendar',
    Buffer.from(eid, 'base64url').toString(),
    'plain integ@example.com',
  )
  const half = `${v3}/calendars/half@group.calendar.google.com/events`
  const halves = arr((await get(half)).items).map(obj)
  eq('asks: a secondary calendar organizes its events', whose(halves[0] ?? {}), [
    { email: 'integ@example.com' },
    { email: 'half@group.calendar.google.com', displayName: 'half', self: true },
  ])

  // Who may see what a shared calendar holds.
  const seen = (rows: Obj[]): JsonValue[] =>
    rows.map((ev) => [ev.summary ?? null, ev.recurringEventId === undefined])
  eq('asks: a private event keeps its details from some writers', seen(halves), [
    ['Budget default', true],
    [null, true],
    ['Budget public', true],
    [null, true],
  ])
  const read = `${v3}/calendars/read@group.calendar.google.com/events`
  eq('asks: and from a reader', seen(arr((await get(read)).items).map(obj)), seen(halves))
  eq('asks: whose search does not find it either', (await summariesAt(read, 'q=budget')).length, 2)
  const [first] = arr((await get(read)).items).map(obj)
  const reader = { email: 'read@group.calendar.google.com', self: true }
  eq('asks: nobody else made what a reader sees', obj(first).creator ?? null, reader)
  const link = String(halves[0]?.htmlLink).split('eid=')[1] ?? ''
  eq(
    "asks: a secondary calendar's link shortens its address",
    Buffer.from(link, 'base64url').toString(),
    `${String(halves[0]?.id)} half@g`,
  )
  const busy = `${v3}/calendars/busy@group.calendar.google.com/events`
  const [shut] = arr((await get(busy)).items).map(obj)
  const veiled = arr((await get(read)).items).map(obj)[1]
  eq(
    'asks: who may only see when a calendar is busy sees no rule, a reader does',
    show((await get(`${busy}/${String(shut?.recurringEventId)}`)).recurrence, veiled?.recurrence),
    [null, ['RRULE:FREQ=DAILY;COUNT=2']],
  )
  eq(
    'asks: a free/busy reader sees single events, only the public ones whole',
    seen(arr((await get(busy)).items).map(obj)),
    [
      [null, false],
      [null, false],
      [null, false],
      [null, false],
      ['Budget public', false],
      ['Budget public', false],
      [null, false],
      [null, false],
    ],
  )
  eq('asks: and searches those', (await summariesAt(busy, 'q=budget')).length, 2)
  eq(
    'asks: nor finds a hidden event by its properties',
    [
      await summariesAt(read, 'privateExtendedProperty=team=private'),
      await summariesAt(read, 'privateExtendedProperty=team=default'),
    ],
    [[], ['Budget default']],
  )
  eq(
    'asks: a writer without private access may write',
    (await send('POST', half, timed('01'))).status ?? null,
    'confirmed',
  )
  eq(
    'asks: but not to a private event',
    [
      refusal(await send('PATCH', `${half}/${String(halves[1]?.id)}`, { summary: 'x' })),
      refusal(await send('DELETE', `${half}/${String(halves[1]?.id)}`)),
    ],
    Array(2).fill([403, 'requiredAccessLevel']),
  )

  async function summariesAt(url: string, query: string): Promise<string[]> {
    return field((await get(`${url}?${query}`)).items, 'summary')
  }

  // Each filter of a listing.
  const { id: mineId } = await make({
    ...timed('02'),
    summary: 'Mine',
    iCalUID: 'abc@example.org',
    eventType: 'focusTime',
    focusTimeProperties: { chatStatus: 'doNotDisturb' },
    extendedProperties: { private: { team: 'a', n: '1' }, shared: { room: 'x=y' } },
  })
  await make({
    ...timed('03'),
    id: 'other0',
    summary: 'Other',
    extendedProperties: { private: { team: 'a', n: '2' } },
  })
  for (const [query, want] of [
    ['iCalUID=abc@example.org', ['Mine']],
    ['iCalUID=plain@google.com', ['Plain']],
    ['iCalUID=nobody@google.com', []],
    ['eventTypes=focusTime', ['Mine']],
    ['eventTypes=default', ['Plain', 'Other']],
    ['eventTypes=default&eventTypes=focusTime', ['Plain', 'Mine', 'Other']],
    ['privateExtendedProperty=team%3Da', ['Mine', 'Other']],
    ['privateExtendedProperty=team%3Da&privateExtendedProperty=n%3D2', ['Other']],
    ['sharedExtendedProperty=room%3Dx%3Dy', ['Mine']],
    ['sharedExtendedProperty=team%3Da', []],
    ['q=INTEG@example.com', ['Plain', 'Mine', 'Other']],
    ['timeMax=2026-05-02T09:00:00Z', ['Plain']],
    ['timeMax=2026-05-02T09:00:00.500Z', ['Plain']],
    ['timeMin=2026-05-03T00:00:00Z&timeMax=2026-05-01T00:00:00Z', []],
  ] as const) {
    eq(`asks: a listing with ${query}`, await summaries(query), [...want])
  }
  const mine = await get(`${events}/${String(mineId)}`)
  eq('asks: a focus time keeps its properties', mine.focusTimeProperties ?? null, {
    chatStatus: 'doNotDisturb',
  })

  // What changed since a time, and what was deleted since it.
  const mark = String((await make({ ...timed('04'), id: 'gone0', summary: 'Gone' })).updated)
  await send('DELETE', `${events}/gone0`)
  const since = arr((await get(`${events}?updatedMin=${mark}`)).items).map(obj)
  eq('asks: updatedMin names a deleted event, without its details', since, [
    { kind: 'calendar#event', etag: since[0]?.etag ?? null, id: 'gone0', status: 'cancelled' },
  ])
  eq(
    'asks: and with them for showDeleted',
    await summaries(`updatedMin=${mark}&showDeleted=true`),
    ['Gone'],
  )
  const full = await get(events)
  eq(
    'asks: a listing has its etag, update and reminders',
    [typeof full.etag, ...show(full.updated, full.defaultReminders)],
    show('string', (await get(`${events}/gone0`)).updated, []),
  )
  const start = String(full.nextSyncToken)
  await send('PATCH', `${events}/plain`, { summary: null, location: 'Hall' })
  await make({ ...timed('05'), id: 'late0', summary: 'Late' })
  await send('DELETE', `${events}/late0`)
  eq(
    'asks: a sync names a deleted event',
    arr((await get(`${events}?syncToken=${start}`)).items).map((ev) => {
      const { id, status, summary } = obj(ev)
      return show(id, status, summary)
    }),
    [
      ['plain', 'confirmed', null],
      ['late0', 'cancelled', null],
    ],
  )
  eq(
    'asks: with its details for showDeleted',
    await summaries(`syncToken=${start}&showDeleted=true`),
    ['', 'Late'],
  )

  eq(
    'asks: a sync keeps to the event types asked for',
    [
      await summaries(`syncToken=${start}&showDeleted=true&eventTypes=default`),
      await summaries(`syncToken=${start}&showDeleted=true&eventTypes=focusTime`),
      refusal(await get(`${events}?syncToken=${start}&eventTypes=party`)),
    ],
    [['', 'Late'], ['Late'], [400, 'invalidParameter']],
  )

  // A patch deletes what it sets to null, and merges into start and end.
  await send('PATCH', `${events}/plain`, {
    description: 'd',
    attendees: [{ email: 'g@example.com' }],
  })
  const emptied = await send('PATCH', `${events}/plain`, {
    description: null,
    location: null,
    attendees: null,
  })
  eq(
    'asks: a patch deletes what is null',
    ['summary', 'description', 'location', 'attendees'].filter((name) => name in emptied),
    [],
  )
  await make({
    ...timed('26'),
    id: 'repeat0',
    summary: 'Daily',
    recurrence: ['RRULE:FREQ=DAILY;COUNT=2'],
  })
  const later = await send('PATCH', `${events}/repeat0`, {
    end: { dateTime: '2026-05-26T10:00:00Z' },
  })
  await make({
    id: 'offset0',
    start: { dateTime: '2026-05-27T09:00:00+02:00' },
    end: { dateTime: '2026-05-27T10:00:00+02:00' },
  })
  const bare = await send('PATCH', `${events}/offset0`, {
    end: { dateTime: '2026-05-27T16:00:00' },
  })
  eq('asks: or the one its calendar gives it', bare.end ?? null, {
    dateTime: '2026-05-27T16:00:00+08:00',
    timeZone: 'Asia/Hong_Kong',
  })
  eq(
    'asks: an event keeps its type and its shared id',
    show(
      ...(await Promise.all(
        [{ eventType: 'default' }, { eventType: 'focusTime' }].map(async (body) =>
          refusal(await send('PATCH', `${events}/${String(mineId)}`, body)),
        ),
      )),
      (await send('PATCH', `${events}/${String(mineId)}`, { iCalUID: 'other@example.org' }))
        .iCalUID,
    ),
    [[400, 'eventTypeRestriction'], [null, null], 'abc@example.org'],
  )
  eq('asks: a patch of an end keeps its zone', obj(later.end).timeZone ?? null, 'UTC')
  eq(
    'asks: a patch cannot add a date to a time',
    refusal(await send('PATCH', `${events}/${String(mineId)}`, { start: { date: '2026-05-02' } })),
    [400, 'invalid'],
  )
  const wholeDay = {
    start: { date: '2026-05-02', dateTime: null, timeZone: null },
    end: { date: '2026-05-03', dateTime: null, timeZone: null },
  }
  eq(
    'asks: but can put one in its place',
    (await send('PATCH', `${events}/${String(mineId)}`, wholeDay)).start ?? null,
    { date: '2026-05-02' },
  )

  // Guests.
  const guests = ['a@example.com', 'integ@example.com', 'c@example.com'].map((email) => ({ email }))
  const party = await make({ ...timed('07'), id: 'guests0', attendees: guests })
  const asked = { responseStatus: 'needsAction' }
  eq('asks: a guest has not answered, and one is the organizer', party.attendees ?? null, [
    { email: 'a@example.com', ...asked },
    { email: 'integ@example.com', organizer: true, self: true, ...asked },
    { email: 'c@example.com', ...asked },
  ])
  const kept = (ev: Obj): JsonValue => [arr(ev.attendees).length, ev.attendeesOmitted ?? null]
  eq('asks: maxAttendees keeps them all', kept(await get(`${events}/guests0?maxAttendees=3`)), [
    3,
    null,
  ])
  eq('asks: or only the reader', kept(await get(`${events}/guests0?maxAttendees=2`)), [1, true])
  const [few] = arr((await get(`${events}?maxAttendees=2&iCalUID=guests0@google.com`)).items).map(
    obj,
  )
  eq('asks: in a listing too', kept(few ?? {}), [1, true])

  const answer = { email: 'Integ@example.com', responseStatus: 'accepted' }
  const answered = { attendees: [answer], attendeesOmitted: true }
  await send('PATCH', `${events}/guests0`, answered)
  eq(
    'asks: a reader who saw some guests answers for one',
    arr((await get(`${events}/guests0`)).attendees)
      .map(obj)
      .map((one) => show(one.email, one.self, one.responseStatus)),
    [
      ['a@example.com', null, 'needsAction'],
      ['integ@example.com', true, 'accepted'],
      ['c@example.com', null, 'needsAction'],
    ],
  )
  const rings = { reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 5 }] } }
  const rung = await send('PATCH', `${events}/guests0`, rings)
  const { updated } = await send('PATCH', `${events}/guests0`, {
    reminders: { useDefault: true, overrides: null },
  })
  eq('asks: new reminders are no update', updated ?? null, rung.updated ?? null)

  const whole = await get(`${events}/guests0`)
  const returned = await send('PUT', `${events}/guests0`, { ...whole, ...rings })
  check('asks: but an event sent back whole is one (live)', returned.updated !== rung.updated)
  const both = await send('PATCH', `${events}/guests0`, {
    summary: 'Both',
    reminders: { useDefault: true, overrides: null },
  })
  check('asks: and a new title beside them is one', both.updated !== returned.updated)
  await make({ ...timed('07', '11'), id: 'ring0', recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] })
  const one = `${events}/ring0_20260508T110000Z`
  const own = await send('PATCH', one, { summary: 'Own' })
  await send('PATCH', `${events}/ring0`, rings)
  const now = await get(one)
  eq(
    'asks: nor in the changed instances of a series, which take them',
    show(now.updated, now.reminders),
    show(own.updated, rings.reminders),
  )
  await send('DELETE', `${events}/ring0`)

  // A series read, changed and sent back whole says nothing new of its guests or
  // reminders, so its changed instances keep their own.
  const c = 'c@example.com'
  const team = { attendees: [{ email: 'a@example.com' }] }
  const weekly = { recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] }
  await make({ ...timed('07', '12'), ...team, ...weekly, id: 'back0' })
  const exception = `${events}/back0_20260508T120000Z`
  await send('PATCH', exception, { attendees: [...team.attendees, { email: c }], ...rings })
  const series = await get(`${events}/back0`)
  await send('PUT', `${events}/back0`, { ...series, colorId: '5' })
  const stays = await get(exception)
  eq(
    'asks: a series sent back whole leaves what its instances changed',
    [field(stays.attendees, 'email'), ...show(stays.reminders, stays.colorId)],
    [['a@example.com', c], rings.reminders, '5'],
  )
  const visibilities = async (): Promise<JsonValue[]> =>
    Promise.all(
      [`${events}/back0`, `${events}/back0_20260507T120000Z`, exception].map(
        async (url) => (await get(url)).visibility ?? null,
      ),
    )
  await send('PATCH', `${events}/back0`, { visibility: 'public' })
  await send('PATCH', exception, { visibility: 'private' })
  eq('asks: a stricter instance makes its series so', await visibilities(), [
    'private',
    'private',
    'private',
  ])
  await send('PATCH', exception, { visibility: 'public' })
  eq('asks: a looser one stays as it was', await visibilities(), ['private', 'private', 'private'])
  const secret = await send('PATCH', exception, { visibility: 'confidential' })
  eq('asks: confidential hides as much as private', secret.visibility ?? null, 'confidential')
  await send('DELETE', `${events}/back0`)

  // Conferences and attachments are written only by a caller that says so.
  const meet = { conferenceData: { createRequest: { requestId: 'r1' } } }
  const file = { attachments: [{ fileUrl: 'https://example.com/a.pdf', title: 'a' }] }
  const quiet = await make({ ...timed('08'), id: 'quiet0', ...meet, ...file })
  eq(
    'asks: else they are left out',
    [quiet.conferenceData, quiet.attachments].map((v) => v ?? null),
    [null, null],
  )
  const loud = await send(
    'PATCH',
    `${events}/quiet0?conferenceDataVersion=1&supportsAttachments=true`,
    { ...meet, ...file },
  )
  const { createRequest, conferenceId, entryPoints, conferenceSolution } = obj(loud.conferenceData)
  eq(
    'asks: a conference is made on request',
    show(obj(createRequest).status, obj(obj(conferenceSolution).key).type),
    [{ statusCode: 'success' }, 'hangoutsMeet'],
  )
  check(
    'asks: with a meeting code',
    /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(String(conferenceId)),
    String(conferenceId),
  )
  eq(
    'asks: and a link to it',
    show(obj(arr(entryPoints)[0]).uri, loud.hangoutLink),
    Array(2).fill(`https://meet.google.com/${String(conferenceId)}`),
  )
  const filed = file.attachments.map((one) => ({ iconLink: '', ...one }))
  eq('asks: beside the attachment', loud.attachments ?? null, filed)
  const again = await send('PATCH', `${events}/quiet0?conferenceDataVersion=1`, meet)
  eq('asks: the same request makes no other', again.hangoutLink ?? null, loud.hangoutLink ?? null)
  const other = { conferenceData: { createRequest: { requestId: 'r2' } } }
  const next = await send('PATCH', `${events}/quiet0?conferenceDataVersion=1`, other)
  check('asks: another does', next.hangoutLink !== loud.hangoutLink)
  const after = await send('PUT', `${events}/quiet0`, { ...timed('08'), summary: 'Put' })
  eq(
    'asks: a replacement that says nothing of them keeps them',
    show(after.hangoutLink, after.attachments),
    show(next.hangoutLink, filed),
  )

  // One event read in another zone.
  eq(
    'asks: an event reads in the zone asked for',
    obj((await get(`${events}/guests0?timeZone=Asia/Tokyo`)).start).dateTime ?? null,
    '2026-05-07T18:00:00+09:00',
  )
  // An instance its series lost stays, cancelled: a changed one as it was, any
  // other under a name of Google's own (live).
  const lost = await make({
    ...timed('11'),
    id: 'lost0',
    summary: 'Lost',
    recurrence: ['RRULE:FREQ=DAILY;COUNT=4'],
  })
  const [second, last] = ['lost0_20260512T090000Z', 'lost0_20260514T090000Z']
  await send('PATCH', `${events}/${second}`, { summary: 'Own' })
  await send('PATCH', `${events}/lost0`, { recurrence: ['RRULE:FREQ=DAILY;COUNT=1'] })
  const named = async (id: string): Promise<JsonValue> => {
    const ev = await get(`${events}/${id}`)
    return [
      ev.status ?? null,
      ev.summary ?? null,
      obj(ev.start).dateTime ?? null,
      ev.originalStartTime ?? null,
    ]
  }
  eq('asks: a changed instance its series lost', await named(second), [
    'cancelled',
    'Own',
    '2026-05-12T17:00:00+08:00',
    null,
  ])
  eq('asks: and one never changed', await named(last), [
    'cancelled',
    'CANCELLED',
    '2026-05-14T17:00:00+08:00',
    null,
  ])
  const near = 'timeMin=2026-05-11T00:00:00Z&timeMax=2026-05-15T00:00:00Z'
  const lists = async (query: string): Promise<string[]> =>
    (await summaries(`${near}&${query}`)).sort()
  eq(
    'asks: a listing of single events has both when asked for deleted ones',
    await lists('singleEvents=true&showDeleted=true'),
    ['CANCELLED', 'CANCELLED', 'Lost', 'Own'],
  )
  eq('asks: one of whole series only the changed one', await lists('showDeleted=true'), [
    'Lost',
    'Own',
  ])
  eq(
    'asks: and no other listing any',
    [await lists(''), await lists('singleEvents=true')],
    [['Lost'], ['Lost']],
  )
  await send('PATCH', `${events}/lost0`, { recurrence: lost.recurrence ?? null })
  eq(
    'asks: a rule that grows back has its instances again',
    await lists('singleEvents=true&showDeleted=true'),
    Array(4).fill('Lost'),
  )
  await send('PATCH', `${events}/lost0`, { recurrence: ['RRULE:FREQ=DAILY;COUNT=1'] })
  await send('PATCH', `${events}/${last}`, { status: 'confirmed', summary: 'Taken' })
  await send('PATCH', `${events}/lost0`, { recurrence: lost.recurrence ?? null })
  eq('asks: but one confirmed meanwhile', await lists('singleEvents=true'), [
    'Lost',
    'Lost',
    'Lost',
    'Taken',
  ])
  await send('DELETE', `${events}/${last}`)
  await send('DELETE', `${events}/lost0`)
  await make({
    ...timed('11'),
    id: 'odd00',
    summary: 'Odd',
    recurrence: ['RRULE:FREQ=DAILY;COUNT=4', 'EXRULE:FREQ=DAILY;INTERVAL=2'],
  })
  eq(
    'asks: an EXRULE takes its days out',
    field((await get(`${events}?${near}&singleEvents=true`)).items, 'id'),
    ['odd00_20260512T090000Z', 'odd00_20260514T090000Z'],
  )

  const rules = ['RRULE:FREQ=WEEKLY;COUNT=200', 'EXRULE:FREQ=DAILY']
  await make({ ...timed('11'), id: 'none0', summary: 'None', recurrence: rules })
  eq('asks: however long it runs', await summaries('q=none&singleEvents=true'), [])
  const place = { type: 'officeLocation', officeLocation: { buildingId: 'annex' } }
  await make({
    ...timed('12'),
    summary: 'Desk',
    eventType: 'workingLocation',
    workingLocationProperties: place,
  })
  eq('asks: a search finds where someone works', await summaries('q=annex'), ['Desk'])

  // Free and busy.
  const free = (body: Obj): Promise<Obj> =>
    send('POST', `${v3}/freeBusy`, {
      items: [{ id: 'primary' }, { id: 'nobody@example.com' }],
      ...body,
    })
  const window = { timeMin: '2026-05-07T00:00:00Z', timeMax: '2026-05-08T00:00:00Z' }
  const utc = await free(window)
  eq('asks: free/busy answers in UTC', obj(utc.calendars).primary ?? null, {
    busy: [{ start: '2026-05-07T09:00:00Z', end: '2026-05-07T09:30:00Z' }],
  })
  eq(
    'asks: and says which calendar it cannot find',
    obj(utc.calendars)['nobody@example.com'] ?? null,
    { errors: [{ domain: 'global', reason: 'notFound' }], busy: [] },
  )
  const tokyo = await free({ ...window, timeZone: 'Asia/Tokyo' })
  eq('asks: or in the zone asked for', obj(tokyo.calendars).primary ?? null, {
    busy: [{ start: '2026-05-07T18:00:00+09:00', end: '2026-05-07T18:30:00+09:00' }],
  })
  for (const [body, reason] of [
    [{ timeMin: window.timeMin }, 'required'],
    [{ timeMax: window.timeMax }, 'required'],
    [{ ...window, timeMin: '2026-05-07' }, 'badRequest'],
    [{ ...window, timeMin: window.timeMax }, 'timeRangeEmpty'],
  ] as [Obj, string][]) {
    eq(`asks: free/busy refuses ${JSON.stringify(body)}`, refusal(await free(body)), [400, reason])
  }

  // The account's calendars and settings.
  const list = `${v3}/users/me/calendarList`
  const ids = async (query: string): Promise<string[]> =>
    field((await get(`${list}?${query}`)).items, 'summary')
  eq(
    'asks: a role lists the calendars of it and above',
    [await ids('minAccessRole=writerWithoutPrivateAccess'), await ids('minAccessRole=writer')],
    [['Integ User', 'half'], ['Integ User']],
  )
  const hidden = arr((await get(`${list}?showHidden=true`)).items).map(obj)
  eq(
    'asks: a hidden calendar says so',
    hidden.map((cal) => cal.hidden ?? null),
    [null, null, null, null, true],
  )
  for (const [url, count] of [
    [list, 4],
    [`${v3}/users/me/settings`, 12],
  ] as const) {
    const pages: number[] = []
    let from = ''
    let page: Obj = {}
    do {
      page = await get(`${url}?maxResults=3${from}`)
      pages.push(arr(page.items).length)
      from = `&pageToken=${String(page.nextPageToken)}`
    } while (page.nextPageToken !== undefined)
    eq(
      `asks: a page of ${url.split('/').at(-1) ?? ''} is as long as asked`,
      [pages.reduce((a, b) => a + b), Math.max(...pages)],
      [count, 3],
    )
    const again = await get(`${url}?syncToken=${String(page.nextSyncToken)}`)
    eq(
      'asks: and a sync from its end names nothing',
      show(again.items, again.nextSyncToken),
      show([], page.nextSyncToken),
    )
    eq('asks: a token this list never gave is dead', refusal(await get(`${url}?syncToken=1`)), [
      410,
      'fullSyncRequired',
    ])
  }

  // A listing of whole series has the changed instance that was due as it opens.
  await make({ ...timed('20'), id: 'slots0', recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] })
  await send('PATCH', `${events}/slots0_20260521T090000Z`, timed('28'))
  eq(
    'asks: a window that opens in the slot an instance left has it',
    field(
      (await get(`${events}?timeMin=2026-05-21T09:10:00Z&timeMax=2026-05-21T10:00:00Z`)).items,
      'id',
    ),
    ['slots0', 'slots0_20260521T090000Z'],
  )
  eq(
    'asks: an event that never repeats has no instance',
    refusal(await get(`${events}/late0_20260505T090000Z`)),
    [404, 'notFound'],
  )
  const most = [40320, 3, 2, 1, 0].map((minutes) => ({ method: 'popup', minutes }))
  const reminded = await make({ ...timed('21'), reminders: { useDefault: false, overrides: most } })
  eq('asks: five reminders are kept, one four weeks ahead', obj(reminded.reminders).overrides, most)
  const coloured = { ...timed('22'), id: 'put00', colorId: '5' }
  await make(coloured)
  const plainly = await send('PUT', `${events}/put00`, timed('22'))
  eq('asks: a replacement drops what it leaves out', plainly.colorId ?? null, null)

  // What is refused, and why.
  const query = async (url: string): Promise<JsonValue> => refusal(await get(url))
  for (const with_ of [
    'q=x',
    'orderBy=updated',
    'timeMin=2026-05-01T00:00:00Z',
    'timeMax=2026-05-01T00:00:00Z',
    'updatedMin=2026-05-01T00:00:00Z',
    'iCalUID=x',
    'privateExtendedProperty=a%3Db',
    'sharedExtendedProperty=a%3Db',
    'showDeleted=false',
  ]) {
    eq(
      `asks: a sync refuses ${with_}`,
      arr(await query(`${events}?syncToken=${start}&${with_}`))[0] ?? null,
      400,
    )
  }
  eq('asks: a sync token past the last change is dead', await query(`${events}?syncToken=99999`), [
    410,
    'fullSyncRequired',
  ])
  for (const [url, reason] of [
    [`${events}?eventTypes=party`, 'invalidParameter'],
    [`${events}?updatedMin=yesterday`, 'badRequest'],
    [`${events}?privateExtendedProperty=team`, 'incompleteExtendedPropertyMatch'],
    [`${events}?maxResults=2.5`, 'invalidParameter'],
    [`${events}?maxResults=-1`, 'invalidParameter'],
    [`${events}?maxAttendees=0`, 'invalidParameter'],
    [`${list}?minAccessRole=boss`, 'invalidParameter'],
    [`${list}?maxResults=0`, 'invalidParameter'],
    [`${list}?pageToken=x`, 'invalid'],
    [`${list}?syncToken=1&minAccessRole=reader`, 'syncTokenWithRequestRestrictions'],
    [`${list}?syncToken=1&showHidden=false`, 'syncTokenWithRequestRestrictions'],
  ] as const) {
    eq(`asks: ${url.slice(v3.length)} is a 400`, await query(url), [400, reason])
  }
  const reminders = (...overrides: Obj[]): Obj => ({ reminders: { useDefault: false, overrides } })
  const bell = { method: 'popup', minutes: 5 }
  for (const [body, asks] of [
    [{ start: { date: '2026-05-01' } }, ''],
    [{ attendees: [{ displayName: 'Nobody' }] }, ''],
    [{ visibility: 'secret' }, ''],
    [{ transparency: 'glass' }, ''],
    [{ eventType: 'party' }, ''],
    [reminders(...[1, 2, 3, 4, 5, 6].map((minutes) => ({ ...bell, minutes }))), ''],
    [{ attendees: [{ email: 'a@example.com', responseStatus: 'maybe' }] }, ''],
    [{ attachments: [{ title: 'a' }] }, 'supportsAttachments=true'],
    [
      {
        conferenceData: {
          createRequest: { requestId: 'r', conferenceSolutionKey: { type: 'eventHangout' } },
        },
      },
      'conferenceDataVersion=1',
    ],
    [reminders({ minutes: 5 }), ''],
    [{ eventType: 'fromGmail' }, ''],
    [{ reminders: { useDefault: false, overrides: 'none' } }, ''],
    [{ reminders: { useDefault: true, overrides: [bell] } }, ''],
    [{ reminders: { overrides: [bell] } }, ''],
    [{}, 'conferenceDataVersion=2'],
    [{}, 'sendUpdates=some'],
  ] as [Obj, string][]) {
    const said = await make({ ...timed('20'), summary: 'Refused', ...body }, asks)
    eq(
      `asks: an insert of ${JSON.stringify(body).slice(0, 80)} ${asks} is a 400`,
      obj(said.error).code ?? null,
      400,
    )
  }
  eq('asks: and leaves nothing', await summaries('q=Refused'), [])
  eq('asks: a refusal is worded as Calendar words one', await get(`${events}/nobody`), {
    error: {
      errors: [{ domain: 'global', reason: 'notFound', message: 'Not Found' }],
      code: 404,
      message: 'Not Found',
    },
  })
  eq(
    'asks: overrides beside the defaults have a reason of their own',
    refusal(await make({ ...timed('21'), reminders: { overrides: [bell] } })),
    [400, 'cannotUseDefaultRemindersAndSpecifyOverride'],
  )
  eq('asks: a taken id is a duplicate', refusal(await make({ ...timed('21'), id: 'plain' })), [
    409,
    'duplicate',
  ])
  eq(
    'asks: a delete refuses to tell some guests',
    refusal(await send('DELETE', `${events}/plain?sendUpdates=some`)),
    [400, 'invalidParameter'],
  )
  eq('asks: a deleted event is gone', refusal(await send('DELETE', `${events}/gone0`)), [
    410,
    'deleted',
  ])
  eq('asks: a reader writes nothing', refusal(await send('POST', read, timed('01'))), [
    403,
    'requiredAccessLevel',
  ])
}

// Google's answers on a temporary calendar of its own, 2026-12-28.
// A request's `fields` picks what Calendar answers, as Google's guide to
// partial responses describes it.
async function calendarFieldsHttp(at: string): Promise<void> {
  const base = `${at}/_run/fields`
  const v3 = `${base}/calendar/v3`
  const events = `${v3}/calendars/primary/events`
  await reset(base, { tenants: ['t1'], epoch: EPOCH })
  const ask = async (url: string, method = 'GET', body?: Obj): Promise<[number, Obj]> => {
    const init = body === undefined ? { method } : { method, body: JSON.stringify(body) }
    const answer = await api(url, 't1', init)
    return [answer.status, obj(answer.body)]
  }
  const picked = (fields: string): string => `fields=${encodeURIComponent(fields)}`
  const when = (hour: string): Obj => ({ dateTime: `2026-05-01T${hour}:00:00Z`, timeZone: 'UTC' })
  const meeting = {
    id: 'plain1',
    summary: 'Walk',
    start: when('09'),
    end: when('10'),
    attendees: [{ email: 'ann@example.com' }],
    extendedProperties: { private: { team: 'qc' } },
  }

  const made = await ask(`${events}?${picked('id,start/dateTime')}`, 'POST', meeting)
  assert.deepEqual(made, [200, { id: 'plain1', start: { dateTime: '2026-05-01T17:00:00+08:00' } }])
  const cases: [string, string, Obj][] = [
    [events, 'items(id,summary)', { items: [{ id: 'plain1', summary: 'Walk' }] }],
    [events, 'items/attendees/email', { items: [{ attendees: [{ email: 'ann@example.com' }] }] }],
    [events, 'items(gadget/title)', { items: [] }],
    [events, 'items(start/date),kind', { kind: 'calendar#events', items: [] }],
    [
      `${events}/plain1`,
      'extendedProperties/private/team',
      { extendedProperties: { private: { team: 'qc' } } },
    ],
    [`${events}/plain1/instances`, 'kind', { kind: 'calendar#events' }],
    [`${v3}/calendars/primary`, 'kind', { kind: 'calendar#calendar' }],
    [`${v3}/users/me/calendarList`, 'items/primary', { items: [{ primary: true }] }],
    [`${v3}/users/me/calendarList/primary`, 'primary', { primary: true }],
    [`${v3}/calendars/primary/acl`, 'kind', { kind: 'calendar#acl' }],
    [`${v3}/users/me/settings`, 'kind', { kind: 'calendar#settings' }],
    [`${v3}/users/me/settings/timezone`, 'id', { id: 'timezone' }],
    [`${v3}/colors`, 'kind', { kind: 'calendar#colors' }],
  ]
  for (const [url, fields, body] of cases)
    assert.deepEqual(await ask(`${url}?${picked(fields)}`), [200, body], fields)
  assert.deepEqual(
    (await ask(`${events}/plain1?${picked('*')}`))[1],
    (await ask(`${events}/plain1`))[1],
  )
  const own = { summaryOverride: 'Mine' }
  const rule = { role: 'reader', scope: { type: 'user', value: 'ann@example.com' } }
  const rules = `${v3}/calendars/primary/acl`
  const role = picked('role')
  assert.deepEqual(await ask(`${rules}?${role}`, 'POST', rule), [200, { role: 'reader' }])
  for (const method of ['PUT', 'PATCH']) {
    const entry = `${v3}/users/me/calendarList/primary?${picked('summaryOverride')}`
    assert.deepEqual(await ask(entry, method, own), [200, own], method)
    const changed = await ask(`${rules}/user:ann@example.com?${role}`, method, rule)
    assert.deepEqual(changed, [200, { role: 'reader' }], method)
  }
  const busy = { timeMin: '2026-05-01T00:00:00Z', timeMax: '2026-05-02T00:00:00Z' }
  assert.deepEqual(
    await ask(`${v3}/freeBusy?${picked('calendars/primary/busy/start')}`, 'POST', {
      ...busy,
      items: [{ id: 'primary' }],
    }),
    [200, { calendars: { primary: { busy: [{ start: '2026-05-01T09:00:00Z' }] } } }],
  )

  // Live Calendar's answers, of 2026-12-31. What is under a wildcard is asked
  // of the fields there are, and an object left with nothing is left out.
  const shown = async (fields: string): Promise<Obj> =>
    (await ask(`${events}/plain1?${picked(fields)}`))[1]
  const all = await shown('*')
  for (const fields of ['', '*,start/date', '*/*', '*/*,start/date', '*/*/*/x'])
    assert.deepEqual(await shown(fields), all)
  for (const fields of ['start/*', 'start/*/nope', 'start/dateTime,start'])
    assert.deepEqual(await shown(fields), await shown('start'), fields)
  for (const fields of [
    'id/*',
    'id/*/x',
    'id,start/date',
    'id,start()',
    'id,extendedProperties/private/x',
  ])
    assert.deepEqual(await shown(fields), { id: 'plain1' }, fields)
  assert.deepEqual(await shown('extendedProperties/*/team'), await shown('extendedProperties'))
  assert.deepEqual(await shown('start/date'), {})
  const unknown: [string, string][] = [
    ['nope', 'nope'],
    ['id/nope', 'nope'],
    ['constructor', 'constructor'],
    ['*,nope', 'nope'],
    ['start(*,nope)', 'nope'],
    ['*/timeZone', 'timeZone'],
    ['extendedProperties/private/team/x', 'x'],
    ['id,,summary', 'id,,summary'],
    ['id summary', 'id summary'],
    ['id)', 'id)'],
  ]
  for (const [fields, named] of unknown) {
    const [code, body] = await ask(`${events}/plain1?${picked(fields)}`)
    assert.deepEqual([code, obj(body.error).message], [400, `Invalid field selection ${named}`])
  }
  assert.equal((await ask(`${events}/none?${picked('nope')}`))[0], 404)

  // A field Calendar has none of is refused after the write, as live Calendar does.
  const [status, refused] = await ask(`${events}?${picked('id,nope')}`, 'POST', {
    ...meeting,
    id: 'plain2',
  })
  assert.equal(status, 400)
  assert.equal(obj(refused.error).message, 'Invalid field selection nope')
  assert.equal((await ask(`${events}/plain2`))[0], 200)
  const [missing] = await ask(`${events}/none?${picked('id')}`)
  assert.equal(missing, 404)
  assert.equal(
    (await api(`${events}/plain1?${picked('id')}`, 't1', { method: 'DELETE' })).status,
    204,
  )
}

async function calendarLiveHttp(at: string): Promise<void> {
  const base = `${at}/_run/live`
  const own = 'own@group.calendar.google.com'
  const tz = 'America/New_York'
  const zoned = { id: own, summary: 'Own', timeZone: tz, accessRole: 'owner' }
  const stored = {
    id: 'loaded0',
    summary: 'Loaded',
    start: { dateTime: '2026-08-03T09:00:00-04:00' },
    end: { dateTime: '2026-08-03T10:00:00-04:00' },
  }
  const repeats = {
    ...stored,
    id: 'loaded1',
    start: { dateTime: '2026-09-10T09:00:00-04:00' },
    end: { dateTime: '2026-09-10T10:00:00-04:00' },
    recurrence: ['RRULE:FREQ=DAILY;COUNT=3'],
  }
  const seed = {
    tenants: ['t1'],
    epoch: EPOCH,
    extras: { calendars: [{ ...zoned, events: [stored, repeats] }] },
  }
  await reset(base, seed)
  const v3 = `${base}/calendar/v3`
  const events = `${v3}/calendars/${own}/events`
  const send = async (method: string, url: string, body?: JsonValue): Promise<Obj> => {
    const init = body === undefined ? { method } : { method, body: JSON.stringify(body) }
    return obj((await api(url, 't1', init)).body)
  }
  const make = (body: Obj, query = ''): Promise<Obj> => send('POST', `${events}?${query}`, body)
  const patch = (ev: Obj, body: Obj): Promise<Obj> =>
    send('PATCH', `${events}/${String(ev.id)}`, body)
  const refusal = (body: Obj): JsonValue => {
    const { code, errors } = obj(body.error)
    const [first] = arr(errors).map(obj)
    return [code, first?.domain, first?.reason, first?.message, first?.location].map(
      (one) => one ?? null,
    )
  }
  const slot = (hour: string, day = '03', timeZone = 'America/New_York'): Obj => ({
    dateTime: `2026-06-${day}T${hour}:00`,
    timeZone,
  })
  const timed: Obj = { start: slot('09:00'), end: slot('10:00') }
  const day: Obj = { start: { date: '2026-06-05' }, end: { date: '2026-06-06' } }
  const bell = (minutes: JsonValue, method: JsonValue = 'popup'): Obj => ({ method, minutes })
  const bells = (...overrides: Obj[]): Obj => ({ reminders: { useDefault: false, overrides } })
  const twice = {
    domain: 'calendar',
    reason: 'cannotUseDefaultRemindersAndSpecifyOverride',
    message: 'Cannot specify both default reminders and overrides at the same time.',
  }

  // A body Google refuses, with the domain, reason and message it gives.
  const bad = ['global', 'badRequest', 'Bad Request']
  const rule = ['global', 'invalid', 'Invalid recurrence rule.']
  const ends = 'Start and end times must either both be date or both be dateTime.'
  const refusedBodies: [Obj, (string | null)[]][] = [
    [{ visibility: 'secret' }, bad],
    [{ transparency: 'clear' }, bad],
    [{ eventType: 'party' }, bad],
    [{ eventType: 'fromGmail' }, bad],
    [{ status: 'maybe' }, bad],
    [{ colorId: '12' }, ['global', 'invalid', 'Invalid color id value.']],
    [{ colorId: 'red' }, ['global', 'invalid', 'Invalid color id value.']],
    [{ source: { url: 'nowhere' } }, ['global', 'invalid', 'Invalid source url: nowhere.']],
    [{ start: { date: '2026-06-03' } }, ['global', 'invalid', ends]],
    [{ start: {} }, ['global', 'invalid', ends]],
    [{ end: {} }, ['global', 'required', 'Missing end time.']],
    [
      { start: { dateTime: '2026-06-03T09:00:00' } },
      ['global', 'required', 'Missing time zone definition for start time.'],
    ],
    [{ reminders: { useDefault: true, overrides: [bell(5)] } }, Object.values(twice)],
    [{ reminders: { overrides: [bell(5)] } }, Object.values(twice)],
    [
      bells(...[1, 2, 3, 4, 5, 6].map((n) => bell(n))),
      [
        'calendar',
        'eventRemindersCountExceedsLimit',
        'The event exceeds the allowed maximum number of reminders.',
      ],
    ],
    [bells({ minutes: 5 }), ['global', 'required', 'Missing override reminder method.']],
    [bells({ method: 'popup' }), ['global', 'required', 'Missing override reminder minutes.']],
    [
      bells(bell(1.5)),
      ['global', 'invalid', 'Invalid value for Integer: 1.5', 'reminders.overrides.minutes'],
    ],
    [bells(bell(5, 'Popup')), bad],
    [
      { eventType: 'focusTime' },
      [
        'calendar',
        'malformedFocusTimeEvent',
        'A focus time event can only be created on a primary calendar.',
      ],
    ],
    [
      { eventType: 'outOfOffice' },
      [
        'calendar',
        'malformedOutOfOfficeEvent',
        'An out of office event can only be created on a primary calendar.',
      ],
    ],
    [
      { eventType: 'birthday' },
      [
        'calendar',
        'eventTypeRestriction',
        "'birthday' event type can only be created on a primary calendar.",
      ],
    ],
    [
      { id: 'pinned', iCalUID: 'u@example.com' },
      ['global', 'invalid', 'Invalid resource id value.'],
    ],
    ...[
      'RRULE:FREQ=SOMETIMES',
      'RRULE:FREQ=HOURLY;COUNT=3',
      'FREQ=DAILY;COUNT=2',
      'rrule:freq=daily;count=2',
      'DTSTART:20260601T090000Z',
      'RRULE:FREQ=DAILY;COUNT=2;UNTIL=20260610T130000Z',
      'RRULE:FREQ=DAILY;UNTIL=20260603T090000',
    ].map((line): [Obj, string[]] => [{ recurrence: [line] }, rule]),
  ]
  for (const [body, want] of refusedBodies) {
    const { error, ...made } = await make({ ...timed, ...body })
    const got = refusal({ error: error ?? null })
    const [code, domain, reason, message, location = null] = [400, ...want]
    const wanted = [code, domain ?? null, reason ?? null, message ?? null, location]
    eq(`live: refused ${JSON.stringify(body).slice(0, 70)}`, [got, made], [wanted, {}])
  }
  const unlinked = await make(
    { ...timed, attachments: [{ title: 'a' }] },
    'supportsAttachments=true',
  )
  eq('live: an attachment names its file', refusal(unlinked), [
    400,
    'global',
    'required',
    'Missing attachment URL.',
    null,
  ])

  // A query Google refuses.
  const parameter = (message: string, location: string): JsonValue => [
    400,
    'global',
    'invalidParameter',
    message,
    location,
  ]
  const restricted = (reason: string, message: string): JsonValue => [
    400,
    'calendar',
    reason,
    message,
    null,
  ]
  const token = String((await send('GET', `${events}?maxResults=2500`)).nextSyncToken)
  const others = restricted(
    'syncTokenWithRequestRestrictions',
    'Sync token cannot be used with other request restrictions.',
  )
  const lists = `${v3}/users/me/calendarList`
  const roles = 'freeBusyReader, owner, reader, writer, writerWithoutPrivateAccess'
  const paged = [400, 'global', 'invalid', 'Invalid page token value.', null]
  const refusedQueries: [string, JsonValue][] = [
    ['singleEvents=1', parameter("Invalid boolean value: '1'.", 'singleEvents')],
    ['singleEvents=', parameter("Invalid boolean value: ''.", 'singleEvents')],
    ['showDeleted=maybe', parameter("Invalid boolean value: 'maybe'.", 'showDeleted')],
    ['alwaysIncludeEmail=x', parameter("Invalid boolean value: 'x'.", 'alwaysIncludeEmail')],
    ['maxResults=abc', parameter("Invalid integer value: 'abc'.", 'maxResults')],
    ['maxResults=2.5', parameter("Invalid integer value: '2.5'.", 'maxResults')],
    ['pageToken=nonsense', paged],
    [
      'privateExtendedProperty=a',
      restricted(
        'incompleteExtendedPropertyMatch',
        'A key or value missing in the extended_properties_match.',
      ),
    ],
    [
      'updatedMin=2025-12-01T00:00:00Z',
      [
        410,
        'calendar',
        'updatedMinTooLongAgo',
        'The requested minimum modification time lies too far in the past.',
        'updatedMin',
      ],
    ],
    [
      'syncToken=nonsense',
      [
        410,
        'calendar',
        'fullSyncRequired',
        'Sync token is no longer valid, a full sync is required.',
        'syncToken',
      ],
    ],
    [`syncToken=${token}&q=a`, others],
    [`syncToken=${token}&showDeleted=false`, others],
    [
      `syncToken=${token}&orderBy=updated`,
      restricted(
        'syncTokenWithNonDefaultOrdering',
        'Sync token cannot be used with non-default ordering.',
      ),
    ],
  ]
  for (const [query, want] of refusedQueries) {
    eq(`live: refused ?${query}`, refusal(await send('GET', `${events}?${query}`)), want)
  }
  const odd = refusal(await send('GET', `${events}?eventTypes=default&eventTypes=party`))
  eq('live: a refused choice says which one it is', arr(odd)[4] ?? null, 'eventTypes[1]')
  eq(
    'live: roles are named in order',
    refusal(await send('GET', `${lists}?minAccessRole=boss`)),
    parameter(`Invalid string value: 'boss'. Allowed values: [${roles}]`, 'minAccessRole'),
  )
  eq('live: a calendar list page', refusal(await send('GET', `${lists}?pageToken=x`)), paged)
  eq(
    'live: a flag of a write',
    refusal(await make(timed, 'supportsAttachments=maybe')),
    parameter("Invalid boolean value: 'maybe'.", 'supportsAttachments'),
  )

  // What Google takes, and what it makes of it.
  const kept = async (body: Obj, ...names: string[]): Promise<JsonValue> => {
    const made = await make({ ...timed, ...body })
    return names.map((name) => made[name] ?? null)
  }
  const standard = { useDefault: true }
  eq('live: text is made of a number', await kept({ summary: 5 }, 'summary'), ['5'])
  eq('live: a flag is made of text', await kept({ guestsCanModify: 'true' }, 'guestsCanModify'), [
    true,
  ])
  eq(
    'live: a field of the wrong kind is left out',
    await kept(
      { recurrence: 'RRULE:FREQ=DAILY', reminders: 'x', source: 'x', extendedProperties: 'x' },
      'recurrence',
      'reminders',
      'source',
      'extendedProperties',
    ),
    [null, standard, null, null],
  )
  eq(
    'live: a property is text',
    await kept({ extendedProperties: { private: { n: 5 } } }, 'extendedProperties'),
    [{ private: { n: '5' } }],
  )
  eq(
    'live: a default is not said',
    await kept(
      { visibility: 'default', transparency: 'opaque', guestsCanModify: false, colorId: '0' },
      'visibility',
      'transparency',
      'guestsCanModify',
      'colorId',
    ),
    [null, null, null, null],
  )
  const rung = async (...overrides: Obj[]): Promise<JsonValue> =>
    obj((await make({ ...timed, ...bells(...overrides) })).reminders).overrides ?? null
  eq('live: minutes stop at four weeks', await rung(bell(40_321)), [bell(40_320)])
  eq('live: and at the start', await rung(bell(-1)), [bell(0)])
  eq('live: text minutes are read', await rung(bell('5')), [bell(5)])
  eq('live: a reminder said twice is one', await rung(bell(5), bell(5)), [bell(5)])
  eq('live: a text message is no reminder now', await rung(bell(5, 'sms')), null)
  eq('live: reminders with nothing in them', await kept({ reminders: {} }, 'reminders'), [standard])
  const whole = await make({ ...day, reminders: standard })
  eq('live: an all-day event has no default ones', whole.reminders ?? null, { useDefault: false })
  const hour = {
    start: { ...slot('09:00', '05'), date: null },
    end: { ...slot('10:00', '05'), date: null },
  }
  eq('live: nor once it has a time', (await patch(whole, hour)).reminders ?? null, {
    useDefault: false,
  })
  const files = Array.from({ length: 26 }, (_, i) => ({
    fileUrl: `https://example.com/${String(i)}`,
  }))
  const filed = await make({ ...timed, attachments: files }, 'supportsAttachments=TRUE')
  eq(
    'live: the first 25 files are kept',
    field(filed.attachments, 'fileUrl'),
    files.slice(0, 25).map(({ fileUrl }) => fileUrl),
  )
  const asked = await make(
    { ...timed, conferenceData: { createRequest: {} } },
    'conferenceDataVersion=1',
  )
  eq('live: a meeting with no request id is none', asked.conferenceData ?? null, null)
  const uid = { ...timed, iCalUID: 'one@example.com' }
  await make(uid)
  eq('live: an iCalUID is taken once', refusal(await make(uid)), [
    409,
    'global',
    'duplicate',
    'The requested identifier already exists.',
    null,
  ])

  // A time that names no zone is in the other end's, or in that of who writes it.
  const offset = (time: string, more: Obj = {}): Obj => ({
    dateTime: `2026-06-03T${time}+02:00`,
    ...more,
  })
  const zones = (ev: Obj): JsonValue => [ev.start, ev.end].map((one) => obj(one).timeZone ?? null)
  const bare = await make({ start: offset('09:00:00'), end: offset('10:00:00') })
  eq(
    "live: a time with only an offset is in the writer's zone",
    [zones(bare), obj(bare.start).dateTime ?? null],
    [['Asia/Hong_Kong', 'Asia/Hong_Kong'], '2026-06-03T03:00:00-04:00'],
  )
  const paris = offset('09:00:00', { timeZone: 'Europe/Paris' })
  eq(
    'live: or in the zone of the other end',
    zones(await make({ start: paris, end: offset('10:00:00') })),
    ['Europe/Paris', 'Europe/Paris'],
  )
  const apart = await make({
    start: slot('09:00'),
    end: slot('10:00', '03', 'America/Chicago'),
    recurrence: ['RRULE:FREQ=DAILY;COUNT=2'],
  })
  eq('live: a series ends in the zone it starts in, at the same time', apart.end ?? null, {
    dateTime: '2026-06-03T11:00:00-04:00',
    timeZone: 'America/New_York',
  })
  const loaded = await send('PATCH', `${events}/loaded0`, { summary: 'Renamed' })
  eq('live: a new title leaves the zone of a loaded event', obj(loaded.start).timeZone ?? null, tz)
  const begun = await send('PATCH', `${events}/loaded0`, {
    recurrence: ['RRULE:FREQ=DAILY;COUNT=2', 'EXDATE:20260804T130000Z'],
  })
  eq(
    'a loaded event with no zone may repeat, in the zone of its calendar',
    begun.recurrence ?? null,
    [`EXDATE;TZID=${tz}:20260804T090000`, 'RRULE:FREQ=DAILY;COUNT=2'],
  )
  const later = `${events}/loaded1_20260911T130000Z`
  for (const hour of ['11:00', '12:00', '13:00']) {
    await send('PATCH', later, {
      start: { dateTime: `2026-09-11T${hour}:00`, timeZone: tz },
      end: { dateTime: '2026-09-11T14:00:00', timeZone: tz },
    })
  }
  await send('PATCH', `${events}/loaded1`, { recurrence: ['RRULE:FREQ=DAILY;COUNT=9'] })
  eq(
    'a longer series does not lower what an instance counts',
    (await send('GET', later)).sequence ?? null,
    3,
  )
  const far = await make({ ...timed, recurrence: ['RDATE:20260604T130000Z,99991231T235959Z'] })
  const dates = await send('GET', `${events}?singleEvents=true&iCalUID=${String(far.iCalUID)}`)
  eq('a date past 2099 gives no instance, and listings go on', arr(dates.items).length, 2)
  await send('DELETE', `${events}/${String(far.id)}`)
  const crossing = { ...timed, end: slot('10:00', '03', 'America/Chicago') }
  eq(
    'live: a series has one zone',
    zones(await make({ ...crossing, recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] })),
    ['America/New_York', 'America/New_York'],
  )
  const plain = `${events}/${String(bare.id)}`
  eq('live: an unknown zone is not read', zones(await send('GET', `${plain}?timeZone=Mars/Base`)), [
    'Asia/Hong_Kong',
    'Asia/Hong_Kong',
  ])
  eq(
    "live: a listing names the calendar's own zone",
    (await send('GET', `${events}?timeZone=Asia/Tokyo&maxResults=1`)).timeZone ?? null,
    'America/New_York',
  )
  const within = '2026-06-03T13:30:00Z'
  const none = await send('GET', `${events}?timeMin=${within}&timeMax=${within}`)
  eq('live: a window with nothing in it', none.items ?? null, [])

  // `sequence` counts the changes a guest has to answer again.
  const counts = async (first: Obj, ...changes: Obj[]): Promise<JsonValue> => {
    const ev = await make({ ...timed, ...first })
    const seen = [ev.sequence ?? null]
    for (const change of changes) seen.push((await patch(ev, change)).sequence ?? null)
    return seen
  }
  const daily = (count: number): Obj => ({
    recurrence: [`RRULE:FREQ=DAILY;COUNT=${String(count)}`],
  })
  eq('live: a start moves the sequence', await counts({}, { start: slot('09:15') }), [0, 1])
  eq('live: an end does not', await counts({}, { end: slot('10:30') }), [0, 0])
  eq(
    'live: nor does the same instant, or text',
    await counts({}, { start: slot('08:00', '03', 'America/Chicago') }, { summary: 'q' }),
    [0, 0, 0],
  )
  const states = ['tentative', 'cancelled', 'confirmed'].map((status) => ({ status }))
  eq('live: each status moves it', await counts({}, ...states), [0, 1, 2, 3])
  eq(
    'live: a rule does where it adds an instance',
    await counts(daily(3), daily(5), daily(2), { start: slot('08:00') }, { summary: 'q' }),
    [0, 1, 1, 2, 2],
  )
  eq(
    'live: or makes a series of an event, or ends one',
    [await counts({}, daily(2)), await counts(daily(2), { recurrence: null })],
    [
      [0, 1],
      [0, 1],
    ],
  )
  eq(
    'live: a sequence sent is kept',
    await counts({}, { sequence: 7 }, { start: slot('09:20') }),
    [0, 7, 8],
  )
  eq('live: an event made cancelled has moved', await counts({ status: 'cancelled' }), [1])

  // `updated` and the etag.
  const marks = ({ updated = null, etag = null }: Obj): JsonValue[] => [updated, etag]
  const still = await make({ ...timed, summary: 'Still' })
  const [when, mark] = marks(still)
  const rang = marks(await patch(still, bells(bell(7))))
  eq('live: reminders alone move the etag', [rang[0] === when, rang[1] === mark], [true, false])
  const same = marks(await patch(still, { summary: 'Still' }))
  eq('live: a patch of nothing moves neither', same, rang)
  const put = marks(await send('PUT', `${events}/${String(still.id)}`, await patch(still, {})))
  eq(
    'live: a whole event sent back moves both',
    [put[0] === when, put[1] === rang[1]],
    [false, false],
  )

  // Rules.
  const series = async (...recurrence: string[]): Promise<[JsonValue, string[]]> => {
    const ev = await make({ start: slot('09:00', '02'), end: slot('10:00', '02'), recurrence })
    const window = `iCalUID=${String(ev.iCalUID)}&singleEvents=true&orderBy=startTime`
    const { items } = await send('GET', `${events}?${window}&timeMin=2026-05-01T00:00:00Z`)
    const days = arr(items).map((one) => String(obj(obj(one).start).dateTime).slice(5, 10))
    return [ev.recurrence ?? null, days]
  }
  const three = 'RRULE:FREQ=DAILY;COUNT=3'
  const tenth = 'RDATE;TZID=America/New_York:20260610T090000'
  // 2026-06-02 is a Tuesday, in week 23 and day 153 of its year.
  const rules: [string[], string[], string[]][] = [
    [
      ['RRULE:FREQ=DAILY;COUNT=2;BYHOUR=9,15'],
      ['RRULE:FREQ=DAILY;COUNT=2;BYHOUR=9,15'],
      ['06-02', '06-03'],
    ],
    [
      ['RRULE:FREQ=DAILY;COUNT=2;BYMINUTE=0,30'],
      ['RRULE:FREQ=DAILY;COUNT=2;BYMINUTE=0,30'],
      ['06-02', '06-03'],
    ],
    [
      ['RRULE:FREQ=YEARLY;COUNT=2;BYYEARDAY=153,160'],
      ['RRULE:FREQ=YEARLY;COUNT=2;BYYEARDAY=153,160'],
      ['06-02', '06-09'],
    ],
    [
      ['RRULE:FREQ=YEARLY;COUNT=2;BYWEEKNO=24'],
      ['RRULE:FREQ=YEARLY;COUNT=2;BYWEEKNO=24'],
      ['06-02', '06-08', '06-09'],
    ],
    [['RRULE:FREQ=DAILY;INTERVAL=0;COUNT=2'], ['RRULE:FREQ=DAILY;COUNT=2'], ['06-02', '06-03']],
    [
      ['RRULE:freq=DAILY;interval=+00;count=02;BYHOUR=+03;'],
      ['RRULE:FREQ=DAILY;COUNT=2;BYHOUR=3'],
      ['06-02', '06-03'],
    ],
    [
      ['RRULE:FREQ=WEEKLY;byday=fr;wkst=su;INTERVAL=-2;COUNT=2'],
      ['RRULE:FREQ=WEEKLY;WKST=SU;COUNT=2;INTERVAL=-2;BYDAY=FR'],
      ['06-02', '06-05', '06-12'],
    ],
    [
      [three, 'EXRULE:FREQ=MONTHLY;byday=+01tu;COUNT=1'],
      ['EXRULE:FREQ=MONTHLY;COUNT=1;BYDAY=1TU', three],
      ['06-03', '06-04'],
    ],
    [
      ['RRULE:FREQ=WEEKLY;COUNT=2;BYDAY=FR'],
      ['RRULE:FREQ=WEEKLY;COUNT=2;BYDAY=FR'],
      ['06-02', '06-05', '06-12'],
    ],
    [['RRULE:FREQ=DAILY;UNTIL=20260604'], ['RRULE:FREQ=DAILY;UNTIL=20260604'], ['06-02', '06-03']],
    [
      [three, 'EXDATE:20260603T130000Z'],
      ['EXDATE;TZID=America/New_York:20260603T090000', three],
      ['06-02', '06-04'],
    ],
    [
      [three, 'EXDATE;VALUE=DATE:20260603'],
      ['EXDATE;VALUE=DATE:20260603', three],
      ['06-02', '06-03', '06-04'],
    ],
    [
      [three, 'RDATE;VALUE=PERIOD:20260610T130000Z/PT3H'],
      [tenth, three],
      ['06-02', '06-03', '06-04', '06-10'],
    ],
    [
      [three, 'EXRULE:FREQ=DAILY;INTERVAL=2;COUNT=2'],
      ['EXRULE:FREQ=DAILY;COUNT=2;INTERVAL=2', three],
      ['06-03'],
    ],
  ]
  for (const [sent, held, days] of rules) {
    eq(`live: the rule ${sent.join(' ')}`, await series(...sent), [held, days])
  }
  eq('live: a count of none is no count', (await series('RRULE:FREQ=DAILY;COUNT=0'))[0], [
    'RRULE:FREQ=DAILY',
  ])
  const two = await series('RRULE:FREQ=DAILY;INTERVAL=2', 'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR')
  eq('live: a series ends at 730 instances whatever its rules', two[1].length, 250)
  const empty = {
    ...timed,
    recurrence: ['RRULE:FREQ=DAILY;COUNT=1', 'EXDATE;TZID=America/New_York:20260603T090000'],
  }
  eq(
    'live: a series with no instance is cancelled',
    (await make(empty)).status ?? null,
    'cancelled',
  )

  // An instance's visibility: only a stricter one counts, and its series takes it.
  const levels = async (was: string, to: string): Promise<JsonValue> => {
    const ev = await make({ ...timed, ...daily(2), visibility: was })
    const first = `${String(ev.id)}_20260603T130000Z`
    const one = await patch({ id: first }, { visibility: to })
    const all = await send('GET', `${events}/${String(ev.id)}`)
    return [one.visibility ?? null, all.visibility ?? null]
  }
  eq('live: from public to default', await levels('public', 'default'), [null, null])
  eq('live: confidential is stricter than private', await levels('private', 'confidential'), [
    'confidential',
    'confidential',
  ])
  eq('live: and private is looser', await levels('confidential', 'private'), [
    'confidential',
    'confidential',
  ])

  // Free/busy.
  const spot = (from: string, to: string, more: Obj = {}): Obj => ({
    start: slot(from, '20'),
    end: slot(to, '20'),
    ...more,
  })
  const spots = [
    spot('09:00', '11:00'),
    spot('10:00', '12:00'),
    spot('12:00', '13:00'),
    spot('15:00', '16:00'),
    spot('17:00', '17:00'),
  ]
  for (const one of spots) await make(one)
  const busy = async (timeMin: string, timeMax: string, more: Obj = {}): Promise<Obj> =>
    send('POST', `${v3}/freeBusy`, { timeMin, timeMax, items: [{ id: own }], ...more })
  const span = (from: string, to: string): Obj => ({
    start: `2026-06-20T${from}:00Z`,
    end: `2026-06-20T${to}:00Z`,
  })
  const cut = await busy('2026-06-20T10:30:00-04:00', '2026-06-20T19:15:00Z')
  eq('live: busy times are joined and cut to the window', cut, {
    kind: 'calendar#freeBusy',
    timeMin: '2026-06-20T14:30:00.000Z',
    timeMax: '2026-06-20T19:15:00.000Z',
    calendars: { [own]: { busy: [span('14:30', '17:00'), span('19:00', '19:15')] } },
  })
  const [from, to] = ['2026-06-20T00:00:00Z', '2026-06-21T00:00:00Z']
  const all = [span('13:00', '17:00'), span('19:00', '20:00'), span('21:00', '21:00')]
  const lost = await busy(from, to, { timeZone: 'Mars/Base' })
  eq('live: an unknown zone is UTC', lost.calendars ?? null, { [own]: { busy: all } })
  for (const items of ['x', ['x'], {}, []]) {
    const answer = await busy(from, to, { items })
    eq(`live: free/busy of ${JSON.stringify(items)}`, answer.calendars ?? null, null)
  }
  const nobody = await busy(from, to, { items: [{ id: 'nobody' }, {}] })
  const unknown = { errors: [{ domain: 'global', reason: 'notFound' }], busy: [] }
  eq('live: free/busy of nobody', nobody.calendars ?? null, { nobody: unknown, '': unknown })
  eq(
    'live: free/busy reads 92 days',
    (await busy(from, '2026-09-20T00:00:00Z')).error ?? null,
    null,
  )
  eq('live: and no more', refusal(await busy(from, '2026-09-20T00:00:01Z')), [
    400,
    'calendar',
    'timeRangeTooLong',
    'The requested time range is too long.',
    'timeMax',
  ])
}

// An answer that is refused would look like an event with nothing in it.
async function good(asked: ReturnType<typeof api>): Promise<Obj> {
  const { status, body } = await asked
  assert.equal(status, 200, JSON.stringify(body))
  return obj(body)
}

// The edges of a calendar: odd values, clock changes, and lists that move.
async function calendarEdgesHttp(at: string): Promise<void> {
  const base = `${at}/_run/edges`
  const own = 'own@group.calendar.google.com'
  const tz = 'America/New_York'
  const hidden = {
    id: 'hidden0',
    summary: 'Hidden',
    start: { dateTime: '2026-09-10T09:00:00-04:00' },
    end: { dateTime: '2026-09-10T10:00:00-04:00' },
    recurrence: ['RRULE:FREQ=DAILY;COUNT=3'],
    visibility: 'private',
  }
  const calendars = [{ id: own, summary: 'Own', timeZone: tz, events: [hidden] }]
  await reset(base, { tenants: ['t1'], epoch: EPOCH, extras: { calendars } })
  const v3 = `${base}/calendar/v3`
  const events = `${v3}/calendars/${own}/events`
  const send = (method: string, url: string, body: string): ReturnType<typeof api> =>
    api(url, 't1', { method, body })
  const make = (body: Obj): Promise<Obj> => good(send('POST', events, JSON.stringify(body)))
  const patch = (id: string, body: Obj): Promise<Obj> =>
    good(send('PATCH', `${events}/${id}`, JSON.stringify(body)))
  const get = (id: string): Promise<Obj> => good(api(`${events}/${id}`, 't1'))
  const list = async (query: string): Promise<Obj[]> =>
    arr((await good(api(`${events}?${query}`, 't1'))).items).map(obj)
  const instances = async ({ id, iCalUID }: Obj): Promise<string[]> => {
    assert.ok(typeof id === 'string' && id !== '', 'an event with an id')
    assert.ok(typeof iCalUID === 'string' && iCalUID !== '', 'an event with an iCalUID')
    const found = await list(`singleEvents=true&iCalUID=${iCalUID}`)
    return found.map((one) => String(one.id).replace(`${id}_`, ''))
  }
  const slot = (dateTime: string, timeZone = tz): Obj => ({ dateTime, timeZone })
  const timed = { start: slot('2026-06-03T09:00:00'), end: slot('2026-06-03T10:00:00') }
  const daily = { recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] }

  // Written as text, since an object literal would set a prototype instead.
  const raw = (fields: string): string => `${JSON.stringify(timed).slice(0, -1)},${fields}}`
  for (const value of ['{"toString":null}', '[{"toString":null}]']) {
    const flag = await send('POST', events, raw(`"guestsCanModify":${value}`))
    eq(`edges: ${value} is no flag`, flag.status, 200)
    const whole = await send('POST', events, raw(`"sequence":${value}`))
    eq(`edges: ${value} is no number`, whole.status, 400)
  }
  const open = await make({ ...timed, guestsCanModify: true })
  const same = await patch(String(open.id), { guestsCanModify: {} })
  eq('edges: a flag that is no text changes nothing', same.guestsCanModify ?? null, true)
  const odd = await send(
    'POST',
    events,
    raw('"extendedProperties":{"private":{"__proto__":"v","normal":"n"}}'),
  )
  eq(
    'edges: a property may have any name',
    Object.entries(obj(obj(obj(odd.body).extendedProperties).private)),
    [
      ['__proto__', 'v'],
      ['normal', 'n'],
    ],
  )

  const series = await make({ ...timed, ...daily })
  const [first, second, third] = ['03', '04', '05'].map(
    (day) => `${String(series.id)}_202606${day}T130000Z`,
  ) as [string, string, string]
  await patch(first, { summary: 'Changed' })
  await api(`${events}/${second}`, 't1', { method: 'DELETE' })
  await patch(String(series.id), { status: 'tentative' })
  eq(
    "edges: a series' new status reaches each instance but a deleted one",
    await Promise.all([first, second, third].map(async (id) => (await get(id)).status ?? null)),
    ['tentative', 'cancelled', 'tentative'],
  )

  // The day the clocks go forward has 23 hours, the day they go back 25.
  for (const [day, next, open, over] of [
    ['2026-03-08', '2026-03-09', '03:00:00Z', '04:30:00Z'],
    ['2026-11-01', '2026-11-02', '04:30:00Z', '05:30:00Z'],
  ] as const) {
    const whole = await make({ start: { date: day }, end: { date: next }, ...daily })
    const id = `${String(whole.id)}_${day.replaceAll('-', '')}`
    await patch(id, { start: { date: '2026-12-20' }, end: { date: '2026-12-21' } })
    const due = async (time: string): Promise<boolean> => {
      const found = await list(`timeMin=${next}T${time}&timeMax=${next}T06:00:00Z`)
      return found.some((ev) => ev.id === id)
    }
    eq(`edges: ${day} ends at midnight there`, [await due(open), await due(over)], [true, false])
  }

  const again = { start: '2026-11-01T01:30:00-05:00', end: '2026-11-01T01:45:00-05:00' }
  const late = await make({ start: slot(again.start), end: slot(again.end), ...daily })
  eq('edges: a series begins at the instant it names', await instances(late), [
    '20261101T063000Z',
    '20261102T063000Z',
    '20261103T063000Z',
  ])
  const beyond = { start: slot('2101-01-01T09:00:00'), end: slot('2101-01-01T10:00:00') }
  eq(
    'edges: nor has one an instance past 2099',
    await instances(await make({ ...beyond, ...daily })),
    [],
  )

  for (const [year, next] of [
    ['0000', '0001'],
    ['0099', '0100'],
  ] as const) {
    const old = await make({
      start: slot(`${year}-12-31T12:00:00Z`, 'UTC'),
      end: slot(`${year}-12-31T13:00:00Z`, 'UTC'),
      ...daily,
    })
    // New York's own time was 4:56:02 behind until 1883.
    eq(
      `edges: the year ${year} is read as it is`,
      obj(old.start).dateTime ?? null,
      `${year}-12-31T07:04:00-04:56`,
    )
    eq(`edges: and a series runs on from ${year}`, await instances(old), [
      `${year}1231T120000Z`,
      `${next}0101T120000Z`,
      `${next}0102T120000Z`,
    ])
  }

  // A zone may put these in a year RFC 3339 has no digits for.
  for (const [from, to] of [
    ['0000-01-01T00:30:00+01:00', '0000-01-02T01:00:00Z'],
    ['9999-12-30T00:30:00Z', '9999-12-31T23:30:00-01:00'],
  ] as const) {
    const made = await send(
      'POST',
      events,
      JSON.stringify({ start: slot(from), end: slot(to), ...daily }),
    )
    eq(`edges: no event runs from ${from} to ${to}`, made.status, 400)
    const asked = JSON.stringify({ timeMin: from, timeMax: to, items: [{ id: own }] })
    const busy = await api(`${v3}/freeBusy`, 't1', { method: 'POST', body: asked })
    eq('edges: nor is a calendar busy then', busy.status, 400)
  }

  const early = await make({
    start: slot('0000-01-02T01:00:00Z', 'Etc/GMT-1'),
    end: slot('0000-01-02T02:00:00Z', 'Etc/GMT-1'),
    recurrence: ['RDATE;TZID=Etc/GMT-1:00000101T003000,00000103T003000'],
  })
  eq('edges: a date before the year 0000 gives no instance', await instances(early), [
    '00000102T010000Z',
    '00000102T233000Z',
  ])

  const auckland = 'Pacific/Auckland'
  const dated = await make({
    start: slot('2026-06-03T09:00:00', auckland),
    end: slot('2026-06-03T10:00:00', auckland),
    recurrence: ['RDATE:20260604T210000Z,99991231T235959Z'],
  })
  eq('edges: a date in the year 10000 there stays in UTC', dated.recurrence ?? null, [
    'RDATE:20260604T210000Z,99991231T235959Z',
  ])
  eq('edges: and is read', await instances(dated), ['20260602T210000Z', '20260604T210000Z'])
  const offset = { start: slot('2026-06-03T09:00:00', '+01:00'), end: timed.end }
  const zone = await send('POST', events, JSON.stringify({ ...offset, ...daily }))
  eq('edges: an offset is no zone', zone.status, 400)

  const guests = [{ email: own.toUpperCase() }, { email: 'guest@example.com' }]
  const met = await make({ ...timed, attendees: guests })
  const { body: few } = await api(`${events}/${String(met.id)}?maxAttendees=1`, 't1')
  eq(
    'edges: a calendar is a guest in any case',
    arr(obj(few).attendees).map((guest) => [obj(guest).email ?? null, obj(guest).self ?? null]),
    [[own.toUpperCase(), true]],
  )

  const at9 = {
    calendarId: own,
    startDateTime: '2026-09-11T13:00:00Z',
    endDateTime: '2026-09-11T14:00:00Z',
    created: EPOCH,
    updated: EPOCH,
  }
  const one9 = { dateTime: at9.startDateTime }
  const stored = (id: string, details: Obj): Obj => ({
    ...at9,
    id,
    details: JSON.stringify(details),
  })
  const rows = [
    stored('shown0', {
      visibility: 'public',
      recurringEventId: 'hidden0',
      originalStartTime: one9,
    }),
    stored('open0', { visibility: 'public', ...daily }),
    stored('shut0', { visibility: 'private', recurringEventId: 'open0', originalStartTime: one9 }),
  ]
  eq('edges: rows', (await post(`${base}/_world/rows`, 't1', { events: rows })).status, 200)
  const seen = async (id: string): Promise<JsonValue> => (await get(id)).visibility ?? null
  await patch('shown0', { visibility: 'default' })
  eq('edges: an instance does not open its series', await seen('hidden0'), 'private')
  await patch('open0', { visibility: 'default' })
  eq('edges: nor a series an instance', await seen('shut0'), 'private')
  await patch('open0', { visibility: 'confidential' })
  eq('edges: which it may close', await seen('shut0'), 'confidential')

  const calendarList = `${v3}/users/me/calendarList`
  const page = async (query: string): Promise<{ status: number; body: Obj }> => {
    const { status, body } = await api(`${calendarList}?${query}`, 't1')
    return { status, body: obj(body) }
  }
  const one = await page('maxResults=1')
  await send('PATCH', `${v3}/calendars/${own}`, JSON.stringify({ summary: 'Renamed' }))
  const two = await page(`maxResults=250&pageToken=${String(one.body.nextPageToken)}`)
  const stale = await page(`syncToken=${String(two.body.nextSyncToken)}`)
  eq('edges: a list that moved between its pages is asked for again', stale.status, 410)
  const all = await page('')
  const synced = await page(`syncToken=${String(all.body.nextSyncToken)}`)
  eq('edges: and one that did not is not', [synced.status, synced.body.items ?? null], [200, []])
  eq('edges: a page token of no list', (await page('pageToken=1')).status, 400)
}

async function calendarSeriesHttp(at: string): Promise<void> {
  const base = `${at}/_run/series`
  check('series world seeds', (await reset(base, { tenants: ['t1'], epoch: EPOCH })) === 200)
  const events = `${base}/calendar/v3/calendars/integ@example.com/events`
  const zone = 'America/New_York'
  const daily = (hour: string): Obj => ({
    start: { dateTime: `2026-03-06T${hour}:00:00`, timeZone: zone },
    end: { dateTime: `2026-03-06T${hour}:30:00`, timeZone: zone },
  })
  const made = async (body: Obj): Promise<Obj> => obj((await post(events, 't1', body)).body)
  const change = (id: string, body: Obj, method = 'PATCH') =>
    api(`${events}/${id}`, 't1', { method, body: JSON.stringify(body) })
  const found = async (id: string): Promise<number> => (await api(`${events}/${id}`, 't1')).status
  const items = async (query: string): Promise<Obj[]> =>
    arr(obj((await api(`${events}?timeZone=UTC&${query}`, 't1')).body).items).map(obj)
  const single = (query = ''): Promise<Obj[]> => items(`singleEvents=true${query}`)
  const starts = (rows: Obj[]): JsonValue[] =>
    rows.map((ev) => obj(ev.start).dateTime ?? obj(ev.start).date ?? null)
  const ids = (rows: Obj[]): JsonValue[] => rows.map((ev) => ev.id ?? null)

  const before = String(obj((await api(events, 't1')).body).nextSyncToken)
  const standup = await made({
    ...daily('09'),
    id: 'standup',
    summary: 'Standup',
    recurrence: ['RRULE:FREQ=DAILY;COUNT=5', 'EXDATE;TZID=America/New_York:20260307T090000'],
  })
  eq('series: an insert answers with the series', standup.recurrence ?? null, [
    'EXDATE;TZID=America/New_York:20260307T090000',
    'RRULE:FREQ=DAILY;COUNT=5',
  ])
  const each = await single()
  eq(
    'series: singleEvents lists each instance at its own wall clock, across a DST change',
    starts(each),
    [
      '2026-03-06T14:00:00Z',
      '2026-03-08T13:00:00Z',
      '2026-03-09T13:00:00Z',
      '2026-03-10T13:00:00Z',
    ],
  )
  eq(
    'series: an instance names its series and first start, and has no recurrence',
    ['id', 'recurringEventId', 'originalStartTime', 'iCalUID', 'summary', 'recurrence'].map(
      (name) => each[1]?.[name] ?? null,
    ),
    [
      'standup_20260308T130000Z',
      'standup',
      { dateTime: '2026-03-08T13:00:00Z', timeZone: zone },
      standup.iCalUID ?? null,
      'Standup',
      null,
    ],
  )
  eq('series: without singleEvents the series is one row', ids(await items('')), ['standup'])
  eq(
    'series: a window keeps the instances it overlaps',
    ids(await single('&timeMin=2026-03-08T13:29:00Z&timeMax=2026-03-10T13:00:00Z')),
    ['standup_20260308T130000Z', 'standup_20260309T130000Z'],
  )
  const busy = await post(`${base}/calendar/v3/freeBusy`, 't1', {
    timeMin: '2026-03-09T00:00:00Z',
    timeMax: '2026-03-11T00:00:00Z',
    items: [{ id: 'primary' }],
  })
  eq(
    'series: free/busy counts each instance',
    field(obj(obj(obj(busy.body).calendars).primary).busy, 'start'),
    ['2026-03-09T13:00:00Z', '2026-03-10T13:00:00Z'],
  )

  const pull = (token: string, one = true): string =>
    `${events}?syncToken=${token}${one ? '&singleEvents=true' : ''}`
  const states = async (url: string): Promise<JsonValue[]> =>
    arr(obj((await api(url, 't1')).body).items).map((ev) => [
      obj(ev).id ?? null,
      obj(ev).status ?? null,
    ])
  const token = async (): Promise<string> =>
    String(obj((await api(`${events}?singleEvents=true`, 't1')).body).nextSyncToken)
  eq(
    'series: a sync of single events names the instances',
    await states(pull(before)),
    ids(each).map((id) => [id, 'confirmed']),
  )
  eq('series: and one of whole series names the series', await states(pull(before, false)), [
    ['standup', 'confirmed'],
  ])

  let mark = await token()
  const [, second = '', third = '', last = ''] = ids(each).map(String)
  const moved = obj((await change(second, { summary: 'Late', ...daily('16') })).body)
  eq(
    'series: a changed instance keeps its id and original start',
    [moved.id ?? null, moved.summary ?? null, obj(moved.originalStartTime).dateTime ?? null],
    [second, 'Late', '2026-03-08T21:00:00+08:00'],
  )
  const put = obj((await change(second, { summary: 'Put', ...daily('16') }, 'PUT')).body)
  eq(
    'series: and so does a replaced one',
    [put.recurringEventId ?? null, obj(put.originalStartTime).dateTime ?? null],
    ['standup', '2026-03-08T21:00:00+08:00'],
  )
  eq('series: deleting an instance', (await change(third, {}, 'DELETE')).status, 204)
  eq('series: leaves it cancelled', await found(third), 200)
  eq('series: only those two instances differ', await states(pull(mark)), [
    [second, 'confirmed'],
    [third, 'cancelled'],
  ])
  eq(
    'series: the listing has the moved one once and not the cancelled one',
    starts(await single('&orderBy=startTime')),
    ['2026-03-06T14:00:00Z', '2026-03-06T21:00:00Z', '2026-03-10T13:00:00Z'],
  )
  eq('series: showDeleted lists it', (await single('&showDeleted=true')).length, 4)
  eq('series: whole series list with their changed and cancelled instances', ids(await items('')), [
    'standup',
    second,
    third,
  ])
  eq(
    'series: no instance falls on an excluded day',
    [
      await found('standup_20260307T140000Z'),
      await found('standup_20260306'),
      await found('nobody_20260306T140000Z'),
    ],
    [404, 404, 404],
  )

  await change('standup', { summary: 'Daily' })
  eq('series: another edit leaves its changed instances', ids(await items('')), [
    'standup',
    second,
    third,
  ])
  mark = await token()
  await change('standup', { recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] })
  const cut = new Map((await states(pull(mark))).map((row) => row as [string, string]))
  eq(
    'series: a sync drops the instances a shorter rule lost, the changed one too',
    [last, second].map((id) => cut.get(id) ?? null),
    ['cancelled', 'cancelled'],
  )
  const kept = 'standup_20260307T140000Z'
  await change(kept, { summary: 'Kept' })
  mark = await token()
  eq('series: the series goes', (await change('standup', {}, 'DELETE')).status, 204)
  const gone = new Map((await states(pull(mark))).map((row) => row as [string, string]))
  eq(
    'series: with each instance, the changed ones too',
    ['standup_20260306T140000Z', kept].map((id) => gone.get(id) ?? null),
    ['cancelled', 'cancelled'],
  )
  eq('series: and nothing is left', [await single(), await items('')], [[], []])
  const left = await single('&showDeleted=true')
  eq(
    'series: but what was deleted or lost, when asked for it',
    [ids(left).sort(), left.every((ev) => ev.status === 'cancelled')],
    [['standup_20260306T140000Z', kept, second, third, last].sort(), true],
  )

  // A first day the rule does not give is one more than its count (live).
  const rules: [string, string[]][] = [
    ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE;UNTIL=20260318', ['03-04', '03-16', '03-18']],
    ['RRULE:FREQ=MONTHLY;BYDAY=-1FR;COUNT=3', ['03-04', '03-27', '04-24', '05-29']],
    [
      'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3',
      ['03-04', '03-31', '04-30', '05-29'],
    ],
    [
      'RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=1;COUNT=3',
      ['03-04', '04-01', '05-01', '06-01'],
    ],
    ['RRULE:FREQ=MONTHLY;BYDAY=2TU;COUNT=3', ['03-04', '03-10', '04-14', '05-12']],
    ['RRULE:FREQ=YEARLY;BYDAY=20MO;COUNT=1', ['03-04', '05-18']],
    ['RRULE:FREQ=YEARLY;BYMONTH=3,5;COUNT=2', ['03-04', '05-04']],
    ['RRULE:FREQ=MONTHLY;BYMONTHDAY=31;COUNT=3', ['03-04', '03-31', '05-31', '07-31']],
    ['RDATE;VALUE=DATE:20260309,20260311', ['03-04', '03-09', '03-11']],
    ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=SU,WE;WKST=SU;COUNT=3', ['03-04', '03-15', '03-18']],
    ['RRULE:FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3', ['03-04', '03-31', '04-30', '05-31']],
    ['RRULE:FREQ=YEARLY;BYWEEKNO=-1;COUNT=4', ['03-04', '12-28', '12-29', '12-30', '12-31']],
  ]
  for (const [rule, days] of rules) {
    const day = { start: { date: '2026-03-04' }, end: { date: '2026-03-05' } }
    const { id } = await made({ ...day, recurrence: [rule] })
    eq(
      `series: ${rule}`,
      starts(await single()),
      days.map((d) => `2026-${d}`),
    )
    eq(
      'series: an all-day instance id ends in its day',
      ids(await single())[1] ?? null,
      `${String(id)}_2026${String(days[1]).replace('-', '')}`,
    )
    await change(String(id), {}, 'DELETE')
  }
  const weeks = await made({
    start: { date: '2027-01-31' },
    end: { date: '2027-02-01' },
    recurrence: ['RRULE:FREQ=YEARLY;BYDAY=MO;BYWEEKNO=01;COUNT=4'],
  })
  eq('series: week one stays in its year', starts(await single()), [
    '2027-01-31',
    '2028-01-03',
    '2029-01-01',
    '2033-01-03',
    '2034-01-02',
  ])
  eq('series: the stored rule normalizes week numbers and part order', weeks.recurrence ?? null, [
    'RRULE:FREQ=YEARLY;COUNT=4;BYWEEKNO=1;BYDAY=MO',
  ])
  await change(String(weeks.id), {}, 'DELETE')
  const mixed = await made({
    start: { date: '2026-06-01' },
    end: { date: '2026-06-02' },
    recurrence: ['RRULE:FREQ=YEARLY;BYWEEKNO=1,-1;BYDAY=FR;COUNT=5;WKST=SA'],
  })
  eq(
    'series: signed weeks use the specified week start across leap years',
    starts(await single()),
    ['2026-06-01', '2027-01-08', '2027-12-31', '2028-01-07', '2028-12-29', '2029-01-05'],
  )
  await change(String(mixed.id), {}, 'DELETE')
  for (const [year, week, days] of [
    [2029, 53, ['2029-01-01', '2029-12-31']],
    [2027, -53, ['2027-01-01', '2027-01-02', '2027-01-03', '2028-01-01', '2028-01-02']],
  ] as const) {
    const event = await made({
      start: { date: `${String(year)}-01-01` },
      end: { date: `${String(year)}-01-02` },
      recurrence: [`RRULE:FREQ=YEARLY;BYWEEKNO=${String(week)};UNTIL=${String(year + 1)}0109`],
    })
    eq(`series: a partial week can be week ${String(week)}`, starts(await single()), [...days])
    await change(String(event.id), {}, 'DELETE')
  }
  const night = await made({
    start: { dateTime: '2026-10-31T01:30:00', timeZone: zone },
    end: { dateTime: '2026-10-31T02:00:00', timeZone: zone },
    recurrence: ['RRULE:FREQ=DAILY;COUNT=3'],
  })
  eq(
    'series: an hour the clock repeats is its first',
    ids(await single()).map((id) => String(id).split('_')[1] ?? ''),
    ['20261031T053000Z', '20261101T053000Z', '20261102T063000Z'],
  )
  await change(String(night.id), {}, 'DELETE')
  await made({ ...daily('09'), recurrence: ['RRULE:FREQ=YEARLY'] })
  eq(
    'series: none goes past 2099',
    starts(await single('&maxResults=2500')).at(-1) ?? null,
    '2099-03-06T14:00:00Z',
  )
  eq(
    'series: and a window closes it sooner',
    (await single('&timeMax=2030-01-01T00:00:00Z')).length,
    4,
  )
  for (const recurrence of [
    ['RRULE:FREQ=HOURLY'],
    ['RRULE:FREQ=DAILY;BYHOUR=24'],
    ['RRULE:FREQ=DAILY;BYYEARDAY=9'],
    ['EXDATE;TZID=Not/AZone:20260307T090000'],
    ['RRULE:FREQ=DAILY;COUNT=2;UNTIL=20270101'],
    ['RRULE:FREQ=DAILY;COUNT=2;count=3'],
    ['RRULE:FREQ=DAILY;BYDAY=TU;BYDAY=WE'],
    ['RRULE:FREQ=DAILY;COUNT=2147483648'],
    ['RRULE:FREQ=daily;COUNT=2'],
    ['RRULE:FREQ=DAILY;BYDAY=1MO'],
    ['RRULE:FREQ=WEEKLY;BYDAY=0MO'],
    ['RRULE:FREQ=MONTHLY;BYDAY=+0MO'],
    ['RRULE:FREQ=YEARLY;BYDAY=-54TU'],
    ['RRULE:FREQ=YEARLY;BYDAY=001MO'],
    ['DTSTART:20260301T000000Z'],
    ['RDATE;VALUE=DATE:20260307'],
  ]) {
    const refused = await post(events, 't1', { ...daily('09'), recurrence })
    eq(`series: ${JSON.stringify(recurrence)} is a 400`, refused.status, 400)
  }
  const zoneless = {
    start: { dateTime: '2026-03-06T09:00:00Z' },
    end: { dateTime: '2026-03-06T09:30:00Z' },
    recurrence: ['RRULE:FREQ=DAILY'],
  }
  eq('series: a timed one needs a zone', (await post(events, 't1', zoneless)).status, 400)
  const halfZoned = { ...daily('09'), end: zoneless.end, recurrence: zoneless.recurrence }
  eq('series: at its end too', (await post(events, 't1', halfZoned)).status, 400)
  for (const row of await items('')) await change(String(row.id), {}, 'DELETE')

  const hk = 'Asia/Hong_Kong'
  await made({
    start: { dateTime: '2026-03-06T09:00:00', timeZone: hk },
    end: { dateTime: '2026-03-06T09:30:00', timeZone: hk },
    id: 'hk001',
    recurrence: [
      'RRULE:FREQ=DAILY;UNTIL=20260309T010000Z',
      'EXDATE;TZID=Europe/London:20260307T010000',
    ],
  })
  const morning = (day: string): string => `2026-03-${day}T01:00:00Z`
  eq('series: UNTIL is inclusive, and a line may name its own zone', starts(await single()), [
    morning('06'),
    morning('08'),
    morning('09'),
  ])
  eq(
    'series: a window ends on the instant, not the wall clock',
    starts(await single('&timeMax=2026-03-08T02:00:00Z')),
    [morning('06'), morning('08')],
  )
  await change('hk001_20260308T010000Z', { recurrence: ['RRULE:FREQ=DAILY'] })
  eq('series: an instance repeats nothing itself', (await single()).length, 3)
  await change('hk001', {}, 'DELETE')

  await made({ ...daily('02'), id: 'gap01', recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] })
  eq('series: an hour the clocks skip is read by the offset before it', starts(await single()), [
    '2026-03-06T07:00:00Z',
    '2026-03-07T07:00:00Z',
    '2026-03-08T07:00:00Z',
  ])
  const late = 'gap01_20260308T070000Z'
  for (const [body, left] of [
    [
      { recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] },
      ['gap01_20260306T070000Z', 'gap01_20260307T070000Z'],
    ],
    [{ recurrence: [] }, ['gap01']],
    [{ status: 'cancelled' }, []],
  ] as [Obj, string[]][]) {
    await change('gap01', { status: 'confirmed', recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] })
    await change(late, { summary: 'Changed' })
    eq('series: a changed instance is listed', ids(await single()).includes(late), true)
    const from = await token()
    await change('gap01', body)
    eq(`series: and goes with ${JSON.stringify(body)}`, ids(await single()), left)
    const sent = new Map((await states(pull(from))).map((row) => row as [string, string]))
    eq('series: as a sync says', sent.get(late) ?? null, 'cancelled')
  }
  await change('gap01', {}, 'DELETE')

  await made({ ...daily('09'), id: 'once1' })
  mark = await token()
  await change('once1', { recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] })
  eq('series: a sync drops the event that became one', await states(pull(mark)), [
    ['once1', 'cancelled'],
    ['once1_20260306T140000Z', 'confirmed'],
    ['once1_20260307T140000Z', 'confirmed'],
  ])
  mark = await token()
  await change('once1', {}, 'DELETE')
  eq('series: and never names a series that goes', await states(pull(mark)), [
    ['once1_20260306T140000Z', 'cancelled'],
    ['once1_20260307T140000Z', 'cancelled'],
  ])

  const old = { start: { date: '2024-01-05' }, end: { date: '2024-01-06' } }
  await made({ ...old, id: 'old01', recurrence: ['RRULE:FREQ=WEEKLY'] })
  eq('series: an old one still runs', starts(await single()).includes('2026-06-05'), true)
  await change('old01', {}, 'DELETE')
  await made({ ...old, id: 'far01', recurrence: ['RRULE:FREQ=YEARLY;COUNT=4'] })
  eq('series: one with an end is listed whole', (await single()).length, 4)
  for (const rule of ['RRULE:FREQ=DAILY', 'RRULE:FREQ=DAILY;COUNT=1000']) {
    await change('far01', { recurrence: [rule] })
    const all = starts(await single('&maxResults=2500'))
    eq(`series: ${rule} stops at its 730th`, [all.length, all.at(-1) ?? null], [730, '2026-01-03'])
    eq('series: which is its last anywhere', await found('far01_20260104'), 404)
    const past = '&timeMin=2026-01-04T00:00:00Z&timeMax=2026-02-01T00:00:00Z'
    eq('series: whatever the window', await single(past), [])
  }
  await change('far01', { recurrence: ['RRULE:FREQ=MONTHLY'] })
  eq(
    'series: a window with no end closes 30 years from now',
    starts(await single('&timeMin=2026-01-01T00:00:00Z&maxResults=2500')).at(-1) ?? null,
    '2056-01-05',
  )
  await change('far01', {}, 'DELETE')

  const load = (rows: Obj): Promise<{ status: number }> =>
    post(`${base}/_world/rows`, 't1', { events: [rows] })
  const row = {
    id: 'row_20260301',
    calendarId: 'integ@example.com',
    startDateTime: '2026-03-06T09:00:00Z',
    endDateTime: '2026-03-06T09:30:00Z',
    created: EPOCH,
    updated: EPOCH,
  }
  const repeating = (rule: string): Obj => ({
    ...row,
    id: 'rowed',
    details: JSON.stringify({ recurrence: [rule] }),
  })
  eq(
    'series: a row the sim cannot repeat is a 400',
    (await load(repeating('RRULE:FREQ=HOURLY'))).status,
    400,
  )
  eq(
    'series: a row may leave its zone out',
    (await load(repeating('RRULE:FREQ=DAILY;COUNT=2'))).status,
    200,
  )
  eq('series: and still be renamed', (await change('rowed', { summary: 'New' })).status, 200)
  const lost = { ...repeating('RRULE:FREQ=DAILY'), id: 'lost', startTimeZone: 'Not/AZone' }
  eq('series: a row in no zone there is is a 400', (await load(lost)).status, 400)
  const own = { ...row, id: 'moved', details: JSON.stringify({ recurringEventId: 'rowed' }) }
  eq('series: a changed instance may be a row of any id', (await load(own)).status, 200)
  await change('rowed', { summary: 'Newer' })
  const other = async (): Promise<JsonValue> => {
    const { status, recurrence } = obj((await api(`${events}/moved`, 't1')).body)
    return [status ?? null, recurrence ?? null]
  }
  eq('series: which a rename leaves', await other(), ['confirmed', null])
  const hourly = { recurrence: ['RRULE:FREQ=HOURLY'] }
  eq('series: a patch to such a rule is a 400', (await change('rowed', hourly)).status, 400)
  // One that says which instance it is stands in for that one.
  const originalStartTime = { dateTime: '2026-03-07T09:00:00Z' }
  const stands = { recurringEventId: 'rowed', originalStartTime }
  await load({ ...own, id: 'stands', details: JSON.stringify(stands) })
  const expanded = async (): Promise<string[]> => {
    const { body } = await api(`${events}?singleEvents=true`, 't1')
    const ids = arr(obj(body).items).map((ev) => String(obj(ev).id))
    return ids.filter((id) => id === 'stands' || id.startsWith('rowed_')).sort()
  }
  const first = 'rowed_20260306T090000Z'
  eq('series: a loaded instance takes its place', await expanded(), [first, 'stands'])
  const named = await api(`${events}/rowed_20260307T090000Z`, 't1')
  eq('series: and answers to its name', obj(named.body).id ?? null, 'stands')
  await change('rowed', {
    start: { dateTime: row.startDateTime, timeZone: 'UTC' },
    end: { dateTime: row.endDateTime, timeZone: 'UTC' },
    recurrence: ['RRULE:FREQ=DAILY;COUNT=1'],
  })
  eq('series: until the series loses it', await expanded(), [first])
  eq('series: a new rule makes no series of a changed instance', await other(), ['confirmed', null])
  await change('rowed', {}, 'DELETE')
  const days = { startDate: '2026-03-10', endDate: '2026-03-11' }
  const everyDay = JSON.stringify({ recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] })
  const another = { recurringEventId: 'rowed0', originalStartTime: { date: '2026-03-11' } }
  const base0 = { calendarId: row.calendarId, created: EPOCH, updated: EPOCH }
  await load({ ...base0, ...days, id: 'rowed0', details: everyDay })
  await load({ ...base0, ...days, id: 'standsAllDay', details: JSON.stringify(another) })
  const { body: allDay } = await api(`${events}?singleEvents=true&q=`, 't1')
  eq(
    'series: a loaded all-day one too, east of UTC',
    arr(obj(allDay).items)
      .map((ev) => String(obj(ev).id))
      .filter((id) => id.startsWith('rowed0') || id === 'standsAllDay')
      .sort(),
    ['rowed0_20260310', 'rowed0_20260312', 'standsAllDay'],
  )
  await change('rowed0', { recurrence: ['RRULE:FREQ=DAILY;COUNT=1'] })
  const { body: dropped } = await api(`${events}/rowed0_20260312`, 't1')
  eq(
    'series: one it loses is cancelled on its day',
    [obj(dropped).status ?? null, obj(dropped).start ?? null],
    ['cancelled', { date: '2026-03-12' }],
  )
  const text = { ...row, id: 'text0', details: '{"recurrence":"RRULE:FREQ=DAILY"}' }
  eq('series: a row whose rule is no list is a 400', (await load(text)).status, 400)
  eq('series: a plain row', (await load(row)).status, 200)
  const later = { ...row, id: 'later', updated: '2027-01-02T00:00:00Z' }
  await load(later)
  await load({ ...row, id: 'sooner', updated: '2027-01-01T00:00:00Z' })
  const { body: byUpdate } = await api(`${events}?orderBy=updated`, 't1')
  const order = arr(obj(byUpdate).items).map((ev) => String(obj(ev).id))
  eq('a listing by update ends with the newest', order.slice(-2), ['sooner', 'later'])
  mark = await token()
  await change(row.id, {}, 'DELETE')
  eq('series: whose id looks like an instance syncs by it', await states(pull(mark, false)), [
    [row.id, 'cancelled'],
  ])
  const many = Array.from({ length: 2501 }, (_, i) => ({ ...row, id: `many${String(i)}` }))
  await post(`${base}/_world/rows`, 't1', { events: many })
  const { body: page } = await api(`${events}?maxResults=9999`, 't1')
  eq('a page ends at 2500 events', arr(obj(page).items).length, 2500)
}

async function main(): Promise<void> {
  compatibilityDirect()
  searchesAsGoogle()
  sheetsFormatsDirect()
  formulaLimitsDirect()
  sheetsDirect()
  const sim = await simOf(serving('gws'))
  const at = sim.endpoint
  const seed = { tenants: ['t1'], epoch: EPOCH, extras: { forms: FORMS } }
  try {
    await formulasHttp(at)
    await rangesHttp(at)
    await typedHttp(at)
    await compatibilityHttp(at)
    await gridRangesHttp(at)
    await sheetsHttp(at)
    await driveMoveHttp(at)
    await driveListingHttp(at)
    await drivePersistenceHttp(at)
    await driveLinksHttp(at)
    await draftsHttp(at)
    await gmailHistoryHttp(at)
    await calendarSyncHttp(at)
    await calendarPagesHttp(at)
    await calendarSeriesHttp(at)
    await calendarEditsHttp(at)
    await calendarAsksHttp(at)
    await calendarFieldsHttp(at)
    await calendarLiveHttp(at)
    await calendarEdgesHttp(at)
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
    const badRole = await reset(at, {
      tenants: ['t1'],
      extras: { calendars: [{ id: 'z@example.com', accessRole: 'readr' }] },
    })
    check('a seeded calendar role there is not is a 400', badRole === 400, String(badRole))
    const day = { start: { date: '2026-05-01' }, end: { date: '2026-05-02' } }
    for (const bad of [
      { status: 'canceled' },
      { recurrence: ['RRULE:FREQ=HOURLY'] },
      { extendedProperties: [] },
      { visibility: 'secret' },
      { attendees: [{}] },
      { reminders: { useDefault: false, overrides: [{ method: 'fax', minutes: 5 }] } },
    ]) {
      const events = [{ ...day, ...bad }]
      const refused = await reset(at, {
        tenants: ['t1'],
        extras: { calendars: [{ id: 'z@example.com', events }] },
      })
      check(`a seeded event of ${JSON.stringify(bad)} is a 400`, refused === 400, String(refused))
    }
    const mailed = await reset(at, {
      tenants: ['t1'],
      extras: {
        calendars: [{ id: 'z@example.com', events: [{ ...day, eventType: 'fromGmail' }] }],
      },
    })
    check('a seeded event may come from an email', mailed === 200, String(mailed))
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
        r.status === 400 && arr(err.errors).length === 1 && String(err.message).includes(message),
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
      `${events}?timeMin=2026-02-03T00:00:00Z&timeMax=2026-02-04T00:00:00Z&singleEvents=true&orderBy=startTime`,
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
      'and free/busy reports them as finite blocks, joined where they overlap',
      arr(obj(obj(obj(fb.body).calendars).primary).busy).map(
        (b) => `${String(obj(b).start)}/${String(obj(b).end)}`,
      ),
      ['2026-02-03T08:00:00Z/2026-02-03T08:30:00Z', '2026-02-03T10:00:00Z/2026-02-03T11:00:00Z'],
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
      writeValues(wholeTab(formulas), [[2, '=A1*5', '=1+1', '007', true]], 0, 2026)
      writeValues({ ...wholeTab(formulas), startCol: 2 }, [['=1+1', '007']], 0, 2026, 'RAW')
      const tabs = [tab, formulas]
      const view = { hidden: true, gridProperties: { frozenRowCount: 1 } }
      formulas.properties = view
      const properties = { timeZone: 'Asia/Tokyo' }
      st.sheets.set(file.id, { title: file.name, tabs, nextSheetId: 2, properties })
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
      assert.deepEqual(restoredFormulas.properties, view)
      assert.deepEqual(restored.sheets.get(file.id)?.properties, properties)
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

const updatedAt = (ms: number): string => `2099-01-01T00:00:00.00${ms}Z`

function namesIn(body: Obj, list: string): (JsonValue | undefined)[] {
  return arr(body[list]).map((one) => obj(arr(obj(obj(one).person ?? one).names)[0]).displayName)
}

const whyNot = ({ status, body }: Answer): JsonValue[] => [status, obj(body.error).message ?? null]

const inGroup = (id: string, etag?: JsonValue): JsonValue => ({
  ...(etag === undefined ? {} : { etag }),
  memberships: [{ contactGroupMembership: { contactGroupResourceName: `contactGroups/${id}` } }],
})

// A change is told as later than the one before it, whatever the clock says, so the etag it
// had is spent; and people/me is a profile, whatever a row by that name holds.
async function testContactChanges(): Promise<void> {
  const { home, as } = await keyedSim()
  const ana = 'ana.ruiz@acme.test'
  try {
    const row = (id: string, name: string): JsonValue => ({
      id,
      source: 'CONTACT',
      fields: { names: [{ givenName: name }] },
      updated: updatedAt(0),
      owner: ana,
    })
    const rows = {
      persons: [row('people/a1', 'Plumber'), row('people/me', 'Stray')],
      contactGroups: [{ id: 'vend', name: 'Vendors', updated: updatedAt(0), owner: ana }],
    }
    const body = JSON.stringify(rows)
    const loaded = await fetch(`${home.endpoint}/_world/rows`, { method: 'POST', body })
    assert.equal(loaded.status, 200, await loaded.text())
    const key = new URLSearchParams({ refresh_token: `default:${ana}` })
    const signed = await fetch(`${home.endpoint}/token`, { method: 'POST', body: key })
    assert.equal(signed.status, 200)

    const vend = '/v1/contactGroups/vend'
    const etag = (await as(ana, 'GET', vend)).body.etag ?? null
    const renamed = await as(ana, 'PUT', vend, { contactGroup: { etag, name: 'Trades' } })
    assert.equal(obj(renamed.body.metadata).updateTime, updatedAt(1))

    const plumber = async (): Promise<[JsonValue, JsonValue]> => {
      const { body: held } = await as(ana, 'GET', '/v1/people/a1?personFields=metadata')
      const [source] = arr(obj(held.metadata).sources)
      return [obj(source).updateTime ?? null, held.etag ?? null]
    }
    const [, read] = await plumber()
    const patch = '/v1/people/a1:updateContact?updatePersonFields=nicknames'
    const nicknames = [{ value: 'Pip' }]
    assert.equal((await as(ana, 'PATCH', patch, { etag: read, nicknames })).status, 200)
    assert.equal((await plumber())[0], updatedAt(1))
    await as(ana, 'POST', `${vend}/members:modify`, { resourceNamesToAdd: ['people/a1'] })
    assert.equal((await plumber())[0], updatedAt(2))
    await as(ana, 'DELETE', vend)
    assert.equal((await plumber())[0], updatedAt(3))

    const me = (await as(ana, 'GET', '/v1/people/me?personFields=names')).body
    assert.match(String(me.resourceName), /^people\/\d{21}$/)
  } finally {
    await home.close()
  }
}

// Each person has contacts and groups of their own, which nobody else can reach;
// the company's directory is everybody's.
async function testAddressBooks(): Promise<void> {
  const { home, as } = await keyedSim()
  const [ana, ben, integ] = ['ana.ruiz@acme.test', 'ben.low@acme.test', 'integ@example.com']
  const nameless = 'gws-integ-token'
  const dot = 'JoDoe@gmail.com'
  const mask = 'personFields=names,emailAddresses,memberships'
  const people = async (who: string): Promise<(JsonValue | undefined)[]> =>
    namesIn((await as(who, 'GET', `/v1/people/me/connections?${mask}`)).body, 'connections')
  const groups = async (who: string): Promise<string[]> =>
    field((await as(who, 'GET', '/v1/contactGroups')).body.contactGroups, 'name').slice(0, -8)
  const added = async (who: string, givenName: string): Promise<Obj> =>
    (await as(who, 'POST', '/v1/people:createContact', { names: [{ givenName }] })).body
  try {
    const updated = '2026-01-01T00:00:00Z'
    const person = (id: string, source: string, name: string, owner?: string): JsonValue => ({
      id,
      source,
      fields: { names: [{ givenName: name }] },
      updated,
      ...(owner === undefined ? {} : { owner }),
    })
    const rows = {
      persons: [
        person('people/a1', 'CONTACT', 'Plumber', ana),
        person('people/b1', 'CONTACT', 'Roofer', 'Ben.Low@Acme.test'),
        person('people/w1', 'CONTACT', 'Locksmith'),
        person('people/i1', 'CONTACT', 'Glazier', integ),
        person('people/d1', 'DOMAIN_PROFILE', 'Dora'),
        person('people/p1', 'PROFILE', 'Benjamin', ben),
        person('otherContacts/o1', 'OTHER_CONTACT', 'Caller', ana),
        person('people/c0001', 'CONTACT', 'Tiler', dot),
        person('people/me', 'PROFILE', 'World'),
      ],
      contactGroups: [
        { id: 'group0001', name: 'Early', updated, owner: dot },
        { id: 'vend', name: 'Vendors', updated, owner: ana },
        { id: 'club', name: 'Club', updated },
      ],
    }
    const loaded = await fetch(`${home.endpoint}/_world/rows`, {
      method: 'POST',
      body: JSON.stringify(rows),
    })
    assert.equal(loaded.status, 200, await loaded.text())
    for (const who of [ana, ben, integ, dot, 'jo.doe@gmail.com', 'Ana.Ruiz@ACME.test']) {
      const body = new URLSearchParams({ refresh_token: `default:${who}` })
      assert.equal((await fetch(`${home.endpoint}/token`, { method: 'POST', body })).status, 200)
    }

    assert.deepEqual(await people(ana), ['Plumber'])
    assert.deepEqual(await people(ben), ['Roofer'], 'an address is one however it is capitalized')
    for (const who of [nameless, integ]) {
      assert.deepEqual(await people(who), ['Locksmith', 'Glazier'], `${who} is the world's own`)
      assert.deepEqual(await groups(who), ['Club'])
    }
    assert.deepEqual([await groups(ana), await groups(ben)], [['Vendors'], []])

    // What is somebody else's is missing, and stays as it was.
    const search = `/v1/people:searchContacts?readMask=names&query=plumber`
    assert.deepEqual((await as(ben, 'GET', search)).body, {})
    assert.deepEqual(namesIn((await as(ana, 'GET', search)).body, 'results'), ['Plumber'])
    const etag = (await as(ana, 'GET', `/v1/people/a1?${mask}`)).body.etag ?? null
    const change = { etag, names: [{ givenName: 'Mine' }] }
    for (const [method, path, body] of [
      ['GET', `/v1/people/a1?${mask}`],
      ['PATCH', '/v1/people/a1:updateContact?updatePersonFields=names', change],
      ['DELETE', '/v1/people/a1:deleteContact'],
      ['POST', '/v1/otherContacts/o1:copyOtherContactToMyContactsGroup', { copyMask: 'names' }],
      ['GET', '/v1/contactGroups/vend'],
      ['PUT', '/v1/contactGroups/vend', { contactGroup: { etag: 'x', name: 'Mine' } }],
      ['DELETE', '/v1/contactGroups/vend?deleteContacts=true'],
      ['POST', '/v1/contactGroups/vend/members:modify', { resourceNamesToAdd: ['people/b1'] }],
    ] as [string, string, JsonValue?][]) {
      assert.equal((await as(ben, method, path, body)).status, 404, `${method} ${path}`)
    }
    const both = `/v1/people:batchGet?${mask}&resourceNames=people/a1&resourceNames=people/b1`
    assert.deepEqual(field((await as(ben, 'GET', both)).body.responses, 'httpStatusCode'), [
      '404',
      '200',
    ])
    assert.deepEqual((await as(ben, 'GET', '/v1/otherContacts?readMask=names')).body, {})
    assert.deepEqual([await people(ana), await groups(ana)], [['Plumber'], ['Vendors']])

    // A group's name is taken only among one's own, and takes only one's own people.
    const made = await as(ben, 'POST', '/v1/contactGroups', { contactGroup: { name: 'Vendors' } })
    assert.equal(made.status, 200, JSON.stringify(made.body))
    const members = await as(ben, 'POST', `/v1/${String(made.body.resourceName)}/members:modify`, {
      resourceNamesToAdd: ['people/a1', 'people/b1'],
    })
    assert.deepEqual(members.body, { notFoundResourceNames: ['people/a1'] })
    // Live: a new name comes with an etag, a group has a name, a change names somebody, and a
    // group that is missing is told of only where a contact is not.
    const bens = `/v1/${String(made.body.resourceName)}`
    const bare = await as(ben, 'PUT', bens, { contactGroup: { name: 'Trades' } })
    assert.deepEqual(whyNot(bare), [400, 'Fingerprint is missing.'])
    const blank = await as(ben, 'POST', '/v1/contactGroups', { contactGroup: { name: '  ' } })
    assert.equal(blank.status, 400)
    const nobody = whyNot(await as(ben, 'POST', `${bens}/members:modify`, {}))
    assert.equal(nobody[0], 400)
    assert.match(String(nobody[1]), /^No contact resource names specified/)
    const adds = (id: string): Promise<{ status: number; body: Obj }> =>
      as(ben, 'POST', '/v1/contactGroups/vend/members:modify', { resourceNamesToAdd: [id] })
    assert.deepEqual((await adds('people/a1')).body, { notFoundResourceNames: ['people/a1'] })
    const mixed = { resourceNamesToAdd: ['people/a1', 'people/b1'] }
    const some = await as(ben, 'POST', '/v1/contactGroups/vend/members:modify', mixed)
    assert.equal(some.status, 404)
    const strange = 'Contact group resource name contactGroups/vend was not found.'
    assert.deepEqual(whyNot(await adds('people/b1')), [404, strange])
    const empty = await as(ben, 'POST', '/v1/people:createContact', {})
    assert.deepEqual(whyNot(empty), [400, 'Request must contain a person.'])
    const stale = await as(ben, 'PUT', bens, { contactGroup: { etag: 'x', name: 'Trades' } })
    assert.deepEqual([stale.status, obj(stale.body.error).status], [409, 'ABORTED'])
    const renamed = { contactGroup: { etag: made.body.etag ?? null, name: 'Trades' } }
    assert.equal((await as(ben, 'PUT', bens, renamed)).status, 200)
    // The etag it had is spent, and one without any is refused before whose the group is.
    assert.equal((await as(ben, 'PUT', bens, renamed)).status, 409)
    const theirs = await as(ben, 'PUT', '/v1/contactGroups/vend', { contactGroup: { name: 'X' } })
    assert.deepEqual(whyNot(theirs), [400, 'Fingerprint is missing.'])
    const lower = await as(ben, 'POST', '/v1/contactGroups', { contactGroup: { name: 'trades' } })
    assert.equal(lower.status, 200)
    assert.equal((await as(ben, 'DELETE', `/v1/${String(lower.body.resourceName)}`)).status, 200)
    const takes = { resourceNamesToRemove: ['people/a1'] }
    const taken = await as(ben, 'POST', `${bens}/members:modify`, takes)
    assert.deepEqual(taken.body, { notFoundResourceNames: ['people/a1'] })
    assert.deepEqual([await groups(ben), await groups(ana)], [['Trades'], ['Vendors']])

    // A contact joins no group its owner does not have.
    const roofer = (await as(ben, 'GET', `/v1/people/b1?${mask}`)).body
    const joins = '/v1/people/b1:updateContact?updatePersonFields=memberships'
    for (const fields of [{}, { memberships: [] }]) {
      const cleared = await as(ben, 'PATCH', joins, { etag: roofer.etag ?? null, ...fields })
      assert.equal(cleared.status, 400)
      assert.equal(obj(cleared.body.error).status, 'INVALID_ARGUMENT')
    }
    for (const id of ['friends', 'all']) {
      const create = await as(ben, 'POST', '/v1/people:createContact', inGroup(id))
      const edit = await as(ben, 'PATCH', joins, inGroup(id, roofer.etag))
      const add = await as(ben, 'POST', `/v1/contactGroups/${id}/members:modify`, {
        resourceNamesToAdd: ['people/b1'],
      })
      assert.deepEqual([create.status, edit.status, add.status], [400, 400, 400], id)
    }
    for (const id of ['vend', 'nope']) {
      const add = await as(ben, 'POST', '/v1/people:createContact', inGroup(id))
      const edit = await as(ben, 'PATCH', joins, inGroup(id, roofer.etag))
      assert.deepEqual([add.status, edit.status], [404, 404], id)
    }
    const odd = { contactGroupMembership: { contactGroupResourceName: 'x/myContacts' } }
    const prefixed = await as(ben, 'POST', '/v1/people:createContact', { memberships: [odd] })
    assert.equal(prefixed.status, 404)
    assert.deepEqual((await as(ben, 'GET', `/v1/people/b1?${mask}`)).body, roofer)
    assert.deepEqual(await people(ben), ['Roofer'])
    // A group the update is not about is not looked at.
    const renames = '/v1/people/b1:updateContact?updatePersonFields=names'
    const named = { ...obj(inGroup('vend', roofer.etag)), names: roofer.names ?? null }
    const kept = await as(ben, 'PATCH', renames, named)
    assert.equal(kept.status, 200, JSON.stringify(kept.body))
    const fresh = (await as(ben, 'GET', `/v1/people/b1?${mask}`)).body.etag
    const joined = inGroup(String(made.body.resourceName).split('/')[1] ?? '', fresh)
    assert.equal((await as(ben, 'PATCH', joins, joined)).status, 200)
    const trades = (await as(ben, 'GET', `/v1/${String(made.body.resourceName)}`)).body
    assert.equal(trades.memberCount, 1)
    assert.match(String(obj(trades.metadata).updateTime), /^\d{4}-.*Z$/)

    // Everybody's are in its own system groups, and go with a group of theirs only.
    const every = (await as(ben, 'GET', '/v1/contactGroups/all?maxMembers=10')).body
    assert.deepEqual(every.memberResourceNames, ['people/b1'])
    for (const id of ['myContacts', 'starred']) {
      const path = `/v1/contactGroups/${id}`
      const add = await as(ben, 'POST', `${path}/members:modify`, {
        resourceNamesToAdd: ['people/b1'],
      })
      assert.equal(add.status, 200)
      const read = await as(ben, 'GET', `${path}?maxMembers=10`)
      assert.deepEqual(read.body.memberResourceNames, ['people/b1'])
    }
    const spare = { id: 'spare', name: 'Spare', updated, owner: ana }
    const spared = {
      ...obj(person('people/b2', 'CONTACT', 'Mason', ben)),
      fields: {
        names: [{ givenName: 'Mason' }],
        memberships: [
          { contactGroupMembership: { contactGroupResourceName: 'contactGroups/spare' } },
          { contactGroupMembership: { contactGroupResourceName: 'contactGroups/friends' } },
        ],
      },
    }
    const seeded = JSON.stringify({ contactGroups: [spare], persons: [spared] })
    await fetch(`${home.endpoint}/_world/rows`, { method: 'POST', body: seeded })
    const removed = await as(ben, 'POST', '/v1/contactGroups/friends/members:modify', {
      resourceNamesToRemove: ['people/b2'],
    })
    assert.equal(removed.status, 200)
    // One loaded in such a group may stay there.
    const mason = (await as(ben, 'GET', `/v1/people/b2?${mask}`)).body
    assert.equal(arr(mason.memberships).length, 1)
    const stays = '/v1/people/b2:updateContact?updatePersonFields=memberships'
    assert.equal((await as(ben, 'PATCH', stays, inGroup('spare', mason.etag))).status, 200)
    const cleared = await as(ana, 'DELETE', '/v1/contactGroups/spare?deleteContacts=true')
    assert.equal(cleared.status, 200)
    assert.deepEqual(await people(ben), ['Roofer', 'Mason'])

    // An id the world already has is not given again.
    await added(ana, 'Painter')
    assert.deepEqual([await people(dot), await groups('jo.doe@gmail.com')], [['Tiler'], ['Early']])
    await added(nameless, 'Welder')
    const group = { id: 'late', name: 'Late', updated, owner: ben }
    const more = JSON.stringify({ contactGroups: [group] })
    await fetch(`${home.endpoint}/_world/rows`, { method: 'POST', body: more })
    assert.deepEqual(await groups(ben), ['Trades', 'Late'], 'the rows say whose each is')
    assert.deepEqual(await people(ana), ['Plumber', 'Painter'])
    assert.deepEqual(await people(ben), ['Roofer', 'Mason'])
    assert.deepEqual(await people(integ), ['Locksmith', 'Glazier', 'Welder'])

    const directory = 'readMask=names&sources=DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE'
    for (const who of [ana, ben, nameless]) {
      const listed = await as(who, 'GET', `/v1/people:listDirectoryPeople?${directory}`)
      assert.deepEqual(namesIn(listed.body, 'people'), ['Dora'])
      assert.equal((await as(who, 'GET', `/v1/people/d1?${mask}`)).status, 200)
    }

    // people/me is the asker: the profile the world states, or the account's own.
    const me = async (who: string): Promise<Obj> =>
      (await as(who, 'GET', `/v1/people/me?${mask}`)).body
    assert.equal((await me(ben)).resourceName, 'people/p1')
    assert.equal((await as(ana, 'GET', `/v1/people/p1?${mask}`)).status, 404)
    const own = await me(ana)
    assert.match(String(own.resourceName), /^people\/\d{21}$/)
    const name = obj(arr(own.names)[0])
    assert.deepEqual([name.displayName, name.familyName], ['Ana Ruiz', 'Ruiz'])
    assert.deepEqual(field(own.emailAddresses, 'value'), [ana])
    const again = (await as(ana, 'GET', `/v1/${String(own.resourceName)}?${mask}`)).body
    assert.deepEqual(again, own, 'the name it gives is the name it answers to')
    assert.deepEqual(await me('Ana.Ruiz@ACME.test'), {
      ...own,
      emailAddresses: (await me('Ana.Ruiz@ACME.test')).emailAddresses,
    })
    assert.equal(obj(arr((await me(nameless)).names)[0]).displayName, 'World')

    for (const owner of ['', 'Ana', 5, [ana]]) {
      const body = JSON.stringify({ extras: { people: [{ owner }] } })
      const refused = await fetch(`${home.endpoint}/reset`, { method: 'POST', body })
      assert.equal(refused.status, 400, `reset owner ${JSON.stringify(owner)}`)
    }
    const extras = {
      people: [
        { names: [{ givenName: 'Seeded' }], owner: ana },
        { names: [{ givenName: 'Pinned' }], resourceName: 'people/c0001', owner: ben },
      ],
    }
    const reset = await fetch(`${home.endpoint}/reset`, {
      method: 'POST',
      body: JSON.stringify({ extras }),
    })
    assert.equal(reset.status, 200, await reset.text())
    assert.deepEqual(await people(ana), ['Seeded'])
    assert.deepEqual(await people(ben), ['Pinned'])
    assert.deepEqual(await people(integ), [])
    // An invalid owner rolls back the whole write, leaving the tenant readable.
    const valid = person('people/s0', 'CONTACT', 'New', ana)
    const stray = { id: 'stray', name: 'Stray', updated, owner: '' }
    for (const bad of [
      { persons: [valid, person('people/s1', 'CONTACT', 'Stray', 'Ana')] },
      { persons: [valid], contactGroups: [stray] },
    ]) {
      const body = JSON.stringify(bad)
      const refused = await fetch(`${home.endpoint}/_world/rows`, { method: 'POST', body })
      assert.equal(refused.status, 400, body)
      assert.match(await refused.text(), /has an owner that is no address/, body)
      assert.deepEqual(await people(ana), ['Seeded'])
      assert.equal((await as(integ, 'GET', '/drive/v3/files')).status, 200)
    }
    // With no row for either, both have the profile their address gives.
    const plain = async (who: string): Promise<Obj> =>
      obj(arr((await as(who, 'GET', `/v1/people/me?${mask}`)).body.names)[0])
    assert.equal((await plain(nameless)).displayName, 'Integ User')
    const body = new URLSearchParams({ refresh_token: 'default:bob@acme.test' })
    assert.equal((await fetch(`${home.endpoint}/token`, { method: 'POST', body })).status, 200)
    const bob = await plain('bob@acme.test')
    assert.deepEqual([bob.displayName, 'familyName' in bob], ['Bob', false])
    process.stdout.write('gws address books passed\n')
  } finally {
    await home.close()
  }
}

// Two people and the world's own account, each with a calendar of their own.
async function sharedCalendars(): Promise<{
  home: Awaited<ReturnType<typeof start>>
  as: Awaited<ReturnType<typeof keyedSim>>['as']
  add: (rows: JsonValue) => Promise<void>
}> {
  const { home, as } = await keyedSim()
  const add = async (rows: JsonValue): Promise<void> => {
    const body = JSON.stringify(rows)
    const loaded = await fetch(`${home.endpoint}/_world/rows`, { method: 'POST', body })
    assert.equal(loaded.status, 200, await loaded.text())
  }
  await add({ gmailUsers: [ANA, BEN, CLEO].map((email) => ({ email })) })
  for (const who of [ANA, BEN, CLEO, OUTSIDER, OWN]) {
    const body = new URLSearchParams({ refresh_token: `default:${who}` })
    assert.equal((await fetch(`${home.endpoint}/token`, { method: 'POST', body })).status, 200)
  }
  return { home, as, add }
}

const [ANA, BEN, CLEO] = ['ana.ruiz@acme.test', 'ben.low@acme.test', 'cleo@acme.test']
const [OUTSIDER, OWN, NAMELESS] = ['zoe@else.test', 'integ@example.com', 'gws-integ-token']
const CALENDARS = '/calendar/v3/calendars'
const CALENDAR_LIST = '/calendar/v3/users/me/calendarList'

function why(answer: Answer): (JsonValue | undefined)[] {
  const error = obj(answer.body.error)
  return [answer.status, obj(arr(error.errors)[0]).reason, error.message]
}

const NOT_FOUND = [404, 'notFound', 'Not Found']
const needs = (role: string): JsonValue[] => [
  403,
  'requiredAccessLevel',
  `You need to have ${role} access to this calendar.`,
]

// Who holds a calendar, who may do what on it, and what each person's list
// shows. The answers are live Calendar's between two accounts (2026-12-28), but for
// the guesses `sim.ts` lists.
async function testCalendarSharing(): Promise<void> {
  const { home, as, add } = await sharedCalendars()
  const listed = async (who: string, query = ''): Promise<Obj[]> =>
    arr((await as(who, 'GET', `${CALENDAR_LIST}${query}`)).body.items).map(obj)
  const ids = async (who: string, query?: string): Promise<JsonValue[]> =>
    (await listed(who, query)).map((one) => one.id ?? null)
  const role = async (who: string, id: string): Promise<JsonValue | undefined> => {
    const answer = await as(who, 'GET', `${CALENDARS}/${id}/events`)
    return answer.status === 200 ? answer.body.accessRole : answer.status
  }
  const event = {
    summary: 'Standup',
    start: { dateTime: '2026-03-02T10:00:00Z' },
    end: { dateTime: '2026-03-02T10:30:00Z' },
  }
  const busy = async (who: string, id: string): Promise<JsonValue | undefined> => {
    const asked = {
      timeMin: '2026-03-01T00:00:00Z',
      timeMax: '2026-03-05T00:00:00Z',
      items: [{ id }],
    }
    const answer = await as(who, 'POST', '/calendar/v3/freeBusy', asked)
    return obj(answer.body.calendars)[id]
  }
  try {
    for (const who of [ANA, BEN, OWN, NAMELESS]) {
      const own = who === NAMELESS ? OWN : who
      const [entry = {}, ...rest] = await listed(who)
      assert.deepEqual([entry.id, entry.primary, entry.accessRole, rest], [own, true, 'owner', []])
      const primary = await as(who, 'GET', `${CALENDARS}/primary`)
      assert.equal(primary.body.id, own)
    }
    assert.equal((await as(OUTSIDER, 'GET', `${CALENDARS}/primary`)).status, 404)

    // Somebody else's calendar is missing until they share it.
    const made = await as(ANA, 'POST', `${CALENDARS}/primary/events`, event)
    assert.deepEqual(obj(made.body.creator), { email: ANA, self: true })
    for (const who of [BEN, OWN, NAMELESS]) {
      assert.equal(await role(who, ANA), 404)
      assert.deepEqual(why(await as(who, 'GET', `${CALENDARS}/${ANA}`)), NOT_FOUND)
      assert.deepEqual(why(await as(who, 'PATCH', `${CALENDARS}/${ANA}`, {})), NOT_FOUND)
      assert.deepEqual(why(await as(who, 'POST', CALENDAR_LIST, { id: ANA })), NOT_FOUND)
      const none = { errors: [{ domain: 'global', reason: 'notFound' }], busy: [] }
      assert.deepEqual(await busy(who, ANA), none)
    }

    // A calendar somebody makes is theirs.
    const asked = { summary: 'Crew', description: 'd', timeZone: 'America/Chicago' }
    const crew = (await as(ANA, 'POST', CALENDARS, asked)).body
    const cid = String(crew.id)
    assert.match(cid, /^[0-9a-f]{64}@group\.calendar\.google\.com$/)
    assert.deepEqual(
      [crew.summary, crew.description, crew.timeZone, crew.dataOwner],
      ['Crew', 'd', 'America/Chicago', ANA],
    )
    const bare = await as(ANA, 'POST', CALENDARS, { summary: 'Bare' })
    assert.equal(bare.body.timeZone, 'UTC')
    assert.deepEqual(why(await as(ANA, 'POST', CALENDARS, {})), [
      400,
      'required',
      'Missing summary.',
    ])
    const lost = { summary: 'x', timeZone: 'Nowhere/None' }
    assert.deepEqual(why(await as(ANA, 'POST', CALENDARS, lost)), [400, 'invalid', 'Invalid Value'])
    assert.deepEqual(await ids(ANA), [ANA, cid, bare.body.id])
    assert.deepEqual(await ids(BEN), [BEN])

    const acl = `${CALENDARS}/${cid}/acl`
    const rules = async (query = ''): Promise<JsonValue[][]> =>
      arr((await as(ANA, 'GET', `${acl}${query}`)).body.items)
        .map(obj)
        .map((rule) => [rule.id ?? null, rule.role ?? null])
    const kept = [
      [`user:${cid}`, 'owner'],
      [`user:${ANA}`, 'owner'],
    ]
    assert.deepEqual(await rules(), kept)
    const primary = await as(ANA, 'GET', `${CALENDARS}/primary/acl`)
    assert.deepEqual(field(primary.body.items, 'id'), [`user:${ANA}`])

    const scope = { type: 'user', value: BEN }
    const share = (body: JsonValue): Promise<Answer> => as(ANA, 'POST', acl, body)
    const bens = `${acl}/user:${BEN}`
    const { etag: _, ...rule } = (await share({ role: 'reader', scope })).body
    assert.deepEqual(rule, { kind: 'calendar#aclRule', id: `user:${BEN}`, scope, role: 'reader' })
    assert.deepEqual(why(await share({ role: 'boss', scope })), [400, 'badRequest', 'Bad Request'])
    assert.deepEqual(why(await share({ role: 'reader' })), [400, 'required', 'Missing scope type.'])
    assert.deepEqual(why(await as(ANA, 'GET', `${acl}/user:nobody@acme.test`)), NOT_FOUND)
    const read = { role: 'reader' }
    const nobody = await as(ANA, 'PATCH', `${acl}/user:nobody@acme.test`, read)
    assert.deepEqual(why(nobody), NOT_FOUND)

    // Sharing with a person puts the calendar in their list.
    assert.deepEqual(await ids(BEN), [BEN, cid])
    assert.equal((await listed(BEN))[1]?.dataOwner, undefined, 'only an owner sees whose it is')
    assert.equal(await role(BEN, cid), 'reader')
    const events = `${CALENDARS}/${cid}/events`
    assert.deepEqual(why(await as(BEN, 'POST', events, event)), needs('writer'))
    assert.deepEqual(why(await as(BEN, 'GET', acl)), [403, 'forbidden', 'Forbidden'])
    const entry = `${CALENDAR_LIST}/${cid}`
    assert.equal((await as(BEN, 'DELETE', entry)).status, 204)
    assert.deepEqual(why(await as(BEN, 'GET', entry)), NOT_FOUND)
    assert.deepEqual(await ids(BEN), [BEN])
    assert.equal(await role(BEN, cid), 'reader', 'it is out of the list, not out of reach')
    for (const _again of [1, 2]) {
      assert.equal((await as(BEN, 'POST', CALENDAR_LIST, { id: cid })).body.accessRole, 'reader')
    }

    // Each person's list is dressed as they like, for them alone.
    const dressed = { summaryOverride: 'mine', colorId: '5', selected: false, hidden: true }
    const { body: mine } = await as(BEN, 'PATCH', entry, dressed)
    assert.deepEqual(
      [mine.summary, mine.summaryOverride, mine.backgroundColor, mine.selected, mine.hidden],
      ['Crew', 'mine', '#ff7537', undefined, true],
    )
    assert.deepEqual(await ids(BEN), [BEN])
    assert.deepEqual(await ids(BEN, '?showHidden=true'), [BEN, cid])
    assert.deepEqual(await ids(ANA), [ANA, cid, bare.body.id])
    const { body: plain } = await as(BEN, 'PUT', entry, { colorId: '7' })
    assert.deepEqual(
      [plain.colorId, plain.summaryOverride, plain.hidden],
      ['7', undefined, undefined],
    )
    const bad = await as(BEN, 'PATCH', entry, { colorId: '99' })
    assert.deepEqual(why(bad), [400, 'invalid', 'Invalid color.'])
    const colors = (await as(BEN, 'GET', '/calendar/v3/colors')).body
    assert.deepEqual(obj(obj(colors.calendar)['5']), {
      background: '#ff7537',
      foreground: '#1d1d1d',
    })
    assert.equal(Object.keys(obj(colors.event)).length, 11)

    await as(ANA, 'PATCH', bens, { role: 'writer' })
    const byBen = await as(BEN, 'POST', events, event)
    const byAna = await as(ANA, 'GET', `${events}/${String(byBen.body.id)}`)
    for (const { body } of [byBen, byAna]) assert.deepEqual(body.creator, { email: BEN })
    assert.deepEqual(byBen.body.organizer, { email: cid, displayName: 'Crew', self: true })
    assert.equal((await as(BEN, 'GET', acl)).status, 200)
    for (const [method, path, body] of [
      ['PATCH', `${CALENDARS}/${cid}`, { summary: 'no' }],
      ['PUT', `${CALENDARS}/${cid}`, { summary: 'no' }],
      ['DELETE', `${CALENDARS}/${cid}`],
      ['POST', acl, { role: 'owner', scope }],
      ['DELETE', `${acl}/user:${ANA}`],
    ] as [string, string, JsonValue?][]) {
      assert.deepEqual(why(await as(BEN, method, path, body)), needs('owner'), `${method} ${path}`)
    }

    // Who may see only when it is busy sees nothing else.
    await as(ANA, 'PUT', bens, { role: 'freeBusyReader', scope })
    const [seen = {}] = arr((await as(BEN, 'GET', events)).body.items).map(obj)
    assert.deepEqual(Object.keys(seen).sort(), [
      'end',
      'etag',
      'htmlLink',
      'iCalUID',
      'id',
      'kind',
      'start',
      'status',
      'updated',
      'visibility',
    ])
    assert.equal(seen.visibility, 'private')
    const when = { start: '2026-03-02T10:00:00Z', end: '2026-03-02T10:30:00Z' }
    assert.deepEqual(await busy(BEN, cid), { busy: [when] })

    // A rule that gives nothing, and one that is gone.
    await share({ role: 'none', scope })
    assert.deepEqual(await rules(), kept)
    assert.deepEqual(await rules('?showDeleted=true'), [...kept, [`user:${BEN}`, 'none']])
    assert.equal(await role(BEN, cid), 404)
    await share({ role: 'reader', scope })
    assert.deepEqual(await ids(BEN), [BEN, cid])
    for (const _again of [1, 2]) assert.equal((await as(ANA, 'DELETE', bens)).status, 204)
    assert.equal((await as(BEN, 'DELETE', `${CALENDAR_LIST}/${BEN}`)).status, 400)
    assert.deepEqual(why(await as(ANA, 'GET', bens)), NOT_FOUND)
    assert.deepEqual(await ids(BEN), [BEN])
    const left = (await listed(BEN, '?showDeleted=true'))[1] ?? {}
    assert.deepEqual([left.id, left.deleted, left.accessRole], [cid, true, undefined])
    const locked = [403, 'cannotChangeOwnAcl', 'Cannot change your own access level.']
    assert.deepEqual(why(await as(ANA, 'DELETE', `${acl}/user:${ANA}`)), locked)
    assert.deepEqual(why(await as(ANA, 'PATCH', `${acl}/user:${ANA}`, read)), locked)

    // A rule for a company or for everybody opens a calendar and lists it nowhere.
    const primaryAcl = `${CALENDARS}/primary/acl`
    const company = { role: 'freeBusyReader', scope: { type: 'domain', value: 'acme.test' } }
    await as(ANA, 'POST', primaryAcl, company)
    assert.deepEqual([await role(BEN, ANA), await role(OWN, ANA)], ['freeBusyReader', 404])
    assert.deepEqual(await busy(BEN, ANA), { busy: [when] })
    assert.deepEqual(await ids(BEN), [BEN])
    await as(ANA, 'POST', primaryAcl, { role: 'reader', scope: { type: 'default' } })
    assert.deepEqual([await role(OUTSIDER, ANA), await role(NAMELESS, ANA)], ['reader', 'reader'])
    assert.equal(await role(BEN, ANA), 'reader', 'the most a rule gives is what one has')

    // Changing, clearing and deleting a calendar.
    const put = (await as(ANA, 'PUT', `${CALENDARS}/${cid}`, { summary: 'Team' })).body
    assert.deepEqual(
      [put.summary, put.description, put.timeZone],
      ['Team', undefined, 'America/Chicago'],
    )
    assert.deepEqual(why(await as(ANA, 'POST', `${CALENDARS}/${cid}/clear`)), [
      400,
      'invalid',
      'Invalid Value',
    ])
    const all = `${CALENDARS}/primary/events`
    const token = String((await as(ANA, 'GET', all)).body.nextSyncToken)
    assert.equal((await as(ANA, 'POST', `${CALENDARS}/primary/clear`)).status, 204)
    assert.deepEqual((await as(ANA, 'GET', all)).body.items, [])
    const cleared = await as(ANA, 'GET', `${all}?syncToken=${token}`)
    assert.deepEqual(field(cleared.body.items, 'status'), ['cancelled'])
    assert.equal((await as(ANA, 'DELETE', `${CALENDARS}/primary`)).status, 400)
    assert.equal((await as(ANA, 'DELETE', `${CALENDARS}/${cid}`)).status, 204)
    assert.equal(await role(ANA, cid), 404)
    assert.deepEqual(await ids(ANA), [ANA, bare.body.id])

    // The rows say all of it, a calendar shared from the start included.
    const bares = `${CALENDAR_LIST}/${String(bare.body.id)}`
    await as(ANA, 'PATCH', bares, { summaryOverride: 'kept' })
    await add({
      calendars: [
        {
          id: 'ops@group.calendar.google.com',
          summary: 'Ops',
          description: 'On call',
          location: 'Oslo',
          timeZone: 'UTC',
          owner: BEN,
        },
      ],
      calendarRules: [
        { calendarId: BEN, scope: 'user', value: CLEO.toUpperCase(), role: 'writer' },
        {
          calendarId: 'ops@group.calendar.google.com',
          scope: 'domain',
          value: 'acme.test',
          role: 'reader',
        },
      ],
    })
    assert.deepEqual(await ids(CLEO), [CLEO, BEN].sort())
    assert.equal(await role(CLEO, BEN), 'writer')
    assert.equal(await role(ANA, 'ops@group.calendar.google.com'), 'reader')
    assert.deepEqual(await ids(BEN), [BEN, 'ops@group.calendar.google.com'])
    const ops = (await as(BEN, 'GET', `${CALENDARS}/ops@group.calendar.google.com`)).body
    assert.deepEqual([ops.description, ops.location], ['On call', 'Oslo'])
    assert.equal(await role(OUTSIDER, ANA), 'reader', 'a rule made by a call is a row too')
    assert.equal((await as(ANA, 'GET', bares)).body.summaryOverride, 'kept')
    await as(BEN, 'DELETE', `${CALENDARS}/primary/acl/user:${CLEO}`)
    const unlisted = (await listed(CLEO, '?showDeleted=true')).find((one) => one.id === BEN)
    assert.equal(unlisted?.deleted, true)
    process.stdout.write('gws calendar sharing passed\n')
  } finally {
    await home.close()
  }
}

const answers = (ev: Obj): JsonValue[] =>
  arr(ev.attendees ?? [])
    .map(obj)
    .map((guest) => guest.responseStatus ?? null)

const at = (hour: number, day = 2): Obj => ({
  start: {
    dateTime: `2027-03-0${String(day)}T${String(hour)}:00:00Z`,
    timeZone: 'America/Chicago',
  },
  end: {
    dateTime: `2027-03-0${String(day)}T${String(hour + 1)}:00:00Z`,
    timeZone: 'America/Chicago',
  },
})

const guests = (...who: string[]): Obj => ({ attendees: who.map((email) => ({ email })) })

const answer = (responseStatus: string, comment?: string): Obj => ({
  attendees: [{ email: BEN, responseStatus, ...(comment === undefined ? {} : { comment }) }],
})

// Calls on events, as one of the people of `sharedCalendars`.
function eventCalls(as: Awaited<ReturnType<typeof keyedSim>>['as']) {
  const mine = `${CALENDARS}/primary/events`
  const get = async (who: string, id: string, at = mine): Promise<Obj> =>
    (await as(who, 'GET', `${at}/${id}`)).body
  const make = async (body: Obj, query = '', at = mine, who = ANA): Promise<string> => {
    const made = await as(who, 'POST', `${at}${query}`, body)
    assert.equal(made.status, 200, JSON.stringify(made.body))
    return String(made.body.id)
  }
  const patch = async (who: string, id: string, body: Obj, query = '', at = mine): Promise<Obj> => {
    const done = await as(who, 'PATCH', `${at}/${id}${query}`, body)
    assert.equal(done.status, 200, JSON.stringify(done.body))
    return done.body
  }
  const drop = async (who: string, id: string, query = '', at = mine): Promise<void> => {
    assert.equal((await as(who, 'DELETE', `${at}/${id}${query}`)).status, 204)
  }
  const box = '/gmail/v1/users/me/messages'
  // The newest mail of somebody: its subject, its text and its `invite.ics` in lines.
  const last = async (who: string): Promise<{ subject: string; text: string; ics: string[] }> => {
    const [newest] = arr((await as(who, 'GET', box)).body.messages ?? []).map(obj)
    const { payload } = (await as(who, 'GET', `${box}/${String(newest?.id)}`)).body
    const { headers, parts } = obj(payload)
    const [words, file] = arr(parts).map((part) => obj(obj(part).body))
    const from = `${box}/${String(newest?.id)}/attachments/${String(file?.attachmentId)}`
    const read = (data?: JsonValue): string => Buffer.from(String(data), 'base64url').toString()
    const ics = read((await as(who, 'GET', from)).body.data).split('\r\n')
    const subject = arr(headers)
      .map(obj)
      .find(({ name }) => name === 'Subject')?.value
    return { subject: String(subject), text: read(words?.data), ics }
  }
  return { mine, get, make, patch, drop, last }
}

// What an invitation does to the calendars and mail of the people on it. The
// answers are live Calendar's between two accounts (2026-12-28).
async function testInvitations(): Promise<void> {
  const { home, as, add } = await sharedCalendars()
  const { mine, get, make, patch, drop } = eventCalls(as)
  // The mails that came since the last look, the newest first.
  const seen = new Set<JsonValue | undefined>()
  const mail = async (who: string): Promise<Obj[]> => {
    const box = '/gmail/v1/users/me/messages'
    const all = arr((await as(who, 'GET', box)).body.messages ?? []).map(obj)
    const fresh = all.filter(({ id }) => !seen.has(id))
    for (const { id } of fresh) seen.add(id)
    return Promise.all(
      fresh.map(async ({ id }) => (await as(who, 'GET', `${box}/${String(id)}`)).body),
    )
  }
  const subjects = async (who: string): Promise<JsonValue[]> =>
    (await mail(who)).map((message) => head(message ?? {}, 'subject') ?? null)
  const ALL = '?sendUpdates=all'
  try {
    for (const [who, timeZone] of [
      [ANA, 'UTC'],
      [BEN, 'Asia/Ho_Chi_Minh'],
      [CLEO, 'UTC'],
    ] as const) {
      await as(who, 'PATCH', `${CALENDARS}/primary`, { timeZone })
    }

    // An invited colleague has the event at once, mail or no mail.
    const extra = {
      reminders: { useDefault: false, overrides: [{ method: 'popup', minutes: 5 }] },
      colorId: '3',
      extendedProperties: { private: { a: '1' }, shared: { b: '2' } },
    }
    const id = await make({ summary: 'Sync', ...at(16), ...guests(BEN, CLEO), ...extra })
    const copy = await get(BEN, id)
    assert.deepEqual(copy.organizer, { email: ANA })
    assert.deepEqual(copy.creator, { email: ANA })
    assert.deepEqual(copy.attendees, [
      { email: BEN, self: true, responseStatus: 'needsAction' },
      { email: CLEO, responseStatus: 'needsAction' },
    ])
    assert.deepEqual(copy.start, {
      dateTime: '2027-03-02T23:00:00+07:00',
      timeZone: 'America/Chicago',
    })
    assert.deepEqual(
      [copy.iCalUID, copy.sequence, copy.reminders, copy.colorId, copy.extendedProperties],
      [`${id}@google.com`, 0, { useDefault: true }, undefined, { shared: { b: '2' } }],
    )
    assert.equal((await as(OWN, 'GET', `${mine}/${id}`)).status, 404)
    for (const who of [ANA, BEN, CLEO]) assert.deepEqual(await mail(who), [])

    // Their answer reaches the organizer and, by it, the other guests.
    await patch(BEN, id, answer('accepted', 'yes'))
    const answered = obj(arr((await get(ANA, id)).attendees)[0])
    assert.deepEqual(answered, { email: BEN, responseStatus: 'accepted', comment: 'yes' })
    assert.deepEqual(answers(await get(CLEO, id)), ['accepted', 'needsAction'])
    assert.equal((await get(ANA, id)).sequence, 0)

    // What else they change is on their copy alone, and the organizer's next change leaves it.
    const others = { attendees: [{ email: BEN, optional: true }, { email: OWN }] }
    const theirs = await patch(BEN, id, { summary: 'My sync', ...at(18), ...others })
    assert.deepEqual([theirs.sequence, answers(theirs)], [0, ['accepted', 'needsAction']])
    assert.equal(obj(arr(theirs.attendees)[0]).optional, undefined, 'a guest only answers')
    assert.equal((await get(CLEO, id)).summary, 'Sync')
    const kept = await get(ANA, id)
    assert.deepEqual([kept.summary, obj(kept.start).dateTime], ['Sync', '2027-03-02T16:00:00Z'])
    await patch(ANA, id, { location: 'Room 1' })
    const told = await get(BEN, id)
    assert.deepEqual([told.summary, told.location, told.sequence], ['My sync', 'Room 1', 0])
    assert.deepEqual(answers(told), ['accepted', 'needsAction'])
    // A new time is asked again.
    const moved = await patch(ANA, id, at(20))
    assert.equal(obj(arr(moved.attendees)[0]).comment, undefined)
    assert.deepEqual([moved.sequence, answers(moved)], [1, ['needsAction', 'needsAction']])
    const after = await get(BEN, id)
    assert.deepEqual(
      [after.summary, after.sequence, obj(after.start).dateTime, answers(after)],
      ['My sync', 1, '2027-03-03T03:00:00+07:00', ['needsAction', 'needsAction']],
    )

    // Off the list the copy is a cancelled one that says nothing, and back on it returns.
    assert.equal((await patch(ANA, id, guests())).attendees, undefined)
    await patch(ANA, id, guests(CLEO))
    const gone = await get(BEN, id)
    assert.deepEqual(Object.keys(gone).sort(), [
      'end',
      'etag',
      'htmlLink',
      'iCalUID',
      'id',
      'kind',
      'start',
      'status',
      'transparency',
      'updated',
    ])
    assert.deepEqual(
      [gone.status, obj(gone.start).dateTime],
      ['cancelled', '2000-01-01T07:00:00+07:00'],
    )
    await patch(ANA, id, guests(BEN, CLEO))
    const back = await get(BEN, id)
    assert.deepEqual([back.status, back.summary, back.location], ['confirmed', 'My sync', 'Room 1'])

    // Deleting one's copy declines; deleting the event cancels every copy.
    await drop(BEN, id)
    const left = await get(BEN, id)
    assert.deepEqual([left.status, left.sequence, answers(left)[0]], ['cancelled', 1, 'declined'])
    const still = await get(ANA, id)
    assert.deepEqual([still.status, answers(still)], ['confirmed', ['declined', 'needsAction']])
    const maybe = await patch(ANA, id, { summary: 'Sync 2', status: 'tentative' })
    assert.deepEqual([maybe.sequence, answers(maybe)], [2, ['declined', 'needsAction']])
    assert.equal((await get(BEN, id)).status, 'cancelled', 'what a guest deleted stays so')
    await drop(ANA, id)
    const over = await get(CLEO, id)
    assert.deepEqual([over.status, over.sequence, over.summary], ['cancelled', 3, 'Sync 2'])

    // On a series, and on one instance of it.
    const rule = { recurrence: ['RRULE:FREQ=DAILY;COUNT=4'] }
    const run = await make({ summary: 'Daily', ...at(16), ...guests(ANA, BEN), ...rule })
    const days = async (who: string, query = ''): Promise<JsonValue[][]> =>
      arr((await as(who, 'GET', `${mine}/${run}/instances${query}`)).body.items)
        .map(obj)
        .map((one) => [
          String(one.id).slice(run.length + 1, -8),
          one.status ?? null,
          answers(one)[1] ?? null,
        ])
    assert.equal((await days(BEN)).length, 4)
    await patch(BEN, `${run}_20270303T160000Z`, answer('declined'))
    await drop(ANA, `${run}_20270304T160000Z`)
    for (const who of [ANA, BEN]) {
      assert.deepEqual((await days(who)).sort(), [
        ['20270302', 'confirmed', 'needsAction'],
        ['20270303', 'confirmed', 'declined'],
        ['20270305', 'confirmed', 'needsAction'],
      ])
      assert.equal((await days(who, '?showDeleted=true')).length, 4)
      assert.deepEqual(answers(await get(who, run)), ['needsAction', 'needsAction'])
    }
    assert.deepEqual(obj(arr((await get(BEN, run)).attendees)[0]), {
      email: ANA,
      organizer: true,
      responseStatus: 'needsAction',
    })
    await patch(ANA, run, { ...guests(ANA, BEN, CLEO) })
    assert.equal((await days(CLEO)).length, 3, 'a guest added later lacks what is cancelled')
    const alone = `${run}_20270305T160000Z`
    await patch(ANA, alone, { summary: 'Last', attendees: [{ email: ANA }] })
    assert.equal((await days(BEN)).length, 2)
    await patch(ANA, run, { summary: 'Every day' })
    assert.equal((await get(BEN, `${run}_20270302T160000Z`)).summary, 'Every day')
    // The instances calls: bounds, and an event that is no series.
    const bounds = '?timeMin=2027-03-03T00:00:00Z&timeMax=2027-03-04T00:00:00Z'
    assert.deepEqual(
      (await days(ANA, bounds)).map(([day]) => day),
      ['20270303'],
    )
    const none = await as(ANA, 'GET', `${mine}/nosuchevent12345/instances`)
    assert.deepEqual([none.status, none.body.items], [200, []])
    const one = await make({ summary: 'One', ...at(16) })
    const only = await as(ANA, 'GET', `${mine}/${one}/instances`)
    assert.deepEqual(field(only.body.items, 'id'), [one])

    // Mail goes out where a write asks for it, to the people it is about.
    for (const who of [ANA, BEN, CLEO]) assert.deepEqual(await mail(who), [])
    const sent = await make(
      {
        summary: 'Plan',
        description: 'Bring notes',
        location: 'Hall',
        ...at(16),
        ...guests(ANA, BEN),
      },
      ALL,
    )
    assert.deepEqual(await mail(ANA), [])
    const [invitation, ...more] = await mail(BEN)
    assert.deepEqual(more, [])
    const long = 'Plan @ Tue Mar 2 11pm - Wed Mar 3, 2027 12am (GMT+7)'
    assert.deepEqual(
      ['From', 'Reply-To', 'Sender', 'To', 'Subject'].map((name) =>
        head(invitation ?? {}, name.toLowerCase()),
      ),
      [
        `Ana Ruiz <${ANA}>`,
        `Ana Ruiz <${ANA}>`,
        'Google Calendar <calendar-notification@google.com>',
        BEN,
        `Invitation: ${long} (${BEN})`,
      ],
    )
    assert.deepEqual(invitation?.labelIds, ['INBOX', 'UNREAD', 'CATEGORY_PERSONAL'])
    const parts = arr(obj(invitation?.payload).parts).map(obj)
    assert.deepEqual(field(parts, 'filename'), ['', 'invite.ics'])
    const text = Buffer.from(String(obj(parts[0]?.body).data), 'base64url').toString()
    for (const word of ['Plan', 'Hall', 'Bring notes', ANA, BEN])
      assert.ok(text.includes(word), word)
    const said = async (who: string, message: Obj | undefined, lines: string[]): Promise<void> => {
      const part = obj(arr(obj(message?.payload).parts)[1])
      const attachment = String(obj(part.body).attachmentId)
      const file = `/gmail/v1/users/me/messages/${String(message?.id)}/attachments/${attachment}`
      const { data } = (await as(who, 'GET', file)).body
      const ics = Buffer.from(String(data), 'base64url').toString()
      for (const line of lines) assert.ok(ics.split('\r\n').includes(line), `${line} in ${ics}`)
    }
    await said(BEN, invitation, [
      'METHOD:REQUEST',
      `UID:${sent}@google.com`,
      'DTSTART:20270302T160000Z',
      'SUMMARY:Plan',
      `ORGANIZER;CN=Ana Ruiz:mailto:${ANA}`,
    ])

    await patch(BEN, sent, answer('accepted', 'yes'), ALL)
    // It is in the zone of who answers.
    const [accepted, ...rest] = await mail(ANA)
    assert.deepEqual(rest, [])
    assert.equal(head(accepted ?? {}, 'subject'), `Accepted: ${long} (${ANA})`)
    const noted = Buffer.from(
      String(obj(obj(arr(obj(accepted?.payload).parts)[0]).body).data),
      'base64url',
    ).toString()
    assert.ok(noted.includes('Ben Low has accepted this invitation with a note: "yes"\n'), noted)
    await said(ANA, accepted, ['METHOD:REPLY', `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${BEN}`])
    await patch(BEN, sent, { colorId: '2' }, ALL)
    assert.deepEqual(await mail(ANA), [], 'only an answer is told')
    await patch(ANA, sent, at(18, 3), '?sendNotifications=true')
    const again = 'Plan @ Thu Mar 4, 2027 1am - 2am (GMT+7)'
    assert.deepEqual(await subjects(BEN), [`Updated invitation: ${again} (${BEN})`])
    for (const query of [
      '',
      '?sendUpdates=none&sendNotifications=true',
      '?sendUpdates=externalOnly',
    ])
      await patch(ANA, sent, { location: `Hall${query}` }, query)
    assert.deepEqual(await mail(BEN), [])
    const extraGuest = { email: CLEO, optional: true }
    await patch(ANA, sent, { attendees: [{ email: ANA }, { email: BEN }, extraGuest] }, ALL)
    const third = 'Plan @ Wed Mar 3, 2027 6pm - 7pm (UTC)'
    const [optional] = await mail(CLEO)
    assert.deepEqual(
      ['Subject', 'Cc', 'To'].map((name) => head(optional ?? {}, name.toLowerCase())),
      [`Invitation: ${third} (${CLEO})`, CLEO, undefined],
    )
    await patch(ANA, sent, guests(ANA, BEN), ALL)
    assert.deepEqual(await subjects(CLEO), [`Canceled event: ${third} (${CLEO})`])
    await mail(BEN)
    await drop(BEN, sent, ALL)
    assert.deepEqual(await subjects(ANA), [`Declined: ${again} (${ANA})`])
    const day = { start: { date: '2027-03-02' }, end: { date: '2027-03-04' } }
    const weekly = 'RRULE:FREQ=WEEKLY;COUNT=2'
    const series = { description: 'Sun, sea', recurrence: [weekly], ...guests(BEN) }
    const whole = await make({ summary: 'Trip', ...day, ...series }, ALL)
    await drop(ANA, whole, ALL)
    await patch(ANA, whole, { location: 'Pier' }, ALL)
    const trip = `Trip @ Tue Mar 2 - Wed Mar 3, 2027 (${BEN})`
    const [canceled, invited, ...surplus] = await mail(BEN)
    assert.deepEqual(
      [head(canceled ?? {}, 'subject'), head(invited ?? {}, 'subject'), surplus],
      [`Canceled event: ${trip}`, `Invitation: ${trip}`, []],
    )
    await said(BEN, canceled, [
      'METHOD:CANCEL',
      'DTSTART;VALUE=DATE:20270302',
      'DTEND;VALUE=DATE:20270304',
      weekly,
      `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${BEN}`,
      'DESCRIPTION:Sun\\, sea',
      'SEQUENCE:1',
      'STATUS:CANCELLED',
    ])
    for (const who of [ANA, BEN, CLEO]) {
      const own = await as(who, 'GET', '/gmail/v1/users/me/messages?labelIds=SENT')
      assert.deepEqual(own.body.messages ?? [], [], 'Calendar sends it, not they')
    }

    // An event on a calendar somebody made names that calendar as its organizer.
    const team = String((await as(ANA, 'POST', CALENDARS, { summary: 'Team' })).body.id)
    const teams = `${CALENDARS}/${team}/events`
    const shared = await make({ summary: 'Offsite', ...at(16), ...guests(BEN) }, '', teams)
    assert.deepEqual((await get(BEN, shared)).organizer, { email: team, displayName: 'Team' })
    assert.deepEqual((await get(BEN, shared)).creator, { email: ANA })
    await patch(BEN, shared, answer('tentative'), ALL)
    const offsite = long.replace('Plan', 'Offsite')
    assert.deepEqual(await subjects(ANA), [`Tentatively Accepted: ${offsite} (${ANA})`])
    assert.deepEqual(answers(await get(ANA, shared, teams)), ['tentative'])

    // Moving an event to another calendar.
    const move = (who: string, one: string, from: string, query: string): Promise<Answer> =>
      as(who, 'POST', `${from}/${one}/move${query}`)
    const there = `?destination=${ANA}`
    const old = (await move(ANA, shared, teams, there)).body
    assert.deepEqual(
      [old.status, old.summary, old.organizer],
      ['cancelled', 'Offsite', { email: ANA }],
    )
    const place = await get(ANA, shared, teams)
    assert.deepEqual([place.status, place.summary], ['cancelled', undefined])
    const now = await get(ANA, shared)
    assert.deepEqual([now.status, now.organizer], ['confirmed', { email: ANA, self: true }])
    assert.deepEqual((await get(BEN, shared)).organizer, { email: ANA })
    assert.equal((await move(ANA, shared, mine, there)).body.status, 'confirmed')
    assert.deepEqual(why(await move(ANA, shared, mine, '')), [
      400,
      'required',
      'Required parameter: destination',
    ])
    assert.deepEqual(why(await move(ANA, shared, mine, '?destination=nobody@acme.test')), NOT_FOUND)
    assert.deepEqual(why(await move(BEN, shared, mine, `?destination=${team}`)), NOT_FOUND)
    const reader = { role: 'reader', scope: { type: 'user', value: ANA } }
    await as(CLEO, 'POST', `${CALENDARS}/primary/acl`, reader)
    const cleo = `?destination=${CLEO}`
    assert.deepEqual(why(await move(ANA, shared, mine, cleo)), needs('writer'))
    const bens = String((await as(BEN, 'POST', CALENDARS, { summary: 'Ben' })).body.id)
    assert.equal((await move(BEN, shared, mine, `?destination=${bens}`)).status, 400)
    const single = await move(ANA, `${run}_20270302T160000Z`, mine, `?destination=${team}`)
    assert.equal(single.status, 400)

    // Live, an organizer on the guest list keeps a copy when the event moves.
    const peer = String((await as(ANA, 'POST', CALENDARS, { summary: 'Peer' })).body.id)
    const peers = `${CALENDARS}/${peer}/events`
    const attending = { attendees: [{ email: team, responseStatus: 'accepted' }] }
    const meeting = await make({ summary: 'Meet', ...at(12), ...attending }, '', teams)
    const sentToPeer = await move(ANA, meeting, teams, `?destination=${peer}&sendUpdates=none`)
    assert.equal(sentToPeer.status, 200)
    for (const copy of [
      sentToPeer.body,
      await get(ANA, meeting, teams),
      await get(ANA, meeting, peers),
    ]) {
      assert.deepEqual(
        [copy.status, obj(copy.organizer).email, answers(copy)],
        ['confirmed', peer, ['accepted']],
      )
    }
    await patch(ANA, meeting, { location: 'Pier' }, '', peers)
    assert.equal((await get(ANA, meeting, teams)).location, 'Pier')

    // An event of one's own that has the id of an invitation is not that one, and a time that
    // names no zone is in the organizer's.
    const plain = {
      start: { dateTime: '2027-03-08T16:00:00Z' },
      end: { dateTime: '2027-03-08T17:00:00Z' },
    }
    await make({ id: 'sameid1', summary: 'Mine', ...plain }, '', mine, CLEO)
    await make({ id: 'sameid1', summary: 'Ours', ...plain, ...guests(BEN, CLEO) })
    const { summary, organizer } = await get(CLEO, 'sameid1')
    assert.deepEqual([summary, organizer], ['Mine', { email: CLEO, self: true }])
    assert.deepEqual((await get(BEN, 'sameid1')).start, {
      dateTime: '2027-03-08T23:00:00+07:00',
      timeZone: 'UTC',
    })

    // Elsewhere than on their own calendar, a time that names no zone is in the writer's.
    const letIn = { role: 'writer', scope: { type: 'user', value: BEN } }
    await as(ANA, 'POST', `${CALENDARS}/${team}/acl`, letIn)
    const bys = await make({ summary: 'By Ben', ...plain }, '', teams, BEN)
    assert.equal(obj((await get(ANA, bys, teams)).start).timeZone, 'Asia/Ho_Chi_Minh')

    // An event from another calendar program.
    const load = (body: Obj, to = teams): Promise<Answer> => as(ANA, 'POST', `${to}/import`, body)
    const outside = { iCalUID: 'simfix-2@example.com', ...at(16), summary: 'imp' }
    const first = (await load({ ...outside, ...guests(BEN) })).body
    assert.equal(first.id, '_edkmqpj9f0mj4g35f1gmqs3cckn66rrd')
    assert.equal((await as(BEN, 'GET', `${mine}/${String(first.id)}`)).status, 404)
    const second = (await load({ ...outside, summary: 'imp2', sequence: 3 })).body
    assert.deepEqual(
      [second.id, second.summary, second.sequence, second.attendees],
      [first.id, 'imp2', 3, undefined],
    )
    const named = { ...outside, iCalUID: 'y@example.com' }
    const byS = (await load({ ...named, organizer: { email: team, displayName: 'S' } })).body
    assert.deepEqual(byS.organizer, { email: team, displayName: 'S', self: true })
    const asGuest = { ...named, iCalUID: 'z@example.com', organizer: { email: OUTSIDER } }
    assert.deepEqual((await load({ ...asGuest, ...guests(team) })).body.attendees, [
      { email: team, displayName: 'Team', self: true, responseStatus: 'needsAction' },
    ])
    const { iCalUID: _, ...nameless } = outside
    assert.deepEqual(why(await load(nameless)), [400, 'required', 'Missing iCalUID.'])
    const abroad = {
      ...outside,
      iCalUID: 'x@example.com',
      organizer: { email: 'someone@example.com' },
    }
    assert.deepEqual(why(await load(abroad)), [
      400,
      'participantIsNeitherOrganizerNorAttendee',
      'The owner of the calendar must either be the organizer or an attendee of an event that is imported.',
    ])
    const theirsNow = (await load({ ...abroad, ...guests(ANA) }, mine)).body
    assert.deepEqual(theirsNow.organizer, { email: 'someone@example.com' })
    const claimed = await make({ ...at(16), organizer: { email: BEN } })
    assert.deepEqual((await get(ANA, claimed)).organizer, { email: ANA, self: true })

    // A world may seed the copies itself, under ids of their own, or leave them out.
    const seeded = {
      status: 'confirmed',
      startDateTime: '2027-03-05T10:00:00Z',
      endDateTime: '2027-03-05T11:00:00Z',
      created: '2026-01-01T00:00:00Z',
      updated: '2026-01-01T00:00:00Z',
      attendees: JSON.stringify([{ email: BEN }, { email: CLEO }]),
    }
    const uid = { iCalUID: 'seeded@acme.test' }
    await add({
      events: [
        {
          ...seeded,
          id: 'seedana1',
          calendarId: ANA,
          summary: 'Board',
          details: JSON.stringify(uid),
        },
        {
          ...seeded,
          id: 'seedben1',
          calendarId: BEN,
          summary: 'Board',
          details: JSON.stringify({ ...uid, organizer: { email: ANA } }),
        },
      ],
    })
    await patch(ANA, 'seedana1', { summary: 'Board 2' })
    assert.equal((await get(BEN, 'seedben1')).summary, 'Board 2')
    assert.equal((await as(BEN, 'GET', `${mine}/seedana1`)).status, 404)
    await patch(BEN, 'seedben1', answer('accepted'))
    assert.deepEqual(answers(await get(ANA, 'seedana1')), ['accepted', 'needsAction'])
    const cleos = `${mine}?iCalUID=seeded@acme.test`
    assert.deepEqual((await as(CLEO, 'GET', cleos)).body.items, [], 'a write to it makes no copy')

    // Time somebody declined is free.
    const asked = {
      timeMin: '2027-03-02T00:00:00Z',
      timeMax: '2027-03-03T00:00:00Z',
      items: [{ id: CLEO }],
    }
    const free = async (): Promise<number> => {
      const { calendars } = (await as(CLEO, 'POST', '/calendar/v3/freeBusy', asked)).body
      return arr(obj(obj(calendars)[CLEO]).busy).length
    }
    assert.equal(await free(), 1)
    await patch(CLEO, run, { attendees: [{ email: CLEO, responseStatus: 'declined' }] })
    assert.equal(await free(), 0)
    process.stdout.write('gws invitations passed\n')
  } finally {
    await home.close()
  }
}

// A repeating event with many guests writes more rows than one call takes arguments.
async function testManyGuests(): Promise<void> {
  const { home, as, add } = await sharedCalendars()
  try {
    const attendees = Array.from({ length: 200 }, (_, n) => ({ email: `p${String(n)}@acme.test` }))
    await add({ gmailUsers: attendees })
    const at = (hour: number): Obj => ({
      dateTime: `2027-03-02T${String(hour)}:00:00`,
      timeZone: 'America/Chicago',
    })
    const daily = { start: at(10), end: at(11), recurrence: ['RRULE:FREQ=DAILY'], attendees }
    const events = `${CALENDARS}/primary/events`
    // The first write saves everything, the next ones what changed.
    await as(BEN, 'POST', events, { start: at(10), end: at(11) })
    const made = await as(ANA, 'POST', events, daily)
    assert.equal(made.status, 200, JSON.stringify(made.body))
    const file = await as(ANA, 'POST', '/drive/v3/files', { name: 'after.txt' })
    assert.equal(file.status, 200, JSON.stringify(file.body))
    // Loaded again, it is all written anew with the next write.
    await add({ gmailUsers: [{ email: 'late@acme.test' }] })
    const next = await as(BEN, 'POST', events, { start: at(10), end: at(11) })
    assert.equal(next.status, 200, JSON.stringify(next.body))

    // A new mail writes the headers of every mail anew, here as many as those of 16,000.
    const long = { id: 'long', threadId: 'long', internalDate: 1, bodyText: '', mailbox: ANA }
    const messageHeaders = Array.from({ length: 130_000 }, (_, seq) => ({
      messageId: 'long',
      name: 'Received',
      value: 'x',
      seq,
    }))
    await add({ messages: [long], messageHeaders })
    const asked = { start: at(12), end: at(13), attendees: [{ email: ANA }] }
    for (const query of ['', '?sendUpdates=all']) {
      const mailed = await as(BEN, 'POST', `${events}${query}`, asked)
      assert.equal(mailed.status, 200, JSON.stringify(mailed.body))
    }
    process.stdout.write('gws many guests passed\n')
  } finally {
    await home.close()
  }
}

// Two people's events may have one id, and so one default iCalUID: each stays its own.
async function testSharedIds(): Promise<void> {
  const { home, as, add } = await sharedCalendars()
  const { mine, get, make, patch, drop, last } = eventCalls(as)
  const held = async (who: string): Promise<Obj[]> =>
    arr((await as(who, 'GET', mine)).body.items).map(obj)
  const titles = async (who: string): Promise<JsonValue[]> =>
    (await held(who)).map((ev) => `${String(ev.summary)} by ${String(obj(ev.organizer).email)}`)
  try {
    const daily = { recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] }
    const invite = (id: string, summary: string): Obj => ({
      id,
      summary,
      ...at(10),
      ...daily,
      ...guests(BEN),
    })
    await make(invite('shared1', 'Ana'), '', mine, ANA)
    await make(invite('shared1', 'Cleo'), '', mine, CLEO)
    // Live, a guest whose calendar has an event of that id gets no copy of another.
    assert.deepEqual(await titles(BEN), [`Ana by ${ANA}`])
    await patch(CLEO, 'shared1_20270303T100000Z', { summary: 'Cleo late' })
    assert.equal((await get(BEN, 'shared1_20270303T100000Z')).summary, 'Ana')
    await patch(BEN, 'shared1', answer('accepted'))
    assert.deepEqual(answers(await get(CLEO, 'shared1')), ['needsAction'])
    assert.deepEqual(answers(await get(ANA, 'shared1')), ['accepted'])
    await drop(CLEO, 'shared1')
    assert.deepEqual(await titles(BEN), [`Ana by ${ANA}`])
    await make({ id: 'shared2', summary: 'Own', ...at(12) }, '', mine, BEN)
    await make({ id: 'shared2', summary: 'Asked', ...at(12), ...guests(BEN) })
    assert.deepEqual((await titles(BEN)).sort(), [`Ana by ${ANA}`, `Own by ${BEN}`])

    // Asked by one day of a series, its instances are all of them (live).
    const days = (await as(ANA, 'GET', `${mine}/shared1_20270303T100000Z/instances`)).body.items
    const each3 = ['02', '03', '04'].map((day) => `shared1_202703${day}T100000Z`)
    assert.deepEqual(field(days, 'id'), each3)

    // An event moved over another one takes its place (live), and comes back over what it left.
    await add({ calendars: [{ id: 'team-cal', summary: 'Crew', timeZone: 'UTC', owner: ANA }] })
    const crew = `${CALENDARS}/team-cal/events`
    await make({ id: 'shared2', summary: 'Crew', ...at(14) }, '', crew)
    const move = async (from: string, id: string, to: string): Promise<Answer> =>
      as(ANA, 'POST', `${from}/${id}/move?destination=${to}`)
    assert.equal((await move(mine, 'shared2', 'team-cal')).status, 200)
    assert.equal((await get(ANA, 'shared2', crew)).summary, 'Asked')
    assert.equal((await get(ANA, 'shared2')).status, 'cancelled')
    await patch(ANA, 'shared1_20270304T100000Z', { summary: 'Ana late' })
    assert.equal((await move(mine, 'shared1', 'team-cal')).status, 200)
    assert.ok((await titles(BEN)).includes('Ana by team-cal'))
    assert.equal((await get(BEN, 'shared1_20270304T100000Z')).summary, 'Ana late')
    assert.equal((await move(crew, 'shared1', 'primary')).status, 200)
    assert.ok((await titles(BEN)).includes(`Ana by ${ANA}`))
    assert.equal((await get(BEN, 'shared1_20270304T100000Z')).summary, 'Ana late')

    // One taken off before a move and asked again after it has their color back, not their title.
    const roving = await make({ summary: 'Roving', ...at(15), ...guests(BEN) })
    await patch(BEN, roving, { summary: 'My roving', colorId: '5' })
    await patch(ANA, roving, guests())
    assert.equal((await move(mine, roving, 'team-cal')).status, 200)
    await patch(ANA, roving, guests(BEN), '', crew)
    const back = await get(BEN, roving)
    assert.deepEqual([back.summary, back.colorId, back.status], ['Roving', '5', 'confirmed'])

    // An organizer who takes themselves off their own list keeps the event.
    const hosted = await make({ summary: 'Hosted', ...at(20), ...guests(ANA, BEN) })
    await patch(ANA, hosted, guests(BEN))
    const kept = await get(ANA, hosted)
    assert.deepEqual([kept.summary, kept.status], ['Hosted', 'confirmed'])

    // An event moved onto a guest's calendar takes the place of their copy, which a sync tells.
    const bens = `${CALENDARS}/${BEN}/events`
    const rule = { role: 'writer', scope: { type: 'user', value: ANA } }
    await as(BEN, 'POST', `${CALENDARS}/primary/acl`, rule)
    const handing = await make({ summary: 'Handed', ...at(21), ...guests(BEN) })
    const token = String((await as(BEN, 'GET', bens)).body.nextSyncToken)
    assert.equal((await move(mine, handing, BEN)).status, 200)
    const handed = arr((await as(BEN, 'GET', `${bens}?syncToken=${token}`)).body.items).map(obj)
    assert.deepEqual(
      handed.map((ev) => [ev.id, ev.status]),
      [[handing, 'confirmed']],
    )

    // So it does of a loaded copy with an id of its own, and of a whole series with its id.
    const times = { startDateTime: '2027-03-02T10:00:00Z', endDateTime: '2027-03-02T11:00:00Z' }
    const stamps = { created: '2026-01-01T00:00:00Z', updated: '2026-01-01T00:00:00Z' }
    const loaded = (id: string, calendarId: string, organizer?: string): JsonValue => ({
      ...times,
      ...stamps,
      id,
      calendarId,
      status: 'confirmed',
      summary: 'Loaded',
      attendees: JSON.stringify([{ email: BEN }]),
      details: JSON.stringify({
        iCalUID: 'loaded@acme.test',
        ...(organizer === undefined ? {} : { organizer: { email: organizer } }),
      }),
    })
    await add({ events: [loaded('loadedana1', ANA), loaded('loadedben1', BEN, ANA)] })
    assert.equal((await move(mine, 'loadedana1', BEN)).status, 200)
    const held = arr((await as(BEN, 'GET', `${bens}?iCalUID=loaded@acme.test`)).body.items)
    assert.deepEqual(field(held, 'id'), ['loadedana1'])
    await make({ id: 'shared9', summary: 'Old', ...at(10), ...daily }, '', crew)
    await patch(ANA, 'shared9_20270303T100000Z', { summary: 'Older' }, '', crew)
    await make({ id: 'shared9', summary: 'New', ...at(12) })
    assert.equal((await move(mine, 'shared9', 'team-cal')).status, 200)
    const there = arr((await as(ANA, 'GET', `${crew}?singleEvents=true`)).body.items).map(obj)
    const nine = there.filter((ev) => String(ev.id).startsWith('shared9'))
    assert.deepEqual(field(nine, 'summary'), ['New'])

    // An answer is told to whose event it is, not to another's with its id.
    await make({ id: 'shared8', summary: 'Anas', ...at(10), ...guests(BEN) })
    assert.equal((await as(ANA, 'POST', `${CALENDARS}/primary/clear`)).status, 204)
    await make({ id: 'shared8', summary: 'Cleos', ...at(10), ...guests(ANA, BEN) }, '', mine, CLEO)
    await patch(BEN, 'shared8', answer('accepted'))
    for (const who of [ANA, CLEO]) {
      assert.deepEqual(answers(await get(who, 'shared8')), ['needsAction', 'needsAction'], who)
    }

    // So does a sync of single events, of each day of a series and of nothing else.
    const daily3 = await make({ summary: 'Daily', ...at(10), ...daily, ...guests(BEN) })
    await patch(BEN, daily3, at(14))
    const single = `${bens}?singleEvents=true`
    const synced = async (id: string, token: string): Promise<JsonValue[][]> =>
      arr((await as(BEN, 'GET', `${single}&syncToken=${token}`)).body.items)
        .map(obj)
        .filter((ev) => String(ev.id).startsWith(id))
        .map((ev) => [ev.id ?? null, ev.status ?? null])
        .sort()
    const [one, two, three] = ['20270302', '20270303', '20270304'].map((d) => `${daily3}_${d}T`)
    const since = String((await as(BEN, 'GET', single)).body.nextSyncToken)
    assert.equal((await move(mine, daily3, BEN)).status, 200)
    assert.deepEqual(await synced(daily3, since), [
      [`${one}100000Z`, 'confirmed'],
      [`${one}140000Z`, 'cancelled'],
      [`${two}100000Z`, 'confirmed'],
      [`${two}140000Z`, 'cancelled'],
      [`${three}100000Z`, 'confirmed'],
      [`${three}140000Z`, 'cancelled'],
    ])
    // Nor of the series where its guest had changed every day of it.
    const twice = { recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] }
    const each = await make({ summary: 'Twice', ...at(10), ...twice, ...guests(BEN) })
    const both2 = ['20270302', '20270303'].map((d) => `${each}_${d}T100000Z`)
    for (const id of both2) await patch(BEN, id, { colorId: '5' })
    const then = String((await as(BEN, 'GET', single)).body.nextSyncToken)
    assert.equal((await move(mine, each, BEN)).status, 200)
    assert.deepEqual(
      await synced(each, then),
      both2.map((id) => [id, 'confirmed']),
    )

    // A guest who may not see the others sees themselves alone, in the mail too, and finds none.
    const closed = {
      summary: 'Closed',
      guestsCanSeeOtherGuests: false,
      source: { url: 'https://x.test' },
    }
    const hush = await make({ ...at(18), ...closed, ...guests(BEN, CLEO) }, '?sendUpdates=all')
    assert.equal(arr((await get(ANA, hush)).attendees).length, 2)
    const seen = await get(BEN, hush)
    const people = arr(seen.attendees).map((guest) => obj(guest).email)
    assert.deepEqual([people, seen.attendeesOmitted, seen.source], [[BEN], undefined, undefined])
    const found = async (who: string): Promise<number> =>
      arr((await as(who, 'GET', `${mine}?q=cleo&iCalUID=${hush}@google.com`)).body.items).length
    assert.deepEqual([await found(ANA), await found(BEN)], [1, 0])
    // It stays so whatever they write on their copy.
    const wide = { guestsCanSeeOtherGuests: true, guestsCanModify: true }
    assert.equal((await as(BEN, 'PATCH', `${mine}/${hush}`, wide)).status, 403)
    const whole = { ...at(18), ...answer('needsAction') }
    assert.equal((await as(BEN, 'PUT', `${mine}/${hush}`, whole)).status, 200)
    const still = arr((await get(BEN, hush)).attendees).map((guest) => obj(guest).email)
    assert.deepEqual([still, await found(BEN)], [[BEN], 0])
    const { text, ics } = await last(BEN)
    for (const part of [text, ics.join('\n')]) assert.ok(part.includes(BEN) && !part.includes(CLEO))
    await patch(BEN, hush, answer('accepted'))
    assert.deepEqual(answers(await get(ANA, hush)), ['accepted', 'needsAction'])
    // Nor do they once taken off.
    await patch(ANA, hush, guests(CLEO))
    assert.equal((await get(BEN, hush)).attendees, undefined)
    process.stdout.write('gws shared event ids passed\n')
  } finally {
    await home.close()
  }
}

// A move or an import writes over a private event no more than an edit does, a guest's own event
// outlives one of its id, and the instances of a series are its own.
async function testCalendarClashes(): Promise<void> {
  const { home, as, add } = await sharedCalendars()
  const { mine, get, make, patch } = eventCalls(as)
  try {
    const rule = { role: 'writerWithoutPrivateAccess', scope: { type: 'user', value: ANA } }
    await as(BEN, 'POST', `${CALENDARS}/primary/acl`, rule)
    const bens = `${CALENDARS}/${BEN}/events`
    const secret = { summary: 'Secret', visibility: 'private', ...at(10) }
    for (const who of [ANA, BEN])
      await make({ id: 'same1', ...secret, summary: who }, '', mine, who)
    const uid = { iCalUID: 'secret@ext' }
    const own = await make({ ...uid, ...secret }, '', mine, BEN)
    for (const [path, body] of [
      [`${mine}/same1/move?destination=${BEN}`],
      [`${bens}/import`, { ...uid, ...at(12), summary: 'Taken' }],
    ] as [string, JsonValue?][]) {
      assert.deepEqual(why(await as(ANA, 'POST', path, body)), needs('writer'), path)
    }
    assert.deepEqual(
      [(await get(BEN, 'same1')).summary, (await get(BEN, own)).summary],
      [BEN, 'Secret'],
    )
    assert.equal((await get(ANA, 'same1')).status, 'confirmed')

    // A loaded instance that does not say which one it is.
    const row = {
      id: 'clash1',
      status: 'confirmed',
      startDateTime: '2027-03-02T10:00:00Z',
      endDateTime: '2027-03-02T11:00:00Z',
      created: '2026-01-01T00:00:00Z',
      updated: '2026-01-01T00:00:00Z',
    }
    const details = JSON.stringify({ recurringEventId: 'weekly1' })
    await add({
      events: [
        { ...row, calendarId: ANA, summary: 'Weekly', details },
        { ...row, calendarId: BEN, summary: 'Dentist', created: '2026-01-02T00:00:00Z' },
      ],
    })
    await patch(ANA, 'clash1', guests(BEN))
    const dentist = await get(BEN, 'clash1')
    assert.deepEqual([dentist.summary, dentist.attendees], ['Dentist', undefined])

    // Nor does a copy under another id hide what a move writes over, or an import's id whose it is.
    const theirs = JSON.stringify({ iCalUID: 'moves@ext', organizer: { email: ANA } })
    const [mineToo, hidden] = [
      { iCalUID: 'moves@ext' },
      { iCalUID: 'x@ext', visibility: 'private' },
    ]
    await add({
      events: [
        { ...row, id: 'moves1', calendarId: ANA, details: JSON.stringify(mineToo) },
        { ...row, id: 'copy1', calendarId: BEN, details: theirs },
        { ...row, id: 'moves1', calendarId: BEN, summary: 'Own', details: JSON.stringify(hidden) },
      ],
    })
    const moved = await as(ANA, 'POST', `${mine}/moves1/move?destination=${BEN}`)
    assert.deepEqual(why(moved), needs('writer'))
    assert.deepEqual(
      [(await get(BEN, 'moves1')).summary, (await get(BEN, 'copy1')).status],
      ['Own', 'confirmed'],
    )
    // Where it may, the copy and the event with its id both go.
    await as(BEN, 'PATCH', `${mine}/moves1`, { visibility: 'default' })
    assert.equal((await as(ANA, 'POST', `${mine}/moves1/move?destination=${BEN}`)).status, 200)
    const ofIt = arr((await as(BEN, 'GET', `${mine}?iCalUID=moves@ext`)).body.items).map(obj)
    assert.deepEqual(field(ofIt, 'id'), ['moves1'])
    // So for the days of a series, by the ids they are written with and those left of what was there.
    const ofSeries = (id: string, more: Obj = {}): string =>
      JSON.stringify({ iCalUID: `${id}@ext`, ...more })
    const rule2 = { recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] }
    const slot2 = { dateTime: '2027-03-03T10:00:00Z' }
    const aDay = { recurringEventId: 'run1', originalStartTime: slot2 }
    await add({
      events: [
        { ...row, id: 'run1', calendarId: ANA, details: ofSeries('run', rule2) },
        { ...row, id: 'day1', calendarId: ANA, details: ofSeries('run', aDay) },
        {
          ...row,
          id: 'copy2',
          calendarId: BEN,
          details: ofSeries('run', { organizer: { email: ANA } }),
        },
        { ...row, id: 'run1', calendarId: BEN, details: ofSeries('old', rule2) },
        { ...row, id: 'run1_20270302T100000Z', calendarId: BEN, summary: 'Stale' },
        { ...row, id: 'day1', calendarId: BEN, summary: 'Own', details: JSON.stringify(hidden) },
      ],
    })
    const run = `${mine}/run1/move?destination=${BEN}`
    assert.deepEqual(why(await as(ANA, 'POST', run)), needs('writer'))
    assert.equal((await get(BEN, 'day1')).summary, 'Own')
    await as(BEN, 'PATCH', `${mine}/day1`, { visibility: 'default' })
    assert.equal((await as(ANA, 'POST', run)).status, 200)
    const days = arr((await as(BEN, 'GET', `${mine}/run1/instances`)).body.items).map(obj)
    assert.deepEqual(
      days.map((one) => [
        one.id,
        one.summary,
        ...[one.originalStartTime, one.start].map((time) => Date.parse(String(obj(time).dateTime))),
      ]),
      [
        ['run1_20270302T100000Z', undefined, Date.UTC(2027, 2, 2, 10), Date.UTC(2027, 2, 2, 10)],
        ['day1', undefined, Date.UTC(2027, 2, 3, 10), Date.UTC(2027, 2, 2, 10)],
      ],
    )

    // Nor does a move take a private day of a series to where its mover may read it.
    const open = 'open1'
    const shut = { recurringEventId: open, originalStartTime: slot2, visibility: 'private' }
    await add({
      events: [
        { ...row, id: open, calendarId: BEN, details: ofSeries('open', rule2) },
        { ...row, id: 'shut1', calendarId: BEN, details: ofSeries('open', shut) },
      ],
    })
    assert.equal((await as(ANA, 'GET', `${bens}/${open}`)).body.visibility, undefined)
    const taken = await as(ANA, 'POST', `${bens}/${open}/move?destination=${ANA}`)
    assert.deepEqual(why(taken), needs('writer'))
    assert.equal((await as(ANA, 'GET', `${mine}/${open}`)).status, 404)
    assert.equal((await get(BEN, open)).status, 'confirmed')
    // Lone surrogates are written as one character.
    const half = (iCalUID: string, summary: string): Obj => ({ iCalUID, summary, ...at(15) })
    const load = async (body: Obj): Promise<number> =>
      (await as(BEN, 'POST', `${mine}/import`, body)).status
    const loads = [await load(half('\ud800', 'One')), await load(half('\ud801', 'Two'))]
    assert.deepEqual(loads, [200, 409])

    // Their own event of one iCalUID, deleted, is not a copy taken off.
    const both = { ...row, id: 'gone1', details: JSON.stringify({ iCalUID: 'both@ext' }) }
    await add({
      events: [
        { ...both, calendarId: ANA, summary: 'Asked' },
        { ...both, id: 'gone2', calendarId: BEN, summary: 'Gone', status: 'cancelled' },
      ],
    })
    await patch(ANA, 'gone1', guests(BEN))
    const gone = await get(BEN, 'gone2')
    assert.deepEqual([gone.summary, gone.status], ['Gone', 'cancelled'])

    const daily = { recurrence: ['RRULE:FREQ=DAILY;COUNT=2'] }
    const series = await make({ summary: 'Daily', ...at(10), ...daily })
    const token = String((await as(ANA, 'GET', mine)).body.nextSyncToken)
    await make({ summary: 'Other', ...at(14) })
    const { body } = await as(ANA, 'GET', `${mine}/${series}/instances?syncToken=${token}`)
    assert.deepEqual(field(body.items, 'summary'), ['Daily', 'Daily'])

    // A world loaded without its counter still owns its calendar and its events.
    const team = String((await as(ANA, 'POST', CALENDARS, { summary: 'Team' })).body.id)
    const crew = `${CALENDARS}/${team}/events`
    const original = await make({ summary: 'Original', ...at(12) }, '', crew)
    const counter = `${home.endpoint}/_world/rows/counters?kind=calendar`
    assert.deepEqual(await (await fetch(counter, { method: 'DELETE' })).json(), { removed: 1 })
    const fresh = await as(BEN, 'POST', CALENDARS, { summary: 'Fresh' })
    assert.equal(fresh.status, 200)
    assert.notEqual(fresh.body.id, team)
    // An exhausted counter must restart past both occupied ids.
    const exhausted = await fetch(counter, {
      method: 'PATCH',
      body: JSON.stringify({ n: Number.MAX_SAFE_INTEGER }),
    })
    assert.deepEqual(await exhausted.json(), { changed: 1 })
    const wrapped = await as(BEN, 'POST', CALENDARS, { summary: 'Wrapped' })
    assert.equal(wrapped.status, 200)
    assert.notEqual(wrapped.body.id, team)
    assert.notEqual(wrapped.body.id, fresh.body.id)
    assert.deepEqual(await (await fetch(counter)).json(), { rows: [{ kind: 'calendar', n: 3 }] })
    assert.equal((await get(ANA, original, crew)).summary, 'Original')
    assert.equal((await as(BEN, 'GET', crew)).status, 404)

    // A calendar's end is that of its events for their guests, whom nobody mails (live).
    const box = '/gmail/v1/users/me/messages'
    for (const [events, end] of [
      [crew, ['DELETE', `${CALENDARS}/${team}`]],
      [mine, ['POST', `${CALENDARS}/primary/clear`]],
    ] as [string, [string, string]][]) {
      const once = await make({ summary: 'Once', ...at(16), ...guests(BEN) }, '', events)
      const often = await make(
        { summary: 'Often', ...at(17), ...daily, ...guests(BEN) },
        '',
        events,
      )
      const [, second] = arr((await as(BEN, 'GET', `${mine}/${often}/instances`)).body.items)
      const day = String(obj(second).id)
      await patch(ANA, day, { summary: 'Other day' }, '', events)
      await patch(BEN, once, answer('accepted'))
      const mails = (await as(BEN, 'GET', box)).body
      assert.equal((await as(ANA, ...end)).status, 204)
      const [one, all, changed] = [await get(BEN, once), await get(BEN, often), await get(BEN, day)]
      assert.deepEqual(
        [one, all, changed].map((ev) => ev.status),
        ['cancelled', 'cancelled', 'cancelled'],
        end[1],
      )
      assert.deepEqual([one.sequence, all.sequence, answers(one)], [1, 1, ['accepted']])
      assert.deepEqual((await as(BEN, 'GET', box)).body, mails)
      const late = await patch(BEN, once, answer('declined'))
      assert.deepEqual([late.status, answers(late)], ['cancelled', ['declined']])
    }
    process.stdout.write('gws calendar clashes passed\n')
  } finally {
    await home.close()
  }
}

// What Calendar's mail says of a repeating event, an odd title and an answer given for somebody.
async function testInvitationMail(): Promise<void> {
  const { home, as, add } = await sharedCalendars()
  const { get, make, patch, drop, last } = eventCalls(as)
  const ALL = '?sendUpdates=all'
  const box = '/gmail/v1/users/me/messages'
  const mails = async (who: string): Promise<number> =>
    arr((await as(who, 'GET', box)).body.messages ?? []).length
  try {
    // Mondays at 23:00 in Chicago are Tuesdays in UTC.
    const zone = 'America/Chicago'
    const late = {
      start: { dateTime: '2027-03-01T23:00:00', timeZone: zone },
      end: { dateTime: '2027-03-02T00:30:00', timeZone: zone },
      recurrence: ['RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3'],
    }
    const title = 'Late\r\nBcc: x@y.test\r\n\r\nshift'
    const shift = await make({ summary: title, ...late, ...guests(BEN) }, ALL)
    const { subject, ics } = await last(BEN)
    assert.match(subject, /^Invitation: Late Bcc: x@y\.test shift @ Tue Mar 2/)
    for (const line of [
      `DTSTART;TZID=${zone}:20270301T230000`,
      `DTEND;TZID=${zone}:20270302T003000`,
      'RRULE:FREQ=WEEKLY;COUNT=3;BYDAY=MO',
    ])
      assert.ok(ics.includes(line), `${line} in ${ics.join('\n')}`)
    await patch(ANA, `${shift}_20270309T050000Z`, { location: 'Dock' }, ALL)
    const one = (await last(BEN)).ics
    for (const line of [`UID:${shift}@google.com`, 'RECURRENCE-ID:20270309T050000Z'])
      assert.ok(one.includes(line), `${line} in ${one.join('\n')}`)

    // A write that changes nothing for a guest mails nobody.
    const before = await mails(BEN)
    await patch(ANA, shift, {}, ALL)
    await patch(ANA, shift, { reminders: { useDefault: false } }, ALL)
    assert.equal(await mails(BEN), before)

    // A quoted name in the file has no quote of its own.
    const team = { id: 'team-cal', summary: 'Team "A", Oslo', timeZone: 'UTC', owner: ANA }
    await add({ calendars: [team] })
    await make({ summary: 'Named', ...at(19), ...guests(BEN) }, ALL, `${CALENDARS}/team-cal/events`)
    const named = (await last(BEN)).ics.find((line) => line.startsWith('ORGANIZER'))
    assert.equal(named, `ORGANIZER;CN="Team 'A', Oslo":mailto:team-cal`)

    // An id of its own is text there, whatever it holds, and a rule has no line break.
    const broken = { summary: 'Id', iCalUID: 'a;b\r\nX-A:1\rX-B:1', ...at(11) }
    await make({ ...broken, ...guests(BEN) }, ALL)
    const uids = (await last(BEN)).ics.filter((line) => /UID|X-/.test(line))
    assert.deepEqual(uids, ['UID:a\\;b\\nX-A:1\\nX-B:1'])
    const split = { ...at(11), recurrence: ['RRULE;X=a\r\nY:FREQ=DAILY'] }
    assert.equal((await as(ANA, 'POST', `${CALENDARS}/primary/events`, split)).status, 400)

    // A whole day that ends where it starts is in the year it starts in.
    const eve = { start: { date: '2027-01-01' }, end: { date: '2027-01-01' } }
    await make({ summary: 'Eve', ...eve, ...guests(BEN) }, ALL)
    assert.match((await last(BEN)).subject, /Eve @ Fri Jan 1, 2027 \(/)

    // Another zone moves the later days of a series, if not its first.
    const phoenix = (time: Obj): Obj => ({ ...time, timeZone: 'America/Phoenix' })
    const weekly = await make({ summary: 'Weekly', ...late, ...guests(BEN) })
    await patch(BEN, weekly, answer('accepted'))
    const { start: opens, end: closes } = await get(ANA, weekly)
    await patch(ANA, weekly, { start: phoenix(obj(opens)), end: phoenix(obj(closes)) }, ALL)
    assert.match((await last(BEN)).text, /Changed: time/)
    // So they are asked again (live).
    const rezoned = await get(BEN, weekly)
    assert.deepEqual([answers(rezoned), rezoned.sequence], [['needsAction'], 1])

    // Who answers is whose copy it is, whoever wrote it there.
    const rule = { role: 'writer', scope: { type: 'user', value: CLEO } }
    await as(BEN, 'POST', `${CALENDARS}/primary/acl`, rule)
    const plan = await make({ summary: 'Plan', ...at(16), ...guests(BEN) })
    await patch(CLEO, plan, answer('accepted'), ALL, `${CALENDARS}/${BEN}/events`)
    const { text } = await last(ANA)
    assert.ok(text.includes('Ben Low has accepted this invitation'), text)

    // What mail says first, whom it names, and that a color or a reminder is not worth one (live).
    for (const who of [ANA, BEN]) {
      await as(who, 'PATCH', `${CALENDARS}/primary`, { timeZone: 'UTC' })
    }
    const start = async (who: string): Promise<string> => (await last(who)).text.split('\n\n')[0]!
    const lunch = await make({ summary: 'Lunch', ...at(12), ...guests(BEN) }, ALL)
    assert.equal(await start(BEN), 'Lunch\nTue Mar 2, 2027 12pm - 1pm (UTC)')
    const quiet = await mails(BEN)
    const lone = { colorId: '4', transparency: 'transparent', visibility: 'private' }
    await patch(ANA, lunch, { ...lone, ...guests(BEN, CLEO) }, ALL)
    const slot = (hour: number): Obj => ({
      dateTime: `2027-03-02T${String(hour)}:00:00+01:00`,
      timeZone: 'Europe/Oslo',
    })
    await patch(ANA, lunch, { start: slot(13), end: slot(14) }, ALL)
    assert.equal(await mails(BEN), quiet)
    await patch(ANA, lunch, { ...at(13), location: 'Dock', description: 'New', summary: 'L' }, ALL)
    const changed = 'This event has been updated\nChanged: title, time, location, description'
    assert.equal(await start(BEN), changed)
    // A whole day in place of its 24 hours is another time.
    const whole = {
      start: { dateTime: '2027-03-02T00:00:00Z' },
      end: { dateTime: '2027-03-03T00:00:00Z' },
    }
    const span = await make({ summary: 'Span', ...whole, ...guests(BEN) }, ALL)
    const dates = {
      start: { date: '2027-03-02', dateTime: null },
      end: { date: '2027-03-03', dateTime: null },
    }
    await patch(ANA, span, dates, ALL)
    assert.equal(await start(BEN), 'This event has been updated\nChanged: time')
    await as(ANA, 'DELETE', `${CALENDARS}/primary/events/${lunch}${ALL}`)
    assert.equal(await start(BEN), 'This event has been canceled and removed from your calendar.')
    assert.ok(!(await last(BEN)).text.includes('- optional'))
    const maybe = { attendees: [{ email: BEN, optional: true }] }
    await make({ summary: 'Maybe', ...at(11), ...maybe }, ALL, `${CALENDARS}/team-cal/events`)
    const asked = (await last(BEN)).text
    assert.ok(asked.endsWith(`Guests\n${BEN} - optional`) && !asked.includes('Organizer'), asked)

    // The reader's zone, but for a calendar in UTC that of who writes (live).
    await as(BEN, 'PATCH', `${CALENDARS}/primary`, { timeZone: 'Asia/Ho_Chi_Minh' })
    const seven = async (who: string, to: string): Promise<string> => {
      await make({ summary: 'Zone', ...at(10), ...guests(to) }, ALL, undefined, who)
      return (await last(to)).subject
    }
    for (const [who, to] of [
      [ANA, BEN],
      [BEN, ANA],
    ] as const) {
      assert.match(await seven(who, to), /5pm - 6pm \(GMT\+7\)/)
    }

    // A guest who sets their copy to cancelled declines, as one who deletes it does.
    await patch(BEN, plan, { status: 'cancelled' }, ALL)
    assert.deepEqual(answers(await get(ANA, plan)), ['declined'])
    assert.match((await last(ANA)).subject, /^Declined: Plan/)
    // Live, it stays so whatever they send, until a new time asks them again.
    assert.equal((await patch(BEN, plan, { status: 'confirmed' })).status, 'cancelled')
    await patch(ANA, plan, { summary: 'Plan B' })
    // Named again without an answer, they are asked again on both calendars.
    const renamed = await make({ summary: 'Named', ...at(11), ...guests(BEN) })
    await drop(BEN, renamed)
    await patch(ANA, renamed, guests(BEN, CLEO))
    assert.equal((await get(BEN, renamed)).status, 'confirmed')
    // An end alone, or the same time said in another zone, does not ask again.
    await patch(ANA, plan, { end: at(20).end ?? null })
    const oslo = { timeZone: 'Europe/Oslo' }
    await patch(ANA, plan, { start: oslo, end: oslo })
    assert.equal((await get(BEN, plan)).status, 'cancelled')
    await patch(ANA, plan, at(18))
    const again = await get(BEN, plan)
    assert.deepEqual([again.status, answers(again)], ['confirmed', ['needsAction']])

    // Nor for good: an answer brings a copy back, of one day of a series too (live).
    await drop(BEN, plan)
    assert.equal((await patch(BEN, plan, answer('tentative'), ALL)).status, 'confirmed')
    assert.ok((await last(ANA)).ics.includes('STATUS:CONFIRMED'))
    assert.deepEqual(answers(await get(ANA, plan)), ['tentative'])
    const daily = (count: number): Obj => ({
      recurrence: [`RRULE:FREQ=DAILY;COUNT=${String(count)}`],
    })
    const run = await make({ summary: 'Run', ...at(10), ...daily(3), ...guests(BEN) }, ALL)
    const day = (n: number): string => `${run}_2027030${String(n)}T100000Z`
    const second = day(3)
    await drop(BEN, second)
    assert.equal((await patch(BEN, second, answer('accepted'))).status, 'confirmed')
    // More days ask again, with a mail, and a day that had changed is back as it was.
    await patch(ANA, second, { summary: 'Special' })
    await drop(BEN, run)
    await patch(ANA, run, daily(4), ALL)
    assert.equal(await start(BEN), 'This event has been updated\nChanged: time')
    const names = await Promise.all([2, 3, 4, 5].map(async (n) => (await get(BEN, day(n))).summary))
    assert.deepEqual(names, ['Run', 'Special', 'Run', 'Run'])

    // A day with a color of the organizer's alone goes with the guest's series, keeps what is the
    // guest's, and is taken from them as any other.
    const shown = async (series: string): Promise<JsonValue[][]> => {
      const all = `${CALENDARS}/primary/events?singleEvents=true&iCalUID=${series}@google.com`
      return arr((await as(BEN, 'GET', all)).body.items)
        .map(obj)
        .map((ev) => [ev.summary ?? null, ev.location ?? null, ev.colorId ?? null])
    }
    const tinted = await make({ summary: 'Tint', ...at(10), ...daily(3), ...guests(BEN) })
    const tint = `${tinted}_20270304T100000Z`
    await patch(ANA, tint, { colorId: '3' })
    await patch(BEN, tinted, { summary: 'Mine', colorId: '9' })
    await patch(BEN, tinted, answer('accepted'))
    await patch(ANA, tint, { location: 'Dock' })
    const plain = ['Mine', null, '9']
    assert.deepEqual(await shown(tinted), [plain, plain, ['Mine', 'Dock', '9']])
    await patch(ANA, tint, guests())
    assert.deepEqual(await shown(tinted), [plain, plain])
    const tinted2 = await make({ summary: 'Tint', ...at(10), ...daily(3), ...guests(BEN) })
    await patch(ANA, `${tinted2}_20270304T100000Z`, { colorId: '3' })
    await drop(BEN, tinted2)
    assert.deepEqual(await shown(tinted2), [])

    // What is left to one taken off takes no write (live).
    await patch(ANA, plan, guests())
    const off = await as(BEN, 'PATCH', `${CALENDARS}/primary/events/${plan}`, { colorId: '1' })
    assert.deepEqual(why(off), [403, 'forbidden', 'Forbidden'])

    // A guest is asked once, a blank title is none, and a copy is free where the event is (live).
    const twice = { attendees: [{ email: BEN }, { email: BEN.toUpperCase() }] }
    const free = await make({ summary: '', transparency: 'transparent', ...at(11), ...twice })
    const [anas, bens] = [await get(ANA, free), await get(BEN, free)]
    assert.deepEqual([answers(anas), 'summary' in anas], [['needsAction'], false])
    assert.equal(bens.transparency, 'transparent')
    // The organizer's change of it reaches the copy, and the guest's own outlives being taken off.
    const busy = async (): Promise<JsonValue> => (await get(BEN, free)).transparency ?? null
    await patch(ANA, free, { transparency: 'opaque' })
    assert.equal(await busy(), null)
    await patch(BEN, free, { transparency: 'transparent' })
    await patch(ANA, free, { location: 'Dock' })
    await patch(ANA, free, guests())
    await patch(ANA, free, guests(BEN))
    assert.equal(await busy(), 'transparent')
    // Busy where the event is free is theirs as well.
    await patch(ANA, free, { transparency: 'transparent' })
    await patch(BEN, free, { transparency: 'opaque' })
    await patch(ANA, free, guests())
    await patch(ANA, free, guests(BEN))
    assert.equal(await busy(), null)

    // Neither a copy nor one day of a series moves, and what guests may do is the organizer's (live).
    const to = `move?destination=team-cal`
    const move = (who: string, id: string): Promise<Answer> =>
      as(who, 'POST', `${CALENDARS}/primary/events/${id}/${to}`)
    await as(ANA, 'POST', `${CALENDARS}/team-cal/acl`, {
      role: 'writer',
      scope: { type: 'user', value: BEN },
    })
    const cannot = 'Cannot change the organizer of'
    assert.deepEqual(why(await move(BEN, free)), [
      400,
      'cannotChangeOrganizer',
      `${cannot} attendees copy of the event.`,
    ])
    assert.deepEqual(why(await move(ANA, `${shift}_20270316T040000Z`)), [
      400,
      'cannotChangeOrganizerOfInstance',
      `${cannot} an instance.`,
    ])
    const right = { guestsCanModify: true }
    assert.deepEqual(why(await as(BEN, 'PATCH', `${CALENDARS}/primary/events/${free}`, right)), [
      403,
      'forbiddenForNonOrganizer',
      'Shared properties can only be changed by the organizer of the event.',
    ])
    process.stdout.write('gws invitation mail passed\n')
  } finally {
    await home.close()
  }
}

// A value of the wrong kind is made to fit or left out, on a calendar and in a list as on an event.
async function testCalendarKinds(): Promise<void> {
  const { home, as } = await sharedCalendars()
  try {
    const made = await as(ANA, 'POST', CALENDARS, {
      summary: 5,
      description: 'Plans',
      location: 'Oslo',
      timeZone: 'Europe/Oslo',
    })
    const id = String(made.body.id)
    const crew = `${CALENDARS}/${id}`
    const wrong = { summary: {}, description: 7, location: {}, timeZone: {} }
    const kept = (await as(ANA, 'PATCH', crew, wrong)).body
    assert.deepEqual(
      [made.body.summary, kept.summary, kept.description, kept.location, kept.timeZone],
      ['5', '5', '7', 'Oslo', 'Europe/Oslo'],
    )
    const entry = `${CALENDAR_LIST}/${id}`
    const reminders = [{ method: 'popup', minutes: 5 }]
    const set = { colorId: 7, summaryOverride: 5, hidden: 'true', defaultReminders: reminders }
    const first = (await as(ANA, 'PATCH', entry, set)).body
    assert.deepEqual([first.colorId, first.summaryOverride, first.hidden], ['7', '5', true])
    const bad = {
      colorId: {},
      summaryOverride: {},
      hidden: {},
      defaultReminders: 'x',
      notificationSettings: 5,
    }
    const { etag: _, ...still } = (await as(ANA, 'PATCH', entry, bad)).body
    const { etag: __, ...before } = first
    assert.deepEqual(still, before)
    process.stdout.write('gws calendar kinds passed\n')
  } finally {
    await home.close()
  }
}

// What a write leaves as it was, and what sharing a calendar does not let somebody do.
async function testCalendarUpkeep(): Promise<void> {
  const { home, as, add } = await sharedCalendars()
  const { get, make, patch } = eventCalls(as)
  const acl = `${CALENDARS}/primary/acl`
  const share = (role: string, value: string, id = 'primary'): Promise<Answer> =>
    as(ANA, 'POST', `${CALENDARS}/${id}/acl`, { role, scope: { type: 'user', value } })
  try {
    // A reader reads no rule, and a writer changes none and clears nothing.
    await share('reader', CLEO)
    await share('reader', BEN)
    const anas = `${CALENDARS}/${ANA}`
    assert.equal((await as(BEN, 'GET', `${anas}/acl/user:${ANA}`)).status, 403)
    await share('writer', BEN)
    for (const [method, path, body] of [
      ['PATCH', `${anas}/acl/user:${CLEO}`, { role: 'owner' }],
      ['POST', `${anas}/clear`],
    ] as [string, string, JsonValue?][]) {
      assert.deepEqual(why(await as(BEN, method, path, body)), needs('owner'), path)
    }
    assert.equal((await as(BEN, 'GET', `${CALENDAR_LIST}/${ANA}`)).body.primary, undefined)
    for (const scope of [{ type: 'users', value: BEN }, { type: 'user' }]) {
      assert.equal((await as(ANA, 'POST', acl, { role: 'reader', scope })).status, 400)
    }

    // An address is one, a role is said, and a rule stays whose it is (live).
    const named = [400, 'invalid', 'Invalid scope value.']
    for (const value of [undefined, '', 'nope']) {
      const scope = { type: 'user', ...(value === undefined ? {} : { value }) }
      assert.deepEqual(why(await as(ANA, 'POST', acl, { role: 'reader', scope })), named, value)
    }
    const cleos = `${acl}/user:${CLEO}`
    const unsaid = await as(ANA, 'PATCH', cleos, { role: null })
    assert.deepEqual(why(unsaid), [400, 'required', 'Missing role.'])
    const other = await as(ANA, 'PATCH', cleos, { scope: { type: 'user', value: BEN } })
    assert.deepEqual(why(other), [403, 'invalidAclId', 'Provided acl id is invalid.'])
    const same = { role: 'writer', scope: { type: 'user', value: CLEO } }
    assert.equal((await as(ANA, 'PATCH', cleos, same)).body.role, 'writer')

    // A change to one field leaves the others, and a calendar has a name.
    const said = { summary: 'Crew', description: 'd', location: 'Oslo' }
    const id = String((await as(ANA, 'POST', CALENDARS, said)).body.id)
    const crew = `${CALENDARS}/${id}`
    const moved = (await as(ANA, 'PATCH', crew, { timeZone: 'Europe/Oslo' })).body
    assert.deepEqual([moved.summary, moved.description, moved.location], ['Crew', 'd', 'Oslo'])
    for (const summary of ['', null]) {
      const blank = await as(ANA, 'PATCH', crew, { summary })
      assert.deepEqual(why(blank), [400, 'required', 'Missing summary.'])
    }
    const small = await as(ANA, 'PATCH', crew, { timeZone: 'europe/oslo' })
    assert.deepEqual(why(small), [400, 'invalid', 'Invalid Value'])

    // Each person's settings outlive a change of role.
    const entry = `${CALENDAR_LIST}/${id}`
    await share('reader', BEN, id)
    const bad = await as(BEN, 'POST', CALENDAR_LIST, { id, colorId: '99' })
    assert.deepEqual(why(bad), [400, 'invalid', 'Invalid color.'])
    const nothing = await as(BEN, 'POST', CALENDAR_LIST, {})
    assert.deepEqual(why(nothing), [400, 'required', 'Missing resource.'])
    await as(BEN, 'POST', CALENDAR_LIST, { id, summaryOverride: 'mine' })
    const bell = async (method: string): Promise<Answer> =>
      as(BEN, 'PATCH', entry, { defaultReminders: [{ method, minutes: -5 }] })
    assert.deepEqual((await bell('popup')).body.defaultReminders, [{ method: 'popup', minutes: 0 }])
    assert.equal((await bell('fax')).status, 400)
    const set = {
      defaultReminders: [{ method: 'popup', minutes: 5 }],
      notificationSettings: { notifications: [{ type: 'eventCreation', method: 'email' }] },
    }
    await as(BEN, 'PATCH', entry, set)
    await share('writer', BEN, id)
    const listed = (await as(BEN, 'GET', entry)).body
    const { defaultReminders, notificationSettings, summaryOverride } = listed
    assert.deepEqual([{ defaultReminders, notificationSettings }, summaryOverride], [set, 'mine'])

    // The other's copy has a new time of change where it changed, and only there.
    const one = await make({ summary: 'S', ...at(16), ...guests(BEN) })
    const times = async (): Promise<(JsonValue | undefined)[]> => [
      (await get(ANA, one)).updated,
      (await get(BEN, one)).updated,
    ]
    const [made] = await times()
    await patch(BEN, one, { colorId: '2' })
    assert.equal((await times())[0], made)
    await patch(BEN, one, answer('accepted'))
    const [answered, asked] = await times()
    assert.notEqual(answered, made)
    await patch(ANA, one, { location: 'Pier' })
    assert.notEqual((await times())[1], asked)

    // All of it is in the rows, and a rule that came as one is taken back like any other.
    await as(BEN, 'DELETE', entry)
    const loud = { calendarId: BEN, scope: 'user', value: CLEO.toUpperCase(), role: 'writer' }
    await add({ calendarRules: [loud] })
    const again = (await as(ANA, 'GET', crew)).body
    assert.deepEqual([again.description, again.location], ['d', 'Oslo'])
    assert.equal((await as(BEN, 'GET', entry)).status, 404)
    const bens = `${CALENDARS}/${BEN}/events`
    assert.equal((await as(CLEO, 'GET', bens)).status, 200)
    await as(BEN, 'DELETE', `${acl}/user:${CLEO}`)
    assert.equal((await as(CLEO, 'GET', bens)).status, 404)
    process.stdout.write('gws calendar upkeep passed\n')
  } finally {
    await home.close()
  }
}

// What a world loads for a calendar reaches it however its address is written, or is refused.
async function testCalendarRows(): Promise<void> {
  const made = ['x@group.calendar.google.com', 'x@import.calendar.google.com', 'x']
  const own = ['x@acme.test', 'x@notcalendar.google.com']
  assert.deepEqual(
    [...made, ...own].filter((id) => isPersonal({ id })),
    own,
  )
  const { home, as, add } = await sharedCalendars()
  try {
    const row = {
      id: 'loudrow1',
      status: 'confirmed',
      summary: 'Board',
      startDateTime: '2027-03-02T10:00:00Z',
      endDateTime: '2027-03-02T11:00:00Z',
      created: '2026-01-01T00:00:00Z',
      updated: '2026-01-01T00:00:00Z',
    }
    const calendarId = BEN.toUpperCase()
    const rule = { calendarId, scope: 'user', value: ANA, role: 'reader' }
    const listing = { calendarId, person: ANA, listed: true, settings: '{"summaryOverride":"B"}' }
    await add({
      events: [{ ...row, calendarId }],
      calendarRules: [rule],
      calendarListings: [listing],
    })
    assert.equal(
      (await as(ANA, 'GET', `${CALENDARS}/${BEN}/events/loudrow1`)).body.summary,
      'Board',
    )
    assert.equal((await as(ANA, 'GET', `${CALENDAR_LIST}/${BEN}`)).body.summaryOverride, 'B')

    // An event may be loaded with an organizer from elsewhere, and its owner still asks guests to it.
    const outer = {
      ...row,
      id: 'outer1',
      details: JSON.stringify({ organizer: { email: OUTSIDER } }),
    }
    const jos = ['Jo.Doe@gmail.com', 'jodoe@gmail.com']
    await add({
      gmailUsers: [{ email: jos[0]! }],
      calendars: [
        { id: 'team-cal', summary: 'Crew', timeZone: 'UTC', owner: ANA },
        { id: jos[1]!, summary: 'Jo', timeZone: 'Europe/Oslo' },
      ],
      events: [
        { ...outer, calendarId: 'team-cal' },
        { ...outer, calendarId: ANA },
      ],
    })
    const team = (await as(ANA, 'GET', `${CALENDARS}/team-cal/events/outer1`)).body
    assert.equal(obj(team.organizer).email, OUTSIDER)
    const asked = { attendees: [{ email: BEN }] }
    const changed = await as(ANA, 'PATCH', `${CALENDARS}/primary/events/outer1`, asked)
    assert.deepEqual(field(changed.body.attendees, 'email'), [BEN])

    // What guests may do is the import's to say, and on an owner's calendar theirs.
    const rights = { guestsCanModify: true, guestsCanSeeOtherGuests: false }
    const { attendees: _, ...rest } = changed.body
    const opened = { ...rest, attendees: [], ...rights }
    const put = await as(ANA, 'PUT', `${CALENDARS}/primary/events/outer1`, opened)
    const brought = {
      iCalUID: 'x@ext',
      start: { dateTime: '2027-03-02T10:00:00Z' },
      end: { dateTime: '2027-03-02T11:00:00Z' },
      organizer: { email: OUTSIDER },
      attendees: [{ email: ANA }],
    }
    const imports = `${CALENDARS}/primary/events/import`
    assert.equal((await as(ANA, 'POST', imports, brought)).status, 200)
    const twice = await as(ANA, 'POST', imports, { ...brought, ...rights })
    for (const { body } of [put, twice]) {
      const { guestsCanModify, guestsCanSeeOtherGuests } = body
      assert.deepEqual({ guestsCanModify, guestsCanSeeOtherGuests }, rights)
    }

    // One address, however it is written, has one calendar.
    const body = new URLSearchParams({ refresh_token: `default:${jos[0]!}` })
    await fetch(`${home.endpoint}/token`, { method: 'POST', body })
    const list = (await as(jos[0]!, 'GET', CALENDAR_LIST)).body.items
    assert.deepEqual(field(list, 'timeZone'), ['Europe/Oslo'])

    for (const wrong of [{ role: 'boss' }, { scope: 'team' }]) {
      assert.equal((await fetch(`${home.endpoint}/reset`, { method: 'POST' })).status, 200)
      const calendarRules = [{ ...rule, value: CLEO, ...wrong }]
      await add({ gmailUsers: [{ email: BEN }], calendarRules })
      const { status, body } = await as(BEN, 'GET', CALENDAR_LIST)
      assert.equal(status, 500)
      assert.match(JSON.stringify(body), /has a rule of no such (role|scope)/)
    }
    process.stdout.write('gws calendar rows passed\n')
  } finally {
    await home.close()
  }
}

// What reaches a guest's copy where the simple case would hide a mistake.
async function testGuestCopies(): Promise<void> {
  const { home, as, add } = await sharedCalendars()
  const { mine, get, make, patch, drop } = eventCalls(as)
  const instant = (time?: JsonValue): string =>
    new Date(String(obj(time).dateTime)).toISOString().slice(0, 16)
  const days = async (who: string, series: string, query = ''): Promise<JsonValue[][]> =>
    arr((await as(who, 'GET', `${mine}/${series}/instances${query}`)).body.items)
      .map(obj)
      .map((one) => [
        instant(one.originalStartTime).slice(5, 10),
        one.status ?? null,
        one.summary ?? null,
        ...answers(one),
      ])
  const daily = { recurrence: ['RRULE:FREQ=DAILY;COUNT=3'] }
  try {
    // A series whose copy has ids of its own, and a changed instance with one too.
    const row = {
      status: 'confirmed',
      summary: 'Board',
      startDateTime: '2027-03-02T10:00:00Z',
      endDateTime: '2027-03-02T11:00:00Z',
      created: '2026-01-01T00:00:00Z',
      updated: '2026-01-01T00:00:00Z',
      attendees: JSON.stringify([{ email: BEN }, { email: CLEO }]),
    }
    const third = { startDateTime: '2027-03-03T10:00:00Z', endDateTime: '2027-03-03T11:00:00Z' }
    const originalStartTime = { dateTime: '2027-03-03T10:00:00Z' }
    const seeded = (owner: string, person: string, organizer?: string): JsonValue[] => {
      const uid = {
        iCalUID: 'board@acme.test',
        ...(organizer ? { organizer: { email: organizer } } : {}),
      }
      const change = { ...uid, recurringEventId: `series${owner}1`, originalStartTime }
      return [
        {
          ...row,
          id: `series${owner}1`,
          calendarId: person,
          details: JSON.stringify({ ...uid, ...daily }),
        },
        {
          ...row,
          ...third,
          id: `exc${owner}1`,
          calendarId: person,
          details: JSON.stringify(change),
        },
      ]
    }
    await add({ events: [...seeded('ana', ANA), ...seeded('ben', BEN, ANA)] })
    // One its guest deletes and then answers is back, with the day that has an id of its own.
    const text = JSON.stringify([...seeded('eva', ANA), ...seeded('eve', BEN, ANA)])
    await add({ events: arr(JSON.parse(text.replaceAll('board@', 'evening@')) as JsonValue) })
    await patch(ANA, 'exceva1', { summary: 'Off site' })
    await drop(BEN, 'serieseve1')
    await patch(BEN, 'serieseve1', answer('accepted'))
    const evening = (await days(BEN, 'serieseve1')).map(([day, status, name]) => [
      day,
      status,
      name,
    ])
    assert.deepEqual(evening.sort(), [
      ['03-02', 'confirmed', 'Board'],
      ['03-03', 'confirmed', 'Off site'],
      ['03-04', 'confirmed', 'Board'],
    ])
    await patch(ANA, 'excana1', { summary: 'Off site' })
    const [one, other] = [
      ['03-02', 'confirmed', 'Board'],
      ['03-04', 'confirmed', 'Board'],
    ]
    const open = ['needsAction', 'needsAction']
    assert.deepEqual((await days(BEN, 'seriesben1')).sort(), [
      [...one, ...open],
      ['03-03', 'confirmed', 'Off site', ...open],
      [...other, ...open],
    ])
    await patch(BEN, 'excben1', answer('accepted'))
    assert.deepEqual((await days(ANA, 'seriesana1')).sort(), [
      [...one, ...open],
      ['03-03', 'confirmed', 'Off site', 'accepted', 'needsAction'],
      [...other, ...open],
    ])
    await patch(ANA, 'excana1', guests(CLEO))
    await patch(ANA, 'excana1', guests(BEN, CLEO))
    const single = `${mine}?singleEvents=true&iCalUID=board@acme.test`
    assert.equal(arr((await as(BEN, 'GET', single)).body.items).length, 3)
    await patch(ANA, 'seriesana1_20270304T100000Z', { summary: 'Late' })
    await patch(ANA, 'seriesana1', { recurrence: ['RRULE:FREQ=WEEKLY;COUNT=2'] })
    assert.deepEqual(
      (await days(BEN, 'seriesben1')).map(([day, status]) => [day, status]),
      [
        ['03-02', 'confirmed'],
        ['03-09', 'confirmed'],
      ],
    )

    // A changed instance that does not say which it is reaches nobody's, and never a whole series.
    const vague = JSON.stringify({ iCalUID: 'board@acme.test', recurringEventId: 'seriesana1' })
    await add({ events: [{ ...row, ...third, id: 'vague1', calendarId: ANA, details: vague }] })
    await patch(ANA, 'vague1', { summary: 'Vague' })
    await drop(ANA, 'vague1')
    assert.deepEqual(
      [(await get(BEN, 'seriesben1')).summary, (await get(BEN, 'seriesben1')).status],
      ['Board', 'confirmed'],
    )

    // Of two events with one iCalUID, a guest's copy is the one that follows its organizer.
    const lunch = (
      id: string,
      calendarId: string,
      details: Record<string, JsonValue> = {},
    ): JsonValue => ({
      ...row,
      id,
      calendarId,
      details: JSON.stringify({ iCalUID: 'lunch@acme.test', ...details }),
    })
    const anas = { organizer: { email: ANA } }
    await add({
      events: [lunch('a1ben', BEN), lunch('b2ben', BEN, anas), lunch('c3ana', ANA)],
    })
    await patch(ANA, 'c3ana', { summary: 'Lunch' })
    const lunches = [await get(BEN, 'a1ben'), await get(BEN, 'b2ben')].map((one) => one.summary)
    assert.deepEqual(lunches, ['Board', 'Lunch'])

    // One asked to a single loaded instance hears when its series goes.
    const uid = { iCalUID: 'lone@acme.test' }
    const only = { ...uid, recurringEventId: 'lone1', originalStartTime }
    await add({
      events: [
        { ...obj(lunch('lone1', ANA, { ...uid, ...daily })), attendees: '[]' },
        { ...obj(lunch('lonexc1', ANA, only)), ...third },
        { ...obj(lunch('lonben1', BEN, { ...only, ...anas })), ...third },
      ],
    })
    await drop(ANA, 'lone1')
    assert.equal((await get(BEN, 'lonben1')).status, 'cancelled')

    // Loaded instances that do not say which they are, of a series that is not there: each is
    // found by an iCalUID of its own, or by its time where they share one.
    const gone = (id: string, calendarId: string, iCalUID: string, day: string): JsonValue => ({
      ...obj(
        lunch(id, calendarId, {
          iCalUID,
          recurringEventId: 'gone1',
          ...(calendarId === ANA ? {} : anas),
        }),
      ),
      startDateTime: `2027-03-${day}T10:00:00Z`,
      endDateTime: `2027-03-${day}T11:00:00Z`,
    })
    const [shared, lone] = ['gone@acme.test', 'gone9@acme.test']
    await add({
      events: [
        gone('gone4', ANA, shared, '04'),
        gone('gone5', ANA, shared, '05'),
        gone('gone9', ANA, lone, '09'),
        gone('gone4_ben', BEN, shared, '04'),
        gone('gone5_ben', BEN, shared, '05'),
        gone('gone9_ben', BEN, lone, '09'),
      ],
    })
    await patch(BEN, 'gone9_ben', { ...at(18), ...answer('declined') })
    assert.deepEqual(answers(await get(ANA, 'gone9')), ['declined', 'needsAction'])
    await patch(ANA, 'gone9', { ...at(20) })
    assert.equal(instant((await get(BEN, 'gone9_ben')).start), '2027-03-02T20:00')
    await patch(ANA, 'gone5', { summary: 'Fifth' })
    await drop(ANA, 'gone4')
    const [fourth, fifth] = [await get(BEN, 'gone4_ben'), await get(BEN, 'gone5_ben')]
    assert.deepEqual(
      [fourth.status, fifth.status, fifth.summary],
      ['cancelled', 'confirmed', 'Fifth'],
    )

    // Off one instance and back on it, a guest has it once, in their own series.
    const back = '20270309T100000Z'
    await patch(ANA, `seriesana1_${back}`, guests(CLEO))
    await patch(ANA, `seriesana1_${back}`, guests(BEN, CLEO))
    assert.equal((await days(BEN, 'seriesben1')).length, 2)
    assert.equal((await get(BEN, `seriesben1_${back}`)).recurringEventId, 'seriesben1')

    // An answer to a whole series leaves what another guest said of one instance.
    const run = await make({ summary: 'Run', ...at(16), ...guests(BEN, CLEO), ...daily })
    const declined = { attendees: [{ email: CLEO, responseStatus: 'declined' }] }
    await patch(CLEO, `${run}_20270303T160000Z`, declined)
    await patch(BEN, run, answer('accepted'))
    for (const who of [ANA, BEN, CLEO]) {
      assert.deepEqual((await days(who, run)).map(([day, , , ...said]) => [day, ...said]).sort(), [
        ['03-02', 'accepted', 'needsAction'],
        ['03-03', 'accepted', 'declined'],
        ['03-04', 'accepted', 'needsAction'],
      ])
    }

    await patch(ANA, run, guests(CLEO))
    assert.deepEqual(answers(await get(ANA, `${run}_20270303T160000Z`)), ['declined'])

    // A copy its guest moved takes both ends of a new time.
    const id = await make({ summary: 'Sync', ...at(10), ...guests(BEN) })
    await patch(BEN, id, at(18))
    await patch(ANA, id, { end: { dateTime: '2027-03-02T12:00:00Z', timeZone: 'UTC' } })
    const { start, end } = await get(BEN, id)
    assert.deepEqual([instant(start), instant(end)], ['2027-03-02T10:00', '2027-03-02T12:00'])

    // Asked again, a guest has the event as it is now, with what is their own.
    const turn = { summary: 'Turn', description: 'Old', ...at(16), ...guests(BEN), ...daily }
    const again = await make({ ...turn, extendedProperties: { shared: { a: '1' } } })
    await patch(BEN, again, { description: 'Mine', colorId: '5' })
    await patch(ANA, again, guests(CLEO))
    const now = { summary: 'New', location: 'Hall', recurrence: ['RRULE:FREQ=WEEKLY;COUNT=2'] }
    await patch(ANA, again, { ...now, extendedProperties: null })
    await patch(ANA, again, guests(BEN, CLEO))
    const copy = await get(BEN, again)
    assert.deepEqual(
      [copy.summary, copy.description, copy.location, copy.colorId, copy.extendedProperties],
      ['New', 'Mine', 'Hall', '5', undefined],
    )
    assert.equal((await days(BEN, again)).length, 2)
    assert.equal((await get(CLEO, again)).extendedProperties, undefined)
    await patch(ANA, again, guests(CLEO))
    assert.equal((await get(BEN, again)).recurrence, undefined, 'one taken off says nothing')

    // A guest's PUT is of their copy, and what they keep to themselves outlives a change to it.
    const both = { attendees: [{ email: ANA, responseStatus: 'accepted' }, { email: BEN }] }
    const sync = await make({ summary: 'Sync', ...at(10), ...both })
    const put = await as(BEN, 'PUT', `${mine}/${sync}`, { summary: 'My sync', ...at(10) })
    assert.deepEqual([put.status, obj(put.body.organizer).email], [200, ANA])
    await patch(BEN, sync, { extendedProperties: { private: { mine: '1' } } })
    const told = { ...at(12), extendedProperties: { shared: { all: '1' } } }
    assert.deepEqual(answers(await patch(ANA, sync, told)), ['accepted', 'needsAction'])
    const props = { private: { mine: '1' }, shared: { all: '1' } }
    assert.deepEqual((await get(BEN, sync)).extendedProperties, props)

    // A guest who joins a series late has its changed instances, one taken off an instance stays
    // off it, and each sees themselves alone as themselves.
    const club = await make({ summary: 'Club', ...at(16), ...daily })
    const [first, second] = ['20270302T160000Z', '20270303T160000Z']
    await patch(ANA, `${club}_${second}`, { summary: 'Pier' })
    await patch(ANA, club, guests(ANA, BEN, CLEO))
    const clubs = async (who: string): Promise<JsonValue[][]> =>
      (await days(who, club)).map(([day, , name]) => [day ?? null, name ?? null]).sort()
    const all = [
      ['03-02', 'Club'],
      ['03-03', 'Pier'],
      ['03-04', 'Club'],
    ]
    assert.deepEqual([await clubs(BEN), await clubs(CLEO)], [all, all])
    const selves = arr((await get(BEN, `${club}_${second}`)).attendees).map((one) => obj(one).self)
    assert.deepEqual(selves, [undefined, true, undefined])
    await patch(ANA, `${club}_${second}`, guests(ANA, CLEO))
    await patch(BEN, club, answer('accepted'))
    assert.deepEqual(await clubs(BEN), [all[0], all[2]])
    // Put back as it was read, an event keeps what a guest moved.
    await patch(BEN, `${club}_${first}`, at(18))
    const read = await get(ANA, `${club}_${first}`)
    const put2 = await as(ANA, 'PUT', `${mine}/${club}_${first}`, { ...read, summary: 'Quiz' })
    assert.equal(put2.status, 200)
    const quiz = await get(BEN, `${club}_${first}`)
    assert.deepEqual([quiz.summary, instant(quiz.start)], ['Quiz', '2027-03-02T18:00'])
    const themselves = arr(quiz.attendees).flatMap((one) => (obj(one).self ? obj(one).email : []))
    assert.deepEqual(themselves, [BEN])
    // One asked to a single instance hears when its series goes.
    const solo = await make({ summary: 'Solo', ...at(16), ...daily })
    await patch(ANA, `${solo}_${second}`, guests(BEN))
    await drop(ANA, solo)
    assert.equal((await get(BEN, `${solo}_${second}`)).status, 'cancelled')

    // An event that moves to another calendar stays as its guests have it.
    const trip = await make({ summary: 'Trip', ...at(16), ...guests(BEN, CLEO), ...daily })
    await drop(BEN, trip)
    await drop(CLEO, `${trip}_20270303T160000Z`)
    await patch(CLEO, `${trip}_20270304T160000Z`, { summary: 'My trip' })
    await patch(ANA, `${trip}_20270302T160000Z`, { location: 'Pier' })
    const team = String((await as(ANA, 'POST', CALENDARS, { summary: 'Team' })).body.id)
    const move = await as(ANA, 'POST', `${mine}/${trip}/move?destination=${team}`)
    assert.equal(move.status, 200)
    assert.equal((await get(BEN, trip)).status, 'cancelled')
    assert.deepEqual((await get(CLEO, trip)).organizer, { email: team, displayName: 'Team' })
    assert.deepEqual((await days(CLEO, trip)).map(([day, , name]) => [day, name]).sort(), [
      ['03-02', 'Trip'],
      ['03-04', 'My trip'],
    ])

    const events = `${CALENDARS}/${team}/events`
    const pier = await get(ANA, `${trip}_20270302T160000Z`, events)
    assert.equal(pier.location, 'Pier', 'a changed instance moves with its series')

    // Moved back, it is one's own again, with every instance its series has.
    for (const FREQ of ['WEEKLY', 'DAILY'])
      await patch(ANA, trip, { recurrence: [`RRULE:FREQ=${FREQ};COUNT=3`] }, '', events)
    await as(ANA, 'POST', `${events}/${trip}/move?destination=primary`)
    assert.deepEqual((await get(ANA, trip)).organizer, { email: ANA, self: true })
    assert.equal((await days(ANA, trip)).length, 3)
    await patch(ANA, trip, { location: 'Home' })
    assert.equal((await get(CLEO, trip)).location, 'Home')
    await as(ANA, 'POST', `${mine}/${trip}/move?destination=${team}`)

    // One who may only read a calendar puts nothing on it and takes nothing from it.
    const share = (role: string, value: string): Promise<Answer> =>
      as(ANA, 'POST', `${CALENDARS}/${team}/acl`, { role, scope: { type: 'user', value } })
    await share('reader', CLEO)
    const hers = await make({ summary: 'Hers', ...at(10) }, '', mine, CLEO)
    const outside = { iCalUID: 'x@y.test', organizer: { email: CLEO }, ...at(10) }
    for (const [call, body] of [
      [`${mine}/${hers}/move?destination=${team}`, undefined],
      [`${events}/${trip}/move?destination=primary`, undefined],
      [`${events}/import`, outside],
    ] as const)
      assert.deepEqual(why(await as(CLEO, 'POST', call, body)), needs('writer'), call)

    // One with no mailbox here still invites, on a calendar they may write.
    await share('writer', OUTSIDER)
    await make(
      { summary: 'From afar', ...at(10), ...guests(BEN) },
      '?sendUpdates=all',
      events,
      OUTSIDER,
    )
    const box = '/gmail/v1/users/me/messages'
    assert.equal(arr((await as(BEN, 'GET', `${box}?q=afar`)).body.messages).length, 1)

    // The guests of an event on one's own second calendar are one's to change, whoever a row
    // says organizes it.
    const byAna = JSON.stringify({ organizer: { email: ANA } })
    await add({
      events: [{ ...row, id: 'teamrow1', calendarId: team, attendees: null, details: byAna }],
    })
    const asked = await patch(ANA, 'teamrow1', guests(CLEO), '?sendUpdates=all', events)
    assert.deepEqual(answers(asked), ['needsAction'])
    assert.equal(arr((await as(CLEO, 'GET', `${box}?q=Board`)).body.messages).length, 1)
    const accepts = { attendees: [{ email: CLEO, responseStatus: 'accepted' }] }
    assert.equal(obj((await patch(CLEO, 'teamrow1', accepts)).organizer).email, team)
    assert.deepEqual(answers(await get(ANA, 'teamrow1', events)), ['accepted'])

    // So is an event whose organizer is them in capitals, and a calendar of any name has its own.
    const loud = { iCalUID: 'loud@y.test', organizer: { email: ANA.toUpperCase() }, ...at(10) }
    const { id: imported, organizer } = (await as(ANA, 'POST', `${mine}/import`, loud)).body
    assert.equal(obj(organizer).self, true)
    await drop(ANA, String(imported))
    assert.ok((await get(ANA, String(imported))).organizer, 'their own stays whole')
    await add({ calendars: [{ id: 'team-cal', summary: 'Crew', timeZone: 'UTC', owner: ANA }] })
    const crew = await make({ ...at(10), ...guests(BEN) }, '', `${CALENDARS}/team-cal/events`)
    const from = { email: 'team-cal', displayName: 'Crew' }
    assert.deepEqual((await get(BEN, crew)).organizer, from)

    // An address is one however it is written, and a calendar need not be loaded with its person.
    const dotted = 'Jo.Doe@gmail.com'
    const events2 = [{ ...row, id: 'early1', calendarId: dotted }]
    const rule = { calendarId: dotted, scope: 'user', value: ANA, role: 'reader' }
    const wide = { calendarId: CLEO, scope: 'domain', value: 'Acme.Test', role: 'reader' }
    await add({ gmailUsers: [{ email: dotted }], events: events2, calendarRules: [rule, wide] })
    assert.equal((await as(BEN, 'GET', `${CALENDARS}/${CLEO}/events`)).status, 200)
    assert.equal((await get(ANA, 'early1', `${CALENDARS}/jodoe@gmail.com/events`)).summary, 'Board')
    const invited = await make({ summary: 'Jo', ...at(16), ...guests('jodoe@gmail.com') })
    const jos = `/token`
    const body = new URLSearchParams({ refresh_token: `default:${dotted}` })
    await fetch(`${home.endpoint}${jos}`, { method: 'POST', body })
    assert.equal(obj(arr((await get(dotted, invited)).attendees)[0]).self, true)
    const own = `${CALENDARS}/primary/acl/user:JO.DOE@gmail.com`
    assert.equal((await as(dotted, 'GET', own)).status, 200)
    assert.equal((await as(dotted, 'DELETE', own)).status, 403)

    // Whose calendar it is cannot be taken off it.
    await share('owner', BEN)
    assert.equal((await as(BEN, 'DELETE', `${CALENDARS}/${team}/acl/user:${ANA}`)).status, 403)
    const listed = arr((await as(ANA, 'GET', CALENDAR_LIST)).body.items).map(obj)
    assert.ok(listed.some((entry) => entry.id === team))
    process.stdout.write("gws guests' copies passed\n")
  } finally {
    await home.close()
  }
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
    const reads = async (who: string): Promise<boolean> =>
      'revisionId' in (await as(who, 'GET', '/v1/documents/doc')).body
    assert.deepEqual(
      [await reads(ana), await reads(ben)],
      [true, false],
      'a reader sees no revision',
    )
    const other = await as(ben, 'POST', '/v1/documents/own:batchUpdate', insert)
    assert.equal(other.status, 403, 'what kind of file he may not see is not told')
    // What a reader may see of a document, and in which order he is refused.
    const seen = await as(ben, 'GET', '/v1/documents/doc')
    assert.equal(seen.body.suggestionsViewMode, 'PREVIEW_WITHOUT_SUGGESTIONS')
    const view = (mode: string) => as(ben, 'GET', `/v1/documents/doc?suggestionsViewMode=${mode}`)
    assert.equal((await view('PREVIEW_WITHOUT_SUGGESTIONS')).status, 200)
    for (const mode of ['SUGGESTIONS_INLINE', 'PREVIEW_SUGGESTIONS_ACCEPTED']) {
      const denied = await view(mode)
      assert.deepEqual(
        [denied.status, obj(denied.body.error).message],
        [403, 'You do not have permission to access the document suggestions.'],
      )
    }
    for (const who of [ben, eve]) {
      const unread = await as(who, 'POST', edit, { requests: [{ x: 1 }] })
      assert.equal(unread.status, 400, 'a body no one could send, before who sent it')
      const none = await as(who, 'POST', edit, { requests: [] })
      assert.deepEqual(
        [none.status, obj(none.body.error).message],
        [403, 'The caller does not have permission'],
      )
    }
    const comments = { role: 'commenter', type: 'user', emailAddress: eve }
    const lent = await as(ana, 'POST', '/drive/v3/files/doc/permissions', comments)
    assert.equal(await reads(eve), true, 'a commenter does')
    const byAccess =
      '/v1/documents/doc?includeTabsContent=true&commentsViewMode=COMMENTS_VIEW_MODE_DEFAULT_FOR_CURRENT_ACCESS'
    assert.equal(
      (await as(ben, 'GET', byAccess)).body.commentsViewMode,
      'COMMENTS_VIEW_MODE_OMITTED',
    )
    assert.equal(
      (await as(eve, 'GET', byAccess)).body.commentsViewMode,
      'COMMENTS_VIEW_MODE_INCLUDED',
    )
    const rename = { replaceAllText: { containsText: { text: 'rent' }, replaceText: 'x' } }
    for (const [kind, sent] of [
      ['insertText', insert],
      ['replaceAllText', { requests: [rename] }],
    ] as [string, Obj][]) {
      const held = await as(eve, 'POST', edit, sent)
      assert.deepEqual(
        [held.status, obj(held.body.error).message],
        [
          403,
          `Forbidden requests[0].${kind}: Write access is required, comment-only access is not sufficient.`,
        ],
      )
    }
    await as(ana, 'DELETE', `/drive/v3/files/doc/permissions/${String(lent.body.id)}`)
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
      ['Sheet2', 'Sheet1', 'Sheet3'],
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
      "The required revision ID 'rev-0' does not match the latest revision.",
    )
    const unmatched = (id: string): string =>
      `The required revision ID '${id}' does not match the latest revision.`
    const missing = { insertText: { text: 'x' } }
    const refused: [JsonValue, JsonValue[], string][] = [
      [
        { targetRevisionId: 'rev-1', requiredRevisionId: 'rev-1' },
        insert('x'),
        "Invalid value at 'write_control' (oneof), oneof field 'control' is already set. Cannot set 'requiredRevisionId'",
      ],
      [{ requiredRevisionId: '' }, insert('x'), unmatched('')],
      [{ requiredRevisionId: 'junk' }, [], 'Must specify at least one request.'],
      [
        { requiredRevisionId: 'junk' },
        [missing],
        'Invalid requests[0].insertText: No insertion location set.',
      ],
      [{ requiredRevisionId: 'junk' }, insert(''), unmatched('junk')],
      [
        { requiredRevisionId: 5 },
        insert('x'),
        "Invalid value at 'write_control.required_revision_id' (TYPE_STRING), 5",
      ],
      [{ targetRevisionId: 'junk' }, insert('x'), 'Invalid revision ID: junk'],
      [{ targetRevisionId: '' }, insert('x'), 'Invalid revision ID: '],
      [{ targetRevisionId: 'rev-9' }, insert('x'), 'Invalid revision ID: rev-9'],
      [
        { revision: 'rev-1' },
        insert('x'),
        'Invalid JSON payload received. Unknown name "revision" at \'write_control\': Cannot find field.',
      ],
      [
        [],
        insert('x'),
        'Invalid JSON payload received. Unknown name "writeControl": Proto field is not repeating, cannot start list.',
      ],
      [
        { writeMode: 'bogus' },
        insert('x'),
        'Invalid value at \'write_control.write_mode\' (type.googleapis.com/google.apps.docs.v1.WriteControl.WriteMode), "bogus"',
      ],
      [{ writeMode: 'SUGGEST' }, insert('x'), 'Unsupported writeMode: SUGGEST'],
    ]
    for (const [writeControl, requests, want] of refused) {
      const answer = await post(batch, 'default', { requests, writeControl })
      assert.equal(answer.status, 400, JSON.stringify(writeControl))
      assert.equal(obj(obj(answer.body).error).message, want)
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
    const snake = { required_revision_id: 'rev-3', write_mode: 'EDIT' }
    const spelled = await post(batch, 'default', {
      requests: [...insert('six '), ...insert('five ')],
      write_control: snake,
    })
    assert.deepEqual(spelled.body, {
      replies: [{}, {}],
      writeControl: { requiredRevisionId: 'rev-4' },
      documentId: id,
      suggestionResponses: [{}, {}],
      commentUpdateState: 'NO_UPDATES_REQUESTED',
    })
    // A batch that changes no text is a new revision of a file no newer.
    const dated = async (base = at): Promise<Obj> =>
      obj((await api(`${base}/drive/v3/files/${id}?fields=version,modifiedTime`, 'default')).body)
    const before = await dated()
    const none = { replaceAllText: { containsText: { text: 'nowhere' }, replaceText: 'x' } }
    const idle = await post(batch, 'default', { requests: [none] })
    assert.deepEqual(obj(idle.body).writeControl, { requiredRevisionId: 'rev-5' })
    const after = await dated()
    assert.equal(after.modifiedTime, before.modifiedTime)
    assert.ok(Number(after.version) > Number(before.version))
    const runs = `${at}/_world/runs`
    const snapshot = await api(`${runs}/${DEFAULT_RUN}/snapshot`, 'default')
    assert.equal(snapshot.status, 200)
    assert.equal((await post(`${runs}/restored/load`, 'default', snapshot.body)).status, 200)
    const restored = `${at}/_run/restored`
    assert.deepEqual(await dated(restored), after, 'the Drive version survives a no-op and reload')
    assert.equal(
      obj((await api(`${restored}/v1/documents/${id}`, 'default')).body).revisionId,
      'rev-5',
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

// A document's text out of Drive and into it, as live Drive answered on
// 2026-12-28. The Markdown marks were measured over 592 lines.
async function testDocsConversions(): Promise<void> {
  const home = await start(gwsSim, { fixtureRoot: FIXTURES })
  try {
    const drive = `${home.endpoint}/drive/v3/files`
    const upload = `${home.endpoint}/upload/drive/v3/files`
    const send = (url: string, type: string, body: string | Buffer, method = 'PATCH') =>
      api(url, 'default', {
        method,
        headers: { 'Content-Type': type },
        body: new Uint8Array(Buffer.from(body)),
      })
    const exported = async (id: string, type: string): Promise<string> => {
      const answer = await fetch(`${drive}/${id}/export?mimeType=${type}`, {
        headers: { Authorization: 'Bearer gws-integ-token', 'x-simworld-tenant': 'default' },
      })
      return Buffer.from(await answer.arrayBuffer()).toString()
    }
    const doc = async (title: string): Promise<string> =>
      String(
        obj((await post(`${home.endpoint}/v1/documents`, 'default', { title })).body).documentId,
      )

    const texts: [string, string, string][] = [
      ['', '', ''],
      ['a', 'a', 'a'],
      ['a\n', 'a', 'a  \n'],
      ['a\nb', 'a\r\nb', 'a  \nb'],
      ['a\n\nb', 'a\r\n\r\n\r\nb', 'a\n\nb'],
      ['a\n\n\nb', 'a\r\n\r\n\r\n\r\n\r\nb', 'a\n\nb'],
      ['\n\na\n\n', 'a', '\n\na\n\n'],
      ['a\tb\n\tc', 'a        b\r\n        c', 'a\tb  \n\tc'],
      ['a\u000bb', 'a\r\nb', 'a  \nb'],
      ['a\u000b1. b', 'a\r\n1. b', 'a  \n1\\. b'],
      [' a \n  b', 'a \r\n  b', ' a   \n  b'],
      ['é 😀\u2028z\u00a0w', 'é 😀 z w', 'é 😀\u2028z\u00a0w'],
      ['# h\n1. z\n1.z\n2) w', '# h\r\n1. z\r\n1.z\r\n2) w', '\\# h  \n1\\. z  \n1.z  \n2\\) w'],
      ['a-b a - b -- +1 a=b', 'a-b a - b -- +1 a=b', 'a-b a \\- b \\-- \\+1 a=b'],
      ['a_b *c* $5 & &d', 'a_b *c* $5 & &d', 'a\\_b \\*c\\* \\$5 & \\&d'],
      [
        'a*b* _c_ __d__ [l](u) `x` <t> & ~s~ | p \\ ! $ {} = ^ @',
        'a*b* _c_ __d__ [l](u) `x` <t> & ~s~ | p \\ ! $ {} = ^ @',
        'a\\*b\\* \\_c\\_ \\_\\_d\\_\\_ \\[l\\](u) \\`x\\` \\<t\\> & \\~s\\~ \\| p \\\\ \\! \\$ {} \\= ^ @',
      ],
      ['http://a.b\n===', 'http://a.b\r\n===', 'http\\://a.b  \n\\==='],
      ['https://a.b www.a.b 10:30', 'https://a.b www.a.b 10:30', 'https\\://a.b www\\.a.b 10:30'],
    ]
    for (const [text, plain, markdown] of texts) {
      const id = await doc('Out')
      if (text !== '')
        await post(`${home.endpoint}/v1/documents/${id}:batchUpdate`, 'default', {
          requests: [{ insertText: { text, location: { index: 1 } } }],
        })
      assert.equal(await exported(id, 'text/plain'), `\ufeff${plain}`, JSON.stringify(text))
      assert.equal(await exported(id, 'text/markdown'), markdown, JSON.stringify(text))
    }

    const id = await doc('In')
    const row = { documentId: id, tabId: 't.1', title: 'Two', text: 'rent\r\ndue\n', seq: 1 }
    const loaded = await post(`${home.endpoint}/_world/rows`, 'default', { docTabs: [row] })
    assert.equal(loaded.status, 200)
    assert.equal(await exported(id, 'text/plain'), '\ufeffrent\r\ndue', 'a loaded line end')
    assert.equal(await exported(id, 'text/markdown'), '  \nrent  \ndue  \n')
    const now = async (one: string) => {
      const read = obj((await api(`${home.endpoint}/v1/documents/${one}`, 'default')).body)
      const runs = arr(obj(read.body).content).flatMap((part) =>
        arr(obj(obj(part).paragraph).elements).map((run) => obj(obj(run).textRun).content),
      )
      return {
        title: read.title,
        text: runs.join('').slice(0, -1),
        revision: read.revisionId ?? null,
      }
    }
    const dated = async (one: string): Promise<Obj> =>
      obj((await api(`${drive}/${one}?fields=version,modifiedTime`, 'default')).body)
    for (const [type, body, text] of [
      ['text/plain', 'new\r\ntext\n', 'new\ntext\n'],
      ['text/plain', 'one\rtwo', 'one\ntwo'],
      ['text/plain', '\ufeffone', '\ufeffone'],
      ['Text/Plain', 'a\u000bb\u000cc\u0000d', 'a\u000bb c d'],
      ['application/octet-stream', '# H\n\n- a', '# H\n\n- a'],
      ['text/csv', 'a,b\n1,2', 'a,b\n1,2'],
      ['application/json; charset=utf-8', '{"a":1}', '{"a":1}'],
      ['text/plain', '', ''],
    ] as const) {
      const before = await now(id)
      const old = await dated(id)
      const answer = await send(`${upload}/${id}?uploadType=media&fields=name,mimeType`, type, body)
      const { version, modifiedTime } = await dated(id)
      assert.ok(Number(version) > Number(old.version), 'a new version')
      assert.ok(String(modifiedTime) > String(old.modifiedTime), 'a new time')
      assert.deepEqual(
        [answer.status, answer.body],
        [200, { name: 'In', mimeType: DOC_MIME }],
        type,
      )
      const after = await now(id)
      assert.equal(after.text, text, type)
      assert.notEqual(after.revision, before.revision, 'a new revision')
    }
    for (const [text, plain] of [
      ['four\ufeff', '\ufefffour\ufeff'],
      ['\ufeff\ufefftwo\ufeff\ufeff  ', '\ufeff\ufefftwo\ufeff\ufeff'],
      ['  \ufeffthree  \ufeff \u2003', '\ufeffthree  \ufeff'],
      ['\ufeff one ', '\ufeff one'],
      ['\ufeff\u2003\ufeffa', '\ufeff \ufeffa'],
      ['a\u2007b\u202fc\u3000d\ufeff', '\ufeffa\u2007b\u202fc d\ufeff'],
      ['\ufeff', '\ufeff'],
    ] as const) {
      await send(`${upload}/${id}?uploadType=media`, 'text/plain', text)
      assert.equal(await exported(id, 'text/plain'), plain)
    }
    await send(`${upload}/${id}?uploadType=media`, 'text/plain', 'kept')
    // Live Drive converts Markdown and HTML, styles and all.
    const cannot = (type: string, to: string): string =>
      `This mock of Drive does not convert ${type} to ${to}.`
    const refused: [string, string | Buffer, string][] = [
      ['application/octet-stream', '%PDF-1.4', 'Bad Request'],
      ['application/octet-stream', Buffer.from([0xff, 0xfe, 0]), 'Bad Request'],
      ['text/markdown', '# H', cannot('text/markdown', DOC_MIME)],
      ['text/html', '<p>x</p>', cannot('text/html', DOC_MIME)],
    ]
    for (const [type, body, message] of refused) {
      const answer = await send(`${upload}/${id}?uploadType=media`, type, body)
      assert.deepEqual([answer.status, obj(obj(answer.body).error).message], [400, message], type)
      assert.equal((await now(id)).text, 'kept', type)
    }

    const multipart = (meta: Obj, type: string, body: string, target?: string) =>
      send(
        target === undefined
          ? `${upload}?uploadType=multipart`
          : `${upload}/${target}?uploadType=multipart&fields=id,name,mimeType`,
        'multipart/related; boundary=b',
        `--b\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(meta)}\r\n` +
          `--b\r\nContent-Type: ${type}\r\n\r\n${body}\r\n--b--\r\n`,
        target === undefined ? 'POST' : 'PATCH',
      )
    const make = (name: string, mimeType: string, type: string, body: string) =>
      multipart({ name, mimeType }, type, body)
    const made = obj((await make('up.txt', DOC_MIME, 'text/plain', 'one\ntwo')).body)
    assert.deepEqual([made.name, made.mimeType], ['up', DOC_MIME])
    const target = String(made.id)
    const before = await now(target)
    assert.equal(before.text, 'one\ntwo')
    // Live Docs, of 2026-12-31, spells out what text of an upload looks like.
    const looks = async (doc: string): Promise<unknown[]> => {
      const read = await api(`${home.endpoint}/v1/documents/${doc}`, 'default')
      const paragraphs = arr(obj(obj(read.body).body).content).slice(1)
      return paragraphs.flatMap((p) =>
        arr(obj(obj(p).paragraph).elements).map((e) => obj(e).textRun),
      )
    }
    const spelled = {
      bold: false,
      italic: false,
      underline: false,
      strikethrough: false,
      smallCaps: false,
      backgroundColor: {},
      foregroundColor: { color: { rgbColor: {} } },
      fontSize: { magnitude: 11, unit: 'PT' },
      weightedFontFamily: { fontFamily: 'Arial', weight: 400 },
      baselineOffset: 'NONE',
    }
    assert.deepEqual(await looks(target), [
      { content: 'one\n', textStyle: spelled },
      { content: 'two\n', textStyle: spelled },
    ])
    const patch = await multipart({ name: 'Renamed' }, 'text/plain', '# new\r\ntext', target)
    assert.deepEqual(patch, {
      status: 200,
      body: { id: target, name: 'Renamed', mimeType: DOC_MIME },
    })
    const after = await now(target)
    assert.equal(after.title, 'Renamed')
    assert.equal(after.text, '# new\ntext')
    assert.deepEqual((await looks(target))[1], { content: 'text\n', textStyle: spelled })
    assert.notEqual(after.revision, before.revision)
    assert.equal(await exported(target, 'text/x-markdown'), '\\# new  \ntext')
    const stamp = await dated(target)
    const badType = await multipart({ name: 'Lost' }, 'text/html', '<p>bad</p>', target)
    assert.equal(badType.status, 400)
    const badMeta = await multipart({ name: 'Lost', parents: ['root'] }, 'text/plain', 'x', target)
    assert.equal(badMeta.status, 403)
    assert.deepEqual(await now(target), after)
    assert.deepEqual(await dated(target), stamp)
    // A boundary is one only on a line of its own.
    const inner = 'alpha--bomega\nalpha--b\n--bo\n --b\n--b-\n--b--omega\nend\n'
    const kept = await multipart({ name: 'a--b' }, 'text/plain', inner, target)
    assert.equal(kept.status, 200)
    assert.equal(obj(kept.body).name, 'a--b')
    assert.equal((await now(target)).text, inner)
    const patchLf = (end: string) =>
      send(
        `${upload}/${target}?uploadType=multipart`,
        'multipart/related; boundary="b"',
        '--b\nContent-Type: application/json\n\n{}\n--b\nContent-Type: text/plain\n\n' +
          `alpha--bomega\r\n\r\nbeta\n${end}\n`,
      )
    assert.equal((await patchLf('--b--omega')).status, 400)
    assert.equal((await patchLf('--b')).status, 400)
    assert.equal((await now(target)).text, inner)
    assert.equal((await patchLf('--b--')).status, 200)
    assert.equal((await now(target)).text, 'alpha--bomega\n\nbeta')
    // The part's own headers say where its bytes start, whatever breaks the boundary lines use.
    const bytes = Buffer.concat([
      Buffer.from([0xff, 0, 0x80]),
      Buffer.from('A\n\nB\r\n\r\nC'),
      Buffer.from([0xfe]),
    ])
    for (const line of ['\r\n', '\n'])
      for (const head of ['\r\n', '\n']) {
        const saved = await send(
          `${upload}?uploadType=multipart`,
          'multipart/related; boundary=b',
          Buffer.concat([
            Buffer.from(
              `--b${line}Content-Type: application/json${head}${head}{}${line}--b${line}`,
            ),
            Buffer.from(`Content-Type: application/zip${head}Content-Description: é${head}${head}`),
            bytes,
            Buffer.from(`${line}--b--${line}`),
          ]),
          'POST',
        )
        const media = await fetch(`${drive}/${String(obj(saved.body).id)}?alt=media`, {
          headers: { Authorization: 'Bearer gws-integ-token', 'x-simworld-tenant': 'default' },
        })
        const breaks = JSON.stringify([line, head])
        assert.equal(Buffer.from(await media.arrayBuffer()).compare(bytes), 0, breaks)
      }
    const report = obj((await make('up.report', DOC_MIME, 'text/plain', 'x')).body)
    assert.equal(report.name, 'up.report', 'no ending but .txt is dropped')
    const count = async (): Promise<number> => (await fileNames(home.endpoint, 'default')).length
    const files = await count()
    for (const [to, type] of [
      [DOC_MIME, 'text/html'],
      [DOC_MIME, 'text/csv'],
      [DOC_MIME, 'application/json'],
      [SHEET_MIME, 'text/csv'],
    ] as const) {
      const answer = await make('up', to, type, 'a,b')
      assert.deepEqual(
        [answer.status, obj(obj(answer.body).error).message],
        [400, cannot(type, to)],
      )
    }
    assert.equal(await count(), files, 'a refused upload makes no file')
    // A plain file retyped to a document has none yet, and its next text makes one.
    const blob = String(obj((await make('b.txt', 'text/plain', 'text/plain', 'b')).body).id)
    for (const [type, text] of [
      [DOC_MIME, ''],
      ['text/plain', 'again'],
    ] as const)
      assert.equal((await send(`${upload}/${blob}?uploadType=media`, type, text)).status, 200)
    assert.equal((await now(blob)).text, 'again')
    assert.equal((await make('up', SHEET_MIME, 'text/csv', '')).status, 200)

    const folder = obj((await post(drive, 'default', { name: 'F', mimeType: FOLDER_MIME })).body)
    const reads: [string, number, string, string, string | undefined][] = [
      [
        `${id}?alt=media`,
        403,
        'Only files with binary content can be downloaded. Use Export with Docs Editors files.',
        'fileNotDownloadable',
        'alt',
      ],
      [`${id}/export`, 400, 'Required parameter: mimeType', 'required', 'mimeType'],
      [
        `${id}/export?mimeType=text/csv`,
        400,
        'The requested conversion is not supported.',
        'badRequest',
        'convertTo',
      ],
      [
        `${String(folder.id)}/export?mimeType=text/plain`,
        403,
        'Export only supports Docs Editors files.',
        'fileNotExportable',
        undefined,
      ],
    ]
    for (const [path, code, message, reason, location] of reads) {
      const where = location === undefined ? {} : { location, locationType: 'parameter' }
      assert.deepEqual((await api(`${drive}/${path}`, 'default')).body, {
        error: { code, message, errors: [{ message, domain: 'global', reason, ...where }] },
      })
    }
    const renamed = await api(`${drive}/${id}`, 'default', { method: 'PATCH', body: '{"name":""}' })
    assert.equal(obj(renamed.body).name, 'In', 'no name is no rename')
    process.stdout.write('  ok   docs conversions: text and Markdown out, text in\n')
  } finally {
    await home.close()
  }
}

// What replaceAllText finds and leaves, as live Docs did on 2026-12-28.
async function testDocsReplace(): Promise<void> {
  const home = await start(gwsSim, { fixtureRoot: FIXTURES })
  try {
    const at = `${home.endpoint}/v1/documents`
    const cases: [string, string, boolean, string, number][] = [
      ['café cafe\u0301 cafe CAFÉ', 'cafe', false, '# # # #', 4],
      ['café cafe\u0301 cafe CAFÉ', 'café', true, '# # # CAFÉ', 3],
      ['Straße STRASSE', 'strasse', false, '# #', 2],
      // Live Docs counts the ß twice and eats a letter beside it.
      ['Straße', 's', false, '#tra#e', 2],
      ['Straße', 'stras', false, '#ße', 1],
      ['aÆe\u0301', 'aa', false, '#Æe\u0301', 1],
      ['aÆ', 'aA', false, '#Æ', 1],
      ['Æ', 'A', false, '#', 1],
      ['Ærø Łódź', 'aero lodz', false, '#', 1],
      ['İstanbul ı', 'i', true, 'İstanbul #', 1],
      ['й ば ﬁ １ ½', 'и', false, 'й ば ﬁ １ ½', 0],
      ['q\u05e9\u05b8z 1\u20e3', 'q\u05e9z 1', false, '#', 1],
      ['q\u0628\u064ez', 'q\u0628z', false, '#', 1],
      ['a‚b a‛b', "a'b", false, '# #', 2],
      ['a„b a‟b', 'a"b', false, '# #', 2],
      ["it’s it's", "it's", false, '# #', 2],
      ["it’s it's", 'it’s', false, "# it's", 1],
      ['“q” "q"', '"q"', false, '# #', 2],
      ['“q” "q"', '“q”', false, '# "q"', 1],
      ['wait… wait...', 'wait...', false, '# #', 2],
      ['wait… wait...', 'wait…', false, '# #', 2],
      ['wait…', '.', false, 'wait…', 0],
      // Live Docs spells out a needle's first ellipsis alone, so two are never found.
      ['a…b…', 'a…b…', false, 'a…b…', 0],
      ['“q" ”', '"q" ”', false, '#', 1],
      ['“q” “', '"q" ”', false, '“q” “', 0],
      ['ǆ ǅ ς ſ K', 'dz dz σ s k', false, '#', 1],
      ['😀', '\ud83d', false, '😀', 0],
      ['"“”', '“”', false, '"#', 1],
      ['և x', 'x', false, 'և #', 1],
      [`${'"it\'s" '.repeat(8_000)}.`, `${'"it\'s" '.repeat(8_000)}.`, false, '#', 1],
      ['a\u00a0b a b', 'a b', false, 'a\u00a0b #', 1],
      ['a–b a-b', 'a-b', false, 'a–b #', 1],
      ['Hawaiʻi', 'hawaii', false, '#', 1],
      ['aaaa', 'aa', false, '##', 2],
      ['a+b (c) $', '+b (c) $', false, 'a#', 1],
      ['ab\ncd\nef', 'b\nc', false, 'a#d\nef', 1],
      ['a\nb\n\nc', '\n', false, 'a#b##c#', 4],
      ['ab\ncd', 'd\n', false, 'ab\nc#', 1],
      ['👍🏽', '👍', false, '#🏽', 1],
    ]
    for (const [text, needle, matchCase, want, count] of cases) {
      const made = await post(at, 'default', { title: 'Replace' })
      const url = `${at}/${String(obj(made.body).documentId)}`
      const replaceAllText = { containsText: { text: needle, matchCase }, replaceText: '#' }
      const answer = await post(`${url}:batchUpdate`, 'default', {
        requests: [{ insertText: { text, location: { index: 1 } } }, { replaceAllText }],
      })
      const reply = count === 0 ? {} : { occurrencesChanged: count }
      assert.deepEqual(obj(answer.body).replies, [{}, { replaceAllText: reply }], text)
      const read = obj((await api(`${url}?fields=body`, 'default')).body)
      const kept = arr(obj(read.body).content).flatMap((one) =>
        arr(obj(obj(one).paragraph).elements).map((run) => obj(obj(run).textRun).content),
      )
      assert.equal(kept.join(''), `${want}\n`, `${needle} in ${text}`)
    }
    process.stdout.write('  ok   docs replacements: accents, quotes, dots, newlines\n')
  } finally {
    await home.close()
  }
}

// What a document answers, however it is asked for: as live Docs did on 2026-12-28.
async function testDocsReads(): Promise<void> {
  const home = await start(gwsSim, { fixtureRoot: FIXTURES })
  try {
    const at = `${home.endpoint}/v1/documents`
    const said = (answer: { body: JsonValue }): JsonValue | undefined =>
      obj(obj(answer.body).error).message
    const payload = 'Invalid JSON payload received. Unknown name'
    const unbound = (name: string): string =>
      `${payload} "${name}": Cannot bind query parameter. Field '${name}' could not be found in request message.`
    for (const [body, want] of [
      [{ title: 'Plan', body: { content: [{ paragraph: {} }] }, documentId: 'mine' }, 'Plan'],
      [{}, 'Untitled document'],
      [{ title: '' }, 'Untitled document'],
      [{ title: null }, 'Untitled document'],
    ] as [Obj, string][]) {
      const made = await post(at, 'default', body)
      assert.equal(obj(made.body).title, want)
      assert.notEqual(obj(made.body).documentId, 'mine')
    }
    const badMode =
      'Invalid value at \'suggestions_view_mode\' (type.googleapis.com/google.apps.docs.v1.SuggestionsViewMode), "bogus"'
    for (const [url, body, want] of [
      [at, { title: 5 }, "Invalid value at 'title' (TYPE_STRING), 5"],
      [at, { title: 'Plan', suggestionsViewMode: 'bogus' }, badMode],
      [
        at,
        { commentsViewMode: 'bogus' },
        'Invalid value at \'comments_view_mode\' (type.googleapis.com/google.apps.docs.v1.CommentsViewMode), "bogus"',
      ],
      [at, { nope: 1 }, `${payload} "nope": Cannot find field.`],
      [at, [], `${payload} "": Root element must be a message.`],
      [`${at}?includeTabsContent=true`, {}, unbound('includeTabsContent')],
    ] as [string, JsonValue, string][]) {
      const answer = await post(url, 'default', body)
      assert.deepEqual([answer.status, said(answer)], [400, want])
    }

    const made = await post(at, 'default', { title: 'Plan' })
    // A create alone answers with both the body and the tabs.
    const born = obj(made.body)
    assert.deepEqual(Object.keys(born), [
      'title',
      'body',
      'revisionId',
      'suggestionsViewMode',
      'documentId',
      'tabs',
    ])
    assert.deepEqual(obj(obj(arr(born.tabs)[0]).documentTab).body, born.body)
    const one = `${at}/${String(obj(made.body).documentId)}`
    const requests = [{ insertText: { text: 'hi', location: { index: 1 } } }]
    const narrow = await post(`${one}:batchUpdate?fields=replies`, 'default', { requests })
    assert.deepEqual(narrow.body, { replies: [{}] })
    const { status } = await post(`${one}:batchUpdate?nope=1`, 'default', { requests })
    assert.equal(status, 400)

    const read = async (query: string): Promise<{ status: number; body: Obj }> => {
      const answer = await api(`${one}${query}`, 'default')
      return { status: answer.status, body: obj(answer.body) }
    }
    const whole = (await read('')).body
    const modes = {
      suggestionsViewMode: 'SUGGESTIONS_INLINE',
      commentsViewMode: 'COMMENTS_VIEW_MODE_OMITTED',
    }
    assert.partialDeepStrictEqual(whole, { title: 'Plan', revisionId: 'rev-1', ...modes })
    const [section] = arr(obj(whole.body).content)
    assert.deepEqual(Object.keys(obj(section)), ['endIndex', 'sectionBreak'])
    for (const [query, tabs] of [
      ['includeTabsContent=true', true],
      ['includeTabsContent=TRUE', true],
      ['includeTabsContent=1', true],
      ['includeTabsContent=t', true],
      ['include_tabs_content=yes', true],
      ['includeTabsContent=false', false],
      ['suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS', false],
      ['commentsViewMode=COMMENTS_VIEW_MODE_UNSPECIFIED', false],
      ['includeTabsContent=true&commentsViewMode=COMMENTS_VIEW_MODE_OMITTED', true],
    ] as [string, boolean][]) {
      const { body } = await read(`?${query}`)
      assert.deepEqual(['tabs' in body, 'body' in body], [tabs, !tabs], query)
    }
    for (const [mode, want] of [
      ['PREVIEW_WITHOUT_SUGGESTIONS', 'PREVIEW_WITHOUT_SUGGESTIONS'],
      ['DEFAULT_FOR_CURRENT_ACCESS', 'SUGGESTIONS_INLINE'],
    ]) {
      const { body } = await read(`?suggestionsViewMode=${String(mode)}`)
      assert.equal(body.suggestionsViewMode, want)
    }
    const comments =
      '?includeTabsContent=true&fields=commentsViewMode&commentsViewMode=COMMENTS_VIEW_MODE_'
    for (const [query, expected] of [
      ['INCLUDED&suggestionsViewMode=SUGGESTIONS_INLINE', 'INCLUDED'],
      ['DEFAULT_FOR_CURRENT_ACCESS', 'INCLUDED'],
      ['OMITTED&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS', 'OMITTED'],
      ['UNSPECIFIED&suggestionsViewMode=SUGGESTIONS_INLINE', 'OMITTED'],
    ] as const) {
      const answer = await read(comments + query)
      assert.deepEqual(answer.body, { commentsViewMode: `COMMENTS_VIEW_MODE_${expected}` }, query)
    }
    const explicit =
      'Comments may only be explicitly included if inline suggestions are also explicitly requested.'
    const preview = 'Comments may not be requested when previewing suggestions.'
    for (const [query, message] of [
      ['INCLUDED', explicit],
      ['INCLUDED&suggestionsViewMode=DEFAULT_FOR_CURRENT_ACCESS', explicit],
      ['INCLUDED&suggestionsViewMode=PREVIEW_SUGGESTIONS_ACCEPTED', preview],
      ['DEFAULT_FOR_CURRENT_ACCESS&suggestionsViewMode=PREVIEW_WITHOUT_SUGGESTIONS', preview],
    ] as const) {
      const answer = await read(comments + query)
      assert.deepEqual([answer.status, said(answer)], [400, message], query)
    }
    const run = { content: 'hi\n' }
    for (const [fields, want] of [
      ['title', { title: 'Plan' }],
      ['title,revisionId', { title: 'Plan', revisionId: 'rev-1' }],
      ['body/content/endIndex', { body: { content: [{ endIndex: 1 }, { endIndex: 4 }] } }],
      [
        'body.content.paragraph.paragraphStyle(namedStyleType,borderLeft.width.magnitude)',
        {
          body: {
            content: [{}, { paragraph: { paragraphStyle: { namedStyleType: 'NORMAL_TEXT' } } }],
          },
        },
      ],
      [
        'body.content.paragraph.elements.textRun(content,textStyle(bold,link.url,fontSize.unit))',
        { body: { content: [{}, { paragraph: { elements: [{ textRun: run }] } }] } },
      ],
      ['tabs.childTabs.childTabs.tabProperties.title', { tabs: [{}] }],
      [
        'body(content(startIndex,endIndex))',
        { body: { content: [{ endIndex: 1 }, { startIndex: 1, endIndex: 4 }] } },
      ],
      [
        'tabs.tabProperties',
        { tabs: [{ tabProperties: { tabId: 't.0', title: 'Tab 1', index: 0 } }] },
      ],
      [
        'tabs.documentTab.body.content.paragraph.elements.textRun.content',
        {
          tabs: [
            {
              documentTab: {
                body: { content: [{}, { paragraph: { elements: [{ textRun: run }] } }] },
              },
            },
          ],
        },
      ],
    ] as [string, Obj][]) {
      assert.deepEqual((await read(`?fields=${fields}`)).body, want, fields)
    }
    const legacy =
      'Field mask may not contain legacy text-level Document resource fields while requesting tabs content'
    const invalid = 'Request contains an invalid argument.'
    for (const [query, want] of [
      ['fields=nope', invalid],
      ['fields=body.content.nope', invalid],
      ['fields=body.content.paragraph.paragraphStyle.noSuchField', invalid],
      ['fields=body.content.paragraph.elements.textRun.textStyle.noSuchField', invalid],
      ['fields=tabs.childTabs.noSuchField', invalid],
      ['fields=tabs.childTabs.childTabs.tabProperties.noSuchField', invalid],
      ['nope=1', unbound('nope')],
      ['includeTabsContent=x', 'Invalid value at \'include_tabs_content\' (TYPE_BOOL), "x"'],
      ['includeTabsContent=', 'Invalid value at \'include_tabs_content\' (TYPE_BOOL), ""'],
      ['suggestionsViewMode=bogus', badMode],
      ['fields=title,body&includeTabsContent=true', legacy],
      ['fields=body.content,tabs', legacy],
      ['fields=documentStyle&includeTabsContent=true', legacy],
      [
        'commentsViewMode=COMMENTS_VIEW_MODE_OMITTED',
        'Comments view mode may only be specified if tabs content is also requested.',
      ],
    ] as [string, string][]) {
      const answer = await read(`?${query}`)
      assert.deepEqual([answer.status, said(answer)], [400, want], query)
    }

    const replace = { replaceAllText: { containsText: { text: 'hi' }, replaceText: 'bye' } }
    const batch = `${one}:batchUpdate?fields=`
    for (const fields of [
      'replies.noSuchField',
      'replies.replaceAllText.noSuchField',
      'replies(replaceAllText(occurrencesChanged)),suggestionResponses.noSuchField',
    ]) {
      const refused = await post(batch + fields, 'default', { requests: [replace] })
      assert.deepEqual([refused.status, said(refused)], [400, invalid], fields)
      assert.deepEqual((await read('')).body, whole, fields)
    }
    const changed = await post(batch + 'replies.replaceAllText.occurrencesChanged', 'default', {
      requests: [replace],
    })
    assert.deepEqual(changed.body, { replies: [{ replaceAllText: { occurrencesChanged: 1 } }] })

    const drive = `${home.endpoint}/drive/v3/files`
    const kind = async (mimeType: string): Promise<string> =>
      String(obj((await post(drive, 'default', { name: 'Other', mimeType })).body).id)
    for (const [id, want] of [
      ['nosuchdocument12345', [404, 'Requested entity was not found.']],
      [await kind(SHEET_MIME), [404, 'Requested entity was not found.']],
      [
        await kind('application/vnd.google-apps.presentation'),
        [404, 'Requested entity was not found.'],
      ],
      [await kind('text/plain'), [400, 'Request contains an invalid argument.']],
      [await kind(FOLDER_MIME), [400, 'Request contains an invalid argument.']],
    ] as [string, [number, string]][]) {
      const got = await api(`${at}/${id}`, 'default')
      assert.deepEqual([got.status, said(got)], want)
      const sent = await post(`${at}/${id}:batchUpdate`, 'default', { requests })
      assert.deepEqual([sent.status, said(sent)], want)
    }
    const nowhere = await post(`${at}/nosuchdocument12345:batchUpdate`, 'default', { requests: [] })
    assert.deepEqual([nowhere.status, said(nowhere)], [404, 'Requested entity was not found.'])
    process.stdout.write('  ok   docs reads: titles, queries, masks, other files\n')
  } finally {
    await home.close()
  }
}

// A Docs request must point inside the text: Google refuses any other, by the
// messages live Docs gave, and then writes none of the batch.
// Styled text, by the rules the Docs API reference states for updateTextStyle.
async function testDocsStyles(): Promise<void> {
  const home = await start(gwsSim, { fixtureRoot: FIXTURES })
  try {
    const at = home.endpoint
    const text = 'Rent due\nPay Ann'
    const style = (range: [number, number], textStyle: Obj, fields: string): Obj => ({
      updateTextStyle: {
        range: { startIndex: range[0], endIndex: range[1] },
        textStyle,
        fields,
      },
    })
    const bold = style([1, 5], { bold: true }, 'bold')
    const insert = (index: number, put: string): Obj => ({
      insertText: { text: put, location: { index } },
    })
    const swap = (needle: string, replaceText: string): Obj => ({
      replaceAllText: { containsText: { text: needle }, replaceText },
    })
    const runsOf = async (url: string): Promise<JsonValue[]> => {
      const doc = obj((await api(url, 'default')).body)
      return arr(obj(doc.body).content)
        .flatMap((block) => arr(obj(obj(block).paragraph).elements))
        .map((element) => {
          const { startIndex, endIndex, textRun } = obj(element)
          const { content, textStyle } = obj(textRun)
          assert.equal(Number(endIndex) - Number(startIndex), String(content).length)
          return [content ?? null, textStyle ?? null]
        })
    }
    const make = async (
      requests: JsonValue,
    ): Promise<[string, { status: number; body: JsonValue }]> => {
      const made = await post(`${at}/v1/documents`, 'default', { title: 'Styles' })
      const url = `${at}/v1/documents/${String(obj(made.body).documentId)}`
      const seeded = { requests: [insert(1, text)] }
      assert.equal((await post(`${url}:batchUpdate`, 'default', seeded)).status, 200)
      return [url, await post(`${url}:batchUpdate`, 'default', { requests })]
    }
    const plain = ['Pay Ann\n', {}]
    const B = { bold: true }
    const georgia = { fontFamily: 'Georgia', weight: 400 }
    const red = { color: { rgbColor: { red: 1 } } }
    const url = { url: 'https://acme.test' }
    const blue = { color: { rgbColor: { red: 0.06666667, green: 0.33333334, blue: 0.8 } } }
    const linked = { underline: true, foregroundColor: blue, link: url }
    const other = { url: 'https://other.test' }
    const relinked = { ...linked, link: other }
    const link = (range: [number, number], to: Obj = url): Obj => style(range, { link: to }, 'link')
    const font = (weight?: number): Obj =>
      style(
        [1, 5],
        {
          weightedFontFamily: {
            fontFamily: 'Georgia',
            ...(weight === undefined ? {} : { weight }),
          },
        },
        'weightedFontFamily',
      )
    const cut = (startIndex: number, endIndex: number): Obj => ({
      deleteContentRange: { range: { startIndex, endIndex } },
    })
    const due = [' due\n', {}]
    // Each answer is live Docs', of 2026-12-31.
    const cases: [string, Obj[], JsonValue[]][] = [
      ['bold', [bold], [['Rent', B], [' due\n', {}], plain]],
      [
        'a field the mask leaves out',
        [style([1, 5], { bold: true, italic: true }, 'bold')],
        [['Rent', B], [' due\n', {}], plain],
      ],
      [
        'a field reset',
        [bold, style([1, 3], {}, 'bold')],
        [['Re', {}], ['nt', B], [' due\n', {}], plain],
      ],
      [
        'the style text has unasked',
        [bold, style([1, 5], { bold: false }, 'bold')],
        [['Rent due\n', {}], plain],
      ],
      [
        'every field',
        [bold, style([1, 5], { italic: true }, '*')],
        [['Rent', { italic: true }], [' due\n', {}], plain],
      ],
      [
        'two styles that overlap',
        [bold, style([3, 7], { italic: true }, 'italic')],
        [
          ['Re', B],
          ['nt', { bold: true, italic: true }],
          [' d', { italic: true }],
          ['ue\n', {}],
          plain,
        ],
      ],
      [
        'across paragraphs',
        [style([6, 13], B, 'bold')],
        [
          ['Rent ', {}],
          ['due\n', B],
          ['Pay', B],
          [' Ann\n', {}],
        ],
      ],
      [
        'to the very end',
        [style([14, 18], B, 'bold')],
        [
          ['Rent due\n', {}],
          ['Pay ', {}],
          ['Ann\n', B],
        ],
      ],
      ['text put after bold', [bold, insert(5, 'al')], [['Rental', B], [' due\n', {}], plain]],
      ['text put at the start', [bold, insert(1, '> ')], [['> Rent', B], [' due\n', {}], plain]],
      [
        'bold cut short',
        [bold, { deleteContentRange: { range: { startIndex: 3, endIndex: 7 } } }],
        [['Re', B], ['ue\n', {}], plain],
      ],
      [
        'bold text replaced',
        [bold, swap('Rent', 'Deposit')],
        [['Deposit', B], [' due\n', {}], plain],
      ],
      [
        'text before bold replaced',
        [style([6, 9], B, 'bold'), swap('Rent', 'Fee')],
        [['Fee ', {}], ['due\n', B], plain],
      ],
      [
        'a color, a size and a font',
        [
          style(
            [1, 5],
            {
              fontSize: { magnitude: 14, unit: 'PT' },
              foregroundColor: { color: { rgbColor: { red: 1, green: 0 } } },
              weightedFontFamily: { fontFamily: 'Georgia' },
            },
            'foregroundColor,fontSize,weightedFontFamily',
          ),
        ],
        [
          [
            'Rent',
            {
              foregroundColor: red,
              fontSize: { magnitude: 14, unit: 'PT' },
              weightedFontFamily: georgia,
            },
          ],
          [' due\n', {}],
          plain,
        ],
      ],
      [
        'a link, never on a newline',
        [style([6, 13], { link: url }, 'link')],
        [
          ['Rent ', {}],
          ['due', linked],
          ['\n', {}],
          ['Pay', linked],
          [' Ann\n', {}],
        ],
      ],
      [
        'a link not underlined',
        [style([1, 5], { link: url }, 'link,underline')],
        [['Rent', { foregroundColor: blue, link: url }], [' due\n', {}], plain],
      ],
      [
        'a link taken off',
        [bold, style([5, 9], { link: url }, 'link'), style([5, 9], {}, 'link')],
        [['Rent', B], due, plain],
      ],
      [
        'a new line inside a link',
        [style([1, 5], { link: url }, 'link'), insert(3, '\n')],
        [['Re', linked], ['\n', {}], ['nt', linked], [' due\n', {}], plain],
      ],
      [
        'a link over part of another',
        [bold, style([1, 7], { link: url }, 'link'), style([3, 6], { link: other }, 'link')],
        [['Rent', { ...B, ...relinked }], [' d', relinked], ['ue\n', {}], plain],
      ],
      [
        'every field but a link',
        [style([1, 5], { link: url }, '*')],
        [['Rent', { link: url }], due, plain],
      ],
      [
        'a link on colored text',
        [style([1, 5], { foregroundColor: red }, 'foregroundColor'), link([1, 5])],
        [['Rent', linked], due, plain],
      ],
      [
        'a link and its color',
        [style([1, 5], { link: url, foregroundColor: red }, 'link,foregroundColor')],
        [['Rent', { ...linked, foregroundColor: red }], due, plain],
      ],
      ['a link off bold text', [bold, link([1, 5]), link([1, 5], {})], [['Rent', B], due, plain]],
      [
        'a link that was not there',
        [style([1, 5], { underline: true }, 'underline'), link([1, 5], {})],
        [['Rent', { underline: true }], due, plain],
      ],
      [
        'an empty address',
        [link([1, 3]), style([1, 5], { bold: true, link: { url: '' } }, 'link,bold')],
        [['Re', { ...B, ...linked }], ['nt', B], due, plain],
      ],
      [
        'a link to a tab',
        [link([1, 5], { tabId: 't.0' })],
        [['Rent', { ...linked, link: { tabId: 't.0' } }], due, plain],
      ],
      [
        'text in a link',
        [link([1, 5]), insert(3, 'a\nb')],
        [['Rea\n', linked], ['bnt', linked], due, plain],
      ],
      [
        'text on a new line in a link',
        [bold, link([1, 5]), insert(3, '\na')],
        [
          ['Re', { ...B, ...linked }],
          ['\n', {}],
          ['a', {}],
          ['nt', { ...B, ...linked }],
          due,
          plain,
        ],
      ],
      [
        'text after a link',
        [bold, link([1, 5]), insert(5, 'al')],
        [['Rent', { ...B, ...linked }], ['al due\n', {}], plain],
      ],
      [
        'text after a link in bold',
        [style([1, 9], B, 'bold'), link([1, 5]), insert(5, 'al')],
        [['Rent', { ...B, ...linked }], ['al due\n', B], plain],
      ],
      [
        'text before a link',
        [style([1, 9], B, 'bold'), link([1, 5]), insert(1, 'X')],
        [['X', {}], ['Rent', { ...B, ...linked }], [' due\n', B], plain],
      ],
      [
        'text between links',
        [link([1, 3]), link([3, 5], other), insert(3, 'X')],
        [['Re', linked], ['X', {}], ['nt', relinked], due, plain],
      ],
      ['a link replaced', [link([1, 5]), swap('Rent', 'Fee')], [['Fee', linked], due, plain]],
      [
        'up to the end of a paragraph',
        [style([6, 9], { ...B, link: url }, 'bold,link')],
        [['Rent ', {}], ['due', { ...B, ...linked }], ['\n', B], plain],
      ],
      [
        'up to the end of the text',
        [style([14, 17], B, 'bold'), insert(17, 'a')],
        [
          ['Rent due\n', {}],
          ['Pay ', {}],
          ['Anna\n', B],
        ],
      ],
      [
        'a new paragraph after a bold one',
        [style([1, 10], B, 'bold'), insert(10, 'XX')],
        [
          ['Rent due\n', B],
          ['XXPay Ann\n', {}],
        ],
      ],
      [
        'a new start of a bold paragraph',
        [style([10, 13], B, 'bold'), insert(10, 'XX')],
        [
          ['Rent due\n', {}],
          ['XXPay', B],
          [' Ann\n', {}],
        ],
      ],
      [
        'text in place of bold text',
        [style([3, 5], B, 'bold'), cut(3, 5), insert(3, 'XX')],
        [['Re', {}], ['XX', B], due, plain],
      ],
      [
        'text in place of a link',
        [link([3, 5]), cut(3, 5), insert(3, 'XX')],
        [['ReXX due\n', {}], plain],
      ],
      [
        'text in place of bold text, later on',
        [style([3, 5], B, 'bold'), cut(3, 5), insert(3, 'XX'), insert(3, 'YY')],
        [['ReYY', {}], ['XX', B], due, plain],
      ],
      ['a bold font', [font(700)], [['Rent', { ...B, weightedFontFamily: georgia }], due, plain]],
      [
        'a bold font made plain',
        [font(700), style([1, 5], {}, 'bold')],
        [['Rent', { weightedFontFamily: georgia }], due, plain],
      ],
      [
        'a font on bold text',
        [bold, font()],
        [['Rent', { weightedFontFamily: georgia }], due, plain],
      ],
      [
        'bold on a font of some weight',
        [font(500), bold],
        [['Rent', { ...B, weightedFontFamily: georgia }], due, plain],
      ],
      [
        'a font reset on bold text',
        [bold, style([1, 5], {}, 'weightedFontFamily')],
        [['Rent', B], due, plain],
      ],
      [
        'a font of some weight, not bold',
        [font(500), style([1, 5], { bold: false }, 'bold')],
        [['Rent', { weightedFontFamily: { ...georgia, weight: 500 } }], due, plain],
      ],
      [
        'half an emoji',
        [insert(1, '😀'), style([1, 2], B, 'bold')],
        [['?', B], ['?Rent due\n', {}], plain],
      ],
      [
        'both halves of an emoji',
        [insert(1, '😀'), style([1, 2], B, 'bold'), style([2, 3], B, 'bold')],
        [['😀', B], ['Rent due\n', {}], plain],
      ],
      [
        'a link the mask leaves out',
        [style([1, 5], { bold: true, link: { headingId: 'h.1' } }, 'bold')],
        [['Rent', B], [' due\n', {}], plain],
      ],
    ]
    cases.push(
      [
        'a heading with an empty line below',
        [insert(5, '\n\n'), style([1, 6], B, 'bold')],
        [['Rent\n', B], ['\n', {}], [' due\n', {}], plain],
      ],
      [
        'text by the place of bold text',
        [bold, cut(1, 5), insert(2, 'XX')],
        [[' XXdue\n', {}], plain],
      ],
      ...[700, 450].map((weight): (typeof cases)[number] => [
        `a weight of ${String(weight)} its mask leaves out`,
        [
          style(
            [1, 5],
            { weightedFontFamily: { ...georgia, weight } },
            'weightedFontFamily.fontFamily',
          ),
        ],
        [['Rent', { weightedFontFamily: georgia }], due, plain],
      ]),
      [
        'a kind of link the style has not',
        [link([1, 5]), style([2, 3], { link: other }, 'link.tabId')],
        [['Rent', linked], due, plain],
      ],
      [
        'a kind of link plain text has not',
        [style([1, 5], { link: url }, 'link.headingId')],
        [['Rent due\n', {}], plain],
      ],
      [
        'an address taken off by its name',
        [link([1, 5]), style([1, 5], {}, 'link.url')],
        [['Rent due\n', {}], plain],
      ],
    )
    const addresses = [
      ['acme.test', 'http://acme.test'],
      ['acme.test:80/x', 'http://acme.test:80/x'],
      ['/a/b', 'http:///a/b'],
      ['ann@acme.test', 'http://ann@acme.test'],
      ['mailto:ann@acme.test', 'mailto:ann@acme.test'],
      ['localhost:3000', 'localhost:3000'],
      ['HTTPS://Acme.TEST', 'HTTPS://Acme.TEST'],
      [' https://a.test ', ' https://a.test '],
      ['#h', '#h'],
    ]
    for (const [sent, kept] of addresses)
      cases.push([
        `a link to ${String(sent)}`,
        [link([1, 5], { url: sent ?? '' })],
        [['Rent', { ...linked, link: { url: kept ?? '' } }], due, plain],
      ])
    for (const [what, requests, want] of cases) {
      const [doc, answer] = await make(requests)
      assert.equal(answer.status, 200, `${what}: ${JSON.stringify(answer.body)}`)
      assert.deepEqual(await runsOf(doc), want, what)
    }

    const refused: [string, Obj, string][] = [
      [
        'no fields',
        style([1, 5], B, ''),
        "At least one field must be listed in 'fields'. (Use '*' to indicate all fields.)",
      ],
      ['an unknown field', style([1, 5], B, 'bald'), 'Invalid field: bald'],
      [
        'a font of no name',
        style([1, 5], { weightedFontFamily: { weight: 700 } }, 'weightedFontFamily'),
        'Invalid `weighted_font_family.font_family`. Must provide a valid font family.',
      ],
      [
        'a weight there is none of',
        style(
          [1, 5],
          { weightedFontFamily: { fontFamily: 'Georgia', weight: 450 } },
          'weightedFontFamily',
        ),
        'Font weight 450 is not supported.',
      ],
      [
        'no range',
        { updateTextStyle: { textStyle: B, fields: 'bold' } },
        'Update text style requests must specify an update range.',
      ],
      [
        'a link to no heading',
        link([1, 5], { headingId: 'h.1' }),
        'Cannot link to an invalid heading ID.',
      ],
      [
        'a link to no bookmark',
        link([1, 5], { bookmark: { id: 'b.1', tabId: 't.0' } }),
        'Cannot link to an invalid bookmark ID.',
      ],
      ['a link to no tab', link([1, 5], { tabId: 't.9' }), 'Cannot link to an invalid tab ID.'],
      ['an empty range', style([3, 3], B, 'bold'), 'The range should not be empty.'],
      [
        'a range past the end',
        style([3, 40], B, 'bold'),
        'Index 39 must be less than the end index of the referenced segment, 18.',
      ],
    ]
    for (const [what, request, why] of refused) {
      const [doc, answer] = await make([bold, request])
      assert.equal(answer.status, 400, what)
      assert.equal(
        obj(obj(answer.body).error).message,
        `Invalid requests[1].updateTextStyle: ${why}`,
        what,
      )
      assert.deepEqual(await runsOf(doc), [['Rent due\n', {}], plain], `${what}: styles nothing`)
    }
    // Styles outlive the state a new row makes the sim read again, and a copy has its own.
    const [doc] = await make([bold])
    const id = doc.split('/').at(-1) ?? ''
    const copied = await post(`${at}/drive/v3/files/${id}/copy`, 'default', { name: 'Copy' })
    const copy = `${at}/v1/documents/${String(obj(copied.body).id)}`
    await post(`${doc}:batchUpdate`, 'default', { requests: [style([1, 5], {}, 'bold')] })
    const now = '2026-03-01T00:00:00.000Z'
    const row = {
      id: 'later',
      name: 'later.txt',
      mimeType: 'text/plain',
      createdTime: now,
      modifiedTime: now,
    }
    const added = await post(`${at}/_world/rows`, 'default', { driveFiles: [row] })
    assert.equal(added.status, 200, JSON.stringify(added.body))
    assert.deepEqual(await runsOf(doc), [['Rent due\n', {}], plain])
    assert.deepEqual(await runsOf(copy), [['Rent', B], [' due\n', {}], plain])
    process.stdout.write('  ok   docs styles: runs, masks, links, edits, reload\n')
  } finally {
    await home.close()
  }
}

async function testDocsPositions(): Promise<void> {
  const home = await start(gwsSim, { fixtureRoot: FIXTURES })
  try {
    const at = home.endpoint
    // Nine UTF-16 units, so the body's last newline is at 10 and it ends at 11.
    const text = 'ab😀cd\nef'
    const insert = (more: Obj): Obj => ({ insertText: { text: 'X', ...more } })
    const into = (index: number): Obj => insert({ location: { index } })
    const cut = (startIndex: number, endIndex: number): Obj => ({
      deleteContentRange: { range: { startIndex, endIndex } },
    })
    const outside = (n: number, end = 11): string =>
      `Index ${String(n)} must be less than the end index of the referenced segment, ${String(end)}.`
    const place = (location: JsonValue): Obj => insert({ location })
    const range = (more: Obj): Obj => ({ deleteContentRange: { range: more } })
    const put = 'Invalid requests[0].insertText: '
    const drop = 'Invalid requests[0].deleteContentRange: '
    const noParagraph =
      `${put}The insertion index must be inside the bounds of an existing paragraph. ` +
      'You can still create new paragraphs by inserting newlines.'
    const inCluster = `${put}The insertion index cannot be within a grapheme cluster.`
    const negative = 'Index must be greater than or equal to 0.'
    const noPlace = `${put}No insertion location set.`
    const noText = `${put}Insert text requests must specify text to insert.`
    const empty = `${drop}The range should not be empty.`
    const reversed = `${drop}Invalid range: end index cannot be less than start index`
    const bounds = `${drop}Invalid range: must contain a start and end index`
    const splits = `${drop}Invalid deletion range. Cannot delete the requested range.`
    const section = `${drop}Cannot operate on the first section break in the document.`
    const badTab = 'Cannot apply request to an invalid tab ID.'
    const badSegment =
      'Segment with ID nope was not found. If a segment ID is provided, it must be a header, ' +
      'footer or footnote ID. Use an empty segment ID to reference the body.'
    const none = 'Must specify at least one request.'
    const noInt = (sent: string): string =>
      `Invalid value at 'requests[0].insert_text.location.index' (TYPE_INT32), ${sent}`
    const already = (at: string, name: string, second: string): string =>
      `Invalid value at '${at}' (oneof), oneof field '${name}' is already set. Cannot set '${second}'`
    const unknownName = (name: string, at: string): string =>
      `Invalid JSON payload received. Unknown name "${name}" at '${at}': Cannot find field.`
    // What Google Docs answered each of these on 2026-12-28.
    const cases: [string, JsonValue, string | { text: string }][] = [
      ['the start', [into(1)], { text: 'Xab😀cd\nef' }],
      ['before the emoji', [into(3)], { text: 'abX😀cd\nef' }],
      ['after the emoji', [into(5)], { text: 'ab😀Xcd\nef' }],
      ['before the last newline', [into(10)], { text: 'ab😀cd\nefX' }],
      ['the end', [insert({ endOfSegmentLocation: {} })], { text: 'ab😀cd\nefX' }],
      ['before the first paragraph', [into(0)], noParagraph],
      ['a location with no index', [place({})], noParagraph],
      ['a null index', [place({ index: null })], noParagraph],
      ['a negative index', [into(-1)], `${put}${negative}`],
      ['past the last newline', [into(11)], `${put}${outside(11)}`],
      ['far past the end', [into(500)], `${put}${outside(500)}`],
      ['inside the emoji', [into(4)], inCluster],
      ['nowhere', [insert({})], noPlace],
      ['a null place', [insert({ location: null })], noPlace],
      ['neither place nor text', [{ insertText: {} }], noPlace],
      [
        'two places',
        [insert({ location: { index: 1 }, endOfSegmentLocation: {} })],
        already('requests[0].insert_text', 'insertion_location', 'endOfSegmentLocation'),
      ],
      ['no text', [{ insertText: { location: { index: 1 } } }], noText],
      ['empty text', [{ insertText: { text: '', location: { index: 1 } } }], noText],
      [
        'text that is a number',
        [{ insertText: { text: 5, location: { index: 1 } } }],
        "Invalid value at 'requests[0].insert_text.text' (TYPE_STRING), 5",
      ],
      ['a tab the document has not', [place({ index: 500, tabId: 'nope' })], `${put}${badTab}`],
      ['a segment it has not', [place({ index: 1, segmentId: 'nope' })], `${put}${badSegment}`],
      [
        'the end of a segment it has not',
        [insert({ endOfSegmentLocation: { segmentId: 'nope' } })],
        `${put}${badSegment}`,
      ],
      ['no segment by name', [place({ index: 1, segmentId: '' })], { text: 'Xab😀cd\nef' }],
      ['a whole emoji cut', [cut(3, 5)], { text: 'abcd\nef' }],
      ['a newline cut', [cut(6, 8)], { text: 'ab😀cef' }],
      ['all the text cut', [cut(1, 10)], { text: '' }],
      ['a cut that ends in the emoji', [cut(1, 4)], splits],
      ['a cut that starts in the emoji', [cut(4, 6)], splits],
      [
        'the last newline cut',
        [cut(8, 11)],
        `${drop}The range cannot include the newline character at the end of the segment.`,
      ],
      ['a cut past the end', [cut(8, 12)], `${drop}${outside(11)}`],
      ['a cut that starts past the end', [cut(50, 60)], `${drop}${outside(50)}`],
      ['an empty cut past the end', [cut(50, 50)], `${drop}${outside(50)}`],
      ['a cut of more than there is', [cut(0, 500)], `${drop}${outside(499)}`],
      ['an empty cut', [cut(3, 3)], empty],
      ['an empty cut before the text', [cut(0, 0)], empty],
      ['a cut that ends before it starts', [cut(5, 3)], reversed],
      ['a cut from the end to a negative index', [cut(500, -1)], reversed],
      ['a cut from a negative index', [cut(-1, 2)], `${drop}${negative}`],
      ['a cut from before the text', [cut(0, 3)], section],
      [
        'a cut with no range',
        [{ deleteContentRange: {} }],
        `${drop}Delete content range requests must include a range to delete.`,
      ],
      ['a cut with no start', [range({ endIndex: 3 })], bounds],
      ['a cut with a null end', [range({ startIndex: 1, endIndex: null })], bounds],
      [
        'a cut in a tab the document has not',
        [range({ startIndex: 1, endIndex: 2, tabId: 'nope' })],
        `${drop}${badTab}`,
      ],
      [
        'a cut in a segment it has not',
        [range({ startIndex: 1, endIndex: 2, segmentId: 'nope' })],
        `${drop}${badSegment}`,
      ],
      [
        'a replacement of nothing',
        [{ replaceAllText: { containsText: { text: '' }, replaceText: 'X' } }],
        'Invalid requests[0].replaceAllText: The substring match text should not be empty',
      ],
      ['a second request, by what the first wrote', [into(1), into(11)], { text: 'Xab😀cd\nefX' }],
      [
        'a bad request after a good one',
        [into(1), into(500)],
        `Invalid requests[1].insertText: ${outside(500, 12)}`,
      ],
      ['an index sent as text', [place({ index: '3' })], { text: 'abX😀cd\nef' }],
      ['an index with a leading zero', [place({ index: '01' })], { text: 'Xab😀cd\nef' }],
      ['an index with a space', [place({ index: ' 1' })], noInt('" 1"')],
      ['an index with a point', [place({ index: '1.0' })], noInt('"1.0"')],
      ['a fraction', [into(1.5)], noInt('1.5')],
      ['an index that is a flag', [place({ index: true })], noInt('true')],
      ['a null field', [{ ...into(1), deleteContentRange: null }], { text: 'Xab😀cd\nef' }],
      [
        'names in snake case',
        [
          { insert_text: { text: 'X', end_of_segment_location: {} } },
          { delete_content_range: { range: { start_index: 1, end_index: 2 } } },
        ],
        { text: 'b😀cd\nefX' },
      ],
      [
        'a field Google has not',
        [{ insertText: { text: 'X', location: { index: 1 }, nope: 1 } }],
        unknownName('nope', 'requests[0].insert_text'),
      ],
      ['a kind Google has not', [{ nonsense: {} }], unknownName('nonsense', 'requests[0]')],
      [
        'two kinds in one request',
        [{ ...into(1), ...cut(1, 2) }],
        already('requests[0]', 'request', 'deleteContentRange'),
      ],
      ['one request that is no list', into(1), { text: 'Xab😀cd\nef' }],
      ['a request of no kind', [{}], 'Invalid requests[0]: No request set.'],
      ['a null request', [null], none],
      ['an empty batch', [], none],
      ['no batch', null, none],
      // With two things wrong, the one Google names.
      [
        'a bad tab and segment',
        [place({ index: 1, tabId: 'no', segmentId: 'nope' })],
        `${put}${badTab}`,
      ],
      ['a bad segment and index', [place({ index: 99, segmentId: 'nope' })], `${put}${badSegment}`],
      [
        'a negative index in a bad segment',
        [place({ index: -1, segmentId: 'nope' })],
        `${put}${negative}`,
      ],
      [
        'no text for a bad tab',
        [{ insertText: { location: { index: 1, tabId: 'no' } } }],
        `${put}${badTab}`,
      ],
      [
        'no text for a bad segment',
        [{ insertText: { location: { index: 1, segmentId: 'nope' } } }],
        noText,
      ],
      ['no text at a negative index', [{ insertText: { location: { index: -1 } } }], noText],
      ['no bounds in a bad tab', [range({ tabId: 'no' })], `${drop}${badTab}`],
      [
        'a reversed cut in a bad segment',
        [range({ startIndex: 3, endIndex: 2, segmentId: 'nope' })],
        reversed,
      ],
      [
        'a negative cut in a bad segment',
        [range({ startIndex: -1, endIndex: 2, segmentId: 'nope' })],
        `${drop}${negative}`,
      ],
      [
        'a cut past the end of a bad segment',
        [range({ startIndex: 50, endIndex: 60, segmentId: 'nope' })],
        `${drop}${badSegment}`,
      ],
      ['an empty cut at a negative index', [cut(-1, -1)], `${drop}${negative}`],
      ['a cut of the whole document', [cut(0, 11)], section],
      [
        'a cut from inside the emoji to the end',
        [cut(4, 11)],
        `${drop}The range cannot include the newline character at the end of the segment.`,
      ],
      [
        'a replacement of nothing in a bad tab',
        [{ replaceAllText: { containsText: { text: '' }, tabsCriteria: { tabIds: ['nope'] } } }],
        'Invalid requests[0].replaceAllText: The substring match text should not be empty',
      ],
      // Every request says what it is and where before the first is applied.
      ['a bad index, then no kind', [into(500), {}], 'Invalid requests[1]: No request set.'],
      [
        'a bad index, then no place',
        [into(500), insert({})],
        'Invalid requests[1].insertText: No insertion location set.',
      ],
      [
        'a bad index, then no text',
        [into(500), { insertText: { location: { index: 1 } } }],
        `${put}${outside(500)}`,
      ],
      ['an index with a plus', [place({ index: '+1' })], { text: 'Xab😀cd\nef' }],
      ['an index with an exponent', [place({ index: '1e0' })], noInt('"1e0"')],
      [
        'characters Docs drops',
        [
          insert({
            text: '1\u00002\u00083\t4\u000b5\f6\r7\r\n8\u001f9\u007f\ue000A\uf8ffB',
            location: { index: 1 },
          }),
        ],
        { text: '123\t4\u000b567\n89\u007fABab😀cd\nef' },
      ],
      [
        'a replacement with characters Docs drops',
        [{ replaceAllText: { containsText: { text: 'cd' }, replaceText: 'x\u0000\r\ny\u000b' } }],
        { text: 'ab😀x\ny\u000b\nef' },
      ],
      [
        'nothing but those',
        [insert({ text: '\u0000', location: { index: 1 } })],
        { text: 'ab😀cd\nef' },
      ],
      [
        'half an emoji',
        [insert({ text: '\ud83d', location: { index: 1 } })],
        { text: '\ufffdab😀cd\nef' },
      ],
      // Live Docs answers this one 500, `Internal error encountered.`
      [
        'a replacement in a tab the document has not',
        [
          {
            replaceAllText: {
              containsText: { text: 'a' },
              replaceText: 'X',
              tabsCriteria: { tabIds: ['t.0', 'nope'] },
            },
          },
        ],
        `Invalid requests[0].replaceAllText: ${badTab}`,
      ],
      // These two Google takes, and this sim says it does not.
      ['a kind not kept', [{ insertPageBreak: {} }], 'Unsupported request: insertPageBreak'],
      [
        'a search by pattern',
        [{ replaceAllText: { containsText: { text: 'a', searchByRegex: true } } }],
        'Unsupported request: replaceAllText with searchByRegex',
      ],
    ]
    for (const [where, requests, want] of cases) {
      const made = await post(`${at}/v1/documents`, 'default', { title: 'Positions' })
      const url = `${at}/v1/documents/${String(obj(made.body).documentId)}`
      const seeded = await post(`${url}:batchUpdate`, 'default', {
        requests: [{ insertText: { text, location: { index: 1 } } }],
      })
      assert.equal(seeded.status, 200)
      const answer = await post(`${url}:batchUpdate`, 'default', { requests })
      const doc = obj((await api(url, 'default')).body)
      const held = arr(obj(doc.body).content)
        .flatMap((block) => arr(obj(obj(block).paragraph).elements))
        .map((run) => String(obj(obj(run).textRun).content))
        .join('')
      if (typeof want === 'string') {
        assert.equal(answer.status, 400, where)
        assert.equal(obj(obj(answer.body).error).message, want, where)
        assert.equal(held, `${text}\n`, `${where}: writes nothing`)
        assert.equal(doc.revisionId, 'rev-1', where)
      } else {
        assert.equal(answer.status, 200, `${where}: ${JSON.stringify(answer.body)}`)
        assert.equal(held, `${want.text}\n`, where)
      }
    }

    // No tab named is no tab searched, and an empty name is the first tab.
    for (const [tabsCriteria, changed] of [
      [null, 1],
      [{}, undefined],
      [{ tabIds: [] }, undefined],
      [{ tabIds: [''] }, 1],
      [{ tabIds: ['t.0'] }, 1],
    ] as [JsonValue, number | undefined][]) {
      const tabs = await post(`${at}/v1/documents`, 'default', { title: 'Tabs' })
      const answer = await post(
        `${at}/v1/documents/${String(obj(tabs.body).documentId)}:batchUpdate`,
        'default',
        {
          requests: [
            insert({ text: 'a', location: { index: 1 } }),
            { replaceAllText: { containsText: { text: 'a' }, replaceText: 'x', tabsCriteria } },
          ],
        },
      )
      const reply = changed === undefined ? {} : { occurrencesChanged: changed }
      assert.deepEqual(
        arr(obj(answer.body).replies)[1],
        { replaceAllText: reply },
        JSON.stringify(tabsCriteria),
      )
    }

    // A flag may come as text or as a number, in Sheets as well.
    for (const [matchCase, status, changed] of [
      ['true', 200, undefined],
      ['TRUE', 200, undefined],
      ['yes', 200, undefined],
      [1, 200, undefined],
      ['false', 200, 1],
      ['0', 200, 1],
      [0, 200, 1],
      [null, 200, 1],
      ['', 400, undefined],
      ['maybe', 400, undefined],
    ] as [JsonValue, number, number | undefined][]) {
      const flags = await post(`${at}/v1/documents`, 'default', { title: 'Flags' })
      const answer = await post(
        `${at}/v1/documents/${String(obj(flags.body).documentId)}:batchUpdate`,
        'default',
        {
          requests: [
            insert({ text: 'ab', location: { index: 1 } }),
            { replaceAllText: { containsText: { text: 'AB', matchCase }, replaceText: 'x' } },
          ],
        },
      )
      assert.equal(answer.status, status, `matchCase ${JSON.stringify(matchCase)}`)
      if (status === 200)
        assert.deepEqual(obj(answer.body).replies, [
          {},
          { replaceAllText: changed === undefined ? {} : { occurrencesChanged: changed } },
        ])
    }

    // Sheets reads a whole number sent as text by the same rule.
    const book = await post(`${at}/v4/spreadsheets`, 'default', {})
    const sheet = `${at}/v4/spreadsheets/${String(obj(book.body).spreadsheetId)}:batchUpdate`
    for (const [rowCount, status] of [
      ['50', 200],
      ['050', 200],
      ['50.0', 400],
      [' 50', 400],
    ]) {
      const properties = { sheetId: 0, gridProperties: { rowCount: rowCount ?? null } }
      const requests = [
        { updateSheetProperties: { properties, fields: 'gridProperties.rowCount' } },
      ]
      const answer = await post(sheet, 'default', { requests })
      assert.equal(answer.status, status, `rowCount ${JSON.stringify(rowCount)}`)
    }

    // Text goes in between characters as a reader sees them; a cut may split all but an emoji's pair.
    const clusters = 'e\u0301x 👨\u200d👩y 🇻🇳z👍🏽w'
    const joined = await post(`${at}/v1/documents`, 'default', { title: 'Clusters' })
    const batch = `${at}/v1/documents/${String(obj(joined.body).documentId)}:batchUpdate`
    assert.equal(
      (
        await post(batch, 'default', {
          requests: [insert({ text: clusters, location: { index: 1 } })],
        })
      ).status,
      200,
    )
    const refused: number[] = []
    for (let index = 1; index <= clusters.length + 1; index += 1) {
      const undo = { deleteContentRange: { range: { startIndex: index, endIndex: index + 1 } } }
      const { status } = await post(batch, 'default', { requests: [into(index), undo] })
      if (status === 400) refused.push(index)
      else assert.equal(status, 200, `text put in at ${String(index)}`)
    }
    assert.deepEqual(refused, [2, 6, 7, 8, 9, 13, 14, 15, 18, 19, 20])
    for (const [from, to, status] of [
      [1, 2, 200],
      [2, 3, 200],
      [5, 8, 200],
      [12, 14, 200],
      [17, 19, 200],
      [6, 10, 400],
    ] as const) {
      const answer = await post(batch, 'default', { requests: [cut(from, to)] })
      assert.equal(answer.status, status, `a cut from ${String(from)} to ${String(to)}`)
      if (status === 400) continue
      const all = {
        deleteContentRange: {
          range: { startIndex: 1, endIndex: clusters.length + 1 - (to - from) },
        },
      }
      assert.equal(
        (
          await post(batch, 'default', {
            requests: [all, insert({ text: clusters, location: { index: 1 } })],
          })
        ).status,
        200,
      )
    }

    // A place in another tab is judged by that tab's text.
    const made = await post(`${at}/v1/documents`, 'default', { title: 'Tabs' })
    const documentId = String(obj(made.body).documentId)
    const tab = { documentId, tabId: 't.1', title: 'Two', text: 'abcdef', seq: 1 }
    const loaded = await post(`${at}/_world/rows`, 'default', { docTabs: [tab] })
    assert.equal(loaded.status, 200, JSON.stringify(loaded.body))
    const url = `${at}/v1/documents/${documentId}`
    const within = (index: number, tabId: string): Obj => insert({ location: { index, tabId } })
    const both = [
      within(7, 't.1'),
      { deleteContentRange: { range: { startIndex: 4, endIndex: 8, tabId: 't.1' } } },
    ]
    assert.equal((await post(`${url}:batchUpdate`, 'default', { requests: both })).status, 200)
    const past = await post(`${url}:batchUpdate`, 'default', { requests: [within(5, 't.1')] })
    assert.ok(String(obj(obj(past.body).error).message).endsWith(outside(5, 5)))
    const tabs = arr(obj((await api(`${url}?includeTabsContent=true`, 'default')).body).tabs)
    assert.deepEqual(
      tabs.map((one) => JSON.stringify(one).includes('"content":"abc\\n"')),
      [false, true],
    )
    // A replacement that names no tab is made in all of them.
    const all = [
      insert({ text: 'abc', location: { index: 1 } }),
      { replaceAllText: { containsText: { text: 'b' }, replaceText: '#' } },
    ]
    const everywhere = await post(`${url}:batchUpdate`, 'default', { requests: all })
    assert.deepEqual(obj(everywhere.body).replies, [
      {},
      { replaceAllText: { occurrencesChanged: 2 } },
    ])
    const changed = arr(obj((await api(`${url}?includeTabsContent=true`, 'default')).body).tabs)
    assert.deepEqual(
      changed.map((one) => JSON.stringify(one).includes('"content":"a#c\\n"')),
      [true, true],
    )
    process.stdout.write('  ok   docs positions: bounds, emoji, ranges, whole batches\n')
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
    const values = `${home.endpoint}/v4/spreadsheets/${id}/values/Sheet1!A1`
    const write = `${values}?valueInputOption=RAW`
    assert.equal(
      (
        await api(write, 'default', {
          method: 'PUT',
          body: JSON.stringify({ values: [['secret']] }),
        })
      ).status,
      200,
    )
    for (const authorization of ['', 'Bearer nope', 'Basic nope', 'Bearer']) {
      for (const method of ['GET', 'PUT']) {
        const response = await fetch(method === 'PUT' ? write : values, {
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
await testContactChanges()
await testAddressBooks()
await testCalendarSharing()
await testInvitations()
await testGuestCopies()
await testManyGuests()
await testSharedIds()
await testCalendarClashes()
await testInvitationMail()
await testCalendarKinds()
await testCalendarUpkeep()
await testCalendarRows()
await testAuthentication()
await testDocsRevisions()
await testDocsReads()
await testDocsReplace()
await testDocsConversions()
await testDocsPositions()
await testDocsStyles()
passed('gws')
