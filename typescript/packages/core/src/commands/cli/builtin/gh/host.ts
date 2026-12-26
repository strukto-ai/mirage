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

import type { util } from 'zod'
import type { GitHubAccount } from '../../../../accessor/github.ts'
import { API_BASE } from '../../../../core/github/constants.ts'
import {
  GitHubApiError,
  GitHubConnectionError,
  uploadAttachment,
} from '../../../../core/github/client.ts'
import { Engine, JqCompileError, localZone, type Ending } from '../../../../core/jq/index.ts'
import { fsStrerror, isEnoent, isEnotdir } from '../../../../errors/fs.ts'
import { checkMemory } from '../../../../io/memory.ts'
import { IOResult, materialize } from '../../../../io/types.ts'
import { StreamRefusal } from '../../../../rs/errors.ts'
import { loadModule } from '../../../../rs/module.ts'
import {
  StreamModule,
  openOnDemand,
  serveRequests,
  type OpenStream,
  type Served,
} from '../../../../rs/stream.ts'
import { PathSpec } from '../../../../types.ts'
import { concat } from '../../../../utils/bytes.ts'
import { sleep } from '../../../../utils/abort.ts'
import { systemNow } from '../../../../utils/clock.ts'
import { VERSION } from '../../../../version.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import type { FlagValue } from '../../../spec/types.ts'
import { cobraRefusal, setsValueFlag } from '../../cobra.ts'
import { APP_TOKEN_MASK, CONNECT_HINT, GITHUB_HOST } from './constants.ts'
import { rstripSlash } from '../../../../utils/slash.ts'
import { lossyText } from '../../../../shell/bytes.ts'

type Request = Readonly<Record<string, unknown>>

const DECODER = new TextDecoder()
const ENCODER = new TextEncoder()

/** Refuse a repository on a host this install cannot reach, in gh's words. */
export function checkHost(accessor: GitHubAccount, host: string | null): void {
  if (host === null) return
  const name = host.toLowerCase()
  if (name === GITHUB_HOST || name.endsWith(`.${GITHUB_HOST}`)) return
  const base = accessor.config.baseUrl
  if (base !== undefined && URL.canParse(base) && new URL(base).hostname === name) return
  throw new Error(`error connecting to ${name}\n${CONNECT_HINT}`)
}

