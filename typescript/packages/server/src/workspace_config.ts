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

import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import type { MountSpec } from '@struktoai/mirage-core/workspace/workspace/workspace'
import { newWorkspaceId } from '@struktoai/mirage-core/utils/ids'
import type { AskHandler, Connection, Workspace } from '@struktoai/mirage-node'

export const WORKSPACE_CONFIG_CANDIDATES = [
  '.mirage/workspace.yaml',
  '.mirage/workspace.yml',
  'workspace.yaml',
  'workspace.yml',
  'mirage.yaml',
  'mirage.yml',
]

const DEFAULT_ENV_NAMES = ['MIRAGE_CONFIG']

export interface WorkspaceConfigResolutionOptions {
  cwd?: string
  env?: Record<string, string | undefined>
  envNames?: string[]
}

function requireConfig(path: string): string {
  if (!existsSync(path)) throw new Error(`Mirage workspace config not found: ${path}`)
  return path
}

export function resolveWorkspaceConfig(
  config: string | undefined,
  options: WorkspaceConfigResolutionOptions = {},
): string {
  const cwd = resolve(options.cwd ?? process.cwd())
  const env = options.env ?? process.env
  if (config !== undefined) return requireConfig(resolve(cwd, config))

  for (const name of options.envNames ?? DEFAULT_ENV_NAMES) {
    const value = env[name]
    if (value !== undefined) return requireConfig(resolve(cwd, value))
  }

  let dir: string | undefined = cwd
  while (dir !== undefined) {
    for (const candidate of WORKSPACE_CONFIG_CANDIDATES) {
      const path = resolve(dir, candidate)
      if (existsSync(path)) return path
    }
    const parent = dirname(dir)
    dir = parent === dir ? undefined : parent
  }
  const envNames = options.envNames ?? DEFAULT_ENV_NAMES
  throw new Error(
    `No Mirage workspace config found. Pass a config path or set ${envNames.join(' or ')}.`,
  )
}

export async function buildWorkspaceFromConfig(
  configPath: string,
  options: { onAsk?: AskHandler; connections?: Readonly<Record<string, Connection>> } = {},
): Promise<Workspace> {
  const { Workspace, configToWorkspaceArgs, loadWorkspaceConfigFile, machineTools } =
    await import('@struktoai/mirage-node')
  const config = loadWorkspaceConfigFile(configPath)
  const args = await configToWorkspaceArgs(config, options.connections)
  // The Mounts ride through whole. Flattening them to [vfs, mode] here is
  // what would drop the read policy -- and used to mean re-lifting
  // commandLimits by hand, which core's normalizeMounts now does.
  const mounts: Record<string, MountSpec> = { ...args.mounts }
  // Every option the config produced rides through, so a new config
  // knob needs no edit here (the hand-written list is what dropped
  // `tools` on the daemon's own create route).
  const workspace = new Workspace(mounts, {
    ...args.options,
    workspaceId: args.options.workspaceId ?? newWorkspaceId(),
    ...(options.onAsk !== undefined ? { onAsk: options.onAsk } : {}),
  })
  try {
    const tools = machineTools(config)
    if (Object.keys(tools).length > 0) await workspace.addTools(tools)
    for (const [prefix, [backend, mountpoint]] of Object.entries(args.kernelMounts)) {
      await workspace.addFuseMount(prefix, mountpoint, undefined, backend)
    }
  } catch (error) {
    await workspace.close()
    throw error
  }
  return workspace
}
