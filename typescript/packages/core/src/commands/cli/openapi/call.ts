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
import { FlagView } from '../../spec/flag_view.ts'
import { flagObject, jsonObject } from '../operand.ts'
import type { FlagInput } from '../types.ts'

const ENCODER = new TextEncoder()

/** Charsets whose text a single 0x0a byte ends. */
const UTF8_CHARSETS: ReadonlySet<string> = new Set(['utf-8', 'utf8', 'us-ascii', 'ascii'])

/** Where an answer printed as it came, not being UTF-8, is reported; silent until a host sets `debug`. */
export const logger: { debug?: (message: string) => void } = {}

/**
 * Whether an answer is UTF-8 text, which ends with a newline: its content
 * type, if any, says text (`text/*`, JSON, XML) and names no charset but
 * UTF-8 or ASCII anywhere, so a decoy parameter cannot hide another, and its
 * bytes read as UTF-8 with no NUL, which UTF-16 and UTF-32 text of ASCII
 * characters carries whatever its header says. Other bytes, a file the API returns
 * or text in another encoding, print as they came.
 */
function isText(contentType: string, body: Uint8Array): boolean {
  const base = contentType.replace(/;.*$/s, '').trim().toLowerCase()
  const textual =
    base.startsWith('text/') || ['/json', '+json', '/xml', '+xml'].some((end) => base.endsWith(end))
  if (base !== '' && !textual) return false
  const charsets = [...contentType.matchAll(/charset\s*=\s*"?([^";\s]*)/gi)]
  if (charsets.some((found) => !UTF8_CHARSETS.has(String(found[1]).toLowerCase()))) return false
  if (body.includes(0)) return false
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(body)
    return true
  } catch (error) {
    logger.debug?.(`the answer is not UTF-8; printed as it came: ${String(error)}`)
    return false
  }
}

function refuse(message: string, code: number): CommandOutput {
  return [null, new IOResult({ exitCode: code, stderr: ENCODER.encode(`${message}\n`) })]
}

/**
 * Call one operation with the JSON object given as its operand, or the
 * object its options describe.
 *
 * @param operation the operation.
 * @param inputs the leaf's options; null when it takes one JSON object.
 * @param accessor the install's API.
 * @param _paths unused; an operation takes no path.
 * @param texts at most one JSON object; none with options.
 * @param ctx the command context; its signal abandons the call.
 */
export async function callOperation(
  operation: OpenAPIOperation,
  inputs: readonly FlagInput[] | null,
  accessor: OpenAPIAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  let request
  try {
    const args =
      inputs === null
        ? jsonObject(texts)
        : flagObject(inputs, new FlagView(ctx.flags, ctx.spec), texts)
    request = requestOf(operation, args)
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
    return refuse(`${operation.name}: request failed: ${String(error)}`, 1)
  }
  if (body.length > 0 && body[body.length - 1] !== 0x0a && isText(contentType, body)) {
    const ended = new Uint8Array(body.length + 1)
    ended.set(body)
    ended[body.length] = 0x0a
    body = ended
  }
  return [body, new IOResult()]
}
