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

import { encodeBase64 } from '../../utils/base64.ts'
import { concat } from '../../utils/bytes.ts'

const encoder = new TextEncoder()

/** One newline-terminated UTF-8 row. Mirrors Python's `row_line`. */
export function rowLine(row: Record<string, unknown>): Uint8Array {
  const line = JSON.stringify(row, (_key: string, value: unknown): unknown => {
    if (value instanceof Date) return value.toISOString()
    if (typeof value === 'bigint') return value.toString()
    if (value instanceof Uint8Array) return encodeBase64(value)
    return value
  })
  return encoder.encode(line + '\n')
}

/** Render complete JSON lines or decline as soon as they exceed the UTF-8 byte budget. */
export function boundedJsonl(
  rows: Iterable<Record<string, unknown>>,
  maxBytes: number,
): Uint8Array | null {
  const chunks: Uint8Array[] = []
  let size = 0
  for (const row of rows) {
    const line = rowLine(row)
    size += line.byteLength
    if (size > maxBytes) return null
    chunks.push(line)
  }
  return concat(chunks)
}
