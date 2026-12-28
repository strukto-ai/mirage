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

import { IOConfig } from '@struktoai/mirage-core/io/config'
import { MAX_BODY_BYTES, MAX_MEMORY } from '@struktoai/mirage-core/io/memory'
import { CODE_MODE } from '@struktoai/mirage-core/runtime/constants'
import {
  DEFAULT_READ_SPEC,
  type JsonObject,
  type JsonValue,
  VFSName,
  WritePolicy,
} from '@struktoai/mirage-core/types'
import { normDir } from '@struktoai/mirage-core/utils/path'
import { isPlainObject } from '@struktoai/mirage-core/utils/records'
import { sortedJson } from '@struktoai/mirage-core/utils/sort'
import { CodeModeLimits } from '@struktoai/mirage-core/workspace/code_mode/config'
import { MAX_ENV } from '@struktoai/mirage-core/workspace/session/constants'
import { MountKey, StateKey, ToolKey } from '@struktoai/mirage-core/workspace/snapshot/keys'
import {
  checkFormatVersion,
  checkSavedEntries,
  savedVfs,
} from '@struktoai/mirage-core/workspace/snapshot/state'
import type {
  CLISnapshot,
  MountSnapshot,
  WorkspaceStateDict,
} from '@struktoai/mirage-core/workspace/snapshot/types'
import { type OverrideShape, overrideTools } from './clone.ts'

// The settings a snapshot always records, at the values a config that
// leaves them out gets: the config shown names the others only.
const DEFAULTS: Readonly<JsonObject> = {
  [StateKey.IO]: { buffer_bytes: new IOConfig().bufferBytes },
  [StateKey.WRITE]: WritePolicy.UNCONDITIONAL,
  [StateKey.COMMAND_LIMITS]: {},
  [StateKey.PROFILES]: {},
  [StateKey.PROFILE]: null,
  [StateKey.PROCESSES]: null,
  [StateKey.NETWORK]: true,
  [StateKey.SYSTEM_TIME]: null,
  [StateKey.CODE_MODE]: CODE_MODE,
  [StateKey.CODE_MODE_LIMITS]: CodeModeLimits.toConfig(new CodeModeLimits()),
}
const CAPS: Readonly<Record<string, number>> = {
  [StateKey.MAX_MEMORY]: MAX_MEMORY,
  [StateKey.MAX_ENV]: MAX_ENV,
  [StateKey.MAX_BODY_BYTES]: MAX_BODY_BYTES,
}
const SAVED: ReadonlySet<string> = new Set([
  ...Object.keys(DEFAULTS),
  ...Object.keys(CAPS),
  StateKey.CACHE,
  StateKey.TOOLS,
  StateKey.ENV,
])

/** The entries of `block` that say something: Python's truth of each value. */
function stated(block: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(block).filter(([, value]) =>
      isPlainObject(value) ? Object.keys(value).length > 0 : Boolean(value),
    ),
  )
}

/** A saved config under the keys a config file spells, where a snapshot here holds its options' own. */
function snakeKeys(config: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
      value,
    ]),
  )
}

/**
 * The config a load builds, shaped as a create's, for the server's
 * `preWorkspace` policies: everything the snapshot brings back, with the
 * caller's override in place of what it replaces.
 *
 * A snapshot is the caller's own file, so what it holds is judged as a
 * config they wrote. Anything a restore builds from the state has to show
 * here. Throws when the state holds what no workspace saves, or the
 * override is malformed. Mirrors Python's `restored_config`.
 */
export function restoredConfig(
  state: WorkspaceStateDict,
  override: OverrideShape | undefined,
): Record<string, JsonValue> {
  checkFormatVersion(state)
  checkSavedEntries(state)
  const written = { ...override } as JsonObject
  // Of these settings a load takes only the time from its override, so the
  // rest show as saved: one written there would hide what is built.
  const saved = { ...state } as unknown as JsonObject
  if (written[StateKey.SYSTEM_TIME] != null) {
    saved[StateKey.SYSTEM_TIME] = written[StateKey.SYSTEM_TIME]
  }
  const view: JsonObject = Object.fromEntries(
    Object.entries(written).filter(([key]) => !SAVED.has(key)),
  )
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    // One a snapshot from before it existed leaves out is restored as its default.
    const held = saved[key]
    if (held !== undefined && sortedJson(held) !== sortedJson(fallback)) view[key] = held
  }
  for (const [key, cap] of Object.entries(CAPS)) {
    const held = saved[key]
    if (held !== undefined && !(typeof held === 'number' && held <= cap)) view[key] = held
  }
  const { limit } = state.cache
  if (limit > 0) view.cache = { type: 'ram', limit }
  view.mounts = mountsOf(state, view.mounts)
  const configs = overrideTools(override)
  const tools = state.tools.map((entry) => {
    const own = entry.script === undefined ? snakeKeys(entry.config ?? {}) : (entry.config ?? {})
    const config = Object.hasOwn(configs, entry.name) ? configs[entry.name] : own
    return [entry.name, toolOf(entry, config as JsonObject)] as const
  })
  if (tools.length > 0) view.tools = Object.fromEntries(tools)
  const env: JsonObject = { ...state.env.env, ...state.env.managed }
  if (Object.keys(env).length > 0) view.env = env
  const profiles = state.profiles
  const own: JsonObject = {}
  for (const record of state.sessions) {
    const name = `session:${record.session_id}`
    const held = ownProfile(record as unknown as JsonObject, env, profiles)
    if (Object.keys(held).length === 0) continue
    if (Object.hasOwn(profiles, name)) {
      throw new Error(`the snapshot saves a profile named '${name}'`)
    }
    own[name] = held
  }
  if (Object.keys(own).length > 0) view.profiles = { ...profiles, ...own }
  return view as Record<string, JsonValue>
}

