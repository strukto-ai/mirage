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

import type { PathSpec, FileStat } from '../../types.ts'

export type ReadTree = (
  path: PathSpec,
  limit?: number,
  level?: boolean,
  remainingDepth?: number,
) => Promise<Map<string, FileStat> | null>

export type WalkTree = (
  path: PathSpec,
  limit?: number,
) => Promise<AsyncIterable<[string, FileStat][]> | null>

export type WalkCall<R> = (
  path: PathSpec,
  nofollow?: boolean,
  limit?: number,
  remainingDepth?: number,
) => Promise<R>

/**
 * What a walk reads first below its one operand, so that it can be asked for
 * beside the operand's own stat: with what, under which entry limit, and how
 * many levels down the walk goes, undefined for a walk that gives no number.
 * `known` says the stat costs no call, and nothing is asked before it then.
 */
export interface FirstRead {
  readonly readTree: ReadTree
  readonly limit: (path: PathSpec) => number | undefined
  readonly depth?: number | undefined
  readonly known: (path: PathSpec) => Promise<boolean>
}

/** The allowance of one walked file across candidate handlers. */
export interface WalkFileCharge {
  checkOwner: (limit: number) => boolean
  chargeHandler: (limit: number) => boolean
}
