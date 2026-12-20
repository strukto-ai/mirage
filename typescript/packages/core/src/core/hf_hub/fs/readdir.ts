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

import { enoent, enotdir } from '../../../errors/fs.ts'
import type { TreeEntry } from '../tree_entry.ts'
import { rowOf } from './stat.ts'
import { treeListing } from '../../hierarchy/fs/readdir.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import { FileStat, FileType, type DirListing, type PathSpec } from '../../../types.ts'
import { stripSlash } from '../../../utils/slash.ts'
import type { HfHubAccessor } from '../../../accessor/hf_hub.ts'
import { refusalsDenied } from '../lookup.ts'
import { headCommit, mountVersion } from '../repo.ts'
import { fetchRepoTree } from '../tree.ts'

/**
 * A folder's listing, with every folder below it as seeds.
 *
 * One paged walk answers the whole repository, at the commit the revision's
 * head names: the head first, and the tree walked at that commit, so the
 * version the listing carries is the one its rows are at, never a later one a
 * commit landing between the two requests would give. A Hub that names no
 * head walks the branch and versions nothing. Mirrors Python's `readdir`.
 */
export async function readdir(accessor: HfHubAccessor, pathSpec: PathSpec): Promise<DirListing> {
  const rel = stripSlash((pathSpec.pattern === null ? pathSpec : pathSpec.dir).mountPath)
  const [head, tree] = await refusalsDenied(pathSpec, async () => {
    const found = (await headCommit(accessor)) || null
    return [found, await fetchRepoTree(accessor, found ?? undefined)] as const
  })
  const listing = treeListing(treeRows(tree), rel, mountVersion(head, accessor.keyPrefix))
  if (listing !== null) return listing
  const parts = rel.split('/')
  for (let depth = parts.length; depth > 0; depth--) {
    const found = tree.get(parts.slice(0, depth).join('/'))
    if (found !== undefined && found.type !== 'directory') throw enotdir(pathSpec.virtual)
  }
  throw enoent(pathSpec.virtual)
}

/**
 * Each folder's rows, keyed by its mount-relative path ('' the root).
 *
 * The mount root always has a listing, even when the tree is empty, so an
 * empty repository lists as empty rather than missing. A tree row names its
 * parent folders implicitly, and a page boundary can deliver a child before
 * its parent's own row, so every folder above a path gets a listing and a row
 * in its parent; the folder's own row, when the tree has one, takes that
 * place. Mirrors Python's `tree_rows`.
 */
export function treeRows(tree: ReadonlyMap<string, TreeEntry>): Map<string, FileStat[]> {
  const folders = new Map<string, Map<string, FileStat>>([['', new Map()]])
  const rowsAt = (folder: string): Map<string, FileStat> => {
    let rows = folders.get(folder)
    if (rows === undefined) {
      rows = new Map()
      folders.set(folder, rows)
    }
    return rows
  }
  for (const [path, entry] of tree) {
    const cut = path.lastIndexOf('/')
    let parent = cut === -1 ? '' : path.slice(0, cut)
    const name = path.slice(cut + 1)
    rowsAt(parent).set(name, rowOf(entry, name))
    if (entry.type === 'directory') rowsAt(path)
    while (parent !== '') {
      const up = parent.lastIndexOf('/')
      const above = up === -1 ? '' : parent.slice(0, up)
      const folder = parent.slice(up + 1)
      const rows = rowsAt(above)
      if (!rows.has(folder))
        rows.set(folder, new FileStat({ name: folder, type: FileType.DIRECTORY }))
      parent = above
    }
  }
  return new Map(
    [...folders].map(([folder, rows]) => [
      folder,
      [...rows.values()].sort((a, b) => compareCodePoints(a.name, b.name)),
    ]),
  )
}
