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

import type { OneNoteAccessor } from '../../accessor/onenote.ts'
import { FileStat, FileType } from '../../types.ts'
import { NAME_MAX_BYTES, byteLength, sanitizeLabel } from '../../utils/sanitize.ts'
import { graphGet, graphGetBytes } from '../msgraph/client.ts'
import { onenoteRoot } from './folders.ts'

export type OneNotePage = Record<string, unknown>

export const PAGE_FIELDS = 'id,title,createdDateTime,lastModifiedDateTime'
export const PAGE_TOP = 100
export const PAGE_ORDER = 'createdDateTime'

const TITLE_MAX = 80
export const PAGE_SUFFIX = '.html'

/**
 * Every page of a section, subpages included, oldest first. Graph answers at
 * most `PAGE_TOP` pages a request and sends no next link once `$top` is set,
 * so the listing asks again with `$skip` until an answer comes back short.
 * Pages are ordered by when they were made, which an edit does not change, so
 * a page edited during the walk keeps its place. Mirrors Python's
 * `list_pages`.
 */
export async function listPages(
  accessor: OneNoteAccessor,
  sectionId: string,
): Promise<OneNotePage[]> {
  const url = `${onenoteRoot(accessor)}/sections/${encodeURIComponent(sectionId)}/pages`
  const pages: OneNotePage[] = []
  for (;;) {
    const payload = await graphGet(accessor.config, url, {
      $select: PAGE_FIELDS,
      $top: PAGE_TOP,
      $skip: pages.length,
      $orderby: PAGE_ORDER,
    })
    const window = Array.isArray(payload.value) ? (payload.value as OneNotePage[]) : []
    pages.push(...window)
    if (window.length < PAGE_TOP) return pages
  }
}

/** A page's content, the HTML OneNote answers for it. */
export async function pageContent(accessor: OneNoteAccessor, pageId: string): Promise<Uint8Array> {
  const url = `${onenoteRoot(accessor)}/pages/${encodeURIComponent(pageId)}/content`
  return graphGetBytes(accessor.config, url)
}

/** Name a page file, its title cut to what the id and suffix leave of NAME_MAX. */
export function pageFilename(title: string, pageId: string): string {
  const fixed = 2 + byteLength(pageId) + PAGE_SUFFIX.length
  const trimmed = sanitizeLabel(title, {
    fallback: 'Untitled_Page',
    maxLen: TITLE_MAX,
    maxBytes: NAME_MAX_BYTES - fixed,
  })
  return `${trimmed}__${pageId}${PAGE_SUFFIX}`
}

/**
 * A section's pages as listed rows, dated when last modified. A page's
 * content is fetched only when it is read, so a row carries no size.
 */
export function pageRows(pages: readonly OneNotePage[]): FileStat[] {
  return pages.map((page) => {
    const pageId = String(page.id)
    const title = page.title
    const modified = page.lastModifiedDateTime
    return new FileStat({
      name: pageFilename(typeof title === 'string' ? title : '', pageId),
      type: FileType.FILE,
      modified: typeof modified === 'string' ? modified : null,
      extra: { page_id: pageId },
    })
  })
}
