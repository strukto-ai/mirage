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

import type { OpenAPIAccessor } from '../../../accessor/openapi.ts'
import { OpenAPIHTTPError } from '../../../core/openapi/errors.ts'
import { requestOf } from '../../../core/openapi/request.ts'
import type { OpenAPIOperation } from '../../../core/openapi/types.ts'
import { IOResult, type CommandOutput } from '../../../io/types.ts'
import type { PathSpec } from '../../../types.ts'
import type { Context } from '../../config.ts'
import { jsonObject } from '../operand.ts'

const ENCODER = new TextEncoder()

/**
 * Whether an answer is text, which ends with a newline: its content type says
 * so (`text/*`, JSON, XML), or, without one, it reads as UTF-8; other bytes, a
 * file the API returns, print as they came.
 */
function isText(contentType: string, body: Uint8Array): boolean {
  const base = (contentType.split(';')[0] ?? '').trim().toLowerCase()
  if (base !== '') {
    return (
      base.startsWith('text/') ||
      ['/json', '+json', '/xml', '+xml'].some((end) => base.endsWith(end))
    )
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body)
    return true
  } catch {
    return false
  }
}

function refuse(message: string, code: number): CommandOutput {
  return [null, new IOResult({ exitCode: code, stderr: ENCODER.encode(`${message}\n`) })]
}

/**
 * Call one operation with the JSON object given as its operand.
 *
 * @param operation the operation.
 * @param accessor the install's API.
 * @param _paths unused; an operation takes no path.
 * @param texts at most one JSON object.
 * @param ctx the command context; its signal abandons the call.
 */
export async function callOperation(
  operation: OpenAPIOperation,
  accessor: OpenAPIAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  let request
  try {
    request = requestOf(operation, jsonObject(texts))
  } catch (error) {
    return refuse(`${operation.name}: ${(error as Error).message}`, 2)
  }
  let body: Uint8Array
  let contentType: string
  try {
    ;[body, contentType] = await accessor.send(operation, request, ctx.signal)
  } catch (error) {
    if (ctx.signal?.aborted === true) throw error
    if (error instanceof OpenAPIHTTPError) return refuse(`${operation.name}: ${error.message}`, 1)
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    return refuse(`${operation.name}: request failed: ${reason}`, 1)
  }
  if (body.length > 0 && body[body.length - 1] !== 0x0a && isText(contentType, body)) {
    const ended = new Uint8Array(body.length + 1)
    ended.set(body)
    ended[body.length] = 0x0a
    body = ended
  }
  return [body, new IOResult()]
}
