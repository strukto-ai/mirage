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
 * A node as mirage-rs's node table hands it over. Mirrors Python's NodeRow,
 * a tuple there.
 */
export interface NodeRow {
  readonly target: string | null
  readonly mtime: number | null
  readonly mode: number | null
  readonly uid: number | string | null
  readonly gid: number | string | null
  readonly atime: string | null
  readonly observedMtime: number | null
  readonly xattrs: readonly (readonly [string, Uint8Array])[]
}

/** What a change left of a node: unchanged, deleted (no row), or stored. Mirrors Python's Changed. */
export type Changed = readonly [boolean, NodeRow | null]
// A path operand's spellings for the walk: the path it rides, as typed,
// absolute with its dots kept, and whether the classifier refused it.
export type Spelling = readonly [string, string, string | null, boolean]
// What a refusal or a gate names: a kind and an argument, or a spelling.
export type Subject = readonly [number, number] | readonly [number, string]
export type WalkEventRow =
  | readonly [number]
  | readonly [number, string, number]
  | readonly [number, readonly Subject[]]
  | readonly [number, number, Subject]
  | readonly [number, number, string]

/** The dispatcher's op sets an op's name belongs to, as the walk reads them. Mirrors Python's WalkOps. */
export const WalkOps = {
  NO_FOLLOW: 1,
  HIDDEN_CREATE: 2,
  DESTINATION: 4,
  COPY: 8,
  FILE_CREATE: 16,
  ENTRY_CREATE: 32,
  DIRECTORY_OPEN: 64,
} as const

/** What the host does next, in the order the walk found it. Mirrors Python's WalkEvent. */
export const WalkEvent = {
  PROBE: 0,
  JUDGE: 1,
  REFUSE: 2,
  WALKED: 3,
  KEEP_FOLLOWING: 4,
  NO_FOLLOW: 5,
  FOLLOW: 7,
  FOLLOW_LATER: 8,
  FOLLOWED: 9,
  OPERANDS: 10,
} as const

/** The error a refusal raises. Mirrors Python's WalkRefusal. */
export const WalkRefusal = {
  ENOENT: 0,
  EACCES: 1,
  EISDIR: 2,
  ENOTDIR: 3,
  EINVAL: 4,
  EEXIST: 5,
  ELOOP: 6,
  DOT_ENOENT: 7,
  DOT_ENOTDIR: 8,
  WALK: 9,
} as const

/**
 * What the namespace sets on a stat row: the device, and only the other
 * fields it sets, the modified time as epoch seconds for the host to write
 * as its stamp. Mirrors the fields Python's binding hands back.
 */
export interface StatFields {
  dev: number
  name?: string
  mode?: number
  uid?: number | string
  gid?: number | string
  atime?: string
  modified?: number
  nlink?: number
}

/** A store's stat row as the namespace's answer reads it: whether it is a directory, whether it names itself `/` (a mount root), whether it carries a modified time, and its link count. */
export type HeldRow = readonly [boolean, boolean, boolean, number | null]

/** A row of a subtree read as the namespace's answer reads it: its path below the directory, whether it carries a modified time, its link count. */
export type TreeEntry = readonly [string, boolean, number | null]

/** How the dispatcher answers a stat. Mirrors Python's StatAnswer. */
export const StatAnswer = { MISSING: 0, CHECK: 1, MADE: 2, ROW: 3 } as const
export type StatAnswerRow =
  | readonly [typeof StatAnswer.MISSING]
  | readonly [typeof StatAnswer.CHECK, string[]]
  | readonly [typeof StatAnswer.MADE | typeof StatAnswer.ROW, StatFields]

/** What a store holds at a folder the namespace adds. Mirrors Python's Checked. */
export const Checked = { MISSING: 0, DIRECTORY: 1, OTHER: 2, UNCHECKED: 3 } as const

/** How a subject names an argument. Mirrors Python's SubjectKind. */
export const SubjectKind = { TYPED: 0, WALKED: 1, FOLLOWED: 2, TEXT: 3 } as const

// The argument a subject or a walked spelling is about; an operand by its
// position from zero.
export const WHICH_PATH = -1
export const WHICH_DST = -2
