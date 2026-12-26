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

import { FlagView } from '../../../spec/flag_view.ts'
import { CLAP_EXIT } from '../../constants.ts'
import { clapOption, clapUsage } from '../../refusal.ts'
import { nodeHelp } from '../../walk.ts'
import type { RestCall } from '../../../../core/notion/client.ts'
import { checkMemory } from '../../../../io/memory.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import type { PathSpec } from '../../../../types.ts'
import { serdeMessage } from './serde.ts'
import { compactJson, firstText, notionTransport, rustDebug, usageError } from './util.ts'
import type { NtnAccessor } from './util.ts'
import { encodeText } from '../../../../shell/bytes.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

// Every byte below is probed against ntn 0.21.9. The exit codes are not one
// family: a body that arrived malformed is 1, while a line the CLI refuses to
// interpret at all is 5, and neither is argparse's 2.
const BAD_DATA = 'error: Invalid JSON from --data\n'
const BAD_STDIN = 'error: Invalid JSON from stdin\n'
const EMPTY_DATA =
  'error: --data requires a valid JSON value.\n' +
  '  hint: Pass a JSON string such as `--data \'{"foo":"bar"}\'`, a file ' +
  'such as `--data @body.json`, or stdin with `--data @-`.\n'
const INLINE_LEAD = 'error: Failed to parse inline request input: '
const INLINE_HINT = '  hint: Use `Header:Value`, `name==value`, `path=value`, or `path:=json`.\n'
const CONFLICT_LEAD = 'error: Request body can come from only one source, but got: '
const CONFLICT_HINT =
  '  hint: Use only one of: stdin JSON, `--data`, or `path=value` / `path:=json` inputs.\n'
const STDIN_SOURCE = 'stdin JSON'
const DATA_SOURCE = '--data'
const INLINE_SOURCE = 'inline body inputs'
const BAD_BODY_EXIT = 1
const REFUSAL_EXIT = 5
const EMPTY_METHOD =
  'error: Invalid HTTP method ``.\n  hint: Use a standard method such as ' +
  'GET, POST, PATCH, PUT, or DELETE.\n'

// DELETE is here because `DELETE /v1/blocks/{id}` is the only delete verb the
// public API has, so without it the one way to remove anything is unreachable
// from this CLI. It takes no body, which is why it is reached through `-X`
// rather than by a body source inferring it.
const METHODS = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])

// What one null an index pads an array with costs in the body sent: `null,`.
const NULL_BYTES = 'null,'.length

// One inline input the CLI could not interpret, carrying the clause upstream
// puts after its fixed lead.
class InlineRefusal extends Error {}

type Container = Record<string, unknown> | unknown[]

function jsonKind(value: unknown): string {
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return 'number'
  if (typeof value === 'string') return 'string'
  if (Array.isArray(value)) return 'array'
  return value === null ? 'null' : 'object'
}

// Check that one bracket step can go into a value, as upstream does: `[]`
// reaches the end of an array, `[3]` an index of one and any other key a key
// of an object, and stepping into the wrong kind of value is refused with
// upstream's words, the value shown as compact JSON. Only ASCII digits make an
// index (`[01]` is 1); ntn reads `[١]` and `[+1]` as keys.
function slot(cursor: unknown, key: string): Container {
  const access = key === '' ? 'end' : /^\d+$/.test(key) ? 'index' : 'key'
  if (access === 'key' && cursor !== null && typeof cursor === 'object' && !Array.isArray(cursor)) {
    return cursor as Record<string, unknown>
  }
  if (access !== 'key' && Array.isArray(cursor)) return cursor as unknown[]
  const wanted = access === 'key' ? 'object' : 'array'
  throw new InlineRefusal(
    `attempted to access ${access} of non-${wanted} (${jsonKind(cursor)}): ${JSON.stringify(cursor)}`,
  )
}

/**
 * The nulls one line's indexes have padded its body with so far. Every padding
 * is checked together with the ones before it, since each alone fitting the
 * room left says nothing of all of them together. Mirrors Python's `Padding`.
 */
export interface Padding {
  nulls: number
}

// Store one value at a key, the end, or an index of a container. An index past
// the end pads the array with nulls first, as upstream does. Every slot it
// makes, with every one the line made before, is counted as the `null,` the
// body will carry against the workspace's memory budget before any is made, so
// neither one short word (`rows[100000000]=x`) nor many (`a[2000000]=x
// b[2000000]=x`) can build what the workspace has no room for.
function store(container: Container, key: string, value: unknown, padding: Padding): void {
  if (!Array.isArray(container)) {
    container[key] = value
  } else if (key === '') {
    container.push(value)
  } else {
    const index = Number(key)
    const added = Math.max(index + 1 - container.length, 0)
    checkMemory(NULL_BYTES * (padding.nulls + added))
    while (container.length <= index) container.push(null)
    padding.nulls += added
    container[index] = value
  }
}

