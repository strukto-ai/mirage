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

import {
  COMMIT_STAGE_SCRIPT,
  KEY_BATCH,
  READ_FILES_SCRIPT,
  READ_WINDOWS_SCRIPT,
  SCAN_COUNT,
  STAGE_TTL,
  TRUNCATE_SCRIPT,
} from '@struktoai/mirage-core/vfs/redis/constants'
import type {
  RedisRestore,
  RedisStat,
  RedisStoreLike,
} from '@struktoai/mirage-core/vfs/redis/store'
import type { JsonValue } from '@struktoai/mirage-core/types'
import { decodeBase64 } from '@struktoai/mirage-core/utils/base64'
import { escapeGlob } from '@struktoai/mirage-core/vfs/redis/store'
import { rstripSlash } from '@struktoai/mirage-core/utils/slash'
import { compareCodePoints } from '@struktoai/mirage-core/utils/sort'

// Upstash caps one REST request at 10 MB on every plan, so a file above this
// goes out as one SET followed by APPENDs, each under the cap with headroom,
// and a DEL or a pipeline is packed to the same budget by serialized size,
// with KEY_BATCH keys as a ceiling on top for a reply that has to fit too.
const DEFAULT_MAX_REQUEST_BYTES = 8 * 1024 * 1024

export interface UpstashRedisStoreOptions {
  /**
   * The redis url the Upstash console prints,
   * `rediss://default:<token>@<name>.upstash.io:6379`, which is the url the
   * node and python mounts take; or the REST url, `https://<name>.upstash.io`,
   * with `token` beside it.
   */
  url: string
  /**
   * The REST token. Required with a REST url; a redis url carries it as its
   * password. Read-only tokens cannot SCAN, which readdir needs.
   */
  token?: string
  keyPrefix?: string
  fetchImpl?: typeof fetch
  maxRequestBytes?: number
}

interface RestTarget {
  base: string
  token: string
}

type CommandArg = string | number

/**
 * Move a block from its own key to a stage's end once the stage's expiry is
 * put off, so a stage that expired is never made again without one. KEYS:
 * stage, block. ARGV: the seconds the stage keeps. Returns 0, with the block
 * dropped and nothing added, once the stage expired.
 */
export const STAGE_BLOCK_SCRIPT = `
local block = redis.call('GET', KEYS[2])
redis.call('DEL', KEYS[2])
if not block or redis.call('EXPIRE', KEYS[1], ARGV[1]) == 0 then return 0 end
redis.call('APPEND', KEYS[1], block)
return 1
`

/**
 * Where the requests go and what they carry. Upstash hands out one secret
 * that is both the database password and the REST token, so the redis url
 * the node and python mounts take names the REST listener too: `https://`
 * on the same host, with the password as the bearer token. A REST url needs
 * `token` beside it, which is the form a serverless-redis-http front takes,
 * since its token is its own setting and not a redis password. No message
 * echoes the url, because a redis url carries the secret.
 */
function restTarget(options: UpstashRedisStoreOptions): RestTarget {
  if (typeof options.url !== 'string' || options.url === '') {
    throw new Error(
      'redis: url is required, the redis url or the REST url from the Upstash console',
    )
  }
  let parsed: URL
  try {
    parsed = new URL(options.url)
  } catch {
    throw new Error('redis: url must be a redis:// or rediss:// url, or an https:// REST url')
  }
  if (parsed.protocol === 'redis:' || parsed.protocol === 'rediss:') {
    const token =
      parsed.password === '' ? (options.token ?? '') : decodeURIComponent(parsed.password)
    if (token === '') {
      throw new Error(
        'redis: a redis url needs its password, which the Upstash console prints as the token; ' +
          'put it in the url or pass it as token',
      )
    }
    return { base: `https://${parsed.hostname}`, token }
  }
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
    if (typeof options.token !== 'string' || options.token === '') {
      throw new Error('redis: token is required, the database REST token from the Upstash console')
    }
    return { base: rstripSlash(options.url), token: options.token }
  }
  throw new Error('redis: url must be a redis:// or rediss:// url, or an https:// REST url')
}

