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

import { isPlainObject } from '../../utils/records.ts'
import type { JsonObject } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { CacheKey, JobKey, MountKey, StateKey, VFSStateKey } from './keys.ts'
import { BLOB_REF_KEY, isSafeBlobPath } from './utils.ts'

class BlobAllocator {
  readonly blobs: Record<string, Uint8Array | string> = {}
  private readonly counters = new Map<string, number>()

  add(directory: string, data: Uint8Array | string, name?: string): JsonObject {
    if (name === undefined) {
      const index = this.counters.get(directory) ?? 0
      this.counters.set(directory, index + 1)
      name = `${String(index)}.bin`
    }
    const path = `${directory}/${name}`
    this.blobs[path] = data
    return { [BLOB_REF_KEY]: path }
  }
}

/**
 * Mount files, cache data and job output become archive members. Disk
 * files are read from their host paths when the tar is written. All
 * other state, including the observer's JSON history, passes through.
 */
export function splitManifestAndBlobs(
  state: JsonObject,
): [JsonObject, Record<string, Uint8Array | string>] {
  const archive = new BlobAllocator()
  const cache = (state[StateKey.CACHE] as JsonObject | undefined) ?? {}
  const cacheEntries = (cache[CacheKey.ENTRIES] as JsonObject[] | undefined) ?? []
  const jobs = (state[StateKey.JOBS] as JsonObject[] | undefined) ?? []
  const mounts = (state[StateKey.MOUNTS] as JsonObject[] | undefined) ?? []

  const manifest: JsonObject = { ...state }
  manifest[StateKey.HISTORY] ??= null
  manifest[StateKey.MOUNTS] = mounts.map((m) => mountToManifest(m, archive))
  manifest[StateKey.CACHE] = {
    ...cache,
    [CacheKey.ENTRIES]: cacheEntries.map((e) => cacheEntryToManifest(e, archive)),
  }
  manifest[StateKey.JOBS] = jobs.map((j) => jobToManifest(j, archive))

  return [manifest, archive.blobs]
}

/** One cache entry with its data stashed as a blob reference. */
function cacheEntryToManifest(entry: JsonObject, archive: BlobAllocator): JsonObject {
  const fields = { ...entry }
  const data = entry[CacheKey.DATA]
  if (data instanceof Uint8Array) {
    fields[CacheKey.DATA] = archive.add('cache/blobs/_cache', data)
  }
  return fields
}

/** One job with its streams stashed as blob references. */
function jobToManifest(job: JsonObject, archive: BlobAllocator): JsonObject {
  const fields = { ...job }
  for (const channel of [JobKey.STDOUT, JobKey.STDERR] as const) {
    const data = job[channel]
    if (data instanceof Uint8Array) {
      fields[channel] = data.byteLength > 0 ? archive.add('jobs/blobs/_jobs', data) : ''
    }
  }
  return fields
}

function mountToManifest(mount: JsonObject, archive: BlobAllocator): JsonObject {
  const index = mount[MountKey.INDEX] as number
  const vfs = { ...(mount[MountKey.VFS_STATE] as JsonObject) }
  const type = vfs[VFSStateKey.TYPE]
  if (
    type === VFSName.RAM ||
    type === VFSName.OPFS ||
    type === VFSName.DISK ||
    type === VFSName.REDIS ||
    type === VFSName.SQL
  ) {
    const folder = type === VFSName.REDIS ? 'data' : 'files'
    const directory = `mounts/${String(index)}/${folder}`
    const files = (vfs[VFSStateKey.FILES] ?? {}) as Record<string, Uint8Array | string>
    vfs[VFSStateKey.FILES] = Object.fromEntries(
      Object.entries(files).map(([key, data]) => [
        key,
        archive.add(directory, data, type === VFSName.DISK ? key : undefined),
      ]),
    )
  }
  return { ...mount, [MountKey.VFS_STATE]: vfs }
}

export function resolveManifest(
  manifest: unknown,
  blobReader: (path: string) => Uint8Array,
): unknown {
  return resolve(manifest, blobReader)
}

function resolve(node: unknown, blobReader: (path: string) => Uint8Array): unknown {
  if (isPlainObject(node)) {
    const keys = Object.keys(node)
    if (keys.length === 1 && keys[0] === BLOB_REF_KEY) {
      const path = node[BLOB_REF_KEY]
      if (!isSafeBlobPath(path)) throw new Error(`Unsafe blob path in manifest: ${String(path)}`)
      return blobReader(path)
    }
    return Object.fromEntries(
      Object.entries(node).map(([key, value]) => [key, resolve(value, blobReader)]),
    )
  }
  if (Array.isArray(node)) return (node as unknown[]).map((v) => resolve(v, blobReader))
  return node
}