/**
 * The mounts a load builds, by prefix: an override's block where one is
 * given, at the saved mode, else the saved mount as a block.
 */
function mountsOf(state: WorkspaceStateDict, blocks: unknown = {}): JsonObject {
  if (!isPlainObject(blocks)) throw new Error('override mounts must be a mapping')
  const placed = new Map<string, JsonObject>()
  for (const [prefix, block] of Object.entries(blocks)) {
    if (!isPlainObject(block)) throw new Error('override mount entries must be mappings')
    if (placed.has(normDir(prefix))) throw new Error(`override mounts name '${prefix}' twice`)
    placed.set(normDir(prefix), block)
  }
  const view: JsonObject = {}
  for (const saved of state.mounts) {
    const prefix = normDir(saved.prefix)
    view[prefix.slice(0, -1) || '/'] = {
      ...(placed.get(prefix) ?? savedMount(saved, state)),
      [MountKey.MODE]: saved.mode,
    }
    placed.delete(prefix)
  }
  for (const [prefix, block] of placed) view[prefix.slice(0, -1) || '/'] = block
  return view
}

/**
 * One saved mount as a config block, its settings named where they are not
 * the ones a block leaving them out gets.
 */
function savedMount(saved: MountSnapshot, state: WorkspaceStateDict): JsonObject {
  const name = savedVfs(saved)
  const held = (saved.vfs_state as { config?: unknown }).config
  const config = snakeKeys(isPlainObject(held) ? held : {})
  // A disk comes back in RAM, never at the saved root.
  if (name === VFSName.DISK) delete config.root
  const read =
    saved.read === DEFAULT_READ_SPEC.policy && saved.ttl === DEFAULT_READ_SPEC.ttl
      ? {}
      : { read: saved.read, ttl: saved.ttl }
  return {
    vfs: name,
    ...stated({ config }),
    ...read,
    ...(saved.write === state.write ? {} : { write: saved.write }),
    ...stated({
      index: saved.index_config,
      sync: saved.sync,
      command_limits: saved.command_limits,
    }),
  }
}

/** One saved tool as a config block, with the config it is built with. */
function toolOf(entry: CLISnapshot, built: JsonObject): JsonObject {
  const config = { ...built }
  const taken = (key: string): unknown => {
    const value = config[key]
    Reflect.deleteProperty(config, key)
    return value
  }
  let machine: unknown = entry.machine
  let source: JsonObject
  if (entry.mcp !== undefined) {
    machine = taken('machine')
    const url = taken('url')
    const command = Object.fromEntries(
      ['command', 'args', 'cwd']
        .map((key) => [key, taken(key)] as const)
        .filter(([, value]) => value != null),
    )
    source = { mcp: Object.keys(command).length > 0 ? command : url }
  } else if (entry.openapi !== undefined) {
    source = { openapi: taken('spec') }
  } else if (entry.script !== undefined) {
    source = { script: entry.script.source }
  } else {
    const key = [ToolKey.GRAPHQL, ToolKey.FUNCTIONS, ToolKey.PROGRAM].find(
      (one) => entry[one] !== undefined,
    )
    source = key === undefined ? { cli: entry.spec } : { [key]: entry[key] }
  }
  const interfaces: JsonObject = {}
  if (entry.shell_enabled === false) interfaces.cli = false
  else if (entry.alias !== undefined) interfaces.cli = entry.alias
  if (entry.mcp_enabled === true) interfaces.mcp = true
  if (entry.code_mode !== undefined) interfaces.code_mode = entry.code_mode
  return { source, ...stated({ machine, runtime: entry.runtime, config, interfaces }) }
}

/**
 * What one session's record brings back that neither the workspace's env nor
 * its profile states, as a profile of its own: a pointer read when the
 * session names it, or a policy program run on its lines.
 */
function ownProfile(
  record: JsonObject,
  env: JsonObject,
  profiles: Readonly<Record<string, Record<string, unknown>>>,
): JsonObject {
  const profile = profiles[(record.profile as string | null | undefined) ?? ''] ?? {}
  const known: JsonObject = { ...env, ...(profile.env as JsonObject | undefined) }
  const pointers = Object.fromEntries(
    Object.entries((record.managed ?? {}) as Record<string, JsonObject>).filter(
      ([name, pointer]) => !samePointer(known[name], pointer),
    ),
  )
  const policy = (profile.policy ?? {}) as Record<string, JsonObject[]>
  const programs: JsonObject = {}
  for (const [method, entries] of Object.entries(
    (record.scripts ?? {}) as Record<string, JsonObject[]>,
  )) {
    const held = entries.map((entry) => programOf(entry, entry))
    const listed = (policy[method] ?? []).map((entry) =>
      programOf(entry.script as JsonObject, entry),
    )
    if (sortedJson(held) !== sortedJson(listed)) programs[method] = held
  }
  return stated({ env: pointers, policy: programs })
}

function samePointer(entry: unknown, pointer: JsonObject): boolean {
  return (
    isPlainObject(entry) &&
    ['from', 'ref', 'key'].every((key) => (entry[key] ?? '') === (pointer[key] ?? ''))
  )
}

/**
 * A policy program as a profile states it, from what holds its source and
 * what holds its runtime and env: a session's record, or a saved profile,
 * which spell its runtime's config apart.
 */
function programOf(script: JsonObject, entry: JsonObject): JsonObject {
  const named = isPlainObject(entry.runtime)
    ? entry.runtime
    : { name: entry.runtime, config: entry.config }
  const config = snakeKeys((named.config ?? {}) as JsonObject)
  return {
    script: { source: script.source, language: script.language },
    runtime: Object.keys(config).length > 0 ? { name: named.name, config } : named.name,
    env: entry.env ?? {},
  }
}
