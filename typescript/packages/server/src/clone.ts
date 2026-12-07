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

import { vfsStateRequiresOverride } from '@struktoai/mirage-core/vfs/secrets'
import { reusableClis, toStateDict } from '@struktoai/mirage-core/workspace/snapshot/state'
import type { CLIOverrides } from '@struktoai/mirage-core/workspace/snapshot/state'
import type { WorkspaceStateDict } from '@struktoai/mirage-core/workspace/snapshot/types'
import { normDir } from '@struktoai/mirage-core/utils/path'
import { parseSystemTime } from '@struktoai/mirage-core/utils/clock'
import type { Workspace as CoreWorkspace } from '@struktoai/mirage-core/workspace/workspace/workspace'
import type { BaseVFS } from '@struktoai/mirage-core/vfs/base'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { coerceWritePolicy } from '@struktoai/mirage-core/workspace/mount/write_policy'
import { parseCommandLimits } from '@struktoai/mirage-core/policy/builtin/output_cap'
import type { SecretEntries } from '@struktoai/mirage-core/secrets/config'
import { resolveConfigSecrets, resolveSourcesFor } from '@struktoai/mirage-core/secrets/sources'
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
  /** CLI entries as a config writes them, whose `config` replaces one saved redacted. */
  clis?: Record<string, { cli?: string; machine?: string; config: Record<string, unknown> }>
  /** The time the new workspace's clock starts at, in place of the recorded one. */
  system_time?: string
}

/**
 * The configs an override gives CLIs, by name, in place of the ones the
 * source saved with their secrets redacted, each pointer read against the
 * declarations the new workspace will run with. Shared by the clone and
 * load entry points, whose `override` takes `clis` entries as a config
 * writes them (`{cli, machine, config}`); the CLI itself is the source's,
 * so only `config` is read. A pointer in it is read the way a yaml CLI's
 * is, and the declared sources are built only when a config names one.
 * Throws when an entry carries no `config` mapping. Mirrors Python's
 * `override_clis`.
 */
export async function overrideClis(
  override: OverrideShape | null | undefined,
  declared: unknown,
): Promise<CLIOverrides> {
  const value: unknown = override?.clis
  if (value === undefined || value === null) return {}
  const isMap = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v)
  if (
    !isMap(value) ||
    !Object.values(value).every((entry) => isMap(entry) && isMap(entry.config))
  ) {
    throw new Error("override clis entries need a config, as a config's clis do")
  }
  const configs = Object.entries(value).map(
    ([name, entry]) => [name, (entry as { config: Record<string, unknown> }).config] as const,
  )
  const sources = await resolveSourcesFor(
    declared,
    configs.map(([, config]) => config),
  )
  const pairs: [string, Record<string, unknown>][] = []
  for (const [name, config] of configs) {
    pairs.push([name, await resolveConfigSecrets(config, sources, `clis.${name}.config`)])
  }
  return Object.fromEntries(pairs)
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
  const blocks = Object.entries(mounts)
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
): Promise<CoreWorkspace> {
  return src.quiesced(() => clone(src, override, host))
}

async function clone(
  src: CoreWorkspace,
  override: OverrideShape | null,
  host: ServerHost,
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
  // The clone reinstalls the source's CLIs live, as a copy does, so a
  // config saved with its secrets redacted keeps them; an override naming
  // a CLI's config replaces that config on the same spec.
  const clis = reusableClis(src)
  for (const [name, config] of Object.entries(await overrideClis(override, secrets))) {
    const live = clis[name]
    clis[name] = Array.isArray(live) ? [live[0], config as Record<string, unknown>] : config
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
    clis,
  )
}
