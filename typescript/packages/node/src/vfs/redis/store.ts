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

import { randomUUID } from 'node:crypto'
import {
  APPEND_STAGE_SCRIPT,
  COMMIT_STAGE_SCRIPT,
  READ_FILES_SCRIPT,
  READ_WINDOWS_SCRIPT,
  SCAN_COUNT,
  STAGE_TTL,
  TRUNCATE_SCRIPT,
} from '@struktoai/mirage-core/vfs/redis/constants'
import { escapeGlob } from '@struktoai/mirage-core/vfs/redis/store'
import type {
  RedisRestore,
  RedisStat,
  RedisStoreLike,
} from '@struktoai/mirage-core/vfs/redis/store'
import { compareCodePoints } from '@struktoai/mirage-core/utils/sort'
import type { RedisClientType } from 'redis'
import { connectRedis } from '../../optional_peer.ts'

export interface RedisStoreOptions {
  url?: string
  client?: RedisClientType
  keyPrefix?: string
}

export class RedisStore implements RedisStoreLike {
  readonly url: string
  readonly keyPrefix: string
  private readonly providedClient: RedisClientType | null
  private clientPromise: Promise<RedisClientType> | null = null

  constructor(options: RedisStoreOptions = {}) {
    this.url = options.url ?? 'redis://localhost:6379/0'
    this.keyPrefix = options.keyPrefix ?? 'mirage:fs:'
    this.providedClient = options.client ?? null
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

  async client(): Promise<RedisClientType> {
    if (this.providedClient !== null) return this.providedClient
    if (this.clientPromise === null) {
      const pending = connectRedis(this.url, 'RedisVFS / RedisFileCacheStore', () => {
        if (this.clientPromise === pending) this.clientPromise = null
      }).then(async (c) => {
        await c.sAdd(this.dk(), '/')
        return c
      })
      this.clientPromise = pending
    }
    return this.clientPromise
  }

  async getFile(path: string): Promise<Uint8Array | null> {
    const c = await this.client()
    const typed = c as unknown as {
      withTypeMapping: (m: Record<number, unknown>) => {
        get: (k: string) => Promise<Buffer | null>
      }
    }
    const mod = (await import('redis')) as unknown as {
      RESP_TYPES: { readonly BLOB_STRING: number }
    }
    const blob = mod.RESP_TYPES.BLOB_STRING
    const mapping: Record<number, unknown> = { [blob]: Buffer }
    const raw = await typed.withTypeMapping(mapping).get(this.fk(path))
    if (raw === null) return null
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }

  async getFiles(
    paths: readonly string[],
    limit: number,
    room: number | null,
  ): Promise<(Uint8Array | null)[]> {
    if (paths.length === 0) return []
    const c = await this.client()
    const mod = (await import('redis')) as unknown as {
      RESP_TYPES: { readonly BLOB_STRING: number }
    }
    const typed = c as unknown as {
      withTypeMapping: (m: Record<number, unknown>) => {
        eval: (
          script: string,
          options: { keys: string[]; arguments: string[] },
        ) => Promise<(Buffer | null)[]>
      }
    }
    const mapping: Record<number, unknown> = { [mod.RESP_TYPES.BLOB_STRING]: Buffer }
    const replies = await typed.withTypeMapping(mapping).eval(READ_FILES_SCRIPT, {
      keys: paths.map((p) => this.fk(p)),
      arguments: [String(limit), room === null ? '' : String(room)],
    })
    return replies.map((raw) =>
      raw === null ? null : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    )
  }

  /**
   * A byte window of a stored file, or null when the key is absent.
   *
   * `GETRANGE` slices server-side, so a window costs the window rather than
   * the whole value on the wire. Its bounds are inclusive and `-1` means the
   * last byte, which is how "to the end" is spelled.
   *
   * `EXISTS` rides along because `GETRANGE` answers an empty string for a
   * missing key, for an empty file and for a window past the end alike;
   * without it a read of a deleted path would return an empty buffer instead
   * of throwing. The two are issued together rather than through `MULTI`,
   * which drops the Buffer type mapping and hands back a lossy string:
   * node-redis pipelines commands issued in the same tick, so this is still
   * one round trip.
   *
   * @param path mount-relative path of the file
   * @param offset first byte to read
   * @param size how many bytes, or null for the rest
   */
  async getWindows(
    paths: readonly string[],
    offset: number,
    size: number,
    lengths: readonly number[],
  ): Promise<[number, Uint8Array][]> {
    if (paths.length === 0) return []
    const c = await this.client()
    const mod = (await import('redis')) as unknown as {
      RESP_TYPES: { readonly BLOB_STRING: number }
    }
    const typed = c as unknown as {
      withTypeMapping: (m: Record<number, unknown>) => {
        eval: (
          script: string,
          options: { keys: string[]; arguments: string[] },
        ) => Promise<[number, Buffer][]>
      }
    }
    const mapping: Record<number, unknown> = { [mod.RESP_TYPES.BLOB_STRING]: Buffer }
    const replies = await typed.withTypeMapping(mapping).eval(READ_WINDOWS_SCRIPT, {
      keys: paths.map((p) => this.fk(p)),
      arguments: [String(offset), String(offset + size - 1), ...lengths.map(String)],
    })
    return replies.map(([length, raw]) => [
      length,
      new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
    ])
  }

  async getFileRange(
    path: string,
    offset: number,
    size: number | null,
  ): Promise<Uint8Array | null> {
    const c = await this.client()
    const key = this.fk(path)
    // GETRANGE 0 -1 means the whole value, not an empty window.
    if (size === 0) return (await c.exists(key)) === 0 ? null : new Uint8Array(0)
    const mod = (await import('redis')) as unknown as {
      RESP_TYPES: { readonly BLOB_STRING: number }
    }
    const typed = c as unknown as {
      withTypeMapping: (m: Record<number, unknown>) => {
        getRange: (k: string, s: number, e: number) => Promise<Buffer>
      }
      exists: (k: string) => Promise<number>
    }
    const mapping: Record<number, unknown> = { [mod.RESP_TYPES.BLOB_STRING]: Buffer }
    const end = size === null ? -1 : offset + size - 1
    const [exists, raw] = await Promise.all([
      typed.exists(key),
      typed.withTypeMapping(mapping).getRange(key, offset, end),
    ])
    if (exists === 0) return null
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }

  async setFile(path: string, data: Uint8Array): Promise<void> {
    const c = await this.client()
    await c.set(this.fk(path), Buffer.from(data.buffer, data.byteOffset, data.byteLength))
  }

  async setFiles(files: readonly (readonly [string, Uint8Array])[], ts: string): Promise<void> {
    const c = await this.client()
    const pipe = c.multi()
    for (const [path, data] of files) {
      pipe.set(this.fk(path), Buffer.from(data.buffer, data.byteOffset, data.byteLength))
      pipe.set(this.mk(path), ts)
    }
    await pipe.exec()
  }

  async appendFile(path: string, data: Uint8Array): Promise<void> {
    const c = await this.client()
    await c.append(this.fk(path), Buffer.from(data.buffer, data.byteOffset, data.byteLength))
  }

  async setFileRange(path: string, offset: number, data: Uint8Array): Promise<void> {
    const c = await this.client()
    await c.setRange(
      this.fk(path),
      offset,
      Buffer.from(data.buffer, data.byteOffset, data.byteLength),
    )
  }

  async openStage(path: string): Promise<string> {
    const stage = `${this.keyPrefix}tmp:${path}:${randomUUID()}`
    const c = await this.client()
    await c.set(stage, '', { EX: STAGE_TTL })
    return stage
  }

  async appendStage(stage: string, data: Uint8Array): Promise<boolean> {
    const c = await this.client()
    return (
      (await c.eval(APPEND_STAGE_SCRIPT, {
        keys: [stage],
        arguments: [Buffer.from(data.buffer, data.byteOffset, data.byteLength), String(STAGE_TTL)],
      })) === 1
    )
  }

  async commitStage(stage: string, path: string, ts: string, size: number): Promise<boolean> {
    const c = await this.client()
    return (
      (await c.eval(COMMIT_STAGE_SCRIPT, {
        keys: [stage, this.fk(path), this.mk(path)],
        arguments: [ts, String(size)],
      })) === 1
    )
  }

  async dropStage(stage: string): Promise<void> {
    const c = await this.client()
    await c.del(stage)
  }

  async truncateFile(
    path: string,
    length: number,
    modified: string,
    noCreate = false,
  ): Promise<boolean> {
    const c = await this.client()
    return (
      (await c.eval(TRUNCATE_SCRIPT, {
        keys: [this.fk(path), this.mk(path)],
        arguments: [String(length), modified, noCreate ? '1' : '0'],
      })) === 1
    )
  }

  async delFile(path: string): Promise<void> {
    const c = await this.client()
    await c.del(this.fk(path))
  }

  async hasFile(path: string): Promise<boolean> {
    const c = await this.client()
    return (await c.exists(this.fk(path))) > 0
  }

  async *scanFiles(prefix: string): AsyncIterable<string> {
    const client = await this.client()
    const head = this.fk('')
    for await (const page of client.scanIterator({
      MATCH: escapeGlob(head + prefix) + '*',
      COUNT: SCAN_COUNT,
    })) {
      for (const key of Array.isArray(page) ? page : [page]) yield key.slice(head.length)
    }
  }

  async *scanPaths(prefix: string): AsyncIterable<[string, boolean]> {
    for await (const path of this.scanFiles(prefix)) yield [path, false]
    const client = await this.client()
    for await (const page of client.sScanIterator(this.dk(), {
      MATCH: escapeGlob(prefix) + '*',
      COUNT: SCAN_COUNT,
    })) {
      for (const key of page) yield [key, true]
    }
  }

  async listFiles(prefix = ''): Promise<string[]> {
    const result: string[] = []
    for await (const path of this.scanFiles(prefix)) result.push(path)
    return result.sort(compareCodePoints)
  }

  async fileLen(path: string): Promise<number> {
    const c = await this.client()
    return c.strLen(this.fk(path))
  }

  async sumLengths(paths: readonly string[]): Promise<number> {
    const client = await this.client()
    const sizes = await Promise.all(paths.map((path) => client.strLen(this.fk(path))))
    return sizes.reduce((sum, size) => sum + size, 0)
  }

  async hasDir(path: string): Promise<boolean> {
    if (path === '/') return true
    const c = await this.client()
    return (await c.sIsMember(this.dk(), path)) === 1
  }

  async addDir(path: string): Promise<void> {
    const c = await this.client()
    await c.sAdd(this.dk(), path)
  }

  async removeDir(path: string): Promise<void> {
    const c = await this.client()
    await c.sRem(this.dk(), path)
  }

  async listDirs(): Promise<Set<string>> {
    const c = await this.client()
    const members = await c.sMembers(this.dk())
    return new Set(['/', ...members])
  }

  async getModified(path: string): Promise<string | null> {
    const c = await this.client()
    return c.get(this.mk(path))
  }

  async setModified(path: string, ts: string): Promise<void> {
    const c = await this.client()
    await c.set(this.mk(path), ts)
  }

  async delModified(path: string): Promise<void> {
    const c = await this.client()
    await c.del(this.mk(path))
  }

  async getAttrs(path: string): Promise<Record<string, string>> {
    const c = await this.client()
    const raw = await c.hGetAll(this.ak(path))
    return { ...raw }
  }

  /**
   * The attributes, length and modified time of many paths. node-redis
   * pipelines commands issued in the same tick, so this is one round trip.
   */
  async infoMemory(): Promise<string> {
    const c = await this.client()
    return c.info('memory')
  }

  async statMany(
    paths: readonly (readonly [string, boolean])[],
  ): Promise<[Record<string, string>, number | null, string | null][]> {
    const c = await this.client()
    return Promise.all(
      paths.map(
        async ([path, isDir]): Promise<[Record<string, string>, number | null, string | null]> => {
          const [raw, size, modified] = await Promise.all([
            c.hGetAll(this.ak(path)),
            isDir ? null : c.strLen(this.fk(path)),
            c.get(this.mk(path)),
          ])
          return [{ ...raw }, size, modified]
        },
      ),
    )
  }

  async statManyAt(paths: readonly string[]): Promise<RedisStat[]> {
    if (paths.length === 0) return []
    const client = await this.client()
    const pipe = client.multi()
    for (const path of paths) {
      pipe
        .sIsMember(this.dk(), path)
        .exists(this.fk(path))
        .hGetAll(this.ak(path))
        .strLen(this.fk(path))
        .get(this.mk(path))
    }
    const replies: readonly unknown[] = await pipe.execAsPipeline()
    if (replies.length !== 5 * paths.length) throw new Error('redis: incomplete stat pipeline')
    let at = 0
    return paths.map((path) => {
      const isDir = replies[at++]
      const isFile = Number(replies[at++])
      const raw = replies[at++] as Record<string, string>
      const size = replies[at++] as number
      const modified = replies[at++] as string | null
      return [path === '/' || isDir === 1, isFile > 0, { ...raw }, size, modified]
    })
  }

  async statAt(path: string): Promise<RedisStat> {
    const [stat] = await this.statManyAt([path])
    if (stat === undefined) throw new Error('redis: missing stat reply')
    return stat
  }

  async setAttrs(path: string, fields: Record<string, string>): Promise<void> {
    const c = await this.client()
    await c.hSet(this.ak(path), fields)
  }

  async delAttrs(path: string): Promise<void> {
    const c = await this.client()
    await c.del(this.ak(path))
  }

  private async scanKeys(pattern: string): Promise<string[]> {
    const c = await this.client()
    const keys: string[] = []
    for await (const k of c.scanIterator({ MATCH: pattern, COUNT: SCAN_COUNT })) {
      if (Array.isArray(k)) for (const item of k) keys.push(item)
      else keys.push(k)
    }
    return keys
  }

  async listAttrs(): Promise<Record<string, Record<string, string>>> {
    const c = await this.client()
    const head = `${this.keyPrefix}attrs:`
    const out: Record<string, Record<string, string>> = {}
    for (const key of await this.scanKeys(`${escapeGlob(head)}*`)) {
      out[key.slice(head.length)] = { ...(await c.hGetAll(key)) }
    }
    return out
  }

  async listModified(): Promise<Record<string, string>> {
    const c = await this.client()
    const head = `${this.keyPrefix}modified:`
    const out: Record<string, string> = {}
    for (const key of await this.scanKeys(`${escapeGlob(head)}*`)) {
      const val = await c.get(key)
      if (val !== null) out[key.slice(head.length)] = val
    }
    return out
  }

  async restore(state: RedisRestore): Promise<void> {
    const c = await this.client()
    const pipe = c.multi()
    for (const [path, data] of Object.entries(state.files)) {
      pipe.set(this.fk(path), Buffer.from(data.buffer, data.byteOffset, data.byteLength))
    }
    for (const dir of state.dirs) pipe.sAdd(this.dk(), dir)
    for (const [path, fields] of Object.entries(state.attrs)) {
      if (Object.keys(fields).length > 0) pipe.hSet(this.ak(path), fields)
    }
    for (const [path, ts] of Object.entries(state.modified)) pipe.set(this.mk(path), ts)
    await pipe.exec()
  }

  async clear(): Promise<void> {
    const c = await this.client()
    const p = escapeGlob(this.keyPrefix)
    for (const pattern of [`${p}file:*`, `${p}tmp:*`, `${p}modified:*`, `${p}attrs:*`]) {
      const keys = await this.scanKeys(pattern)
      if (keys.length > 0) await c.del(keys)
    }
    await c.del(this.dk())
  }

  async close(): Promise<void> {
    if (this.providedClient !== null) return
    if (this.clientPromise === null) return
    const c = await this.clientPromise
    const typed = c as unknown as { destroy?: () => void }
    if (typeof typed.destroy === 'function') typed.destroy()
    else if (c.isOpen) await c.quit()
    this.clientPromise = null
  }
}
