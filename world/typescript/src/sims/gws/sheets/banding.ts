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
import { asNum, asObj, isObj } from '../wire/json.ts'
import type { JsonObj } from '../wire/json.ts'
import { isReply } from '../wire/reply.ts'
import { BANDED_RANGE, canonical, ordered } from './fields.ts'
import { themed } from './format.ts'
import { boundsOf, covers, invalid, overlaps, rangeOn, rectOf, storedRange } from './request.ts'
import type { At } from './request.ts'

const OVERLAP =
  'You cannot add alternating background colors to a range that already has ' +
  'alternating background colors.'

// Banded range ids are unique across the whole spreadsheet. Live Sheets
// mints random ones; counting up from the largest keeps the sim's
// deterministic.
export function bandFloor(sheet: Spreadsheet): number {
  let top = 0
  for (const tab of sheet.tabs) {
    for (const banded of tab.bandedRanges) top = Math.max(top, asNum(banded.bandedRangeId) ?? 0)
  }
  return top
}

export function renderBanded(banded: JsonObj, sheetId: number): JsonObj {
  return { ...banded, range: rangeOn(banded.range, sheetId) }
}

// Both band colors are required before anything else is judged, the
// overlap included; a range may carry one banding only.
export function addBanding(sheet: Spreadsheet, body: JsonObj, at: At): JsonObj | Reply {
  const banded = canonical(asObj(body.bandedRange), BANDED_RANGE)
  const rect = rectOf(sheet, asObj(banded.range), at)
  if (isReply(rect)) return rect
  if (!isObj(banded.rowProperties) && !isObj(banded.columnProperties)) {
    return invalid(at, 'At least one of rowProperties or columnProperties must be specified.')
  }
  for (const key of ['rowProperties', 'columnProperties']) {
    const props = banded[key]
    if (!isObj(props)) continue
    for (const band of ['firstBandColor', 'secondBandColor']) {
      if (styleOf(props, band) === undefined) return invalid(at, `${band} must be specified.`)
    }
    const colors = ['headerColor', 'firstBandColor', 'secondBandColor', 'footerColor']
    banded[key] = colors.reduce(themed, props)
  }
  if (rect.tab.bandedRanges.some((b) => overlaps(boundsOf(asObj(b.range), rect.tab), rect))) {
    return invalid(at, OVERLAP)
  }
  const asked = asNum(banded.bandedRangeId) || bandFloor(sheet) + 1
  if (sheet.tabs.some((tab) => tab.bandedRanges.some((b) => b.bandedRangeId === asked)))
    return invalid(at, `Unable to add banded range with conflicting id: ${String(asked)}`)
  const stored = ordered(
    { ...banded, bandedRangeId: asked, range: storedRange(asObj(banded.range)) },
    BANDED_RANGE,
  )
  rect.tab.bandedRanges.push(stored)
  return { addBanding: { bandedRange: renderBanded(stored, rect.tab.sheetId) } }
}

// The color banding paints a cell: the header color on the range's first
// row (or column) when there is one, the footer color on its last, and the
// two band colors alternating between, counted from the range's edge
// whether or not a row is hidden. A range banded both ways paints the
// strongest of its two bands, as live Sheets did on 2026-09-21: a row's
// first band over a column's first band over a row's second band over a
// column's second. Header and footer, not probed against column bands, are
// taken to outrank both.
export function bandStyle(tab: SheetTab, row: number, col: number): JsonObj | undefined {
  for (const banded of tab.bandedRanges) {
    const b = boundsOf(asObj(banded.range), tab)
    if (!covers(b, row, col)) continue
    const bands = [
      band(asObj(banded.rowProperties), row - b.top, b.bottom - b.top),
      band(asObj(banded.columnProperties), col - b.left, b.right - b.left),
    ].filter((x) => x !== undefined)
    bands.sort((x, y) => x.rank - y.rank)
    return bands[0]?.style
  }
  return undefined
}

interface Band {
  rank: number
  style: JsonObj
}

// The ColorStyle a band is given, or the older plain color as one.
function styleOf(props: JsonObj, band: string): JsonObj | undefined {
  const [style, color] = [props[`${band}Style`], props[band]]
  return isObj(style) ? style : isObj(color) ? { rgbColor: color } : undefined
}

function band(props: JsonObj, index: number, length: number): Band | undefined {
  const ranked = (rank: number, name: string): Band | undefined => {
    const style = styleOf(props, name)
    return style === undefined ? undefined : { rank, style }
  }
  const header = ranked(0, 'headerColor')
  if (header !== undefined && index === 0) return header
  const footer = ranked(0, 'footerColor')
  if (footer !== undefined && index === length - 1) return footer
  const step = header === undefined ? index : index - 1
  return step % 2 === 0 ? ranked(1, 'firstBandColor') : ranked(2, 'secondBandColor')
}
