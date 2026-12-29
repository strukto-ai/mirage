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

import { isDeepStrictEqual } from 'node:util'
import type { Reply } from '../../../engine/index.ts'
import type { SheetTab, Spreadsheet } from '../store/types.ts'
import { asNum, asObj, asObjArr, asStr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { isReply } from '../wire/reply.ts'
import { allDeleted, deleteDimension, growGrid } from './dimension.ts'
import type { Refused } from './dimension.ts'
import {
  CELL_DATA,
  DIMENSION_PROPERTIES,
  SHEET_PROPERTIES,
  SPREADSHEET_PROPERTIES,
  canonical,
} from './fields.ts'
import { cellWriter } from './format.ts'
import { SPREADSHEET_THEME } from './theme.ts'
import { cellsIn, growTo, newTab, tabProperties, tooManyCells } from './grid.ts'
import { applyMask, isWhole } from './mask.ts'
import type { MaskPath } from './mask.ts'
import { renameInFormulas } from './refs.ts'
import { INTERNAL, invalid, maskOf, placeRefused, sheetOf } from './request.ts'
import type { At } from './request.ts'
import { cellRefused } from './values.ts'

/** The mask that names every field. */
export const WHOLE: readonly MaskPath[] = [['*']]

const taken = (title: string): string =>
  `A sheet with the name "${title}" already exists. Please enter another name.`

/** What Google calls a spreadsheet that is given no title. */
export const UNTITLED = 'Untitled spreadsheet'

/** The first of `Sheet1`, `Sheet2`, ... that no tab is called. */
function freeTitle(titles: ReadonlySet<string>): string {
  let n = 1
  while (titles.has(`sheet${String(n)}`)) n += 1
  return `Sheet${String(n)}`
}

/** The titles taken, in lower case: Sheets tells no two tabs apart by case. */
export const titlesOf = (sheet: Spreadsheet): Set<string> =>
  new Set(sheet.tabs.map((tab) => tab.title.toLowerCase()))

// The largest int32, which every id is.
const MAX_ID = 2 ** 31 - 1

/** An id no tab of the spreadsheet has. */
export function freshId(sheet: Spreadsheet): number {
  const used = new Set(sheet.tabs.map((tab) => tab.sheetId))
  let id = sheet.nextSheetId
  while (id > MAX_ID || used.has(id)) id = id >= MAX_ID ? 1 : id + 1
  sheet.nextSheetId = id + 1
  return id
}

const TITLE_LIMIT = 100

// Why a tab cannot be called this beside the others, null when it can.
function titleRefused(others: readonly SheetTab[], title: string): Refused {
  if (title.length > TITLE_LIMIT)
    return `The sheet name cannot be greater than ${String(TITLE_LIMIT)} characters.`
  return others.some((tab) => tab.title.toLowerCase() === title.toLowerCase()) ? taken(title) : null
}

export const idTaken = (sheet: Spreadsheet, id: number | undefined): boolean =>
  sheet.tabs.some((tab) => tab.sheetId === id)

/** Why a new tab cannot have the id or the title asked for, null when it can. */
export function newTabRefused(sheet: Spreadsheet, id: number | undefined, title: string): Refused {
  if (id !== undefined && id < 0) return 'Sheet id must be non-negative.'
  if (idTaken(sheet, id)) return `Sheet with id ${String(id)} already exists.`
  return titleRefused(sheet.tabs, title)
}

// What is not at its default, which is all Google reports.
const nonDefault = (value: JsonObj): JsonObj =>
  Object.fromEntries(Object.entries(value).filter(([, one]) => one !== false && one !== 0))

/** Writes the properties a mask names to a tab of the spreadsheet, all but where it stands. */
function writeProperties(
  sheet: Spreadsheet,
  tab: SheetTab,
  source: JsonObj,
  paths: readonly MaskPath[],
): Refused {
  const { index: _, ...held } = tabProperties(tab, 0)
  const next = canonical(applyMask(held, source, paths, SHEET_PROPERTIES), SHEET_PROPERTIES)
  const { sheetId: _id, index: _index, title, sheetType, gridProperties, ...rest } = next
  if ((sheetType ?? 'GRID') !== 'GRID') return `Unsupported sheetType: ${String(sheetType)}`
  if (rest.dataSourceSheetProperties !== undefined)
    return 'Unsupported field: dataSourceSheetProperties'
  const others = sheet.tabs.filter((one) => one !== tab)
  const name = asStr(title) ?? ''
  if (name !== '' && name !== tab.title) {
    const refused = titleRefused(others, name)
    if (refused !== null) return refused
    renameInFormulas(sheet.tabs, tab, name)
    tab.title = name
  }
  if (rest.hidden === true && others.every((one) => one.properties.hidden === true))
    return "You can't hide all the sheets in a document."
  const { rowCount, columnCount, ...view } = asObj(gridProperties)
  // A count of 0 is an absent one, which a mask that names it, or all of the grid's, makes the size.
  const unset = (name: string, now: number): number =>
    paths.some(([head, field = name]) => head === 'gridProperties' && field === name) ? 0 : now
  for (const [dimension, asked, count, frozen] of [
    ['ROWS', asNum(rowCount) || unset('rowCount', tab.rows), tab.rows, view.frozenRowCount],
    [
      'COLUMNS',
      asNum(columnCount) || unset('columnCount', tab.cols),
      tab.cols,
      view.frozenColumnCount,
    ],
  ] as const) {
    const noun = dimension === 'ROWS' ? 'rows' : 'columns'
    if (asked < 1) return allDeleted(dimension)
    if ((asNum(frozen) ?? 0) < 0) return `Invalid number of frozen ${noun}: ${String(frozen)}`
    if ((asNum(frozen) ?? 0) >= asked) return `You can't freeze all visible ${noun} on the sheet.`
    if (asked < count)
      deleteDimension({ tabs: sheet.tabs, tab, dimension, startIndex: asked, endIndex: count })
    else growGrid(tab, dimension, asked - (dimension === 'ROWS' ? tab.rows : tab.cols))
  }
  const seen = nonDefault(view)
  tab.properties = {
    ...nonDefault(rest),
    ...(Object.keys(seen).length === 0 ? {} : { gridProperties: seen }),
  }
  return null
}

/** Puts a tab where an index counted before the move says, last when that is past the end. */
export function placeTab(sheet: Spreadsheet, tab: SheetTab, index: number): void {
  const from = sheet.tabs.indexOf(tab)
  const to = Math.min(index, sheet.tabs.length)
  if (from !== -1) sheet.tabs.splice(from, 1)
  sheet.tabs.splice(from !== -1 && to > from ? to - 1 : to, 0, tab)
}

const TOO_HIGH = 'The new sheet index is too high.'

export function addSheet(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const props = asObj(body.properties)
  const asked = asNum(props.sheetId)
  const title = asStr(props.title) || freeTitle(titlesOf(sheet))
  const index = asNum(props.index) ?? sheet.tabs.length
  if ((props.sheetType ?? 'GRID') !== 'GRID')
    return invalid(at, 'Only grid sheets may be directly added.')
  const refused = newTabRefused(sheet, asked, title)
  if (refused !== null) return invalid(at, refused)
  if (index < 0) return INTERNAL
  // One past the end is taken as the end.
  if (index > sheet.tabs.length + 1) return invalid(at, TOO_HIGH)
  const tab = newTab(asked ?? freshId(sheet), title)
  placeTab(sheet, tab, index)
  const unwritten = writeProperties(sheet, tab, props, WHOLE)
  if (unwritten !== null) return invalid(at, unwritten)
  // The live API replies with the whole SheetProperties, not just the id
  // and title.
  return { addSheet: { properties: tabProperties(tab, sheet.tabs.indexOf(tab)) } }
}

export function updateSheetProperties(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const props = asObj(body.properties)
  const id = asNum(props.sheetId) ?? 0
  const tab = sheetOf(sheet, id, at)
  if (isReply(tab)) return tab
  const paths = maskOf(body.fields, SHEET_PROPERTIES, at)
  if (isReply(paths)) return paths
  const named = (field: string): boolean => isWhole(paths) || paths.some(([head]) => head === field)
  if (named('title') && !asStr(props.title)) return invalid(at, 'The sheet name cannot be empty.')
  const index = asNum(props.index) ?? 0
  if (named('index') && index > sheet.tabs.length) return invalid(at, TOO_HIGH)
  if (named('index') && index < 0) return invalid(at, 'The new sheet index is too low.')
  const refused = writeProperties(sheet, tab, props, paths)
  if (refused !== null) return invalid(at, refused)
  if (named('index')) placeTab(sheet, tab, index)
  return {}
}

function knownZone(timeZone: string): boolean {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone }).format(0) !== ''
  } catch (error) {
    if (error instanceof RangeError) return false
    throw error
  }
}

