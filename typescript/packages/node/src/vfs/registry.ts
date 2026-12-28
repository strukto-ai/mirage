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

import { normalizeFields } from '@struktoai/mirage-core/utils/normalize'
import { type VFS, VFS_BRAND } from '@struktoai/mirage-core/vfs/base'
import {
  createVfsRegistry,
  CONFIG_SCHEMAS as CORE_CONFIG_SCHEMAS,
  type ConfigSchemaLoader,
  DIRECT_REGISTRY,
  REGISTRY as CORE_REGISTRY,
  type VFSFactory,
} from '@struktoai/mirage-core/vfs/registry'
import { parseConfigWithSchema, refuseUnknownKeys } from '@struktoai/mirage-core/vfs/secrets'
import { loadAttr } from '../utils/loader.ts'
import type { DiskVFSOptions } from './disk/disk.ts'
import type { RedisVFSOptions } from './redis/redis.ts'
import type { SqlVFSOptions } from './sql/sql.ts'
import './s3/s3.ts'

/**
 * Node's VFS table: the backends core implements (`REGISTRY` in
 * `@struktoai/mirage-core/vfs/registry`), the ones core wires for a host
 * that holds their credential (`DIRECT_REGISTRY`), and the ones this
 * package implements for Node. Mirrors Python's `mirage.vfs.registry.build_vfs`.
 *
 * Each entry is an async factory that lazy-imports its module so that
 * importing this file doesn't pull in every backend's dependencies.
 * Only the VFS you actually request gets loaded — important for
 * S3/Redis whose peer deps (`@aws-sdk/client-s3`, `redis`) are optional.
 *
 * Configs are normalized from Python-style snake_case (used in YAML and
 * by the Python `mirage.config` loader) to TS-idiomatic camelCase. So
 * the same YAML file works in both Python and TS. A backend that takes its
 * options without a schema names the ones it takes, so a key outside them is
 * refused, as Python refuses a constructor keyword, rather than ignored.
 */
const REGISTRY: Record<string, VFSFactory> = {
  ...CORE_REGISTRY,
  ...DIRECT_REGISTRY,
  disk: async (config) => {
    refuseUnknownKeys(config, [
      'root',
      'folderVersions',
      'capacity',
    ] satisfies (keyof DiskVFSOptions)[])
    const { DiskVFS } = await import('./disk/disk.ts')
    const norm = normalizeFields(config) as unknown as DiskVFSOptions
    return new DiskVFS(norm)
  },
  redis: async (config) => {
    refuseUnknownKeys(config, ['url', 'keyPrefix', 'capacity'] satisfies (keyof RedisVFSOptions)[])
    const { RedisVFS } = await import('./redis/redis.ts')
    const norm = normalizeFields(config)
    return new RedisVFS(norm)
  },
  sql: async (config) => {
    refuseUnknownKeys(config, ['path', 'capacity', 'root'] satisfies (keyof SqlVFSOptions)[])
    const { SqlVFS } = await import('./sql/sql.ts')
    return new SqlVFS(normalizeFields(config))
  },
  gridfs: async (config) => {
    const { GridFSVFS } = await import('./gridfs/gridfs.ts')
    const { normalizeGridFSConfig } = await import('./gridfs/config.ts')
    return new GridFSVFS(normalizeGridFSConfig(config))
  },
  hf_buckets: async (config) => {
    const { HfBucketsVFS } = await import('./hf_buckets/hf_buckets.ts')
    const { normalizeHfBucketsConfig } =
      await import('@struktoai/mirage-core/vfs/hf_buckets/config')
    return new HfBucketsVFS(normalizeHfBucketsConfig(config))
  },
  nextcloud: async (config) => {
    const { NextcloudVFS } = await import('./nextcloud/nextcloud.ts')
    const { NextcloudConfig } = await import('./nextcloud/config.ts')
    return new NextcloudVFS(parseConfigWithSchema(NextcloudConfig, config))
  },
}

export type { VFSFactory }

/** The config schema each Node VFS parses its config with, by name. */
export const CONFIG_SCHEMAS: Readonly<Record<string, ConfigSchemaLoader>> = {
  ...CORE_CONFIG_SCHEMAS,
  gridfs: async () => (await import('./gridfs/config.ts')).GridFSConfig,
  hf_buckets: async () =>
    (await import('@struktoai/mirage-core/vfs/hf_buckets/config')).HfBucketsConfig,
  nextcloud: async () => (await import('./nextcloud/config.ts')).NextcloudConfig,
}

/**
 * Whether a loaded export is a VFS class, asked before it is called: a
 * reference loads whatever its module exports, and calling a function to
 * see what it returns has already run it. A class may build itself through a
 * static `create`.
 *
 * The check is the `VFS` brand, the contract the python twin enforces
 * with `issubclass`. It is a brand because a script file may load its own
 * copy of the package, and a real subclass of that copy must pass.
 */
function isVfsClass(value: unknown): value is {
  create?: (config: Record<string, unknown>) => VFS | Promise<VFS>
  new (config: Record<string, unknown>): VFS
} {
  return typeof value === 'function' && (value as { [VFS_BRAND]?: unknown })[VFS_BRAND] === true
}

async function buildFromRef(ref: string, config: Record<string, unknown>): Promise<VFS> {
  const cls = await loadAttr(ref)
  if (!isVfsClass(cls)) {
    throw new Error(`VFS ref ${JSON.stringify(ref)} names what is not a VFS subclass`)
  }
  const built = await (typeof cls.create === 'function' ? cls.create(config) : new cls(config))
  // A VFS is keyed by `name`: it is how a command or op registered for
  // this backend is found, so an empty one silently registers nothing.
  if (typeof built.name !== 'string' || built.name === '') {
    throw new Error(`VFS ref ${JSON.stringify(ref)} has no name`)
  }
  return built
}

export const { buildVfs, knownVfsNames, registerVfs } = createVfsRegistry(REGISTRY, {
  buildFromRef,
})
