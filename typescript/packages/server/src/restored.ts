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

import { cliSpecFor, knownCliNames } from '@struktoai/mirage-core/commands/cli/specs'
import type { CLI } from '@struktoai/mirage-core/commands/cli/types'
import { GraphQLConfig } from '@struktoai/mirage-core/core/graphql/config'
import { MCPConfig } from '@struktoai/mirage-core/core/mcp/config'
import { OpenAPIConfig } from '@struktoai/mirage-core/core/openapi/config'
import { statedProcesses } from '@struktoai/mirage-core/execution/process/config'
import { IOConfig } from '@struktoai/mirage-core/io/config'
import { MAX_BODY_BYTES, MAX_MEMORY } from '@struktoai/mirage-core/io/memory'
import { profileFromDict } from '@struktoai/mirage-core/policy/profile'
import type { Grammar } from '@struktoai/mirage-core/policy/types'
import { CODE_MODE, IN_PROCESS } from '@struktoai/mirage-core/runtime/constants'
import {
  type Ceilings,
  DEFAULT_READ_SPEC,
  type JsonObject,
  type JsonValue,
  type MountMode,
  VFSName,
  WritePolicy,
  underCeiling,
  weakerMode,
} from '@struktoai/mirage-core/types'
import { normDir } from '@struktoai/mirage-core/utils/path'
import { isPlainObject } from '@struktoai/mirage-core/utils/records'
import { sortedJson } from '@struktoai/mirage-core/utils/sort'
import { CodeModeLimits } from '@struktoai/mirage-core/workspace/code_mode/config'
import { DEFAULT_PROFILE, MAX_ENV } from '@struktoai/mirage-core/workspace/session/constants'
import {
  commandRules,
  compileProfile,
  narrow,
} from '@struktoai/mirage-core/workspace/session/resolve'
import { SessionState } from '@struktoai/mirage-core/workspace/session/session'
import { BUILTIN_GRAMMARS } from '@struktoai/mirage-core/workspace/session/validate'
import { StateKey, ToolKey } from '@struktoai/mirage-core/workspace/snapshot/keys'
import {
  TOOL_SOURCES,
  checkFormatVersion,
  checkSavedEntries,
  restoresAsFreshRAM,
  savedToolConfig,
  savedVfs,
} from '@struktoai/mirage-core/workspace/snapshot/state'
import type {
  CLISnapshot,
  MountSnapshot,
  WorkspaceStateDict,
} from '@struktoai/mirage-core/workspace/snapshot/types'
import * as z from '@struktoai/mirage-core/zod'
import { type OverrideShape, overrideTools } from './clone.ts'
import { writtenConfig } from './resources/fields.ts'
import type { ServerHost } from './routes.ts'

// The settings a snapshot records, at the values a config that leaves them
// out gets: the config shown names the others only.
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
  [StateKey.MAX_MEMORY]: MAX_MEMORY,
  [StateKey.MAX_ENV]: MAX_ENV,
  [StateKey.MAX_BODY_BYTES]: MAX_BODY_BYTES,
}
const SAVED: ReadonlySet<string> = new Set([
  ...Object.keys(DEFAULTS),
  StateKey.CACHE,
  StateKey.TOOLS,
  StateKey.ENV,
])
// What a session may do, by its record, which a restore takes as saved.
const RULES = [
  'mount_modes',
  'hidden_paths',
  'shown_paths',
  'hide_reasons',
  'hidden_vars',
  'command_trees',
  'scripts',
  'command_limits',
  'network',
  'processes',
]

/** The entries of `block` that say something: Python's truth of each value. */
function stated(block: JsonObject): JsonObject {
  return Object.fromEntries(
    Object.entries(block).filter(([, value]) =>
      isPlainObject(value) ? Object.keys(value).length > 0 : Boolean(value),
    ),
  )
}

/** A config no schema reads under the keys a config file writes, where a snapshot here holds its options' own. */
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
 * here. The server's `ceilings` hold the defaults too. Throws when the
 * state holds what no workspace saves, or the override is malformed. The
 * `host` knows the names its backends write their settings under. Mirrors
 * Python's `restored_config`.
 */
