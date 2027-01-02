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

import type { OpenAPIClient } from '../../../core/openapi/client.ts'
import { OpenAPIHTTPError } from '../../../core/openapi/errors.ts'
import { bodyKind } from '../../../core/openapi/media.ts'
import { argumentsAt, nextPage, recordsOf } from '../../../core/openapi/paginate.ts'
import { requestOf } from '../../../core/openapi/request.ts'
import { MAX_REPLY } from '../../../core/api/constants.ts'
import type {
  OpenAPIAnswer,
  OpenAPIOperation,
  OpenAPIRequest,
} from '../../../core/openapi/types.ts'
import { compactJsonText } from '../../../core/render/json.ts'
import { IOResult, materialize, type CommandOutput } from '../../../io/types.ts'
import type { JsonValue, PathSpec } from '../../../types.ts'
import type { Context } from '../../types.ts'
import { flagKwargName } from '../../spec/constants.ts'
import { FlagView } from '../../spec/flag_view.ts'
import { flagObject, readOperand } from '../operand.ts'
import type { FlagInput } from '../types.ts'
import { concat, startsWith } from '../../../stdlib/bytes.ts'
import { getLogger } from '../../../utils/log.ts'
import { PAGE_ALL, MAX_PAGES, MAX_PAGES_OPTION } from './constants.ts'
import { encodeText } from '../../../shell/bytes.ts'

/** Charsets whose text a single 0x0a byte ends. */
const UTF8_CHARSETS: ReadonlySet<string> = new Set(['utf-8', 'utf8', 'us-ascii', 'ascii'])

const logger = getLogger('mirage.commands.cli.openapi.call')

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
  return [null, new IOResult({ exitCode: code, stderr: encodeText(`${message}\n`) })]
}

function failed(operation: OpenAPIOperation, error: unknown, ctx: Context): CommandOutput {
  if (ctx.signal?.aborted === true) throw error
  if (error instanceof OpenAPIHTTPError) return refuse(`${operation.name}: ${error.message}`, 1)
  return refuse(`${operation.name}: request failed: ${String(error)}`, 1)
}

/** Each file option's files, read from the workspace, by key. */
async function filesOf(
  inputs: readonly FlagInput[],
  flags: FlagView,
  ctx: Context,
): Promise<Record<string, [string, Uint8Array][]>> {
  const files = Object.create(null) as Record<string, [string, Uint8Array][]>
  for (const flag of inputs) {
    if (flag.kind !== 'file') continue
    for (const path of flags.asPaths(flagKwargName(flag.option))) {
      const data = await readOperand(ctx.vfs ?? undefined, path, flag.option)
      const name = path.virtual.replace(/\/+$/, '').split('/').pop() ?? ''
      ;(files[flag.key] ??= []).push([name, data])
    }
  }
  return files
}

/**
 * Call one operation with the object its options describe; with
 * `--page-all`, every page, each page's JSON on its own line.
 *
 * @param operation the operation.
 * @param inputs the leaf's options.
 * @param paged whether the leaf takes `--page-all`.
 * @param client the install's API.
 * @param _paths unused; an operation takes no path.
 * @param texts positional operands, which it refuses.
 * @param ctx the command context; its signal abandons the call.
 */
