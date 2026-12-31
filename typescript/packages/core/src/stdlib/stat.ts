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

// The type bits of a mode, and the kind each spells.
const TYPE_BITS = 0o170000
export const S_IFSOCK = 0o140000
export const S_IFLNK = 0o120000
export const S_IFREG = 0o100000
export const S_IFBLK = 0o060000
export const S_IFDIR = 0o040000
export const S_IFCHR = 0o020000
export const S_IFIFO = 0o010000

const LETTERS: ReadonlyMap<number, string> = new Map([
  [S_IFSOCK, 's'],
  [S_IFLNK, 'l'],
  [S_IFREG, '-'],
  [S_IFBLK, 'b'],
  [S_IFDIR, 'd'],
  [S_IFCHR, 'c'],
  [S_IFIFO, 'p'],
])

/** One `rwx`, its last letter `special` where that bit is set, a capital when the file cannot run. */
function triplet(bits: number, special: string): string {
  const runs = (bits & 1) !== 0
  const last = special === '' ? (runs ? 'x' : '-') : runs ? special : special.toUpperCase()
  return (bits & 4 ? 'r' : '-') + (bits & 2 ? 'w' : '-') + last
}

/** A mode as `ls -l` shows it, the kind's letter first and `?` for one that names no kind. */
export function filemode(mode: number): string {
  return (
    (LETTERS.get(mode & TYPE_BITS) ?? '?') +
    triplet(mode >> 6, mode & 0o4000 ? 's' : '') +
    triplet(mode >> 3, mode & 0o2000 ? 's' : '') +
    triplet(mode, mode & 0o1000 ? 't' : '')
  )
}
