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

import { BASIC_FILTER, ordered } from './fields.ts'
import type { JsonValue } from '../../../engine/index.ts'
import type { SheetTab } from '../store/types.ts'
import { asNum, asObj, asObjArr } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { colIndexToLetter, parseCell, titleLabel } from './a1.ts'
import { enteredValue } from './value.ts'

const CELL = String.raw`\$?[A-Za-z]{1,3}\$?[1-9]\d*`
const COLUMN = String.raw`\$?[A-Za-z]{1,3}`
const ROW = String.raw`\$?[1-9]\d*`
const TO = String.raw`\s*:\s*`

/** A tab's name before the cells of a formula. */
export const QUALIFIER = String.raw`(?:'(?:[^']|'')*'|[A-Za-z_][\w.]*)!`
/** The cells a formula names: one, a span, or whole or open-ended rows and columns. */
export const CELLS =
  `(?:${CELL}(?:${TO}(?:${CELL}|${COLUMN}|${ROW}))?|${COLUMN}${TO}(?:${CELL}|${COLUMN})|` +
  String.raw`${ROW}${TO}(?:${CELL}|${ROW}))(?![\w(.!$])`

const REFERENCE = new RegExp(String.raw`"(?:[^"]|"")*"|(?<![\w.$!'])(${QUALIFIER})?(${CELLS})`, 'g')

export type Dimension = 'ROWS' | 'COLUMNS'

interface End {
  row: number | null
  col: number | null
  fixedRow: boolean
  fixedCol: boolean
}

interface Reference {
  title: string | null
  ends: End[]
}

/** The tab a formula's qualifier names. */
export function titleOf(qualifier: string): string {
  const name = qualifier.slice(0, -1)
  return name.startsWith("'") ? name.slice(1, -1).replaceAll("''", "'") : name
}

function endOf(text: string): End {
  const [, col, row] = /^(\$?[A-Za-z]*)(\$?\d*)$/.exec(text) ?? []
  // `$1` alone pins a row, which the letters' `$` would otherwise take.
  const bare = col === '$'
  return {
    ...parseCell(text.replaceAll('$', '')),
    fixedCol: !bare && col?.startsWith('$') === true,
    fixedRow: bare || row?.startsWith('$') === true,
  }
}

const endLabel = ({ row, col, fixedRow, fixedCol }: End): string =>
  (col === null ? '' : `${fixedCol ? '$' : ''}${colIndexToLetter(col)}`) +
  (row === null ? '' : `${fixedRow ? '$' : ''}${String(row + 1)}`)

// The two corners of a span with the first row and column first, each keeping
// its own `$`, and an open side last.
function cornersOf([start, end = start]: readonly End[]): End[] {
  if (start === undefined || end === undefined) return []
  const after = (a: number | null, b: number | null): boolean => b !== null && (a === null || a > b)
  const [top, bottom] = after(start.row, end.row) ? [end, start] : [start, end]
  const [left, right] = after(start.col, end.col) ? [end, start] : [start, end]
  const corner = (row: End, col: End): End => ({
    row: row.row,
    fixedRow: row.fixedRow,
    col: col.col,
    fixedCol: col.fixedCol,
  })
  return [corner(top, left), corner(bottom, right)]
}

function spanOf(ends: readonly End[]): string {
  const [first = '', last = ''] = cornersOf(ends).map(endLabel)
  return first === last && /[A-Z].*\d/.test(first) ? first : `${first}:${last}`
}

// A formula with each of its references as `to` gives it, #REF! for a null one.
function mapReferences(formula: string, to: (reference: Reference) => Reference | null): string {
  return formula.replace(
    REFERENCE,
    (text: string, qualifier: string | undefined, cells: string | undefined) => {
      if (cells === undefined) return text
      const from = {
        title: qualifier === undefined ? null : titleOf(qualifier),
        ends: cells.split(':').map((end) => endOf(end.trim())),
      }
      const made = to(from)
      if (made === from) return text
      if (made === null) return '#REF!'
      const title = made.title === null ? '' : `${titleLabel(made.title)}!`
      return title + spanOf(made.ends)
    },
  )
}

/** A formula with its references as Sheets writes them: in capitals, in order and by a tab's own title. */
export function tidyReferences(tabs: readonly SheetTab[], formula: string): string {
  return mapReferences(formula, ({ title, ends }) => {
    const tab = tabs.find((one) => one.title.toLowerCase() === title?.toLowerCase())
    return { title: tab?.title ?? title, ends }
  })
}

