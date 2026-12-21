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

/**
 * `-n`/`-c` split by the end they count from. A leading `+` counts forward
 * from the start, 1-indexed, so `+0` and `+1` both mean the whole input; any
 * other spelling counts back from the end. Mirrors Python's `TailCounts`.
 */
export interface TailCounts {
  readonly lines: number | null
  readonly fromLine: number | null
  readonly byteCount: number | null
  readonly fromByte: number | null
  /** The byte that ends a line, NUL under `-z`; 10 when left off. */
  readonly terminator?: number
}

/**
 * -f/--follow[=HOW], -F, --retry, -s and --pid as tail reads them: a follow
 * ends once `pid`'s process is gone, and 0 names none.
 */
export interface FollowFlags {
  readonly follow: boolean
  readonly byName: boolean
  readonly retry: boolean
  readonly interval: number
  readonly pid: number | null
}

/** Whether a read error ends the command at the current input. */
export interface TailRead {
  ends: boolean
}

export interface TailFlags {
  readonly counts: TailCounts
  readonly quiet: boolean
  readonly verbose: boolean
  readonly following: FollowFlags
}
