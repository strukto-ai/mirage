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

import type { Row } from '../../../../core/hubspot/transport.ts'
import { compactJsonText, jsonText } from '../../../../core/render/json.ts'
import { encodeText } from '../../../../shell/bytes.ts'
import type { FlagView } from '../../../spec/flag_view.ts'

const LINE_BREAK = /\r\n|\r|\n/g

function cellsOf(row: Row): Record<string, string> {
  // A line break would end the table's row, so a cell spells it out.
  const { properties, ...rest } = row
  const flat = properties === undefined ? rest : { id: row.id, ...(properties as Row) }
  return Object.fromEntries(
    Object.entries(flat)
      .filter(([, value]) => value !== null && value !== undefined)
      .map(([key, value]) => [
        key,
        typeof value === 'string' ? value.replace(LINE_BREAK, '\\n') : compactJsonText(value),
      ]),
  )
}

/** Rows as padded columns, one per field any of them has. */
export function tableText(rows: Row[]): string {
  const cells = rows.map(cellsOf)
  const names = [...new Set(cells.flatMap((row) => Object.keys(row)))]
  const lines = [names, ...cells.map((row) => names.map((name) => row[name] ?? ''))]
  const widths = names.map((_, i) =>
    Math.max(...lines.map((line) => Array.from(line[i] ?? '').length)),
  )
  lines.splice(
    1,
    0,
    widths.map((width) => '-'.repeat(width)),
  )
  return lines
    .map((line) =>
      line
        .map((cell, i) => cell + ' '.repeat((widths[i] ?? 0) - Array.from(cell).length))
        .join('  ')
        .trimEnd(),
    )
    .join('\n')
}

/** Rows as `--format` asks: JSONL, one JSON document, or a table. */
export function shown(fl: FlagView | undefined, rows: Row[], after?: string): Uint8Array {
  const form = fl?.asStr('format', 'jsonl')
  let text = rows.map((row) => compactJsonText(row)).join('\n')
  if (form === 'json') text = jsonText({ data: rows, meta: { next: after ?? null } })
  else if (form === 'table') text = rows.length > 0 ? tableText(rows) : ''
  return text === '' ? new Uint8Array() : encodeText(`${text}\n`)
}
