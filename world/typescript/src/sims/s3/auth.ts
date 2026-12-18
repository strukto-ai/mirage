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

import { all } from '../../engine/index.ts'
import type { Ctx } from '../../engine/index.ts'

interface Statement {
  effect: string
  action: string
  resource: string
}

function accessKeyId({ headers, query }: Ctx): string | undefined {
  const authorization = headers.authorization
  const header = Array.isArray(authorization) ? authorization[0] : authorization
  if (header !== undefined) {
    if (/^AWS4-\S+\s+/i.test(header)) return /\bCredential=([^/,\s]+)/i.exec(header)?.[1]
    const key = /^AWS\s+([^:\s]+):/i.exec(header)?.[1]
    if (key !== undefined) return key
  }
  return query.get('X-Amz-Credential')?.split('/')[0] ?? query.get('AWSAccessKeyId') ?? undefined
}

function wildcardMatches(pattern: string, value: string, ignoreCase: boolean): boolean {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp('^' + source + '$', ignoreCase ? 'isu' : 'su').test(value)
}

export function isAllowed(ctx: Ctx, action: string, resource: string): boolean {
  const key = accessKeyId(ctx)
  if (key === undefined) return true
  const statements = all<Statement>(
    ctx.sql,
    'SELECT effect, action, resource FROM S3Policy WHERE tenant = ? AND accessKeyId = ?',
    ctx.tenant,
    key,
  )
  if (statements.length === 0) return true
  let allowed = false
  for (const statement of statements) {
    if (!wildcardMatches(statement.action, action, true)) continue
    if (!wildcardMatches(statement.resource, resource, false)) continue
    if (statement.effect === 'Deny') return false
    if (statement.effect === 'Allow') allowed = true
  }
  return allowed
}
