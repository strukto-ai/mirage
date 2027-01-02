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

import type { BackendClient } from './core/api/base.ts'
import type { CacheConfig, RedisCacheConfig } from './cache/file/config.ts'
import type { IndexConfig, RedisIndexConfig } from './cache/index/config.ts'
import { SOURCE_CLIS } from './commands/cli/constants.ts'
import { functionsCli } from './commands/cli/functions/build.ts'
import { mcpSource } from './commands/cli/mcp/build.ts'
import { MCPToolsError } from './commands/cli/mcp/errors.ts'
import { parseMCPConfig, type MCPConfig } from './core/mcp/config.ts'
import { discoverSource as discoverOpenAPISource } from './commands/cli/openapi/index.ts'
import type { OpenAPISource } from './core/openapi/types.ts'
import { HTTP_URL } from './core/api/constants.ts'
import { GraphQLSpecError } from './core/graphql/errors.ts'
import { OpenAPISpecError } from './core/openapi/errors.ts'
import { loadDocument } from './core/openapi/spec.ts'
import { cliSpecFor } from './commands/cli/specs.ts'
import { CLI, placementError } from './commands/cli/types.ts'
import { CommandSpec } from './commands/spec/types.ts'
import { IOConfig } from './io/config.ts'
import {
  narrowed,
  networkBound,
  networkLayer,
  networkRoutes,
  NetworkRule,
  type NetworkSetting,
  runWithNetwork,
} from './io/network.ts'
import { parseCommandLimits } from './policy/builtin/output_cap.ts'
import {
  folderMountKey,
  parseProgram,
  SessionProfile,
  type ProfilePolicy,
} from './policy/profile.ts'
import { statedProcesses } from './execution/process/config.ts'
import { BIN_PREFIX } from './shell/constants.ts'
import type { MachineHandle } from './machine/handle.ts'
import { checkMountSync } from './machine/sync/config.ts'
import type { MountSyncConfig } from './machine/sync/types.ts'
import {
  validateMountedSync,
  validateSyncMachine,
  validateSyncPrefixes,
  validateSyncProfile,
  validateSyncStorage,
} from './machine/sync/validation.ts'
import { bindMount, bindTool } from './auth/bindings.ts'
import { checkConnectionName, checkConnections, resolveConnections } from './auth/config.ts'
import { STRUKTO } from './resources/constants.ts'
import { validateHttpAuthInput, validateResolvedAuth } from './auth/input.ts'
import type { Connection } from './auth/types.ts'
import { validateDocument } from './rs/document.ts'
import { Runtime } from './runtime/base.ts'
import type { RuntimeOptions } from './runtime/config.ts'
import { HOST, IN_PROCESS, REMOTE } from './runtime/constants.ts'
import { buildEntry } from './runtime/table.ts'
import { type CodeMode, ScriptSource } from './runtime/types.ts'
import { CodeModeLimits } from './workspace/code_mode/config.ts'
import { EnvVar, SecretSource, type EnvEntries, type SecretEntries } from './secrets/config.ts'
import {
  configHoldsPointer,
  fetchedValues,
  isConfigPointer,
  resolveConfigSecrets,
  resolveSourcesFor,
} from './secrets/sources.ts'
import { maskValues } from './secrets/summary.ts'
import type { ResolvedSource } from './secrets/types.ts'
import {
  KERNEL_BACKENDS,
  MountBackend,
  MountMode,
  parseMountMode,
  ReadPolicy,
  type ReadSpec,
  VFSName,
} from './types.ts'
import { parseSystemTime } from './utils/clock.ts'
import { snakeToCamel } from './utils/normalize.ts'
import { norm } from './utils/path.ts'
import { isPlainObject } from './utils/records.ts'
import { parseLimit } from './utils/size.ts'
import { checkInterfaces, checkSourceName } from './workspace/tools/registry.ts'
import { Tool } from './tools/base.ts'
import type { ToolSource, ToolInterfaces } from './tools/types.ts'
import { stdioCommand, type ToolBlock } from './workspace/tools/config.ts'
import { hostCli, toolDeclaration, type ToolInput } from './workspace/tools/input.ts'
import type { ResolvedToolInterfaces, ToolRegistration } from './workspace/tools/types.ts'
import { coerceReadPolicy, resolveReadSpec } from './workspace/mount/read_policy.ts'
import { Mount } from './workspace/mount/spec.ts'
import { coerceWritePolicy } from './workspace/mount/write_policy.ts'
import type { WorkspaceStateStore } from './workspace/store/base.ts'
import type { WorkspaceOptions } from './workspace/workspace/types.ts'
import type { VFS } from './vfs/base.ts'
import { HISTORY_PREFIX } from './core/history/constants.ts'
import { MACHINE_MARK } from './vfs/machine/constants.ts'
import { DEV_PREFIX } from './workspace/mount/constants.ts'
import { getLogger } from './utils/log.ts'
import { compareCodePoints } from './stdlib/str.ts'
import { abortable } from './stdlib/asyncio.ts'

const logger = getLogger('mirage.config')

function coerceMountMode(value: string | undefined, fallback: MountMode): MountMode {
  if (value === undefined) return fallback
  return parseMountMode(value.toLowerCase())
}

/** True for the docker-style single-line script path form (.py/.js/.mjs). */
export function isScriptPath(value: string): boolean {
  return !value.includes('\n') && ['.py', '.js', '.mjs'].some((ext) => value.trim().endsWith(ext))
}

// Config carries a reference, the wire carries content (the docker
// build-context model): the value must be a path to a .py/.js/.mjs file,
// read at load time. In code, a program is passed as a ScriptSource. The
// extension stamps the script's language.
export function loadScriptSource(value: string, host: ConfigHost): ScriptSource {
  if (!isScriptPath(value)) {
    throw new Error(
      `a config script must reference a .py/.js file (e.g. script: guard.py), got '${value}'`,
    )
  }
  const path = value.trim()
  const language = path.endsWith('.js') || path.endsWith('.mjs') ? 'js' : 'python'
  return new ScriptSource(host.readScript(path), language, path.endsWith('.mjs'))
}

/**
 * Read the Python file a `functions` entry references, as `loadScriptSource`
 * reads a script's. Mirrors Python's `_load_functions_source`.
 */
export function loadFunctionsSource(value: string, host: ConfigHost): string {
  if (value.includes('\n') || !value.trim().endsWith('.py')) {
    throw new Error(
      `a config functions must reference a .py file (e.g. functions: orders.py), got '${value}'`,
    )
  }
  return host.readScript(value.trim())
}

/**
 * Load the `Runtime` subclass a `source:Class` reference names.
 *
 * The runtime twin of the `vfs:` and `cli:` reference forms: a
 * deployment ships a runtime as a file and names it from yaml with no
 * host program calling `registerRuntime`. The class is constructed with
 * the uniform `(captures, config)` options like a builtin, so the entry's
 * other keys reach it unchanged. Mirrors the reference branch of
 * `_runtime_for` in `mirage/runtime/table.py`.
 */
async function loadRuntimeClass(
  ref: string,
  host: ConfigHost,
): Promise<new (options?: RuntimeOptions<never>) => Runtime> {
  const loaded = await host.loadRef(ref)
  if (typeof loaded !== 'function' || !(loaded.prototype instanceof Runtime)) {
    throw new Error(`${JSON.stringify(ref)} is not a Runtime subclass`)
  }
  return loaded as new (options?: RuntimeOptions<never>) => Runtime
}

/**
 * Turn the `machines:` block into each machine: its handle, or the
 * runtime an engine provider runs. An `in_process` entry's `runtime` may
 * be a `source:Class` reference, loaded here, since loading is async, and
 * handed to `buildEntry` as its class.
 * Mirrors `_build_machines` in `mirage/config.py`.
 *
 * @param machines each entry by name: its `provider`, what it captures and how to reach it.
 * @param sources the sources a pointer in an entry reads from.
 * @param host the config loader's runtime.
 * @param synced the SQL mount sync declarations.
 */
