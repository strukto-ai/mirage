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

import type { LsTimeKind } from '../../../types.ts'
import type { ByteSource } from '../../../io/types.ts'
import type { Zone } from '../../../stdlib/zoneinfo.ts'

export type AsyncReaddirFn = (path: string) => Promise<string[]>

/** How --block-size scales the size column: bytes per printed unit
 * (sizes round up), the suffix GNU prints after the count, and the
 * human base (1024 for human-readable, 1000 for si) when it is one of
 * the two -h scales instead of a fixed divisor. */
export interface BlockSize {
  readonly divisor: bigint
  readonly suffix: string
  readonly humanBase: number | null
}

/** Which columns an `ls` row carries and how its time is spelled: -g
 * drops the owner, -o the group, -n prints both as ids, --author adds the
 * owner after the group; -i leads with the inode column and -Z puts the
 * context column before the size, each `?` since a VFS has no inode or
 * context; -s leads with the blocks each entry takes, after the inode;
 * timeKind picks the timestamp; timeStyle is `locale` (the six-month
 * rule), `full-iso`, `long-iso`, `iso` or `+FORMAT`; zone is the one the
 * command's `TZ` names, UTC when unset, which the time column reads in. */
export interface LsColumns {
  readonly owner: boolean
  readonly group: boolean
  readonly numeric: boolean
  readonly author: boolean
  readonly inode: boolean
  readonly blocks: boolean
  readonly context: boolean
  readonly timeKind: LsTimeKind
  readonly timeStyle: string
  readonly blockSize: BlockSize | null
  readonly zone: Zone
}

export interface HttpResponse {
  status: number
  reason: string
  // Empty for every redirect hop, which is let go unread; the final hop's
  // arrives as it is read when the request asked for a stream.
  body: ByteSource
  // The URL this hop was asked for and the method the client sent for it:
  // a redirect can move both (a POST becomes a GET on 301, 302 and 303, in
  // fetch as in curl).
  url: string
  method: string
  // Wire order, repeats kept; names arrive lowercased, which is all the
  // Headers class ever exposes.
  headers: [string, string][]
  // The redirect responses followed on the way here, in order; empty when
  // none was followed. curl -i and -v show every hop.
  history: HttpResponse[]
}

/** A walk that yields what it finds, and for a directory below it the walk
 * of that directory. */
export type Nested<T> = AsyncGenerator<T | Nested<T>, void>
