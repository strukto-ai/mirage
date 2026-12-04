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

import type { GoogleApiAccessor } from '../../../../accessor/google_api.ts'
import type { TokenManager } from '../../../../core/google/client.ts'
import {
  driveBase,
  googleGet,
  googleGetStream,
  googlePatch,
  googleRequest,
} from '../../../../core/google/client.ts'
import type { GoogleConfig } from '../../../../core/google/config.ts'
import { checkMemory } from '../../../../io/memory.ts'
import { IOResult } from '../../../../io/types.ts'
import { concat } from '../../../../utils/bytes.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import type { PathSpec } from '../../../../types.ts'

import { FlagView } from '../../../spec/flag_view.ts'
import { Argument } from '../../../spec/types.ts'
import type { GwsMethod } from './methods.ts'
import { GWS_METHODS, SERVICE_BASES, gwsMethodDescription } from './methods.ts'

const ENC = new TextEncoder()

const PARAMS_HELP = 'JSON object of path and query parameters, e.g. \'{"fileId":"abc"}\''
const JSON_HELP = 'JSON request body, the API resource for this method'
const PAGE_ALL_HELP =
  'Follow nextPageToken to the end (the default); pages print as one JSON response per line'
const PAGE_LIMIT_HELP = 'Stop after this many pages instead of reading them all'

const API_OPTIONS: readonly Argument[] = [
  new Argument('--params', { help: PARAMS_HELP }),
  new Argument('--json', { help: JSON_HELP }),
  new Argument('--page-all', { action: 'store_true', help: PAGE_ALL_HELP }),
  new Argument('--page-limit', { help: PAGE_LIMIT_HELP }),
]

function parseJsonFlag(value: unknown, flag: string): Record<string, unknown> {
  if (value === undefined || value === null || value === '') return {}
  if (typeof value !== 'string') throw new Error(`${flag} must be a JSON string`)
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    // One wording in both languages: the engines' own parse messages
    // ("Expecting value" vs "Unexpected token") can never agree.
    throw new Error(`${flag} must be valid JSON`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${flag} must be a JSON object`)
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
): [string, Record<string, unknown>] {
  const consumed = new Set<string>()
  let path = template
  for (;;) {
    const start = path.indexOf('{')
    if (start === -1) break
    const end = path.indexOf('}', start)
    const token = path.slice(start + 1, end)
    const name = token.replace(/^\+/, '')
    if (!(name in params)) throw new Error(`--params must contain ${name}`)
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
    path = path.slice(0, start) + segments.map(encodeURIComponent).join('/') + path.slice(end + 1)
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

export async function runGwsMethod(
  method: GwsMethod,
  accessor: GoogleApiAccessor,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const fl = new FlagView(ctx.flags, ctx.spec)
  let params: Record<string, unknown>
  let body: Record<string, unknown>
  try {
    params = parseJsonFlag(fl.asStr('params', ''), '--params')
    body = parseJsonFlag(fl.asStr('json', ''), '--json')
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return [null, new IOResult({ exitCode: 2, stderr: ENC.encode(`${msg}\n`) })]
  }
  if (method.needsBody === true && Object.keys(body).length === 0) {
    return [null, new IOResult({ exitCode: 2, stderr: ENC.encode('--json is required\n') })]
  }
  ;[body, params] = scopeRequest(method, accessor.tokenManager.config, body, params)
  const tm = accessor.tokenManager
  let path: string
  let query: Record<string, unknown>
  try {
    ;[path, query] = fillPath(method.path, params)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return [null, new IOResult({ exitCode: 2, stderr: ENC.encode(`${msg}\n`) })]
  }
  const url = withQuery(SERVICE_BASES[method.service](tm) + path, repeated(query))
  const queryParams = queryStr(query)
  const download = method.http === 'GET' && query.alt === 'media'
  if (method.rawBytes === true || download) {
    const data = googleGetStream(tm, withQuery(url, Object.entries(queryParams)))
    return [data, new IOResult()]
  }
  if (method.http === 'GET') {
    let pageLimit: number | null
    try {
      pageLimit = parsePageLimit(fl.asStr('page_limit'))
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return [null, new IOResult({ exitCode: 2, stderr: ENC.encode(`${msg}\n`) })]
    }
    // Deliberate divergence from the official gws CLI, which stops at one
    // page unless --page-all is passed: a truncated listing is
    // indistinguishable from a complete one, so mirage follows the token by
    // default and --page-limit is how you opt out.
    return paginate(tm, url, queryParams, pageLimit)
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
  return [ENC.encode(JSON.stringify(result)), new IOResult()]
}

function parsePageLimit(raw: unknown): number | null {
  if (typeof raw !== 'string' || raw === '') return null
  if (!/^\d+$/.test(raw)) throw new Error(`--page-limit must be a whole number, got '${raw}'`)
  return Number(raw)
}

// Google list methods cap a page and hand back a token; a single call
// silently returns a partial listing. Pages are emitted as NDJSON so a
// caller can pipe straight into `jq`, which evaluates per document.
async function paginate(
  tm: TokenManager,
  url: string,
  query: Record<string, string>,
  pageLimit: number | null,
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
    const page = ENC.encode(JSON.stringify(result))
    pages.push(page)
    held += page.byteLength
    checkMemory(held + (pages.length > 1 ? pages.length : 0))
    fetched += 1
    if (pageLimit !== null && fetched >= pageLimit) break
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
      io = new IOResult({ exitCode: 1, stderr: ENC.encode(`gws: next page repeats ${token}\n`) })
      break
    }
    followed.add(token)
  }
  // A single response keeps the exact bytes an unpaginated call produced, so
  // every non-list GET is unchanged. Only a real multi-page stream is
  // newline-terminated, per the NDJSON convention.
  const newline = ENC.encode('\n')
  const out = concat(pages.flatMap((page, i) => (i === 0 ? [page] : [newline, page])))
  return [pages.length > 1 ? concat([out, newline]) : out, io]
}

function methodLeaf(method: GwsMethod): CommandSpec {
  return new CommandSpec({
    name: method.method,
    description: gwsMethodDescription(method),
    arguments: [...API_OPTIONS],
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

export function apiHandlers(): Record<string, CLIHandler> {
  return Object.fromEntries(
    GWS_METHODS.map((method) => [
      `${method.service} ${method.resource} ${method.method}`,
      new CLIHandler({
        fn: (accessor: GoogleApiAccessor, paths: PathSpec[], texts: string[], ctx: Context) =>
          runGwsMethod(method, accessor, paths, texts, ctx),
        write: method.http !== 'GET',
      }),
    ]),
  )
}