async function buildMachines(
  machines: Record<string, Record<string, unknown>>,
  sources: Readonly<Record<string, ResolvedSource>> | undefined,
  host: ConfigHost,
  synced: readonly MountSyncConfig[],
): Promise<Record<string, MachineHandle | Runtime>> {
  const out = Object.create(null) as Record<string, MachineHandle | Runtime>
  for (const [name, entry] of Object.entries(machines)) {
    const read = await resolveConfigSecrets(entry, sources, `machines.${name}`)
    try {
      const ref = read.runtime
      const spec =
        read.provider === IN_PROCESS && typeof ref === 'string' && ref.includes(':')
          ? { ...read, runtime: await loadRuntimeClass(ref, host) }
          : read
      const [handle, runtime] = buildEntry(name, spec)
      if (handle !== null && isConfigPointer(entry.mountType)) {
        validateSyncMachine(name, handle.config.mountType, synced)
      }
      out[name] = handle ?? runtime
    } catch (err) {
      // A check that quotes the value it refused would hand back a secret
      // the config read, and the create route answers this message as its
      // detail. No cause, for the same reason: it carries the original.
      const message = err instanceof Error ? err.message : String(err)
      const masked = maskValues(message, fetchedValues(entry, read))
      if (masked === message) throw err
      throw new Error(masked)
    }
  }
  return out
}

function camelizeKeys(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) out[snakeToCamel(k)] = v
  return out
}

// Python's index block models refuse a ttl that is not a number
// (StrictFloat) and a non-string url or key_prefix at load. This stops at
// the first bad value, so it checks them in the models' field order.
function validateIndexValues(value: unknown, what: string): void {
  if (!isPlainObject(value)) return
  if (value.ttl !== undefined && typeof value.ttl !== 'number') {
    throw new Error(`config \`${what}.ttl\` must be a number`)
  }
  if (value.url !== undefined && typeof value.url !== 'string') {
    throw new Error(`config \`${what}.url\` must be a string`)
  }
  if (value.key_prefix !== undefined && typeof value.key_prefix !== 'string') {
    throw new Error(`config \`${what}.key_prefix\` must be a string`)
  }
}

/**
 * Refuse a mount block whose read policy and bound disagree.
 *
 * Both rules live at the config loader rather than in the mount-time
 * verdict: once a ReadSpec exists its ttl has already defaulted, so
 * `bounded` written without a bound is indistinguishable from `read:`
 * left out entirely. Python refuses the same pair in `MountBlock`'s
 * model validator, which is the same entry point.
 */
function validateReadBlock(prefix: string, block: Record<string, unknown>): void {
  // Coerce once, then apply both dependent-key rules to the normalised
  // value. Comparing the raw one let `read: BOUNDED` -- a spelling both
  // languages accept -- skip the bound rule that Python enforces.
  const declared = block.read ?? undefined
  const policy = declared === undefined ? undefined : coerceReadPolicy(declared)
  const ttl = block.ttl ?? undefined
  // The bound's type is judged whatever `read:` says, and before the
  // dependent-key rules, because that is where Python judges it: a
  // field validator, which runs ahead of the model validator carrying
  // those rules. Left until after them, `ttl: "30"` with no `read:`
  // came back naming the missing policy on one host and the unusable
  // bound on the other.
  if (ttl !== undefined && (typeof ttl !== 'number' || !Number.isInteger(ttl))) {
    throw new Error(`mount \`${prefix}\`: ttl must be whole seconds, got ${JSON.stringify(ttl)}`)
  }
  if (ttl !== undefined && policy === undefined) {
    throw new Error(`mount \`${prefix}\`: ttl pins the read bound; it takes read: bounded`)
  }
  if (policy === ReadPolicy.BOUNDED && ttl === undefined) {
    throw new Error(`mount \`${prefix}\`: read: bounded needs a bound; set ttl:`)
  }
  if (ttl !== undefined && ttl < 1) {
    throw new Error(`mount \`${prefix}\`: ttl must be at least 1 second, got ${String(ttl)}`)
  }
}

/**
 * Reject any key no Python config model declares, before normalization
 * folds snake_case into camelCase and the distinction is gone.
 */
