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

import type { SheetTab } from '../store/types.ts'
import type { A1Range } from './a1.ts'
import { FormulaEvaluator } from './formula.ts'
import type { Bounds } from './request.ts'

// The table an append goes under, as live Sheets found one on 2026-12-22: filled cells joined
// by a side, never by a corner, and of several the one that ends lowest, then rightmost.
export function tableIn(range: A1Range, tabs: readonly SheetTab[]): Bounds | null {
  const { cells } = range.tab
  const evaluator = new FormulaEvaluator(tabs)
  const filled = (row: number, col: number): boolean => {
    if ((cells.get(`${String(row)},${String(col)}`) ?? '') === '') return false
    const value = evaluator.cell(range.tab, row, col)
    return Object.keys(value).length > 0 && value.stringValue !== ''
  }
  const [endRow, endCol] = [range.endRow ?? Infinity, range.endCol ?? Infinity]
  let found: Bounds | null = null
  const seen = new Set<string>()
  for (const key of cells.keys()) {
    const [row = 0, col = 0] = key.split(',').map(Number)
    if (row < range.startRow || row > endRow || col < range.startCol || col > endCol) continue
    if (!filled(row, col) || seen.has(key)) continue
    const box = boxAround(row, col, filled)
    for (let r = box.top; r < box.bottom; r += 1)
      for (let c = box.left; c < box.right; c += 1)
        if (filled(r, c)) seen.add(`${String(r)},${String(c)}`)
    const lower = found === null || box.bottom > found.bottom
    // Unconfirmed: of two that end in one corner, the wider, so the order of the writes is nothing.
    const wider = box.right === found?.right && box.left < found.left
    if (lower || (box.bottom === found?.bottom && (box.right > found.right || wider))) found = box
  }
  return found
}

function boxAround(
  row: number,
  col: number,
  filled: (row: number, col: number) => boolean,
): Bounds {
  const box = { top: row, bottom: row + 1, left: col, right: col + 1 }
  const inRow = (r: number): boolean => {
    for (let c = box.left; c < box.right; c += 1) if (filled(r, c)) return true
    return false
  }
  const inCol = (c: number): boolean => {
    for (let r = box.top; r < box.bottom; r += 1) if (filled(r, c)) return true
    return false
  }
  // Each side goes as far as it can before the next, so a tall table costs its cells.
  for (let size = 0; size !== box.bottom - box.top + box.right - box.left;) {
    size = box.bottom - box.top + box.right - box.left
    while (inRow(box.bottom)) box.bottom += 1
    while (inRow(box.top - 1)) box.top -= 1
    while (inCol(box.right)) box.right += 1
    while (inCol(box.left - 1)) box.left -= 1
  }
  return box
}
