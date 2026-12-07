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

import { isConfigPointer } from '../../secrets/sources.ts'
import { hiddenUnder, showHead } from '../../utils/hidden.ts'
import { underPath } from '../../utils/key_prefix.ts'
import { norm } from '../../utils/path.ts'
import { isPlainObject, isRecord } from '../../utils/records.ts'
import type { BaseVFS } from '../../vfs/base.ts'
import { SqlVFS } from '../../vfs/sql/sql.ts'
import type { SessionProfile } from '../../policy/profile.ts'
import { compileProfile } from '../../workspace/session/resolve.ts'
import { checkMountSync } from './config.ts'
import type { MountSyncConfig } from './types.ts'

function isMemorySqlite(location: string): boolean {
  if (location === '' || location === ':memory:') return true
  if (!location.startsWith('file:')) return false
  const uri = location.split('#')[0] ?? ''
  const [path, query] = uri.split('?')
  return path === 'file::memory:' || new URLSearchParams(query).getAll('mode').includes('memory')
}

export function validateSyncStorage(prefix: string, config: unknown): void {
  const { path, driver } = isPlainObject(config) ? config : {}
  if (config === undefined || (isPlainObject(config) && path === undefined && driver == null))
    return
  if (isRecord(driver)) {
    const location = driver.location
    if (
      typeof location === 'string' &&
      !location.startsWith(':memory:#') &&
      !isMemorySqlite(location) &&
      !(typeof driver.path === 'string' && isMemorySqlite(driver.path))
    ) {
      return
    }
  } else if (
    driver == null &&
    ((typeof path === 'string' && !isMemorySqlite(path)) || isConfigPointer(path))
  ) {
    return
  }
  throw new Error(`mount '${prefix}': sync requires persistent SQL storage`)
}

export function validateSyncProfile(
  name: string,
  profile: SessionProfile,
  prefixes: readonly string[],
): void {
  const first = prefixes[0]
  if (first === undefined) return
  const message = `is incompatible with synced mount '${first}'`
  if (profile.policy?.preVfs?.length) throw new Error(`profile '${name}': pre_vfs ${message}`)
  if (profile.policy?.postVfs?.length) throw new Error(`profile '${name}': post_vfs ${message}`)
  const { visibility, policies } = compileProfile({
    mounts: profile.mounts ?? null,
    paths: profile.paths ?? null,
  })
  const modeHeads = (visibility.shown?.entries ?? [])
    .filter((entry) => entry.mode !== null)
    .map((entry) => showHead(entry.path))
  for (const prefix of prefixes) {
    const message = `is incompatible with synced mount '${prefix}'`
    if (hiddenUnder(visibility, prefix)) throw new Error(`profile '${name}': hide ${message}`)
    if (
      policies.mountModes?.has(prefix) ||
      modeHeads.some((head) => underPath(head, prefix) || underPath(prefix, head))
    ) {
      throw new Error(`profile '${name}': mode cap ${message}`)
    }
  }
}

export function validateMountedSync(
  prefix: string,
  vfs: BaseVFS,
  sync: MountSyncConfig,
): MountSyncConfig {
  if (!(vfs instanceof SqlVFS)) throw new Error(`mount '${prefix}': sync requires vfs: sql`)
  validateSyncStorage(prefix, { driver: vfs.accessor.driver })
  if (
    sync.mode === 'never' &&
    Array.isArray(sync.ignore) &&
    sync.ignore.length === 0 &&
    Array.isArray(sync.include) &&
    sync.include.length === 0
  ) {
    return checkMountSync(sync.mode, `mount '${prefix}': sync`)
  }
  return checkMountSync(sync, `mount '${prefix}': sync`)
}

export function validateSyncPrefixes(
  mounts: readonly string[],
  synced: ReadonlyMap<string, MountSyncConfig>,
): string[] {
  if (synced.size === 0) return []
  const roots = [...synced.keys()].map(norm)
  const live = mounts.filter((prefix) => !synced.has(prefix)).map(norm)
  for (const [index, prefix] of roots.entries()) {
    const overlap = roots
      .slice(0, index)
      .find((other) => underPath(prefix, other) || underPath(other, prefix))
    if (overlap !== undefined) throw new Error(`synced mounts '${overlap}' and '${prefix}' overlap`)
    const nested = live.find(
      (other) => underPath(other, prefix) || (other !== '/' && underPath(prefix, other)),
    )
    if (nested !== undefined)
      throw new Error(`live mount '${nested}' overlaps synced mount '${prefix}'`)
  }
  return roots
}

export function validateSyncMachine(
  name: string,
  mountType: unknown,
  synced: readonly MountSyncConfig[],
): void {
  if (synced.some(({ mode }) => mode === 'never')) {
    if (mountType !== 'mirage' && mountType !== 'both' && !isConfigPointer(mountType)) {
      throw new Error(`machine '${name}': sync: never requires mount_type mirage or both`)
    }
  } else if (mountType === 'own' && synced.length > 0) {
    throw new Error(`machine '${name}': mount_type own is incompatible with synced mounts`)
  }
}
