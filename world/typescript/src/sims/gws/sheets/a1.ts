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

import type { SheetTab, Spreadsheet } from '../store/types.ts'

function colLetterToIndex(letters: string): number {
  let n = 0
  for (const c of letters) n = n * 26 + (c.charCodeAt(0) - 64)
  return n - 1
}

export function colIndexToLetter(col: number): string {
  let n = col + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

export interface A1Range {
  tab: SheetTab
  startRow: number
  startCol: number
  endRow: number | null
  endCol: number | null
  // The cells as Sheets names them when it refuses the range, '' for a whole tab.
  cells: string
  // One cell named alone: a write starts there, and may run past it.
  anchor: boolean
}

export function parseCell(ref: string): { row: number | null; col: number | null } {
  const m = /^([A-Z]*)(\d*)$/.exec(ref.toUpperCase())
  if (m === null) return { row: null, col: null }
  const col = (m[1] as string) !== '' ? colLetterToIndex(m[1] as string) : null
  const row = (m[2] as string) !== '' ? parseInt(m[2] as string, 10) - 1 : null
  return { row, col }
}

const INDEX = String.raw`0*[1-9]\d*`
export const COLUMN = String.raw`\$?[A-Za-z]{1,3}`
export const ROW = String.raw`\$?${INDEX}`
export const CELL = COLUMN + ROW
const END = new RegExp(`^(?:${CELL}|${COLUMN}|${ROW})$`)
const AXIS = String.raw`(${INDEX}|\[\d+\])`
const R1C1 = new RegExp(`^R${AXIS}C${AXIS}$`, 'i')

function refOf(ref: string): { row: number | null; col: number | null } | null {
  const [, down, across] = R1C1.exec(ref) ?? []
  // One in brackets counts from the first cell.
  const at = (n: string): number => (n.startsWith('[') ? Number(n.slice(1, -1)) : Number(n) - 1)
  if (down !== undefined && across !== undefined) {
    const [row, col] = [at(down), at(across)]
    return Number.isFinite(row) && Number.isFinite(col) ? { row, col } : null
  }
  return END.test(ref) ? parseCell(ref.replaceAll('$', '')) : null
}

/** Order the two ends on one axis, keeping an omitted coordinate at the far edge. */
export function orderedEnds<T extends { row: number | null; col: number | null }>(
  start: T,
  end: T,
  axis: 'row' | 'col',
): [T, T] {
  const [a, b] = [start[axis], end[axis]]
  return b !== null && (a === null || b < a) ? [end, start] : [start, end]
}

function refLabel(row: number | null, col: number | null): string {
  return `${col === null ? '' : colIndexToLetter(col)}${row === null ? '' : String(row + 1)}`
}

/**
 * The cells a range's part after its tab names, null when it names none: a cell
 * alone, or a span with either side open (`A:Z`, `1:5`, `B2:C`) and its corners
 * in any order.
 */
export function cellsOf(text: string): Omit<A1Range, 'tab'> | null {
  const ends = text.split(':')
  const refs = ends.map(refOf)
  const [start, end = start] = refs
  if (refs.length > 2 || !start || !end) return null
  if (new Set(ends.map((one) => R1C1.test(one))).size > 1) return null
  const [{ row: top }, { row: bottom }] = orderedEnds(start, end, 'row')
  const [{ col: left }, { col: right }] = orderedEnds(start, end, 'col')
  if (refs.length === 1 && (top === null || left === null)) return null
  if (bottom === null && right === null) return null
  const [first, last] = [refLabel(top, left), refLabel(bottom, right)]
  return {
    startRow: top ?? 0,
    startCol: left ?? 0,
    endRow: bottom,
    endCol: right,
    cells: first === last ? first : `${first}:${last}`,
    anchor: refs.length === 1,
  }
}

// A quoted tab name is quoted whether or not a !cells part follows it, and
// an apostrophe inside it is doubled: gspread sends 'Jun-Jul_2025' for a
// whole worksheet, which lastIndexOf('!') alone cannot see.
function splitRange(range: string): { tabName: string; cells: string | null } | null {
  if (range.startsWith("'")) {
    const [, name, cells] = /^'(.*)'(?:!([^!]*))?$/s.exec(range) ?? []
    if (name === undefined) return null
    return { tabName: name.replaceAll("''", "'"), cells: cells ?? null }
  }
  const bang = range.lastIndexOf('!')
  if (bang === -1) return null
  return { tabName: range.slice(0, bang), cells: range.slice(bang + 1) }
}

export function wholeTab(tab: SheetTab): A1Range {
  return { tab, startRow: 0, startCol: 0, endRow: null, endCol: null, cells: '', anchor: false }
}

export function parseA1(sheet: Spreadsheet, range: string): A1Range | null {
  if (range === '') return null
  const split = splitRange(range)
  // A bare name shaped like cells is cells of the first tab, even when a tab
  // has that title: live Sheets reads `Q1` and `Tab1` so, and `ABCD1` as a tab.
  const bare = split === null ? cellsOf(range) : null
  const tabName = split === null ? (bare === null ? range : '') : split.tabName
  const named = tabName.toLowerCase()
  const tab =
    tabName === ''
      ? (sheet.tabs.find((t) => t.properties.hidden !== true) ?? sheet.tabs[0])
      : (sheet.tabs.find((t) => t.title === tabName) ??
        sheet.tabs.find((t) => t.title.toLowerCase() === named))
  if (tab === undefined) return null
  const text = split?.cells ?? null
  const cells = text === null ? bare : cellsOf(text)
  if (cells === null) return text === null ? wholeTab(tab) : null
  return { tab, ...cells }
}

// A title that reads as a cell, in either notation, whatever the grid holds.
export const CELL_LIKE = /^(?:[A-Z]{1,3}\d+|(?:R\d*)?(?:C(?:\d+C?)?)?)$/i

/** A tab's title the way a range names it: quoted unless it is a plain word that is no cell. */
export function titleLabel(title: string): string {
  const plain = /^[A-Za-z][\w.]*$/.test(title) && !CELL_LIKE.test(title)
  return plain ? title : `'${title.replaceAll("'", "''")}'`
}

/** A range the way Sheets names it when it refuses it. */
export function askedLabel(range: A1Range): string {
  const title = titleLabel(range.tab.title)
  return range.cells === '' ? title : `${title}!${range.cells}`
}

// A span the way the API writes one back: one cell is no span. The ends are the
// last row and column.
export function spanLabel(
  tab: SheetTab,
  startRow: number,
  startCol: number,
  endRow: number,
  endCol: number,
): string {
  const title = titleLabel(tab.title)
  const start = refLabel(startRow, startCol)
  const end = refLabel(endRow, endCol)
  return start === end ? `${title}!${start}` : `${title}!${start}:${end}`
}