function validateConfigKeys(raw: Record<string, unknown>): ReadonlyMap<string, MountSyncConfig> {
  validateDocument('config', raw, 'config')
  if (raw.code_mode_limits != null) CodeModeLimits.fromConfig(raw.code_mode_limits)
  if (raw.connections !== undefined) checkConnections(raw.connections)
  parseCommandLimits(raw.command_limits)
  if (raw.max_body_bytes !== undefined && raw.max_body_bytes !== null) {
    parseLimit(raw.max_body_bytes as string | number, 'max_body_bytes')
  }
  if (raw.max_memory !== undefined && raw.max_memory !== null) {
    parseLimit(raw.max_memory as string | number, 'max_memory')
  }
  if (raw.max_env !== undefined && raw.max_env !== null) {
    parseLimit(raw.max_env as string | number, 'max_env')
  }
  if (raw.network !== undefined) {
    const layer = networkLayer(raw.network)
    new NetworkRule(
      layer === null ? [] : [layer],
      false,
      networkRoutes(raw.network as NetworkSetting),
    )
  }
  if (raw.system_time !== undefined && raw.system_time !== null) {
    if (typeof raw.system_time !== 'string') throw new Error('system_time must be a string')
    parseSystemTime(raw.system_time)
  }
  if (
    raw.code_mode !== undefined &&
    raw.code_mode !== null &&
    raw.code_mode !== 'codex' &&
    raw.code_mode !== 'claude_code'
  ) {
    throw new Error("code_mode must be 'codex' or 'claude_code'")
  }
  // At the sync entry point, as Python's WorkspaceConfig validator is, so the CLI
  // refuses a bad value before it POSTs the document to the daemon.
  if (raw.read !== undefined && raw.read !== null) resolveReadSpec(raw.read, undefined)
  if (raw.write !== undefined && raw.write !== null) coerceWritePolicy(raw.write)
  const synced = new Map<string, MountSyncConfig>()
  if (isPlainObject(raw.mounts)) {
    for (const [prefix, block] of Object.entries(raw.mounts)) {
      if (!isPlainObject(block)) throw new Error(`mount \`${prefix}\` must be a mapping`)
      validateDocument('config', block, `mount \`${prefix}\``, { names: 'mount' })
      checkConnectionName(block.connection)
      if (block.vfs == null && block.connection == null)
        throw new Error('mount requires vfs or connection')
      if (block.vfs != null && (typeof block.vfs !== 'string' || !block.vfs.trim()))
        throw new Error('mount requires a nonempty vfs')
      if (block.connection != null && block.config !== undefined && !isPlainObject(block.config))
        throw new Error('connection mount config must be a mapping')
      // Before the read rules, as pydantic checks fields before them.
      validateDocument('config', block.index, `mounts.${prefix}.index`, { names: 'index' })
      validateIndexValues(block.index, `mounts.${prefix}.index`)
      validateReadBlock(prefix, block)
      if (block.write !== undefined && block.write !== null) coerceWritePolicy(block.write)
      parseCommandLimits(block.command_limits)
      if (block.sync !== undefined) {
        const sync = checkMountSync(block.sync, `mount '${prefix}': sync`)
        if (block.vfs !== VFSName.SQL) throw new Error(`mount '${prefix}': sync requires vfs: sql`)
        validateSyncStorage(prefix, block.config)
        synced.set(prefix, sync)
      }
    }
  }
  const roots = validateSyncPrefixes(
    isPlainObject(raw.mounts) ? Object.keys(raw.mounts) : [],
    synced,
  )
  if (raw.tools != null) checkTools(raw.tools, sandboxNames(raw.machines))
  // The profiles validate through the core's own validators (the same
  // shape the SDK and REST take), so a typo like `path:` on a deny rule
  // fails here rather than widening the rule.
  if (raw.profiles !== undefined && raw.profiles !== null) {
    const mounts = [
      ...(isPlainObject(raw.mounts) ? Object.keys(raw.mounts) : []),
      BIN_PREFIX,
      DEV_PREFIX,
      HISTORY_PREFIX,
    ]
    for (const [name, doc] of Object.entries(parseProfiles(raw.profiles))) {
      const key = folderMountKey(doc, mounts)
      if (key !== null) throw new Error(`profile ${name}: mounts key ${key} is not a mount`)
      validateSyncProfile(name, doc, roots)
    }
  }
  if (raw.machines !== undefined && raw.machines !== null) {
    if (!isPlainObject(raw.machines)) throw new Error('config `machines` must be a mapping')
    const declarations = [...synced.values()]
    for (const [name, entry] of Object.entries(raw.machines)) {
      if (!isPlainObject(entry)) throw new Error(`machine \`${name}\` must be a mapping`)
      if (entry.provider !== HOST && entry.provider !== IN_PROCESS && entry.provider !== REMOTE) {
        validateSyncMachine(name, entry.mount_type ?? entry.mountType, declarations)
      }
    }
  }
  if (raw.route_policy !== undefined && raw.route_policy !== null) {
    parseProgram(raw.route_policy, 'route_policy')
  }
  if (raw.processes !== undefined && raw.processes !== null) statedProcesses(raw.processes)
  if (raw.profile !== undefined && raw.profile !== null) {
    if (typeof raw.profile !== 'string') throw new Error('profile must be a string')
    const known = isPlainObject(raw.profiles) ? Object.keys(raw.profiles) : []
    if (!known.includes(raw.profile)) {
      throw new Error(`unknown profile ${JSON.stringify(raw.profile)}`)
    }
  }
  if (raw.io !== undefined) {
    if (!isPlainObject(raw.io)) throw new Error('io must be a mapping')
    validateDocument('config', raw.io, 'io', { names: 'io' })
    new IOConfig(camelizeKeys(raw.io))
  }
  validateDocument('config', raw.cache, 'cache', { names: 'cache' })
  if (isPlainObject(raw.cache) && raw.cache.limit !== undefined) {
    parseLimit(raw.cache.limit as string | number, 'limit')
  }
  validateDocument('config', raw.index, 'index', { names: 'index' })
  validateIndexValues(raw.index, 'index')
  validateDocument('config', raw.store, 'store', { names: 'store' })
  // The env block: one map, name -> entry. Entries validate through the
  // core schema (the same one `varsFromEntries` applies at build), so a
  // bad entry fails at load naming the variable, and the block travels
  // raw -- variable names must not be camelized and a literal's text must
  // arrive verbatim.
  if (raw.env !== undefined && raw.env !== null) {
    if (!isPlainObject(raw.env)) throw new Error('config `env` must be a mapping')
    for (const [name, entry] of Object.entries(raw.env)) {
      if (typeof entry === 'string') continue
      if (!isPlainObject(entry)) {
        throw new Error(`config \`env.${name}\` must be a string or a mapping`)
      }
      const parsed = EnvVar.safeParse(entry)
      if (!parsed.success) {
        const detail = parsed.error.issues[0]?.message ?? parsed.error.message
        throw new Error(`config \`env.${name}\`: ${detail}`)
      }
    }
  }
  // The source table: one map, instance name -> declaration. Blocks
  // validate through the core schema (the same one the workspace applies
  // at build), so a pointer at a source that cannot bootstrap another
  // fails at load naming the instance. The block travels raw: an
  // instance name must not be camelized, and a source's own config keys
  // are snake_case for the same reason a mount's are.
  if (raw.secrets !== undefined && raw.secrets !== null) {
    if (!isPlainObject(raw.secrets)) throw new Error('config `secrets` must be a mapping')
    for (const [name, block] of Object.entries(raw.secrets)) {
      if (!isPlainObject(block)) throw new Error(`config \`secrets.${name}\` must be a mapping`)
      validateDocument('config', block, `config \`secrets.${name}\``, { names: 'source' })
      const parsed = SecretSource.safeParse(block)
      if (!parsed.success) {
        const detail = parsed.error.issues[0]?.message ?? parsed.error.message
        throw new Error(`config \`secrets.${name}\`: ${detail}`)
      }
    }
  }
  return synced
}

// Workspace YAML uses Python's snake_case keys (default_session_id, the
// cache/index key_prefix/max_drain_bytes, ...). TS code stays camelCase, so
// normalize at the boundary: camelize the top-level keys plus the cache and
// index blocks. A mount block is left in its own spelling but for its
// `index:`: its `config:` carries VFS credentials whose snake_case keys
// (aws_access_key_id, ...) are consumed downstream as-is, and
// command_limits is parsed separately. The mounts map is rebuilt, as
// the store block is, rather than edited.
export function normalizeConfigKeys(
  raw: Record<string, unknown>,
  synced: ReadonlyMap<string, MountSyncConfig>,
): WorkspaceConfig {
  const out = camelizeKeys(raw)
  if (isPlainObject(out.codeModeLimits)) out.codeModeLimits = camelizeKeys(out.codeModeLimits)
  if (isPlainObject(out.io)) out.io = camelizeKeys(out.io)
  if (isPlainObject(out.cache)) out.cache = camelizeKeys(out.cache)
  if (isPlainObject(out.index)) out.index = camelizeKeys(out.index)
  if (isPlainObject(out.mounts)) {
    out.mounts = Object.fromEntries(
      Object.entries(expandMounts(out.mounts)).map(([prefix, block]) => {
        if (!isPlainObject(block)) return [prefix, block]
        const sync = synced.get(prefix)
        return [
          prefix,
          {
            ...block,
            ...(isPlainObject(block.index) ? { index: camelizeKeys(block.index) } : {}),
            ...(sync === undefined ? {} : { sync }),
          },
        ]
      }),
    )
  }
  if (isPlainObject(out.store)) {
    const store = camelizeKeys(out.store)
    for (const group of ['namespace', 'logs', 'sessions', 'execution'] as const) {
      const block = store[group]
      if (!isPlainObject(block)) continue
      // An s3 group carries its backend's own spellings (`aws_access_key_id`
      // is `accessKeyId`), which a plain camelize would hide from the
      // translation that knows them.
      if (block.type === 's3') continue
      store[group] = camelizeKeys(block)
    }
    out.store = store
  }
  if (isPlainObject(out.machines)) {
    // A machine entry is its handle's or its runtime's config plus
    // `provider`, snake_case in yaml like every Python-shaped key; the TS
    // config classes are camelCase, so camelize its keys and its sandbox
    // block's. Only the keys: values such as the env map pass through.
    out.machines = Object.fromEntries(
      Object.entries(out.machines).map(([name, entry]) => {
        if (!isPlainObject(entry)) return [name, entry]
        const normalized = camelizeKeys(entry)
        if (isPlainObject(normalized.sandbox)) normalized.sandbox = camelizeKeys(normalized.sandbox)
        return [name, normalized]
      }),
    )
  }
  return out as unknown as WorkspaceConfig
}

/**
 * Validate the `profiles:` block: every entry through the core profile
 * validator, so a misspelled field is a load error rather than a
 * first-session one. A profile is the whole document it runs under, so
 * there is no chain to resolve here.
 */
function parseProfiles(raw: unknown): Record<string, SessionProfile> {
  if (!isPlainObject(raw)) throw new Error('config `profiles` must be a mapping')
  const out: Record<string, SessionProfile> = {}
  for (const [name, block] of Object.entries(raw)) {
    // A path-form script stays the string the config wrote: the check
    // entry point validates shape only, and runs before `absolutizeScripts`
    // has rebased the path onto the config file's directory, so reading
    // it here would resolve against the process cwd. The workspace entry point
    // (`configToWorkspaceArgs`) loads it, the python loader's split.
    out[name] = SessionProfile(block, `profile \`${name}\``)
  }
  return out
}