export async function restoredConfig(
  state: WorkspaceStateDict,
  override: OverrideShape | undefined,
  ceilings: Ceilings,
  host: Pick<ServerHost, 'vfsSchemas'>,
): Promise<Record<string, JsonValue>> {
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
  const defaults = {
    ...DEFAULTS,
    [StateKey.MAX_MEMORY]: underCeiling(MAX_MEMORY, ceilings.maxMemory),
    [StateKey.MAX_ENV]: underCeiling(MAX_ENV, ceilings.maxEnv),
  }
  for (const [key, fallback] of Object.entries(defaults)) {
    // One a snapshot from before it existed leaves out is restored as its default.
    const held = saved[key]
    if (held !== undefined && sortedJson(held) !== sortedJson(fallback)) view[key] = held
  }
  const { limit, max_drain_bytes: drain } = state.cache
  if (limit > 0) {
    view.cache = { type: 'ram', limit, ...(drain == null ? {} : { max_drain_bytes: drain }) }
  }
  view.mounts = await mountsOf(state, view.mounts, host)
  const configs = overrideTools(override)
  const known = new Set(knownCliNames())
  const tools = state.tools.map((entry) => {
    const kept = savedToolConfig(entry) ?? {}
    const schema = toolSchema(entry, known)
    const own = schema === null ? kept : writtenConfig(schema, kept)
    const config = Object.hasOwn(configs, entry.name) ? configs[entry.name] : own
    return [entry.name, toolOf(entry, config as JsonObject)] as const
  })
  if (tools.length > 0) view.tools = Object.fromEntries(tools)
  const env: JsonObject = { ...state.env.env, ...state.env.managed }
  if (Object.keys(env).length > 0) view.env = env
  const profiles = state.profiles
  const inherits = state.profile !== null || Object.hasOwn(profiles, DEFAULT_PROFILE)
  const own: JsonObject = {}
  const grammars = grammarsOf(state.tools, known)
  const given = new Map<string | null, GivenRules>()
  for (const session of state.sessions) {
    const record = session as unknown as JsonObject
    const named = record.profile
    const profile = typeof named === 'string' && Object.hasOwn(profiles, named) ? named : null
    let rules = given.get(profile)
    if (rules === undefined) {
      rules = rulesUnder(profile, state, grammars)
      given.set(profile, rules)
    }
    const stated = profile === null ? undefined : profiles[profile]
    let held = ownProfile(record, stated, rules, env)
    // No session is created outside every profile where one is the default.
    if (held === null && profile === null && inherits) held = profileOf(rulesOf(record))
    if (held === null) continue
    const name = `session:${session.session_id}`
    if (Object.hasOwn(profiles, name)) {
      throw new Error(`the snapshot saves a profile named '${name}'`)
    }
    own[name] = held
  }
  if (Object.keys(own).length > 0) view.profiles = { ...profiles, ...own }
  return view as Record<string, JsonValue>
}

/** The mounts a load builds, by prefix. */
async function mountsOf(
  state: WorkspaceStateDict,
  blocks: unknown = {},
  host: Pick<ServerHost, 'vfsSchemas'>,
): Promise<JsonObject> {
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
    view[prefix.slice(0, -1) || '/'] = await mountOf(saved, placed.get(prefix), state, host)
    placed.delete(prefix)
  }
  // A block at a prefix the snapshot lacks mounts nothing, but its VFS is
  // built all the same.
  for (const [prefix, block] of placed) view[prefix.slice(0, -1) || '/'] = block
  return view
}

/**
 * A saved backend's config as a config file writes it. One this host does
 * not ship, a plugin's or a class's, takes its config as written.
 */
async function writtenBackend(
  name: string,
  config: JsonObject,
  { vfsSchemas }: Pick<ServerHost, 'vfsSchemas'>,
): Promise<JsonObject> {
  const schema = Object.hasOwn(vfsSchemas, name) ? await vfsSchemas[name]?.() : undefined
  if (schema !== undefined) return writtenConfig(schema, config)
  return (Object.values(VFSName) as string[]).includes(name) ? snakeKeys(config) : { ...config }
}

/**
 * One mount a load builds, as a config block, its settings named where they
 * are not the ones a block leaving them out gets.
 *
 * An override replaces the backend, which is read by the default policy, and
 * the command limits where it states any. The rest comes back as saved,
 * whatever the override says (`buildMountArgs`).
 */
