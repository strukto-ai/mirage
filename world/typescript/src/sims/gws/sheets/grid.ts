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

import type { JsonValue } from '../../../engine/index.ts'
import type { SheetTab } from '../store/types.ts'
import { asObj, asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { askedLabel, spanLabel, wholeTab } from './a1.ts'
import type { A1Range } from './a1.ts'
import { SHEET_PROPERTIES, ordered } from './fields.ts'
import { FormulaEvaluator, displayedFormula, formulaWriter } from './formula.ts'
import { typedValue } from './typed.ts'
import { enteredValue, formattedValue, inputValue } from './value.ts'

export interface Render {
  option: string
  datesAsText: boolean
}

// The grid a new spreadsheet gets, and the pixel sizes the live API
// reports for its untouched rows and columns.
const GRID_ROWS = 1000
const GRID_COLUMNS = 26
export const ROW_PIXELS = 21
export const COLUMN_PIXELS = 100

export function newTab(
  sheetId: number,
  title: string,
  rows = GRID_ROWS,
  cols = GRID_COLUMNS,
): SheetTab {
  return {
    sheetId,
    title,
    cells: new Map(),
    props: new Map(),
    rows,
    cols,
    rowMeta: {},
    columnMeta: {},
    bandedRanges: [],
    basicFilter: null,
    conditionalFormats: [],
    properties: {},
  }
}

// A tab carried whole to a new id and title: values, formats, row and
// column properties, banding, the filter and conditional formats. Banded
// range ids are unique across a spreadsheet, so the copy's are minted anew
// above `bandFloor`.
export function copyTab(
  tab: SheetTab,
  sheetId: number,
  title: string,
  bandFloor: number,
): SheetTab {
  const copy = structuredClone(tab)
  copy.sheetId = sheetId
  copy.title = title
  copy.bandedRanges.forEach((banded, i) => {
    banded.bandedRangeId = bandFloor + i + 1
  })
  return copy
}

function tabExtent(tab: SheetTab): { rows: number; cols: number } {
  let rows = 0
  let cols = 0
  for (const key of tab.cells.keys()) {
    const [r, c] = key.split(',').map(Number) as [number, number]
    rows = Math.max(rows, r + 1)
    cols = Math.max(cols, c + 1)
  }
  return { rows, cols }
}

export function rangeValues(
  range: A1Range,
  tabs: readonly SheetTab[] = [range.tab],
  option = 'FORMATTED_VALUE',
  datesAsText = false,
): JsonValue[][] {
  const evaluator = new FormulaEvaluator(tabs)
  const extent = tabExtent(range.tab)
  const endRow = Math.min(range.endRow ?? extent.rows - 1, extent.rows - 1)
  const endCol = Math.min(range.endCol ?? extent.cols - 1, extent.cols - 1)
  const out: JsonValue[][] = []
  for (let r = range.startRow; r <= endRow; r += 1) {
    const row: JsonValue[] = []
    for (let c = range.startCol; c <= endCol; c += 1) {
      const key = `${String(r)},${String(c)}`
      const entered = enteredValue(range.tab, key)
      if (option === 'FORMULA' && typeof entered.formulaValue === 'string') {
        row.push(displayedFormula(entered.formulaValue))
      } else {
        const data = evaluatedCell(range.tab, r, c, evaluator)
        const value = asObj(data.effectiveValue)
        const message = asStr(asObj(value.errorValue).message)
        const { type } = evaluator.format(range.tab, r, c)
        const shown =
          option === 'FORMATTED_VALUE' ||
          (datesAsText && (type === 'DATE' || type === 'TIME' || type === 'DATE_TIME'))
        row.push(
          !shown
            ? (value.numberValue ??
                value.boolValue ??
                value.stringValue ??
                `${asStr(data.formattedValue) ?? ''}${message === undefined ? '' : ` (${message})`}`)
            : (data.formattedValue ?? ''),
        )
      }
    }
    while (row.length > 0 && row[row.length - 1] === '') row.pop()
    out.push(row)
  }
  while (out.length > 0 && (out[out.length - 1] as JsonValue[]).length === 0) out.pop()
  return out
}

/** A tab as its export between commas, or between tabs, which quotes nothing. */
export function tabToText(tab: SheetTab, tabs: readonly SheetTab[], between: ',' | '\t'): string {
  const rows = rangeValues(wholeTab(tab), tabs)
  const width = rows.reduce((most, row) => Math.max(most, row.length), 0)
  const field = (value: JsonValue | undefined): string => {
    const text = String(value ?? '')
    if (between === '\t') return text.replace(/[\t\n]/g, ' ')
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
  }
  return rows
    .map((row) => Array.from({ length: width }, (_, i) => field(row[i])).join(between))
    .join('\r\n')
}

// The class of a number format, by which a newly typed value keeps or loses it:
// a percent, a date and a time each keep only their own.
function formatClass(format: JsonObj): string {
  const type = asStr(format.type) ?? ''
  return ['PERCENT', 'DATE', 'TIME', 'DATE_TIME', 'TEXT'].includes(type) ? type : 'NUMBER'
}

// Types `text` into a cell as a person would: it takes the format its shape
// has, unless the one the cell has already says how to show it.
function typeInto(
  props: JsonObj,
  text: string,
  thisYear: number,
  stored: (formula: string) => string,
): void {
  const own = asObj(props.userEnteredFormat)
  const held = own.numberFormat === undefined ? undefined : asObj(own.numberFormat)
  if (held !== undefined && formatClass(held) === 'TEXT') {
    props.userEnteredValue = { stringValue: text }
    return
  }
  const { value, format } = typedValue(text, thisYear)
  if (typeof value.formulaValue === 'string') {
    props.userEnteredValue = { formulaValue: stored(value.formulaValue) }
    return
  }
  props.userEnteredValue = value
  const given = format === undefined ? 'NUMBER' : formatClass({ ...format })
  if (held !== undefined && formatClass(held) === given) return
  const { numberFormat: _, ...rest } = own
  if (format !== undefined) props.userEnteredFormat = { ...rest, numberFormat: { ...format } }
  else if (Object.keys(rest).length > 0) props.userEnteredFormat = rest
  else delete props.userEnteredFormat
}

export function writeValues(
  range: A1Range,
  values: JsonValue[][],
  startRow: number,
  thisYear: number,
  option = 'USER_ENTERED',
  tabs: readonly SheetTab[] = [range.tab],
): [row: number, col: number][] {
  const updated: [number, number][] = []
  const store = formulaWriter(tabs, range.tab)
  for (let i = 0; i < values.length; i += 1) {
    const row = values[i] as JsonValue[]
    for (let j = 0; j < row.length; j += 1) {
      const value = row[j]
      if (value === null || value === undefined) continue
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean')
        continue
      const [r, c] = [startRow + i, range.startCol + j]
      const key = `${String(r)},${String(c)}`
      growTo(range.tab, r, c)
      const props = { ...range.tab.props.get(key) }
      if (value === '') delete props.userEnteredValue
      else if (option === 'RAW' || typeof value !== 'string') {
        props.userEnteredValue = inputValue(value, option)
      } else typeInto(props, value, thisYear, (text) => store(key, text))
      // An apostrophe alone says that the cell is text, and leaves none in it.
      const { formulaValue, stringValue } = asObj(props.userEnteredValue)
      if (stringValue === '') delete props.userEnteredValue
      range.tab.cells.set(key, stringValue === '' ? '' : (asStr(formulaValue) ?? String(value)))
      range.tab.props.set(key, props)
      updated.push([r, c])
    }
  }
  return updated
}

// values.clear and values.batchClear drop the cells inside the rect but
// leave the grid alone, which is what separates them from deleteDimension.
export function clearRange(range: A1Range): void {
  const extent = tabExtent(range.tab)
  const endRow = Math.min(range.endRow ?? extent.rows - 1, extent.rows - 1)
  const endCol = Math.min(range.endCol ?? extent.cols - 1, extent.cols - 1)
  for (let r = range.startRow; r <= endRow; r += 1) {
    for (let c = range.startCol; c <= endCol; c += 1) {
      const key = `${String(r)},${String(c)}`
      range.tab.cells.delete(key)
      const props = range.tab.props.get(key)
      if (props !== undefined) delete props.userEnteredValue
    }
  }
}

// The grid a tab reports, which the live API grows to hold what was
// written: 1313 written rows report rowCount 1313, and rowMetadata has one
// entry per row of the grid rather than a fixed 1000.
export interface Grid {
  rows: number
  cols: number
}

/** Grows a tab to hold a cell it is given. */
export function growTo(tab: Grid, row: number, col: number): void {
  tab.rows = Math.max(tab.rows, row + 1)
  tab.cols = Math.max(tab.cols, col + 1)
}

// Doubled on 2026-09-10, as the Workspace Updates post of that day says.
const CELL_LIMIT = 20_000_000

export const cellsIn = (tabs: readonly Grid[]): number =>
  tabs.reduce((total, tab) => total + tab.rows * tab.cols, 0)

/** Sheets' refusal of a change that takes a spreadsheet past its limit of cells, null for any other. */
export const tooManyCells = (before: number, now: number): string | null =>
  now > CELL_LIMIT && now > before
    ? 'This action would increase the number of cells in the workbook above the limit of ' +
      `${String(CELL_LIMIT)} cells.`
    : null

// The range asked for, kept to the tab's grid.
export function rangeLabelFor(range: A1Range): string {
  const endRow = Math.min(range.endRow ?? range.tab.rows - 1, range.tab.rows - 1)
  const endCol = Math.min(range.endCol ?? range.tab.cols - 1, range.tab.cols - 1)
  return spanLabel(range.tab, range.startRow, range.startCol, endRow, endCol)
}

export const exceedsGrid = ({ rows, cols }: Grid, label: string): string =>
  `Range (${label}) exceeds grid limits. Max rows: ${String(rows)}, max columns: ${String(cols)}`

/** Sheets' refusal of a range that starts past its tab's grid, null for any other. */
export function pastGrid(range: A1Range): string | null {
  const { rows, cols } = range.tab
  if (range.startRow < rows && range.startCol < cols) return null
  return exceedsGrid(range.tab, askedLabel(range))
}

export function evaluatedCell(
  tab: SheetTab,
  row: number,
  col: number,
  evaluator: FormulaEvaluator,
): JsonObj {
  const key = `${String(row)},${String(col)}`
  if (!tab.cells.has(key) || tab.cells.get(key) === '') return {}
  const entered = enteredValue(tab, key)
  const effective = evaluator.cell(tab, row, col)
  const shown = formattedValue(effective, evaluator.format(tab, row, col))
  return {
    userEnteredValue:
      typeof entered.formulaValue === 'string'
        ? { formulaValue: displayedFormula(entered.formulaValue) }
        : entered,
    // What is worked out to nothing has no value, and what shows nothing no text.
    ...(Object.keys(effective).length === 0 ? {} : { effectiveValue: effective }),
    ...(shown === '' ? {} : { formattedValue: shown }),
  }
}

// One CellData's value, back into the text a cell stores; null when it
// carries none.
export function cellText(cell: JsonObj): string | null {
  const value = cell.userEnteredValue
  if (value === undefined) return null
  const v = asObj(value)
  if (typeof v.stringValue === 'string') return v.stringValue === '' ? null : v.stringValue
  if (typeof v.numberValue === 'number') return String(v.numberValue)
  if (typeof v.boolValue === 'boolean') return v.boolValue ? 'TRUE' : 'FALSE'
  // A formula of nothing is one Sheets cannot read, and no empty cell.
  if (typeof v.formulaValue === 'string') return v.formulaValue || '='
  return null
}

export function tabProperties(tab: SheetTab, index: number): JsonObj {
  const { gridProperties, ...rest } = tab.properties
  return ordered(
    {
      sheetId: tab.sheetId,
      title: tab.title,
      index,
      sheetType: 'GRID',
      gridProperties: { rowCount: tab.rows, columnCount: tab.cols, ...asObj(gridProperties) },
      ...rest,
    },
    SHEET_PROPERTIES,
  )
}