// Walk one level into a body being built, creating the container the next
// key implies (an array for an index or an append, an object otherwise). A
// step onto nothing or onto a null creates it there, and an index past the
// end pads the array with nulls first, as upstream does.
function descend(cursor: unknown, key: string, blank: Container, padding: Padding): unknown {
  const container = slot(cursor, key)
  if (!Array.isArray(container)) {
    container[key] ??= blank
    return container[key]
  }
  if (key !== '' && Number(key) < container.length) {
    const index = Number(key)
    container[index] ??= blank
    return container[index]
  }
  store(container, key, blank, padding)
  return container[container.length - 1]
}

function place(cursor: unknown, key: string, value: unknown, padding: Padding): void {
  store(slot(cursor, key), key, value, padding)
}

// Set a bracket path (`a[b][0][c]`) inside a request body.
function assign(
  body: Record<string, unknown>,
  path: string,
  value: unknown,
  padding: Padding,
): void {
  const at = path.indexOf('[')
  const head = at === -1 ? path : path.slice(0, at)
  const keys = [head]
  if (at !== -1) {
    for (const chunk of path.slice(at + 1).split('[')) keys.push(chunk.replace(/]$/, ''))
  }
  let cursor: unknown = body
  for (let index = 0; index < keys.length - 1; index += 1) {
    const step = keys[index + 1] ?? ''
    const blank: Container = step === '' || /^\d+$/.test(step) ? [] : {}
    cursor = descend(cursor, keys[index] ?? '', blank, padding)
  }
  place(cursor, keys[keys.length - 1] ?? '', value, padding)
}

// Precedence is the upstream CLI's, and it is order-sensitive: `path:=json`
// beats `name==value` beats `Header:Value` beats `path=value`, so a value
// containing one separator cannot be reclassified by another later in it.
function classify(
  token: string,
  body: Record<string, unknown>,
  params: Record<string, unknown>,
  headers: Record<string, string>,
  padding: Padding,
): void {
  const typed = token.indexOf(':=')
  if (typed !== -1) {
    const name = token.slice(0, typed)
    const raw = token.slice(typed + 2)
    // serde decides, not JSON.parse: the two disagree about what is valid
    // and never agree on the wording, and this message is compared byte for
    // byte against the real binary.
    const message = serdeMessage(raw)
    if (message !== null) {
      throw new InlineRefusal(`invalid JSON value in ${rustDebug(token)}: ${message}`)
    }
    assign(body, name, JSON.parse(raw), padding)
    return
  }
  const queried = token.indexOf('==')
  if (queried !== -1) {
    params[token.slice(0, queried)] = token.slice(queried + 2)
    return
  }
  const colon = token.indexOf(':')
  const equals = token.indexOf('=')
  if (colon !== -1 && (equals === -1 || colon < equals)) {
    headers[token.slice(0, colon)] = token.slice(colon + 1)
    return
  }
  if (equals !== -1) {
    assign(body, token.slice(0, equals), token.slice(equals + 1), padding)
    return
  }
  throw new InlineRefusal(`unexpected input: ${rustDebug(token)}`)
}

// One of upstream's own refusals, rendered.
function refusal(stderr: string, code: number): CommandFnResult {
  return [null, new IOResult({ stderr: encodeText(stderr), exitCode: code })]
}

function apiUsage(ctx: Context, fl: FlagView, hasPath: boolean): string | null {
  const spec = ctx.spec
  if (spec === undefined) return null
  const prog = `${ctx.cliName ?? 'ntn'} api`
  const used: string[] = []
  const footer = "\n\nFor more information, try 'help'.\n"
  for (const [name] of fl.occurrences('method', 'data', 'help', 'notion_version')) {
    const dest = '--' + name.replaceAll('_', '-')
    if (used.includes(dest)) {
      for (const arg of spec.arguments) {
        if (arg.names.includes(dest)) {
          return `error: the argument '${clapOption(arg)}' cannot be used multiple times\n\n${clapUsage(prog, spec)}${footer}`
        }
      }
    }
    used.push(dest)
  }
  if (hasPath || (used.length === 1 && used[0] === '--help')) return null
  if (!used.length) return nodeHelp(prog, spec, spec.usageStyle)
  const usage = clapUsage(prog, spec, used, [], 1)
  return `error: the following required arguments were not provided:\n  <PATH>\n\n${usage}${footer}`
}

