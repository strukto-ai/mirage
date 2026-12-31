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

// Relation behavior adapted from schpet/linear-cli v3.1.0,
// 02571d34be662e5487204841fb80bf23ed79b4f0, ISC.
// Copyright (c) Peter Schilling and contributors.
// See licenses/third_party/schpet-linear-cli.txt for the permission notice.

import { isRecord } from '../../utils/records.ts'
import { LinearApiError } from './errors.ts'
import type { HttpLinearTransport } from './graphql.ts'

/** Return a fresh cursor or null at the end of a connection. */
export function nextCursor(info: unknown, seen: Set<string>, subject: string): string | null {
  if (!isRecord(info) || typeof info.hasNextPage !== 'boolean')
    throw new LinearApiError(`unexpected ${subject} page info`)
  if (!info.hasNextPage) return null
  const cursor = info.endCursor
  if (typeof cursor !== 'string' || cursor === '' || seen.has(cursor))
    throw new LinearApiError(`${subject} pagination did not advance`)
  seen.add(cursor)
  return cursor
}

export async function* connectionPages(
  transport: HttpLinearTransport,
  query: string,
  variables: Record<string, unknown>,
  path: readonly string[],
  limit?: number,
): AsyncGenerator<Record<string, unknown>[]> {
  const merged: Record<string, unknown> = { ...variables, after: null }
  const seen = new Set<string>()
  let remaining = limit
  while (remaining === undefined || remaining > 0) {
    merged.first = remaining === undefined ? 50 : Math.min(50, remaining)
    let cursor: unknown = await transport.graphql(query, merged)
    for (const key of path) {
      if (!isRecord(cursor)) break
      cursor = cursor[key]
    }
    if (!isRecord(cursor) || !Array.isArray(cursor.nodes) || !cursor.nodes.every(isRecord)) {
      throw new LinearApiError(`unexpected GraphQL shape at ${path.join('.')}`)
    }
    let page = cursor.nodes
    if (remaining !== undefined) {
      if (page.length > remaining) page = page.slice(0, remaining)
      remaining -= page.length
    }
    yield page
    if (remaining === 0) return
    const after = nextCursor(cursor.pageInfo, seen, 'connection')
    if (after === null) return
    merged.after = after
  }
}

export async function paginateConnection(
  transport: HttpLinearTransport,
  query: string,
  variables: Record<string, unknown>,
  path: readonly string[],
  limit?: number,
): Promise<Record<string, unknown>[]> {
  const nodes: Record<string, unknown>[] = []
  for await (const page of connectionPages(transport, query, variables, path, limit)) {
    for (const node of page) nodes.push(node)
  }
  return nodes
}
