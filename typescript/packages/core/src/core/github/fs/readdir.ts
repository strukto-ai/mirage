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

import type { TreeEntry } from '../tree_entry.ts'
import { rowOf } from './stat.ts'
import { treeListing } from '../../hierarchy/fs/readdir.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import { ensureRef } from '../repo.ts'
import type { GitHubAccessor } from '../../../accessor/github.ts'
import { enoent, enotdir } from '../../../errors/fs.ts'
import { DirListing, FileType, type FileStat, type PathSpec } from '../../../types.ts'
import { stripSlash } from '../../../utils/slash.ts'
import { GitHubApiError } from '../client.ts'
import { DEFER_STATUSES } from '../constants.ts'
import { fetchDirTree, fetchHead, refreshTree } from '../tree.ts'

/**
 * A folder's listing, with every folder below it as seeds.
 *
 * One recursive tree answers the whole repository at the head it names, so
 * the listing carries that head as its version. A tree GitHub truncated names
 * only some paths; the folder is then read from its own tree, asked by its
 * path at the ref so it is as current as the request (a sha from an older
 * parent listing is not), and once a mount has seen its tree truncated it asks
 * no recursive tree again. GitHub answers a repository the token can no longer
 * read as it answers a missing path, so a folder is missing only while the ref
 * itself still resolves.
 *
 * Mirrors Python's `readdir`.
 *
 * Throws:
 *   NotADirectoryError: a file is at the path.
 *   FileNotFoundError: nothing is.
 */
export async function readdir(
  accessor: GitHubAccessor,
  path: PathSpec,
  entry?: FileStat | null,
): Promise<DirListing> {
  const rel = stripSlash((path.pattern !== null ? path.dir : path).mountPath)
  if (!accessor.truncated) {
    const fetched = await refreshTree(accessor)
    if (fetched !== null) {
      const listing = treeListing(treeRows(fetched.tree), rel, fetched.version)
      if (listing !== null) return listing
      if (Object.hasOwn(fetched.tree, rel)) throw enotdir(path.virtual)
      throw enoent(path.virtual)
    }
  }
  if (rel !== '' && (entry === undefined || entry === null)) throw enoent(path.virtual)
  if (entry != null && entry.type !== FileType.DIRECTORY) throw enotdir(path.virtual)
  const ref = await ensureRef(accessor)
  const expression = rel === '' ? ref : `${ref}:${rel}`
  let rows: Awaited<ReturnType<typeof fetchDirTree>>
  try {
    rows = await fetchDirTree(accessor.account.transport, accessor.owner, accessor.repo, expression)
  } catch (err) {
    if (rel === '' || !(err instanceof GitHubApiError) || !DEFER_STATUSES.has(err.status)) throw err
    await fetchHead(accessor.account.transport, accessor.owner, accessor.repo, ref)
    throw enoent(path.virtual)
  }
  return new DirListing({ entries: rows.map((row) => rowOf(row, row.path)) })
}

/**
 * Every entry under a directory of the repository, each as its row, from one
 * recursive tree. Null when GitHub truncates that tree, which then names only
 * some paths, or when `path` is no directory in it, so the walk's readdir and
 * stat report what is there. Mirrors `read_tree` in `mirage/core/github/fs/readdir.py`.
 */
export async function readTree(
  accessor: GitHubAccessor,
  path: PathSpec,
): Promise<Map<string, FileStat> | null> {
  if (accessor.truncated) return null
  const fetched = await refreshTree(accessor)
  if (fetched === null) return null
  const base = stripSlash(path.mountPath)
  if (base !== '' && fetched.tree[base]?.type !== 'tree') return null
  const lead = base === '' ? '' : `${base}/`
  const found = new Map<string, FileStat>()
  for (const [key, entry] of Object.entries(fetched.tree)) {
    if (key === base || !key.startsWith(lead)) continue
    found.set(key.slice(lead.length), rowOf(entry, key.slice(key.lastIndexOf('/') + 1)))
  }
  return found
}

/**
 * Each folder's rows, keyed by its repo-relative path ('' the root). The
 * repository root always has a listing, even when the tree is empty, so an
 * empty repository lists as empty rather than missing.
 *
 * Mirrors Python's `tree_rows`.
 */
export function treeRows(tree: Record<string, TreeEntry>): Map<string, FileStat[]> {
  const folders = new Map<string, FileStat[]>([['', []]])
  for (const [path, entry] of Object.entries(tree)) {
    if (entry.type === 'tree' && !folders.has(path)) folders.set(path, [])
    const cut = path.lastIndexOf('/')
    const parent = cut < 0 ? '' : path.slice(0, cut)
    const rows = folders.get(parent) ?? []
    rows.push(rowOf(entry, path.slice(cut + 1)))
    folders.set(parent, rows)
  }
  for (const rows of folders.values()) rows.sort((a, b) => compareCodePoints(a.name, b.name))
  return folders
}
