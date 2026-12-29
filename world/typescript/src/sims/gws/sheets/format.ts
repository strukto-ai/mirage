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
import type { SheetTab, Spreadsheet } from '../store/types.ts'
import { asObj, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { isReply } from '../wire/reply.ts'
import { bandStyle } from './banding.ts'
import { ruleFormat } from './conditional.ts'
import { CELL_DATA, CELL_FORMAT, canonical, merged, ordered } from './fields.ts'
import { formulaWriter } from './formula.ts'
import type { FormulaEvaluator } from './formula.ts'
import { cellText, growTo } from './grid.ts'
import { applyMask, isWhole } from './mask.ts'
import type { MaskPath } from './mask.ts'
import { copiedFormula } from './refs.ts'
import { invalid, maskOf, rectOf } from './request.ts'
import type { At } from './request.ts'
import { WHITE, themed } from './theme.ts'
import { cellRefused } from './values.ts'

// The spreadsheet's defaultFormat, as the live API reported it on
// 2026-09-21 for a new spreadsheet.
export const DEFAULT_FORMAT: JsonObj = {
  backgroundColor: WHITE,
  padding: { top: 2, right: 3, bottom: 2, left: 3 },
  verticalAlignment: 'BOTTOM',
  wrapStrategy: 'OVERFLOW_CELL',
  textFormat: {
    foregroundColor: {},
    fontFamily: 'arial,sans,sans-serif',
    fontSize: 10,
    bold: false,
    italic: false,
    strikethrough: false,
    underline: false,
    foregroundColorStyle: { rgbColor: {} },
  },
  backgroundColorStyle: { rgbColor: WHITE },
}

// A cell reports its effective font by the theme's name, not the CSS list
// the defaultFormat carries.
const CELL_DEFAULT = merged(DEFAULT_FORMAT, { textFormat: { fontFamily: 'Arial' } }, CELL_FORMAT)

const ALIGNMENT: Record<string, string> = {
  stringValue: 'LEFT',
  numberValue: 'RIGHT',
  boolValue: 'CENTER',
}

// A cell's effectiveFormat, layered the way the live API layers it: the
// default, the alignment its value implies, its own format, the number format a
// formula takes from what it reads, then a band's
// color over its fill, then the first conditional rule that holds. A number
// under a TEXT format aligns as text. A cell holding a value also reports
// hyperlinkDisplayType; an empty cell reports a format only when it has one
// of its own or a band or rule reaches it.
export function effectiveFormat(
  tab: SheetTab,
  row: number,
  col: number,
  value: JsonObj,
  evaluator: FormulaEvaluator,
): JsonObj | undefined {
  const numberFormat = evaluator.format(tab, row, col)
  const key = `${String(row)},${String(col)}`
  const own = tab.props.get(key)?.userEnteredFormat
  const kind = Object.keys(asObj(value.effectiveValue))[0]
  const band = bandStyle(tab, row, col)
  const rule = ruleFormat(tab, row, col, value, evaluator)
  if (kind === undefined && own === undefined && band === undefined && rule === undefined) {
    return undefined
  }
  let format = CELL_DEFAULT
  if (kind !== undefined) {
    const asText = asObj(asObj(own).numberFormat).type === 'TEXT'
    const implied: JsonObj = { hyperlinkDisplayType: 'PLAIN_TEXT' }
    const alignment = asText ? 'LEFT' : ALIGNMENT[kind]
    if (alignment !== undefined) implied.horizontalAlignment = alignment
    format = merged(format, implied, CELL_FORMAT)
  }
  format = merged(format, asObj(own), CELL_FORMAT)
  if (Object.keys(numberFormat).length > 0) format = merged(format, { numberFormat }, CELL_FORMAT)
  if (band !== undefined) {
    const fill = canonical({ backgroundColorStyle: band }, CELL_FORMAT)
    format = merged(format, fill, CELL_FORMAT)
  }
  format = merged(format, rule ?? {}, CELL_FORMAT)
  const textFormat = themed(asObj(format.textFormat), 'foregroundColor')
  const sides = Object.entries(asObj(format.borders)).map(
    ([side, border]) => [side, themed(asObj(border), 'color')] as const,
  )
  const borders = sides.length === 0 ? {} : { borders: Object.fromEntries(sides) }
  return ordered({ ...themed(format, 'backgroundColor'), textFormat, ...borders }, CELL_FORMAT)
}

// The CellData fields the live API derives or keeps for itself: a write to
// one of them is accepted and changes nothing.
const DERIVED = [
  'effectiveValue',
  'formattedValue',
  'effectiveFormat',
  'hyperlink',
  'dataSourceFormula',
]

// One masked write of `source` into the cell at `key`. The value moves only
// when the mask names it, so an untouched cell keeps the text it was typed
// as; every other field the mask names lands in the cell's props.
export function cellWriter(
  tabs: readonly SheetTab[],
  tab: SheetTab,
  paths: readonly MaskPath[],
): (key: string, source: JsonObj) => void {
  const store = formulaWriter(tabs, tab)
  return (key, source) => {
    const next = canonical(applyMask(tab.props.get(key) ?? {}, source, paths, CELL_DATA), CELL_DATA)
    if (isWhole(paths) || paths.some((p) => p[0] === 'userEnteredValue')) {
      const { formulaValue } = asObj(next.userEnteredValue)
      if (typeof formulaValue === 'string')
        next.userEnteredValue = { formulaValue: store(key, formulaValue) }
      const text = cellText(next)
      if (text === null) {
        tab.cells.delete(key)
        delete next.userEnteredValue
      } else tab.cells.set(key, text)
    }
    for (const field of DERIVED) delete next[field]
    // An empty pattern is none.
    const { numberFormat } = asObj(next.userEnteredFormat)
    if (isObj(numberFormat) && numberFormat.pattern === '') delete numberFormat.pattern
    if (Object.keys(next).length === 0) tab.props.delete(key)
    else {
      const [row = 0, col = 0] = key.split(',').map(Number)
      tab.props.set(key, next)
      growTo(tab, row, col)
    }
  }
}

export function repeatCell(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const rect = rectOf(sheet, asObj(body.range), at)
  if (isReply(rect)) return rect
  const paths = maskOf(body.fields, CELL_DATA, at)
  if (isReply(paths)) return paths
  const cell = canonical(asObj(body.cell), CELL_DATA)
  const refused = cellRefused([cell])
  if (refused !== null) return invalid(at, refused)
  const { formulaValue } = asObj(cell.userEnteredValue)
  // A formula is copied into each cell, its references moved as it is.
  const copied = (row: number, col: number): JsonObj =>
    typeof formulaValue !== 'string'
      ? cell
      : {
          ...cell,
          userEnteredValue: {
            formulaValue: copiedFormula(formulaValue, row - rect.top, col - rect.left),
          },
        }
  const writeCell = cellWriter(sheet.tabs, rect.tab, paths)
  for (let row = rect.top; row < rect.bottom; row += 1) {
    for (let col = rect.left; col < rect.right; col += 1) {
      writeCell(`${String(row)},${String(col)}`, copied(row, col))
    }
  }
  return {}
}

// Each side of the range takes its own border and every line inside it
// takes the inner one, set on the cells either side of the line; a side the
// request leaves out keeps what it had, and style NONE removes it.
export function updateBorders(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const rect = rectOf(sheet, asObj(body.range), at)
  if (isReply(rect)) return rect
  const writeCell = cellWriter(sheet.tabs, rect.tab, [['userEnteredFormat']])
  for (let row = rect.top; row < rect.bottom; row += 1) {
    for (let col = rect.left; col < rect.right; col += 1) {
      const sides: [string, JsonValue | undefined][] = [
        ['top', row === rect.top ? body.top : body.innerHorizontal],
        ['bottom', row === rect.bottom - 1 ? body.bottom : body.innerHorizontal],
        ['left', col === rect.left ? body.left : body.innerVertical],
        ['right', col === rect.right - 1 ? body.right : body.innerVertical],
      ]
      const key = `${String(row)},${String(col)}`
      const format = asObj(rect.tab.props.get(key)?.userEnteredFormat)
      const borders = { ...asObj(format.borders) }
      for (const [side, border] of sides) if (isObj(border)) borders[side] = border
      writeCell(key, { userEnteredFormat: { ...format, borders } })
    }
  }
  return {}
}
