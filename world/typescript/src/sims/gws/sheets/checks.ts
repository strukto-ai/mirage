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
import { arr, obj } from '../../../engine/json.ts'
import type { JsonValue } from '../../../engine/types.ts'
import { isObj } from '../wire/json.ts'
import { formatNumber, formatText } from './number.ts'
import {
  CONDITIONS,
  FAILED_REQUESTS,
  FORMULAS,
  REFUSED_CALLS,
  REFUSED_REQUESTS,
  TYPED,
} from './recorded.ts'
import { copiedFormula } from './refs.ts'

type Obj = Record<string, JsonValue>

// The numbers, patterns and results of Google's formats guide, its tables and
// the examples beside its tokens.
const PATTERNS: [number, string, string][] = [
  [12345.125, '####.#', '12345.1'],
  [12.34, '000.0000', '012.3400'],
  [12, '#.0#', '12.0'],
  [5.125, '# ???/???', '5   1/8  '],
  [12000, '#,###', '12,000'],
  [1234.56, '$#,##0.00;($#,##0.00)', '$1,234.56'],
  [-1234.56, '$#,##0.00;($#,##0.00)', '($1,234.56)'],
  [1230000, '0.0,,"M"', '1.2M'],
  [1234500000, '0.00e+00', '1.23e+09'],
  [100, '[<=100]"a";0', 'a'],
  [100, '[>=100]"a";0', 'a'],
  [5, '[<>100]"a";0', 'a'],
  [123114.15115, '###0.000;"TEXT: "_(@_)', '123114.151'],
  [-1234, '[Blue]#,##0;[Red]#,##0;[Green]0.0;[Magenta]_(@_)', '1,234'],
  [0, '[Blue]#,##0;[Red]#,##0;[Green]0.0;[Magenta]_(@_)', '0.0'],
  [3, '00.0', '03.0'],
  [12, '##0', '12'],
  [12.4, '???.???', ' 12.4  '],
  [3, '#0.#', '3.'],
  [0.25, '#%', '25%'],
  [12200000, '#0.0,,', '12.2'],
  [0.0000001, '##0.00#E+##', '100.00E-9'],
  [23.25, '0 #/#', '23 1/4'],
  [23.25, '0 #/8', '23 2/8'],
  [23.1, '0 #/3', '23'],
  [10, '\\#0', '#10'],
  [50, '[<100]"Low";[>1000]"High";000', 'Low'],
  [2000, '[<100]"Low";[>1000]"High";000', 'High'],
  [500, '[<100]"Low";[>1000]"High";000', '500'],
  [500, '[<100]"Low";[>1000]"High"', '#####'],
  [1234.5, '[$€]#,##0.00', '€1,234.50'],
  [1234.5, '[$CAD-1009]#,##0.00', 'CAD1,234.50'],
  // What rounding, carrying and grouping make of the same tokens.
  [-1234.5, '#,##0.00', '-1,234.50'],
  [999999.5, '#,##0', '1,000,000'],
  [9999000000, '0.00E+00', '1.00E+10'],
  [0, '0.00E+00', '0.00E+00'],
  [0.5, '.00', '.50'],
  [12.5, '.00', '12.50'],
  [5, '0,000', '0,005'],
  [0.004, '0.00', '0.00'],
  [-0.4, '0', '0'],
  [1e22, '0', '10000000000000000000000'],
  [23.99, '0 #/3', '24'],
  [0.75, '#/# "of it"', '3/4 of it'],
]

/** The checks that need no server. */
export function sheetsDirect(): void {
  for (const [value, pattern, want] of PATTERNS) {
    assert.equal(formatNumber(value, { type: 'NUMBER', pattern }), want, pattern)
  }
  for (const [text, pattern, want] of [
    ['MyText', '###0.000;"TEXT: "_(@_)', 'TEXT:  MyText '],
    ['MyText', '0;0;0;"none"', 'none'],
    ['MyText', '0.00', 'MyText'],
    ['MyText', '@', 'MyText'],
  ] as const) {
    assert.equal(formatText(text, { pattern }), want, pattern)
  }
  // A copied formula's references move with it, but for what `$` pins.
  for (const [from, want] of [
    ['=A1*$B$1+C$2+$D3', '=B3*$B$1+D$2+$D5'],
    ['=SUM(A1:B2)&"A1"', '=SUM(B3:C4)&"A1"'],
    ["='My A1 Tab'!A1+Other!$A1", "='My A1 Tab'!B3+Other!$A3"],
    ['=SUM(A:A)+SUM(1:1)+SUM(A2:A)', '=SUM(B:B)+SUM(3:3)+SUM(B4:B)'],
    ['=LOG10(A1)+Q1_total', '=LOG10(B3)+Q1_total'],
  ] as const) {
    assert.equal(copiedFormula(from, 2, 1), want)
  }
  assert.equal(copiedFormula('=A1+B5', -2, 0), '=#REF!+B3')
  assert.equal(copiedFormula('=SUM($1:$1)', 2, 1), '=SUM($1:$1)')
}

class Client {
  constructor(
    readonly at: string,
    private readonly tenant = 'sheets',
  ) {}

  get headers(): Record<string, string> {
    return { 'x-simworld-tenant': this.tenant, Authorization: 'Bearer gws-integ-token' }
  }