/** A formula as it reads copied so many rows down and columns right, `$` pinning what it is before. */
export function copiedFormula(formula: string, rows: number, cols: number): string {
  if (rows === 0 && cols === 0) return formula
  return mapReferences(formula, ({ title, ends }) => {
    const moved = ends.map((end) => ({
      ...end,
      row: end.row === null || end.fixedRow ? end.row : end.row + rows,
      col: end.col === null || end.fixedCol ? end.col : end.col + cols,
    }))
    const off = moved.some(({ row, col }) => (row ?? 0) < 0 || (col ?? 0) < 0)
    return off ? null : { title, ends: moved }
  })
}

type Retold = (formula: string) => string

// A formula of `holder` with its references to `tab` as `to` gives them.
function retoldIn(
  holder: SheetTab,
  tab: SheetTab,
  to: (reference: Reference) => Reference | null,
): Retold {
  const title = tab.title.toLowerCase()
  return (formula) =>
    mapReferences(formula, (reference) => {
      const own =
        reference.title === null ? holder === tab : reference.title.toLowerCase() === title
      return own ? to(reference) : reference
    })
}

function eachFormula(
  tabs: readonly SheetTab[],
  tab: SheetTab,
  to: (reference: Reference) => Reference | null,
): void {
  for (const holder of tabs) {
    const retold = retoldIn(holder, tab, to)
    for (const key of holder.cells.keys()) {
      const { formulaValue } = enteredValue(holder, key)
      if (typeof formulaValue !== 'string') continue
      const formula = retold(formulaValue)
      if (formula !== formulaValue) setFormula(holder, key, formula)
    }
    holder.conditionalFormats = holder.conditionalFormats.map((rule) => inConditions(rule, retold))
    if (holder.basicFilter !== null) holder.basicFilter = inConditions(holder.basicFilter, retold)
  }
}

// A rule or filter with the formulas its conditions compare with as `retold` gives them.
function inConditions(holder: JsonObj, retold: Retold): JsonObj {
  return JSON.parse(JSON.stringify(holder), (key, value: JsonValue) =>
    key === 'userEnteredValue' && typeof value === 'string' && value.startsWith('=')
      ? retold(value)
      : value,
  ) as JsonObj
}

export function setFormula(tab: SheetTab, key: string, formulaValue: string): void {
  tab.cells.set(key, formulaValue)
  tab.props.set(key, { ...tab.props.get(key), userEnteredValue: { formulaValue } })
}

/** The formulas that name a tab, as they read once it has another title. */
export function renameInFormulas(tabs: readonly SheetTab[], tab: SheetTab, title: string): void {
  eachFormula(tabs, tab, (reference) =>
    reference.title === null ? reference : { ...reference, title },
  )
}

/** Where the rows or columns from `first` to `last` stand after an edit, null for gone. */
export type Moved = (first: number, last: number) => [first: number, last: number] | null

// A reference as it reads once an edit has moved the rows or columns it names.
function follows(dimension: Dimension, moved: Moved): (reference: Reference) => Reference | null {
  const axis = dimension === 'ROWS' ? 'row' : 'col'
  return (reference) => {
    const [start, end = start] = reference.ends
    if (start === undefined || end === undefined) return reference
    const [first, last] = [start[axis] ?? -Infinity, end[axis] ?? Infinity]
    const to = moved(Math.min(first, last), Math.max(first, last))
    if (to === null) return null
    if (first > last) to.reverse()
    if (to[0] === first && to[1] === last) return reference
    const at = (end: End, index: number): End => ({
      ...end,
      [axis]: Number.isFinite(index) ? index : null,
    })
    const ends = [at(start, to[0]), at(end, to[1])]
    return { ...reference, ends: ends.slice(0, reference.ends.length) }
  }
}

/** Every stretch those rows or columns are in after an edit. */
export type Pieces = (first: number, last: number) => [first: number, last: number][]

/**
 * What names a tab's cells, once an edit has moved them: every formula, and the
 * tab's bands, rules and filter. A rule may be of several ranges, so it follows each cell.
 */
