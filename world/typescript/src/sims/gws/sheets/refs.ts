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

import { BASIC_FILTER, GRID_RANGE, ordered } from './fields.ts'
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
  const to = (reference: Reference): Reference =>
    reference.title === null ? reference : { ...reference, title }
  eachFormula(tabs, tab, to)
  for (const holder of tabs) {
    const retold = retoldIn(holder, tab, to)
    holder.conditionalFormats = holder.conditionalFormats.map((rule) => inConditions(rule, retold))
    if (holder.basicFilter !== null) holder.basicFilter = inConditions(holder.basicFilter, retold)
  }
}

/** Whether a formula names a tab other than its own. */
export function namesOther(tab: SheetTab, formula: string): boolean {
  let other = false
  mapReferences(formula, (reference) => {
    other ||= reference.title !== null && reference.title.toLowerCase() !== tab.title.toLowerCase()
    return reference
  })
  return other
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

type Span = [first: number, last: number]

/** An edit of a tab's rows or columns. */
export interface Edit {
  dimension: Dimension
  moved: Moved
  // How many are put in, and the one there was whose formats they take.
  joined?: { count: number; neighbour: number } | undefined
  // Those a move takes, from `start` up to `end`, and the one it puts them before.
  lifted?: { start: number; end: number; to: number }
}

type Kept = (index: number) => boolean

// Every stretch the rows or columns from `first` to `last` are in after an edit, of those kept.
function stretches(edit: Edit, [first, last]: Span, kept: Kept): Span[] {
  const { moved, joined, lifted } = edit
  if (joined !== undefined && joined.neighbour >= first && joined.neighbour <= last)
    return [[first, last + joined.count]]
  const cuts = lifted === undefined ? [] : [lifted.start, lifted.end, lifted.to]
  const starts = [first, ...new Set(cuts.filter((cut) => cut > first && cut <= last))]
  starts.sort((a, b) => a - b)
  const runs = starts.flatMap((start, i) => {
    const to = kept(start) ? moved(start, (starts[i + 1] ?? last + 1) - 1) : null
    return to === null ? [] : [to]
  })
  const out: Span[] = []
  for (const run of runs.sort(([a], [b]) => a - b)) {
    const before = out.at(-1)
    if (before?.[1] === run[0] - 1) before[1] = run[1]
    else out.push(run)
  }
  return out
}

/**
 * What names a tab's cells, once an edit has moved them, as live Sheets had it on 2026-12-28.
 * A formula follows what it names. A band stays one range, and so does a filter, whose own
 * formulas only move as far as it does. A rule goes with its cells, as a format does.
 */
export function followCells(tabs: readonly SheetTab[], tab: SheetTab, edit: Edit): void {
  const { dimension, moved, joined, lifted } = edit
  const rows = dimension === 'ROWS'
  const [from, until] = rows
    ? (['startRowIndex', 'endRowIndex'] as const)
    : (['startColumnIndex', 'endColumnIndex'] as const)
  const limit = rows ? tab.rows : tab.cols
  // An end left open, or set past the grid, is the grid's, and stays so where it still reaches it.
  const spanOf = (raw: JsonObj): Span => [
    asNum(raw[from]) ?? 0,
    Math.min(asNum(raw[until]) ?? limit, limit) - 1,
  ]
  const ranged = (raw: JsonObj, [first, last]: Span): JsonObj => {
    const { [until]: end, ...out } = { ...raw, [from]: first }
    const open = (asNum(end) ?? Infinity) > limit && (lifted === undefined || last === limit - 1)
    return ordered(open ? out : { ...out, [until]: last + 1 }, GRID_RANGE)
  }
  tab.bandedRanges = tab.bandedRanges.flatMap((banded) => {
    const raw = asObj(banded.range)
    const [first, last] = spanOf(raw)
    const to = moved(first, last)
    if (to !== null && joined?.neighbour === last && to[1] === last) to[1] += joined.count
    return to === null ? [] : [{ ...banded, range: ranged(raw, to) }]
  })
  tab.conditionalFormats = tab.conditionalFormats.flatMap((rule) =>
    ruleAfter(rule, tab, edit, spanOf, ranged),
  )
  eachFormula(tabs, tab, follows(dimension, moved))
  const { basicFilter: filter } = tab
  if (filter === null) return
  const raw = asObj(filter.range)
  const to = moved(...spanOf(raw))
  if (to === null) {
    tab.basicFilter = null
    return
  }
  const by = to[0] - spanOf(raw)[0]
  const now: JsonObj = {
    ...inConditions(filter, (formula) => copiedFormula(formula, rows ? by : 0, rows ? 0 : by)),
    range: ranged(raw, to),
  }
  tab.basicFilter = now
  if (rows) return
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

// Where a cell is, along the rows or columns edited and across them.
type Corner = readonly [along: number, across: number]

// Some of a rule's cells after an edit: where they are, the first of them, and a formula of the
// rule as it reads in a cell.
interface Part {
  ranges: JsonObj[]
  first: Corner
  tell: (formula: string, at: Corner) => string
}

// A rule after an edit, which is two where a move took some of its cells away and their formulas
// no longer say the same.
function ruleAfter(
  rule: JsonObj,
  tab: SheetTab,
  edit: Edit,
  spanOf: (raw: JsonObj) => Span,
  ranged: (raw: JsonObj, span: Span) => JsonObj,
): JsonObj[] {
  const { dimension, moved, joined, lifted } = edit
  const rows = dimension === 'ROWS'
  const side = rows ? 'startColumnIndex' : 'startRowIndex'
  const cornerOf = (raw: JsonObj): Corner => [spanOf(raw)[0], asNum(raw[side]) ?? 0]
  const copied = (formula: string, from: Corner, to: Corner): string => {
    const [along, across] = [to[0] - from[0], to[1] - from[1]]
    return rows ? copiedFormula(formula, along, across) : copiedFormula(formula, across, along)
  }
  const follow = follows(dimension, moved)
  // What is put in at a rule's start takes it as it reads, but for what a `$` pins.
  const pinned = (reference: Reference): Reference | null => {
    const to = follow(reference)
    const fixed = (end: End): boolean => (rows ? end.fixedRow : end.fixedCol)
    return to && { ...to, ends: reference.ends.map((end, i) => (fixed(end) && to.ends[i]) || end) }
  }
  const were = asObjArr(rule.ranges)
  const start = cornerOf(were[0] ?? {})
  const isLifted: Kept = (index) =>
    lifted !== undefined && index >= lifted.start && index < lifted.end
  const partOf = (kept: Kept): Part | null => {
    const over = were.map((raw) =>
      stretches(edit, spanOf(raw), kept).map((span) => ranged(raw, span)),
    )
    const [raw, ranges] = [were[over.findIndex((one) => one.length > 0)], over.flat()]
    if (raw === undefined || ranges[0] === undefined) return null
    const [first, [top, across]] = [cornerOf(ranges[0]), cornerOf(raw)]
    // The cell followed is the first of these that is left, but the rule's own first if it moves.
    let along = isLifted(start[0]) ? start[0] : top
    while (!isLifted(start[0]) && (!kept(along) || moved(along, along) === null)) along += 1
    const now = moved(along, along)?.[0] ?? along
    const put = joined !== undefined && first[0] < now
    const retold = retoldIn(tab, tab, put ? pinned : follow)
    const tell = (formula: string, at: Corner): string =>
      copied(retold(copied(formula, start, [along, across])), put ? first : [now, across], at)
    return { ranges, first, tell }
  }
  const told = ({ ranges, first, tell }: Part): JsonObj => ({
    ...inConditions(rule, (formula) => tell(formula, first)),
    ranges,
  })
  const whole = partOf(() => true)
  if (whole === null) return []
  if (lifted === undefined) return [told(whole)]
  // A move from one place in a range to another leaves the rule as it is.
  const within = were.map(spanOf).some(([first, last]) => {
    const { start: from, end, to } = lifted
    return first <= from && end - 1 <= last && first < to && to <= last
  })
  const [taken, left] = [partOf(isLifted), partOf((index) => !isLifted(index))]
  if (within || taken === null || left === null) return [told(whole)]
  const [upper, lower] = taken.first[0] < left.first[0] ? [taken, left] : [left, taken]
  let alike = true
  inConditions(rule, (formula) => {
    const reads = copied(upper.tell(formula, upper.first), upper.first, lower.first)
    alike &&= reads === lower.tell(formula, lower.first)
    return formula
  })
  if (!alike) return [told(taken), told(left)]
  return [told({ ...whole, tell: whole.first[0] === taken.first[0] ? taken.tell : left.tell })]
}