  async send(
    method: string,
    path: string,
    body?: JsonValue,
  ): Promise<{ status: number; body: Obj }> {
    const raw = typeof body === 'string' ? body : JSON.stringify(body)
    const reply = await fetch(`${this.at}/v4/spreadsheets${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...this.headers },
      ...(body === undefined ? {} : { body: raw }),
    })
    return { status: reply.status, body: obj((await reply.json()) as JsonValue) }
  }

  async refusal(method: string, path: string, body?: JsonValue): Promise<string> {
    const reply = await this.send(method, path, body)
    assert.notEqual(reply.status, 200, `${method} ${path} ${JSON.stringify(body)} was accepted`)
    return `${String(reply.status)} ${String(obj(reply.body.error).message)}`
  }

  async made(...titles: string[]): Promise<Book> {
    const sheets = titles.map((title, sheetId) => ({ properties: { title, sheetId } }))
    const { body } = await this.send('POST', '', { properties: { title: 'Checks' }, sheets })
    return new Book(this, String(body.spreadsheetId))
  }
}

class Book {
  constructor(
    readonly client: Client,
    readonly id: string,
  ) {}

  async batch(...requests: JsonValue[]): Promise<Obj[]> {
    const { status, body } = await this.client.send('POST', `/${this.id}:batchUpdate`, { requests })
    assert.equal(status, 200, JSON.stringify(body))
    return arr(body.replies).map(obj)
  }

  refused(...requests: JsonValue[]): Promise<string> {
    return this.client.refusal('POST', `/${this.id}:batchUpdate`, { requests })
  }

  async write(range: string, values: JsonValue, query = ''): Promise<Obj> {
    const { status, body } = await this.client.send(
      'PUT',
      `/${this.id}/values/${encodeURIComponent(range)}?valueInputOption=USER_ENTERED${query}`,
      { values },
    )
    assert.equal(status, 200, JSON.stringify(body))
    return body
  }

  async read(range: string, query = ''): Promise<JsonValue> {
    const path = `/${this.id}/values/${encodeURIComponent(range)}?${query}`
    const { status, body } = await this.client.send('GET', path)
    assert.equal(status, 200, JSON.stringify(body))
    return body.values ?? null
  }

  formulas(range: string): Promise<JsonValue> {
    return this.read(range, 'valueRenderOption=FORMULA')
  }

  async properties(): Promise<Obj[]> {
    const { body } = await this.client.send('GET', `/${this.id}`)
    return arr(body.sheets).map((one) => obj(obj(one).properties))
  }

  async titles(): Promise<JsonValue[]> {
    return (await this.properties()).map((one) => one.title ?? null)
  }
}

// Google's protobuf JSON mapping: what a body may say, and how one that says
// anything else is refused.
async function bodies(client: Client): Promise<void> {
  const book = await client.made('S')
  const put = `/${book.id}/values/S!A1?valueInputOption=RAW`
  const list = 'type.googleapis.com/google.protobuf.ListValue'
  const unknown = (name: string, at: string): string =>
    `400 Invalid JSON payload received. Unknown name "${name}"${at}: Cannot find field.`
  for (const [body, want] of [
    [
      { values: ['a', 'b'] },
      `400 Invalid value at 'data.values[0]' (${list}), "a"\n` +
        `Invalid value at 'data.values[1]' (${list}), "b"`,
    ],
    [{ values: 'a' }, `400 Invalid value at 'data.values' (${list}), "a"`],
    [{ values: { a: 1 } }, unknown('a', " at 'data.values'")],
    [{ value: [['a']] }, unknown('value', " at 'data'")],
    [{ range: 5 }, "400 Invalid value at 'data.range' (TYPE_STRING), 5"],
    [
      { values: [['a', { name: 'x' }]] },
      '400 Invalid values[0][1]: struct_value \t {\n  fields {\n    key: "name"\n    value {\n' +
        '      string_value: "x"\n    }\n  }\n}\n',
    ],
    [
      { values: [[['x']]] },
      '400 Invalid values[0][0]: list_value \t {\n  values {\n    string_value: "x"\n  }\n}\n',
    ],
    [
      { values: [['a'.repeat(50_001)]] },
      '400 Your input contains more than the maximum of 50000 characters in a single cell.',
    ],
  ] as [JsonValue, string][]) {
    assert.equal(await client.refusal('PUT', put, body), want)
    assert.equal(await client.refusal('POST', put.replace('?', ':append?'), body), want)
  }
  const batch = `/${book.id}/values:batchUpdate`
  const entry = { range: 'S!A1', values: ['a'] }
  assert.equal(
    await client.refusal('POST', batch, { valueInputOption: 'RAW', data: [entry] }),
    `400 Invalid value at 'data[0].values[0]' (${list}), "a"`,
  )
  assert.equal(await book.read('S'), null)
  assert.match(await client.refusal('PUT', put, '{"values": [['), /^400 Invalid JSON payload/)
  await book.write('S!A1', [['a'.repeat(50_000)]])

  // A field goes by either of its names, null is absent and an id may be text.
  await book.batch({
    update_sheet_properties: {
      properties: { sheet_id: '0', title: 'Renamed', hidden: null },
      fields: 'title',
    },
  })
  assert.deepEqual(await book.titles(), ['Renamed'])
  const cell = { userEnteredFormat: { bold: true } }
  const repeat = { repeatCell: { range: { sheetId: 0 }, cell, fields: '*' } }
  assert.equal(
    await book.refused(repeat),
    unknown('bold', " at 'requests[0].repeat_cell.cell.user_entered_format'"),
  )
  const rows = { range: { sheetId: 'x', dimension: 'rowz', startIndex: 0.5, endIndex: 2 ** 31 } }
  assert.equal(
    await book.refused({ deleteDimension: rows }),
    '400 Invalid value at \'requests[0].delete_dimension.range.sheet_id\' (TYPE_INT32), "x"\n' +
      "Invalid value at 'requests[0].delete_dimension.range.dimension' " +
      '(type.googleapis.com/google.apps.sheets.v4.Dimension), "rowz"\n' +
      "Invalid value at 'requests[0].delete_dimension.range.start_index' (TYPE_INT32), 0.5\n" +
      "Invalid value at 'requests[0].delete_dimension.range.end_index' (TYPE_INT32), 2147483648",
  )
  assert.match(await client.refusal('PUT', put, [[1]]), /Root element must be a message/)
  const criteria = { 0: { hiddenValues: [5] } }
  for (const [request, want] of [
    [
      { addSheet: { properties: { title: ['a'] } } },
      /"title" at .* is not repeating, cannot start/,
    ],
    [{ addSheet: { properties: { title: { a: 1 } } } }, /\(TYPE_STRING\), Starting an object on a/],
    [{ addSheet: { properties: { hidden: 'true' } } }, /\(TYPE_BOOL\), "true"/],
    [{ setBasicFilter: { filter: { criteria: { abc: {} } } } }, /\(TYPE_INT32\), "abc"/],
    [{ addSheet: { properties: 'x' } }, /\(TYPE_MESSAGE\), "x"/],
    [{ setBasicFilter: { filter: { criteria } } }, /criteria\[0\]\.hidden_values\[0\]' \(TYPE_ST/],
  ] as [JsonValue, RegExp][]) {
    assert.match(await book.refused(request), want)
  }
  const five = { rows: [{ values: [{ userEnteredValue: { numberValue: '5' } }] }], fields: '*' }
  await book.batch({ updateCells: { start: { sheetId: 0, rowIndex: 1 }, ...five } })
  // A null row is no row at all.
  await client.send('PUT', put.replace('S!A1', 'A3'), { values: [null, ['b']] })
  assert.deepEqual(await book.read('A2:A4'), [['5'], ['b']])
  const enums = 'type.googleapis.com/google.apps.sheets.v4.'
  const wrongFormat = { userEnteredFormat: { numberFormat: { type: 'WHAT' } } }
  const wrongRule = { booleanRule: { condition: { type: 'WHAT' } } }
  for (const [request, named] of [
    [{ repeatCell: { range: { sheetId: 0 }, cell: wrongFormat, fields: '*' } }, 'NumberFormatType'],
    [{ updateBorders: { range: { sheetId: 0 }, top: { style: 'WHAT' } } }, 'Style'],
    [{ addConditionalFormatRule: { rule: wrongRule } }, 'ConditionType'],
  ] as [JsonValue, string][]) {
    const refusal = await book.refused(request)
    assert.ok(refusal.startsWith('400 Invalid value at ') && refusal.includes(enums), refusal)
    assert.ok(refusal.includes(`${named}), "WHAT"`), refusal)
  }
  const grow = (more: Obj): JsonValue => ({ appendDimension: { sheetId: 0, ...more } })
  await book.batch(grow({ dimension: 1, length: '2' }))
  assert.match(await book.refused(grow({ dimension: 'ROWS', length: 1.5 })), /\(TYPE_INT32\), 1.5/)
  const long = { userEnteredValue: { stringValue: 'a'.repeat(50_001) } }
  const written = { start: { sheetId: 0 }, rows: [{ values: [long] }], fields: '*' }
  assert.match(await book.refused({ updateCells: written }), /maximum of 50000 characters/)
  const repeated = { range: { sheetId: 0 }, cell: long, fields: '*' }
  assert.match(await book.refused({ repeatCell: repeated }), /maximum of 50000 characters/)
  assert.equal(await book.refused({ addShet: {} }), unknown('addShet', " at 'requests[0]'"))
  assert.match(await book.refused({ addSheet: {}, deleteSheet: { sheetId: 0 } }), /\(oneof\)/)
  assert.equal(await book.refused(), '400 Must specify at least one request.')
  assert.equal(await book.refused({ mergeCells: {} }), '400 Unsupported request: mergeCells')
  for (const [method, path] of [
    ['GET', '/nope'],
    ['GET', '/nope/values/A1'],
    ['POST', '/nope/values/A1:clear'],
    ['GET', '/nope/values:batchGet?ranges=A1'],
  ] as const) {
    assert.equal(await client.refusal(method, path), '404 Requested entity was not found.')
  }
}

// Google's DateTimeRenderOption, its messages' masks and its `updatedSpreadsheet`.
async function answers(client: Client): Promise<void> {
  const book = await client.made('S')
  const typed = ['1/2/2027', '10:30', '7', '=A1+1', '$5']
  await book.write('S!A1', [typed])
  const dates = 'dateTimeRenderOption=FORMATTED_STRING'
  const held = [46389, 0.4375, 7, 46390, 5]
  const shown = ['1/2/2027', '10:30', 7, '1/3/2027', 5]
  const raw = 'valueRenderOption=UNFORMATTED_VALUE'
  assert.deepEqual(await book.read('S', raw), [held])
  assert.deepEqual(await book.read('S', `${raw}&dateTimeRenderOption=SERIAL_NUMBER`), [held])
  assert.deepEqual(await book.read('S', `${raw}&${dates}`), [shown])
  assert.deepEqual(await book.read('S', `valueRenderOption=FORMULA&${dates}`), [
    ['1/2/2027', '10:30', 7, '=A1+1', 5],
  ])
  assert.deepEqual(await book.read('S', dates), [['1/2/2027', '10:30', '7', '1/3/2027', '$5']])
  const told =
    '&includeValuesInResponse=true&responseValueRenderOption=UNFORMATTED_VALUE' +
    '&responseDateTimeRenderOption=FORMATTED_STRING'
  assert.deepEqual(obj((await book.write('S!A1', [typed], told)).updatedData).values, [shown])
  const { body } = await client.send('POST', `/${book.id}/values:batchUpdate`, {
    valueInputOption: 'USER_ENTERED',
    data: [{ range: 'S!A1', values: [typed] }],
    includeValuesInResponse: true,
    responseValueRenderOption: 'UNFORMATTED_VALUE',
    responseDateTimeRenderOption: 'FORMATTED_STRING',
  })
  assert.deepEqual(obj(obj(arr(body.responses)[0]).updatedData).values, [shown])
  await book.write('S!F1', [['1/2/2027 10:30']])
  assert.deepEqual(await book.read('S!F1', `${raw}&${dates}`), [['1/2/2027 10:30']])
  const option = 'type.googleapis.com/google.apps.sheets.v4.DateTimeRenderOption'
  assert.equal(
    await client.refusal('GET', `/${book.id}/values/S?dateTimeRenderOption=WHAT`),
    `400 Invalid value at 'date_time_render_option' (${option}), "WHAT"`,
  )

  // A mask may be in snake_case.
  const snake = await client.send('GET', `/${book.id}?fields=sheets.properties(sheet_id,title)`)
  assert.deepEqual(snake.body, { sheets: [{ properties: { sheetId: 0, title: 'S' } }] })

  // Recorded 2026-12-22: a message its mask leaves nothing of is left out.
  const shape = 'sheets.data.rowData.values(formattedValue,effectiveFormat.numberFormat.type)'
  const trimmed = await client.send('GET', `/${book.id}?ranges=S!C1:E1&fields=${shape}`)
  assert.deepEqual(obj(arr(obj(arr(obj(arr(trimmed.body.sheets)[0]).data)[0]).rowData)[0]).values, [
    { formattedValue: '7' },
    { formattedValue: '1/3/2027', effectiveFormat: { numberFormat: { type: 'DATE' } } },
    { formattedValue: '$5', effectiveFormat: { numberFormat: { type: 'CURRENCY' } } },
  ])

  const echo = async (more: Obj): Promise<Obj> => {
    const requests = [
      { addSheet: { properties: { title: `T${String(Object.keys(more).length)}` } } },
    ]
    const reply = await client.send('POST', `/${book.id}:batchUpdate`, { requests, ...more })
    return obj(reply.body.updatedSpreadsheet ?? {})
  }
  assert.deepEqual(await echo({}), {})
  const plain = await echo({ includeSpreadsheetInResponse: true })
  assert.deepEqual([plain.spreadsheetId, arr(plain.sheets).length], [book.id, 3])
  assert.equal(obj(arr(plain.sheets)[0]).data, undefined)
  const ranged = await echo({
    includeSpreadsheetInResponse: true,
    responseRanges: ['S!A1'],
    responseIncludeGridData: true,
  })
  assert.equal(arr(ranged.sheets).length, 1)
  assert.equal(arr(obj(arr(obj(arr(ranged.sheets)[0]).data)[0]).rowData).length, 1)
}

// SheetProperties as Google's reference describes each field, and its masks.
async function tabs(client: Client): Promise<void> {
  const book = await client.made('P', 'Q')
  const exists = (title: string): string =>
    `A sheet with the name "${title}" already exists. Please enter another name.`
  const all = {
    sheetId: 77,
    title: 'All',
    index: 1,
    sheetType: 'GRID',
    gridProperties: { rowCount: 5, columnCount: 4, frozenRowCount: 1, hideGridlines: true },
    hidden: true,
    tabColor: { red: 1 },
    rightToLeft: true,
    tabColorStyle: { rgbColor: { red: 1 } },
  }
  const { tabColorStyle: _, ...asked } = all
  const [added] = await book.batch({ addSheet: { properties: asked } })
  assert.deepEqual(obj(added?.addSheet).properties, all)
  assert.deepEqual((await book.properties())[1], all)
  assert.deepEqual(await book.titles(), ['P', 'All', 'Q'])
  const add = (properties: Obj): Promise<string> => book.refused({ addSheet: { properties } })
  for (const title of ['P', 'p'])
    assert.equal(await add({ title }), `400 Invalid requests[0].addSheet: ${exists(title)}`)
  assert.match(await add({ gridProperties: { frozenRowCount: -1 } }), /Invalid number of frozen/)
  assert.match(await add({ sheetId: 77 }), /Sheet with id 77 already exists/)
  assert.match(await add({ sheetId: -1 }), /non-negative/)
  assert.match(
    await add({ gridProperties: { rowCount: 3, frozenRowCount: 3 } }),
    /freeze all visible rows/,
  )
  assert.match(await add({ sheetType: 'OBJECT' }), /Only grid sheets may be directly added/)
  assert.match(
    await add({ gridProperties: { rowCount: 20_000_001, columnCount: 1 } }),
    /above the limit of 20000000 cells/,
  )

  // Only what the mask names is written, and what it names without a value is cleared.
  const update = (properties: Obj, fields?: string): JsonValue => ({
    updateSheetProperties: { properties, ...(fields === undefined ? {} : { fields }) },
  })
  await book.batch(update({ sheetId: 77, title: 'No', hidden: true }, 'hidden,tabColor'))
  const { tabColor: _color, tabColorStyle: _style, ...left } = all
  assert.deepEqual((await book.properties())[1], left)
  // A colour of a theme takes the place of the plain one there was.
  const theme = { themeColor: 'ACCENT1' }
  await book.batch(update({ sheetId: 1, tabColor: { red: 1 } }, 'tabColor'))
  await book.batch(update({ sheetId: 1, tabColorStyle: theme }, 'tabColorStyle'))
  const themed = (await book.properties())[2]
  assert.deepEqual([themed?.tabColor, themed?.tabColorStyle], [undefined, theme])
  await book.batch(
    update(
      { sheetId: 77, gridProperties: { frozenRowCount: 2 } },
      'gridProperties.frozen_row_count',
    ),
  )
  assert.deepEqual((await book.properties())[1]?.gridProperties, {
    rowCount: 5,
    columnCount: 4,
    frozenRowCount: 2,
    hideGridlines: true,
  })
  const at = '400 Invalid requests[0].updateSheetProperties: '
  assert.equal(await book.refused(update({ sheetId: 9 }, 'title')), `${at}No sheet with id: 9`)
  assert.match(await book.refused(update({ sheetId: 77 })), /At least one field must be listed/)
  assert.equal(await book.refused(update({ sheetId: 77 }, 'colour')), `${at}Invalid field: colour`)
  assert.equal(
    await book.refused(update({ sheetId: 77, title: 'Q' }, 'title')),
    `${at}${exists('Q')}`,
  )
  // A smaller grid drops the cells outside it.
  await book.write('Q!A1:C3', [
    [1, 2, 3],
    [4, 5, 6],
    [7, 8, 9],
  ])
  const small = { rowCount: 2, columnCount: 2 }
  await book.batch(
    update({ sheetId: 1, gridProperties: small }, 'gridProperties(rowCount,columnCount)'),
  )
  assert.deepEqual(await book.read('Q'), [
    ['1', '2'],
    ['4', '5'],
  ])

  // An index counts tabs as they stand before the move, and none is the start.
  const move = async (properties: Obj): Promise<JsonValue[]> => {
    await book.batch(update({ sheetId: 0, ...properties }, 'index'))
    return book.titles()
  }
  assert.deepEqual(await move({ index: 1 }), ['P', 'All', 'Q'])
  assert.deepEqual(await move({ index: 2 }), ['All', 'P', 'Q'])
  assert.deepEqual(await move({}), ['P', 'All', 'Q'])
  assert.deepEqual(await move({ index: 0 }), ['P', 'All', 'Q'])
  // A range with no tab is on the first that is visible.
  await book.batch(update({ sheetId: 0, hidden: true }, 'hidden'))
  assert.deepEqual(await book.read('A1'), [['1']])
  assert.match(await book.refused(update({ sheetId: 1, hidden: true }, 'hidden')), /hide all/)
  assert.match(await book.refused({ deleteSheet: { sheetId: 1 } }), /remove all the visible/)

  const copy = (more: Obj): JsonValue => ({ duplicateSheet: { sourceSheetId: 0, ...more } })
  assert.match(await book.refused(copy({ newSheetId: 77 })), /^500 Internal error/)
  assert.equal(
    await book.refused(copy({ newSheetName: 'Q' })),
    `400 Invalid requests[0].duplicateSheet: ${exists('Q')}`,
  )
  await book.batch(copy({}), copy({}), copy({}))
  assert.deepEqual((await book.titles()).slice(0, 3), ['Copy of P 2', 'Copy of P 1', 'Copy of P'])
}

// SpreadsheetProperties, and a spreadsheet created whole.
async function books(client: Client): Promise<void> {
  const cell = { userEnteredValue: { numberValue: 5 }, note: 'n' }
  const created = await client.send('POST', '', {
    properties: { title: 'Whole', timeZone: 'Asia/Tokyo' },
    sheets: [
      {
        properties: { title: 'A', gridProperties: { rowCount: 9, frozenRowCount: 1 } },
        data: [
          {
            startRow: 1,
            startColumn: 1,
            rowData: [{ values: [cell] }],
            columnMetadata: [{ pixelSize: 50 }],
          },
        ],
      },
    ],
  })
  const book = new Book(client, String(created.body.spreadsheetId))
  const [tab] = await book.properties()
  assert.deepEqual(tab?.gridProperties, { rowCount: 9, columnCount: 26, frozenRowCount: 1 })
  assert.deepEqual(await book.read('A'), [[], ['', '5']])
  const read = await client.send('GET', `/${book.id}?includeGridData=true`)
  const [data] = arr(obj(arr(read.body.sheets)[0]).data).map(obj)
  assert.equal(obj(arr(data?.columnMetadata)[1]).pixelSize, 50)
  const shaped = async (): Promise<JsonValue[]> => {
    const { title, locale, timeZone, autoRecalc } = obj(
      (await client.send('GET', `/${book.id}`)).body.properties,
    )
    return [title ?? null, locale ?? null, timeZone ?? null, autoRecalc ?? null]
  }
  assert.deepEqual(await shaped(), ['Whole', 'en_US', 'Asia/Tokyo', 'ON_CHANGE'])
  const update = (properties: Obj, fields: string): JsonValue => ({
    updateSpreadsheetProperties: { properties, fields },
  })
  await book.batch(update({ title: 'No', timeZone: 'Europe/Paris' }, 'timeZone'))
  assert.deepEqual(await shaped(), ['Whole', 'en_US', 'Europe/Paris', 'ON_CHANGE'])
  await book.batch(update({ title: 'Yes', autoRecalc: 'HOUR', locale: 'en_US' }, '*'))
  assert.deepEqual(await shaped(), ['Yes', 'en_US', 'Etc/GMT', 'HOUR'])
  await book.batch(update({ defaultFormat: {} }, '*'), update({}, 'autoRecalc'))
  assert.deepEqual(await shaped(), ['Yes', 'en_US', 'Etc/GMT', 'ON_CHANGE'])
  assert.match(await book.refused(update({ title: 'x' }, '')), /At least one field/)
  // Google takes a zone it does not know, and is left with none.
  await book.batch(
    update({ timeZone: 'Asia/Tokyo' }, 'timeZone'),
    update({ timeZone: 'Mars' }, 'timeZone'),
  )
  assert.deepEqual((await shaped())[2], 'Etc/GMT')
  assert.match(await book.refused(update({ locale: 'fr_FR' }, 'locale')), /locale: fr_FR/)
  const merged = { sheets: [{ merges: [{ sheetId: 0 }] }] }
  assert.match(await client.refusal('POST', '', merged), /Unsupported field: merges/)
  assert.match(
    await client.refusal('POST', '', { namedRanges: [{ name: 'n' }] }),
    /Unsupported field: namedRanges/,
  )
  const twice = { properties: { sheetId: 3 } }
  assert.match(
    await client.refusal('POST', '', { sheets: [twice, twice] }),
    /Multiple sheets are assigned to id 3/,
  )
  const placed = (data: Obj): Promise<string> =>
    client.refusal('POST', '', { sheets: [{ data: [data] }] })
  assert.match(
    await placed({ startRow: -3, rowData: [{ values: [cell] }] }),
    /indexes must be >= 0/,
  )
  const long = { userEnteredValue: { stringValue: 'a'.repeat(50_001) } }
  assert.match(await placed({ rowData: [{ values: [long] }] }), /maximum of 50000 characters/)
  const over = { gridProperties: { rowCount: 20_000_001, columnCount: 1 } }
  const files = async (): Promise<number> => {
    const list = await fetch(`${client.at}/drive/v3/files?pageSize=1000`, {
      headers: client.headers,
    })
    return arr(obj((await list.json()) as JsonValue).files).length
  }
  const before = await files()
  assert.match(
    await client.refusal('POST', '', { sheets: [{ properties: over }] }),
    /above the limit of 20000000 cells/,
  )
  assert.equal(await files(), before)
  // A tab that names no id or title takes one that no other asks for.
  const named = { properties: { sheetId: 0, title: 'Sheet1' } }
  const rowMetadata = [{ hiddenByUser: true }, { pixelSize: 40 }]
  const free = await client.send('POST', '', { sheets: [{ data: [{ rowMetadata }] }, named] })
  const made = arr(free.body.sheets).map((one) => obj(obj(one).properties))
  assert.deepEqual(
    made.map((one) => [one.sheetId, one.title]),
    [
      [1, 'Sheet2'],
      [0, 'Sheet1'],
    ],
  )
  const kept = `/${String(free.body.spreadsheetId)}?fields=sheets.data.rowMetadata&ranges=Sheet2!A1:A2`
  const [first] = arr((await client.send('GET', kept)).body.sheets)
  assert.deepEqual(obj(arr(obj(first).data)[0]).rowMetadata, [
    { hiddenByUser: true },
    { pixelSize: 40 },
  ])
  const next = new Book(client, String(free.body.spreadsheetId))
  await next.batch({ addSheet: { properties: { sheetId: 2 } } }, { addSheet: {} })
  assert.deepEqual(
    (await next.properties()).map((one) => one.sheetId),
    [1, 0, 2, 3],
  )
  const full = { rowCount: 20_000_000, columnCount: 1 }
  const filled = { sheets: [{ properties: { gridProperties: full } }] }
  const { status, body: whole } = await client.send('POST', '', filled)
  assert.equal(status, 200)
  const append = 'values/A1:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS'
  const grown = await client.refusal('POST', `/${String(whole.spreadsheetId)}/${append}`, {
    values: [['one more']],
  })
  assert.match(grown, /above the limit of 20000000 cells/)
}

async function dimensions(client: Client): Promise<void> {
  const book = await client.made('D')
  const range = (startIndex?: number, endIndex?: number, dimension = 'ROWS'): Obj => ({
    sheetId: 0,
    dimension,
    ...(startIndex === undefined ? {} : { startIndex }),
    ...(endIndex === undefined ? {} : { endIndex }),
  })
  const insert = (more: Obj, inheritFromBefore = false): JsonValue => ({
    insertDimension: { range: more, inheritFromBefore },
  })
  assert.match(await book.refused(insert(range(1))), /range\.endIndex must be set/)
  assert.match(await book.refused(insert(range(0, 1), true)), /inheritFromBefore/)
  // The reference's own example: red over green, and two rows between them.
  const paint = (row: number, backgroundColor: Obj): JsonValue => ({
    repeatCell: {
      range: { sheetId: 0, startRowIndex: row, endRowIndex: row + 1, endColumnIndex: 1 },
      cell: { userEnteredFormat: { backgroundColor } },
      fields: 'userEnteredFormat.backgroundColor',
    },
  })
  const size = {
    updateDimensionProperties: {
      range: range(0, 1),
      properties: { pixelSize: 40 },
      fields: 'pixelSize',
    },
  }
  const looks = async (): Promise<JsonValue[]> => {
    const fields = 'sheets.data(rowData.values.userEnteredFormat.backgroundColor,rowMetadata)'
    const { body } = await client.send('GET', `/${book.id}?ranges=D!A1:A4&fields=${fields}`)
    const [data] = arr(obj(arr(body.sheets)[0]).data).map(obj)
    return arr(data?.rowMetadata).map((meta, i) => {
      const [first] = arr(obj(arr(data?.rowData)[i] ?? {}).values ?? []).map(obj)
      const color = obj(obj(first?.userEnteredFormat ?? {}).backgroundColor ?? {})
      return `${Object.keys(color).join()} ${String(obj(meta).pixelSize)}`
    })
  }
  await book.batch(paint(0, { red: 1 }), paint(1, { green: 1 }), size, insert(range(1, 3), true))
  assert.deepEqual(await looks(), ['red 40', 'red 40', 'red 40', 'green 21'])
  assert.match(await book.refused(insert(range(0, 20_000_000))), /above the limit/)
  await book.batch({ deleteDimension: { range: range(1, 3) } }, insert(range(1, 3)))
  assert.deepEqual(await looks(), ['red 40', 'green 21', 'green 21', 'green 21'])

  await book.batch(
    {
      repeatCell: {
        range: { sheetId: 0, startRowIndex: 2, endRowIndex: 3, endColumnIndex: 1 },
        cell: { userEnteredFormat: { textFormat: { bold: true } } },
        fields: '*',
      },
    },
    insert(range(1, 2, 'COLUMNS'), true),
  )
  const bold = 'sheets.data.rowData.values.userEnteredFormat.textFormat.bold'
  const { body } = await client.send('GET', `/${book.id}?ranges=D!B3&fields=${bold}`)
  const [grid] = arr(obj(arr(body.sheets)[0]).data).map(obj)
  assert.deepEqual(arr(grid?.rowData), [
    { values: [{ userEnteredFormat: { textFormat: { bold: true } } }] },
  ])
  const move = (source: Obj, destinationIndex: number): JsonValue => ({
    moveDimension: { source, destinationIndex },
  })
  assert.match(
    await book.refused(move(range(0, 1), 1003)),
    /destinationIndex\[1003\] is after last/,
  )
  assert.match(await book.refused(move(range(1002, 1003), 0)), /startIndex\[1002\] cannot be/)
  const lost = { userEnteredValue: { numberValue: 1 } }
  const nowhere = { sheetId: 0, rowIndex: -1, columnIndex: -1 }
  const start = { updateCells: { start: nowhere, rows: [{ values: [lost] }], fields: '*' } }
  assert.match(await book.refused(start), /GridCoordinate indexes must be >= 0/)
  const backwards = { sheetId: 0, startRowIndex: 5, endRowIndex: 2 }
  const repeat = { repeatCell: { range: backwards, cell: lost, fields: '*' } }
  assert.match(await book.refused(repeat), /endRowIndex\[2\] cannot be before startRowIndex\[5\]/)

  // Rows that are not there are no part of what is deleted.
  const rowsOf = async (): Promise<JsonValue | undefined> =>
    obj((await book.properties())[0]?.gridProperties ?? {}).rowCount
  await book.batch({ deleteDimension: { range: range(10, 5000) } })
  assert.equal(await rowsOf(), 10)
  assert.match(await book.refused({ deleteDimension: { range: range(10, 11) } }), /doesn't exist/)
  assert.match(await book.refused({ deleteDimension: { range: range(0, 10) } }), /all the rows/)
  assert.match(
    await book.refused({ deleteDimension: { range: range(5, 2) } }),
    /endIndex\[2\] cannot be before startIndex\[5\]/,
  )
  const frozen = { sheetId: 0, gridProperties: { frozenRowCount: 5 } }
  const freeze = {
    updateSheetProperties: { properties: frozen, fields: 'gridProperties(frozenRowCount)' },
  }
  const past = { deleteDimension: { range: range(3, 10) } }
  assert.match(await book.refused(freeze, past), /delete all non-frozen rows/)
  const tall = { sheetId: 0, dimension: 'ROWS', startIndex: 11, endIndex: 12 }
  assert.match(await book.refused(insert(tall)), /larger than current grid size \(10\)/)
  // Columns freeze, keep their width and stay put as rows do.
  const across = await client.made('W')
  const columns = (startIndex: number, endIndex: number): Obj =>
    range(startIndex, endIndex, 'COLUMNS')
  const held = { sheetId: 0, gridProperties: { frozenColumnCount: 2 } }
  const width = { range: columns(1, 2), properties: { pixelSize: 50 }, fields: 'pixelSize' }
  await across.batch(
    { updateSheetProperties: { properties: held, fields: 'gridProperties.frozenColumnCount' } },
    { updateDimensionProperties: width },
    insert(columns(2, 3), true),
  )
  assert.match(
    await across.refused({ deleteDimension: { range: columns(2, 27) } }),
    /delete all non-frozen columns/,
  )
  const sized = '?fields=sheets.data.columnMetadata&ranges=W!A1:D1'
  const [shown] = arr((await client.send('GET', `/${across.id}${sized}`)).body.sheets)
  const pixels = arr(obj(arr(obj(shown).data)[0]).columnMetadata).map((one) => obj(one).pixelSize)
  assert.deepEqual(pixels, [100, 50, 50, 100])
  await across.write('W!A1', [['1'], ['2'], ['=SUM(A1:A2)']])
  await across.batch(move(range(0, 2), 2))
  assert.deepEqual(await across.formulas('W!A1:A3'), [[1], [2], ['=SUM(A1:A2)']])
  await across.batch(move(range(0, 2), 5))
  assert.deepEqual(await across.formulas('W!A1:A5'), [['=SUM(A4:A5)'], [], [], [1], [2]])
  await across.write('W!B1', [['=SUM(A4 : A5)']])
  await across.batch(insert(range(0, 1)))
  assert.deepEqual(await across.formulas('W!B2'), [['=SUM(A5:A6)']])
  const gridless = (properties: Obj): JsonValue => ({
    updateSheetProperties: { properties, fields: 'gridProperties.columnCount' },
  })
  for (const gridProperties of [{ columnCount: 0 }, {}])
    assert.match(await book.refused(gridless({ gridProperties })), /delete all the columns/)
  // Frozen rows may go while another is left, and are frozen no more.
  const brief = await client.made('B')
  const shape = { sheetId: 0, gridProperties: { rowCount: 3, frozenRowCount: 2 } }
  const fields = 'gridProperties(rowCount,frozenRowCount)'
  await brief.batch({ updateSheetProperties: { properties: shape, fields } })
  await brief.batch({ deleteDimension: { range: range(1, 2) } })
  const left = obj((await brief.properties())[0]?.gridProperties ?? {})
  assert.deepEqual([left.rowCount, left.frozenRowCount], [2, 1])
  const append = (length: number): JsonValue => ({
    appendDimension: { sheetId: 0, dimension: 'ROWS', length },
  })
  assert.match(await book.refused(append(-1)), /^500 Internal error/)
  assert.equal(await rowsOf(), 10)
  // Rows a write added are rows like any other.
  await book.write('D!A10', [['a'], ['b'], ['c']])
  assert.equal(await rowsOf(), 12)
  const one = { userEnteredValue: { numberValue: 1 } }
  const below = { sheetId: 0, rowIndex: 12 }
  const written = { updateCells: { start: below, rows: [{ values: [one] }], fields: '*' } }
  assert.match(await book.refused(written), /rowIndex\[12\] is after last row in grid\[11\]/)
  await book.batch(append(1), written)
  const cleared = { sheetId: 0, startRowIndex: 9, endRowIndex: 13 }
  await book.batch(append(2), insert(range(15, 16), true), {
    updateCells: { range: cleared, fields: 'userEnteredValue' },
  })
  assert.equal(await rowsOf(), 16)
}

// A formula names the same cells wherever an edit puts them.
async function formulas(client: Client): Promise<void> {
  const book = await client.made('F', 'G')
  // The live answers of 2026-12-22 for `&`, ROUND and IF, and Sheets' operators.
  await book.write('F!A1', [['$5'], ['7'], ['50%'], ['abc'], ['TRUE']])
  for (const [formula, want] of [
    ['=A1&""', '5'],
    ['=A3&"x"', '0.5x'],
    ['=ROUND(A1,0)', '$5'],
    ['=IF(TRUE,A1,0)', '$5'],
    ['=ROUND(2.345,2)', '2.35'],
    ['=ROUND(-1250,-2)', '-1300'],
    ['=IF(A2>5,"big","small")', 'big'],
    ['=IF(A2>9,"big")', 'FALSE'],
    ['=IF(A2<>7,1/0,"a, (b)")', 'a, (b)'],
    ['=A4="ABC"', 'TRUE'],
    ['=1<=1', 'TRUE'],
    ['=1>=1', 'TRUE'],
    ['=2^3+50%', '8.5'],
    ['=A5&A9', 'TRUE'],
    ['=SUM(A:A)', '$13'],
    ['=SUM(A2:A)', '7.5'],
    ['=SUM(A2:A1)', '$12'],
    ['=SUM(1:1)', '$5'],
    ['=SUM(A1 : A2)', '$12'],
    ['=ROUND(10^400,2)', '#NUM!'],
    ['=ROUND(1,1000000000)', '1'],
    ['=#REF!+1', '#REF!'],
    ['=Q', '#NAME?'],
    ['=A9=""', 'TRUE'],
    ['=A9=0', 'TRUE'],
    ['="a">9', 'TRUE'],
    ['=TRUE>"z"', 'TRUE'],
    ['=IF("x",1,2)', '#VALUE!'],
    ['=IF(TRUE,1,2,3)', '#N/A'],

    ['=A1^2', '$25'],
    ["=IF(TRUE,SUM('F'!A1:A2),0)", '$12'],
    [
      `=${'('.repeat(100)}IF(TRUE,${'('.repeat(40)}1${')'.repeat(40)},0)${')'.repeat(100)}`,
      '#ERROR!',
    ],
  ] as const) {
    await book.write('G!A1', [[formula]])
    await book.write('F!C2', [[formula]])
    if (/A\d|:/.test(formula)) assert.deepEqual(await book.read('F!C2'), [[want]], formula)
    else assert.deepEqual(await book.read('G!A1'), [[want]], formula)
  }
  await book.write('G!A1', [['=IF(1,2,1e400)']])
  assert.deepEqual(await book.formulas('G!A1'), [['=IF(1,2,1e400)']])
  // A `+` starts a formula too, whatever follows it.
  await book.write('G!B1', [['+1,234', '+A1', '+5', '+1 555 0100']])
  assert.deepEqual(await book.formulas('G!B1:E1'), [['+1,234', '+A1', '+5', '+1 555 0100']])
  assert.deepEqual((arr(await book.read('G!B1:E1'))[0] as JsonValue[])[0], '#ERROR!')

  const edit = await client.made('Data', 'Sum')
  await edit.write('Data!A1', [['1', '=A1*2'], ['2', '=A2*2'], ['3', '=A3*2'], ['=SUM(A1:A3)']])
  await edit.write('Sum!A1', [['=SUM(Data!A1:A3)', '=Data!$A$2&"A2"', '=A5']])
  const rows = (startIndex: number, endIndex: number): Obj => ({
    range: { sheetId: 0, dimension: 'ROWS', startIndex, endIndex },
  })
  await edit.batch({ insertDimension: rows(1, 2) })
  assert.deepEqual(await edit.formulas('Sum!A1:C1'), [
    ['=SUM(Data!A1:A4)', '=Data!$A$3&"A2"', '=A5'],
  ])
  assert.deepEqual(await edit.formulas('Data!A1:B5'), [
    [1, '=A1*2'],
    [],
    [2, '=A3*2'],
    [3, '=A4*2'],
    ['=SUM(A1:A4)'],
  ])
  await edit.batch({ deleteDimension: rows(2, 3) })
  assert.deepEqual(await edit.formulas('Sum!A1:B1'), [['=SUM(Data!A1:A3)', '=#REF!&"A2"']])
  const source = { sheetId: 0, dimension: 'ROWS', startIndex: 0, endIndex: 1 }
  await edit.batch({ moveDimension: { source, destinationIndex: 2 } })
  assert.deepEqual(await edit.formulas('Data!A1:B4'), [
    [],
    [1, '=A2*2'],
    [3, '=A3*2'],
    ['=SUM(A1:A3)'],
  ])
  const sort = { sheetId: 0, startRowIndex: 1, endRowIndex: 3, endColumnIndex: 2 }
  await edit.batch({
    sortRange: { range: sort, sortSpecs: [{ dimensionIndex: 0, sortOrder: 'DESCENDING' }] },
  })
  assert.deepEqual(await edit.read('Data!A2:B3'), [
    ['3', '6'],
    ['1', '2'],
  ])
  await edit.write('Sum!D1', [['=SUM(Data!A3:A1)', '=SUM(Data!B:B)']])
  await edit.batch({ insertDimension: rows(1, 2) })
  const left = { sheetId: 0, dimension: 'COLUMNS', startIndex: 0, endIndex: 1 }
  await edit.batch({ insertDimension: { range: left } })
  assert.deepEqual(await edit.formulas('Sum!D1:E1'), [['=SUM(Data!B1:B4)', '=SUM(Data!C:C)']])
  await edit.batch({ deleteDimension: { range: left } }, { deleteDimension: rows(1, 2) })
  const title = { properties: { sheetId: 0, title: "It's" }, fields: 'title' }
  await edit.batch({ updateSheetProperties: title })
  assert.deepEqual(await edit.formulas('Sum!A1'), [["=SUM('It''s'!A1:A3)"]])
  assert.deepEqual(await edit.read('Sum!A1'), [['4']])
  await edit.batch({ deleteSheet: { sheetId: 0 } })
  assert.deepEqual(await edit.read('Sum!A1'), [['#REF!']])

  // Each cell a formula is repeated in reads the cells beside it.
  const fill = await client.made('R')
  await fill.write('R!A1:B3', [
    ['1', '10'],
    ['2', '20'],
    ['3', '30'],
  ])
  const cell = { userEnteredValue: { formulaValue: '=A1*B1+$A$1' } }
  const range = {
    sheetId: 0,
    startRowIndex: 0,
    endRowIndex: 3,
    startColumnIndex: 2,
    endColumnIndex: 3,
  }
  await fill.batch({ repeatCell: { range, cell, fields: 'userEnteredValue' } })
  assert.deepEqual(await fill.read('R!C1:C3'), [['11'], ['41'], ['91']])
  assert.deepEqual(await fill.formulas('R!C3'), [['=A3*B3+$A$1']])
}

// A filter, a band and a rule keep to the cells they were given.
async function ranges(client: Client): Promise<void> {
  const book = await client.made('S')
  const range = {
    sheetId: 0,
    startRowIndex: 1,
    endRowIndex: 4,
    startColumnIndex: 0,
    endColumnIndex: 2,
  }
  const filterCriteria = { hiddenValues: ['x'] }
  const condition = { type: 'NOT_BLANK' }
  const sortSpecs = [{ dimensionIndex: 1, sortOrder: 'ASCENDING' }]
  await book.batch(
    {
      setBasicFilter: {
        filter: { range, sortSpecs, filterSpecs: [{ columnIndex: 1, filterCriteria }] },
      },
    },
    {
      addBanding: {
        bandedRange: {
          range,
          rowProperties: { firstBandColor: { red: 1 }, secondBandColor: { blue: 1 } },
        },
      },
    },
    { addConditionalFormatRule: { rule: { ranges: [range], booleanRule: { condition } } } },
    ...['ROWS', 'COLUMNS'].map((dimension) => ({
      insertDimension: { range: { sheetId: 0, dimension, startIndex: 0, endIndex: 1 } },
    })),
  )
  const [sheet] = arr((await client.send('GET', `/${book.id}`)).body.sheets).map(obj)
  const moved = { startRowIndex: 2, endRowIndex: 5, startColumnIndex: 1, endColumnIndex: 3 }
  const filter = obj(sheet?.basicFilter ?? {})
  assert.deepEqual(filter.range, moved)
  assert.deepEqual(filter.filterSpecs, [{ columnIndex: 2, filterCriteria }])
  assert.deepEqual(filter.criteria, { '2': filterCriteria })
  assert.deepEqual(filter.sortSpecs, [{ dimensionIndex: 2, sortOrder: 'ASCENDING' }])
  assert.deepEqual(obj(arr(sheet?.bandedRanges)[0]).range, moved)
  assert.deepEqual(obj(arr(sheet?.conditionalFormats)[0]).ranges, [moved])
  // What a delete leaves nothing of goes, and a range with no ends stays whole.
  const whole = { range: { sheetId: 0, startColumnIndex: 9 } }
  const columnProperties = { firstBandColor: { red: 1 }, secondBandColor: { blue: 1 } }
  await book.batch({ addBanding: { bandedRange: { ...whole, columnProperties } } })
  const drop = async (dimension: string, startIndex: number, endIndex: number): Promise<Obj> => {
    const gone = { sheetId: 0, dimension, startIndex, endIndex }
    await book.batch({ deleteDimension: { range: gone } })
    return obj(arr((await client.send('GET', `/${book.id}`)).body.sheets)[0])
  }
  const narrower = await drop('COLUMNS', 2, 3)
  assert.deepEqual(obj(narrower.basicFilter), { range: { ...moved, endColumnIndex: 2 } })
  const bare = await drop('ROWS', 2, 5)
  assert.equal(bare.basicFilter, undefined)
  const none = { deleteConditionalFormatRule: { sheetId: 0, index: 0 } }
  assert.match(await book.refused(none), /No conditional format on sheet: 0 at index: 0/)
  assert.deepEqual(
    arr(bare.bandedRanges).map((one) => obj(one).range),
    [{ startColumnIndex: 8 }],
  )
  const red = { rgbColor: { red: 1 } }
  const byColor = [{ sortOrder: 'ASCENDING', backgroundColorStyle: red }]
  assert.match(
    await book.refused({ sortRange: { range, sortSpecs: byColor } }),
    /Unsupported field: backgroundColor/,
  )
  const shown = [{ filterCriteria: { visibleBackgroundColorStyle: red } }]
  assert.match(
    await book.refused({ setBasicFilter: { filter: { range, filterSpecs: shown } } }),
    /Unsupported field: visibleBackgroundColor/,
  )
  // A tall column reads by column, and a wide range costs what its tab holds.
  await book.write('S!A1', Array<JsonValue[]>(150_000).fill(['1']))
  const [column] = arr(await book.read('S!A:ZZZ', 'majorDimension=COLUMNS'))
  assert.equal(arr(column).length, 150_000)
  const csv = `${client.at}/drive/v3/files/${book.id}/export?mimeType=text/csv`
  const text = await (await fetch(csv, { headers: client.headers })).text()
  assert.equal(text.split('\r\n').length, 150_000)
  // Its table is found from its last row as fast as from its first.
  for (const [at, row] of [
    ['A150000', 150_001],
    ['A1:A150001', 150_002],
  ] as const) {
    const append = `/${book.id}/values/S!${at}:append?valueInputOption=RAW`
    const began = Date.now()
    const { body } = await client.send('POST', append, { values: [['2']] })
    assert.equal(obj(body.updates).updatedRange, `S!A${String(row)}`)
    assert.ok(Date.now() - began < 10_000)
  }
}

// The background each cell of a tab's first column ends up with.
async function fillsOf(book: Book, sheetId: number): Promise<JsonValue[][]> {
  const { body } = await book.client.send('GET', `/${book.id}?includeGridData=true`)
  const tab = arr(body.sheets)
    .map(obj)
    .find((one) => obj(one.properties ?? {}).sheetId === sheetId)
  const rows = arr(obj(arr(tab?.data)[0]).rowData).map((row) => obj(arr(obj(row).values)[0]))
  return rows.map(({ effectiveFormat }) => {
    const { backgroundColor, backgroundColorStyle } = obj(effectiveFormat ?? {})
    return [backgroundColor ?? null, backgroundColorStyle ?? null]
  })
}

// What cannot be held, shown or worked out is refused or left as it was sent.
async function edges(client: Client): Promise<void> {
  const book = await client.made('E')
  const nines = '9'.repeat(400)
  await book.write('E!A1', [[nines, `$${nines}`, `${nines}%`]])
  assert.deepEqual(await book.read('E!A1:C1'), [[nines, `$${nines}`, `${nines}%`]])
  const date = { numberFormat: { type: 'DATE' } }
  const dated = { range: { sheetId: 0, startRowIndex: 1, endRowIndex: 2 } }
  await book.batch({ repeatCell: { ...dated, cell: { userEnteredFormat: date }, fields: '*' } })
  await book.write('E!A2', [[10_000_000_000]])
  assert.deepEqual(await book.read('E!A2'), [['10000000000']])

  // A write cannot take the spreadsheet past its limit of cells, nor can a copy.
  const option = '?valueInputOption=RAW'
  const over = /above the limit of 20000000 cells/
  const wide = { values: [Array(20_001).fill(1)] }
  const put = (range: string, body: Obj): Promise<string> =>
    client.refusal('PUT', `/${book.id}/values/${range}${option}`, body)
  const post = (path: string, body: Obj): Promise<string> =>
    client.refusal('POST', `/${book.id}/${path}`, body)
  assert.match(await put('E!A1', wide), over)
  const infinite = await client.send(
    'PUT',
    `/${book.id}/values/E!A1${option}`,
    '{"values":[[1e999]]}',
  )
  assert.equal(infinite.status, 400)
  assert.match(await post(`values/E!A5000000000:append${option}`, { values: [['x']] }), over)
  const data = [{ range: 'E!A1', ...wide }]
  assert.match(await post('values:batchUpdate', { valueInputOption: 'RAW', data }), over)
  const large = { properties: { sheetId: 2_147_483_647, gridProperties: { rowCount: 450_000 } } }
  await book.batch({ addSheet: large })
  const own = { destinationSpreadsheetId: book.id }
  assert.match(await post('sheets/2147483647:copyTo', own), over)
  await book.batch({ deleteSheet: { sheetId: 2_147_483_647 } })
  // Ids stay within an int32, so that a request can name them.
  const last = [{ properties: { sheetId: 2_147_483_647 } }]
  const brim = await client.send('POST', '', { sheets: last })
  const [added] = await new Book(client, String(brim.body.spreadsheetId)).batch({ addSheet: {} })
  assert.equal(obj(obj(added?.addSheet).properties).sheetId, 1)

  // One of a union: a mask that writes one member clears the others, and two are refused.
  const cells = (more: Obj): JsonValue => ({ updateCells: { start: { sheetId: 0 }, ...more } })
  const holding = (value: Obj): Obj => ({ rows: [{ values: [{ userEnteredValue: value }] }] })
  await book.batch(cells({ ...holding({ numberValue: 5 }), fields: '*' }))
  const text = holding({ stringValue: 'x' })
  await book.batch(cells({ ...text, fields: 'userEnteredValue.stringValue' }))
  assert.deepEqual(await book.read('E!A1'), [['x']])
  const both = cells({ ...holding({ numberValue: 1, stringValue: 'a' }), fields: '*' })
  assert.match(await book.refused(both), /oneof field 'value' is already set. Cannot set 'string/)
  const area = cells({ range: { sheetId: 0 }, fields: '*' })
  assert.match(await book.refused(area), /oneof field 'area' is already set. Cannot set 'range'/)
  const small = { sheetId: 0, endRowIndex: 1, endColumnIndex: 1 }
  const rows = [{ values: [{ note: 'a' }, { note: 'b' }] }]
  assert.match(
    await book.refused({ updateCells: { range: small, rows, fields: 'note' } }),
    /Attempting to write column: 1, beyond the last requested column of: 0/,
  )

  const condition = { type: 'DATE_AFTER', values: [{ userEnteredValue: '1/1/2022' }] }
  const filter = { range: { sheetId: 0 }, criteria: { 0: { condition } } }
  assert.match(await book.refused({ setBasicFilter: { filter } }), /Unsupported condition: DATE_A/)
  const rule = (...ranges: Obj[]): JsonValue => ({
    addConditionalFormatRule: {
      rule: { ranges, booleanRule: { condition: { type: 'BLANK' }, format: { textFormat: {} } } },
    },
  })
  assert.match(
    await book.refused(rule(small, { startRowIndex: -5 })),
    /GridRange indexes must be >= 0/,
  )
  await book.batch({ addSheet: { properties: { sheetId: 7 } } })
  assert.match(await book.refused(rule(small, { sheetId: 7 })), /same (grid|sheet)/)
  assert.match(await book.refused(rule()), /range/)
  const band = (startRowIndex: number, bandedRangeId: number): JsonValue => ({
    addBanding: {
      bandedRange: {
        bandedRangeId,
        range: { sheetId: 0, startRowIndex, endRowIndex: startRowIndex + 1 },
        rowProperties: { firstBandColor: { red: 1 }, secondBandColor: { red: 0.5 } },
      },
    },
  })
  const [banded] = await book.batch(band(0, 77))
  assert.equal(obj(obj(banded?.addBanding).bandedRange).bandedRangeId, 77)
  assert.match(await book.refused(band(5, 77)), /conflicting id: 77/)

  // A theme's color takes the plain one's place, in a cell and in a band, and shows as its own.
  const accent = { themeColor: 'ACCENT1' }
  const blue = { red: 0.25882354, green: 0.52156866, blue: 0.95686275 }
  const tint = { userEnteredFormat: { backgroundColorStyle: accent } }
  const firstCell = { sheetId: 7, endRowIndex: 1, endColumnIndex: 1 }
  await book.batch(
    { repeatCell: { range: firstCell, cell: tint, fields: 'userEnteredFormat' } },
    {
      addBanding: {
        bandedRange: {
          range: { sheetId: 7, startRowIndex: 1, endRowIndex: 5, endColumnIndex: 1 },
          rowProperties: {
            headerColorStyle: accent,
            firstBandColorStyle: { rgbColor: { red: 1 } },
            secondBandColorStyle: accent,
            footerColorStyle: accent,
          },
        },
      },
    },
  )
  assert.deepEqual(await fillsOf(book, 7), [
    [blue, accent],
    [blue, accent],
    [{ red: 1 }, { rgbColor: { red: 1 } }],
    [blue, accent],
    [blue, accent],
  ])
  const written = { style: 'SOLID', colorStyle: accent }
  const inked = { textFormat: { foregroundColorStyle: accent }, borders: { top: written } }
  const ink = { userEnteredFormat: inked }
  await book.batch({ repeatCell: { range: firstCell, cell: ink, fields: 'userEnteredFormat' } })
  const seen = `/${book.id}?includeGridData=true&fields=sheets(properties.sheetId,data.rowData.values.effectiveFormat)`
  const seventh = arr((await client.send('GET', seen)).body.sheets)
    .map(obj)
    .find((one) => obj(one.properties ?? {}).sheetId === 7)
  const [inkedCell] = arr(obj(arr(obj(arr(seventh?.data)[0]).rowData)[0]).values).map(obj)
  const format = obj(inkedCell?.effectiveFormat ?? {})
  assert.deepEqual(obj(format.textFormat).foregroundColor, blue)
  assert.deepEqual(obj(obj(format.borders).top).color, blue)
  const channel = 'userEnteredFormat.backgroundColorStyle.rgbColor.red'
  const redder = { userEnteredFormat: { backgroundColorStyle: { rgbColor: { red: 1 } } } }
  await book.batch({ repeatCell: { range: firstCell, cell: redder, fields: channel } })
  assert.deepEqual((await fillsOf(book, 7))[0], [{ red: 1 }, { rgbColor: { red: 1 } }])
  const turned = { userEnteredFormat: { textRotation: { angle: 45, vertical: true } } }
  assert.match(
    await book.refused({ repeatCell: { range: firstCell, cell: turned, fields: '*' } }),
    /oneof field 'type' is already set/,
  )
  // What a spreadsheet reports of itself makes another, its empty lists being none.
  const { properties } = (await client.send('GET', `/${book.id}`)).body
  const again = { properties: properties ?? null, namedRanges: [], sheets: [{ merges: [] }] }
  assert.equal((await client.send('POST', '', again)).status, 200)

  // A formula may read a chain a thousand cells long, and one that comes round is no answer.
  const chain = await client.made('C')
  const linked = Array.from({ length: 999 }, (_, i) => [`=A${String(i + 2)}+1`])
  await chain.write('C!A1', [...linked, [1]])
  assert.deepEqual(await chain.read('C!A1:A2'), [['1000'], ['999']])
  const wrapped = Array.from({ length: 199 }, (_, i) => [
    `=${'('.repeat(99)}B${String(i + 2)}${')'.repeat(99)}`,
  ])
  await chain.write('C!B1', [...wrapped, [1]])
  assert.deepEqual(await chain.read('C!B1'), [['1']])
  await chain.write('C!A1000', [['=A1']])
  assert.deepEqual(await chain.read('C!A1:A2'), [['#REF!'], ['#REF!']])
  await chain.write('C!A1', [['=IF(TRUE,1,A2)'], ['=A1']])
  assert.deepEqual(await chain.read('C!A1:A2'), [['1'], ['1']])

  // An append finds its table among a sheet's worth of loose cells without stalling.
  const loose = await client.made('L')
  const dots = Array.from({ length: 400 }, (_, i) =>
    Array.from({ length: 200 }, (_, j) => ((i + j) % 2 ? '' : 'x')),
  )
  await loose.write('L!A1', dots)
  const began = Date.now()
  const { body } = await client.send('POST', `/${loose.id}/values/L!A1:GR400:append${option}`, {
    values: [['y']],
  })
  assert.equal(obj(body).tableRange, 'L!GR400')
  assert.ok(Date.now() - began < 10_000)
}

// Not asked of live Sheets: a filter's and a rule's formulas follow their rows as cell formulas do.
async function ruleFormulas(client: Client): Promise<void> {
  const following = await client.made('S', 'Other')
  await following.write('S!A1', [['h'], [1], [10], [2], [20]])
  const wanted = (type: string, userEnteredValue: string): Obj => ({
    condition: { type, values: [{ userEnteredValue }] },
  })
  await following.batch(
    {
      setBasicFilter: {
        filter: {
          range: { sheetId: 0, endRowIndex: 5, endColumnIndex: 1 },
          criteria: { 0: wanted('CUSTOM_FORMULA', '=$A2>5') },
        },
      },
    },
    {
      addConditionalFormatRule: {
        rule: {
          ranges: [{ sheetId: 0, startRowIndex: 1, endRowIndex: 5, endColumnIndex: 1 }],
          booleanRule: {
            ...wanted('NUMBER_GREATER', '=$A$4'),
            format: { textFormat: { italic: true } },
          },
        },
      },
    },
  )
  const about = async (of = following): Promise<JsonValue> => {
    const [tab] = arr((await client.send('GET', `/${of.id}`)).body.sheets).map(obj)
    const { criteria = {} } = obj(tab?.basicFilter ?? {})
    const [rule = {}] = arr(tab?.conditionalFormats ?? [])
    return [Object.values(obj(criteria))[0] ?? null, obj(rule).booleanRule ?? null].map(
      (one) =>
        obj(arr(obj(obj(one ?? {}).condition ?? {}).values ?? [])[0] ?? {}).userEnteredValue ??
        null,
    )
  }
  const rowsAt = (startIndex: number, endIndex: number): Obj => ({
    range: { sheetId: 0, dimension: 'ROWS', startIndex, endIndex },
  })
  await following.batch({ insertDimension: rowsAt(0, 1) })
  assert.deepEqual(await about(), ['=$A3>5', '=$A$5'])
  await following.batch({ deleteDimension: rowsAt(2, 3) })
  assert.deepEqual(await about(), ['=$A3>5', '=$A$4'], 'the first row left is the one it is for')
  await following.batch({
    insertDimension: { range: { sheetId: 0, dimension: 'COLUMNS', startIndex: 0, endIndex: 1 } },
  })
  assert.deepEqual(await about(), ['=$B3>5', '=$B$4'])

  // Rows put in first, or a first range gone, leave a formula for the cell that is first now.
  const down = (startRowIndex: number, endRowIndex: number, startColumnIndex = 0): Obj => ({
    ...{ sheetId: 0, startRowIndex, endRowIndex, startColumnIndex },
    endColumnIndex: startColumnIndex + 1,
  })
  const inserted = (range: JsonValue): JsonValue => ({ insertDimension: range })
  const cut = (range: JsonValue): JsonValue => ({ deleteDimension: range })
  const wholeColumn = { sheetId: 0, startColumnIndex: 0, endColumnIndex: 1 }
  for (const [formula, ranges, edit, rule, filter] of [
    ['=A1>5', [wholeColumn], inserted(rowsAt(0, 1)), '=A1>5', '=A1>5'],
    ['=A2>A1', [down(1, 9)], inserted(rowsAt(2, 3)), '=A2>A1', '=A2>A1'],
    ['=A2>A1', [down(0, 8)], inserted(rowsAt(1, 2)), '=A3>A1', '=A2>A1'],
    ['=A1>B$1', [wholeColumn], inserted(rowsAt(0, 1)), '=A1>B$2', '=A1>B$2'],
    ['=A1>Top!B1', [wholeColumn], inserted(rowsAt(0, 1)), '=A2>Top!B1', '=A2>Top!B1'],
    ['=$A2>5', [down(0, 5)], inserted(rowsAt(1, 2)), '=$A3>5', '=$A2>5'],
    ['=A2>5', [down(1, 3), down(5, 7, 2)], cut(rowsAt(1, 3)), '=C4>5', null],
    ['=C6>5', [down(5, 7, 2), down(1, 3)], cut(rowsAt(5, 7)), '=A2>5', null],
  ] as const) {
    const one = await client.made('S', 'Top')
    const custom = wanted('CUSTOM_FORMULA', formula)
    const booleanRule = { ...custom, format: { textFormat: { italic: true } } }
    await one.batch({ addConditionalFormatRule: { rule: { ranges: [...ranges], booleanRule } } })
    if (filter !== null)
      await one.batch({ setBasicFilter: { filter: { range: ranges[0], criteria: { 0: custom } } } })
    await one.batch(edit)
    assert.deepEqual(await about(one), [filter, rule], formula)
  }
}

// Each answer real Sheets gave to the same request.
async function recorded(client: Client): Promise<void> {
  const cellsOf = async (book: Book, range: string, fields: string): Promise<Obj[]> => {
    const query = `ranges=${encodeURIComponent(range)}&fields=sheets.data.rowData.values(${fields})`
    const { body } = await client.send('GET', `/${book.id}?${query}`)
    const [data] = arr(obj(arr(body.sheets)[0]).data).map(obj)
    return arr(data?.rowData).map((row) => obj(arr(obj(row).values ?? [])[0] ?? {}))
  }
  const all = 'userEnteredValue,effectiveValue,formattedValue,userEnteredFormat.numberFormat'
  const typed = await client.made('T')
  await typed.write(
    'T!A1',
    TYPED.map(([text]) => [text]),
  )
  const kept = await cellsOf(typed, `T!A1:A${String(TYPED.length)}`, all)
  for (const [i, [text, held, shown, pattern]] of TYPED.entries()) {
    const { userEnteredValue = {}, formattedValue, userEnteredFormat = {} } = kept[i] ?? {}
    const [entered = null] = Object.values(obj(userEnteredValue))
    const { type } = isObj(entered) ? entered : {}
    const format = obj(obj(userEnteredFormat).numberFormat ?? {})
    assert.deepEqual(
      [type ?? entered, formattedValue ?? null, format.pattern ?? null],
      [held, shown, pattern],
      text,
    )
  }
  for (const { cells, at, rows } of FORMULAS) {
    const book = await client.made('S', 'Other', 'F3x')
    for (const [range, values] of Object.entries(cells)) await book.write(range, values)
    const [column, first] = at
    await book.write(
      `S!${column}${String(first)}`,
      rows.map(([text]) => [text]),
    )
    const range = `S!${column}${String(first)}:${column}${String(first + rows.length - 1)}`
    const read = await cellsOf(book, range, all)
    for (const [i, [text, stored, gives, shown]] of rows.entries()) {
      const { userEnteredValue = {}, effectiveValue = {}, formattedValue } = read[i] ?? {}
      const [value = null] = Object.values(obj(effectiveValue))
      assert.deepEqual(
        [
          obj(userEnteredValue).formulaValue ?? null,
          isObj(value) ? (value.message ?? null) : value,
          formattedValue ?? null,
        ],
        [stored, gives, shown],
        text,
      )
    }
  }
  for (const { cells, filters, rules } of CONDITIONS) {
    const book = await client.made('S')
    await book.write('S!A1', cells)
    const end = arr(cells).length
    const over = (startRowIndex: number): Obj => ({
      sheetId: 0,
      startRowIndex,
      endRowIndex: end,
      endColumnIndex: 1,
    })
    const asked = (type: string, values: readonly string[]): Obj => ({
      type,
      values: values.map((userEnteredValue) => ({ userEnteredValue })),
    })
    for (const [type, values, hidden] of filters) {
      const criteria = { 0: { condition: asked(type, values) } }
      await book.batch({ setBasicFilter: { filter: { range: over(0), criteria } } })
      const query = `ranges=S!A1:A${String(end)}&fields=sheets.data.rowMetadata.hiddenByFilter`
      const { body } = await client.send('GET', `/${book.id}?${query}`)
      const [data] = arr(obj(arr(body.sheets)[0]).data).map(obj)
      const gone = arr(data?.rowMetadata).flatMap((row, i) =>
        obj(row).hiddenByFilter === true ? [i + 1] : [],
      )
      assert.deepEqual(gone, hidden, `filter ${type} ${values.join()}`)
    }
    for (const [type, values, met] of rules) {
      const format = { textFormat: { bold: true } }
      const booleanRule = { condition: asked(type, values), format }
      const rule = { ranges: [over(1)], booleanRule }
      await book.batch({ addConditionalFormatRule: { index: 0, rule } })
      const looks = await cellsOf(book, `S!A1:A${String(end)}`, 'effectiveFormat.textFormat.bold')
      const bold = looks.flatMap((cell, i) =>
        obj(obj(cell.effectiveFormat ?? {}).textFormat ?? {}).bold === true ? [i + 1] : [],
      )
      assert.deepEqual(bold, met, `rule ${type} ${values.join()}`)
      await book.batch({ deleteConditionalFormatRule: { sheetId: 0, index: 0 } })
    }
  }

  // What a filter and a rule both refuse in a condition.
  const book = await client.made('S')
  for (const [condition, why] of [
    [{}, 'No conditionType specified.'],
    [{ type: 'TEXT_NOT_EQ' }, "ConditionType 'TEXT_NOT_EQ' is not supported in "],
    [
      { type: 'NUMBER_GREATER' },
      "ConditionType 'NUMBER_GREATER' requires exactly one ConditionValue, but 0 values were supplied.",
    ],
    [
      { type: 'NUMBER_BETWEEN', values: ['1'] },
      "ConditionType 'NUMBER_BETWEEN' requires exactly two ConditionValues, but 1 value was supplied.",
    ],
    [
      { type: 'BLANK', values: ['1'] },
      "ConditionType 'BLANK' requires no ConditionValues, but 1 value was supplied.",
    ],
    ...['x', '1/2/2024', 'TRUE', '+', '=1+'].map((text) => [
      { type: 'NUMBER_GREATER', values: [text] },
      `Invalid ConditionValue.userEnteredValue: ${text} for ConditionType: NUMBER_GREATER`,
    ]),
    [
      { type: 'CUSTOM_FORMULA', values: ['A2=5'] },
      'Invalid ConditionValue.userEnteredValue: A2=5 for ConditionType: CUSTOM_FORMULA',
    ],
    [{ type: 'NUMBER_EQ', values: [''] }, '500 Internal error encountered.'],
    ...['50%', '$5', '1e3', '1,234', '=1/0', '=NOPE(1)'].map((text) => [
      { type: 'NUMBER_GREATER', values: [text] },
      null,
    ]),
  ] as [{ type?: string; values?: string[] }, string | null][]) {
    const values = (condition.values ?? []).map((userEnteredValue) => ({ userEnteredValue }))
    const range = { sheetId: 0, endRowIndex: 5, endColumnIndex: 1 }
    const whole = { ...condition, values }
    const requests: [string, string, JsonValue][] = [
      ['setBasicFilter', 'filters.', { filter: { range, criteria: { 0: { condition: whole } } } }],
      [
        'addConditionalFormatRule',
        'conditional formats.',
        { rule: { ranges: [range], booleanRule: { condition: whole, format: {} } } },
      ],
    ]
    for (const [name, where, body] of requests) {
      if (why === null) await book.batch({ [name]: body })
      else {
        const said = why.endsWith(' in ') ? why + where : why
        const start = said.startsWith('500') ? '' : `400 Invalid requests[0].${name}: `
        assert.equal(await book.refused({ [name]: body }), start + said)
      }
    }
  }
  assert.match(
    await book.refused({ addConditionalFormatRule: { rule: { ranges: [{ sheetId: 0 }] } } }),
    /must have either booleanRule or gradientRule set/,
  )

  // Where a filter, a band and a rule over rows 3 to 5 go as rows move; null is a refusal.
  const over = { sheetId: 0, startRowIndex: 2, endRowIndex: 5, endColumnIndex: 2 }
  const rowsOf = (range: JsonValue | undefined): JsonValue[] => {
    const { startRowIndex = 0, endRowIndex = null } = obj(range)
    return [startRowIndex, endRowIndex]
  }
  for (const [startIndex, endIndex, destinationIndex, one, split] of [
    [
      4,
      5,
      8,
      [2, 8],
      [
        [2, 4],
        [7, 8],
      ],
    ],
    [
      3,
      4,
      8,
      [2, 4],
      [
        [2, 4],
        [7, 8],
      ],
    ],
    [
      4,
      5,
      0,
      [3, 5],
      [
        [0, 1],
        [3, 5],
      ],
    ],
    [2, 5, 9, [6, 9], [[6, 9]]],
    [
      8,
      9,
      3,
      [2, 6],
      [
        [2, 3],
        [4, 6],
      ],
    ],
    [4, 5, 3, [2, 5], [[2, 5]]],
    [2, 3, 8, null, null],
    [2, 3, 0, null, null],
    [2, 3, 4, null, null],
  ] as const) {
    const moving = await client.made('S')
    const color = { rgbColor: { red: 1 } }
    const rowProperties = { firstBandColorStyle: color, secondBandColorStyle: color }
    const booleanRule = { condition: { type: 'NOT_BLANK' }, format: {} }
    await moving.batch(
      { setBasicFilter: { filter: { range: over } } },
      { addBanding: { bandedRange: { range: over, rowProperties } } },
      { addConditionalFormatRule: { rule: { ranges: [over], booleanRule } } },
    )
    const source = { sheetId: 0, dimension: 'ROWS', startIndex, endIndex }
    const move = { moveDimension: { source, destinationIndex } }
    if (one === null) {
      assert.match(await moving.refused(move), /header row of a filter/)
      continue
    }
    await moving.batch(move)
    const [tab] = arr((await client.send('GET', `/${moving.id}`)).body.sheets).map(obj)
    assert.deepEqual(rowsOf(obj(tab?.basicFilter).range), one)
    assert.deepEqual(rowsOf(obj(arr(tab?.bandedRanges)[0]).range), one)
    assert.deepEqual(arr(obj(arr(tab?.conditionalFormats)[0]).ranges).map(rowsOf), split)
  }

  // A pattern needs its type, and an empty one is none.
  const formatted = (numberFormat: Obj): JsonValue => ({
    repeatCell: {
      range: { sheetId: 0, endRowIndex: 1, endColumnIndex: 1 },
      cell: { userEnteredFormat: { numberFormat } },
      fields: 'userEnteredFormat.numberFormat',
    },
  })
  assert.match(
    await book.refused(formatted({ pattern: '0.0' })),
    /A number format type must be specified when setting the number format pattern/,
  )
  await book.batch(formatted({ type: 'NUMBER', pattern: '' }))
  const [bare] = await cellsOf(book, 'S!A1', 'userEnteredFormat')
  assert.deepEqual(bare, { userEnteredFormat: { numberFormat: { type: 'NUMBER' } } })

  // What is refused, and with which words.
  const plain = await client.made('P')
  for (const [method, path, body, want] of REFUSED_CALLS)
    assert.equal(await client.refusal(method, `/${plain.id}${path}`, body ?? undefined), want)
  for (const [kind, body, want] of REFUSED_REQUESTS)
    assert.equal(await plain.refused({ [kind]: body }), `400 Invalid requests[0].${kind}: ${want}`)
  for (const request of FAILED_REQUESTS)
    assert.equal(await plain.refused(request), '500 Internal error encountered.')
  assert.equal(await plain.read('P!A1'), null, 'a refused batch write wrote its first range')

  // A formula that shows nothing is no part of the table an append goes under.
  await plain.write('P!A1', [['h'], ['=""']])
  const under = `/${plain.id}/values/P!A1:append?valueInputOption=RAW`
  const appended = await client.send('POST', under, { values: [['v']] })
  assert.equal(appended.body.tableRange, 'P!A1')
  assert.equal(obj(appended.body.updates).updatedRange, 'P!A2')

  // A file's text is its first tab's, padded to the widest row.
  const files = await client.made('X')
  await files.write('X!A1', [['a\tb', 'a\r\nb', '"q"', "it's"], [], ['x', '1e20']])
  for (const [type, want] of [
    ['text/csv', 'a\tb,"a\r\nb","""q""",it\'s\r\n,,,\r\nx,1.00E+20,,'],
    ['text/tab-separated-values', 'a b\ta\r b\t"q"\tit\'s\r\n\t\t\t\r\nx\t1.00E+20\t\t'],
  ] as const) {
    const exported = await fetch(
      `${client.at}/drive/v3/files/${files.id}/export?mimeType=${encodeURIComponent(type)}`,
      { headers: client.headers },
    )
    assert.equal(await exported.text(), want)
    assert.match(exported.headers.get('content-type') ?? '', new RegExp(`^${type}`))
  }
}

/**
 * What the Sheets API does beyond the values the recordings cover, each from
 * Google's reference and guides or an error it was reported to give.
 *
 * @param at the sim's endpoint.
 */
export async function sheetsHttp(at: string): Promise<void> {
  const reset = await fetch(`${at}/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tenants: ['sheets'], epoch: '2026-02-01T00:00:00Z' }),
  })
  assert.equal(reset.status, 200)
  const client = new Client(at)
  await bodies(client)
  await answers(client)
  await tabs(client)
  await books(client)
  await dimensions(client)
  await formulas(client)
  await ranges(client)
  await edges(client)
  await recorded(client)
  await ruleFormulas(client)
}
