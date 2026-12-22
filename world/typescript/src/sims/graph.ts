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

import type { Ctx, Handler, JsonValue, Reply } from '../engine/index.ts'

export type Json = Record<string, JsonValue>

// A query option the sim does not read, refused as Graph refuses a bad one
// rather than answered as if it were not there.
export class QueryError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

export function badRequest(err: QueryError): Reply {
  return { status: 400, body: { error: { code: err.code, message: err.message } } }
}

export function guarded(handler: Handler): Handler {
  return async (ctx) => {
    try {
      return await handler(ctx)
    } catch (err: unknown) {
      if (err instanceof QueryError) return badRequest(err)
      throw err
    }
  }
}

// `$select=a,b`: the fields an item keeps beyond the ones Graph always sends,
// null for every field.
export function selected(raw: string | null): string[] | null {
  if (raw === null || raw.trim() === '') return null
  return raw
    .split(',')
    .map((f) => f.trim())
    .filter((f) => f !== '')
}

export function count(raw: string, option: string, least: number): number {
  const n = Number(raw)
  if (!Number.isInteger(n) || n < least) {
    throw new QueryError('BadRequest', `Invalid ${option} value '${raw}'.`)
  }
  return n
}

export function skipped(raw: string | null): number {
  return raw === null ? 0 : count(raw, '$skip', 0)
}

// The link to the page that starts at item `skip`, under the run's path so a
// client that follows it stays in the run.
export function nextLink(ctx: Ctx, skip: number): string {
  const next = new URL(ctx.url.href)
  next.pathname = `${ctx.runPrefix}${ctx.url.pathname}`
  next.searchParams.set('$skip', String(skip))
  return next.toString()
}

export function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}
