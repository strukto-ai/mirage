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

import type { HfHubAccessor } from '../../accessor/hf_hub.ts'
import { stripSlash } from '../../utils/slash.ts'
import { HfHubError, apiUrl, hubPost, revSegment } from './client.ts'
import { pageParams, truncated, walkPages } from './paginate.ts'
import { collect, type TreeEntry } from './tree_entry.ts'

/**
 * The tree endpoint for a revision and the mount's key prefix: the mount's
 * own revision unless one is given. A refill passes the commit its head
 * resolved to, so the rows it stores are the ones that version names.
 */
export function treeUrl(accessor: HfHubAccessor, revision?: string): string {
  let suffix = `/tree/${revSegment(revision ?? accessor.revision)}`
  // The prefix is normalized with a trailing slash, which the tree endpoint
  // reads as a path segment of its own.
  const stem = stripSlash(accessor.keyPrefix)
  if (stem !== '') suffix += `/${stem}`
  return apiUrl(accessor.endpoint, accessor.repoType, accessor.repoId, suffix)
}

/**
 * The paths-info endpoint for the mount's revision.
 *
 * Unlike the tree endpoint the key prefix does not ride the route: the segment
 * after `paths-info` is the whole revision, so the prefix goes into each
 * requested path instead.
 */
export function pathsInfoUrl(accessor: HfHubAccessor): string {
  return apiUrl(
    accessor.endpoint,
    accessor.repoType,
    accessor.repoId,
    `/paths-info/${revSegment(accessor.revision)}`,
  )
}

/**
 * The listing row for one mount-relative path, in one request.
 *
 * The row is folded by `collect`, the same as a tree page, so it keys and
 * carries the same oid a whole-tree walk would. Only a row naming exactly the
 * asked path counts: an answer about some other path is not an answer about
 * this one, and must not read as its absence.
 */
export async function fetchPath(
  accessor: HfHubAccessor,
  rel: string,
): Promise<Map<string, TreeEntry>> {
  const asked = accessor.repoPath(rel)
  const answer = await hubPost(accessor.account, pathsInfoUrl(accessor), {
    paths: [asked],
    expand: accessor.expandCommits === true,
  })
  // Only an empty list says the path is missing; an answer of any other shape
  // is one the client cannot read, not an absence.
  if (!Array.isArray(answer)) {
    throw new HfHubError(`paths-info answered no list for ${asked}`, 0, 'InvalidResponse')
  }
  const rows: unknown[] = answer
  const matching = rows.filter(
    (row) =>
      typeof row === 'object' && row !== null && (row as Record<string, unknown>).path === asked,
  )
  if (rows.length > 0 && matching.length === 0) {
    throw new HfHubError(`paths-info answered no row for ${asked}`, 0, 'PathMismatch')
  }
  const into = new Map<string, TreeEntry>()
  collect(matching, accessor.keyPrefix, into)
  return into
}

/**
 * Every path under the mount's subtree, in one paged walk.
 *
 * `recursive=true` returns the whole subtree. Size, oid and the LFS and Xet
 * hashes all ride the bare row, so the only thing `expand=true` adds is the
 * commit that last touched each path -- a Hub file's only mtime -- and it
 * costs a twentyfold drop in page size (1000 rows to 50, with any explicit
 * limit above 100 refused).
 *
 * Which one is used is the mount's call, and its default is neither: ask for
 * one expanded page, and if the whole repository fit in it, that page is the
 * answer and the mtimes came free. Only a repository too big for one page
 * falls back to the bare walk, and pays one wasted request for the attempt.
 */
export async function fetchRepoTree(
  accessor: HfHubAccessor,
  revision?: string,
): Promise<Map<string, TreeEntry>> {
  const url = treeUrl(accessor, revision)
  const expand = accessor.expandCommits
  let result = new Map<string, TreeEntry>()
  if (expand !== false) {
    // One page, and no cursor followed: whether a second page exists is
    // exactly the question being asked.
    const left = await walkPages(accessor, url, pageParams(true), result, 1)
    if (left === '') return result
    if (expand === true) {
      if ((await walkPages(accessor, left, undefined, result)) !== '') {
        throw truncated(accessor.repoId)
      }
      return result
    }
    // Too big to expand. The bare walk restarts from the first page rather
    // than continuing from this cursor, because the cursor belongs to the
    // expanded query and its rows carry a different page size.
    result = new Map<string, TreeEntry>()
  }
  if ((await walkPages(accessor, url, pageParams(false), result)) !== '') {
    throw truncated(accessor.repoId)
  }
  return result
}
