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
import type { KitRoute, Reply } from '../../kit/typescript/index.ts'
import { may } from '../drive/access.ts'
import { createDriveItem, touchNative } from '../drive/item.ts'
import type { C } from '../store/client.ts'
import type { GwsState } from '../store/state.ts'
import type { SheetTab } from '../store/types.ts'
import { asGrid, asNum, asObj, asObjArr, asStr, asStrArr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { SHEET_MIME } from '../wire/mime.ts'
import { NOT_FOUND, googleError, idVerbOf, ok, unknownRoute, verbOf } from '../wire/reply.ts'
import type { Ctx } from '../../kit/typescript/index.ts'
import { parseA1, rangeLabel, spanLabel } from './a1.ts'
import type { A1Range } from './a1.ts'
import { copySheetTo, sheetsBatchUpdate } from './batch.ts'
import { clearRange, newTab, rangeLabelFor, rangeValues, tabExtent, writeValues } from './grid.ts'
import { badField, parseMask, pickMask } from './mask.ts'
import { SPREADSHEET } from './fields.ts'
import { fmtSpreadsheet } from './spreadsheet.ts'
import {
  batchClearValues,
  batchGetValues,
  batchUpdateValues,
  noInputOption,
  unparseable,
  valueRange,
} from './values.ts'

type GwsCtx = Ctx<GwsState>

// The old fake spelled a spreadsheet id `[^/:]+` and the values range `(.+)`:
// the range is the rest of the path, and it holds colons of its own.
const ID: RouteOpts = { classes: { id: 'id' } }
const ID_WRITE: RouteOpts = { classes: { id: 'id' }, write: true }
const RANGE: RouteOpts = { classes: { range: 'rest' } }
const RANGE_WRITE: RouteOpts = { classes: { range: 'rest' }, write: true }

// The values *batch* methods hang off `values:` with no range segment, so
// they are one route on the segment after the spreadsheet id, told apart by
// the verb the segment ends with; the `values/<range>` routes below need the
// slash and so can never reach them.
function valuesBatchGet(ctx: GwsCtx): Reply {
  const id = verbOf(ctx.params.op ?? '', 'batchGet')
  if (id !== 'values') return unknownRoute('GET', ctx.url.pathname)
  return batchGetValues(
    ctx.db,
    ctx.params.id ?? '',
    ctx.query.getAll('ranges'),
    ctx.query.get('valueRenderOption') ?? 'FORMATTED_VALUE',
    ctx.query.get('majorDimension') === 'COLUMNS',
  )
}

function valuesBatchWrite(ctx: GwsCtx): Reply {
  const op = ctx.params.op ?? ''
  const body = asObj(ctx.json())
  if (verbOf(op, 'batchUpdate') === 'values') {
    const option = asStr(body.valueInputOption) ?? null
    const missing = noInputOption(option)
    if (missing !== null) return missing
    return batchUpdateValues(ctx.db, ctx.params.id ?? '', asObjArr(body.data), option ?? '')
  }
  if (verbOf(op, 'batchClear') === 'values') {
    return batchClearValues(ctx.db, ctx.params.id ?? '', asStrArr(body.ranges) ?? [])
  }
  return unknownRoute('POST', ctx.url.pathname)
}

function copyTo(ctx: GwsCtx): Reply {
  const sheetId = verbOf(ctx.params.sheet ?? '', 'copyTo')
  if (sheetId === null || !/^\d+$/.test(sheetId)) return unknownRoute('POST', ctx.url.pathname)
  const id = ctx.params.id ?? ''
  const destination = String(asObj(ctx.json()).destinationSpreadsheetId ?? id)
  // Reading the source is enough to copy from it; the copy writes the
  // destination, which its caller must be able to edit.
  const target = ctx.db.files.get(destination)
  if (target !== undefined && !may(ctx.db, target, 'writer')) {
    return googleError(403, 'The caller does not have permission', 'PERMISSION_DENIED')
  }
  return copySheetTo(ctx.db, id, Number.parseInt(sheetId, 10), destination)
}

// A1 ranges legitimately contain ':' (Sheet1!A1:C1), so the :append and
// :clear suffixes are stripped explicitly instead of pattern-matched.
function splitValuesRange(raw: string): { range: string; append: boolean; clear: boolean } {
  const appended = verbOf(raw, 'append')
  if (appended !== null) return { range: appended, append: true, clear: false }
  const cleared = verbOf(raw, 'clear')
  if (cleared !== null) return { range: cleared, append: false, clear: true }
  return { range: raw, append: false, clear: false }
}

function readValues(ctx: GwsCtx): Reply {
  const sheet = ctx.db.sheets.get(ctx.params.id ?? '')
  if (sheet === undefined) return NOT_FOUND
  const rangeStr = splitValuesRange(ctx.params.range ?? '').range
  const range = parseA1(sheet, rangeStr)
  if (range === null) return unparseable(rangeStr)
  const rows = rangeValues(
    range,
    sheet.tabs,
    ctx.query.get('valueRenderOption') ?? 'FORMATTED_VALUE',
  )
  const byColumn = ctx.query.get('majorDimension') === 'COLUMNS'
  return ok(valueRange(rangeLabelFor(range), rows, byColumn))
}

function writeRange(ctx: GwsCtx): Reply {
  const id = ctx.params.id ?? ''
  const sheet = ctx.db.sheets.get(id)
  if (sheet === undefined) return NOT_FOUND
  const parts = splitValuesRange(ctx.params.range ?? '')
  const range = parseA1(sheet, parts.range)
  if (range === null) return unparseable(parts.range)
  if (parts.clear) {
    // A tab's size counts its filled cells, so the label is read first.
    const clearedRange = rangeLabelFor(range)
    clearRange(range)
    touchNative(ctx.db, id)
    return ok({ spreadsheetId: id, clearedRange })
  }
  if (!parts.append) return unknownRoute('POST', ctx.url.pathname)
  const missing = noInputOption(ctx.query.get('valueInputOption'))
  if (missing !== null) return missing
  const values = asGrid(asObj(ctx.json()).values)
  const extent = tabExtent(range.tab)
  const startRow = Math.max(extent.rows, range.startRow)
  const cells = writeValues(
    range,
    values,
    startRow,
    ctx.query.get('valueInputOption') ?? 'USER_ENTERED',
  )
  touchNative(ctx.db, id)
  return ok({
    spreadsheetId: id,
    // The table the append found, which the live API reports only when there
    // was one; an empty tab has no tableRange at all.
    ...(extent.rows > 0
      ? { tableRange: spanLabel(range.tab, 0, 0, extent.rows - 1, extent.cols - 1) }
      : {}),
    updates: {
      spreadsheetId: id,
      updatedRange: rangeLabel(range.tab, startRow, range.startCol, values),
      updatedRows: values.length,
      updatedColumns: values.length > 0 ? Math.max(...values.map((r) => r.length)) : 0,
      updatedCells: cells,
    },
  })
}

function putValues(ctx: GwsCtx): Reply {
  const id = ctx.params.id ?? ''
  const sheet = ctx.db.sheets.get(id)
  if (sheet === undefined) return NOT_FOUND
  const missing = noInputOption(ctx.query.get('valueInputOption'))
  if (missing !== null) return missing
  const rangeStr = splitValuesRange(ctx.params.range ?? '').range
  const range = parseA1(sheet, rangeStr)
  if (range === null) return unparseable(rangeStr)
  const values = asGrid(asObj(ctx.json()).values)
  const cells = writeValues(
    range,
    values,
    range.startRow,
    ctx.query.get('valueInputOption') ?? 'USER_ENTERED',
  )
  touchNative(ctx.db, id)
  return ok({
    spreadsheetId: id,
    updatedRange: rangeLabel(range.tab, range.startRow, range.startCol, values),
    updatedRows: values.length,
    updatedColumns: values.length > 0 ? Math.max(...values.map((r) => r.length)) : 0,
    updatedCells: cells,
  })
}

// The tabs a new spreadsheet asks for, each keeping the id and title it gives.
// A tab with no title, or an empty one, takes the first `SheetN` no other tab
// holds, and a tab with no id the first number no other tab holds; two tabs
// giving one title or one id are refused, as Sheets refuses them.
function askedTabs(asked: JsonObj[]): SheetTab[] | Reply {
  const props = asked.map((one) => asObj(one.properties))
  const titles = props.map((one) => asStr(one.title) || undefined)
  const ids = props.map((one) => asNum(one.sheetId))
  for (const [i, title] of titles.entries()) {
    if (title !== undefined && titles.indexOf(title) !== i) {
      return googleError(
        400,
        `Invalid sheets[${String(i)}]: A sheet with the name "${title}" already exists. Please enter another name.`,
        'INVALID_ARGUMENT',
      )
    }
  }
  for (const [i, id] of ids.entries()) {
    if (id !== undefined && ids.indexOf(id) !== i) {
      return googleError(
        400,
        `Invalid sheets[${String(i)}]: Sheet with id ${String(id)} already exists.`,
        'INVALID_ARGUMENT',
      )
    }
  }
  const takenTitles = new Set(titles.filter((title) => title !== undefined))
  const takenIds = new Set(ids.filter((id) => id !== undefined))
  return props.map((_, i) => {
    let title = titles[i]
    for (let n = i + 1; title === undefined; n += 1) {
      if (!takenTitles.has(`Sheet${String(n)}`)) title = `Sheet${String(n)}`
    }
    takenTitles.add(title)
    let id = ids[i]
    for (let n = i; id === undefined; n += 1) if (!takenIds.has(n)) id = n
    takenIds.add(id)
    return newTab(id, title)
  })
}

export function sheetsRoutes(): KitRoute<C>[] {
  return [
    route(
      'POST',
      '/v4/spreadsheets',
      (ctx) => {
        const body = asObj(ctx.json())
        const title = String(asObj(body.properties).title ?? 'Untitled spreadsheet')
        // The tabs are checked before the file is made: a refused create
        // leaves nothing in Drive, as Google's does.
        const asked = asObjArr(body.sheets)
        const tabs = asked.length > 0 ? askedTabs(asked) : null
        if (tabs !== null && !Array.isArray(tabs)) return tabs
        const item = createDriveItem(
          ctx.db,
          title,
          SHEET_MIME,
          [],
          Buffer.alloc(0),
          ctx.db.nextId('sheet'),
        )
        const sheet = ctx.db.sheets.get(item.id)
        if (sheet === undefined) return NOT_FOUND
        if (tabs !== null) {
          sheet.tabs = tabs
          sheet.nextSheetId = Math.max(...tabs.map((tab) => tab.sheetId)) + 1
        }
        return ok(fmtSpreadsheet(sheet, item.id))
      },
      { write: true },
    ),
    route('GET', '/v4/spreadsheets/:id/values/:range', readValues, RANGE),
    route('POST', '/v4/spreadsheets/:id/values/:range', writeRange, RANGE_WRITE),
    route('PUT', '/v4/spreadsheets/:id/values/:range', putValues, RANGE_WRITE),
    route('GET', '/v4/spreadsheets/:id/:op', valuesBatchGet, ID),
    route('POST', '/v4/spreadsheets/:id/:op', valuesBatchWrite, ID_WRITE),
    route('POST', '/v4/spreadsheets/:id/sheets/:sheet', copyTo, ID_WRITE),
    route(
      'GET',
      '/v4/spreadsheets/:id',
      (ctx) => {
        const id = ctx.params.id ?? ''
        const sheet = ctx.db.sheets.get(id)
        if (sheet === undefined) return NOT_FOUND
        const ranges: A1Range[] = []
        for (const rangeStr of ctx.query.getAll('ranges')) {
          const range = parseA1(sheet, rangeStr)
          if (range === null) return unparseable(rangeStr)
          ranges.push(range)
        }
        const fields = ctx.query.get('fields')
        if (fields === null)
          return ok(fmtSpreadsheet(sheet, id, ctx.query.get('includeGridData') === 'true', ranges))
        const paths = parseMask(fields, true)
        if (badField(paths, SPREADSHEET, true) !== null)
          return googleError(400, 'Request contains an invalid argument.', 'INVALID_ARGUMENT')
        const grid = paths.some(
          ([head, part]) =>
            head === '*' ||
            (head === 'sheets' && (part === undefined || part === '*' || part === 'data')),
        )
        return ok(pickMask(fmtSpreadsheet(sheet, id, grid, ranges), paths))
      },
      ID,
    ),
    route(
      'POST',
      '/v4/spreadsheets/:target',
      (ctx) => {
        const id = idVerbOf(ctx.params.target ?? '', 'batchUpdate')
        if (id === null) return unknownRoute('POST', ctx.url.pathname)
        return sheetsBatchUpdate(ctx.db, id, asObjArr(asObj(ctx.json()).requests))
      },
      { write: true },
    ),
  ]
}
