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

import { route } from '../wire/route.ts'
import type { RouteOpts } from '../wire/route.ts'
import type { JsonValue, Route, Reply } from '../../../engine/index.ts'
import { may } from '../drive/access.ts'
import { createDriveItem, touchNative } from '../drive/item.ts'
import { asObj, asObjArr, asStr, asStrArr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { SHEET_MIME } from '../wire/mime.ts'
import {
  googleError,
  idVerbOf,
  invalidArgument,
  isReply,
  NO_ENTITY,
  ok,
  unknownRoute,
  verbOf,
} from '../wire/reply.ts'
import { parseA1, spanLabel } from './a1.ts'
import { BATCH_UPDATE, copySheetTo, sheetsBatchUpdate } from './batch.ts'
import { insertDimension } from './dimension.ts'
import { clearRange, newTab, rangeLabelFor, rangeValues } from './grid.ts'
import type { Render } from './grid.ts'
import { parseMask, pickMask, readMask } from './mask.ts'
import type { MaskPath } from './mask.ts'
import {
  DATES_OPTION,
  DIMENSION,
  INPUT_OPTION,
  INSERT_OPTION,
  RENDER_OPTION,
  SHEET_PROPERTIES,
  SPREADSHEET,
  VALUE_RANGE,
} from './fields.ts'
import type { Fields } from './fields.ts'
import { UNTITLED, WHOLE, writeBookProperties, writeTabs } from './properties.ts'
import { bodyOf, invalidValue, queryOf, unreadable } from './proto.ts'
import { COMMENTS_OMITTED, fmtSpreadsheet } from './spreadsheet.ts'
import { tableIn } from './table.ts'
import {
  askedRange,
  batchClearValues,
  batchGetValues,
  batchUpdateValues,
  noInputOption,
  rangesOf,
  sentRows,
  unparseable,
  valueRange,
  valuesRefusal,
  noRoom,
  writeRefusal,
  writeSent,
} from './values.ts'
import type { WriteAs } from './values.ts'
import type { GwsCtx, GwsHandler } from '../wire/route.ts'

// A spreadsheet id holds no colon. A values range is the rest of the path, and
// it holds colons of its own.
const ID: RouteOpts = { classes: { id: 'id' } }
const ID_WRITE: RouteOpts = { classes: { id: 'id' }, write: true }
const RANGE: RouteOpts = { classes: { range: 'rest' } }
const RANGE_WRITE: RouteOpts = { classes: { range: 'rest' }, write: true }

const READ: Fields = [
  ['majorDimension', DIMENSION],
  ['valueRenderOption', RENDER_OPTION],
  ['dateTimeRenderOption', DATES_OPTION],
]
const RANGES: Fields = [['ranges', { list: 'string' }]]
// How a write reads its values, and how it tells them back.
const WRITE: Fields = [
  ['valueInputOption', INPUT_OPTION],
  ['includeValuesInResponse', 'bool'],
  ['responseValueRenderOption', RENDER_OPTION],
  ['responseDateTimeRenderOption', DATES_OPTION],
]
const GET: Fields = [
  ...RANGES,
  ['includeGridData', 'bool'],
  ['excludeTablesInBandedRanges', 'bool'],
  ['commentsViewMode', 'string'],
]

const ID_FIELD = ['spreadsheetId', 'string'] as const
const UPDATED: Fields = [
  ID_FIELD,
  ['updatedRange', 'string'],
  ['updatedRows', 'int32'],
  ['updatedColumns', 'int32'],
  ['updatedCells', 'int32'],
  ['updatedData', VALUE_RANGE],
]
const BATCH_UPDATED: Fields = [
  ID_FIELD,
  ['totalUpdatedRows', 'int32'],
  ['totalUpdatedColumns', 'int32'],
  ['totalUpdatedCells', 'int32'],
  ['totalUpdatedSheets', 'int32'],
  ['responses', { list: UPDATED }],
]
const BATCH_REPLY: Fields = [
  ID_FIELD,
  ['replies', null],
  ['updatedSpreadsheet', SPREADSHEET],
  ['commentUpdateState', 'string'],
]

/**
 * One method: its query read as the message it fills, and its answer cut down
 * to what `fields` names.
 */
function method(
  query: Fields,
  answer: Fields,
  run: (ctx: GwsCtx, asked: JsonObj) => Reply,
): GwsHandler {
  return (ctx) => {
    const asked = queryOf(ctx, query)
    if (isReply(asked)) return asked
    const paths = readMask(ctx.query.get('fields') ?? '', answer)
    if (paths === null) return invalidArgument('Request contains an invalid argument.')
    const reply = run(ctx, asked)
    return paths.length === 0 || reply.status !== 200
      ? reply
      : ok(pickMask(reply.body as JsonValue, paths))
  }
}

const rendering = (option: JsonValue | undefined, dates: JsonValue | undefined): Render => ({
  option: asStr(option) ?? 'FORMATTED_VALUE',
  datesAsText: dates === 'FORMATTED_STRING',
})

const askedRender = (asked: JsonObj): Render =>
  rendering(asked.valueRenderOption, asked.dateTimeRenderOption)

const valuesBatchGet = method(
  [...RANGES, ...READ],
  [ID_FIELD, ['valueRanges', { list: VALUE_RANGE }]],
  (ctx, asked) =>
    batchGetValues(
      ctx.db,
      ctx.params.id ?? '',
      asStrArr(asked.ranges) ?? [],
      askedRender(asked),
      asked.majorDimension === 'COLUMNS',
    ),
)

const askedWrite = ({ db }: GwsCtx, asked: JsonObj): WriteAs => ({
  thisYear: new Date(db.current()).getUTCFullYear(),
  option: asStr(asked.valueInputOption) ?? '',
  render:
    asked.includeValuesInResponse === true
      ? rendering(asked.responseValueRenderOption, asked.responseDateTimeRenderOption)
      : null,
})

const valuesBatchUpdate = method([], BATCH_UPDATED, (ctx) => {
  const body = bodyOf(ctx, [...WRITE, ['data', { list: VALUE_RANGE }]])
  if (isReply(body)) return body
  const data = asObjArr(body.data)
  return (
    noInputOption(body.valueInputOption) ??
    batchUpdateValues(ctx.db, ctx.params.id ?? '', data, askedWrite(ctx, body))
  )
})

const valuesBatchClear = method([], [ID_FIELD, ['clearedRanges', null]], (ctx) => {
  const body = bodyOf(ctx, RANGES)
  if (isReply(body)) return body
  return batchClearValues(ctx.db, ctx.params.id ?? '', asStrArr(body.ranges) ?? [])
})

function valuesBatchWrite(ctx: GwsCtx): Promise<Reply> | Reply {
  const op = ctx.params.op ?? ''
  if (verbOf(op, 'batchUpdate') === 'values') return valuesBatchUpdate(ctx)
  if (verbOf(op, 'batchClear') === 'values') return valuesBatchClear(ctx)
  return unknownRoute('POST', ctx.url.pathname)
}

const copyTo = method([], SHEET_PROPERTIES, (ctx) => {
  const body = bodyOf(ctx, [['destinationSpreadsheetId', 'string']])
  if (isReply(body)) return body
  const sheetId = verbOf(ctx.params.sheet ?? '', 'copyTo') ?? ''
  if (!/^-?\d+$/.test(sheetId))
    return unreadable([invalidValue('sheet_id', 'TYPE_INT32', `"${sheetId}"`)])
  const destination = asStr(body.destinationSpreadsheetId) ?? ''
  // Reading the source is enough to copy from it; the copy writes the
  // destination, which its caller must be able to edit.
  const target = ctx.db.files.get(destination)
  if (target !== undefined && !may(ctx.db, target, 'writer')) {
    return googleError(403, 'The caller does not have permission', 'PERMISSION_DENIED')
  }
  return copySheetTo(ctx.db, ctx.params.id ?? '', Number(sheetId), destination)
})

// A1 ranges legitimately contain ':' (Sheet1!A1:C1), so the :append and
// :clear suffixes are stripped explicitly instead of pattern-matched.
function splitValuesRange(raw: string): { range: string; append: boolean; clear: boolean } {
  const appended = verbOf(raw, 'append')
  if (appended !== null) return { range: appended, append: true, clear: false }
  const cleared = verbOf(raw, 'clear')
  if (cleared !== null) return { range: cleared, append: false, clear: true }
  return { range: raw, append: false, clear: false }
}

const readValues = method(READ, VALUE_RANGE, (ctx, asked) => {
  const sheet = ctx.db.sheets.get(ctx.params.id ?? '')
  if (sheet === undefined) return NO_ENTITY
  const range = askedRange(sheet, ctx.params.range ?? '')
  if (isReply(range)) return range
  const { option, datesAsText } = askedRender(asked)
  const rows = rangeValues(range, sheet.tabs, option, datesAsText)
  return ok(valueRange(rangeLabelFor(range), rows, asked.majorDimension === 'COLUMNS'))
})

const clearValues = method([], [ID_FIELD, ['clearedRange', 'string']], (ctx) => {
  const body = bodyOf(ctx, [])
  if (isReply(body)) return body
  const id = ctx.params.id ?? ''
  const sheet = ctx.db.sheets.get(id)
  if (sheet === undefined) return NO_ENTITY
  const range = askedRange(sheet, splitValuesRange(ctx.params.range ?? '').range)
  if (isReply(range)) return range
  const clearedRange = rangeLabelFor(range)
  clearRange(range)
  touchNative(ctx.db, id)
  return ok({ spreadsheetId: id, clearedRange })
})

// A range said again in the body is said in the same words.
function saidAgain(range: string, sent: JsonObj): Reply | null {
  const named = asStr(sent.range) || range
  return named === range
    ? null
    : invalidArgument(`Request range[${range}] does not match value's range[${named}]`)
}

const appendValues = method(
  [...WRITE, ['insertDataOption', INSERT_OPTION]],
  [ID_FIELD, ['tableRange', 'string'], ['updates', UPDATED]],
  (ctx, asked) => {
    const sent = bodyOf(ctx, VALUE_RANGE, 'data')
    if (isReply(sent)) return sent
    const id = ctx.params.id ?? ''
    const sheet = ctx.db.sheets.get(id)
    if (sheet === undefined) return NO_ENTITY
    const named = splitValuesRange(ctx.params.range ?? '').range
    const bad = noInputOption(asked.valueInputOption) ?? saidAgain(named, sent)
    if (bad !== null) return bad
    const why = valuesRefusal(sent)
    if (why !== null) return invalidArgument(why)
    const range = parseA1(sheet, named)
    if (range === null) return unparseable(named)
    const { tab } = range
    const table = tableIn(range, sheet.tabs)
    const startRow = table?.bottom ?? range.startRow
    const at = { ...range, startRow, startCol: table?.left ?? range.startCol, anchor: true }
    const inserting = asked.insertDataOption === 'INSERT_ROWS'
    const refused = noRoom(sheet, [[at, sent]], inserting ? sentRows(sent).length : 0)
    if (refused !== null) return invalidArgument(refused)
    if (inserting) {
      const endIndex = startRow + sentRows(sent).length
      insertDimension({ tabs: sheet.tabs, tab, dimension: 'ROWS', startIndex: startRow, endIndex })
    }
    const { answer } = writeSent(id, sheet, at, sent, askedWrite(ctx, asked))
    touchNative(ctx.db, id)
    const tableRange =
      table === null
        ? {}
        : { tableRange: spanLabel(tab, table.top, table.left, table.bottom - 1, table.right - 1) }
    return ok({ spreadsheetId: id, ...tableRange, updates: answer() })
  },
)

function writeRange(ctx: GwsCtx): Promise<Reply> | Reply {
  const { append, clear } = splitValuesRange(ctx.params.range ?? '')
  if (clear) return clearValues(ctx)
  return append ? appendValues(ctx) : unknownRoute('POST', ctx.url.pathname)
}

const putValues = method(WRITE, UPDATED, (ctx, asked) => {
  const sent = bodyOf(ctx, VALUE_RANGE, 'data')
  if (isReply(sent)) return sent
  const id = ctx.params.id ?? ''
  const sheet = ctx.db.sheets.get(id)
  if (sheet === undefined) return NO_ENTITY
  const bad = noInputOption(asked.valueInputOption)
  if (bad !== null) return bad
  const named = ctx.params.range ?? ''
  const range = askedRange(sheet, named)
  if (isReply(range)) return range
  const other = saidAgain(named, sent)
  if (other !== null) return other
  const why = writeRefusal(range, sent) ?? noRoom(sheet, [[range, sent]])
  if (why !== null) return invalidArgument(why)
  const { answer } = writeSent(id, sheet, range, sent, askedWrite(ctx, asked))
  touchNative(ctx.db, id)
  return ok(answer())
})

// What a new spreadsheet is made of, and the field Google fills in itself.
const CREATED = new Set(['properties', 'sheets', 'spreadsheetUrl'])

const createSpreadsheet = method([], SPREADSHEET, (ctx) => {
  const body = bodyOf(ctx, SPREADSHEET, 'spreadsheet')
  if (isReply(body)) return body
  if (body.spreadsheetId !== undefined)
    return invalidArgument('Invalid spreadsheet.spreadsheetId: The id is invalid.')
  // It is made whole before its file is: a refused create leaves
  // nothing in Drive, as Google's does.
  const tabs = [newTab(0, 'Sheet1')]
  const sheet = { title: UNTITLED, tabs, nextSheetId: 1, properties: {} }
  const asked = asObjArr(body.sheets)
  const [unmodeled] = Object.keys(body).filter((name) => !CREATED.has(name))
  if (unmodeled !== undefined) return invalidArgument(`Unsupported field: ${unmodeled}`)
  const unwritten = writeBookProperties(sheet, asObj(body.properties), WHOLE)
  if (unwritten !== null) return invalidArgument(`Invalid properties: ${unwritten}`)
  const refused = asked.length > 0 ? writeTabs(sheet, asked) : null
  if (refused !== null) return invalidArgument(refused)
  const item = createDriveItem(ctx.db, sheet.title, SHEET_MIME, [], Buffer.alloc(0))
  ctx.db.sheets.set(item.id, sheet)
  return ok(fmtSpreadsheet(sheet, item.id))
})

// Whether a mask over a spreadsheet takes in what its cells hold.
const namesGrid = (paths: readonly MaskPath[]): boolean =>
  paths.some(
    ([head = '*', part = '*']) =>
      head === '*' || (head === 'sheets' && (part === '*' || part === 'data')),
  )

const getSpreadsheet = method(GET, SPREADSHEET, (ctx, asked) => {
  const id = ctx.params.id ?? ''
  const sheet = ctx.db.sheets.get(id)
  if (sheet === undefined) return NO_ENTITY
  const ranges = rangesOf(sheet, asStrArr(asked.ranges) ?? [])
  if (isReply(ranges)) return ranges
  const paths = parseMask(ctx.query.get('fields') ?? '', true)
  if (paths.length === 0)
    return ok(fmtSpreadsheet(sheet, id, asked.includeGridData === true, ranges))
  return ok({
    ...fmtSpreadsheet(sheet, id, namesGrid(paths), ranges),
    commentsViewMode: COMMENTS_OMITTED,
  })
})

const updateSpreadsheet = method([], BATCH_REPLY, (ctx) => {
  const body = bodyOf(ctx, BATCH_UPDATE)
  if (isReply(body)) return body
  const id = idVerbOf(ctx.params.target ?? '', 'batchUpdate') ?? ''
  // A mask says whether the spreadsheet comes with its cells, whatever the body says.
  const paths = parseMask(ctx.query.get('fields') ?? '', true)
  const book = paths.flatMap(([head, ...rest]) =>
    head === '*' || head === 'updatedSpreadsheet' ? [rest] : [],
  )
  const grid = paths.length === 0 ? body.responseIncludeGridData === true : namesGrid(book)
  const echo = { ...body, responseIncludeGridData: grid }
  return sheetsBatchUpdate(ctx.db, id, asObjArr(body.requests), echo)
})

export function sheetsRoutes(): Route[] {
  return [
    route('POST', '/v4/spreadsheets', createSpreadsheet, { write: true }),
    route('GET', '/v4/spreadsheets/:id/values/:range', readValues, RANGE),
    route('POST', '/v4/spreadsheets/:id/values/:range', writeRange, RANGE_WRITE),
    route('PUT', '/v4/spreadsheets/:id/values/:range', putValues, RANGE_WRITE),
    route(
      'GET',
      '/v4/spreadsheets/:id/:op',
      (ctx) =>
        verbOf(ctx.params.op ?? '', 'batchGet') === 'values'
          ? valuesBatchGet(ctx)
          : unknownRoute('GET', ctx.url.pathname),
      ID,
    ),
    route('POST', '/v4/spreadsheets/:id/:op', valuesBatchWrite, ID_WRITE),
    route(
      'POST',
      '/v4/spreadsheets/:id/sheets/:sheet',
      (ctx) =>
        verbOf(ctx.params.sheet ?? '', 'copyTo') === null
          ? unknownRoute('POST', ctx.url.pathname)
          : copyTo(ctx),
      ID_WRITE,
    ),
    route('GET', '/v4/spreadsheets/:id', getSpreadsheet, ID),
    route(
      'POST',
      '/v4/spreadsheets/:target',
      (ctx) =>
        idVerbOf(ctx.params.target ?? '', 'batchUpdate') === null
          ? unknownRoute('POST', ctx.url.pathname)
          : updateSpreadsheet(ctx),
      { write: true },
    ),
  ]
}