function unwrap(payload: JsonValue): JsonValue {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('upstash: reply is not an object')
  }
  const error = payload.error
  if (typeof error === 'string') throw new Error(`upstash: ${error}`)
  return payload.result ?? null
}

function expectString(value: JsonValue, command: string): string {
  if (typeof value !== 'string') throw new Error(`upstash: ${command} did not answer a string`)
  return value
}

function expectStrings(value: JsonValue, command: string): string[] {
  if (!Array.isArray(value)) throw new Error(`upstash: ${command} did not answer an array`)
  return value.map((item) => expectString(item, command))
}

/**
 * Splits `items` into runs whose JSON array stays within `limit` UTF-8 bytes
 * and KEY_BATCH entries. An item that alone outgrows the limit still goes out,
 * on its own, so the server is the one to refuse it rather than a silent drop.
 */
function packJson<T>(items: readonly T[], limit: number): T[][] {
  const utf8 = new TextEncoder()
  const runs: T[][] = []
  let run: T[] = []
  let bytes = 2
  for (const item of items) {
    const size = utf8.encode(JSON.stringify(item)).byteLength + 1
    if (run.length > 0 && (run.length >= KEY_BATCH || bytes + size > limit)) {
      runs.push(run)
      run = []
      bytes = 2
    }
    run.push(item)
    bytes += size
  }
  if (run.length > 0) runs.push(run)
  return runs
}

function pairsToRecord(flat: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i + 1 < flat.length; i += 2) {
    out[flat[i] ?? ''] = flat[i + 1] ?? ''
  }
  return out
}

/**
 * The redis keyspace over Upstash's REST API, so a browser page can mount
 * redis with no socket. Anything that answers that API serves: Upstash
 * itself, or serverless-redis-http in front of any redis. It is configured
 * with the same redis url as the node and python mounts (see `restTarget`).
 *
 * Bytes need care, because a JSON command array carries UTF-8 strings and
 * nothing else. Writes therefore use the path form, `POST /set/<key>` with
 * the raw body as the last argument, and reads ask for `Upstash-Encoding:
 * base64`, which encodes every bulk string in the reply. Both keep the stored
 * value byte-identical to what the node and python stores write, so one
 * database serves all three runtimes. The one thing the path form cannot
 * carry is an empty body, which the server reads as a missing argument, so an
 * empty file is written through the JSON form instead.
 */
export class UpstashRedisStore implements RedisStoreLike {
  readonly url: string
  readonly keyPrefix: string
  private readonly token: string
  private readonly fetchImpl: typeof fetch
  private readonly maxRequestBytes: number
  private rootSeeded: Promise<void> | null = null