/** The origin the install's GitHub serves its pages and git from. */
export function webOrigin(accessor: GitHubAccount): string {
  const base = accessor.config.baseUrl
  if (base === undefined || rstripSlash(base) === API_BASE) {
    return `https://${GITHUB_HOST}`
  }
  // A base with no authority (`https:///api`) names no host, though the URL
  // parser would read its first path segment as one.
  if (!/^[^:/?#]+:\/\/[^/?#]/.test(base)) throw new TypeError('Invalid URL')
  let url: URL
  try {
    url = new URL(base)
  } catch (err) {
    throw new TypeError('Invalid URL', { cause: err })
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new TypeError('Invalid URL')
  return url.origin
}

/** Read a path-valued CLI option from the VFS, or `-` from stdin. */
export async function readCliFile(
  ctx: Context,
  raw: FlagValue,
  option: string,
): Promise<Uint8Array> {
  if (!(raw instanceof PathSpec) && typeof raw !== 'string') {
    throw new Error(`${option} expects a file`)
  }
  const path = raw instanceof PathSpec ? raw.rawPath : raw
  if (path === '-') {
    if (ctx.stdin === null) throw new Error(`${option} needs standard input`)
    return materialize(ctx.stdin)
  }
  const vfs = ctx.vfs
  if (vfs === undefined) throw new Error(`${option} needs a workspace to read files from`)
  const spec = PathSpec.fromStrPath(raw, undefined, ctx.cwd)
  try {
    return await vfs.read(spec)
  } catch (err) {
    const strerror = isEnoent(err) || isEnotdir(err) ? fsStrerror(err) : null
    if (strerror !== null) throw new Error(`open ${path}: ${strerror.toLowerCase()}`)
    throw err
  }
}

let ghModule: StreamModule | undefined

// gh's module stays apart from the main one and loads the first time gh runs.
async function openGhStream(
  config: Readonly<Record<string, util.JSONType>>,
  signal?: AbortSignal,
): Promise<OpenStream> {
  if (ghModule === undefined) {
    const module = await loadModule(() => import('#mirage-gh-wasm'), signal)
    ghModule ??= new StreamModule(module)
  }
  return openOnDemand(ghModule, 'gh', config, signal)
}

function pairs(value: unknown): Record<string, string> | undefined {
  const entries = value as [string, string][]
  return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

/** What a gh stream asks its host for: GitHub calls, the files its options name, its `--jq` programs, and how it ended. */
export class GhHost {
  readonly stderr: Uint8Array[] = []
  readonly errors = {
    closed: false,
    append: (data: Uint8Array): Promise<void> => {
      if (data.byteLength > 0) this.stderr.push(data)
      return Promise.resolve()
    },
  }
  failure: Request | null = null

  constructor(
    private readonly accessor: GitHubAccount,
    private readonly ctx: Context,
  ) {}

  private async http(request: Request, data: Uint8Array): Promise<Served> {
    const transport = this.accessor.transport
    if (transport.requestRaw === undefined) throw new Error('gh: this transport cannot run gh')
    const body =
      request.has_body !== true
        ? undefined
        : request.raw_body === true
          ? data
          : (JSON.parse(DECODER.decode(data)) as unknown)
    try {
      const response = await transport.requestRaw(
        request.method as string,
        request.path as string,
        body,
        pairs(request.params),
        pairs(request.headers),
      )
      return {
        reply: { status: response.status, headers: response.headers },
        data: response.data as Uint8Array,
      }
    } catch (err) {
      if (err instanceof GitHubApiError) {
        return {
          reply: {
            status: err.status,
            headers: err.headers,
            url: err.url,
            message: err.message,
          },
          data: ENCODER.encode(err.body),
        }
      }
      if (err instanceof GitHubConnectionError) return { reply: { error: err.message } }
      throw err
    }
  }

  private async uploadAttachment(request: Request, data: Uint8Array): Promise<Served> {
    if (this.accessor.apiBase !== API_BASE)
      return { reply: { error: 'attaching files is not supported on GitHub Enterprise Server' } }
    try {
      const url = await uploadAttachment(
        this.accessor.transport,
        request.name as string,
        request.content_type as string,
        request.repository_id as string,
        data,
      )
      return { reply: {}, data: ENCODER.encode(url) }
    } catch (err) {
      if (err instanceof GitHubApiError) {
        if (err.status === 404)
          return { reply: { error: 'attaching files requires write access to the repository' } }
        return { reply: { error: err.status === 0 ? err.message : `HTTP ${String(err.status)}` } }
      }
      if (err instanceof GitHubConnectionError) return { reply: { error: err.message } }
      throw err
    }
  }

  private async readFile(request: Request): Promise<Served> {
    const flag = request.flag
    const raw = typeof flag === 'string' ? this.ctx.flags[flag] : request.path
    try {
      const data = await readCliFile(this.ctx, raw as FlagValue, request.option as string)
      return { reply: {}, data }
    } catch (err) {
      if (err instanceof Error && err.constructor === Error)
        return { reply: { error: err.message } }
      throw err
    }
  }

  private async jq(request: Request, data: Uint8Array): Promise<Served> {
    const { env, signal } = this.ctx
    let engine: Engine
    try {
      engine = await Engine.open(
        request.program as string,
        JSON.stringify(env ?? {}),
        localZone(env),
        signal,
      )
    } catch (err) {
      if (err instanceof JqCompileError || err instanceof StreamRefusal) {
        return { reply: { error: err.message } }
      }
      throw err
    }
    const ending: Ending = { stop: null }
    const outputs: string[] = []
    try {
      for await (const text of engine.run(DECODER.decode(data), ending)) outputs.push(text)
    } finally {
      await engine.close()
    }
    const stop = ending.stop
    const reply: Record<string, util.JSONType> =
      stop === null
        ? {}
        : stop.kind === 'error'
          ? { kind: 'error', message: stop.text, string: stop.string, own: stop.own ?? false }
          : { kind: 'halt', message: stop.message, string: stop.string }
    return { reply, data: ENCODER.encode(outputs.join('\n')) }
  }

  serve(request: Request, data: Uint8Array): Promise<Served> {
    switch (request.op) {
      case 'http':
        return this.http(request, data)
      case 'upload_attachment':
        return this.uploadAttachment(request, data)
      case 'read_file':
        return this.readFile(request)
      case 'jq':
        return this.jq(request, data)
      case 'now':
        return Promise.resolve({ reply: { now: systemNow() } })
      case 'sleep':
        return sleep(Number(request.seconds) * 1000, this.ctx.signal).then(() => ({ reply: {} }))
      case 'memory':
        checkMemory(Number(request.size))
        return Promise.resolve({ reply: {} })
      case 'fail':
        this.failure = request
        return Promise.resolve({ reply: {} })
      default:
        throw new Error(`gh: unknown host request ${String(request.op)}`)
    }
  }
}

/** The token as `gh auth status` shows it: its prefix, the rest starred. */
export function maskedToken(token: string): string {
  const prefix = token.slice(0, token.lastIndexOf('_') + 1)
  return prefix + '*'.repeat(token.length - prefix.length)
}

/**
 * A flag as the gh stream reads it, in text: a byte that is not UTF-8 goes over
 * as U+FFFD, which is what Go's JSON writes for one.
 */
function flagValue(value: FlagValue): util.JSONType {
  if (value instanceof PathSpec) return { path: lossyText(value.rawPath) }
  if (typeof value === 'string') return lossyText(value)
  return Array.isArray(value) ? value.map(flagValue) : value
}

/** Run one subcommand's mirage-rs body, answering what it asks. */
export async function runLeaf(
  leaf: string,
  accessor: GitHubAccount,
  _paths: PathSpec[],
  texts: string[],
  ctx: Context,
): Promise<CommandFnResult> {
  const config = accessor.config
  const stream = await openGhStream(
    {
      leaf,
      flags: Object.fromEntries(
        Object.entries(ctx.flags).map(([name, value]) => [name, flagValue(value)]),
      ),
      texts: texts.map(lossyText),
      cwd: lossyText(ctx.cwd.virtual),
      repo: config.repo ?? null,
      branch: config.branch ?? null,
      token_mask: config.token === undefined ? APP_TOKEN_MASK : maskedToken(config.token),
      base_url: config.baseUrl ?? null,
      version: VERSION,
      argv_len: ctx.argv?.length ?? 0,
      argv: (ctx.argv ?? []).map(lossyText),
      value_flag: ctx.spec !== undefined && setsValueFlag(ctx.spec, ctx.argv ?? []),
    },
    ctx.signal,
  )
  const host = new GhHost(accessor, ctx)
  const output: Uint8Array[] = []
  let status = 0
  try {
    for await (const chunk of serveRequests(stream, host, ctx.signal)) output.push(chunk)
    status = stream.status()
  } finally {
    stream.close()
  }
  const failure = host.failure
  if (failure === null) {
    return [concat(output), new IOResult({ exitCode: status, stderr: concat(host.stderr) })]
  }
  const said = failure.message as string
  const message =
    failure.kind === 'usage' && ctx.spec !== undefined
      ? cobraRefusal(said, `gh ${leaf}`, ctx.spec)
      : said.endsWith('\n')
        ? said
        : `${said}\n`
  return [
    concat(output),
    new IOResult({ exitCode: failure.code as number, stderr: ENCODER.encode(message) }),
  ]
}
