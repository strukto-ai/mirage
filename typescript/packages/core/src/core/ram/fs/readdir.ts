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

import { RAMDirs, RAMFiles, type RAMStore } from '../../../vfs/ram/store.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import type { RAMAccessor } from '../../../accessor/ram.ts'
import { FileStat, FileType, type PathSpec } from '../../../types.ts'
import { keyStat } from './stat.ts'
import { readdirError } from '../../../errors/fs.ts'
import { gnuBasename, norm } from '../../../utils/path.ts'
import { compareCodePoints } from '../../../utils/sort.ts'

function* keysUnder(store: RAMStore, prefix: string): IterableIterator<string> {
  for (const table of [store.files, store.dirs]) {
    if (table instanceof RAMDirs || table instanceof RAMFiles) {
      yield* table.index.under(table.keys(), prefix)
    } else {
      for (const key of table instanceof Set ? table : table.keys())
        if (key.startsWith(prefix)) yield key
    }
  }
}

/** The keys of a directory's children, sorted. Mirrors Python's `child_keys`. */
export async function childKeys(accessor: RAMAccessor, path: PathSpec): Promise<string[]> {
  // A pattern spec addresses the directory whose entries the glob filters,
  // and the rest of this function works in mount-relative space, so the
  // directory has to be read off `dir` rather than off the virtual
  // `directory` string (python spells it the same way).
  const target = path.pattern !== null ? path.dir : path
  const p = norm(target.mountPath)
  if (!accessor.store.dirs.has(p)) {
    throw await readdirError(
      path,
      p,
      (k) => accessor.store.files.has(k),
      (k) => accessor.store.dirs.has(k),
    )
  }
  const dirPrefix = p === '/' ? '/' : `${p}/`
  const seen = new Set<string>()
  for (const key of keysUnder(accessor.store, dirPrefix)) {
    const slash = key.indexOf('/', dirPrefix.length)
    if (key.length > dirPrefix.length && slash !== dirPrefix.length) {
      seen.add(slash === -1 ? key : key.slice(0, slash))
    }
  }
  return [...seen].sort(compareCodePoints)
}

export async function readdir(accessor: RAMAccessor, path: PathSpec): Promise<FileStat[]> {
  // A key restored without its folder still lists the folder.
  return (await childKeys(accessor, path)).map(
    (key) =>
      keyStat(accessor.store, key) ??
      new FileStat({ name: gnuBasename(key), type: FileType.DIRECTORY }),
  )
}

/**
 * Every key under a directory, each as `stat` answers it; null when `path` is
 * no directory, or when a key's parent is none (a file restored without its
 * folder), so the walk's readdir and stat report what is there. Mirrors
 * Python's `read_tree`.
 */
export function readTree(
  accessor: RAMAccessor,
  path: PathSpec,
  limit?: number,
): Promise<Map<string, FileStat> | null> {
  const store = accessor.store
  const p = norm(path.mountPath)
  if (!store.dirs.has(p)) return Promise.resolve(null)
  const base = rstripSlash(p) + '/'
  const found = new Map<string, FileStat>()
  for (const key of keysUnder(store, base)) {
    if (key === p) continue
    if (
      (limit !== undefined && found.size >= limit) ||
      !store.dirs.has(key.slice(0, key.lastIndexOf('/')) || '/')
    )
      return Promise.resolve(null)
    const entry = keyStat(store, key)
    if (entry !== null) found.set(key.slice(base.length), entry)
  }
  return Promise.resolve(found)
}