/** Writes the properties a mask names to a spreadsheet, or says why it cannot. */
export function writeBookProperties(
  sheet: Spreadsheet,
  props: JsonObj,
  paths: readonly MaskPath[],
): Refused {
  const stored = ['timeZone', 'autoRecalc']
  const asked = isWhole(paths)
    ? [...stored, ...Object.keys(props)]
    : paths.map(([head = '']) => head)
  for (const field of new Set(asked)) {
    const value = asStr(props[field]) ?? ''
    // Google reports it and takes no write of it.
    if (field === 'defaultFormat') continue
    // The one theme there is may be sent back as it was read.
    if (field === 'spreadsheetTheme' && isDeepStrictEqual(props[field], SPREADSHEET_THEME)) continue
    if (field === 'title') sheet.title = value === '' ? UNTITLED : value
    // What is typed into a cell is read as en_US has it.
    else if (field === 'locale') {
      if (value !== '' && value !== 'en_US') return `Unsupported locale: ${value}`
    } else if (!stored.includes(field)) return `Unsupported field: ${field}`
    // Google takes a zone it does not know for none.
    else if (value === '' || (field === 'timeZone' && !knownZone(value)))
      delete sheet.properties[field]
    else sheet.properties[field] = value
  }
  return null
}

export function updateSpreadsheetProperties(
  sheet: Spreadsheet,
  body: JsonObj,
  at: At,
): JsonObj | Reply {
  const paths = maskOf(body.fields, SPREADSHEET_PROPERTIES, at)
  if (isReply(paths)) return paths
  const refused = writeBookProperties(sheet, asObj(body.properties), paths)
  return refused === null ? {} : invalid(at, refused)
}

