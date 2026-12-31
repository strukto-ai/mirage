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
import { CommandSpec } from '../../../spec/types.ts'
import { CLIHandler } from '../../types.ts'

import type { GoogleApiClient } from '../../../../core/google/api_client.ts'
import type { TokenManager } from '../../../../core/google/client.ts'
import { driveBase, googleGet, googlePatch, googleRequest } from '../../../../core/google/client.ts'
import type { GoogleConfig } from '../../../../core/google/config.ts'
import { openStreamSync } from '../../../../rs/stream.ts'
import { checkMemory } from '../../../../io/memory.ts'
import { IOResult } from '../../../../io/types.ts'
import { concat } from '../../../../stdlib/bytes.ts'
import type { CommandFnResult, Context } from '../../../types.ts'
import type { PathSpec } from '../../../../types.ts'

import type { FlagFact } from '../../../../policy/types.ts'
import { UsageError } from '../../../errors.ts'
import { FlagView } from '../../../spec/flag_view.ts'
import { Argument } from '../../../spec/types.ts'
import { outputFormat, render, validationError } from './format.ts'
import { download, outputPath } from './download.ts'
import type { GwsMethod } from './methods.ts'
import { GWS_METHODS, SERVICE_BASES, gwsMethodDescription } from './methods.ts'
import { encodeText, lossyText } from '../../../../shell/bytes.ts'
import { GoogleApiError } from '../../../../core/google/errors.ts'
import { compareCodePoints } from '../../../../stdlib/str.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

const PARAMS_HELP = 'JSON object of path and query parameters, e.g. \'{"fileId":"abc"}\''
const JSON_HELP = 'JSON request body, the API resource for this method'
const PAGE_ALL_HELP = 'Follow nextPageToken, printing one JSON line per page'
const PAGE_LIMIT_HELP = 'Maximum pages to fetch with --page-all (default: 10)'
const PAGE_DELAY_HELP = 'Delay between pages in milliseconds (default: 100)'

export const DRY_RUN = new Argument('--dry-run', {
  action: 'store_true',
  help: 'Preview the request without sending it',
})
const API_OPTIONS: readonly Argument[] = [
  new Argument('--params', { metavar: 'JSON', help: PARAMS_HELP }),
  new Argument('--json', { help: JSON_HELP }),
  new Argument('--page-all', { action: 'store_true', help: PAGE_ALL_HELP }),
  new Argument('--page-limit', { metavar: 'N', help: PAGE_LIMIT_HELP }),
  new Argument('--page-delay', { metavar: 'MS', help: PAGE_DELAY_HELP }),
  DRY_RUN,
  new Argument(['-o', '--output'], {
    metavar: 'PATH',
    help: 'Output file path for binary responses',
  }),
  new Argument('--format', { help: 'Response format (json, table, yaml, csv)' }),
]

function takesBody(method: GwsMethod): boolean {
  return !['GET', 'DELETE'].includes(method.http) && !['trash', 'untrash'].includes(method.method)
}

export function jsonFlagError(value: string): string {
  const stream = openStreamSync('json_validate', {})
  try {
    stream.feed(ENC.encode(value))
    return DEC.decode(stream.finish())
  } finally {
    stream.close()
  }
}

function parseJsonFlag(value: unknown, flag: string): Record<string, unknown> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'string') throw new UsageError(`${flag} must be a JSON string`)
  const message = jsonFlagError(value)
  if (message) {
    const label = flag === '--params' ? '--params JSON' : '--json body'
    throw new UsageError(`Invalid ${label}: ${message}`)
  }
  const parsed: unknown = JSON.parse(value)
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    if (flag === '--json')
      throw new UsageError('Request body failed schema validation:\n- $: Expected object')
    throw new UsageError('Invalid --params JSON: expected a map')
  }
  return parsed as Record<string, unknown>
}