export async function callOperation(
  operation: OpenAPIOperation,
  inputs: readonly FlagInput[],
  paged: boolean,
  client: OpenAPIClient,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandOutput> {
  const flags = new FlagView(ctx.flags, ctx.spec)
  let request
  let args: Record<string, JsonValue>
  let limit = 1
  try {
    args = flagObject(inputs, flags, texts)
    const files = await filesOf(inputs, flags, ctx)
    const given = operation.bindings.some((b) => b.location === 'body_whole' && b.key in args)
    const piped = bodyKind(operation.body) === 'raw' && !given
    const stdin = piped && ctx.stdin !== null ? await materialize(ctx.stdin, ctx.signal) : null
    request = requestOf(operation, args, files, stdin)
    if (paged) limit = flags.asInt(flagKwargName(MAX_PAGES_OPTION)) ?? MAX_PAGES
    if (limit < 1) throw new Error(`${MAX_PAGES_OPTION} must be at least 1`)
  } catch (error) {
    if (ctx.signal?.aborted === true) throw error
    return refuse(`${operation.name}: ${(error as Error).message}`, 2)
  }
  let answer: OpenAPIAnswer
  try {
    answer = await client.send(operation, request, ctx.signal, ctx.ids)
  } catch (error) {
    return failed(operation, error, ctx)
  }
  if (!paged || !flags.asBool(flagKwargName(PAGE_ALL))) {
    let body = answer.body
    const contentType = answer.headers['content-type'] ?? ''
    if (body.length > 0 && body[body.length - 1] !== 0x0a && isText(contentType, body)) {
      const ended = new Uint8Array(body.length + 1)
      ended.set(body)
      ended[body.length] = 0x0a
      body = ended
    }
    return [body, new IOResult()]
  }
  return everyPage(operation, args, client, answer, request, limit, ctx)
}

/**
 * Print the first page and each one after it, at most `limit`, as one
 * compact JSON line a page; a page that is not JSON, or repeats the one
 * before, or a URL followed before, ends the run. A page a URL names is sent
 * the first request's header params and moves the arguments to where that URL
 * stands; past `MAX_REPLY` bytes printed, the run stops and exits 1, as one
 * reply that size would.
 */
async function everyPage(
  operation: OpenAPIOperation,
  first: Record<string, JsonValue>,
  client: OpenAPIClient,
  firstAnswer: OpenAPIAnswer,
  firstRequest: OpenAPIRequest,
  limit: number,
  ctx: Context,
): Promise<CommandOutput> {
  let args = first
  let answer = firstAnswer
  let url = client.config.baseUrl.replace(/\/+$/, '') + firstRequest.path
  const chunks: Uint8Array[] = []
  const followed = new Set<string>()
  let printed = 0
  let seen: Uint8Array | null = null
  for (let count = 0; count < limit; count += 1) {
    if (seen !== null && seen.length === answer.body.length && startsWith(answer.body, seen)) break
    seen = answer.body
    let page: JsonValue = null
    let parsed = true
    try {
      page = JSON.parse(new TextDecoder().decode(answer.body)) as JsonValue
    } catch {
      logger.debug?.(`${operation.name}: a page is not JSON; stopping`)
      parsed = false
    }
    const records = parsed ? recordsOf(page) : null
    if (count > 0 && records !== null && records.length === 0) break
    const line = parsed ? encodeText(`${compactJsonText(page)}\n`) : answer.body
    chunks.push(line)
    printed += line.length
    if (printed > MAX_REPLY) {
      const [, result] = refuse(
        `${operation.name}: the pages passed ${String(MAX_REPLY)} bytes; lower ${MAX_PAGES_OPTION}`,
        1,
      )
      return [concat(chunks), result]
    }
    if (!parsed) break
    const following = nextPage(operation, args, page, answer.headers)
    if (following === null || count + 1 === limit) break
    try {
      if (following.url !== null) {
        const target = new URL(following.url, url)
        target.hash = ''
        url = target.toString()
        if (followed.has(url)) break
        followed.add(url)
        args = argumentsAt(operation, args, url)
        answer = await client.follow(url, ctx.signal, firstRequest.headers)
      } else {
        args = following.arguments ?? {}
        const request = requestOf(operation, args)
        url = client.config.baseUrl.replace(/\/+$/, '') + request.path
        answer = await client.send(operation, request, ctx.signal, ctx.ids)
      }
    } catch (error) {
      const [, result] = failed(operation, error, ctx)
      return [concat(chunks), result]
    }
  }
  return [concat(chunks), new IOResult()]
}