/** A path-form policy program with its script loaded; one carrying source is left alone. */
export function loadProgram(program: ProfilePolicy, host: ConfigHost): ProfilePolicy {
  return typeof program.script === 'string'
    ? { ...program, script: loadScriptSource(program.script, host) }
    : program
}

/**
 * Load a profile's path-form policy programs into ScriptSources.
 *
 * By this entry point the path is absolute for a file config (the check entry point
 * rebased it onto the config file's directory); an object config's
 * relative path resolves against the process cwd, as in Python. Code
 * that passes a loaded ScriptSource is left alone.
 */
export function loadProfilePolicy(profile: SessionProfile, host: ConfigHost): SessionProfile {
  const policy = profile.policy
  return policy == null
    ? profile
    : {
        ...profile,
        policy: Object.fromEntries(
          Object.entries(policy).map(([method, programs]) => [
            method,
            programs.map((program) => loadProgram(program, host)),
          ]),
        ),
      }
}

const VAR_RE = /\$\{([A-Z_][A-Z0-9_]*)\}/g

function walkInterpolate(v: unknown, env: Record<string, string>, missing: string[]): unknown {
  if (typeof v === 'string') {
    return v.replace(VAR_RE, (_m, name: string) => {
      const resolved = env[name]
      if (resolved === undefined) {
        missing.push(name)
        return ''
      }
      return resolved
    })
  }
  if (Array.isArray(v)) {
    return v.map((item) => walkInterpolate(item, env, missing))
  }
  if (v !== null && typeof v === 'object') {
    // fromEntries, not keyed assignment: this copy walks the whole
    // config, so a `__proto__` key anywhere in it (a source instance,
    // a source's own config field) would assign through the prototype
    // setter and vanish before anything downstream saw it.
    const out = Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, val]) => [
        k,
        walkInterpolate(val, env, missing),
      ]),
    )
    return out
  }
  return v
}

export function interpolateEnv<T>(value: T, env: Record<string, string>): T {
  const missing: string[] = []
  const out = walkInterpolate(value, env, missing)
  if (missing.length > 0) {
    const unique = Array.from(new Set(missing)).sort(compareCodePoints)
    throw new Error(`missing environment variables: ${unique.join(', ')}`)
  }
  return out as T
}

export interface MountBlock {
  vfs?: string
  connection?: string
  mode?: string
  config?: Record<string, unknown>
  sync?: MountSyncConfig
  command_limits?: Record<string, Record<string, unknown>>
  /** workspace (default), fuse, or fskit. Mirrors Python's MountBlock.backend. */
  backend?: string
  mountpoint?: string
  /**
   * How cached bytes for this mount are revalidated, and the bound that
   * goes with `bounded`. The bound lives only in a mount block: at
   * workspace level it would sit beside `index: {ttl:}`.
   */
  read?: string
  ttl?: number
  /** Overrides the workspace `write:` as `mode` does. */
  write?: string | null
  /** Replaces the workspace `index:` whole; nothing is inherited. */
  index?: RedisIndexBlock | (RamIndexBlock & { type: 'ram' }) | null
}

interface RamIndexBlock {
  type?: 'ram'
  ttl?: number
}

interface RedisIndexBlock {
  type: 'redis'
  ttl?: number
  url?: string
  keyPrefix?: string
}

type IndexBlock = RamIndexBlock | RedisIndexBlock

interface RamStoreBlock {
  type?: 'ram'
}

interface DiskStoreBlock {
  type: 'disk'
  root?: string
}

interface RedisStoreBlock {
  type: 'redis'
  url?: string
  keyPrefix?: string
}

/**
 * An S3 group IS an S3Config plus the discriminator, so its keys are
 * the backend's, validated by the s3 config model rather than here.
 * It hosts only the sessions+meta plane (conditional-PUT CAS), so it
 * is valid as the `sessions` override and never as the default.
 */
interface S3StoreBlock {
  type: 's3'
  readonly [field: string]: unknown
}

export type StoreGroupBlock = RamStoreBlock | DiskStoreBlock | RedisStoreBlock | S3StoreBlock

/**
 * The workspace state store: one block, five planes. The top-level
 * type/url/keyPrefix pick the default backend for every control-plane
 * group (namespace nodes, command logs, sessions + workspace
 * metadata, execution); the optional per-group overrides redirect one
 * group to a different backend. Sessions and workspace metadata move
 * together by design, so there is one `sessions` override, not two. A
 * disk store keeps the execution plane in memory, since a job's console
 * is a stream other processes follow, so the `execution` group (job
 * lists, consoles, the workspace's lease, process records) is ram or
 * redis.
 */
export interface StoreBlock {
  type?: 'ram' | 'disk' | 'redis'
  url?: string
  keyPrefix?: string
  root?: string
  namespace?: StoreGroupBlock | null
  logs?: StoreGroupBlock | null
  sessions?: StoreGroupBlock | null
  execution?: StoreGroupBlock | null
}

function bindMounts(
  blocks: Readonly<Record<string, MountBlock>>,
  connections: Readonly<Record<string, Connection>>,
): Record<string, MountBlock & { vfs: string }> {
  return Object.fromEntries(
    Object.entries(blocks).map(([prefix, block]) => {
      const { connection, vfs, ...rest } = block
      if (connection != null)
        return [prefix, { ...rest, ...bindMount(connection, connections, vfs, block.config) }]
      if (!vfs) throw new Error('mount requires vfs or connection')
      return [prefix, { ...rest, vfs }]
    }),
  )
}

function bindTools(
  blocks: Readonly<Record<string, ToolBlock>>,
  connections: Readonly<Record<string, Connection>> | undefined,
): Record<string, ToolBlock<ToolSource>> {
  return Object.fromEntries(
    Object.entries(blocks).map(([name, block]): [string, ToolBlock<ToolSource>] => {
      const { connection, source, ...rest } = block
      if (connection != null) {
        const target = typeof source === 'string' ? source : { ...source }
        return [name, { ...rest, ...bindTool(connection, connections, target, block.config) }]
      }
      if (typeof source === 'string') throw new Error('source shorthand requires a connection')
      return [name, { ...rest, source }]
    }),
  )
}

function sandboxNames(machines: unknown): Set<string> {
  const names = new Set<string>()
  if (isPlainObject(machines)) {
    for (const [name, entry] of Object.entries(machines)) {
      if (
        isPlainObject(entry) &&
        typeof entry.provider === 'string' &&
        entry.provider !== HOST &&
        entry.provider !== IN_PROCESS &&
        entry.provider !== REMOTE
      )
        names.add(name)
    }
  }
  return names
}

function toolInterfaces(
  name: string,
  source: ToolSource,
  requested: ToolInterfaces,
): ResolvedToolInterfaces {
  const cli = requested.cli ?? source.mcp === undefined
  return {
    alias: typeof cli === 'string' ? cli : name,
    shell: cli !== false,
    codeMode: requested.code_mode ?? source.program === undefined,
    mcp: requested.mcp ?? source.mcp !== undefined,
  }
}