/**
 * Gives a new spreadsheet the tabs it is asked for, each with all it is asked
 * to hold. A tab with no title takes the first `SheetN` no tab asks for, and
 * one with no id the first number from 1 that no tab asks for.
 */
export function writeTabs(sheet: Spreadsheet, asked: readonly JsonObj[]): Refused {
  const at = (i: number, why: string): string => `Invalid sheets[${String(i)}]: ${why}`
  const props = asked.map((one) => asObj(one.properties))
  const titles = new Set(props.map((one) => (asStr(one.title) ?? '').toLowerCase()))
  const ids = new Set(props.map((one) => asNum(one.sheetId)))
  sheet.tabs = []
  for (const [i, one] of props.entries()) {
    if (one.sheetType === 'OBJECT') return 'Object sheets must have exactly one embedded object'
    const title = asStr(one.title) || freeTitle(titles)
    let id = asNum(one.sheetId)
    for (let n = 1; id === undefined; n += 1) if (!ids.has(n)) id = n
    if (idTaken(sheet, id))
      return `Invalid sheets[${String(i)}].id: Duplicate ids are not allowed. Multiple sheets are assigned to id ${String(id)}`
    const refused = newTabRefused(sheet, id, title)
    if (refused !== null) return at(i, refused)
    titles.add(title.toLowerCase())
    ids.add(id)
    sheet.tabs.push(newTab(id, title))
  }
  sheet.nextSheetId = Math.max(...sheet.tabs.map((tab) => tab.sheetId)) + 1
  for (const [i, tab] of sheet.tabs.entries()) {
    const { properties, data: _, ...rest } = asked[i] ?? {}
    const [unmodeled] = Object.keys(rest)
    const refused =
      unmodeled === undefined
        ? writeProperties(sheet, tab, asObj(properties), WHOLE)
        : `Unsupported field: ${unmodeled}`
    if (refused !== null) return at(i, refused)
  }
  // Every tab is its size first: one made smaller takes from formulas the cells it loses.
  for (const [i, tab] of sheet.tabs.entries()) {
    for (const [j, grid] of asObjArr(asked[i]?.data).entries()) {
      const { startRow = 0, startColumn = 0 } = grid
      const misplaced = placeRefused({ rowIndex: startRow, columnIndex: startColumn })
      if (misplaced !== null) return `Invalid sheets[${String(i)}].data[${String(j)}]: ${misplaced}`
      const unwritten = writeGridData(sheet.tabs, tab, grid)
      if (unwritten !== null) return at(i, unwritten)
    }
  }
  const refused = tooManyCells(0, cellsIn(sheet.tabs))
  return refused === null ? null : at(sheet.tabs.length - 1, refused)
}

function writeGridData(tabs: readonly SheetTab[], tab: SheetTab, grid: JsonObj): Refused {
  const [top, left] = [asNum(grid.startRow) ?? 0, asNum(grid.startColumn) ?? 0]
  const cells = asObjArr(grid.rowData).flatMap((row) => asObjArr(row.values))
  const refused = cellRefused(cells)
  if (refused !== null) return refused
  const writeCell = cellWriter(tabs, tab, WHOLE)
  for (const [i, row] of asObjArr(grid.rowData).entries()) {
    for (const [j, cell] of asObjArr(row.values).entries()) {
      const key = `${String(top + i)},${String(left + j)}`
      writeCell(key, canonical(cell, CELL_DATA))
    }
  }
  for (const [list, start, meta] of [
    [grid.rowMetadata, top, tab.rowMeta],
    [grid.columnMetadata, left, tab.columnMeta],
  ] as const) {
    for (const [i, one] of asObjArr(list).entries()) {
      const { hiddenByUser, pixelSize } = one
      const kept = canonical(
        nonDefault({
          ...(hiddenByUser === undefined ? {} : { hiddenByUser }),
          ...(pixelSize === undefined ? {} : { pixelSize }),
        }),
        DIMENSION_PROPERTIES,
      )
      if (Object.keys(kept).length === 0) continue
      meta[String(start + i)] = kept
      growTo(tab, meta === tab.rowMeta ? start + i : 0, meta === tab.rowMeta ? 0 : start + i)
    }
  }
  return null
}