export async function api(
  accessor: NtnAccessor,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const invalid = apiUsage(ctx, fl, texts.length > 0)
  if (invalid !== null) return refusal(invalid, CLAP_EXIT)
  // clap reserves these words anywhere before the operand separator.
  const argv = ctx.argv ?? []
  const literal = argv.includes('--') ? argv.length - argv.indexOf('--') - 1 : 0
  for (let i = 0; i < texts.length - literal; i++) {
    if (texts[i] === 'ls' || (texts[i] === 'help' && texts[i + 1] === 'ls')) {
      return refusal(
        'error: ntn api ls requires the live OpenAPI index, unavailable in Mirage\n',
        CLAP_EXIT,
      )
    }
    if (texts[i] === 'help' && ctx.spec !== undefined) {
      const text = nodeHelp(`${ctx.cliName ?? 'ntn'} api`, ctx.spec, ctx.spec.usageStyle)
      return [ENC.encode(text), new IOResult()]
    }
  }
  if (fl.asBool('help') && ctx.spec !== undefined) {
    if (texts.length > 0)
      return refusal(
        'error: endpoint help requires the live OpenAPI index, unavailable in Mirage\n',
        CLAP_EXIT,
      )
    // ntn 0.21.9 omits the installed name only for the help flag.
    return [ENC.encode(nodeHelp('api', ctx.spec, ctx.spec.usageStyle)), new IOResult()]
  }
  const inline: Record<string, unknown> = {}
  const params: Record<string, unknown> = {}
  const headers: Record<string, string> = {}
  let path: string
  let method: string
  let body: unknown
  let named: string[]
  try {
    path = firstText(texts, 'api path')

    // Upstream validates the three body sources in this order and only then
    // complains that more than one was given, so a malformed pipe outranks a
    // malformed --data, and both outrank the conflict. Probed against ntn
    // 0.21.9; the order is observable and worth keeping.
    const piped = ctx.stdin !== null ? DEC.decode(await materialize(ctx.stdin)) : ''
    const hasStdin = piped.trim() !== ''
    let stdinBody: unknown
    if (hasStdin) {
      if (serdeMessage(piped) !== null) return refusal(BAD_STDIN, BAD_BODY_EXIT)
      stdinBody = JSON.parse(piped)
    }

    const data = fl.asStr('data')
    const hasData = data !== undefined
    let dataBody: unknown
    if (data !== undefined) {
      if (data.trim() === '') return refusal(EMPTY_DATA, REFUSAL_EXIT)
      if (serdeMessage(data) !== null) return refusal(BAD_DATA, BAD_BODY_EXIT)
      dataBody = JSON.parse(data)
    }

    const padding: Padding = { nulls: 0 }
    try {
      for (const token of texts.slice(1)) classify(token, inline, params, headers, padding)
    } catch (err) {
      if (!(err instanceof InlineRefusal)) throw err
      return refusal(`${INLINE_LEAD}${err.message}\n${INLINE_HINT}`, REFUSAL_EXIT)
    }

    const hasInline = Object.keys(inline).length > 0
    named = [
      ...(hasStdin ? [STDIN_SOURCE] : []),
      ...(hasData ? [DATA_SOURCE] : []),
      ...(hasInline ? [INLINE_SOURCE] : []),
    ]
    if (named.length > 1) {
      return refusal(`${CONFLICT_LEAD}${named.join(', ')}.\n${CONFLICT_HINT}`, REFUSAL_EXIT)
    }

    // A body source makes the call a POST even when what it carries is empty:
    // `--data {}` posts, and there is no object check anywhere, so a list or
    // a scalar goes out exactly as it was typed.
    if (hasStdin) body = stdinBody
    else if (hasData) body = dataBody
    else if (hasInline) body = inline

    method = fl.asStr('method', named.length > 0 ? 'POST' : 'GET').toUpperCase()
    if (method === '') return refusal(EMPTY_METHOD, REFUSAL_EXIT)
    if (!METHODS.has(method)) throw new Error(`unsupported method: ${method}`)
  } catch (err) {
    return usageError(err)
  }

  const rooted = path.startsWith('/') ? path : `/${path}`
  const route = rooted.startsWith('/v1/') ? rooted.slice(3) : rooted
  const call: RestCall = { method: method as RestCall['method'], path: route }
  // `name==value` is a query parameter whatever the method is, so it rides
  // alongside the body rather than being dropped once the call stops being
  // a GET.
  if (Object.keys(params).length > 0) call.query = params
  if (method !== 'GET') call.body = body
  if (Object.keys(headers).length > 0) call.headers = headers
  const result = await notionTransport(accessor, ctx.flags).request(call)
  return [compactJson(result), new IOResult()]
}