export function checkTools(tools: unknown, machines: ReadonlySet<string>): void {
  if (!isPlainObject(tools)) throw new Error('tools must be a mapping')
  const names = new Set<string>()
  for (const [name, block] of Object.entries(tools)) {
    const at = `tools entry '${name}'`
    if (!isPlainObject(block)) throw new Error(`${at} must be a mapping`)
    validateDocument('config', block, at, { names: 'tool' })
    checkConnectionName(block.connection)
    const { interfaces: requested = {}, config = {}, machine = IN_PROCESS, runtime = null } = block
    let source = block.source
    if (source === 'mcp' || source === 'openapi' || source === 'graphql') {
      if (block.connection == null) throw new Error(`${at}: source shorthand requires a connection`)
      source = { [source]: block.connection }
    }
    if (
      !isPlainObject(source) ||
      Object.keys(source).length !== 1 ||
      !(
        Object.entries(source).every(
          ([kind, value]) =>
            (typeof value === 'string' && value.trim()) ||
            ((kind === 'mcp' || kind === 'openapi') &&
              isPlainObject(value) &&
              isConfigPointer(value) &&
              value.from === STRUKTO &&
              value.ref),
        ) || stdioCommand(source) !== null
      )
    )
      throw new Error(
        `${at}: source takes exactly one nonempty tool reference. Keep credentials in config`,
      )
    validateDocument('config', source, at + '.source', { names: 'tool_source' })
    if (typeof source.cli === 'string' && SOURCE_CLIS.has(source.cli))
      throw new Error(`${at}: use source.${source.cli} directly`)
    if (!isPlainObject(requested)) throw new Error(`${at}: interfaces must be a mapping`)
    validateDocument('config', requested, at + '.interfaces', { names: 'tool_interfaces' })
    for (const [key, value] of Object.entries(requested)) {
      if (typeof value !== 'boolean' && !(key === 'cli' && typeof value === 'string'))
        throw new Error(
          `${at}: interfaces.${key} must be a boolean${key === 'cli' ? ' or command name' : ''}`,
        )
    }
    const interfaces = toolInterfaces(name, source, requested)
    const key = interfaces.alias
    checkSourceName(name)
    if (!key || /\s/.test(key) || names.has(key))
      throw new Error(`invalid or duplicate registration name: '${key}'`)
    names.add(key)
    checkInterfaces(name, interfaces.shell, interfaces.codeMode, interfaces.mcp)
    if (typeof machine !== 'string') throw new Error(`${at}: machine must be a string`)
    if (runtime !== null && typeof runtime !== 'string')
      throw new Error(`${at}: runtime must be a string`)
    if (!isPlainObject(config)) throw new Error(`${at}: config must be a mapping`)
    if (stdioCommand(source) !== null) {
      if (!machine.trim() || machine === HOST || machine === IN_PROCESS || !machines.has(machine))
        throw new Error(`${at}: an MCP server's command requires a named sandbox machine`)
      if (runtime !== null) throw new Error(`${at}: an MCP server's command takes no runtime`)
      if (Object.keys(config).some((field) => field !== 'env'))
        throw new Error(`${at}: an MCP server's command takes only env in config`)
      if (config.env !== undefined && !isPlainObject(config.env))
        throw new Error(`${at}: env must be a mapping`)
      continue
    }
    if ('program' in source) {
      if (!machine.trim() || machine === HOST || machine === IN_PROCESS || !machines.has(machine))
        throw new Error(`${at}: program requires a named sandbox machine`)
      if (runtime !== null || Object.keys(config).length)
        throw new Error(`${at}: program takes no runtime or config`)
      continue
    }
    const refused = placementError(machine, runtime, 'script' in source)
    if (refused !== null) throw new Error(`${at}: ${refused}`)
    if ('script' in source && configHoldsPointer(config))
      throw new Error(
        `${at}: a script's config is opaque and a pointer in it would be written into every snapshot; read the credential from a managed env var instead`,
      )
    if ('mcp' in source) {
      for (const field of Object.keys(config)) {
        if (!['auth', 'headers', 'oauth'].includes(field))
          throw new Error(`${at}: unknown MCP config key '${field}'`)
      }
      for (const field of ['auth', 'headers', 'oauth']) {
        if (config[field] != null && !isPlainObject(config[field]))
          throw new Error(`${at}: ${field} must be a mapping`)
      }
    }
    if ('openapi' in source && 'spec' in config)
      throw new Error(`${at}: set the spec once in source.openapi`)
    if (
      'graphql' in source &&
      configHoldsPointer({ schema_sdl: config.schema_sdl, schemaSdl: config.schemaSdl })
    )
      throw new Error(`${at}: GraphQL schema_sdl must be public`)
  }
}

/**
 * What loading a config needs from the host it runs on: a mount's VFS (each
 * runtime has its own table), the state store a `store:` block names, a
 * path-form script's text, a `source:Name` reference's export, and the
 * network watch a rule needs. Node reads files and imports modules; a host
 * with no files (an edge runtime) refuses those, and the rest of the
 * loader is the same.
 */
export interface ConfigHost {
  buildVfs(
    name: string,
    config: Record<string, unknown>,
    sources?: Readonly<Record<string, ResolvedSource>>,
  ): Promise<VFS>
  buildStateStore(block: StoreBlock | null | undefined): WorkspaceStateStore | undefined
  readScript(path: string): string
  loadRef(ref: string): Promise<unknown>
  watchNetwork(): void
  releaseNetwork(rule: NetworkRule): Promise<void>
}

export interface WorkspaceConfig {
  connections?: Record<string, { type: string } & Record<string, unknown>>
  io?: Partial<IOConfig>
  commandLimits?: unknown
  /** What the RAM mounts store and a command builds may hold; null for no cap. */
  maxMemory?: string | number | null
  maxBodyBytes?: string | number | null
  /** What each session's shell state may hold; 2MB by default, null for no cap. */
  maxEnv?: string | number | null
  /** Where the workspace's connections may go; validated by networkLayer. */
  network?: NetworkSetting
  /** The workspace's time when it starts; validated by parseSystemTime. */
  systemTime?: string | null
  /** Whose code mode a program's functions answer as; unset is `codex`. */
  codeMode?: CodeMode | null
  codeModeLimits?: Partial<CodeModeLimits> | null
  mounts: Record<string, MountBlock>
  tools?: Record<string, ToolBlock> | null
  machines?: Record<string, Record<string, unknown>> | null
  /** The route policy program, `{script, runtime}`; validated by parseProgram. */
  routePolicy?: unknown
  /** The profiles (`profiles:`); every entry validated by parseProfiles. */
  profiles?: unknown
  /** Which profile shapes a session created without one. */
  profile?: unknown
  /** The workspace-wide `processes` block each profile's overrides; validated by statedProcesses. */
  processes?: unknown
  mode?: string
  read?: string
  /** The write policy a mount inherits when it declares none. */
  write?: string | null
  defaultSessionId?: string
  workspaceId?: string
  /**
   * The normalized block IS a `CacheConfig` — so it is handed to the
   * workspace as one rather than built here. A store the workspace
   * builds is a store the workspace closes; building it here would
   * leave a redis client with no owner once the workspace shut down.
   */
  cache?: CacheConfig | RedisCacheConfig | null
  index?: IndexBlock | null
  store?: StoreBlock | null
  /**
   * The environment plane: one map, name -> entry. A bare string is
   * the literal short form; a mapping is an env entry, either a
   * literal with attrs or a managed pointer (`from`/`ref`/`key`/
   * `fetch`). Validated by `validateConfigKeys`, translated by the
   * workspace.
   */
  env?: Record<string, unknown> | null
  /**
   * The source table: one map, instance name -> declaration, spelled
   * the way `mounts:` is. A managed env entry's `from` names an
   * instance here, or a source directly when the deployment has one
   * account of it and nothing to configure.
   */
  secrets?: Record<string, unknown> | null
}

/** The process environment with its unset entries dropped. */
export function readProcessEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  // A host with no Node has no `process`, whatever Node's types say.
  const { process } = globalThis as { process?: { env: Record<string, string | undefined> } }
  for (const [k, v] of Object.entries(process?.env ?? {})) {
    if (typeof v === 'string') out[k] = v
  }
  return out
}

