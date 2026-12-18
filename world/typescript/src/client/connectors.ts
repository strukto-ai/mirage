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

import { rstripSlash } from '../engine/slash.ts'
import { relativePath, type Connector } from './world.ts'

function location(root: string, scheme: string, count: number): [string, string] {
  const path = rstripSlash(root.startsWith(scheme) ? root.slice(scheme.length) : root)
  if (path.includes('://')) throw new Error('expected a ' + scheme + ' dataset location')
  const parts = relativePath(path).split('/')
  const names = parts.slice(0, count)
  if (names.length !== count || names.some((name) => !/^[A-Za-z0-9_.-]+$/.test(name))) {
    throw new Error('invalid ' + scheme + ' dataset location')
  }
  const prefix = parts.slice(count).join('/')
  return [names.join('/'), prefix ? prefix + '/' : '']
}

function relativeName(path: string, prefix: string): string {
  if (!path.startsWith(prefix)) throw new Error('storage returned an entry outside the dataset')
  return relativePath(path.slice(prefix.length))
}

function ordered(names: Iterable<string>): string[] {
  return Array.from(names, (name) => Buffer.from(name))
    .sort(Buffer.compare)
    .map((name) => name.toString())
}

interface Page {
  CommonPrefixes?: { Prefix?: string | undefined }[] | undefined
  Contents?: { Key?: string | undefined }[] | undefined
  IsTruncated?: boolean | undefined
  NextContinuationToken?: string | undefined
}

interface Storage {
  listObjectsV2(params: {
    Bucket: string
    Prefix: string
    Delimiter?: string
    ContinuationToken?: string
  }): Promise<Page>
  getObject(params: { Bucket: string; Key: string }): Promise<{
    Body?: { transformToByteArray(): Promise<Uint8Array> } | undefined
  }>
}

/** Load s3://bucket/prefix datasets with an existing AWS SDK v3 S3 instance. */
export class S3 implements Connector {
  readonly #client: Storage

  constructor(client: Storage) {
    this.#client = client
  }

  private async *pages(bucket: string, prefix: string, directories: boolean): AsyncGenerator<Page> {
    const seen = new Set<string>()
    let token: string | undefined
    for (;;) {
      const page = await this.#client.listObjectsV2({
        Bucket: bucket,
        Prefix: prefix,
        ...(directories ? { Delimiter: '/' } : {}),
        ...(token ? { ContinuationToken: token } : {}),
      })
      yield page
      if (!page.IsTruncated) return
      token = page.NextContinuationToken
      if (!token || seen.has(token)) throw new Error('invalid S3 continuation token')
      seen.add(token)
    }
  }

  async keys(root: string): Promise<string[]> {
    const [bucket, prefix] = location(root, 's3://', 1)
    const names = new Set<string>()
    for await (const page of this.pages(bucket, prefix, true)) {
      for (const item of page.CommonPrefixes ?? []) {
        names.add(relativeName((item.Prefix ?? '').replace(/\/$/, ''), prefix))
      }
    }
    return ordered(names)
  }

  async read(root: string): Promise<Record<string, Uint8Array>> {
    const [bucket, prefix] = location(root, 's3://', 1)
    const files = new Map<string, Uint8Array>()
    for await (const page of this.pages(bucket, prefix, false)) {
      for (const item of page.Contents ?? []) {
        const key = item.Key ?? ''
        if (key.endsWith('/')) continue
        const name = relativeName(key, prefix)
        const response = await this.#client.getObject({ Bucket: bucket, Key: key })
        if (!response.Body) throw new Error('missing S3 object body')
        files.set(name, await response.Body.transformToByteArray())
      }
    }
    if (!files.size) throw new Error('no files under the selected S3 prefix')
    return Object.fromEntries(files)
  }
}

