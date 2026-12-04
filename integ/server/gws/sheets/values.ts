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
import { touchNative } from '../drive/item.ts'
import type { GwsState } from '../store/state.ts'
import { asGrid, asObj, asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { NOT_FOUND, googleError, ok } from '../wire/reply.ts'
import { parseA1, rangeLabel } from './a1.ts'
import { clearRange, rangeLabelFor, rangeValues, writeValues } from './grid.ts'

export function unparseable(rangeStr: string): Reply {
  return googleError(400, `Unable to parse range: ${rangeStr}`, 'INVALID_ARGUMENT')
}

// Google has no default for how written values are read.
export function noInputOption(option: string | null): Reply | null {
  if (option !== null) return null
  const message = "'valueInputOption' is required but not specified"
  return googleError(400, message, 'INVALID_ARGUMENT')
}

// What a range holds; an empty one has no `values` at all.
export function valueRange(range: string, values: JsonValue[][], byColumn: boolean): JsonObj {
  const majorDimension = byColumn ? 'COLUMNS' : 'ROWS'
  if (values.length === 0) return { range, majorDimension }
  return { range, majorDimension, values: byColumn ? transposed(values) : values }
}

// Rows read by column, each column without its empty tail, as a row is.
function transposed(rows: JsonValue[][]): JsonValue[][] {
  const width = Math.max(0, ...rows.map((row) => row.length))
  return Array.from({ length: width }, (_, col) => {
    const column = rows.map((row) => row[col] ?? '')
    while (column.at(-1) === '') column.pop()
    return column
  })
}

export function batchGetValues(
  st: GwsState,
  id: string,
  ranges: string[],
  render: string,
  byColumn: boolean,
): Reply {
  const sheet = st.sheets.get(id)
  if (sheet === undefined) return NOT_FOUND
  const valueRanges: JsonValue[] = []
  for (const rangeStr of ranges) {
    const range = parseA1(sheet, rangeStr)
    if (range === null) return unparseable(rangeStr)
    const values = rangeValues(range, sheet.tabs, render)
    valueRanges.push(valueRange(rangeLabelFor(range), values, byColumn))
  }
  return ok({ spreadsheetId: id, valueRanges })
}

// totalUpdatedRows/Columns count the distinct rows and columns holding at
// least one updated cell, not the sum over the data entries, so two ranges
// overlapping one row report that row once.
export function batchUpdateValues(
  st: GwsState,
  id: string,
  data: JsonObj[],
  option: string,
): Reply {
  const sheet = st.sheets.get(id)
  if (sheet === undefined) return NOT_FOUND
  const responses: JsonValue[] = []
  const rows = new Set<string>()
  const columns = new Set<string>()
  const tabs = new Set<number>()
  let totalCells = 0
  for (const entry of data) {
    const rangeStr = asStr(entry.range) ?? ''
    const range = parseA1(sheet, rangeStr)
    if (range === null) return unparseable(rangeStr)
    const values = asGrid(entry.values)
    const cells = writeValues(range, values, range.startRow, option)
    for (let i = 0; i < values.length; i += 1) {
      const row = values[i] as JsonValue[]
      if (row.length > 0) rows.add(`${String(range.tab.sheetId)},${String(range.startRow + i)}`)
      for (let j = 0; j < row.length; j += 1) {
        columns.add(`${String(range.tab.sheetId)},${String(range.startCol + j)}`)
      }
    }
    tabs.add(range.tab.sheetId)
    totalCells += cells
    responses.push({
      spreadsheetId: id,
      updatedRange: rangeLabel(range.tab, range.startRow, range.startCol, values),
      updatedRows: values.length,
      updatedColumns: values.length > 0 ? Math.max(...values.map((r) => r.length)) : 0,
      updatedCells: cells,
    })
  }
  touchNative(st, id)
  return ok({
    spreadsheetId: id,
    totalUpdatedRows: rows.size,
    totalUpdatedColumns: columns.size,
    totalUpdatedCells: totalCells,
    totalUpdatedSheets: tabs.size,
    responses,
  })
}

export function batchClearValues(st: GwsState, id: string, ranges: string[]): Reply {
  const sheet = st.sheets.get(id)
  if (sheet === undefined) return NOT_FOUND
  // A tab's size counts its filled cells, so every label is read first.
  const found = ranges.map((rangeStr) => parseA1(sheet, rangeStr))
  const unread = found.indexOf(null)
  if (unread >= 0) return unparseable(ranges[unread] ?? '')
  const cleared = found.flatMap((range) => (range === null ? [] : [range]))
  const clearedRanges = cleared.map(rangeLabelFor)
  for (const range of cleared) clearRange(range)
  touchNative(st, id)
  return ok({ spreadsheetId: id, clearedRanges })
}

export function valuesData(body: JsonObj): JsonObj[] {
  return Array.isArray(body.data) ? body.data.map(asObj) : []
}