/**
 * Interpolate `${VAR}` and check every key, leaving the spelling alone.
 * `env` is where a name is read, the process's by default; null reads
 * none and leaves every `${VAR}` as written.
 *
 * This is the shape that travels: the CLI prepares a config here and
 * POSTs it, and the daemon runs the same check on what arrives, so the
 * wire carries Python's snake_case exactly as `model_dump()` does on
 * that side. Camelizing before sending would make the loader have to
 * accept its own output, which is how a camelCase spelling Python
 * rejects would creep back in.
 */
export function checkWorkspaceConfig(
  source: Record<string, unknown>,
  env?: Record<string, string> | null,
): Record<string, unknown> {
  return prepareWorkspaceConfig(source, env).document
}

/** Keep the checked wire document and parsed sync settings for the loader. */
export function prepareWorkspaceConfig(
  source: Record<string, unknown>,
  env?: Record<string, string> | null,
): { document: Record<string, unknown>; synced: ReadonlyMap<string, MountSyncConfig> } {
  const raw = { ...source }
  const interpolated = env === null ? raw : interpolateEnv(raw, env ?? readProcessEnv())
  const mounts = interpolated.mounts
  if (!isPlainObject(mounts)) {
    throw new Error('config requires a `mounts` mapping')
  }
  const checked = { ...interpolated, mounts: expandMounts(mounts) }
  checkMountMachines(checked)
  const synced = validateConfigKeys(checked)
  return { document: interpolated, synced }
}

/** Expand a machine mount shorthand for validation and runtime construction. */
export function expandMounts(mounts: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(mounts).map(([prefix, block]) => [
      prefix,
      typeof block === 'string' && block.startsWith(MACHINE_MARK)
        ? {
            vfs: VFSName.MACHINE,
            config: { root: norm(prefix), machines: [block.slice(MACHINE_MARK.length)] },
          }
        : block,
    ]),
  )
}

/**
 * A machine mount names machines the document defines, wherever in it they
 * sit; one without a `machines:` block gets its machines from the caller,
 * which checks them when it binds. Mirrors Python's
 * `WorkspaceConfig._v_mount_machines`.
 *
 * @param config the document, its mounts already expanded.
 * @throws a machine mount naming a machine the document lacks.
 */
function checkMountMachines(config: Record<string, unknown>): void {
  const machines = config.machines
  if (!isPlainObject(machines) || !isPlainObject(config.mounts)) return
  const names = Object.keys(machines)
  const known = names.map((m) => `'${m}'`).join(', ') || 'none'
  for (const [prefix, block] of Object.entries(config.mounts)) {
    if (!isPlainObject(block) || block.vfs !== VFSName.MACHINE || !isPlainObject(block.config))
      continue
    const listed: unknown = block.config.machines ?? []
    if (!Array.isArray(listed) || !listed.every((name) => typeof name === 'string'))
      throw new Error(`mount '${prefix}': machines must be a list of machine names`)
    const chosen = block.config.default_machine ?? block.config.defaultMachine
    if (chosen != null && typeof chosen !== 'string')
      throw new Error(`mount '${prefix}': default_machine must be a machine name`)
    for (const name of [...listed, ...(chosen == null ? [] : [chosen])]) {
      if (!names.includes(name))
        throw new Error(`mount '${prefix}': no machine '${name}' (machines: ${known})`)
    }
  }
}

export function loadWorkspaceConfig(
  source: Record<string, unknown>,
  env?: Record<string, string> | null,
): WorkspaceConfig {
  const { document, synced } = prepareWorkspaceConfig(source, env)
  return normalizeConfigKeys(document, synced)
}

function buildIndexConfig(block: IndexBlock | null | undefined): IndexConfig | undefined {
  if (block === null || block === undefined) return undefined
  if (block.type === 'redis') {
    const cfg: RedisIndexConfig = { type: 'redis' }
    if (block.ttl !== undefined) cfg.ttl = block.ttl
    if (block.url !== undefined) cfg.url = block.url
    if (block.keyPrefix !== undefined) cfg.keyPrefix = block.keyPrefix
    return cfg
  }
  const cfg: IndexConfig = { type: 'ram' }
  if (block.ttl !== undefined) cfg.ttl = block.ttl
  return cfg
}

/** Resolve connection credentials before building mounts or discovering tools.
 * Each backend resolves the remaining pointers against these same sources.
 */
async function resolveSecrets(
  cfg: WorkspaceConfig,
  connections: Readonly<Record<string, Connection>> | undefined,
): Promise<{
  sources: Record<string, ResolvedSource> | undefined
  accounts: Record<string, Connection>
  tools: ReturnType<typeof bindTools> | undefined
  boundMounts: ReturnType<typeof bindMounts>
}> {
  const declared = cfg.connections ?? {}
  const sources = await resolveSourcesFor(cfg.secrets, [
    ...Object.values(declared),
    ...Object.values(cfg.mounts).map((block) => block.config ?? {}),
    ...Object.values(cfg.tools ?? {}).map((block) => block.config ?? {}),
    ...Object.values(cfg.machines ?? {}),
  ])
  const accounts = await resolveConnections(declared, connections, sources)
  const tools = cfg.tools == null ? undefined : bindTools(cfg.tools, accounts)
  const boundMounts = bindMounts(cfg.mounts, accounts)
  return { sources, accounts, tools, boundMounts }
}

/**
 * The mounts and the options `new Workspace` takes, minus the two the loader
 * always resolves. The options are `WorkspaceOptions` itself: spelling the
 * fields out instead is what once dropped `tools` and the deny rules on the
 * way to the daemon, a config knob parsed and validated, then discarded by
 * a list nobody remembered to extend.
 */