function encoded(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

/** Read Simworld folders from a Hugging Face dataset repository. */
export class HuggingFace implements Connector {
  readonly #endpoint: string
  readonly #revision: string
  readonly #timeoutMs: number
  readonly #headers: Record<string, string>
  readonly #commits = new Map<string, { sha: Promise<string>; signal: AbortSignal }>()

  constructor(
    options: { endpoint?: string; revision?: string; token?: string; timeoutMs?: number } = {},
  ) {
    this.#timeoutMs = options.timeoutMs ?? 300_000
    if (
      !Number.isInteger(this.#timeoutMs) ||
      this.#timeoutMs < 1 ||
      this.#timeoutMs > 2_147_483_647
    )
      throw new RangeError('timeoutMs must be an integer from 1 to 2147483647')
    this.#endpoint = rstripSlash(options.endpoint ?? 'https://huggingface.co')
    this.#revision = encodeURIComponent(relativePath(options.revision ?? 'main'))
    this.#headers = options.token ? { Authorization: 'Bearer ' + options.token } : {}
  }

  private async request(url: string, signal: AbortSignal): Promise<Response> {
    const response = await fetch(url, { headers: this.#headers, signal })
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error('Hub dataset request failed with status ' + String(response.status))
    }
    return response
  }

  private async resolve(repo: string, signal: AbortSignal): Promise<string> {
    const url =
      this.#endpoint + '/api/datasets/' + repo + '/revision/' + this.#revision + '?expand=sha'
    const { sha } = (await (await this.request(url, signal)).json()) as { sha?: string }
    if (!sha || !/^[0-9a-fA-F]{40}$/.test(sha))
      throw new Error('Hub dataset has no valid commit SHA')
    return sha
  }

  private async commit(repo: string, signal: AbortSignal): Promise<string> {
    const cached = this.#commits.get(repo)
    if (cached) {
      try {
        return await cached.sha
      } catch (error) {
        if (!cached.signal.aborted) throw error
        signal.throwIfAborted()
        return this.commit(repo, signal)
      }
    }
    const sha = this.resolve(repo, signal).catch((error: unknown) => {
      this.#commits.delete(repo)
      throw error
    })
    this.#commits.set(repo, { sha, signal })
    return sha
  }

  private async *entries(
    repo: string,
    sha: string,
    prefix: string,
    directories: boolean,
    signal: AbortSignal,
  ): AsyncGenerator<string> {
    const suffix = prefix ? '/' + encoded(prefix.slice(0, -1)) : ''
    const url = new URL(this.#endpoint + '/api/datasets/' + repo + '/tree/' + sha + suffix)
    url.searchParams.set('recursive', String(!directories))
    const kind = directories ? 'directory' : 'file'
    const seen = new Set<string>()
    for (;;) {
      const response = await this.request(url.toString(), signal)
      const rows = (await response.json()) as { type: string; path: string }[]
      for (const row of rows) {
        if (row.type === kind) yield relativeName(row.path, prefix)
      }
      const link = response.headers.get('link')?.match(/<([^>]+)>\s*;\s*rel="?next"?/i)?.[1]
      if (!link) return
      const cursor = new URL(link, url).searchParams.get('cursor')
      if (!cursor || seen.has(cursor)) throw new Error('invalid Hub pagination cursor')
      seen.add(cursor)
      url.searchParams.set('cursor', cursor)
    }
  }

  async keys(root: string): Promise<string[]> {
    const [repo, prefix] = location(root, 'hf://datasets/', 2)
    const signal = AbortSignal.timeout(this.#timeoutMs)
    const sha = await this.commit(repo, signal)
    const names: string[] = []
    for await (const name of this.entries(repo, sha, prefix, true, signal)) names.push(name)
    return ordered(names)
  }

  async read(root: string): Promise<Record<string, Uint8Array>> {
    const [repo, prefix] = location(root, 'hf://datasets/', 2)
    const signal = AbortSignal.timeout(this.#timeoutMs)
    const sha = await this.commit(repo, signal)
    const base = this.#endpoint + '/datasets/' + repo + '/resolve/' + sha + '/'
    const files = new Map<string, Uint8Array>()
    for await (const name of this.entries(repo, sha, prefix, false, signal)) {
      const response = await this.request(base + encoded(prefix + name), signal)
      files.set(name, new Uint8Array(await response.arrayBuffer()))
    }
    if (!files.size) throw new Error('no files under the selected Hub directory')
    return Object.fromEntries(files)
  }
}