async function mountOf(
  saved: MountSnapshot,
  placed: JsonObject | undefined,
  state: WorkspaceStateDict,
  host: Pick<ServerHost, 'vfsSchemas'>,
): Promise<JsonObject> {
  let backend = placed
  let read: JsonObject = {}
  if (backend === undefined) {
    const name = savedVfs(saved)
    const held = (saved.vfs_state as { config?: unknown }).config
    const config = await writtenBackend(name, isPlainObject(held) ? held : {}, host)
    // A disk comes back in RAM, never at the saved root.
    if (restoresAsFreshRAM(saved)) delete config.root
    backend = { vfs: name, config }
    if (saved.read !== DEFAULT_READ_SPEC.policy || saved.ttl !== DEFAULT_READ_SPEC.ttl) {
      read = { read: saved.read, ttl: saved.ttl }
    }
  }
  const { vfs, config, command_limits: limits } = backend
  return {
    vfs,
    mode: saved.mode,
    ...read,
    ...(saved.write === state.write ? {} : { write: saved.write }),
    ...stated({
      config,
      index: saved.index_config,
      sync: saved.sync,
      command_limits: saved.command_limits,
    }),
    ...stated({ command_limits: limits }),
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
  const { name, alias = name } = entry
  // What a config that names no interfaces gets.
  const fallback: JsonObject = {
    cli: entry.mcp === undefined,
    mcp: entry.mcp !== undefined,
    code_mode: entry.program === undefined,
  }
  const resolved: JsonObject = {
    cli: (entry.shell_enabled ?? !entry.mcp_only) && (alias === name || alias),
    mcp: entry.mcp_enabled ?? false,
    code_mode: entry.code_mode ?? fallback.code_mode,
  }
  const interfaces = Object.fromEntries(
    Object.entries(resolved).filter(([key, held]) => held !== fallback[key]),
  )
  if (machine === IN_PROCESS) machine = null
  return { source, ...stated({ machine, runtime: entry.runtime, config, interfaces }) }
}

/** The rules a profile gives: each mount's mode, and the rest as text to compare. */
interface GivenRules {
  readonly modes: Readonly<Record<string, MountMode>>
  readonly rest: string
}

function givenRules({ mount_modes: modes, ...rest }: JsonObject): GivenRules {
  return { modes: (modes ?? {}) as Record<string, MountMode>, rest: sortedJson(rest) }
}

/**
 * The CLI a saved tool names, or null for one with a source of its own,
 * whatever its name, and for a CLI this server lacks.
 */
function namedCli(entry: CLISnapshot, known: ReadonlySet<string>): CLI | null {
  const sourced = TOOL_SOURCES.some(([key]) => entry[key] !== undefined)
  return sourced || !known.has(entry.spec) ? null : cliSpecFor(entry.spec)
}

/** The schema a saved tool's config is read with, or null for a config of its own keys. */
function toolSchema(entry: CLISnapshot, known: ReadonlySet<string>): z.ZodObject | null {
  if (entry.mcp !== undefined) return MCPConfig
  if (entry.openapi !== undefined) return OpenAPIConfig
  if (entry.graphql !== undefined) return GraphQLConfig
  const model = namedCli(entry, known)?.configModel
  return model instanceof z.ZodObject ? model : null
}

/**
 * The grammars a profile's command rules are read with: the built-in
 * commands' and those of the CLIs the saved tools name. A rule on any other
 * command stays as written.
 */
function grammarsOf(
  tools: readonly CLISnapshot[],
  known: ReadonlySet<string>,
): Map<string, Grammar> {
  const grammars = new Map(BUILTIN_GRAMMARS)
  for (const entry of tools) {
    const cli = namedCli(entry, known)
    if (cli === null) continue
    grammars.set(entry.alias ?? entry.name, { spec: cli.spec, tree: true, passthrough: false })
  }
  return grammars
}

/** What a session created under a saved profile, or null for none, records of its rules. */
function rulesUnder(
  name: string | null,
  state: WorkspaceStateDict,
  grammars: ReadonlyMap<string, Grammar>,
): GivenRules {
  const profile = name === null ? null : profileFromDict(state.profiles[name] ?? {})
  const processes = state.processes === null ? null : statedProcesses(state.processes)
  const commands = commandRules(profile, null, grammars, true)
  const session = new SessionState({ sessionId: '' })
  narrow(session, compileProfile(profile, name, processes, commands))
  return givenRules(rulesOf(session.toDict(false) as JsonObject))
}

/**
 * The rules a session's record holds. A command tree its inline permissions
 * added is left out: it only refuses more.
 */
function rulesOf(record: JsonObject): JsonObject {
  const rules = Object.fromEntries(
    RULES.filter((key) => record[key] != null).map((key) => [key, record[key]]),
  )
  const trees = ((rules.command_trees ?? []) as JsonObject[]).filter((tree) => !tree.inline)
  delete rules.command_trees
  return trees.length > 0 ? { ...rules, command_trees: trees } : rules
}

/**
 * What one session's record brings back that neither the workspace's env nor
 * its profile states, as a profile of its own: a pointer read when the
 * session names it, and its rules where they are not the ones its profile
 * gives. null when it brings back nothing of the kind.
 */
function ownProfile(
  record: JsonObject,
  profile: Readonly<Record<string, unknown>> | undefined,
  given: GivenRules,
  env: JsonObject,
): JsonObject | null {
  const stated = (profile?.env ?? {}) as JsonObject
  const pointers = Object.fromEntries(
    Object.entries((record.managed ?? {}) as Record<string, JsonObject>).filter(
      ([name, pointer]) =>
        !samePointer(Object.hasOwn(stated, name) ? stated[name] : env[name], pointer),
    ),
  )
  const held = rulesOf(record)
  const own = sameRules(givenRules(held), given) ? null : profileOf(held)
  return Object.keys(pointers).length > 0 ? { ...own, env: pointers } : own
}

/**
 * Whether a session holds the rules its profile gives, but for a mount at a
 * weaker mode, which a session may be created with.
 */
function sameRules(held: GivenRules, given: GivenRules): boolean {
  return (
    held.rest === given.rest &&
    Object.entries(given.modes).every(([prefix, mode]) => {
      const own = held.modes[prefix]
      return own !== undefined && weakerMode(own, mode) === own
    })
  )
}

/** A session's rules as the profile that states them. */
function profileOf(rules: JsonObject): JsonObject {
  const profile: JsonObject = Object.fromEntries(
    ['command_limits', 'network', 'processes']
      .filter((key) => key in rules)
      .map((key) => [key, rules[key]]),
  )
  const mounts: Record<string, JsonObject> = Object.fromEntries(
    Object.entries((rules.mount_modes ?? {}) as JsonObject).map(([prefix, mode]) => [
      prefix,
      { mode },
    ]),
  )
  for (const tree of (rules.command_trees ?? []) as { mount: string; commands: JsonObject }[]) {
    const at = tree.mount === '' ? profile : (mounts[tree.mount] ??= {})
    at.commands = tree.commands
  }
  const paths: JsonObject = {}
  if ('hidden_paths' in rules) {
    const hidden = rules.hidden_paths as { paths: string[]; patterns: string[] }
    paths.hide = [...hidden.paths, ...hidden.patterns]
  }
  if ('shown_paths' in rules) {
    const { entries } = rules.shown_paths as { entries: { path: string; mode?: string }[] }
    paths.show = Object.fromEntries(entries.map(({ path, mode }) => [path, mode ?? null]))
  }
  if ('hide_reasons' in rules) paths.reasons = rules.hide_reasons
  if (Object.keys(mounts).length > 0) profile.mounts = mounts
  if (Object.keys(paths).length > 0) profile.paths = paths
  if ('hidden_vars' in rules) {
    const names = rules.hidden_vars as { names: string[]; patterns: string[] }
    profile.vars = { hide: [...names.names, ...names.patterns] }
  }
  if ('scripts' in rules) {
    profile.policy = Object.fromEntries(
      Object.entries(rules.scripts as Record<string, JsonObject[]>).map(([method, entries]) => [
        method,
        entries.map(programOf),
      ]),
    )
  }
  return profile
}

function samePointer(entry: unknown, pointer: JsonObject): boolean {
  return (
    isPlainObject(entry) &&
    ['from', 'ref', 'key'].every((key) => (entry[key] ?? '') === (pointer[key] ?? ''))
  )
}

/** A policy program as a profile states it, from a session's record. */
function programOf(entry: JsonObject): JsonObject {
  const { runtime: name } = entry
  const config = snakeKeys((entry.config ?? {}) as JsonObject)
  return {
    script: { source: entry.source, language: entry.language },
    runtime: Object.keys(config).length > 0 ? { name, config } : name,
    env: entry.env ?? {},
  }
}
