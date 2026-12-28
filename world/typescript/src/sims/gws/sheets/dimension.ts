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

import type { Reply } from '../../../engine/index.ts'
import type { SheetTab, Spreadsheet } from '../store/types.ts'
import { asArr, asNum, asObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { isReply } from '../wire/reply.ts'
import { CELL_DATA, DIMENSION_PROPERTIES, canonical, ordered } from './fields.ts'
import { writeCell } from './format.ts'
import { ROW_PIXELS, COLUMN_PIXELS } from './grid.ts'
import { applyMask } from './mask.ts'
import { followCells } from './refs.ts'
import type { Dimension, Moved, Pieces } from './refs.ts'
import { boundsOf, gridOf, invalid, maskOf, pastEdge, placeRefused } from './request.ts'
import type { At } from './request.ts'
import { cellRefused } from './values.ts'

interface DimensionRange {
  // Every tab of the spreadsheet, whose formulas may name this one's cells.
  tabs: readonly SheetTab[]
  tab: SheetTab
  dimension: Dimension
  startIndex: number
  endIndex: number
}

/** Why an edit cannot be made to these rows or columns, null when it can. */
export type Refused = string | null

export function resolveDimensionRange(
  sheet: Spreadsheet,
  raw: JsonObj,
  at: At,
  // How the request names the range, before what is wrong with it.
  named = '',
): DimensionRange | Reply {
  const tab = gridOf(sheet, asNum(raw.sheetId) ?? 0, at)
  if (isReply(tab)) return tab
  const { dimension } = raw
  if (dimension !== 'ROWS' && dimension !== 'COLUMNS') return invalid(at, 'No dimension specified')
  const startIndex = asNum(raw.startIndex) ?? 0
  const end = asNum(raw.endIndex)
  if (startIndex < 0 || (end ?? 0) < 0) return invalid(at, 'DimensionRange indexes must be >= 0')
  if (end !== undefined && end < startIndex) {
    const start = `${named}startIndex[${String(startIndex)}]`
    return invalid(at, `${named}endIndex[${String(end)}] cannot be before ${start}`)
  }
  const endIndex = end ?? Math.max(startIndex, limitOf(tab, dimension))
  return { tabs: sheet.tabs, tab, dimension, startIndex, endIndex }
}

function limitOf(tab: SheetTab, dimension: Dimension): number {
  return dimension === 'ROWS' ? tab.rows : tab.cols
}

// What Sheets says of rows or columns that start past the grid.
function missing({ tab, dimension, startIndex }: DimensionRange, verb: string): Refused {
  const limit = limitOf(tab, dimension)
  if (startIndex < limit) return null
  const noun = dimension === 'ROWS' ? 'row' : 'column'
  return (
    `Cannot ${verb} a ${noun} that doesn't exist. Tried to ${verb} ${noun} index ` +
    `${String(startIndex)} but there are only ${String(limit)} ${noun}s.`
  )
}

// Moves everything a tab keeps by its rows or columns, and every reference to them.
function remapCells(
  { tabs, tab, dimension }: DimensionRange,
  moved: Moved,
  pieces: Pieces = (first, last) => {
    const to = moved(first, last)
    return to === null ? [] : [to]
  },
): void {
  const mapIndex = (index: number): number | null => moved(index, index)?.[0] ?? null
  followCells(tabs, tab, dimension, moved, pieces)
  const cellsMoved = <T>(cells: Map<string, T>): Map<string, T> => {
    const next = new Map<string, T>()
    for (const [key, value] of cells) {
      const [row = 0, col = 0] = key.split(',').map(Number)
      const to = mapIndex(dimension === 'ROWS' ? row : col)
      if (to === null) continue
      next.set(
        dimension === 'ROWS' ? `${String(to)},${String(col)}` : `${String(row)},${String(to)}`,
        value,
      )
    }
    return next
  }
  tab.cells = cellsMoved(tab.cells)
  tab.props = cellsMoved(tab.props)
  const meta: Record<string, JsonObj> = {}
  for (const [key, value] of Object.entries(dimension === 'ROWS' ? tab.rowMeta : tab.columnMeta)) {
    const to = mapIndex(Number(key))
    if (to !== null) meta[String(to)] = value
  }
  if (dimension === 'ROWS') tab.rowMeta = meta
  else tab.columnMeta = meta
}

// What Sheets says of a cell past the grid's last row or column.
function pastLast(start: JsonObj, tab: SheetTab): Refused {
  for (const [name, noun, limit] of [
    ['rowIndex', 'row', tab.rows],
    ['columnIndex', 'column', tab.cols],
  ] as const) {
    const index = asNum(start[name]) ?? 0
    if (index >= limit)
      return `GridCoordinate.${name}[${String(index)}] is after last ${noun} in grid[${String(limit - 1)}]`
  }
  return null
}

/** Writes cells through a mask; with a `range`, it clears those of it that the rows leave out. */
export function updateCells(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const hasRange = body.range !== undefined
  if (!hasRange && body.start === undefined) return invalid(at, 'One of range or start must be set')
  const range = asObj(body.range)
  const start = asObj(body.start)
  const tab = gridOf(sheet, asNum((hasRange ? range : start).sheetId) ?? 0, at)
  if (isReply(tab)) return tab
  const paths = maskOf(body.fields, CELL_DATA, at)
  if (isReply(paths)) return paths
  const rows = asArr(body.rows).map((row) => asArr(asObj(row).values).map(asObj))
  const refused =
    placeRefused(hasRange ? range : start) ??
    (hasRange ? pastEdge(range, tab) : pastLast(start, tab)) ??
    cellRefused(rows.flat())
  if (refused !== null) return invalid(at, refused)
  const { top, left, bottom, right } = hasRange
    ? boundsOf(range, tab)
    : {
        top: asNum(start.rowIndex) ?? 0,
        left: asNum(start.columnIndex) ?? 0,
        bottom: tab.rows,
        right: tab.cols,
      }
  const beyond = (noun: string, tried: number, end: number): Reply =>
    invalid(
      at,
      `Attempting to write ${noun}: ${String(tried)}, beyond the last requested ${noun} of: ${String(end - 1)}`,
    )
  const width = rows.reduce((most, values) => Math.max(most, values.length), 0)
  if (left + width > right) return beyond('column', right, right)
  if (top + rows.length > bottom) return beyond('row', bottom, bottom)
  const height = hasRange ? bottom - top : rows.length
  for (let i = 0; i < height; i += 1) {
    const across = hasRange ? right - left : (rows[i]?.length ?? 0)
    for (let j = 0; j < across; j += 1) {
      const cell = canonical(rows[i]?.[j] ?? {}, CELL_DATA)
      writeCell(sheet.tabs, tab, `${String(top + i)},${String(left + j)}`, cell, paths)
    }
  }
  return {}
}

// A mask over the DimensionProperties of every row or column in the range.
// What the API derives (hiddenByFilter, developer metadata, a data source
// column) is accepted and left alone, and hiddenByUser false is the
// default, so it is not kept. Probed live on 2026-09-21: an endIndex past
// the grid is clipped to it, and a startIndex at or past it is refused
// whatever the end.
export function updateDimensionProperties(
  sheet: Spreadsheet,
  body: JsonObj,
  at: At,
): JsonObj | Reply {
  const range = resolveDimensionRange(sheet, asObj(body.range), at)
  if (isReply(range)) return range
  const refused = missing(range, 'update')
  if (refused !== null) return invalid(at, refused)
  const paths = maskOf(body.fields, DIMENSION_PROPERTIES, at)
  if (isReply(paths)) return paths
  const source = canonical(asObj(body.properties), DIMENSION_PROPERTIES)
  const meta = range.dimension === 'ROWS' ? range.tab.rowMeta : range.tab.columnMeta
  const end = Math.min(range.endIndex, limitOf(range.tab, range.dimension))
  for (let i = range.startIndex; i < end; i += 1) {
    const next = applyMask(meta[String(i)] ?? {}, source, paths, DIMENSION_PROPERTIES)
    delete next.hiddenByFilter
    delete next.developerMetadata
    delete next.dataSourceColumnReference
    if (next.hiddenByUser !== true) delete next.hiddenByUser
    if (Object.keys(next).length === 0) delete meta[String(i)]
    else meta[String(i)] = ordered(next, DIMENSION_PROPERTIES)
  }
  return {}
}

export function growGrid(tab: SheetTab, dimension: Dimension, by: number): void {
  if (dimension === 'ROWS') tab.rows = Math.max(1, tab.rows + by)
  else tab.cols = Math.max(1, tab.cols + by)
}

const inserted =
  (at: number, count: number): Moved =>
  (first, last) => [first >= at ? first + count : first, last >= at ? last + count : last]

const removed =
  ({ startIndex, endIndex }: DimensionRange): Moved =>
  (first, last) => {
    const count = endIndex - startIndex
    const start = first < startIndex ? first : Math.max(first - count, startIndex)
    const end = last < startIndex ? last : Math.max(last - count, startIndex - 1)
    return end < start ? null : [start, end]
  }

/** Puts empty rows or columns before `startIndex`, with the properties and formats of a neighbour. */
export function insertDimension(range: DimensionRange, neighbour?: number): void {
  const { tab, dimension, startIndex, endIndex } = range
  const count = endIndex - startIndex
  const rows = dimension === 'ROWS'
  const meta = (rows ? tab.rowMeta : tab.columnMeta)[String(neighbour)]
  const formats = [...tab.props].flatMap(([key, props]) => {
    const [row = 0, col = 0] = key.split(',').map(Number)
    const { userEnteredFormat } = props
    if ((rows ? row : col) !== neighbour || userEnteredFormat === undefined) return []
    return [{ across: rows ? col : row, userEnteredFormat }]
  })
  remapCells(range, inserted(startIndex, count))
  growGrid(tab, dimension, count)
  for (let i = startIndex; i < endIndex; i += 1) {
    if (meta !== undefined) (rows ? tab.rowMeta : tab.columnMeta)[String(i)] = { ...meta }
    for (const { across, userEnteredFormat } of formats) {
      const key = rows ? `${String(i)},${String(across)}` : `${String(across)},${String(i)}`
      tab.props.set(key, { userEnteredFormat: structuredClone(userEnteredFormat) })
    }
  }
}

export function insertRefused(range: DimensionRange, inheritFromBefore: boolean): Refused {
  const { startIndex } = range
  const limit = limitOf(range.tab, range.dimension)
  if (inheritFromBefore && startIndex === 0)
    return 'range.startIndex must not be 0 if inheritFromBefore is true.'
  if (startIndex > limit)
    return `range.startIndex is larger than current grid size (${String(limit)})`
  return startIndex === limit && !inheritFromBefore
    ? `range.startIndex must be less than the grid size (${String(limit)}) if inheritFromBefore is false.`
    : null
}

/** Sheets' refusal to leave a tab with none of its rows or columns. */
export const allDeleted = (dimension: Dimension): string =>
  `You can't delete all the ${dimension.toLowerCase()} on the sheet.`

const FROZEN = { ROWS: 'frozenRowCount', COLUMNS: 'frozenColumnCount' } as const

const frozenIn = (tab: SheetTab, dimension: Dimension): number =>
  asNum(asObj(tab.properties.gridProperties)[FROZEN[dimension]]) ?? 0

/** Sheets' refusal to delete every row or column that is not frozen, null when one is left. */
export function frozenLeft({ tab, dimension, startIndex, endIndex }: DimensionRange): Refused {
  const frozen = frozenIn(tab, dimension)
  return startIndex > 0 && startIndex <= frozen && endIndex >= limitOf(tab, dimension)
    ? `Sorry, it is not possible to delete all non-frozen ${dimension.toLowerCase()}.`
    : null
}

export function deleteDimension(range: DimensionRange): Refused {
  const refused = missing(range, 'delete')
  if (refused !== null) return refused
  const limit = limitOf(range.tab, range.dimension)
  const endIndex = Math.min(range.endIndex, limit)
  if (range.startIndex === 0 && endIndex === limit) return allDeleted(range.dimension)
  remapCells(range, removed({ ...range, endIndex }))
  growGrid(range.tab, range.dimension, range.startIndex - endIndex)
  const frozen = frozenIn(range.tab, range.dimension)
  const thawed = Math.min(endIndex, frozen) - range.startIndex
  if (thawed > 0) {
    const { [FROZEN[range.dimension]]: _, ...grid } = asObj(range.tab.properties.gridProperties)
    const kept = frozen === thawed ? {} : { [FROZEN[range.dimension]]: frozen - thawed }
    range.tab.properties.gridProperties = { ...grid, ...kept }
  }
  return null
}

/** Moves rows or columns before `destinationIndex`, counted while they are still in their place. */
export function moveDimension(range: DimensionRange, destinationIndex: number): Refused {
  const { startIndex } = range
  const limit = limitOf(range.tab, range.dimension)
  const endIndex = Math.min(range.endIndex, limit)
  const nouns = range.dimension.toLowerCase()
  if (startIndex >= limit)
    return `startIndex[${String(startIndex)}] cannot be greater than or equal to the number of ${nouns}[${String(limit)}]`
  if (destinationIndex < 0) return 'destinationIndex must be >= 0'
  const asked = `destinationIndex[${String(destinationIndex)}]`
  if (destinationIndex > limit)
    return `${asked} is after last ${nouns.slice(0, -1)}[${String(limit)}]`
  if (destinationIndex >= startIndex && destinationIndex < endIndex)
    return `${asked} must be outside the requested range[${String(startIndex)}-${String(endIndex)}]`
  if (startIndex === endIndex || destinationIndex === endIndex) return null
  if (headerMoved({ ...range, endIndex })) return "You can't move the header row of a filter."
  const count = endIndex - startIndex
  const target = destinationIndex > endIndex ? destinationIndex - count : destinationIndex
  const lifted = (index: number): boolean => index >= startIndex && index < endIndex
  const at = (index: number): number => {
    if (lifted(index)) return index + target - startIndex
    const closed = index < startIndex ? index : index - count
    return closed < target ? closed : closed + count
  }
  const pieces: Pieces = (first, last) => {
    const cuts = [first, startIndex, endIndex, destinationIndex].filter(
      (cut) => cut >= first && cut <= last,
    )
    const starts = [...new Set(cuts)].sort((a, b) => a - b)
    const runs = starts.map((start, i): [number, number] => [
      at(start),
      at((starts[i + 1] ?? last + 1) - 1),
    ])
    const out: [number, number][] = []
    for (const run of runs.sort(([a], [b]) => a - b)) {
      const before = out.at(-1)
      if (before?.[1] === run[0] - 1) before[1] = run[1]
      else out.push(run)
    }
    return out
  }
  // One range holds what is left in place, and reaches a moved end that lands past it.
  const moved: Moved = (first, last) => {
    if (lifted(first) && lifted(last)) return [at(first), at(last)]
    const top = at(lifted(first) ? endIndex : first)
    const bottom = at(lifted(last) ? startIndex - 1 : last)
    return [
      lifted(first) ? Math.min(top, at(first)) : top,
      lifted(last) ? Math.max(bottom, at(last)) : bottom,
    ]
  }
  remapCells(range, moved, pieces)
  return null
}

// A filter's header row goes only with every other row of the filter.
function headerMoved({ tab, dimension, startIndex, endIndex }: DimensionRange): boolean {
  if (tab.basicFilter === null || dimension === 'COLUMNS') return false
  const { top, bottom } = boundsOf(asObj(tab.basicFilter.range), tab)
  return top >= startIndex && top < endIndex && bottom > endIndex
}

// The sim has no font renderer, so these widths are near Sheets' and no more.
const TEXT_PIXEL_WIDTH = 7
const CELL_PADDING = 6

export function autoResizeDimensions(
  sheet: Spreadsheet,
  request: JsonObj,
  at: At,
): JsonObj | Reply {
  const range = resolveDimensionRange(sheet, asObj(request.dimensions), at)
  if (isReply(range)) return range
  const { tab, dimension, startIndex: start, endIndex: end } = range
  const limit = limitOf(tab, dimension)
  // Unconfirmed: an end past the grid is refused here, not clipped.
  const first = end > limit ? Math.max(start, limit) : start
  const refused = missing({ ...range, startIndex: first }, 'auto resize')
  if (refused !== null) return invalid(at, refused)
  const measured = new Map<number, number>()
  for (const [key, value] of tab.cells) {
    const [row = 0, col = 0] = key.split(',').map(Number)
    const index = dimension === 'ROWS' ? row : col
    if (index < start || index >= end || value === '') continue
    const lines = value.split('\n')
    const pixels =
      dimension === 'ROWS'
        ? lines.length * ROW_PIXELS
        : Math.max(...lines.map((line) => [...line].length)) * TEXT_PIXEL_WIDTH + CELL_PADDING
    measured.set(index, Math.max(measured.get(index) ?? 0, pixels))
  }
  const meta = dimension === 'ROWS' ? tab.rowMeta : tab.columnMeta
  for (let i = start; i < end; i += 1) {
    const pixelSize = measured.get(i) ?? (dimension === 'ROWS' ? ROW_PIXELS : COLUMN_PIXELS)
    meta[String(i)] = ordered({ ...meta[String(i)], pixelSize }, DIMENSION_PROPERTIES)
  }
  return {}
}
