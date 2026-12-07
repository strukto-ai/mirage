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
import { MountMode } from '../../types.ts'
import { hiddenUnder, showHead } from '../../utils/hidden.ts'
import { underPath } from '../../utils/key_prefix.ts'
import { norm, resolvePath } from '../../utils/path.ts'
import { isPlainObject, isRecord } from '../../utils/records.ts'
import type { BaseVFS } from '../../vfs/base.ts'
import { SqlVFS } from '../../vfs/sql/sql.ts'
import { SqlDialect, type SqlDriver, type SyncSqlDriver } from '../../vfs/sql/types.ts'
import type { CompiledProfile, SessionProfile } from '../../policy/profile.ts'
import { compileProfile } from '../../workspace/session/resolve.ts'
import type { MountSyncConfig } from './types.ts'

function isMemorySqlite(location: string): boolean {
  if (location === '' || location === ':memory:') return true
  if (!location.startsWith('file:')) return false
  const [uri = ''] = location.slice(5).split('#', 1)
  const question = uri.indexOf('?')
  const path = question === -1 ? uri : uri.slice(0, question)
  const query = question === -1 ? '' : uri.slice(question + 1)
  const [filename] = path
    .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    .split('\0', 1)
  if (filename === '' || filename === ':memory:' || filename === '//' || filename === '//localhost')
    return true
  for (const [key, value] of new URLSearchParams(query)) {
    const [parameter] = key.split('\0', 1)
    const [argument] = value.split('\0', 1)
    if (
      (parameter === 'mode' && argument === 'memory') ||
      (parameter === 'vfs' && argument === 'memdb')
    ) {
      return true
    }
  }
  return false
}

