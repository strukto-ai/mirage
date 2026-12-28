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

import type { JsonValue, Reply } from '../../../engine/index.ts'
import { touchNative } from '../drive/item.ts'
import type { GwsState } from '../store/state.ts'
import type { Spreadsheet } from '../store/types.ts'
import { asGrid, asStr, asObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { invalidArgument, isReply, NO_ENTITY, ok } from '../wire/reply.ts'
import { askedLabel, colIndexToLetter, parseA1, spanLabel } from './a1.ts'
import type { A1Range } from './a1.ts'
import {
  cellsIn,
  growTo,
  tooManyCells,
  clearRange,
  pastGrid,
  rangeLabelFor,
  rangeValues,
  writeValues,
} from './grid.ts'
import type { Render } from './grid.ts'
import { badCell } from './proto.ts'

export function unparseable(rangeStr: string): Reply {
  return invalidArgument(`Unable to parse range: ${rangeStr}`)
}

/** The cells a values method names, or Sheets' refusal of them. */
export function askedRange(sheet: Spreadsheet, rangeStr: string): A1Range | Reply {
  const range = parseA1(sheet, rangeStr)
  if (range === null) return unparseable(rangeStr)
  const past = pastGrid(range)
  return past === null ? range : invalidArgument(past)
}

/** The ranges a read names, or Sheets' refusal of the first it cannot read. */
export function rangesOf(sheet: Spreadsheet, asked: readonly string[]): A1Range[] | Reply {
  const ranges = asked.map((rangeStr) => askedRange(sheet, rangeStr))
  return ranges.find(isReply) ?? (ranges as A1Range[])
}

/** Sheets' refusal of a write that does not say how its values are read, null for any other. */
export function noInputOption(option: JsonValue | undefined): Reply | null {
  if (option !== undefined && option !== 'INPUT_VALUE_OPTION_UNSPECIFIED') return null
  const message = "'valueInputOption' is required but not specified"
  return invalidArgument(message)
}

// What a range holds; an empty one has no `values` at all.
export function valueRange(range: string, values: JsonValue[][], byColumn: boolean): JsonObj {
  const majorDimension = byColumn ? 'COLUMNS' : 'ROWS'
  if (values.length === 0) return { range, majorDimension }
  return { range, majorDimension, values: byColumn ? transposed(values) : values }
}

const longest = (lines: JsonValue[][]): number =>
  lines.reduce((most, line) => Math.max(most, line.length), 0)

// Rows read by column, each column without its empty tail, as a row is.
function transposed(rows: JsonValue[][]): JsonValue[][] {
  const width = longest(rows)
  return Array.from({ length: width }, (_, col) => {
    const column = rows.map((row) => row[col] ?? '')
    while (column.at(-1) === '') column.pop()
    return column
  })
}

const CELL_LIMIT = 50_000

const tooLong = (values: readonly (JsonValue | undefined)[]): string | null =>
  values.some((v) => typeof v === 'string' && v.length > CELL_LIMIT)
    ? `Your input contains more than the maximum of ${String(CELL_LIMIT)} characters in a single cell.`
    : null

/** Why Sheets refuses a CellData to write, null when it takes each. */
export function cellRefused(cells: readonly JsonObj[]): string | null {
  const values = cells.map((cell) => asObj(cell.userEnteredValue))
  if (values.some((value) => value.errorValue !== undefined))
    return 'Cannot set cell to an error value'
  const formats = cells.map((cell) => asObj(asObj(cell.userEnteredFormat).numberFormat))
  if (formats.some(({ type, pattern }) => type === undefined && Boolean(pattern)))
    return 'A number format type must be specified when setting the number format pattern.'
  return tooLong(values.flatMap(Object.values))
}

/** Why Sheets refuses the values sent, wherever they go, null when it takes them. */
export function valuesRefusal(sent: JsonObj): string | null {
  const rows = asGrid(sent.values)
  return badCell(rows) ?? tooLong(rows.flat())
}

/** Why Sheets refuses to write what was sent to a range, null when it takes it. */
export function writeRefusal(at: A1Range, sent: JsonObj): string | null {
  const past = valuesRefusal(sent) ?? pastGrid(at)
  if (past !== null || at.anchor) return past
  const tried = (where: string): string =>
    `Requested writing within range [${askedLabel(at)}], but tried writing to ${where}`
  for (const [i, values] of sentRows(sent).entries()) {
    for (const [j, value] of values.entries()) {
      if (value === null) continue
      const [row, col] = [at.startRow + i, at.startCol + j]
      if (row > (at.endRow ?? row)) return tried(`row [${String(row + 1)}]`)
      if (col > (at.endCol ?? col)) return tried(`column [${colIndexToLetter(col)}]`)
    }
  }
  return null
}

/**
 * Why Sheets has no room for all that is written, each from where its range starts.
 *
 * @param inserted the rows put in first, in the tab of the first write.
 */
export function noRoom(
  sheet: Spreadsheet,
  writes: readonly [A1Range, JsonObj][],
  inserted = 0,
): string | null {
  const grids = new Map(sheet.tabs.map((tab) => [tab, { rows: tab.rows, cols: tab.cols }]))
  for (const [at, sent] of writes) {
    const grid = grids.get(at.tab)
    if (grid === undefined) continue
    if (at === writes[0]?.[0]) grid.rows += inserted
    for (const [i, row] of sentRows(sent).entries()) {
      let width = row.length
      while (width > 0 && row[width - 1] === null) width -= 1
      if (width > 0) growTo(grid, at.startRow + i, at.startCol + width - 1)
    }
  }
  return tooManyCells(cellsIn(sheet.tabs), cellsIn([...grids.values()]))
}

// The rows a write sends. One sent by column is turned, and a cell a shorter
// column lacks is null, which a write skips.
export function sentRows(sent: JsonObj): JsonValue[][] {
  const lines = asGrid(sent.values)
  if (sent.majorDimension !== 'COLUMNS') return lines
  const height = longest(lines)
  return Array.from({ length: height }, (_, row) => lines.map((column) => column[row] ?? null))
}

// How a write reads its values, and how it renders the cells it tells back,
// null when it was not asked to.
export interface WriteAs {
  option: string
  render: Render | null
  // The year of a typed date that names none.
  thisYear: number
}

interface Written {
  updated: [row: number, col: number][]
  answer: () => JsonObj
}

// The answer is read only when it is taken, once every write of a batch is done.
export function writeSent(
  id: string,
  sheet: Spreadsheet,
  at: A1Range,
  sent: JsonObj,
  { option, render, thisYear }: WriteAs,
): Written {
  const updated = writeValues(at, sentRows(sent), at.startRow, thisYear, option, sheet.tabs)
  const [rows, columns] = [new Set<number>(), new Set<number>()]
  let [endRow, endCol] = [at.startRow, at.startCol]
  for (const [row, col] of updated) {
    rows.add(row)
    columns.add(col)
    endRow = Math.max(endRow, row)
    endCol = Math.max(endCol, col)
  }
  const told = at.anchor ? { ...at, endRow, endCol } : at
  const answer = (): JsonObj => ({
    spreadsheetId: id,
    updatedRange: spanLabel(at.tab, at.startRow, at.startCol, endRow, endCol),
    ...(updated.length === 0
      ? {}
      : { updatedRows: rows.size, updatedColumns: columns.size, updatedCells: updated.length }),
    ...(render === null
      ? {}
      : {
          updatedData: valueRange(
            rangeLabelFor(told),
            rangeValues(told, sheet.tabs, render.option, render.datesAsText),
            sent.majorDimension === 'COLUMNS',
          ),
        }),
  })
  return { updated, answer }
}

export function batchGetValues(
  st: GwsState,
  id: string,
  ranges: string[],
  render: Render,
  byColumn: boolean,
): Reply {
  const sheet = st.sheets.get(id)
  if (sheet === undefined) return NO_ENTITY
  const asked = rangesOf(sheet, ranges)
  if (isReply(asked)) return asked
  const valueRanges = asked.map((range) => {
    const values = rangeValues(range, sheet.tabs, render.option, render.datesAsText)
    return valueRange(rangeLabelFor(range), values, byColumn)
  })
  return ok({ spreadsheetId: id, ...(valueRanges.length === 0 ? {} : { valueRanges }) })
}

// Each total counts a row, a column or a cell once, however many entries wrote
// it. One entry refused refuses the whole batch, before anything is written.
export function batchUpdateValues(st: GwsState, id: string, data: JsonObj[], how: WriteAs): Reply {
  const sheet = st.sheets.get(id)
  if (sheet === undefined) return NO_ENTITY
  const targets: A1Range[] = []
  for (const [i, entry] of data.entries()) {
    const rangeStr = asStr(entry.range) ?? ''
    const range = parseA1(sheet, rangeStr)
    const unread =
      rangeStr === ''
        ? 'ValueRange.range is required but not specified'
        : `Unable to parse range: ${rangeStr}`
    const why = range === null ? unread : writeRefusal(range, entry)
    if (range === null || why !== null)
      return invalidArgument(`Invalid data[${String(i)}]: ${why ?? ''}`)
    targets.push(range)
  }
  const refused = noRoom(
    sheet,
    targets.map((at, i) => [at, data[i] ?? {}]),
  )
  if (refused !== null) return invalidArgument(refused)
  const [rows, columns, cells] = [new Set<string>(), new Set<string>(), new Set<string>()]
  const answers = targets.map((range, i) => {
    const { updated, answer } = writeSent(id, sheet, range, data[i] ?? {}, how)
    const tab = String(range.tab.sheetId)
    for (const [row, col] of updated) {
      rows.add(`${tab},${String(row)}`)
      columns.add(`${tab},${String(col)}`)
      cells.add(`${tab},${String(row)},${String(col)}`)
    }
    return answer
  })
  touchNative(st, id)
  return ok({
    spreadsheetId: id,
    ...(cells.size === 0
      ? {}
      : {
          totalUpdatedRows: rows.size,
          totalUpdatedColumns: columns.size,
          totalUpdatedCells: cells.size,
        }),
    ...(targets.length === 0
      ? {}
      : {
          totalUpdatedSheets: new Set(targets.map(({ tab }) => tab)).size,
          // Taken once every entry is written, so each tells the cells as they ended.
          responses: answers.map((answer) => answer()),
        }),
  })
}

export function batchClearValues(st: GwsState, id: string, ranges: string[]): Reply {
  const sheet = st.sheets.get(id)
  if (sheet === undefined) return NO_ENTITY
  const cleared: A1Range[] = []
  for (const [i, rangeStr] of ranges.entries()) {
    const range = parseA1(sheet, rangeStr)
    const why = range === null ? `Unable to parse range: ${rangeStr}` : pastGrid(range)
    if (range === null || why !== null)
      return invalidArgument(`Invalid range[${String(i)}]: ${why ?? ''}`)
    cleared.push(range)
  }
  const clearedRanges = cleared.map(rangeLabelFor)
  for (const range of cleared) clearRange(range)
  touchNative(st, id)
  return ok({ spreadsheetId: id, ...(clearedRanges.length === 0 ? {} : { clearedRanges }) })
}