export async function configToWorkspaceArgs(
  cfg: WorkspaceConfig,
  host: ConfigHost,
  connections?: Readonly<Record<string, Connection>>,
): Promise<{
  mounts: Record<string, Mount>
  options: WorkspaceOptions & { mode: MountMode; read: ReadSpec }
  kernelMounts: Record<string, [MountBackend, string | undefined]>
}> {
  const wsMode = coerceMountMode(cfg.mode, MountMode.WRITE)
  const defaultRead = resolveReadSpec(cfg.read, undefined)
  const defaultWrite = coerceWritePolicy(cfg.write)
  const mounts: Record<string, Mount> = {}
  const peers = new Map<string, BackendClient>()
  const kernelMounts: Record<string, [MountBackend, string | undefined]> = {}
  const synced = Object.values(cfg.mounts).flatMap(({ sync }) => (sync === undefined ? [] : [sync]))
  const closeMounts = async (unplaced?: VFS): Promise<void> => {
    const backends = Object.values(mounts).map(({ vfs }) => vfs)
    if (unplaced !== undefined) backends.push(unplaced)
    const results = await Promise.allSettled(backends.map(async (vfs) => vfs.close()))
    for (const result of results) {
      if (result.status === 'rejected') {
        logger.debug?.(`closing a mount after config refusal: ${String(result.reason)}`)
      }
    }
  }
  checkTools(cfg.tools ?? {}, sandboxNames(cfg.machines))
  const { sources, accounts, tools, boundMounts } = await resolveSecrets(cfg, connections)
  for (const [prefix, block] of Object.entries(boundMounts)) {
    const r = await host.buildVfs(block.vfs, block.config ?? {}, sources)
    const connection = cfg.mounts[prefix]?.connection
    if (connection != null) {
      const peer = peers.get(connection)
      if (peer) r.client.join?.([peer])
      else peers.set(connection, r.client)
    }
    if (block.sync !== undefined) {
      try {
        validateMountedSync(prefix, r)
      } catch (error) {
        await closeMounts(r)
        throw error
      }
    }
    const m = coerceMountMode(block.mode, wsMode)
    // Already validated by the sync entry point (validateReadBlock).
    const read = block.read === undefined ? defaultRead : resolveReadSpec(block.read, block.ttl)
    const mountIndex = buildIndexConfig(block.index)
    const write =
      block.write === undefined || block.write === null
        ? defaultWrite
        : coerceWritePolicy(block.write)
    mounts[prefix] = new Mount(r, {
      mode: m,
      read,
      write,
      commandLimits: parseCommandLimits(block.command_limits),
      vfsRef: block.vfs,
      ...(mountIndex !== undefined ? { index: mountIndex } : {}),
      ...(block.sync !== undefined ? { sync: block.sync } : {}),
    })
    const backend = (block.backend ?? MountBackend.WORKSPACE) as MountBackend
    if (KERNEL_BACKENDS.includes(backend)) kernelMounts[prefix] = [backend, block.mountpoint]
  }
  const index = buildIndexConfig(cfg.index)
  const stateStore = host.buildStateStore(cfg.store)
  let machines: Awaited<ReturnType<typeof buildMachines>> | undefined
  if (cfg.machines != null) {
    try {
      machines = await buildMachines(cfg.machines, sources, host, synced)
    } catch (error) {
      if (synced.length > 0) await closeMounts()
      throw error
    }
  }
  const cliEntries =
    tools === undefined ? undefined : await discoverTools(tools, sources, cfg.network ?? true, host)
  return {
    mounts,
    options: {
      mode: wsMode,
      ...(Object.keys(accounts).length ? { connections: accounts } : {}),
      commandLimits: parseCommandLimits(cfg.commandLimits),
      ...(cfg.maxBodyBytes !== undefined ? { maxBodyBytes: cfg.maxBodyBytes } : {}),
      ...(cfg.maxMemory !== undefined ? { maxMemory: cfg.maxMemory } : {}),
      ...(cfg.maxEnv !== undefined ? { maxEnv: cfg.maxEnv } : {}),
      ...(cfg.network !== undefined ? { network: cfg.network } : {}),
      ...(cfg.systemTime !== undefined ? { systemTime: cfg.systemTime } : {}),
      ...(cfg.codeMode !== undefined && cfg.codeMode !== null ? { codeMode: cfg.codeMode } : {}),
      ...(cfg.codeModeLimits != null ? { codeModeLimits: cfg.codeModeLimits } : {}),
      io: new IOConfig(cfg.io),
      read: defaultRead,
      write: defaultWrite,
      ...(cfg.defaultSessionId !== undefined ? { sessionId: cfg.defaultSessionId } : {}),
      ...(cfg.workspaceId !== undefined ? { workspaceId: cfg.workspaceId } : {}),
      ...(cfg.cache !== undefined && cfg.cache !== null ? { cache: cfg.cache } : {}),
      ...(index !== undefined ? { index } : {}),
      // Built here for this workspace alone, so it is the workspace's
      // to close — a redis or s3 store has a client that nothing else
      // would ever release. Mirrors the `owns_store` Python's loader
      // sets beside the same store.
      ...(stateStore !== undefined ? { store: stateStore, ownsStore: true } : {}),
      ...(machines !== undefined ? { machines } : {}),
      ...(cfg.routePolicy !== undefined && cfg.routePolicy !== null
        ? { routePolicy: loadProgram(parseProgram(cfg.routePolicy, 'route_policy'), host) }
        : {}),
      ...(cfg.profiles !== undefined && cfg.profiles !== null
        ? {
            profiles: Object.fromEntries(
              Object.entries(parseProfiles(cfg.profiles)).map(([name, profile]) => [
                name,
                loadProfilePolicy(profile, host),
              ]),
            ),
          }
        : {}),
      ...(cfg.profile !== undefined && cfg.profile !== null
        ? { profile: cfg.profile as string }
        : {}),
      ...(cfg.processes !== undefined && cfg.processes !== null
        ? { processes: statedProcesses(cfg.processes) }
        : {}),
      ...(cliEntries !== undefined ? { tools: cliEntries } : {}),
      // Passed through as-is: this entry point resolves mounts, and
      // env-plane fetching is async at command time, so no fetching
      // here (the workspace translates and validates sources).
      ...(cfg.env !== undefined && cfg.env !== null ? { env: cfg.env as EnvEntries } : {}),
      // Same reason: building a source reads its bootstrap pointers,
      // which the workspace does once, before its first fetch.
      ...(cfg.secrets !== undefined && cfg.secrets !== null
        ? { secrets: cfg.secrets as SecretEntries }
        : {}),
    },
    kernelMounts,
  }
}

/** Validate the shared grammar and execution shape from another core copy. */
function looksLikeCliSpec(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  const definition = value as Record<string, unknown>
  if (!isPlainObject(definition.handlers)) return false
  for (const handler of Object.values(definition.handlers)) {
    if (handler === null || typeof handler !== 'object') return false
    const binding = handler as Record<string, unknown>
    if (binding.fn !== null && typeof binding.fn !== 'function') return false
    if (typeof binding.write !== 'boolean') return false
  }
  const pending: unknown[] = [definition.spec]
  const seen = new Set<unknown>()
  while (pending.length > 0) {
    const candidate = pending.pop()
    if (candidate === null || typeof candidate !== 'object') return false
    if (seen.has(candidate)) continue
    seen.add(candidate)
    const node = candidate as Record<string, unknown>
    if (typeof node.name !== 'string' || node.name === '' || /\s/.test(node.name)) return false
    if (!Array.isArray(node.aliases) || !node.aliases.every((alias) => typeof alias === 'string'))
      return false
    if (!Array.isArray(node.arguments) || !Array.isArray(node.subcommands)) return false
    if (typeof node.addHelp !== 'boolean' || typeof node.allowAbbrev !== 'boolean') return false
    for (const argument of node.arguments) {
      if (argument === null || typeof argument !== 'object') return false
      const input = argument as Record<string, unknown>
      if (!Array.isArray(input.names) || !input.names.every((name) => typeof name === 'string'))
        return false
    }
    const subcommands: unknown[] = node.subcommands
    for (const item of subcommands) pending.push(item)
  }
  return true
}

/** Resolve a registered CLI, a script, a functions file or a sandbox program.
 * A reference loaded from another copy of the package is checked by shape.
 */
async function cliEntry(
  name: string,
  block: ToolBlock<ToolSource>,
  host?: ConfigHost,
): Promise<CLI> {
  const { source, machine = IN_PROCESS } = block
  if (source.program !== undefined)
    return new CLI({ spec: new CommandSpec({ name }), program: source.program, machine })
  if (source.script !== undefined) {
    if (!host) throw new Error('this host cannot read a script file')
    return new CLI({
      spec: new CommandSpec({ name }),
      script: loadScriptSource(source.script, host),
      machine,
      runtime: block.runtime ?? null,
    })
  }
  if (source.functions !== undefined) {
    if (!host) throw new Error('this host cannot read a functions file')
    return functionsCli(loadFunctionsSource(source.functions, host))
  }
  const ref = source.cli
  if (ref === undefined) throw new Error(`tools entry '${name}': missing CLI reference`)
  const isRef = ref.includes(':')
  if (!host && isRef) throw new Error('this host cannot load a CLI reference')
  const value = isRef ? await host?.loadRef(ref) : cliSpecFor(ref)
  if (!(value instanceof CLI) && !looksLikeCliSpec(value)) {
    throw new Error(`tools entry '${name}': ${ref} is not a CLI`)
  }
  const required = (value as { machine?: string | null }).machine ?? IN_PROCESS
  if (required !== machine) {
    throw new Error(`tools entry '${name}': cli '${ref}' runs on '${required}', not '${machine}'`)
  }
  if (!isRef) return value as CLI
  return value instanceof CLI ? value : new CLI(value as CLI)
}

/** Whether a machine runs the entry's MCP server. */
function machineRun(block: ToolBlock): boolean {
  return stdioCommand(block.source) !== null
}

/**
 * The `tools` entries whose MCP server a machine runs, which
 * `configToWorkspaceArgs` leaves out: the workspace's `addTools` lists them
 * once it holds its machines, so a server reaches the machine the workspace
 * records (an e2b sandbox it remembers). Mirrors Python's `machine_tools`.
 */