export function validateSyncStorage(prefix: string, config: unknown): void {
  const { path, driver, root } = isPlainObject(config) ? config : {}
  if (typeof root === 'string' && norm(root) !== '/') {
    throw new Error(`mount '${prefix}': sync requires SQL storage rooted at '/'`)
  }
  if (config === undefined || (isPlainObject(config) && path === undefined && driver == null))
    return
  if (isRecord(driver)) {
    if (driver.dialect !== undefined && driver.dialect !== SqlDialect.SQLITE) {
      throw new Error(`mount '${prefix}': sync requires SQLite storage`)
    }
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

function backingKeyOf(driver: SqlDriver): string | null {
  const backingId = (driver as SqlDriver & { readonly backingId?: unknown }).backingId
  return typeof backingId === 'string' ? backingId : null
}

/**
 * Bootstrap and confirm a SQL driver for sync activation, then verify
 * exclusive persistent SQLite ownership.
 */
export async function activateSyncDriver(
  prefix: string,
  driver: SqlDriver,
): Promise<SyncSqlDriver> {
  if (driver.dialect !== SqlDialect.SQLITE) {
    throw new Error(`mount '${prefix}': sync requires SQLite storage`)
  }
  validateSyncStorage(prefix, { driver })
  const candidate = driver as SqlDriver & { sync?: () => unknown }
  if (typeof candidate.sync !== 'function') {
    throw new Error(`mount '${prefix}': sync requires a driver with sync() confirmation`)
  }
  const pending = candidate.sync()
  if (
    typeof pending !== 'object' ||
    pending === null ||
    typeof (pending as PromiseLike<unknown>).then !== 'function'
  ) {
    throw new Error(`mount '${prefix}': driver sync() confirmation must return a Promise`)
  }
  await (pending as PromiseLike<unknown>)
  if (!driver.exclusive) {
    throw new Error(`mount '${prefix}': sync requires an exclusive SQLite driver`)
  }
  return driver as SyncSqlDriver
}

/**
 * Verify no synced SQL mount shares a backing driver or database identity
 * with another mount (synced or unsynced, including subroot views).
 */
export function validateSyncBackings(
  mounts: ReadonlyMap<string, BaseVFS>,
  synced: ReadonlyMap<string, MountSyncConfig>,
): void {
  if (synced.size === 0) return
  const syncedByDriver = new Map<SqlDriver, string>()
  const syncedByBacking = new Map<string, string>()
  const syncedByLocation = new Map<string, string>()
  const syncedNoBackingByLocation = new Map<string, string>()
  for (const stated of synced.keys()) {
    const vfs = mounts.get(stated)
    if (!(vfs instanceof SqlVFS)) continue
    const prefix = resolvePath(stated, '/')
    const driver = vfs.accessor.driver
    const backing = backingKeyOf(driver)
    const owner =
      syncedByDriver.get(driver) ??
      (backing !== null
        ? (syncedByBacking.get(backing) ?? syncedNoBackingByLocation.get(driver.location))
        : syncedByLocation.get(driver.location))
    if (owner !== undefined) {
      throw new Error(`mounts '${owner}' and '${prefix}' share a synced SQL database backing`)
    }
    syncedByDriver.set(driver, prefix)
    syncedByLocation.set(driver.location, prefix)
    if (backing !== null) {
      syncedByBacking.set(backing, prefix)
    } else {
      syncedNoBackingByLocation.set(driver.location, prefix)
    }
  }
  for (const [stated, vfs] of mounts.entries()) {
    if (synced.has(stated) || !(vfs instanceof SqlVFS)) continue
    const prefix = resolvePath(stated, '/')
    const driver = vfs.accessor.driver
    const backing = backingKeyOf(driver)
    const owner =
      syncedByDriver.get(driver) ??
      (backing !== null
        ? (syncedByBacking.get(backing) ?? syncedNoBackingByLocation.get(driver.location))
        : syncedByLocation.get(driver.location))
    if (owner !== undefined) {
      throw new Error(
        `mount '${prefix}' shares a SQL database backing with synced mount '${owner}'`,
      )
    }
  }
}

export function validateSyncProfile(
  name: string,
  profile: SessionProfile,
  prefixes: readonly string[],
): void {
  const first = prefixes[0]
  if (first === undefined) return
  const message = `is incompatible with synced mount '${resolvePath(first, '/')}'`
  if (profile.policy?.preVfs?.length) throw new Error(`profile '${name}': pre_vfs ${message}`)
  if (profile.policy?.postVfs?.length) throw new Error(`profile '${name}': post_vfs ${message}`)
  validateSyncNarrowing(
    `profile '${name}'`,
    compileProfile({ mounts: profile.mounts ?? null, paths: profile.paths ?? null }),
    prefixes,
  )
}

/** Check the restrictions a session would apply to synced mounts. */
export function validateSyncNarrowing(
  label: string,
  { visibility, policies }: CompiledProfile,
  prefixes: readonly string[],
): void {
  const first = prefixes[0]
  if (first === undefined) return
  const message = `is incompatible with synced mount '${resolvePath(first, '/')}'`
  if (policies.scripts.preVfs?.length) throw new Error(`${label}: pre_vfs ${message}`)
  if (policies.scripts.postVfs?.length) throw new Error(`${label}: post_vfs ${message}`)
  const showHeads = (visibility.shown?.entries ?? [])
    .filter(({ mode }) => mode !== null && mode !== MountMode.EXEC)
    .map(({ path }) => resolvePath(showHead(path), '/'))
  for (const stated of prefixes) {
    const prefix = resolvePath(stated, '/')
    const message = `is incompatible with synced mount '${prefix}'`
    if (hiddenUnder(visibility, prefix) || (prefix !== stated && hiddenUnder(visibility, stated))) {
      throw new Error(`${label}: hide ${message}`)
    }
    const cap = policies.mountModes?.get(norm(stated)) ?? MountMode.EXEC
    if (
      cap !== MountMode.EXEC ||
      showHeads.some((head) => underPath(head, prefix) || underPath(prefix, head))
    ) {
      throw new Error(`${label}: mode cap ${message}`)
    }
  }
}

export function validateMountedSync(prefix: string, vfs: BaseVFS): void {
  if (!(vfs instanceof SqlVFS)) throw new Error(`mount '${prefix}': sync requires vfs: sql`)
  validateSyncStorage(prefix, { driver: vfs.accessor.driver, root: vfs.accessor.root })
}

export function validateSyncPrefixes(
  mounts: readonly string[],
  synced: ReadonlyMap<string, MountSyncConfig>,
): string[] {
  if (synced.size === 0) return []
  const roots = [...synced.keys()].map((prefix) => resolvePath(prefix, '/'))
  if (roots.includes('/')) throw new Error('sync is not supported on the root mount')
  const live = mounts
    .filter((prefix) => !synced.has(prefix))
    .map((prefix) => resolvePath(prefix, '/'))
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
