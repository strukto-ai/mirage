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

import { cliName, cliSpecFor, knownCliNames } from '@struktoai/mirage-core/commands/cli/specs'
import { expandMounts } from '@struktoai/mirage-core/config'
import { GraphQLConfig } from '@struktoai/mirage-core/core/graphql/config'
import { MCPConfig } from '@struktoai/mirage-core/core/mcp/config'
import { OpenAPIConfig } from '@struktoai/mirage-core/core/openapi/config'
import { statedProcesses } from '@struktoai/mirage-core/execution/process/config'
import {
  SessionProfile,
  parseProgram,
  profileToDict,
  programToDict,
} from '@struktoai/mirage-core/policy/profile'
import { AWSSMConfig } from '@struktoai/mirage-core/secrets/config'
import { type JsonObject, VFSName, parseMountMode } from '@struktoai/mirage-core/types'
import { norm, normDir } from '@struktoai/mirage-core/utils/path'
import { isPlainObject } from '@struktoai/mirage-core/utils/records'
import { coerceReadPolicy } from '@struktoai/mirage-core/workspace/mount/read_policy'
import { coerceWritePolicy } from '@struktoai/mirage-core/workspace/mount/write_policy'
import { toolName } from '@struktoai/mirage-core/workspace/tools/registry'
import type { ToolInstall } from '@struktoai/mirage-core/workspace/tools/types'
import * as z from '@struktoai/mirage-core/zod'
import { rewritten, snakeName, writtenConfig } from './resources/fields.ts'
import type { ServerHost } from './routes.ts'

// The settings a loader takes in any letter case, a mode by an alias too.
const WORDS: Readonly<Record<string, (value: string) => string>> = {
  mode: (value) => parseMountMode(value.toLowerCase()),
  read: coerceReadPolicy,
  write: coerceWritePolicy,
}

/**
 * A config as the docs write one, for the server's `preWorkspace` policies:
 * each mount at its `/prefix`, each setting under one name and each mode in
 * one word, whichever the caller used of those a loader takes. `config` is a
 * create's config, a clone's override, or what a load rebuilds; `installed`
 * the tools a clone's override gives new settings. Throws when two mounts
 * share a prefix, a block names a setting twice, or a loader takes no such
 * value. Mirrors Python's `documented_config`.
 */
export async function documentedConfig(
  config: Readonly<JsonObject>,
  { vfsSchemas }: Pick<ServerHost, 'vfsSchemas'>,
  installed: Iterable<ToolInstall> = [],
): Promise<JsonObject> {
  const view = worded(config)
  const { mounts, tools, machines, secrets, profiles, route_policy: route, processes } = config
  if (isPlainObject(mounts)) view.mounts = await mountsOf(mounts, vfsSchemas)
  if (isPlainObject(tools)) {
    const held = new Map([...installed].map((install) => [toolName(install), install]))
    view.tools = each(tools, (block, name) => toolOf(block, held.get(name)))
  }
  if (isPlainObject(machines)) view.machines = each(machines, machineOf)
  if (isPlainObject(secrets)) view.secrets = each(secrets, secretOf)
  if (isPlainObject(profiles)) {
    view.profiles = each(profiles, (doc, name) =>
      profileToDict(SessionProfile(doc, `profile \`${name}\``)),
    )
  }
  if (route != null) view.route_policy = programToDict(parseProgram(route, 'route_policy'))
  if (processes != null) view.processes = statedProcesses(processes)
  return view
}

function each(blocks: JsonObject, shown: (block: unknown, name: string) => unknown): JsonObject {
  return Object.fromEntries(
    Object.entries(blocks).map(([name, block]) => [name, shown(block, name)]),
  )
}

/** A block with each of its `WORDS` settings in the docs' word for it. */
function worded(block: Readonly<JsonObject>): JsonObject {
  const out = { ...block }
  for (const [key, word] of Object.entries(WORDS)) {
    const value = out[key]
    if (typeof value === 'string') out[key] = word(value)
  }
  return out
}

/** `writtenConfig` for a block no schema reads. */
function snakeKeys(block: JsonObject): JsonObject {
  return rewritten(block, (key, value) => [snakeName(key), value])
}

/** The mounts by prefix, one that names a machine as its block. */
async function mountsOf(
  mounts: JsonObject,
  schemas: ServerHost['vfsSchemas'],
): Promise<JsonObject> {
  const placed = new Map<string, unknown>()
  for (const [prefix, block] of Object.entries(expandMounts(mounts))) {
    if (placed.has(norm(prefix))) throw new Error(`duplicate mount prefix: ${normDir(prefix)}`)
    placed.set(norm(prefix), isPlainObject(block) ? await mountOf(block, schemas) : block)
  }
  return Object.fromEntries(placed)
}

/** One mount. A VFS this host does not ship, a plugin or a class, shows its config as written. */
async function mountOf(block: JsonObject, schemas: ServerHost['vfsSchemas']): Promise<JsonObject> {
  const out = worded(block)
  const { vfs, config } = block
  if (typeof vfs !== 'string' || !isPlainObject(config)) return out
  const schema = Object.hasOwn(schemas, vfs) ? await schemas[vfs]?.() : undefined
  if (schema !== undefined) out.config = writtenConfig(schema, config)
  else if ((Object.values(VFSName) as string[]).includes(vfs)) out.config = snakeKeys(config)
  return out
}

/**
 * One tool. An override's settings go to the tool `installed` under its name,
 * whatever source it writes.
 */
function toolOf(block: unknown, installed: ToolInstall | undefined): unknown {
  if (!isPlainObject(block)) return block
  const { source, config } = block
  const out = { ...block }
  if (isPlainObject(source) && typeof source.cli === 'string') {
    out.source = { ...source, cli: cliName(source.cli) }
  }
  const model = toolModel(out.source, installed)
  if (model instanceof z.ZodType && isPlainObject(config)) out.config = writtenConfig(model, config)
  return out
}

/** What reads a tool's config, or null for a tool that takes it as written. */
function toolModel(source: unknown, installed: ToolInstall | undefined): unknown {
  if (installed !== undefined) {
    if ('cli' in installed) return installed.cli.configModel
    if ('tools' in installed.source) return MCPConfig
    return 'document' in installed.source ? GraphQLConfig : OpenAPIConfig
  }
  if (!isPlainObject(source)) return null
  if ('mcp' in source) return MCPConfig
  if ('openapi' in source) return OpenAPIConfig
  if ('graphql' in source) return GraphQLConfig
  const { cli } = source
  return typeof cli === 'string' && knownCliNames().includes(cli)
    ? cliSpecFor(cli).configModel
    : null
}

/** One machine, the settings of its `sandbox` included. */
function machineOf(entry: unknown): unknown {
  if (!isPlainObject(entry)) return entry
  const out = snakeKeys(entry)
  if (isPlainObject(out.sandbox)) out.sandbox = snakeKeys(out.sandbox)
  return out
}

/** One source of secrets. Only AWS Secrets Manager's settings go by a second name. */
function secretOf(block: unknown): unknown {
  return isPlainObject(block) && block.source === 'aws-sm' && isPlainObject(block.config)
    ? { ...block, config: writtenConfig(AWSSMConfig, block.config) }
    : block
}
