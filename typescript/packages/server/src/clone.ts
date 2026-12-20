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

import { stdioCommand } from '@struktoai/mirage-core/config'
import { vfsStateRequiresOverride } from '@struktoai/mirage-core/vfs/secrets'
import { reusableTools, toStateDict } from '@struktoai/mirage-core/workspace/snapshot/state'
import type { ToolOverrides } from '@struktoai/mirage-core/workspace/snapshot/state'
import type { WorkspaceStateDict } from '@struktoai/mirage-core/workspace/snapshot/types'
import { normDir } from '@struktoai/mirage-core/utils/path'
import { isPlainObject } from '@struktoai/mirage-core/utils/records'
import { parseSystemTime } from '@struktoai/mirage-core/utils/clock'
import type { Workspace as CoreWorkspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import type { BaseVFS } from '@struktoai/mirage-core/vfs/base'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { coerceWritePolicy } from '@struktoai/mirage-core/workspace/mount/write_policy'
import { parseCommandLimits } from '@struktoai/mirage-core/policy/builtin/output_cap'
import type { SecretEntries } from '@struktoai/mirage-core/secrets/config'
import { resolveSourcesFor } from '@struktoai/mirage-core/secrets/sources'
import type { ServerHost } from './routes.ts'

export interface OverrideShape {
  mounts?: Record<
    string,
    {
      vfs: string
      config?: Record<string, unknown>
      write?: string | null
      command_limits?: Record<string, unknown>
    }
  >
  /** `secrets:` declarations for the restored env pointers. */
  secrets?: SecretEntries
  /** Tool registrations supplying replacement settings for the saved installs. */
  tools?: Record<
    string,
    {
      source?: Record<string, unknown>
      interfaces?: Record<string, unknown>
      config?: Record<string, unknown>
      machine?: string
    }
  >
  /** The time the new workspace's clock starts at, in place of the recorded one. */
  system_time?: string
}

/** Restore redacted tool settings by source name, preserving saved handlers. */
export function overrideTools(override: OverrideShape | null | undefined): ToolOverrides {
  const tools: unknown = override?.tools
  if (tools == null) return {}
  if (!isPlainObject(tools)) throw new Error('override tools must be a mapping')
  const out: Record<string, Record<string, unknown>> = Object.create(null) as Record<
    string,
    Record<string, unknown>
  >
  for (const [name, entry] of Object.entries(tools)) {
    if (isPlainObject(entry) && Object.hasOwn(entry, 'connection'))
      throw new Error('tool overrides cannot bind a connection')
    if (
      !isPlainObject(entry) ||
      (!('config' in entry) && !('source' in entry)) ||
      (entry.config !== undefined && !isPlainObject(entry.config))
    )
      throw new Error('override tools entries need a config or source')
    const { source = {}, interfaces = {} } = entry
    if (!isPlainObject(source) || !isPlainObject(interfaces))
      throw new Error('override tool source and interfaces must be mappings')
    const config: Record<string, unknown> = { ...entry.config }
    const stdio = stdioCommand(source)
    if (stdio !== null) Object.assign(config, stdio, { machine: entry.machine ?? null })
    else if ('mcp' in source) config.url = source.mcp
    if ('openapi' in source) config.spec = source.openapi
    out[name] = config
  }
  return out
}

/**
 * The time an override starts the new workspace's clock at, undefined to
 * keep the one its source recorded. Shared by the clone and load entry
 * points, whose `override` takes `system_time` as a config does. Throws
 * when it is not an ISO 8601 instant with an offset. Mirrors Python's
 * `override_system_time`.
 */
export function overrideSystemTime(override: OverrideShape | null | undefined): string | undefined {
  const value: unknown = override?.system_time
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('override system_time must be a string')
  parseSystemTime(value)
  return value
}

/**
 * Build the mounts an override supplies, against the declarations the
 * new workspace will run with.
 *
 * Shared by the clone and load entry points, which both take the same
 * `mounts: {<prefix>: {vfs, config, write, command_limits}}` shape. An override mount
 * reads a pointer the way a yaml one does, so it is built against those
 * declarations, which are built only when an override config names one:
 * an override that swaps a RAM mount never reads a bootstrap file.
 */
export async function buildOverrideMounts(
  override: OverrideShape | null,
  declared: unknown,
  buildVfs: ServerHost['buildVfs'],
): Promise<Record<string, BaseVFS | Mount>> {
  const mounts = override?.mounts
  if (mounts === undefined) return {}
  if (!isPlainObject(mounts)) throw new Error('override mounts must be a mapping')
  const blocks = Object.entries(mounts)
  for (const [, block] of blocks) {
    if (!isPlainObject(block)) throw new Error('override mount entries must be mappings')
    if (Object.hasOwn(block, 'connection'))
      throw new Error('mount overrides cannot bind a connection')
    if (typeof block.vfs !== 'string' || !block.vfs.trim())
      throw new Error('override mounts need a nonempty vfs name')
    for (const key of ['config', 'command_limits'] as const) {
      if (block[key] != null && !isPlainObject(block[key]))
        throw new Error(`override mount ${key} must be a mapping`)
    }
  }
  const sources = await resolveSourcesFor(
    declared,
    blocks.map(([, block]) => block.config ?? {}),
  )
  const out: Record<string, Mount> = {}
  for (const [prefix, block] of blocks) {
    const vfs = await buildVfs(block.vfs, block.config ?? {}, sources)
    out[normDir(prefix)] = new Mount(vfs, {
      vfsRef: block.vfs,
      ...(block.write != null ? { write: coerceWritePolicy(block.write) } : {}),
      ...(block.command_limits != null
        ? { commandLimits: parseCommandLimits(block.command_limits) }
        : {}),
    })
  }
  return out
}

function existingRedactedMounts(
  src: CoreWorkspace,
  state: WorkspaceStateDict,
  skip: Set<string>,
): Record<string, BaseVFS> {
  const prefixToVfs: Record<string, BaseVFS> = {}
  for (const m of src.mounts()) {
    prefixToVfs[normDir(m.prefix)] = m.vfs
  }
  const out: Record<string, BaseVFS> = {}
  for (const m of state.mounts) {
    const prefix = normDir(m.prefix)
    if (skip.has(prefix)) continue
    const vfs = prefixToVfs[prefix]
    if (vfs !== undefined && vfsStateRequiresOverride(m.vfs_state)) {
      out[prefix] = vfs
    }
  }
  return out
}

export async function cloneWorkspaceWithOverride(
  src: CoreWorkspace,
  override: OverrideShape | null,
  host: ServerHost,
  captureTools?: (names: readonly string[]) => void,
): Promise<CoreWorkspace> {
  return src.quiesced(() => clone(src, override, host, captureTools))
}

async function clone(
  src: CoreWorkspace,
  override: OverrideShape | null,
  host: ServerHost,
  captureTools?: (names: readonly string[]) => void,
): Promise<CoreWorkspace> {
  const state = await toStateDict(src)
  // Same-process, so the declarations travel with the clone the way a
  // reused remote VFS does: the state carries the env pointers
  // but never the `secrets:` block behind them. An override naming its
  // own wins, the way a mount override does, so a staging clone does
  // not keep reading production accounts.
  const secrets = override?.secrets ?? src.declaredSources
  const overrideMounts = await buildOverrideMounts(override, secrets, (name, config, sources) =>
    host.buildVfs(name, config, sources),
  )
  const existing = existingRedactedMounts(src, state, new Set(Object.keys(overrideMounts)))
  const merged = { ...existing, ...overrideMounts }
  // The clone shares the source's remote mounts, whose clients run on the
  // source's clock, so it runs on that clock too.
  const systemTime = overrideSystemTime(override)
  // A replacement GraphQL config defines the result types. Rebuild
  // from the saved document as load does, keeping other CLIs live.
  const tools = reusableTools(src)
  captureTools?.(Object.keys(tools))
  for (const [name, config] of Object.entries(overrideTools(override))) {
    const live = tools[name]
    if (Array.isArray(live)) {
      const { source } = live[0]
      if (source === null || !('document' in source)) {
        tools[name] = [live[0], config as Record<string, unknown>]
        continue
      }
    }
    tools[name] = config
  }
  return host.Workspace.fromState(
    state,
    {
      secrets,
      clock: src.clock,
      ceilings: src.registry.ceilings,
      ...(systemTime !== undefined ? { systemTime } : {}),
    },
    merged,
    tools,
  )
}