export function followCells(
  tabs: readonly SheetTab[],
  tab: SheetTab,
  dimension: Dimension,
  moved: Moved,
  pieces: Pieces,
): void {
  const [from, until] =
    dimension === 'ROWS'
      ? (['startRowIndex', 'endRowIndex'] as const)
      : (['startColumnIndex', 'endColumnIndex'] as const)
  const ranges = (raw: JsonObj, to: Pieces): JsonObj[] => {
    const [start, end] = [asNum(raw[from]), asNum(raw[until])]
    if (start === undefined && end === undefined) return [raw]
    return to(start ?? 0, end === undefined ? Infinity : end - 1).map(([first, last]) => {
      const { [until]: _, ...out } = { ...raw, [from]: first }
      return last === Infinity ? out : { ...out, [until]: last + 1 }
    })
  }
  const whole = (raw: JsonObj): JsonObj | undefined =>
    ranges(raw, (first, last) => {
      const to = moved(first, last)
      return to === null ? [] : [to]
    })[0]
  const retold = retoldIn(tab, tab, follows(dimension, moved))
  const copied = (formula: string, by: number): string =>
    dimension === 'ROWS' ? copiedFormula(formula, by, 0) : copiedFormula(formula, 0, by)
  // A condition's formula, written for the `first` cell it is asked of, as the cell `now` first
  // has it: as a cell that stays reads it, once moved, copied from there. Where that copy falls
  // off the grid the next one that stays is asked.
  const anchored = (first: number, now: number): Retold => {
    const limit = dimension === 'ROWS' ? tab.rows : tab.cols
    const staying: { by: number; back: number }[] = []
    for (let at = first; at < limit && staying.length < 2; at += 1) {
      const to = moved(at, at)?.[0] ?? -1
      if (to >= now) staying.push({ by: at - first, back: now - to })
    }
    return (formula) => {
      const told = staying.map(({ by, back }) => copied(retold(copied(formula, by)), back))
      const lost = (one: string): boolean => one.includes('#REF!')
      return told.find((one) => !lost(one)) ?? retold(copied(formula, staying[0]?.by ?? 0))
    }
  }
  tab.bandedRanges = tab.bandedRanges.flatMap((banded) => {
    const to = whole(asObj(banded.range))
    return to === undefined ? [] : [{ ...banded, range: to }]
  })
  const rules = tab.conditionalFormats.flatMap((rule) => {
    const were = asObjArr(rule.ranges)
    const over = were.flatMap((raw) => ranges(raw, pieces))
    const [first, now] = [were[0], over[0]]
    const left = were.find((raw) => ranges(raw, pieces).length > 0)
    if (first === undefined || now === undefined || left === undefined) return []
    const off = (name: string): number => (asNum(left[name]) ?? 0) - (asNum(first[name]) ?? 0)
    const [rows, cols] = [off('startRowIndex'), off('startColumnIndex')]
    const again = anchored(asNum(left[from]) ?? 0, asNum(now[from]) ?? 0)
    const kept = inConditions(rule, (formula) => again(copiedFormula(formula, rows, cols)))
    return [{ ...kept, ranges: over }]
  })
  const { basicFilter: filter } = tab
  eachFormula(tabs, tab, follows(dimension, moved))
  tab.conditionalFormats = rules
  if (filter === null) return
  const to = whole(asObj(filter.range))
  // Its formulas are asked of the row under the header first.
  const header = asNum(asObj(filter.range)[from]) ?? 0
  const again = dimension === 'ROWS' ? anchored(header + 1, (asNum(to?.[from]) ?? 0) + 1) : retold
  const now: JsonObj = { ...inConditions(filter, again), range: to ?? null }
  tab.basicFilter = to === undefined ? null : now
  if (to === undefined || dimension === 'ROWS') return
  const column = (index: number): number | undefined => moved(index, index)?.[0]
  const specs = (list: string, field: string): JsonObj[] =>
    asObjArr(now[list]).flatMap((spec) => {
      const index = column(asNum(spec[field]) ?? 0)
      return index === undefined ? [] : [{ ...spec, [field]: index }]
    })
  const criteria = Object.entries(asObj(now.criteria)).flatMap(([index, one]) => {
    const at = column(Number(index))
    return at === undefined ? [] : [[String(at), one] as const]
  })
  const { filterSpecs: _, sortSpecs: _sorted, criteria: _criteria, ...kept } = now
  const next = {
    filterSpecs: specs('filterSpecs', 'columnIndex'),
    sortSpecs: specs('sortSpecs', 'dimensionIndex'),
    criteria: Object.fromEntries(criteria),
  }
  // What is left empty is absent, as Google reports it.
  const some = Object.entries(next).filter(([, one]) => Object.keys(one).length > 0)
  tab.basicFilter = ordered({ ...kept, ...Object.fromEntries(some) }, BASIC_FILTER)
}
