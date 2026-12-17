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

import { create, first, one, remove, route, select, transaction, update } from '../engine/index.ts'
import type { Ctx, Cell, JsonValue, Reply, Route } from '../engine/index.ts'

export type Fields = Record<string, JsonValue>
type Values = Record<string, Cell>
type ErrorReply = (status: number, message: string, code?: string) => Reply

class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

export function fail(status: number, message: string, code?: string): never {
  throw new ApiError(status, message, code)
}

export function api(error: ErrorReply) {
  return (method: string, path: string, handler: (ctx: Ctx) => Reply): Route => {
    const write = method !== 'GET'
    return route(
      method,
      path,
      (ctx) => {
        try {
          return write ? transaction(ctx.sql, () => handler(ctx)) : handler(ctx)
        } catch (e) {
          if (e instanceof ApiError) return error(e.status, e.message, e.code)
          throw e
        }
      },
      { write },
    )
  }
}

export function fields(value: JsonValue | undefined): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    fail(400, 'Expected a JSON object')
  return value
}

export function body(ctx: Ctx): Fields {
  try {
    return fields(ctx.json())
  } catch (e) {
    if (e instanceof SyntaxError) fail(400, 'Invalid JSON')
    throw e
  }
}

export function text(value: JsonValue | undefined, field: string): string {
  if (typeof value !== 'string' || !value.trim()) fail(400, `${field} is required`)
  return value
}

export function integer(
  value: JsonValue | undefined,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (value == null) return fallback
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < min || n > max)
    fail(400, 'Invalid integer parameter')
  return n
}

export function url(ctx: Ctx, path: string): string {
  return ctx.url.origin + ctx.runPrefix + path
}

export function byId<T>(ctx: Ctx, table: string, id: string): T | null {
  return first<T>(ctx.sql, table, 'tenant = ? AND id = ?', ctx.tenant, id)
}

export function get<T>(ctx: Ctx, table: string, id: string): T {
  return byId<T>(ctx, table, id) ?? fail(404, 'Resource not found')
}

export function rows<T>(ctx: Ctx, table: string): T[] {
  return select<T>(ctx.sql, table, 'tenant = ? ORDER BY seq, id', ctx.tenant)
}

export function nextId(ctx: Ctx, table: string, format: (n: number) => string = String): string {
  let id: string
  do {
    id = format(ctx.minter.next(table))
  } while (byId(ctx, table, id))
  return id
}

export function add<T>(ctx: Ctx, table: string, values: Values): T {
  const seq = one<{ n: number }>(
    ctx.sql,
    `SELECT COALESCE(MAX(seq), -1) + 1 AS n FROM "${table}" WHERE tenant = ?`,
    ctx.tenant,
  )?.n
  return create<T>(ctx.sql, table, { ...values, tenant: ctx.tenant, seq })
}

export function edit<T>(ctx: Ctx, table: string, id: string, changes: Values): T {
  update(ctx.sql, table, changes, { tenant: ctx.tenant, id })
  return get<T>(ctx, table, id)
}

export function drop(ctx: Ctx, table: string, id: string): Reply {
  if (!remove(ctx.sql, table, { tenant: ctx.tenant, id })) fail(404, 'Resource not found')
  return { status: 204 }
}

export function publicRow({ tenant: _tenant, seq: _seq, ...rest }: Fields): Fields {
  return rest
}
