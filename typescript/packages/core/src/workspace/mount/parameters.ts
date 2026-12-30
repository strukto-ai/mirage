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

import type { PathSpec } from '../../types.ts'
import type { OpKwargs } from '../../view/types.ts'
import type { Handed } from '../../vfs/types.ts'
import { compareCodePoints } from '../../utils/sort.ts'

/**
 * One way to answer an op on a mount: the scope keyed below the mount, the
 * op's positional arguments and its keywords.
 */
export type OpCall = (scope: PathSpec, args: readonly unknown[], kwargs: OpKwargs) => unknown

/** What rides beside the path: the handed stats, and a walk's `limit`. */
export function handedOf(kw: OpKwargs): Handed | undefined {
  const handed = kw.handed as Handed | undefined
  return typeof kw.limit === 'number' ? { ...handed, limit: kw.limit } : handed
}

/**
 * Refuse a keyword the function `name` does not take: the TypeError a direct
 * call raises in Python, never silently dropped. The mount hands every
 * function its `index` and a caller may name the `filetype`; a built-in takes
 * the keywords its Python signature names, and a custom function none, a
 * TypeScript function having no keyword parameters. Mirrors Python's `taken_keywords`.
 */
export function takenKeywords(name: string, kwargs: OpKwargs): void {
  const keywords: Readonly<Record<string, readonly string[]>> = {
    readdir: ['limit'],
    read_tree: ['limit'],
    walk_tree: ['limit'],
    read: ['offset', 'size', 'version'],
    write: ['atomic'],
    mkdir: ['parents'],
    truncate: ['no_create'],
    search_files: ['inline_bytes', 'search_budget'],
    files_containing: ['whole_word', 'ignore_case'],
    lines_containing: ['ignore_case'],
    before_full_walk: ['files'],
    setattr: ['mode', 'uid', 'gid', 'atime', 'mtime'],
  }
  const known = Object.hasOwn(keywords, name) ? (keywords[name] ?? []) : []
  const [first] = Object.keys(kwargs)
    .filter(
      (key) =>
        key !== 'index' && key !== 'filetype' && !known.includes(key) && kwargs[key] !== undefined,
    )
    .sort(compareCodePoints)
  if (first !== undefined) {
    throw new TypeError(`${name}() got an unexpected keyword argument '${first}'`)
  }
}
