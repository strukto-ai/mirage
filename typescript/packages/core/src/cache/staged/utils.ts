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

import { FileStat, FileType, type PathSpec } from '../../types.ts'
import { concat } from '../../stdlib/bytes.ts'
import { KEPT_KEY } from './constants.ts'

/**
 * The whole content a write leaves a file holding `current`, as the
 * syscalls do: an append adds `data` at the end, a pwrite lays it over the
 * bytes at `at` with zeros filling any gap past the end (one of no bytes
 * leaves the file as it is), a truncate cuts the file to `at` bytes or pads it
 * with zeros, and a create leaves what is there. Mirrors Python's
 * `rewritten`.
 */
export function rewritten(
  name: string,
  current: Uint8Array,
  data: Uint8Array,
  at: number,
): Uint8Array {
  // A gap past the end reads back as zeros, as it does after the syscalls.
  const zeros = (bytes: Uint8Array): Uint8Array =>
    bytes.byteLength >= at ? bytes : concat([bytes, new Uint8Array(at - bytes.byteLength)])
  if (name === 'append') return concat([current, data])
  if (name === 'pwrite') {
    if (data.byteLength === 0) return current
    const base = zeros(current)
    return concat([base.subarray(0, at), data, base.subarray(at + data.byteLength)])
  }
  if (name === 'truncate') return new Uint8Array(zeros(current.subarray(0, at)))
  return current
}

/**
 * The length `rewritten` leaves a file of `current` bytes, known before its
 * bytes are made; with `current` 0 for a length not known, the least it can
 * leave. Mirrors Python's `rewritten_size`.
 */
export function rewrittenSize(name: string, current: number, data: number, at: number): number {
  if (name === 'append') return current + data
  if (name === 'pwrite') return data > 0 ? Math.max(current, at + data) : current
  if (name === 'truncate') return at
  return current
}

/**
 * The stat of a file a unit holds, as the unit sees it: the store's row with
 * the held size and the time it was written, or a new file's. The store's
 * version is left off: the held bytes are no version the store has, so
 * nothing may take them for one. Mirrors Python's `held_stat`.
 */
export function heldStat(
  path: PathSpec,
  size: number,
  stat: FileStat | null,
  modified: string,
): FileStat {
  if (stat === null) {
    const name = path.virtual.replace(/\/+$/, '').split('/').pop() ?? ''
    return new FileStat({ name, size, modified, type: FileType.FILE })
  }
  return stat.with({ size, modified, fingerprint: null, revision: null })
}

/** The cache key a landing keeps one file's bytes under. Mirrors Python's `kept_key`. */
export function keptKey(unit: string, at: number): string {
  return `${KEPT_KEY}${unit}/${String(at)}`
}