  constructor(options: UpstashRedisStoreOptions) {
    const target = restTarget(options)
    this.url = target.base
    this.token = target.token
    this.keyPrefix = options.keyPrefix ?? 'mirage:fs:'
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis)
    const limit = options.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new Error('redis: maxRequestBytes must be a positive integer')
    }
    this.maxRequestBytes = limit
  }

  fk(path: string): string {
    return `${this.keyPrefix}file:${path}`
  }

  dk(): string {
    return `${this.keyPrefix}dir`
  }

  mk(path: string): string {
    return `${this.keyPrefix}modified:${path}`
  }

  ak(path: string): string {
    return `${this.keyPrefix}attrs:${path}`
  }

  // The root directory marker goes out before the first request, once.
  // The node store writes it on connect and Python's store answers the
  // root without it; a page has no connection, so the first request is
  // the moment.
  private async request(
    path: string,
    body: BodyInit,
    contentType: string,
    base64: boolean,
  ): Promise<JsonValue> {
    this.rootSeeded ??= this.send(
      '',
      JSON.stringify(['SADD', this.dk(), '/']),
      'application/json',
      false,
    ).then((reply) => {
      unwrap(reply)
    })
    await this.rootSeeded
    return this.send(path, body, contentType, base64)
  }

  private async send(
    path: string,
    body: BodyInit,
    contentType: string,
    base64: boolean,
  ): Promise<JsonValue> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      'Content-Type': contentType,
    }
    if (base64) headers['Upstash-Encoding'] = 'base64'
    let response: Response
    try {
      response = await this.fetchImpl(`${this.url}${path}`, { method: 'POST', headers, body })
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      throw new Error(
        `upstash: cannot reach ${this.url} (${reason}); a page needs a REST listener at this ` +
          'host, Upstash itself or serverless-redis-http in front of the redis',
      )
    }
    const text = await response.text()
    let payload: JsonValue
    try {
      payload = JSON.parse(text) as JsonValue
    } catch {
      throw new Error(`upstash: HTTP ${String(response.status)} with a non-JSON body`)
    }
    if (!response.ok) {
      const message =
        payload !== null &&
        typeof payload === 'object' &&
        !Array.isArray(payload) &&
        typeof payload.error === 'string'
          ? payload.error
          : text
      throw new Error(`upstash: HTTP ${String(response.status)}: ${message}`)
    }
    return payload
  }

  private async command(args: readonly CommandArg[], base64 = false): Promise<JsonValue> {
    return unwrap(await this.request('', JSON.stringify(args), 'application/json', base64))
  }

  private async pipeline(
    commands: readonly (readonly CommandArg[])[],
    base64 = false,
  ): Promise<JsonValue[]> {
    const replies: JsonValue[] = []
    for (const run of packJson(commands, this.maxRequestBytes)) {
      const payload = await this.request(
        '/pipeline',
        JSON.stringify(run),
        'application/json',
        base64,
      )
      if (!Array.isArray(payload)) throw new Error('upstash: pipeline did not answer an array')
      for (const item of payload) replies.push(unwrap(item))
    }
    return replies
  }

  private async raw(
    command: 'set' | 'setex' | 'append' | 'setrange',
    key: string,
    data: Uint8Array,
    args: readonly string[] = [],
  ): Promise<void> {
    const rest = args.map((arg) => `/${encodeURIComponent(arg)}`).join('')
    unwrap(
      await this.request(
        `/${command}/${encodeURIComponent(key)}${rest}`,
        data as BodyInit,
        'application/octet-stream',
        false,
      ),
    )
  }

  private static expectInteger(reply: JsonValue | undefined, command: string): number {
    if (typeof reply !== 'number') throw new Error(`upstash: ${command} did not answer an integer`)
    return reply
  }

  private async integer(args: readonly CommandArg[]): Promise<number> {
    return UpstashRedisStore.expectInteger(await this.command(args), String(args[0]))
  }

  private async *scanKeys(pattern: string, set?: string): AsyncIterable<string> {
    const command = set === undefined ? ['SCAN'] : ['SSCAN', set]
    let cursor = '0'
    do {
      const reply = await this.command([...command, cursor, 'MATCH', pattern, 'COUNT', SCAN_COUNT])
      if (!Array.isArray(reply) || reply.length !== 2) {
        throw new Error('upstash: SCAN did not answer a cursor and a page')
      }
      cursor = expectString(reply[0] ?? null, 'SCAN')
      for (const key of expectStrings(reply[1] ?? null, 'SCAN')) yield key
    } while (cursor !== '0')
  }

  private async scan(pattern: string): Promise<string[]> {
    const keys: string[] = []
    for await (const key of this.scanKeys(pattern)) keys.push(key)
    return keys
  }

  async *scanFiles(prefix: string): AsyncIterable<string> {
    const head = this.fk('')
    for await (const key of this.scanKeys(escapeGlob(head + prefix) + '*')) {
      yield key.slice(head.length)
    }
  }

  async *scanPaths(prefix: string): AsyncIterable<[string, boolean]> {
    for await (const path of this.scanFiles(prefix)) yield [path, false]
    for await (const key of this.scanKeys(escapeGlob(prefix) + '*', this.dk())) yield [key, true]
  }

  async getFile(path: string): Promise<Uint8Array | null> {
    const reply = await this.command(['GET', this.fk(path)], true)
    if (reply === null) return null
    return decodeBase64(expectString(reply, 'GET'))
  }

  async getFiles(
    paths: readonly string[],
    limit: number,
    room: number | null,
  ): Promise<(Uint8Array | null)[]> {
    const keys = paths.map((p) => this.fk(p))
    const found: (Uint8Array | null)[] = []
    let left = room
    for (const run of this.evalRuns(READ_FILES_SCRIPT, keys, [limit, room ?? ''])) {
      const reply = await this.command(
        ['EVAL', READ_FILES_SCRIPT, run.length, ...run, limit, left ?? ''],
        true,
      )
      if (!Array.isArray(reply)) throw new Error('upstash: EVAL did not answer an array')
      for (const item of reply) {
        const data = item === null ? null : decodeBase64(expectString(item, 'EVAL'))
        found.push(data)
        if (left !== null && data !== null) left -= data.byteLength
      }
    }
    return found
  }

  async getWindows(
    paths: readonly string[],
    offset: number,
    size: number,
    lengths: readonly number[],
  ): Promise<[number, Uint8Array][]> {
    const items = paths.map((p, i): [string, number] => [this.fk(p), lengths[i] ?? 0])
    const span = [offset, offset + size - 1]
    const found: [number, Uint8Array][] = []
    for (const run of this.evalRuns(READ_WINDOWS_SCRIPT, items, span)) {
      const keys = run.map(([key]) => key)
      const expected = run.map(([, length]) => length)
      const reply = await this.command(
        ['EVAL', READ_WINDOWS_SCRIPT, run.length, ...keys, ...span, ...expected],
        true,
      )
      if (!Array.isArray(reply)) throw new Error('upstash: EVAL did not answer an array')
      for (const item of reply) {
        const [length, data] = Array.isArray(item) ? item : []
        found.push([Number(length), decodeBase64(expectString(data ?? null, 'EVAL'))])
      }
    }
    return found
  }

  /**
   * `items` (keys, or keys with their own arguments) split into runs, so an
   * `EVAL` of `script` with one run and `args` stays within `maxRequestBytes`
   * and KEY_BATCH keys.
   */
  private evalRuns<T>(
    script: string,
    items: readonly T[],
    args: readonly (number | string)[],
  ): T[][] {
    const fixed = new TextEncoder().encode(JSON.stringify(['EVAL', script, items.length, ...args]))
    return packJson(items, this.maxRequestBytes - fixed.byteLength)
  }

  async getFileRange(
    path: string,
    offset: number,
    size: number | null,
  ): Promise<Uint8Array | null> {
    const key = this.fk(path)
    // GETRANGE 0 -1 means the whole value, not an empty window.
    if (size === 0) return (await this.integer(['EXISTS', key])) === 0 ? null : new Uint8Array(0)
    const end = size === null ? -1 : offset + size - 1
    const [exists, raw] = await this.pipeline(
      [
        ['EXISTS', key],
        ['GETRANGE', key, offset, end],
      ],
      true,
    )
    if (exists === 0) return null
    return decodeBase64(expectString(raw ?? null, 'GETRANGE'))
  }

  async setFile(path: string, data: Uint8Array): Promise<void> {
    const key = this.fk(path)
    if (data.byteLength === 0) {
      await this.command(['SET', key, ''])
      return
    }
    const limit = this.maxRequestBytes
    if (data.byteLength <= limit) {
      await this.raw('set', key, data)
      return
    }
    // A chunked write lands on a staging key and is renamed in only once every
    // chunk arrived, so a failed chunk never leaves a truncated file behind and
    // two writers of one path never interleave: the mount keeps the single-SET
    // semantics of the node and python stores.
    const staging = `${this.keyPrefix}tmp:${path}:${crypto.randomUUID()}`
    try {
      await this.raw('set', staging, data.subarray(0, limit))
      for (let offset = limit; offset < data.byteLength; offset += limit) {
        await this.raw('append', staging, data.subarray(offset, offset + limit))
      }
      await this.command(['RENAME', staging, key])
    } catch (err) {
      await this.command(['DEL', staging])
      throw err
    }
  }

  async setFiles(files: readonly (readonly [string, Uint8Array])[], ts: string): Promise<void> {
    // A request carries one file's raw bytes, so each lands on a staging key
    // first and one transaction renames them all in, with their times: a
    // reader sees every file or none, and a failed send leaves no file
    // changed. That transaction is one request, so a batch whose transaction
    // would pass the request limit is refused before any file is sent.
    const staged = files.map(
      ([path, data]) =>
        [path, data, `${this.keyPrefix}tmp:${path}:${crypto.randomUUID()}`] as const,
    )
    const body = JSON.stringify(
      staged.flatMap(([path, , staging]) => [
        ['RENAME', staging, this.fk(path)],
        ['SET', this.mk(path), ts],
      ]),
    )
    const size = new TextEncoder().encode(body).byteLength
    if (size > this.maxRequestBytes) {
      throw new Error(
        `upstash: a batch of ${String(files.length)} files commits in ${String(size)} bytes, past maxRequestBytes (${String(this.maxRequestBytes)})`,
      )
    }
    let sent = 0
    try {
      for (const [, data, staging] of staged) {
        sent += 1
        if (data.byteLength === 0) await this.command(['SET', staging, ''])
        else await this.raw('set', staging, data.subarray(0, this.maxRequestBytes))
        for (
          let offset = this.maxRequestBytes;
          offset < data.byteLength;
          offset += this.maxRequestBytes
        ) {
          await this.raw('append', staging, data.subarray(offset, offset + this.maxRequestBytes))
        }
      }
      const replies = await this.request('/multi-exec', body, 'application/json', false)
      if (!Array.isArray(replies)) throw new Error('upstash: multi-exec did not answer an array')
      for (const reply of replies) unwrap(reply)
    } catch (err) {
      const keys = staged.slice(0, sent).map(([, , staging]) => staging)
      for (const run of packJson(keys, this.maxRequestBytes - '"DEL",'.length)) {
        await this.command(['DEL', ...run])
      }
      throw err
    }
  }

  async appendFile(path: string, data: Uint8Array): Promise<void> {
    const key = this.fk(path)
    if (data.byteLength === 0) {
      await this.command(['APPEND', key, ''])
      return
    }
    for (let offset = 0; offset < data.byteLength; offset += this.maxRequestBytes) {
      await this.raw('append', key, data.subarray(offset, offset + this.maxRequestBytes))
    }
  }

  async setFileRange(path: string, offset: number, data: Uint8Array): Promise<void> {
    const key = this.fk(path)
    for (let at = 0; at < data.byteLength; at += this.maxRequestBytes) {
      await this.raw('setrange', key, data.subarray(at, at + this.maxRequestBytes), [
        String(offset + at),
      ])
    }
  }

  async openStage(path: string): Promise<string> {
    const stage = `${this.keyPrefix}tmp:${path}:${crypto.randomUUID()}`
    await this.command(['SET', stage, '', 'EX', STAGE_TTL])
    return stage
  }

  async appendStage(stage: string, data: Uint8Array): Promise<boolean> {
    // A script cannot take a request's raw bytes, so each piece lands on a
    // block key of its own that expires as the stage does, and one script
    // moves it to the stage's end once it has put the stage's expiry off.
    const block = `${stage}:block`
    for (let offset = 0; offset < data.byteLength; offset += this.maxRequestBytes) {
      await this.raw('setex', block, data.subarray(offset, offset + this.maxRequestBytes), [
        String(STAGE_TTL),
      ])
      const moved = await this.integer(['EVAL', STAGE_BLOCK_SCRIPT, 2, stage, block, STAGE_TTL])
      if (moved === 0) return false
    }
    return true
  }

  async commitStage(stage: string, path: string, ts: string, size: number): Promise<boolean> {
    return (
      (await this.command([
        'EVAL',
        COMMIT_STAGE_SCRIPT,
        3,
        stage,
        this.fk(path),
        this.mk(path),
        ts,
        size,
      ])) === 1
    )
  }

  async dropStage(stage: string): Promise<void> {
    await this.command(['DEL', stage, `${stage}:block`])
  }

  async truncateFile(
    path: string,
    length: number,
    modified: string,
    noCreate = false,
  ): Promise<boolean> {
    return (
      (await this.command([
        'EVAL',
        TRUNCATE_SCRIPT,
        2,
        this.fk(path),
        this.mk(path),
        length,
        modified,
        noCreate ? '1' : '0',
      ])) === 1
    )
  }

  async delFile(path: string): Promise<void> {
    await this.command(['DEL', this.fk(path)])
  }

  async hasFile(path: string): Promise<boolean> {
    return (await this.integer(['EXISTS', this.fk(path)])) > 0
  }

  async listFiles(prefix = ''): Promise<string[]> {
    const result: string[] = []
    for await (const path of this.scanFiles(prefix)) result.push(path)
    return result.sort(compareCodePoints)
  }

  fileLen(path: string): Promise<number> {
    return this.integer(['STRLEN', this.fk(path)])
  }

  async sumLengths(paths: readonly string[]): Promise<number> {
    const replies = await this.pipeline(paths.map((path) => ['STRLEN', this.fk(path)]))
    return paths.reduce(
      (sum, _, i) => sum + UpstashRedisStore.expectInteger(replies[i], 'STRLEN'),
      0,
    )
  }

  async hasDir(path: string): Promise<boolean> {
    return (await this.integer(['SISMEMBER', this.dk(), path])) === 1
  }

  async addDir(path: string): Promise<void> {
    await this.command(['SADD', this.dk(), path])
  }

  async removeDir(path: string): Promise<void> {
    await this.command(['SREM', this.dk(), path])
  }

  async listDirs(): Promise<Set<string>> {
    return new Set(expectStrings(await this.command(['SMEMBERS', this.dk()]), 'SMEMBERS'))
  }

  async getModified(path: string): Promise<string | null> {
    const reply = await this.command(['GET', this.mk(path)])
    return reply === null ? null : expectString(reply, 'GET')
  }

  async setModified(path: string, ts: string): Promise<void> {
    await this.command(['SET', this.mk(path), ts])
  }

  async delModified(path: string): Promise<void> {
    await this.command(['DEL', this.mk(path)])
  }

  async getAttrs(path: string): Promise<Record<string, string>> {
    return pairsToRecord(expectStrings(await this.command(['HGETALL', this.ak(path)]), 'HGETALL'))
  }

  /** The attributes, length and modified time of many paths, in one pipeline. */
  async infoMemory(): Promise<string> {
    return expectString(await this.command(['INFO', 'memory']), 'INFO')
  }

  async statMany(
    paths: readonly (readonly [string, boolean])[],
  ): Promise<[Record<string, string>, number | null, string | null][]> {
    const commands: CommandArg[][] = []
    for (const [path, isDir] of paths) {
      commands.push(['HGETALL', this.ak(path)])
      if (!isDir) commands.push(['STRLEN', this.fk(path)])
      commands.push(['GET', this.mk(path)])
    }
    const replies = await this.pipeline(commands)
    let at = 0
    return paths.map(([, isDir]) => {
      const raw = pairsToRecord(expectStrings(replies[at++] ?? null, 'HGETALL'))
      const size = isDir ? null : UpstashRedisStore.expectInteger(replies[at++], 'STRLEN')
      const modified = replies[at++] ?? null
      return [raw, size, modified === null ? null : expectString(modified, 'GET')]
    })
  }

  async statManyAt(paths: readonly string[]): Promise<RedisStat[]> {
    if (paths.length === 0) return []
    const commands: CommandArg[][] = []
    for (const path of paths) {
      commands.push(
        ['SISMEMBER', this.dk(), path],
        ['EXISTS', this.fk(path)],
        ['HGETALL', this.ak(path)],
        ['STRLEN', this.fk(path)],
        ['GET', this.mk(path)],
      )
    }
    const replies = await this.pipeline(commands)
    if (replies.length !== 5 * paths.length) throw new Error('redis: incomplete stat pipeline')
    let at = 0
    return paths.map(() => {
      const isDir = UpstashRedisStore.expectInteger(replies[at++], 'SISMEMBER')
      const isFile = UpstashRedisStore.expectInteger(replies[at++], 'EXISTS')
      const raw = pairsToRecord(expectStrings(replies[at++] ?? null, 'HGETALL'))
      const size = UpstashRedisStore.expectInteger(replies[at++], 'STRLEN')
      const modified = replies[at++] ?? null
      return [
        isDir === 1,
        isFile > 0,
        raw,
        size,
        modified === null ? null : expectString(modified, 'GET'),
      ]
    })
  }

  async statAt(path: string): Promise<RedisStat> {
    const [stat] = await this.statManyAt([path])
    if (stat === undefined) throw new Error('redis: missing stat reply')
    return stat
  }

  async setAttrs(path: string, fields: Record<string, string>): Promise<void> {
    const flat = Object.entries(fields).flat()
    if (flat.length === 0) return
    await this.command(['HSET', this.ak(path), ...flat])
  }

  async delAttrs(path: string): Promise<void> {
    await this.command(['DEL', this.ak(path)])
  }

  async listAttrs(): Promise<Record<string, Record<string, string>>> {
    const head = `${this.keyPrefix}attrs:`
    const keys = await this.scan(`${escapeGlob(head)}*`)
    const replies = await this.pipeline(keys.map((key) => ['HGETALL', key]))
    const out: Record<string, Record<string, string>> = {}
    keys.forEach((key, i) => {
      out[key.slice(head.length)] = pairsToRecord(expectStrings(replies[i] ?? null, 'HGETALL'))
    })
    return out
  }

  async listModified(): Promise<Record<string, string>> {
    const head = `${this.keyPrefix}modified:`
    const keys = await this.scan(`${escapeGlob(head)}*`)
    const replies = await this.pipeline(keys.map((key) => ['GET', key]))
    const out: Record<string, string> = {}
    keys.forEach((key, i) => {
      const reply = replies[i] ?? null
      if (reply !== null) out[key.slice(head.length)] = expectString(reply, 'GET')
    })
    return out
  }

  async restore(state: RedisRestore): Promise<void> {
    for (const [path, data] of Object.entries(state.files)) {
      await this.setFile(path, data)
    }
    const commands: CommandArg[][] = []
    for (const dir of state.dirs) commands.push(['SADD', this.dk(), dir])
    for (const [path, fields] of Object.entries(state.attrs)) {
      const flat = Object.entries(fields).flat()
      if (flat.length > 0) commands.push(['HSET', this.ak(path), ...flat])
    }
    for (const [path, ts] of Object.entries(state.modified)) {
      commands.push(['SET', this.mk(path), ts])
    }
    await this.pipeline(commands)
  }

  async clear(): Promise<void> {
    const p = escapeGlob(this.keyPrefix)
    for (const pattern of [`${p}file:*`, `${p}tmp:*`, `${p}modified:*`, `${p}attrs:*`]) {
      const keys = await this.scan(pattern)
      for (const run of packJson(keys, this.maxRequestBytes - '"DEL",'.length)) {
        await this.command(['DEL', ...run])
      }
    }
    await this.command(['DEL', this.dk()])
    this.rootSeeded = null
  }

  close(): Promise<void> {
    return Promise.resolve()
  }
}