export function machineTools(cfg: WorkspaceConfig): Record<string, ToolBlock> {
  return Object.fromEntries(
    Object.entries(cfg.tools ?? {}).filter(([, block]) => machineRun(block)),
  )
}

function toolSettings({
  source,
  config = {},
  machine = IN_PROCESS,
}: ToolBlock<ToolSource>): Record<string, unknown> {
  if (
    configHoldsPointer(source as Record<string, unknown>) ||
    ((source.openapi !== undefined || source.graphql !== undefined) &&
      configHoldsPointer({ base_url: config.base_url, baseUrl: config.baseUrl }))
  )
    throw new Error('tool source must be public. Put credentials in config.auth')
  if (source.mcp !== undefined || source.openapi !== undefined || source.graphql !== undefined)
    validateHttpAuthInput(config)
  const stdio = stdioCommand(source)
  if (stdio !== null) return { ...config, ...stdio, machine }
  if (source.mcp !== undefined) return { ...config, url: source.mcp }
  if (source.openapi !== undefined) return { ...config, spec: source.openapi }
  if (source.graphql !== undefined && HTTP_URL.test(source.graphql.trim()))
    return { ...('baseUrl' in config ? {} : { base_url: source.graphql.trim() }), ...config }
  return config
}

/**
 * Build a live workspace's tools using the YAML registration rules; its
 * secret reads, an MCP server's listing and an OpenAPI spec's fetch stop
 * when `signal` aborts. `admit` judges each MCP server, by its entry
 * (`tools.<key>`) and the config it starts with, right before it starts; a
 * judgment still deciding is a dry run, given up when `signal` aborts.
 */
export async function buildToolEntries(
  tools: ToolInput,
  machines: ReadonlyMap<string, MachineHandle>,
  secrets: Readonly<Record<string, SecretSource>>,
  network: NetworkSetting,
  host?: ConfigHost,
  connections?: Readonly<Record<string, Connection>>,
  signal?: AbortSignal,
  admit?: (name: string, server: MCPConfig) => Promise<void>,
): Promise<Record<string, ToolRegistration>> {
  if (!isPlainObject(tools)) throw new Error('tools must be a mapping')
  const registrations = Object.fromEntries(
    Object.entries(tools).map(([name, block]) => [name, toolDeclaration(name, block)]),
  )
  checkTools(registrations, new Set(machines.keys()))
  const bound = bindTools(registrations, connections)
  const blocks = Object.values(bound)
  if (!blocks.length) throw new Error('tools must be a nonempty mapping')
  const sources = await abortable(resolveSourcesFor(secrets, blocks.map(toolSettings)), signal)
  return discover(bound, sources, network, machines, host, signal, admit, tools)
}

/** Machine-backed servers are discovered by machineTools once the workspace owns its machines. */
function discoverTools(
  tools: Readonly<Record<string, ToolBlock<ToolSource>>>,
  sources: Readonly<Record<string, ResolvedSource>> | undefined,
  network: NetworkSetting,
  host: ConfigHost,
): Promise<Record<string, ToolRegistration>> {
  const listed = Object.fromEntries(Object.entries(tools).filter(([, block]) => !machineRun(block)))
  return discover(listed, sources, network, new Map(), host)
}

/** Whether a tool's operations are read from its service. */
function discoverable({ source }: ToolBlock<ToolSource>): boolean {
  return source.mcp !== undefined || source.openapi !== undefined || source.graphql !== undefined
}

async function discover(
  tools: Readonly<Record<string, ToolBlock<ToolSource>>>,
  sources: Readonly<Record<string, ResolvedSource>> | undefined,
  network: NetworkSetting,
  machines: ReadonlyMap<string, MachineHandle>,
  host?: ConfigHost,
  signal?: AbortSignal,
  admit?: (name: string, server: MCPConfig) => Promise<void>,
  sdk?: ToolInput,
): Promise<Record<string, ToolRegistration>> {
  const discovery = Object.values(tools).some(discoverable)
  const bound = networkBound()
  const rule = discovery ? narrowed(bound, network) : bound
  if (rule !== null) host?.watchNetwork()
  try {
    return await runWithNetwork(rule, () =>
      registrations(tools, sources, machines, host, signal, admit, sdk),
    )
  } finally {
    if (rule !== null && rule !== bound) await host?.releaseNetwork(rule)
  }
}

/** Build one set of entries for all interfaces. */
async function registrations(
  tools: Readonly<Record<string, ToolBlock<ToolSource>>>,
  sources: Readonly<Record<string, ResolvedSource>> | undefined,
  machines: ReadonlyMap<string, MachineHandle>,
  host?: ConfigHost,
  signal?: AbortSignal,
  admit?: (name: string, server: MCPConfig) => Promise<void>,
  sdk?: ToolInput,
): Promise<Record<string, ToolRegistration>> {
  const out: Record<string, ToolRegistration> = Object.create(null) as Record<
    string,
    ToolRegistration
  >
  for (const [name, block] of Object.entries(tools)) {
    const { source, interfaces: requested = {} } = block
    const interfaces = toolInterfaces(name, source, requested)
    const key = interfaces.alias
    const config = await abortable(
      resolveConfigSecrets(toolSettings(block), sources, `tools.${name}.config`),
      signal,
    )
    const value = sdk?.[name]
    if (value?.auth != null) {
      const provider = source.cli ?? Object.keys(source)[0]
      if (provider) validateResolvedAuth(provider, config)
    }
    let spec: ToolRegistration['spec']
    if (value instanceof Tool && value.source === null) {
      spec = hostCli(key, value)
    } else if (source.mcp !== undefined) {
      try {
        const server = parseMCPConfig(config)
        if (admit !== undefined) await abortable(admit(`tools.${name}`, server), signal)
        spec = await mcpSource(server, machines.get(block.machine ?? '') ?? null, signal)
      } catch (error) {
        throw named(name, error)
      }
    } else if (source.openapi !== undefined) {
      try {
        spec = await discoverSource(config.spec as string, config, interfaces.shell, host, signal)
      } catch (error) {
        throw named(name, error)
      }
    } else if (source.graphql !== undefined) {
      const { discoverSource: discoverGraphQLSource } = await abortable(
        import('./commands/cli/graphql/discover.ts'),
        signal,
      )
      try {
        spec = await discoverGraphQLSource(config, source.graphql, signal)
      } catch (error) {
        throw named(name, error)
      }
    } else {
      spec = await cliEntry(key, block, host)
    }
    out[name] = {
      spec,
      config,
      interfaces:
        spec instanceof CLI && spec.program != null && requested.code_mode === undefined
          ? { ...interfaces, codeMode: false }
          : interfaces,
    }
  }
  return out
}

/** The same error, its message led by the tool entry it is about, so a workspace with several sources says which one failed. */
function named(name: string, error: unknown): unknown {
  if (error instanceof OpenAPISpecError)
    return new OpenAPISpecError(`tools.${name}: ${error.message}`, { cause: error })
  if (error instanceof GraphQLSpecError)
    return new GraphQLSpecError(`tools.${name}: ${error.message}`, { cause: error })
  if (error instanceof MCPToolsError)
    return new MCPToolsError(`tools.${name}: ${error.message}`, { cause: error })
  return error
}

async function discoverSource(
  spec: string,
  config: Record<string, unknown>,
  shell: boolean,
  host?: ConfigHost,
  signal?: AbortSignal,
): Promise<OpenAPISource> {
  if (/^https?:\/\//.test(spec)) return discoverOpenAPISource(config, undefined, signal, shell)
  if (!host) throw new Error('this host cannot read an OpenAPI file')
  let text: string
  try {
    text = host.readScript(spec)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new OpenAPISpecError(`cannot read the spec: ${reason}`, { cause: error })
  }
  return discoverOpenAPISource(config, loadDocument(text), signal, shell)
}
