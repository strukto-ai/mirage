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

import type { HfHubClient } from './client.ts'
import { hubGetResponse } from './transport.ts'
import { MAX_TREE_PAGES, TREE_PAGE_SIZE, TREE_PAGE_SIZE_EXPANDED } from './constants.ts'
import { collect, type TreeEntry } from './tree_entry.ts'
import { HfHubError } from './errors.ts'

// `Link: <url>; rel="next"`, which is how the tree endpoint hands back its
// cursor. Bounded repetition on the URL body so a pathological header cannot
// backtrack quadratically.
const NEXT_LINK = /<([^>]{1,4096})>\s*;\s*rel="next"/

// The one refusal that means "nothing to list": the mount's key_prefix names
// no folder. Every other refusal (401 for a bad token or an unknown repo, 403
// for a gated one, 404 for a missing repo or revision) is an error, because
// this listing is seeded as the mount's whole index and an empty one would
// read every file as deleted.
const MISSING_SUBTREE = 'EntryNotFound'

/**
 * The next page's URL, read out of the Link header.
 *
 * The Hub pages the tree with an opaque cursor rather than a page number, so
 * the only way to ask for page two is to follow the URL it handed back.
 */
export function nextCursor(headers: Record<string, string>): string {
  const link = headers.link ?? ''
  const match = link === '' ? null : NEXT_LINK.exec(link)
  return match === null ? '' : (match[1] ?? '')
}

/** Query for one tree page. */
export function pageParams(expand: boolean): Record<string, string> {
  return {
    recursive: 'true',
    expand: expand ? 'true' : 'false',
    limit: String(expand ? TREE_PAGE_SIZE_EXPANDED : TREE_PAGE_SIZE),
  }
}

/**
 * The refusal for a listing the page ceiling cut short.
 *
 * Thrown rather than returned because this listing is not a cache in front
 * of the Hub, it is seeded as the mount's whole index: a partial one reads
 * as a complete one, so every file past the ceiling becomes a confident
 * false absence and `hf download` silently omits it. An error the caller
 * can see is the lesser failure.
 */
export function truncated(repoId: string): HfHubError {
  return new HfHubError(`hf: ${repoId}: listing exceeds ${String(MAX_TREE_PAGES)} pages`, 0)
}

/**
 * Follow the cursor from one page to the last, folding as it goes. Returns the
 * cursor left unfollowed when `limit` ran out, '' when the walk reached the end.
 */
export async function walkPages(
  client: HfHubClient,
  url: string,
  params: Record<string, string> | undefined,
  into: Map<string, TreeEntry>,
  limit: number = MAX_TREE_PAGES,
): Promise<string> {
  let target = url
  let query = params
  for (let page = 0; page < limit; page += 1) {
    let response
    try {
      response = await hubGetResponse(client.account, target, query)
    } catch (err) {
      // Only a request carrying first-page params can learn that the subtree
      // is missing; a cursor page failing means the listing broke part way,
      // and keeping what came before would pass a partial tree off as whole.
      if (
        query !== undefined &&
        err instanceof HfHubError &&
        err.status === 404 &&
        err.errorCode === MISSING_SUBTREE
      ) {
        return ''
      }
      throw err
    }
    if (!Array.isArray(response.data)) {
      throw new HfHubError('tree endpoint did not return a list', 0, 'InvalidResponse')
    }
    collect(response.data, client.keyPrefix, into)
    target = nextCursor(response.headers)
    if (target === '') return ''
    // The cursor URL carries the whole query already; sending the first
    // page's params alongside it duplicates them.
    query = undefined
  }
  return target
}
