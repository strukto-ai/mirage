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

const NEWLINE = 0x0a

/**
 * A file's first `n` lines, endings kept, out of its first bytes; null when
 * they run past `data`. `whole` says `data` is the whole file, so a final line
 * without a newline ends it. Mirrors Python's `leading_lines`.
 */
export function leadingLines(data: Uint8Array, n: number, whole: boolean): Uint8Array | null {
  let end = 0
  for (let i = 0; i < n; i++) {
    const found = data.indexOf(NEWLINE, end)
    if (found < 0) return whole ? data : null
    end = found + 1
  }
  return data.subarray(0, end)
}

/**
 * A file's last `n` lines, endings kept, out of its last bytes; null when
 * they start before `data`. A final line without a newline counts as a line;
 * `whole` says `data` is the whole file. Mirrors Python's `trailing_lines`.
 */
export function trailingLines(data: Uint8Array, n: number, whole: boolean): Uint8Array | null {
  if (n === 0) return new Uint8Array()
  let start = data.at(-1) === NEWLINE ? data.length - 1 : data.length
  for (let i = 0; i < n; i++) {
    const found = start > 0 ? data.lastIndexOf(NEWLINE, start - 1) : -1
    if (found < 0) return whole ? data : null
    start = found
  }
  return data.subarray(start + 1)
}
