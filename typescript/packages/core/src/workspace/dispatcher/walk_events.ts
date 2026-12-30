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

import type { EntryGate } from '../../policy/types.ts'
import { PathSpec } from '../../types.ts'
import {
  WalkOps,
  type Spelling,
  WalkRefusal,
  type Subject,
  SubjectKind,
  type WalkEventRow,
  WalkEvent,
} from '../../rs/namespace.ts'
import {
  NO_FOLLOW_OPS,
  HIDDEN_CREATE_OPS,
  DESTINATION_OPS,
  COPY_OPS,
  FILE_CREATE_OPS,
  ENTRY_CREATE_OPS,
  DIRECTORY_OPEN_OPS,
} from './constants.ts'
import {
  enoent,
  eacces,
  eisdir,
  enotdir,
  einval,
  eexist,
  eloop,
  dotWalkError,
  walkRefusal,
} from '../../errors/fs.ts'

/** Ask a command's gate once about each distinct path an op reaches. */
export function judge(gate: EntryGate, ...paths: readonly unknown[]): void {
  const specs = paths.filter((p): p is PathSpec => p instanceof PathSpec)
  for (const virtual of new Set(specs.map((p) => p.virtual))) gate.check(virtual)
}

/** Index each operation by all the path-walk rules it requires. */
function indexWalkOps(): ReadonlyMap<string, number> {
  const ops = new Map<string, number>()
  for (const [member, names] of [
    [WalkOps.NO_FOLLOW, NO_FOLLOW_OPS],
    [WalkOps.HIDDEN_CREATE, HIDDEN_CREATE_OPS],
    [WalkOps.DESTINATION, DESTINATION_OPS],
    [WalkOps.COPY, COPY_OPS],
    [WalkOps.FILE_CREATE, FILE_CREATE_OPS],
    [WalkOps.ENTRY_CREATE, ENTRY_CREATE_OPS],
    [WalkOps.DIRECTORY_OPEN, DIRECTORY_OPEN_OPS],
  ] as const) {
    for (const name of names) ops.set(name, (ops.get(name) ?? 0) | member)
  }
  return ops
}

export const WALK_OPS = indexWalkOps()

/** A path's spellings as the walk reads them. Mirrors Python's `spelling`. */
export function spelling(path: PathSpec): Spelling {
  return [path.virtual, path.rawPath, path.dotted, path.walkError !== null]
}

/** The error a walk refusal raises. Mirrors Python's `refusal`. */
function refusal(code: number, subject: PathSpec | string): Error {
  switch (code) {
    case WalkRefusal.ENOENT:
      return enoent(subject)
    case WalkRefusal.EACCES:
      return eacces(subject)
    case WalkRefusal.EISDIR:
      return eisdir(subject)
    case WalkRefusal.ENOTDIR:
      return enotdir(subject)
    case WalkRefusal.EINVAL:
      return einval(subject)
    case WalkRefusal.EEXIST:
      return eexist(subject)
    case WalkRefusal.ELOOP:
      return eloop(subject)
    case WalkRefusal.DOT_ENOENT:
      return dotWalkError(subject, 'ENOENT')
    case WalkRefusal.DOT_ENOTDIR:
      return dotWalkError(subject, 'ENOTDIR')
    default:
      return walkRefusal(subject as PathSpec)
  }
}

/**
 * What a walk event names: an argument as typed, walked or followed, or a
 * spelling of its own. Mirrors Python's `_subject_of`.
 */
function subjectOf(subject: Subject, slots: ReadonlyMap<number, PathSpec[]>): PathSpec | string {
  const [kind, named] = subject
  if (kind === SubjectKind.TEXT) return named as string
  const held = slots.get(named as number)?.[kind]
  if (held === undefined) throw new Error(`the walk named no argument ${String(named)}`)
  return held
}

/**
 * Apply one walk event that names arguments: the gate's question, a refusal,
 * or an argument's walked or followed spelling. Mirrors Python's `apply_event`.
 */
export function applyEvent(
  event: WalkEventRow,
  slots: Map<number, PathSpec[]>,
  gate: EntryGate | null,
): void {
  switch (event[0]) {
    case WalkEvent.JUDGE:
      if (gate !== null) {
        const named = event[1] as readonly Subject[]
        judge(gate, ...named.map((subject) => subjectOf(subject, slots)))
      }
      return
    case WalkEvent.REFUSE: {
      const [, code, subject] = event as readonly [number, number, Subject]
      throw refusal(code, subjectOf(subject, slots))
    }
    case WalkEvent.WALKED: {
      const [, which, path] = event as readonly [number, number, string]
      const spec = PathSpec.fromStrPath(path)
      const slot = slots.get(which) ?? []
      slot[1] = spec
      slot[2] = spec
      return
    }
    case WalkEvent.FOLLOWED: {
      const [, which, path] = event as readonly [number, number, string]
      const slot = slots.get(which) ?? []
      slot[2] = PathSpec.fromStrPath(path)
      return
    }
    default:
      return
  }
}
