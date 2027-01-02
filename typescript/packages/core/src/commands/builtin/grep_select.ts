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

import { nameMatches } from '../../utils/filetype.ts'
import { fnmatch } from '../../utils/fnmatch.ts'
import type { MountView } from '../../view/types.ts'
import type { FlagView } from '../spec/flag_view.ts'
import type { WalkFilters, FileGlob } from './types.ts'

/**
 * The --include/--exclude rules a line typed, in line order, an
 * --exclude-from's globs (read by the executor) where it stood.
 */
export function parseFileGlobs(fl: FlagView): readonly FileGlob[] {
  return fl.texts('include', 'exclude', 'exclude_from').map(([name, glob]) => ({
    glob,
    admit: name === 'include',
  }))
}

/**
 * What a name glob is matched against: an entry's base name, and for an
 * operand (`typed`) its name as typed and each part of that after a slash, so
 * `--exclude-dir sub` passes over `d/sub` and `./sub` but not `sub/` (grep
 * 3.11). The operand a bare `grep -r` implies has none. Mirrors Python's
 * `_tested_names`.
 */
function testedNames(path: string, typed: boolean): string[] {
  if (!typed) {
    const trimmed = path.endsWith('/') ? path.slice(0, -1) : path
    return [trimmed.slice(trimmed.lastIndexOf('/') + 1)]
  }
  if (path === '') return []
  const names = [path]
  for (let at = 1; at < path.length; at++) {
    if (path[at - 1] === '/' && path[at] !== '/') names.push(path.slice(at))
  }
  return names
}

function namedBy(names: readonly string[], glob: string): boolean {
  return names.some((name) => fnmatch(name, glob))
}

/**
 * GNU's --include/--exclude gate for one candidate file.
 *
 * Globs match with fnmatch wildcards, case sensitively, what `testedNames`
 * gives. The rules resolve in command-line order: the last matching rule
 * decides, and a file matching none is admitted only when the first rule is
 * an exclude (both pinned against GNU 3.11, where `--include='*.txt'
 * --exclude='*.txt'` skips a .txt file and the reversed order searches it).
 * An operand --include passes over is silently no match, not an error.
 * `typed` says the path is an operand, as typed.
 */
export function fileAdmitted(path: string, filters: WalkFilters, typed = false): boolean {
  const rules = filters.fileGlobs
  const first = rules[0]
  if (first === undefined) return true
  const names = testedNames(path, typed)
  let verdict = !first.admit
  for (const rule of rules) {
    if (namedBy(names, rule.glob)) verdict = rule.admit
  }
  return verdict
}

/**
 * Whether grep opens this directory, as --exclude-dir says: one its walk
 * meets, or one the line names (`typed`), walked or not.
 */
export function dirAdmitted(path: string, filters: WalkFilters, typed = false): boolean {
  if (filters.excludeDir.length === 0) return true
  const names = testedNames(path, typed)
  return !filters.excludeDir.some((glob) => namedBy(names, glob))
}

/**
 * A walked file's test against its mount's `exclude`: whether the patterns
 * the mount names for the command running match the file's name. A root's
 * patterns are looked up the first time a file under it is tested and kept
 * for the command, as read-ahead keeps the walk limit it first finds for a
 * folder, so a walk pays a lookup a mount rather than a file. Null when the
 * mounts carry no `exclude`. Mirrors Python's `excluded_by`.
 */
export function excludedBy(
  mounts: MountView | null | undefined,
): ((path: string) => boolean) | null {
  if (mounts?.exclude === undefined) return null
  const known = new Map<string, readonly string[]>()
  return (path) => {
    const root = mounts.rootOf(path)
    let globs = known.get(root)
    if (globs === undefined) {
      globs = mounts.exclude?.(path) ?? []
      known.set(root, globs)
    }
    return globs.length > 0 && nameMatches(path, globs)
  }
}
