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
 * A mount view's terms on reading its store: the prefix (null for a store
 * read raw), whether the mount still owns it, the nested mounts' prefixes,
 * whether the store is unverified, whether the listing gate is asked, and
 * what the reader is served from (`RAMIndex.outdate`). Mirrors Python's Terms.
 */
export type Terms = readonly [string | null, boolean, readonly string[], boolean, boolean, number]
/**
 * The listing gate's answers so far: each folder, the stamp of the listing
 * it was asked about, and whether that listing may serve. Mirrors Python's
 * Served.
 */
export type Served = (readonly [string, number, boolean])[]
/**
 * A read's answer: a Stored, then the row, children or rows (ROW), the
 * folder and version to ask the gate about (ASK), or nothing. Mirrors
 * Python's StoredRow.
 */
export type StoredRow<T> =
  | readonly [typeof Stored.PASS | typeof Stored.ABSENT | typeof Stored.OVER, null]
  | readonly [typeof Stored.ROW, T]
  | readonly [typeof Stored.ASK, readonly [string, string | null, number]]

/** The terms of a store read raw: every key owned, every live listing served. */
export const RAW: Terms = [null, true, [], false, false, 0]

/** What a store's listings answer a read with. Mirrors Python's Stored. */
export const Stored = { PASS: 0, ROW: 1, ABSENT: 2, ASK: 3, OVER: 4 } as const