// Substitute `{placeholder}` segments from params; consumed keys are
// removed and the leftovers become query parameters. A `{+placeholder}` takes
// a resource name, which is several segments (`people/me`), so its slashes
// stay.
export function fillPath(
  template: string,
  params: Record<string, unknown>,
  preview = false,
): [string, Record<string, unknown>] {
  const consumed = new Set<string>()
  let path = template
  for (;;) {
    const start = path.indexOf('{')
    if (start === -1) break
    const end = path.indexOf('}', start)
    const token = path.slice(start + 1, end)
    const name = token.replace(/^\+/, '')
    if (!(name in params))
      throw new Error(`Required path parameter ${name} is missing. Provide it via --params`)
    const value = String(params[name])
    const segments = token === name ? [value] : value.split('/')
    if (token !== name && segments.includes('..')) {
      throw new Error(`Resource name must not contain path traversal ('..') segments: ${value}`)
    }
    // Percent-encode the value: a Discovery path parameter is one segment,
    // and several real ids carry characters that change what the URL means.
    // A Google holiday calendar id
    // ("en.usa#holiday@group.v.calendar.google.com") is the sharp case,
    // since "#" opens a fragment and the request would reach
    // /calendars/en.usa instead.
    let encoded = segments.map((one) => encodeURIComponent(lossyText(one))).join('/')
    if (preview)
      encoded = encoded.replace(
        /[-_.~!'()*]/g,
        (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
      )
    path = path.slice(0, start) + encoded + path.slice(end + 1)
    consumed.add(name)
  }
  const query = Object.fromEntries(Object.entries(params).filter(([k]) => !consumed.has(k)))
  return [path, query]
}

function queryStr(query: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(query)
      .filter(([, v]) => !Array.isArray(v))
      .map(([k, v]) => [k, String(v)]),
  )
}

// The query pairs of every array value: a repeated parameter is sent once for
// each of its values.
function repeated(query: Record<string, unknown>): [string, string][] {
  return Object.entries(query).flatMap(([k, v]) =>
    Array.isArray(v) ? v.map((item): [string, string] => [k, String(item)]) : [],
  )
}

function withQuery(url: string, query: [string, string][]): string {
  const pairs = new URLSearchParams(query).toString()
  if (pairs === '') return url
  return url + (url.includes('?') ? '&' : '?') + pairs
}

/**
 * Default a create's parents to the installation's folder scope.
 *
 * A folder-scoped install is pointed at one folder, which is the same folder a
 * gdrive mount sharing the config exposes. A create with no parents would land
 * in My Drive's root instead, outside the mount, so the agent's own `ls` would
 * never show what it just made. An explicit parents array always wins, and
 * "explicit" means the key is present, not that it holds anything:
 * `"parents": []` is a caller saying where the file goes just as much as
 * `"parents": ["root"]` is, and reading it as absent would silently relocate
 * their file.
 *
 * The injected parent brings `supportsAllDrives` with it, because a folder scope
 * may name a Shared Drive folder and Drive rejects a create into one from a
 * client that has not declared itself shared drive aware. Only the injected case
 * adds it: a caller who typed their own parents is making a passthrough call and
 * owns its query, the same way the official CLI leaves it to them.
 */
function scopeRequest(
  method: GwsMethod,
  config: GoogleConfig,
  body: Record<string, unknown>,
  params: Record<string, unknown>,
): [Record<string, unknown>, Record<string, unknown>] {
  if (method.placement !== 'parents') return [body, params]
  const folderId = config.folderId
  if (folderId === undefined || folderId === '') return [body, params]
  if ('parents' in body) return [body, params]
  // params last: an explicitly typed supportsAllDrives still wins.
  return [
    { ...body, parents: [folderId] },
    { supportsAllDrives: true, ...params },
  ]
}

/**
 * Move a newly created editor file into the folder scope.
 *
 * The Docs, Sheets and Slides create methods have no parents field at all, so a
 * new file always lands in My Drive's root; placing it takes a second Drive
 * call. Doing it here is what lets `gws sheets spreadsheets create` put the file
 * where the mount is, instead of leaving the caller to know that placement was
 * even a question.
 *
 * `supportsAllDrives` rides along for the same reason every other Drive helper
 * in the repo sends it: without it a scope naming a Shared Drive folder fails
 * the move, and the create has already happened, so the file would be stranded
 * in My Drive.
 */
async function placeInScope(
  method: GwsMethod,
  tm: TokenManager,
  result: Record<string, unknown>,
): Promise<void> {
  const folderId = tm.config.folderId
  const fileId = result[method.idField ?? 'id']
  if (folderId === undefined || folderId === '' || typeof fileId !== 'string') return
  await googlePatch(
    tm,
    `${driveBase(tm)}/files/${fileId}`,
    {},
    { addParents: folderId, removeParents: 'root', supportsAllDrives: 'true' },
  )
}

export function preview(
  method: string,
  url: string,
  body: Record<string, unknown> | null = null,
  query: [string, string][] = [],
  fmt = 'json',
  multipart = false,
): [Uint8Array, IOResult] {
  return [
    render(
      {
        body,
        dry_run: true,
        is_multipart_upload: multipart,
        method,
        query_params: query.sort(([a], [b]) => compareCodePoints(a, b)),
        url,
      },
      fmt,
    ),
    new IOResult(),
  ]
}

export async function runGwsMethod(
  method: GwsMethod,
  client: GoogleApiClient,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  const [fmt, diagnostics] = outputFormat(fl.asStr('format', 'json'))
  let result: CommandFnResult
  try {
    result = await executeMethod(method, client, ctx, fl, fmt)
  } catch (err) {
    if (!(err instanceof GoogleApiError)) throw err
    const error = { code: err.status, message: err.message, reason: err.reason }
    result = [
      render({ error }),
      new IOResult({ exitCode: 1, stderr: encodeText(`error[api]: ${err.message}\n`) }),
    ]
  }
  if (diagnostics.stderr !== null && result !== null)
    return [result[0], await diagnostics.merge(result[1])]
  return result
}

async function executeMethod(
  method: GwsMethod,
  client: GoogleApiClient,
  ctx: Context,
  fl: FlagView,
  fmt: string,
): Promise<CommandFnResult> {
  const jsonArg = takesBody(method) ? fl.asStr('json') : undefined
  let params: Record<string, unknown>
  let body: Record<string, unknown>
  try {
    params = parseJsonFlag(fl.asStr('params'), '--params')
    body = parseJsonFlag(jsonArg, '--json')
  } catch (err) {
    if (!(err instanceof UsageError)) throw err
    return validationError(err.message)
  }
  const dryRun = fl.asBool('dry_run')
  if (method.needsBody === true && jsonArg === undefined && !dryRun) {
    return [null, new IOResult({ exitCode: 2, stderr: ENC.encode('--json is required\n') })]
  }
  ;[body, params] = scopeRequest(method, client.tokenManager.config, body, params)
  const tm = client.tokenManager
  const transfer = method.rawBytes === true || (method.http === 'GET' && params.alt === 'media')
  let path: string
  let output: ReturnType<typeof outputPath>
  let query: Record<string, unknown>
  let pageLimit: number
  let pageDelay: number
  try {
    ;[path, query] = fillPath(method.path, params, dryRun)
    output = outputPath(ctx, fl.asStr('output'))
    pageLimit = pageNumber(fl, 'page_limit', 10)
    pageDelay = pageNumber(fl, 'page_delay', 100)
  } catch (err) {
    return validationError(err instanceof Error ? err.message : String(err))
  }
  if (method.rawBytes === true && !('mimeType' in params))
    return validationError("Required parameter 'mimeType' is missing. Provide it via --params")
  const base = SERVICE_BASES[method.service](tm)
  const url = withQuery(base + path, repeated(query))
  const queryParams = queryStr(query)
  if (dryRun) {
    return preview(
      method.http,
      base + path,
      Object.keys(body).length || jsonArg !== undefined ? body : null,
      [...repeated(query), ...Object.entries(queryParams)],
      fmt,
    )
  }
  if (transfer) return download(ctx, tm, withQuery(url, Object.entries(queryParams)), output, fmt)
  if (method.http === 'GET') {
    return paginate(tm, url, queryParams, fl.asBool('page_all'), pageLimit, pageDelay, fmt)
  }
  const deleting = method.http === 'DELETE'
  const result = await googleRequest(tm, method.http, url, {
    params: queryParams,
    ...(deleting ? { read: 'none' } : { json: body }),
  })
  if (deleting || result === null) return [null, new IOResult()]
  if (method.placement === 'relocate' && typeof result === 'object' && !Array.isArray(result)) {
    await placeInScope(method, tm, result as Record<string, unknown>)
  }
  return [render(result, fmt), new IOResult()]
}

function pageNumber(fl: FlagView, name: string, fallback: number): number {
  const raw = fl.asStr(name)
  if (raw === undefined) return fallback
  const digits = raw.replace(/^\+?0*/, '') || '0'
  let reason: string
  if (!/^\+?\d+$/.test(raw)) reason = 'invalid digit found in string'
  else if (digits.length > 20 || BigInt(digits) > 18446744073709551615n)
    reason = 'number too large to fit in target type'
  else return Number(digits)
  const flag = name === 'page_limit' ? '--page-limit <N>' : '--page-delay <MS>'
  throw new Error(
    `error: invalid value '${raw}' for '${flag}': ${reason}\n\nFor more information, try '--help'.\n`,
  )
}

/** Fetch one page or follow tokens up to the requested page limit. */
async function paginate(
  tm: TokenManager,
  url: string,
  query: Record<string, string>,
  pageAll: boolean,
  pageLimit: number,
  pageDelay: number,
  fmt: string,
): Promise<[Uint8Array, IOResult]> {
  const pages: Uint8Array[] = []
  let token: string | null = null
  let fetched = 0
  let held = 0
  const followed = new Set<string>(query.pageToken ? [query.pageToken] : [])
  let io = new IOResult()
  for (;;) {
    // A fresh object per page: the callers keep the mapping they are handed,
    // so a mutated one would let a later token leak backwards.
    const params = { ...query }
    if (token !== null) params.pageToken = token
    const result = await googleGet(tm, url, params)
    const page = render(result, fmt, pageAll, fetched === 0)
    pages.push(page)
    held += page.byteLength
    checkMemory(held)
    fetched += 1
    if (!pageAll || fetched >= pageLimit) break
    const next =
      result !== null && typeof result === 'object'
        ? (result as Record<string, unknown>).nextPageToken
        : undefined
    // Google always sends a string token; anything else is not one, and
    // stringifying it would send a request that can only 400.
    if (typeof next !== 'string' && typeof next !== 'number') break
    if (next === '') break
    token = String(next)
    // A token handed back again would page the same answers forever.
    if (followed.has(token)) {
      io = new IOResult({ exitCode: 1, stderr: encodeText(`gws: next page repeats ${token}\n`) })
      break
    }
    followed.add(token)
    if (pageDelay > 0) await tm.clock.sleep(pageDelay / 1000)
  }
  return [concat(pages), io]
}

function methodLeaf(method: GwsMethod): CommandSpec {
  return new CommandSpec({
    name: method.method,
    description: gwsMethodDescription(method),
    arguments: API_OPTIONS.filter(
      (option) => takesBody(method) || !option.names.includes('--json'),
    ),
    allowAbbrev: false,
  })
}

interface GroupNode {
  methods: GwsMethod[]
  children: Map<string, GroupNode>
}

function buildGroup(name: string, node: GroupNode): CommandSpec {
  const leaves = node.methods.map((m) => methodLeaf(m))
  const groups = [...node.children.entries()].map(([child, sub]) => buildGroup(child, sub))
  return new CommandSpec({
    name,
    description: `Google API ${name} methods`,
    subcommands: [...leaves, ...groups],
  })
}

/**
 * Build one service's passthrough subtree from the method table.
 *
 * Multi-word Discovery resources ("users messages attachments") become
 * nested groups, so `gws gmail users messages get` walks like any other
 * tree path.
 */
export function apiGroups(service: GwsMethod['service']): CommandSpec[] {
  const root = new Map<string, GroupNode>()
  for (const m of GWS_METHODS) {
    if (m.service !== service) continue
    let level = root
    let node: GroupNode | undefined
    for (const word of m.resource.split(' ')) {
      node = level.get(word)
      if (node === undefined) {
        node = { methods: [], children: new Map() }
        level.set(word, node)
      }
      level = node.children
    }
    if (node !== undefined) node.methods.push(m)
  }
  return [...root.entries()].map(([name, node]) => buildGroup(name, node))
}

function downloads(method: GwsMethod, flags: readonly FlagFact[]): boolean {
  if (flags.some((flag) => flag.name === '--dry-run')) return false
  if (method.rawBytes === true) return true
  const params = flags.find((flag) => flag.name === '--params')?.values.at(-1)
  if (params === undefined) return false
  try {
    return parseJsonFlag(params, '--params').alt === 'media'
  } catch (error) {
    if (!(error instanceof UsageError)) throw error
    return false
  }
}

export function apiHandlers(): Record<string, CLIHandler> {
  return Object.fromEntries(
    GWS_METHODS.map((method) => [
      `${method.service} ${method.resource} ${method.method}`,
      new CLIHandler({
        fn: (client: GoogleApiClient, paths: PathSpec[], texts: string[], ctx: Context) =>
          runGwsMethod(method, client, paths, texts, ctx),
        write: method.http !== 'GET',
        ...(method.http === 'GET'
          ? { writeIf: (flags: readonly FlagFact[]) => downloads(method, flags) }
          : {}),
      }),
    ]),
  )
}
