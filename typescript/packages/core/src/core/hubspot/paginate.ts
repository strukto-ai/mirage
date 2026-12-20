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

import type { HubSpotAccessor } from '../../accessor/hubspot.ts'
import { ApiError } from '../api/errors.ts'
import { cursorItems, cursorPages, type PageShape } from '../api/paginate.ts'
import { hubspotCall, listAssociations, type Row } from './client.ts'
import { PAGE_SIZE } from './constants.ts'

/** Where the next page of an answer starts, undefined on the last one. */
export function nextCursor(answer: Readonly<Record<string, unknown>>): string | undefined {
  return (answer.paging as { next?: { after?: string } } | undefined)?.next?.after
}

function resultsCursor(answer: Readonly<Record<string, unknown>>): string | null {
  if (!Array.isArray(answer.results)) throw new ApiError('HubSpot page has no results array')
  return nextCursor(answer) ?? null
}

const RESULTS: PageShape = { itemsKey: 'results', nextCursor: resultsCursor }

/** Every user who can own a record. */
export function listOwners(accessor: HubSpotAccessor): Promise<Row[]> {
  return cursorItems(
    (after) => {
      const params: Record<string, string> = { limit: String(PAGE_SIZE) }
      if (after !== null) params.after = after
      return hubspotCall(accessor, 'GET', '/crm/v3/owners', { params })
    },
    undefined,
    RESULTS,
  ) as Promise<Row[]>
}

/** Linked record IDs as inputs for a batch read. */
export async function associationIds(
  accessor: HubSpotAccessor,
  kind: string,
  record: string,
  toKind: string,
): Promise<Row[]> {
  const pages = cursorPages(
    (after) => listAssociations(accessor, kind, record, toKind, PAGE_SIZE, after ?? undefined),
    RESULTS,
  )
  const ids: Row[] = []
  for await (const rows of pages) {
    for (const row of rows as Row[]) ids.push({ id: String(row.toObjectId as string | number) })
  }
  return ids
}
