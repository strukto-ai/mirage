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

import { ToolKey, ScriptKey } from './keys.ts'
import * as z from 'zod'
import { validateHttpAuthInput } from '../../auth/input.ts'
import { CacheEntry } from '../../cache/file/entry.ts'
import type { FileCacheMixin } from '../../cache/file/mixin.ts'
import { RAMFileCacheStore } from '../../cache/file/ram.ts'
import { tokenOrNull } from '../../cache/file/utils.ts'
import { functionsCli } from '../../commands/cli/functions/build.ts'
import { NAME as GRAPHQL_NAME } from '../../commands/cli/graphql/constants.ts'
import { NAME as MCP_NAME } from '../../commands/cli/mcp/constants.ts'
import type { MCPSource } from '../../commands/cli/mcp/types.ts'
import { NAME as OPENAPI_NAME } from '../../commands/cli/openapi/constants.ts'
import { GraphQLConfig } from '../../core/graphql/config.ts'
import { MCPConfig } from '../../core/mcp/config.ts'
import { OpenAPIConfig } from '../../core/openapi/config.ts'
import type { Location } from '../../core/openapi/types.ts'
import { cliSpecFor, knownCliNames } from '../../commands/cli/specs.ts'
import { CLI } from '../../commands/cli/types.ts'
import { CommandSpec } from '../../commands/spec/types.ts'
import { IOConfig } from '../../io/config.ts'
import { checkEnvFits } from '../session/budget.ts'
import type { NetworkSetting } from '../../io/network.ts'
import { checkMountSync, dumpMountSync } from '../../machine/sync/config.ts'
import { validateSyncNarrowing, validateSyncProfile } from '../../machine/sync/validation.ts'
import { EVENT_CLEAR, EVENT_COMMAND, EVENT_DELETE, EVENT_RESULT } from '../../observe/constants.ts'
import type { Observer } from '../../observe/observer.ts'
import type { OpRecord } from '../../observe/record.ts'
import { commandLimitsToJSON, parseCommandLimits } from '../../policy/builtin/output_cap.ts'
import { profileFromDict, profileToDict, type SessionProfile } from '../../policy/profile.ts'
import { statedProcesses, type ProcessPermissions } from '../../execution/process/config.ts'
import { IN_PROCESS } from '../../runtime/constants.ts'
import { type CodeMode, ScriptSource } from '../../runtime/types.ts'
import { CodeModeLimits } from '../code_mode/config.ts'
import {
  configHoldsPointer,
  resolveConfigSecrets,
  resolveSourcesFor,
} from '../../secrets/sources.ts'
import {
  Channel,
  type ConsoleChunk,
  exitOutcome,
  JobConsole,
  killedOutcome,
  RAMConsoleStore,
} from '../../shell/console/index.ts'
import { BIN_PREFIX } from '../../shell/constants.ts'
import { JobHandle, type JobTable } from '../../execution/job/index.ts'
import type { Line } from '../../execution/line/types.ts'
import type { ProcessTable } from '../../execution/process/table.ts'
import type { Process } from '../../execution/process/types.ts'
import {
  lineFromFields,
  lineToFields,
  processFromFields,
  processToFields,
} from '../../execution/serde.ts'
import { LineId, ProcessId } from '../../execution/types.ts'
import type { ShellVar } from '../../shell/variable.ts'
import {
  DEFAULT_READ_SPEC,
  MountMode,
  type ReadSpec,
  VFSName,
  type WritePolicy,
} from '../../types.ts'
import { normDir } from '../../utils/path.ts'
import { isPlainObject } from '../../utils/records.ts'
import { VERSION } from '../../version.ts'
import { VFS } from '../../vfs/base.ts'
import { HISTORY_PREFIX } from '../../core/history/constants.ts'
import { RAMVFS, type RAMVFSOptions, type RAMVFSState } from '../../vfs/ram/ram.ts'
import {
  hasRedactedSecret,
  redactedConfigDump,
  vfsStateRequiresOverride,
} from '../../vfs/secrets.ts'
import { HostFile, type VFSStateBase } from '../../vfs/types.ts'
import { commandFor, sourceOf, toolName } from '../tools/registry.ts'
import type { ToolRegistration, ToolInstall } from '../tools/types.ts'
import type { Documents } from '../documentation/documents.ts'
import { WritePolicyError } from '../mount/errors.ts'
import type { MountEntry } from '../mount/mount.ts'
import {
  metaFromFields,
  metaToFields,
  type Namespace,
  type NodeMeta,
} from '../mount/namespace/namespace.ts'
import { resolveReadSpec } from '../mount/read_policy.ts'
import type { MountRegistry } from '../mount/registry.ts'
import { Mount } from '../mount/spec.ts'
import { coerceWritePolicy } from '../mount/write_policy.ts'
import type { SessionManager } from '../session/manager.ts'
import { compileProfile, narrow, narrowingOf, stricterModes } from '../session/resolve.ts'
import { SessionState, varsFromFields, varsToFields } from '../session/session.ts'
import { setCwd } from '../session/shell_dirs.ts'
import type { MountArgs } from './config.ts'
import { indexConfigDump, restoreIndexConfig } from './config.ts'
import { GraphQLKey, MCPKey, OpenAPIKey } from './keys.ts'
import { captureFingerprints, liveOnlyMountPrefixes } from './drift.ts'
import { readRegular } from './fs.ts'
import type {
  CacheEntrySnapshot,
  CLISnapshot,
  FingerprintEntrySnapshot,
  JobSnapshot,
  MountSnapshot,
  NodeMetaSnapshot,
  SessionSnapshot,
  VFSState,
  WorkspaceStateDict,
} from './types.ts'
import { getLogger } from '../../utils/log.ts'
import { TOOL_SOURCES, FORMAT_VERSION } from './constants.ts'
import { compareCodePoints } from '../../stdlib/str.ts'

const logger = getLogger('mirage.workspace.snapshot.state')

/**
 * Per-name overrides for restoring installed CLIs: a plain mapping is a
 * fresh config (the spec resolves from the snapshot's registry key); a
 * [spec, config] tuple carries a live spec too, which is how copy()
 * shares directly installed programs.
 */
export type ToolOverrides = Record<
  string,
  Record<string, unknown> | [CLI, Record<string, unknown> | null]
>

/** What a snapshot reads from a workspace and restores into it (`Workspace`). */
export interface WorkspaceLike {
  readonly registry: MountRegistry
  readonly syntheticRoot: boolean
  readonly sessionManager: SessionManager
  readonly jobTable: JobTable
  readonly processTable: ProcessTable
  readonly writeDefault: WritePolicy
  readonly cache: FileCacheMixin & VFS
  readonly namespace: Namespace
  readonly observer: Observer
  readonly documents: Documents
  readonly records: OpRecord[]
  readonly defaultSessionId: string
  readonly profiles: Readonly<Record<string, SessionProfile>>
  readonly defaultProfileName: string | null
  readonly workspaceProcesses: Partial<ProcessPermissions> | null
  readonly network: NetworkSetting
  readonly systemTime: string | null
  readonly codeMode: CodeMode
  adoptDefaultSession(sessionId: string): Promise<void>
  forgetReads(): Promise<void>
  quiesced<T>(capture: () => Promise<T>): Promise<T>
  lines(): Promise<Line[]>
  processes(): Promise<Process[]>
}

/**
 * Refuse a snapshot or restore while a machine holds changes under a
 * `sync: never` mount: the store's copy of those paths is stale, and a
 * restore would write under them. Mirrors Python's `_refuse_machine_changes`.
 *
 * @throws DirtyOnMachineError a machine changed something under a mount.
 */
function refuseMachineChanges(ws: WorkspaceLike): void {
  for (const entry of ws.registry.allMounts()) entry.machineChanges?.check(entry.prefix)
}

export async function toStateDict(ws: WorkspaceLike): Promise<WorkspaceStateDict> {
  refuseMachineChanges(ws)
  const skip = new Set(['/dev/', normDir(HISTORY_PREFIX), normDir(BIN_PREFIX)])
  const mounted = [...ws.registry.allMounts()]
  for (const mount of mounted) await mount.ensureReady()
  const mounts = mounted.filter((m) => !skip.has(m.prefix) && m.vfs.name !== 'document')
  const mountSnapshots: MountSnapshot[] = []
  for (let i = 0; i < mounts.length; i++) {
    const m = mounts[i]
    if (m === undefined) continue
    // Narrows the returned state to the snapshot format's union.
    const state = (await m.use(() => Promise.resolve(m.vfs.getState()))) as VFSState
    const dumped = indexConfigDump(m.indexConfig)
    mountSnapshots.push({
      index: i,
      prefix: m.prefix,
      mode: m.mode,
      read: m.read.policy,
      ttl: m.read.ttl,
      write: m.write,
      vfs_class: m.vfs.name,
      vfs_ref: m.vfsRef,
      ...(m.sync === null ? {} : { sync: dumpMountSync(m.sync) }),
      // A scratch root saves only an index of its own, as Python's does.
      index_config: ws.syntheticRoot && m.prefix === '/' && m.inheritsIndex ? null : dumped,
      vfs_state: m.sync === null ? state : { ...state, needs_override: true },
      // The scratch root nobody mounted keeps its files across the round
      // trip, and a load marks it the scratch root again. Mirrors python.
      ...(ws.syntheticRoot && m.prefix === '/' ? { anchor: true as const } : {}),
      ...(m.commandLimits.size > 0
        ? { command_limits: commandLimitsToJSON(Object.fromEntries(m.commandLimits)) }
        : {}),
    })
  }
  const ramCache = ws.cache instanceof RAMFileCacheStore ? ws.cache : null
  const cacheEntries: CacheEntrySnapshot[] =
    ramCache !== null
      ? ramCache
          .snapshotEntries()
          .filter(({ entry }) => entry.hasBytes)
          .map(({ key, entry }) => ({
            key,
            data: ramCache.store.files.get(key) ?? new Uint8Array(),
            fingerprint: entry.fingerprint,
            ttl: entry.ttl,
            cached_at: entry.cachedAt,
            size: entry.size,
          }))
      : []
  const sessions: SessionSnapshot[] = ws.sessionManager
    .list()
    .map((s) => s.toDict() as unknown as SessionSnapshot)
  // The lists live in the job store, where other workspaces on it add jobs
  // this one has not read yet. A killed job is finished only once its
  // console ended: its runner may still leave output and a status.
  for (const s of ws.sessionManager.list()) await ws.jobTable.sync(s.sessionId)
  const jobs: JobSnapshot[] = await Promise.all(
    ws.jobTable
      .allJobs()
      .filter((j) => j.state !== 'running' && (j.process === null || j.console.finished))
      .map((j) => jobToDict(j)),
  )
  const lines = (await ws.lines())
    .filter((line) => line.state === 'exited')
    .map((line) => lineToFields(line))
  const processRecords = (await ws.processes())
    .filter((process) => process.state === 'exited')
    .map((process) => processToFields(process))
  const toolsState = [...ws.registry.tools.registrations().values()].map(cliSnapshot)
  const historyEvents = (await ws.observer.events()).filter(
    (e) =>
      e.type === EVENT_COMMAND ||
      e.type === EVENT_RESULT ||
      e.type === EVENT_CLEAR ||
      e.type === EVENT_DELETE,
  )
  const current = ws.registry.allMounts()
  if (current.length !== mounted.length || mounted.some((m, i) => m !== current[i] || m.retiring)) {
    throw new Error('mounts changed during snapshot')
  }
  const fingerprints: FingerprintEntrySnapshot[] = captureFingerprints(ws.records, ws.registry)
  const liveOnly = liveOnlyMountPrefixes(ws.registry)
  const nodes: Record<string, NodeMetaSnapshot> = {}
  for (const [path, meta] of ws.namespace.storedNodes()) nodes[path] = metaToFields(meta)
  return {
    version: FORMAT_VERSION,
    io: { buffer_bytes: ws.registry.io.bufferBytes },
    mirage_version: VERSION,
    write: ws.writeDefault,
    default_session_id: ws.sessionManager.defaultId,
    sessions,
    env: varsToFields(ws.sessionManager.seedVars),
    mounts: mountSnapshots,
    cache: {
      limit: ws.cache.cacheLimit,
      max_drain_bytes: ramCache !== null ? ramCache.maxDrainBytes : null,
      entries: cacheEntries,
    },
    history: historyEvents,
    jobs,
    lines,
    process_records: processRecords,
    fingerprints,
    live_only_mounts: liveOnly,
    nodes,
    tools: toolsState,
    // The profile table and the limits are what every session here
    // runs under: a load built without them ran each one unconfined.
    profiles: Object.fromEntries(
      Object.entries(ws.profiles).map(([name, profile]) => [name, profileToDict(profile)]),
    ),
    profile: ws.defaultProfileName,
    processes: ws.workspaceProcesses,
    command_limits: commandLimitsToJSON(ws.registry.commandLimits),
    max_memory: ws.registry.memory?.limit ?? null,
    max_env: ws.registry.maxEnv,
    max_body_bytes: ws.registry.bodyLimit,
    network: ws.network,
    system_time: ws.systemTime,
    code_mode: ws.codeMode,
    code_mode_limits: CodeModeLimits.toConfig(ws.registry.codeModeLimits),
  }
}

/**
 * Restore a registry key, a CLI or a server's tool definitions.
 *
 * Throws when the captured script names a language no runtime can
 * speak. The value comes from a file, so it is checked here rather than
 * carried to the selector, which would report the workspace's machines
 * for a language that never existed.
 */
async function cliSpecFromEntry(
  entry: CLISnapshot,
  config = entry.config,
): Promise<ToolRegistration['spec']> {
  const source = entry.mcp
  if (source !== undefined) {
    const server: MCPSource = {
      title: source[MCPKey.TITLE],
      ...(source[MCPKey.SERVER] === undefined ? {} : { server: source[MCPKey.SERVER] }),
      tools: source[MCPKey.TOOLS].map((tool) => ({
        name: tool[MCPKey.NAME],
        description: tool[MCPKey.DESCRIPTION],
        inputSchema: tool[MCPKey.INPUT_SCHEMA],
        annotations: tool[MCPKey.ANNOTATIONS],
        ...(tool[MCPKey.DEFINITION] === undefined ? {} : { definition: tool[MCPKey.DEFINITION] }),
      })),
      resources: source[MCPKey.RESOURCES] === true,
      prompts: source[MCPKey.PROMPTS] === true,
      ...(source[MCPKey.DISCOVER] === undefined ? {} : { discover: source[MCPKey.DISCOVER] }),
    }
    if (entry.shell_enabled === false && !entry.mcp_only)
      return commandFor(server, entry.name, true) ?? server
    return server
  }
  if (entry.functions !== undefined) return functionsCli(entry.functions)
  if (entry.graphql !== undefined) {
    const { savedSource } = await import('../../core/graphql/spec.ts')
    const saved = {
      document: entry.graphql[GraphQLKey.DOCUMENT],
      operations: entry.graphql[GraphQLKey.OPERATIONS].map((op) => ({
        name: op[GraphQLKey.NAME],
        operationId: op[GraphQLKey.OPERATION_ID],
        description: op[GraphQLKey.DESCRIPTION],
        document: op[GraphQLKey.DOCUMENT],
        selection: op[GraphQLKey.SELECTION],
        write: op[GraphQLKey.WRITE],
        inputSchema: op[GraphQLKey.INPUT_SCHEMA],
        outputSchema: op[GraphQLKey.OUTPUT_SCHEMA] ?? null,
      })),
    }
    return savedSource(saved, config?.operations as string[] | null | undefined)
  }
  const described = entry.openapi
  if (described !== undefined) {
    return {
      title: described[OpenAPIKey.TITLE],
      operations: described[OpenAPIKey.OPERATIONS].map((op) => ({
        name: op[OpenAPIKey.NAME],
        operationId: op[OpenAPIKey.OPERATION_ID],
        description: op[OpenAPIKey.DESCRIPTION],
        method: op[OpenAPIKey.METHOD],
        path: op[OpenAPIKey.PATH],
        inputSchema: op[OpenAPIKey.INPUT_SCHEMA],
        outputSchema: op[OpenAPIKey.OUTPUT_SCHEMA] ?? null,
        bindings: op[OpenAPIKey.BINDINGS].map(
          ([key, location, name, style, explode, contentType]) => ({
            key,
            location: location as Location,
            name,
            style,
            explode,
            ...(contentType === undefined || contentType === null ? {} : { contentType }),
          }),
        ),
        body: op[OpenAPIKey.BODY],
      })),
    }
  }
  if (entry.program !== undefined) {
    return new CLI({
      spec: new CommandSpec({ name: entry.spec }),
      program: entry.program,
      machine: entry.machine ?? IN_PROCESS,
    })
  }
  if (entry.script === undefined) {
    // A snapshot saves a CLI under its name, so a code reference here was
    // never written by one.
    if (entry.spec.includes(':') && !knownCliNames().includes(entry.spec)) {
      throw new Error(`snapshot cli '${entry.spec}' is not a CLI's name`)
    }
    return entry.spec
  }
  const language = entry.script.language
  if (language !== 'python' && language !== 'js') {
    throw new Error(`snapshot cli '${entry.spec}': unknown script language '${language}'`)
  }
  return new CLI({
    spec: new CommandSpec({ name: entry.spec }),
    script: new ScriptSource(entry.script.source, language, entry.script.module),
    machine: entry.machine ?? IN_PROCESS,
    runtime: entry.runtime ?? null,
  })
}

function cliConfigDump(model: unknown, config: unknown): Record<string, unknown> | null {
  if (model instanceof z.ZodObject) {
    return redactedConfigDump(model, config)
  }
  // A script's config is opaque, so it is captured verbatim rather than
  // guessed at; the config loader refuses a secrets pointer in one for
  // exactly this reason (`validateConfigKeys`), since resolved, the
  // value would sit in this capture.
  if (config !== null && typeof config === 'object') {
    return config as Record<string, unknown>
  }
  return null
}

/** One installed tool and its enabled interfaces as snapshot state. */
function cliSnapshot(install: ToolInstall): CLISnapshot {
  const source = sourceOf(install)
  let spec: string
  let model: unknown
  if ('cli' in install) {
    spec = install.cli.spec.name
    model = install.cli.configModel
  } else if ('tools' in install.source) {
    spec = MCP_NAME
    model = MCPConfig
  } else if ('document' in install.source) {
    spec = GRAPHQL_NAME
    model = GraphQLConfig
  } else {
    spec = OPENAPI_NAME
    model = OpenAPIConfig
  }
  const entry: CLISnapshot = {
    [ToolKey.NAME]: toolName(install),
    [ToolKey.SPEC]: spec,
    [ToolKey.CONFIG]: cliConfigDump(model, install.config),
  }
  if ('source' in install && 'tools' in install.source) {
    entry[ToolKey.MCP_ONLY] = true
    entry[ToolKey.MCP_ENABLED] = install.mcp
  } else {
    if ('source' in install || install.shellEnabled === false) entry[ToolKey.SHELL_ENABLED] = false
    if (install.mcp === true) entry[ToolKey.MCP_ENABLED] = true
  }
  if (install.sourceName !== undefined) entry[ToolKey.ALIAS] = install.name
  if (install.codeMode === false || ('cli' in install && install.cli.program !== null)) {
    entry[ToolKey.CODE_MODE] = install.codeMode === true
  }
  if (source && 'tools' in source) {
    entry[ToolKey.MCP] = {
      [MCPKey.TITLE]: source.title,
      ...(source.server === undefined ? {} : { [MCPKey.SERVER]: source.server }),
      [MCPKey.TOOLS]: source.tools.map((tool) => ({
        [MCPKey.NAME]: tool.name,
        [MCPKey.DESCRIPTION]: tool.description,
        [MCPKey.INPUT_SCHEMA]: { ...tool.inputSchema },
        [MCPKey.ANNOTATIONS]: { ...tool.annotations },
        ...(tool.definition === undefined ? {} : { [MCPKey.DEFINITION]: { ...tool.definition } }),
      })),
      [MCPKey.RESOURCES]: source.resources === true,
      [MCPKey.PROMPTS]: source.prompts === true,
      ...(source.discover === undefined ? {} : { [MCPKey.DISCOVER]: { ...source.discover } }),
    }
  } else if (source && 'document' in source) {
    entry[ToolKey.GRAPHQL] = {
      [GraphQLKey.DOCUMENT]: source.document,
      [GraphQLKey.OPERATIONS]: source.operations.map((op) => ({
        [GraphQLKey.NAME]: op.name,
        [GraphQLKey.OPERATION_ID]: op.operationId,
        [GraphQLKey.DESCRIPTION]: op.description,
        [GraphQLKey.DOCUMENT]: op.document,
        [GraphQLKey.SELECTION]: op.selection,
        [GraphQLKey.WRITE]: op.write,
        [GraphQLKey.INPUT_SCHEMA]: { ...op.inputSchema },
        ...(op.outputSchema ? { [GraphQLKey.OUTPUT_SCHEMA]: { ...op.outputSchema } } : {}),
      })),
    }
    const { baseUrl, schemaSdl, ...config } = entry.config ?? {}
    entry.config = {
      ...config,
      base_url: baseUrl,
      ...(schemaSdl === undefined ? {} : { schema_sdl: schemaSdl }),
    }
  } else if (source) {
    entry[ToolKey.OPENAPI] = {
      [OpenAPIKey.TITLE]: source.title,
      [OpenAPIKey.OPERATIONS]: source.operations.map((op) => ({
        [OpenAPIKey.NAME]: op.name,
        [OpenAPIKey.OPERATION_ID]: op.operationId,
        [OpenAPIKey.DESCRIPTION]: op.description,
        [OpenAPIKey.METHOD]: op.method,
        [OpenAPIKey.PATH]: op.path,
        [OpenAPIKey.INPUT_SCHEMA]: { ...op.inputSchema },
        ...(op.outputSchema ? { [OpenAPIKey.OUTPUT_SCHEMA]: { ...op.outputSchema } } : {}),
        [OpenAPIKey.BINDINGS]: op.bindings.map(
          (b): [string, string, string, string | null, boolean, string | null] => [
            b.key,
            b.location,
            b.name,
            b.style,
            b.explode,
            b.contentType ?? null,
          ],
        ),
        [OpenAPIKey.BODY]: op.body,
      })),
    }
  }
  if ('source' in install) return entry
  // A script install has no name to resolve (the spec is synthesized
  // from a yaml `script:`), so its embedded program rides along and
  // load rebuilds the spec from it.
  if (install.cli.program !== null) {
    entry[ToolKey.PROGRAM] = install.cli.program
    entry[ToolKey.MACHINE] = install.cli.machine
  }
  const script = install.cli.script
  if (script !== null) {
    entry[ToolKey.SCRIPT] = {
      [ScriptKey.SOURCE]: script.source,
      [ScriptKey.LANGUAGE]: script.language,
      [ScriptKey.MODULE]: script.module,
    }
    entry[ToolKey.MACHINE] = install.cli.machine
    entry[ToolKey.RUNTIME] = install.cli.runtime
  }
  if (install.cli.functions !== null) entry[ToolKey.FUNCTIONS] = install.cli.functions.source
  return entry
}

/**
 * Refuse a snapshot in another format than this loader's, older or newer.
 *
 * The loader reads every key its own format writes with no default, so any
 * other version is refused here rather than by a TypeError below.
 *
 * Both entry points run it, mirroring Python's `check_format_version`.
 * `buildMountArgs` builds a workspace from the state; `applyStateDict`
 * restores into one that already exists, and is what `version checkout`,
 * `version restore` and the agent sandbox's hydrate call. Checking in one
 * entry point only would refuse the same bytes through `Workspace.load` and
 * half-restore them through a checkout.
 */
export function checkFormatVersion(state: WorkspaceStateDict): void {
  // Widened deliberately: the type says `version` is always present, but a
  // dict another writer made comes back from JSON without it.
  const saved = (state as { version?: number }).version
  // A newer snapshot may carry keys this loader would drop.
  if (saved === undefined || saved !== FORMAT_VERSION) {
    const shown = saved === undefined ? 'unversioned' : `v${String(saved)}`
    throw new Error(
      `snapshot format ${shown} not supported (loader expects v${String(FORMAT_VERSION)})`,
    )
  }
}

/**
 * Refuse entries no workspace saves: two mounts at one prefix, two tools or
 * sessions under one name, or a tool with two sources. Both would be read,
 * where whoever judges the state sees one of them. A load and a restore
 * into a live workspace both run it. Mirrors Python's
 * `check_saved_entries`.
 */
export function checkSavedEntries(state: WorkspaceStateDict): void {
  const { tools } = state
  for (const [what, names] of [
    ['mount', state.mounts.map((m) => normDir(m.prefix))],
    ['tool', tools.map((entry) => entry.name)],
    ['session', state.sessions.map((record) => record.session_id)],
  ] as const) {
    const seen = new Set<string>()
    const twice = new Set<string>()
    for (const name of names) {
      if (seen.has(name)) twice.add(name)
      seen.add(name)
    }
    if (twice.size > 0) {
      const listed = [...twice].sort(compareCodePoints).join(', ')
      throw new Error(`the snapshot saves a ${what} twice: ${listed}`)
    }
  }
  for (const entry of tools) {
    const sources = TOOL_SOURCES.filter(([key]) => entry[key] !== undefined)
    if (sources.length > 1) {
      throw new Error(
        `snapshot tool '${entry.name}' has more than one source: ` +
          sources.map(([key]) => key).join(', '),
      )
    }
    const shaped =
      entry.config === null ? sources : [...sources, [ToolKey.CONFIG, 'object'] as const]
    for (const [key, kind] of shaped) {
      const held = entry[key]
      if (kind === 'string' ? typeof held !== 'string' : !isPlainObject(held)) {
        throw new Error(`snapshot tool '${entry.name}' has a malformed ${key}`)
      }
    }
  }
}

/** A snapshot must specify a write policy, even for unconditional writes. */
function savedWritePolicy(value: unknown, prefix?: string): WritePolicy {
  if (value === undefined || value === null || value === '') {
    const missing =
      prefix === undefined
        ? 'the snapshot is missing its workspace write policy'
        : `mount '${prefix}' is missing its write policy`
    throw new WritePolicyError(`Workspace.fromState: ${missing}; regenerate the snapshot`)
  }
  // Keep the numeric diagnostic without converting an array into a policy name.
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new WritePolicyError('unknown write policy; expected a policy name')
  }
  return coerceWritePolicy(String(value))
}

/** Synced SQL snapshots omit the location of their persistent database. */
function requiresVfsOverride(mount: MountSnapshot): boolean {
  return 'sync' in mount || vfsStateRequiresOverride(mount.vfs_state)
}

/**
 * The CLI overrides a restore takes, each config's pointers read as a
 * config's `tools` are: against the declarations the restored workspace runs
 * with, which are built only when a config names a pointer.
 *
 * An override names a CLI the snapshot holds; any other name would be
 * dropped by the restore, which installs the snapshot's CLIs only. A config
 * no object model declares (a script's, a CLI's with no `configModel`, or
 * one a function model returns) is opaque and written into every snapshot as
 * it is, so a pointer in one is refused, as the config loader refuses it.
 * The model is read from the live spec where the override carries one, else
 * from the spec the snapshot's entry restores. Mirrors Python's
 * `resolve_tool_overrides`.
 */
export async function resolveToolOverrides(
  state: WorkspaceStateDict,
  tools: ToolOverrides,
  declared: unknown,
): Promise<ToolOverrides> {
  const entries = new Map(state.tools.map((entry) => [entry.name, entry]))
  const unknown = Object.keys(tools)
    .filter((name) => !entries.has(name))
    .sort(compareCodePoints)
  if (unknown.length > 0) {
    throw new Error(
      `Workspace.load: tools= names CLIs the snapshot does not hold: ${unknown.join(', ')}`,
    )
  }
  const holding: [string, Record<string, unknown>][] = []
  for (const [name, override] of Object.entries(tools)) {
    const [spec, config] = Array.isArray(override) ? override : [null, override]
    if (config === null) continue
    const pointers = configHoldsPointer(config)
    if (!pointers && config.auth == null) continue
    const entry = entries.get(name)
    const restored = spec ?? (entry === undefined ? name : await cliSpecFromEntry(entry))
    const cli = typeof restored === 'string' ? cliSpecFor(restored) : restored
    const source = cli instanceof CLI ? cli.source : cli
    if (source) validateHttpAuthInput(config)
    if (!pointers) continue
    if (
      source &&
      !('tools' in source) &&
      configHoldsPointer({
        spec: config.spec,
        base_url: config.base_url,
        baseUrl: config.baseUrl,
        schema_sdl: config.schema_sdl,
        schemaSdl: config.schemaSdl,
      })
    )
      throw new Error('tool source must be public. Put credentials in config.auth')
    if (cli instanceof CLI && !(cli.configModel instanceof z.ZodObject)) {
      const opaque = cli.script !== null ? "a script's config" : 'a config no model declares'
      throw new Error(
        `tools entry '${name}': ${opaque} is opaque and a pointer in it would be ` +
          'written into every snapshot; read the credential from a managed env var instead',
      )
    }
    holding.push([name, config])
  }
  if (holding.length === 0) return tools
  const sources = await resolveSourcesFor(
    declared,
    holding.map(([, config]) => config),
  )
  const pairs: [string, ToolOverrides[string]][] = Object.entries(tools)
  for (const [name, config] of holding) {
    const read = await resolveConfigSecrets(config, sources, `tools.${name}.config`)
    const override = tools[name]
    const at = pairs.findIndex(([key]) => key === name)
    pairs[at] = [name, Array.isArray(override) ? [override[0], read] : read]
  }
  return Object.fromEntries(pairs)
}

export async function buildMountArgs(
  state: WorkspaceStateDict,
  overrides: Record<string, VFS | Mount> = {},
  toolOverrides: ToolOverrides = {},
  userOverrides?: ReadonlySet<string>,
): Promise<MountArgs> {
  checkFormatVersion(state)
  checkSavedEntries(state)
  const normalized: Record<string, VFS | Mount> = {}
  for (const [prefix, vfs] of Object.entries(overrides)) {
    normalized[normDir(prefix)] = vfs
  }
  const userPrefixes = userOverrides ?? new Set(Object.keys(normalized))
  // A mount with no override by now is one nobody can build: it asked to
  // be handed back live or was saved with a redacted secret, or the
  // registry `withRebuiltMounts` consulted had nothing for its ref or
  // type. Only a mount this builder restores itself is exempt. Refusing
  // is what Python's `requires_vfs_override` does for a class it
  // cannot import; an empty RAMVFS in its place would lose the
  // backend without a word.
  const missing = state.mounts
    .filter(
      (m) =>
        normalized[normDir(m.prefix)] === undefined &&
        (requiresVfsOverride(m) || !restoresAsFreshRAM(m)),
    )
    .map((m) => m.prefix)
  if (missing.length > 0) {
    throw new Error(
      `Workspace.load: mounts= must include overrides for: ${missing.join(', ')}. ` +
        `A listed mount was saved with redacted credentials, asked to be handed back live ` +
        `(needs_override), or names a VFS this registry cannot build; register its ` +
        `factory (register) or pass a live instance.`,
    )
  }
  const mountArgs: Record<string, Mount> = {}
  let anchored = false
  for (const m of state.mounts) {
    if (!Object.values<string>(MountMode).includes(m.mode)) {
      throw new Error(`Workspace.fromState: mount '${m.prefix}' has invalid mode '${m.mode}'`)
    }
    const prefix = normDir(m.prefix)
    const override = normalized[prefix]
    // The saved scratch root is restored like any prefix, then marked.
    const root = prefix === '/' && m.anchor === true
    anchored ||= root
    const placed = override instanceof Mount ? override : null
    // Required, never defaulted: a default would change a mount saved
    // carrying something else, and a junk policy or a null bound would
    // restore a mount whose cache can never serve. Widened deliberately:
    // the type says both keys are present, but a dict another writer made
    // comes back from JSON without them.
    const entry = m as { read?: string; ttl?: number }
    if (entry.read === undefined || entry.ttl === undefined) {
      throw new Error(
        `Workspace.fromState: mount '${m.prefix}' is missing its read policy; ` +
          `regenerate the snapshot`,
      )
    }
    // Coerced whatever happens, so a junk policy or a non-positive bound
    // is refused here rather than restoring a mount whose cache can
    // never serve -- even on a prefix whose spec is then discarded.
    const savedSpec = resolveReadSpec(entry.read, entry.ttl)
    // The saved policy belongs to the backend that was saved, so it
    // applies only where that backend is what is being mounted. A mount
    // handed back through the caller's `mounts=` -- which a
    // redacted-credential mount *must* be -- may be a different backend
    // entirely, and carrying `fresh` onto one that cannot revalidate
    // would refuse the restore. The override keeps its
    // own policy, else the default. Everything else here the loader
    // reconstructs from the saved state itself, which is the same
    // backend. Python reads it off the overrides it was handed; here
    // `fromState` merges its rebuilds into the same map first, so it names
    // its callers' set.
    const read: ReadSpec = userPrefixes.has(prefix)
      ? (placed?.options.read ?? DEFAULT_READ_SPEC)
      : savedSpec
    // The saved policy survives an override, as `mode` does.
    const write = savedWritePolicy(m.write, m.prefix)
    const optionWrite = placed?.options.write
    const asked = optionWrite !== undefined ? coerceWritePolicy(optionWrite) : undefined
    if (asked !== undefined && asked !== write) {
      throw new WritePolicyError(
        `Workspace.fromState: mount '${m.prefix}' was saved write: ${write}; ` +
          `the override asks write: ${asked}`,
      )
    }
    const sync = 'sync' in m ? checkMountSync(m.sync) : undefined
    const optionSync = placed?.options.sync
    if (optionSync !== undefined) {
      const askedSync = checkMountSync(optionSync)
      if (
        askedSync.mode !== sync?.mode ||
        askedSync.exclude.length !== sync.exclude.length ||
        askedSync.exclude.some((glob, i) => glob !== sync.exclude[i]) ||
        askedSync.include.length !== sync.include.length ||
        askedSync.include.some((glob, i) => glob !== sync.include[i])
      ) {
        throw new Error(
          `Workspace.fromState: mount '${m.prefix}' override sync settings differ from the saved snapshot`,
        )
      }
    }
    // The mount's own limits, its "@all" walk_limit among them, come back as
    // saved unless the override names its own. Mirrors python.
    // An override that names no limits keeps the saved ones, as Python's,
    // whose Mount cannot tell an omitted table from an empty one.
    const named = placed?.options.commandLimits
    const commandLimits =
      named !== undefined && Object.keys(named).length > 0
        ? named
        : parseCommandLimits(m.command_limits)
    // A prefix carries the label of what supplied its VFS, so a second
    // round trip rebuilds through the same entry point; a rebuild came
    // through the saved reference, so it keeps it.
    const [vfs, vfsRef] =
      override instanceof Mount || (override !== undefined && userPrefixes.has(prefix))
        ? placedVfs(override, m)
        : ([override ?? constructVfs(m), m.vfs_ref] as const)
    const index = restoreIndexConfig(m.index_config, placed?.options.index, m.prefix)
    mountArgs[m.prefix] = new Mount(vfs, {
      mode: m.mode as MountMode,
      read,
      write,
      commandLimits,
      ...(index === undefined ? {} : { index }),
      vfsRef,
      ...(sync === undefined ? {} : { sync }),
    })
  }
  const cliEntries = state.tools
  const missingClis = cliEntries
    .filter((e) => hasRedactedSecret(e.config) && !Object.hasOwn(toolOverrides, e.name))
    .map((e) => e.name)
  if (missingClis.length > 0) {
    throw new Error(
      `Workspace.load: tools= must include fresh configs for: ${missingClis.join(', ')}. ` +
        `These CLIs were saved with redacted config secrets.`,
    )
  }
  const cliArgs = Object.create(null) as Record<string, ToolRegistration>
  for (const e of cliEntries) {
    const override = Object.hasOwn(toolOverrides, e.name) ? toolOverrides[e.name] : undefined
    // copy() shares the live spec alongside the revealed config, so a
    // directly installed (never registry-named) spec survives the
    // round trip like a shared live VFS.
    const config = Array.isArray(override) ? override[1] : (override ?? e.config)
    const spec = Array.isArray(override) ? override[0] : await cliSpecFromEntry(e, config)
    if (
      (typeof spec === 'string' || spec instanceof CLI) &&
      e.code_mode === undefined &&
      e.mcp_enabled === undefined &&
      e.shell_enabled === undefined &&
      e.mcp_only === undefined &&
      e.alias === undefined
    ) {
      cliArgs[e.name] = { spec, config }
      continue
    }
    cliArgs[e.name] = {
      spec,
      config,
      interfaces: {
        codeMode: e.code_mode ?? (!(spec instanceof CLI) || spec.program === null),
        mcp: e.mcp_enabled ?? false,
        shell: e.shell_enabled ?? !e.mcp_only,
        alias: e.alias ?? e.name,
      },
    }
  }

  return {
    mountArgs,
    defaultSessionId: state.default_session_id,
    writeDefault: savedWritePolicy(state.write),
    ...(cliEntries.length > 0 ? { tools: cliArgs } : {}),
    ...(anchored ? { anchored } : {}),
    io: new IOConfig({ bufferBytes: state.io.buffer_bytes }),
    commandLimits: parseCommandLimits(state.command_limits),
    profiles: Object.fromEntries(
      Object.entries(state.profiles).map(([name, doc]) => [name, profileFromDict(doc)]),
    ),
    profile: state.profile,
    processes: state.processes === null ? null : statedProcesses(state.processes),
    maxMemory: state.max_memory,
    maxEnv: state.max_env,
    maxBodyBytes: state.max_body_bytes,
    network: state.network,
    systemTime: state.system_time,
    codeMode: state.code_mode,
    codeModeLimits: CodeModeLimits.fromConfig(state.code_mode_limits),
    cache:
      state.cache.limit > 0
        ? { limit: state.cache.limit, maxDrainBytes: state.cache.max_drain_bytes }
        : null,
  }
}

/** Construct a fresh store for a RAM or disk snapshot, preserving its saved capacity. */
function constructVfs(entry: MountSnapshot): VFS {
  const saved = entry.vfs_state.config as RAMVFSOptions | undefined
  return new RAMVFS({ capacity: saved?.capacity ?? null })
}

/**
 * The VFS an override places at a saved mount, with its label. A `Mount`
 * names the entry point it came through. A bare VFS of the saved kind
 * keeps the saved reference; one of another kind has none, since the
 * saved one names a backend it is not. Mirrors Python `_placed_vfs`, which
 * compares the class: a snapshot here records only the VFS's `name`, so a
 * subclass that keeps its parent's name counts as the parent's kind.
 */
function placedVfs(override: VFS | Mount, entry: MountSnapshot): [VFS, string | null] {
  if (override instanceof Mount) return [override.vfs, override.options.vfsRef ?? null]
  return [override, override.name === entry.vfs_class ? entry.vfs_ref : null]
}

/**
 * What a saved mount is rebuilt from: the name a config's `vfs` would give
 * it. The `vfs_ref` the registry built the mount from when one was
 * recorded (a registered name, or a code reference, which is how a mount
 * declared as `./wiki.mjs:WikiVFS` comes back), else the VFS's `type`, the
 * one locator a VFS constructed in code leaves. The ref comes first
 * because `type` is the class's `name` and a subclass inherits it: an
 * alias registered over a builtin reports the builtin's type and would
 * rebuild as the builtin.
 *
 * A server's `preWorkspace` policies judge this name, so nothing may
 * rebuild a mount from anything else. Mirrors Python's `saved_vfs`.
 */
export function savedVfs(entry: MountSnapshot): string {
  return entry.vfs_ref ?? entry.vfs_state.type
}

/**
 * Whether `buildMountArgs` restores a saved mount itself, into a fresh
 * RAMVFS, so no registry is asked about it: `disk` (its content rides the
 * state, and reopening the root its config names is exactly what a restore
 * must not do), and `ram` declared by its builtin name or constructed in
 * code. A `ram` mount whose ref points elsewhere is an alias registered over
 * RAMVFS, and rebuilds through that alias so the subclass survives;
 * Python's `_construct_vfs` calls `cls()` on the class its ladder found for
 * the same reason.
 */
export function restoresAsFreshRAM(entry: MountSnapshot): boolean {
  const type = entry.vfs_state.type
  return type === 'disk' || (type === 'ram' && savedVfs(entry) === type)
}

/**
 * What a saved mount asks a registry to build: the name (`savedVfs`) and
 * config, or null when the registry has nothing to say. A recorded ref
 * this registry cannot resolve is not a reason to fall back to the type:
 * the answer is null, and `buildMountArgs` then asks for the mount live.
 * `known` leaves out a host's own `disk`, whatever type the state gives:
 * building it would reopen the root the state names.
 */
export function savedVfsBuild(
  entry: MountSnapshot,
  known: (name: string) => boolean,
): { name: string; config: Record<string, unknown> } | null {
  if (restoresAsFreshRAM(entry)) return null
  const name = savedVfs(entry)
  const recorded = (entry.vfs_ref ?? null) !== null
  if (!known(name) && !(recorded && name.includes(':'))) return null
  const config = (entry.vfs_state as VFSStateBase).config
  return {
    name,
    config:
      typeof config === 'object' && config !== null && !Array.isArray(config)
        ? (config as Record<string, unknown>)
        : {},
  }
}

/**
 * The overrides `buildMountArgs` restores with: the caller's, plus every
 * mount the builder can rebuild from its saved state. A mount that asks
 * to be handed back live (`vfsStateRequiresOverride`) is never
 * built here, so the refusal `buildMountArgs` raises for it stands.
 */
export async function withRebuiltMounts(
  state: WorkspaceStateDict,
  overrides: Record<string, VFS | Mount>,
  build: (entry: MountSnapshot) => Promise<VFS | null>,
): Promise<Record<string, VFS | Mount>> {
  checkFormatVersion(state)
  checkSavedEntries(state)
  const merged: Record<string, VFS | Mount> = { ...overrides }
  const held = new Set(Object.keys(overrides).map(normDir))
  for (const m of state.mounts) {
    if (held.has(normDir(m.prefix))) continue
    if (requiresVfsOverride(m)) continue
    const built = await build(m)
    if (built !== null) merged[m.prefix] = built
  }
  return merged
}

/**
 * Restore post-construction state into an already-built Workspace.
 *
 * Every session table and the env template are read first
 * (`readRestoredState`), and each table checked against `max_env`, before
 * any mount, session or template lands, so a failure aborts the load with
 * the workspace as it was. A snapshot mount with no mount at that exact
 * prefix here is not restored and is reported. `replaceCache` drops the
 * live cache once the tables are read, ahead of the mounts' loadState, so
 * the snapshot's entries are all that is left: a checkout onto a running
 * workspace asks for it, a workspace built for the state has nothing to
 * drop. It sits after the tables, so a failed checkout keeps the cache and
 * its reads are not sent back to an origin that may have moved.
 * `builtForState` says the workspace was just built from this state,
 * under its profile table, and has run nothing: each session then lands
 * the narrowing and ask decisions its table recorded, as a stored record
 * hydrates, where a checkout onto a running workspace keeps its own
 * sessions' narrowing and decisions, and a table's mount caps only narrow
 * them. `shared` names the prefixes whose mount a copy shares with its
 * origin: their content is already there, so no state is loaded into
 * them.
 * The target's VFS.md and SKILL.md bindings are dropped, since a
 * snapshot never carries them. Mirrors Python `apply_state_dict`.
 */
export async function applyStateDict(
  ws: WorkspaceLike,
  state: WorkspaceStateDict,
  options: {
    replaceCache?: boolean
    builtForState?: boolean
    shared?: ReadonlySet<string>
  } = {},
): Promise<void> {
  checkFormatVersion(state)
  checkSavedEntries(state)
  refuseMachineChanges(ws)
  const [sessions, seed] = readRestoredState(state)
  const manager = ws.sessionManager
  const prefixes = ws.registry
    .allMounts()
    .flatMap(({ prefix, sync }) => (sync === null ? [] : [prefix]))
  const builtForState = options.builtForState === true
  for (const fields of sessions) {
    checkEnvFits(fields, ws.registry.maxEnv)
    if (prefixes.length === 0) continue
    const sid = fields.sessionId
    if (builtForState) {
      validateSyncNarrowing(`session '${sid}'`, narrowingOf(fields), prefixes)
    } else {
      const priorId =
        sid === state.default_session_id && !manager.has(sid) ? manager.defaultId : sid
      const prior = manager.has(priorId)
        ? narrowingOf(manager.get(priorId))
        : (manager.defaultProfile ?? compileProfile(null))
      const mountModes = stricterModes(prior.policies.mountModes, fields.mountModes)
      validateSyncNarrowing(
        `session '${sid}'`,
        { ...prior, policies: { ...prior.policies, mountModes } },
        prefixes,
      )
    }
  }
  // A snapshot holds no document bindings, so a load into a live
  // workspace drops its own: one left in place would shadow a file the
  // snapshot restores at the same path.
  await ws.documents.clear()
  if (options.replaceCache === true) await ws.cache.clear()
  // Every state is prepared before any mount loads, so a captured disk
  // file that is gone or now a link fails the load with no mount changed.
  const loads: [VFS, VFSStateBase][] = []
  for (const m of state.mounts) {
    // Exact-prefix lookup, mirroring Python: a snapshot prefix the new
    // workspace does not mount is skipped, never resolved to an
    // ancestor mount (which would load state into the wrong VFS).
    // loadState runs for every mount, an overridden one included, so a
    // disk's content is written into the new root and redis content into
    // the new URL; a mount keeping no content has a no-op loadState. Only
    // a mount a copy shares is left as it is: replaying the captured bytes
    // would undo what another writer did to it since.
    const mount = ws.registry.tryMountForPrefix(m.prefix)
    if (mount === null) {
      // Said out loud: a renamed or missing mount otherwise left no trace.
      logger.warn?.(
        `Workspace.load: snapshot mount ${m.prefix} has no mount at that prefix in this ` +
          `workspace; its state was not restored`,
      )
      continue
    }
    if (options.shared?.has(mount.prefix) === true) continue
    // A disk restored into another mount that keeps content (one
    // overriding loadState, as the fresh RAM stand-in of
    // `restoresAsFreshRAM`, redis and OPFS do, under any name) takes the
    // disk's state in RAM's shape; a mount keeping none reads no file.
    const vfsState =
      m.vfs_state.type === VFSName.DISK &&
      mount.vfs.name !== VFSName.DISK &&
      mount.vfs.loadState !== VFS.prototype.loadState
        ? await diskStateAsRam(m.vfs_state as unknown as Record<string, unknown>)
        : m.vfs_state
    loads.push([mount.vfs, vfsState])
  }
  // No cast, for the same reason as toStateDict above.
  for (const [vfs, vfsState] of loads) await Promise.resolve(vfs.loadState(vfsState as RAMVFSState))
  await restoreSessions(ws, state, sessions, builtForState)
  // The env template is constructor state the rebuilt workspace was
  // never given: without it a session created after the load starts
  // bare while restored ones carry every workspace env entry.
  if (seed !== null) ws.sessionManager.restoreSeed(seed)
  restoreCache(ws, state)
  await ws.observer.loadEvents(state.history)
  await restoreJobs(ws, state)
  restoreRecords(ws, state)
  await restoreNodes(ws, state)
}

/** Refuse incompatible saved restrictions before constructing mounts. */
export function checkRestoredSync(
  args: MountArgs,
  state: WorkspaceStateDict,
  recorded: boolean,
  builtForState: boolean,
): void {
  const prefixes = Object.entries(args.mountArgs).flatMap(([prefix, mount]) =>
    mount.options.sync == null ? [] : [prefix],
  )
  if (prefixes.length === 0) return
  if (recorded) {
    for (const [name, profile] of Object.entries(args.profiles)) {
      validateSyncProfile(name, profile, prefixes)
    }
  }
  for (const data of state.sessions) {
    const fields = SessionState.fromDict(data)
    const prior = builtForState ? narrowingOf(fields) : compileProfile(null)
    validateSyncNarrowing(
      `session '${fields.sessionId}'`,
      { ...prior, policies: { ...prior.policies, mountModes: fields.mountModes } },
      prefixes,
    )
  }
}

async function restoreNodes(ws: WorkspaceLike, state: WorkspaceStateDict): Promise<void> {
  const entries = new Map<string, NodeMeta>()
  for (const [path, e] of Object.entries(state.nodes)) {
    entries.set(path, metaFromFields(e))
  }
  await ws.namespace.replaceNodes(entries)
}

/**
 * Read every session table and the env template the snapshot carries,
 * before any of it lands. Returns the template as null when the snapshot
 * carries none. Mirrors Python
 * `_read_restored_state`.
 */
function readRestoredState(
  state: WorkspaceStateDict,
): [SessionState[], Record<string, ShellVar> | null] {
  const sessions = state.sessions.map((s) => SessionState.fromDict(s))
  if (Object.keys(state.env).length === 0) return [sessions, null]
  return [sessions, varsFromFields(state.env)]
}

async function restoreSessions(
  ws: WorkspaceLike,
  state: WorkspaceStateDict,
  tables: readonly SessionState[],
  builtForState: boolean,
): Promise<void> {
  await ws.forgetReads()
  ws.registry.stored.clear()
  // The snapshot's default session identity wins over the live one,
  // and the discovery record's pointer follows it.
  await ws.adoptDefaultSession(state.default_session_id)
  const restored: SessionState[] = []
  for (const fields of tables) {
    const exists = ws.sessionManager.has(fields.sessionId)
    const session = exists
      ? ws.sessionManager.get(fields.sessionId)
      : ws.sessionManager.create(fields.sessionId)
    if (builtForState) {
      narrow(session, narrowingOf(fields))
      session.decisions = fields.decisions
    } else if (!exists) {
      // A session the restore creates is one created without a profile
      // name, so it runs under the document's default, where a bare
      // session ran under none.
      const compiled = ws.sessionManager.defaultProfile
      if (compiled !== null) narrow(session, compiled)
    }
    setCwd(session, fields.cwd)
    session.vars = fields.vars
    session.functions = fields.functions
    // A restored function runs as a parse of its own, as one loaded from
    // storage does: the sites of what it replaced are gone, but for the
    // alias view each one's definition saw.
    session.functionSites = new Map(fields.functionSites)
    session.readonlyFunctions = fields.readonlyFunctions
    session.exportedFunctions = fields.exportedFunctions
    // The rest of the shell as the snapshot left it.
    session.aliases = fields.aliases
    session.shellOptions = fields.shellOptions
    session.shopts = fields.shopts
    session.umask = fields.umask
    session.logicalCwd = fields.logicalCwd
    session.exitTrap = fields.exitTrap
    session.errTrap = fields.errTrap
    session.returnTrap = fields.returnTrap
    // The caps are narrowing, which a checkout keeps: the table's narrow
    // the session's further and never lift one it holds.
    session.mountModes = stricterModes(session.mountModes, fields.mountModes)
    restored.push(session)
  }
  // The snapshot's session table wins over prior store contents,
  // mirroring Namespace.replaceNodes.
  await ws.sessionManager.replaceFromSnapshot(restored)
}

function restoreCache(ws: WorkspaceLike, state: WorkspaceStateDict): void {
  if (!(ws.cache instanceof RAMFileCacheStore)) return
  // The target keeps its own limit and drain, so it holds only the saved
  // entries that fit them: none when it has no cache.
  // A snapshot is a third entry point into the entry table, and a document is not
  // obliged to spell "no token" the way this version does, so each token is
  // folded the way the live write entry points fold it.
  for (const e of state.cache.entries) {
    ws.cache.loadEntry(
      e.key,
      e.data,
      new CacheEntry({
        size: e.size,
        cachedAt: e.cached_at,
        fingerprint: tokenOrNull(e.fingerprint),
        ttl: e.ttl,
      }),
    )
  }
}

/**
 * Serialize one finished job.
 *
 * Output is stored per channel rather than chunk by chunk: the manifest
 * externalizes byte fields into tar entries, so keeping chunks would
 * write one entry per write a job ever made. The cost is that a restored
 * job's stdout and stderr no longer interleave, which only affects jobs
 * that have already ended.
 */
async function jobToDict(j: JobHandle): Promise<JobSnapshot> {
  return {
    id: j.id,
    command: j.command,
    cwd: j.cwd,
    signal: j.signal,
    stdout: await j.console.snapshot(Channel.STDOUT),
    stderr: await j.console.snapshot(Channel.STDERR),
    exit_code: j.exitCode,
    created_at: j.createdAt,
    ended_at: j.endedAt,
    session_id: j.sessionId,
    process: j.processId,
    line: j.line?.value ?? null,
    group: j.group,
  }
}

/** Rebuild a finished job's console from its serialized output. */
function restoredConsole(j: JobSnapshot): JobConsole {
  const chunks: ConsoleChunk[] = []
  for (const [channel, data] of [
    [Channel.STDOUT, j.stdout],
    [Channel.STDERR, j.stderr],
  ] as const) {
    if (data.byteLength > 0) {
      chunks.push({ seq: chunks.length, ts: j.created_at, channel, data })
    }
  }
  const outcome =
    j.signal !== null ? killedOutcome(j.exit_code, j.signal) : exitOutcome(j.exit_code)
  chunks.push({
    seq: chunks.length,
    ts: j.created_at,
    channel: Channel.CONTROL,
    data: new TextEncoder().encode(outcome),
  })
  const console = new JobConsole(new RAMConsoleStore(null, chunks), true)
  if (j.process !== null) console.bindProcess(j.process)
  return console
}

function jobFromDict(j: JobSnapshot): JobHandle {
  return new JobHandle({
    id: j.id,
    command: j.command,
    cwd: j.cwd,
    sessionId: j.session_id,
    createdAt: j.created_at,
    state: 'exited',
    exitCode: j.exit_code,
    signal: j.signal,
    endedAt: j.ended_at,
    console: restoredConsole(j),
    line: j.line === null ? null : new LineId(j.line),
    group: j.group,
  })
}

/**
 * Keep the saved lines and processes in the workspace's store, in the order
 * they ended, as the store trims its history by, each process under this
 * workspace's id, and number new processes past them, so none takes a saved
 * one's pid. Mirrors Python's `_restore_records`.
 */
function restoreRecords(ws: WorkspaceLike, state: WorkspaceStateDict): void {
  const store = ws.jobTable.store
  for (const line of state.lines
    .map(lineFromFields)
    .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0)))
    store.note(line)
  const workspaceId = ws.processTable.workspaceId
  const records = state.process_records
    .map(processFromFields)
    .sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0))
  for (const record of records) {
    store.note({ ...record, id: new ProcessId(workspaceId, record.id.pid) })
  }
  ws.processTable.continueAfter(Math.max(0, ...records.map((record) => record.id.pid)))
}

async function restoreJobs(ws: WorkspaceLike, state: WorkspaceStateDict): Promise<void> {
  for (const j of state.jobs) await ws.jobTable.load(jobFromDict(j))
}

/**
 * A disk mount's state as a RAM mount takes it: absolute keys, every
 * parent directory, each mode as an attribute, and bytes for each file
 * the disk state names by host path, read through `readRegular` so a
 * file swapped for a link since capture is refused, never followed.
 */
async function diskStateAsRam(vfsState: Record<string, unknown>): Promise<RAMVFSState> {
  const files: Record<string, Uint8Array> = {}
  const attrs: Record<string, { mode: number }> = {}
  const dirs = new Set<string>(['/'])
  const modes = (vfsState.modes as Record<string, number> | undefined) ?? {}
  for (const [rel, data] of Object.entries(
    (vfsState.files as Record<string, Uint8Array | HostFile> | undefined) ?? {},
  )) {
    const key = `/${rel}`
    files[key] = data instanceof HostFile ? await readRegular(data.path) : data
    const mode = modes[rel]
    if (mode !== undefined) attrs[key] = { mode }
    for (let at = key.lastIndexOf('/'); at > 0; at = key.lastIndexOf('/', at - 1)) {
      dirs.add(key.slice(0, at))
    }
  }
  return { type: VFSName.RAM, files, dirs: [...dirs], attrs }
}

/** Live mounts a copy should share with its origin. Mirrors Python's `reusable_mounts`. */
export function reusableMounts(
  mounts: readonly MountEntry[],
  state: WorkspaceStateDict,
): Record<string, Mount> {
  const overrides: Record<string, Mount> = {}
  for (const mount of mounts) {
    for (const snap of state.mounts) {
      if (snap.prefix === mount.prefix && requiresVfsOverride(snap)) {
        overrides[mount.prefix] = new Mount(mount.vfs, { read: mount.read, vfsRef: mount.vfsRef })
      }
    }
  }
  return overrides
}

/**
 * Live-install overrides a same-process copy reinstalls from: every CLI's
 * spec and validated config, the way remote mounts share their live
 * mounts, so a directly installed spec and a redacted secret both survive
 * without a registry lookup.
 */
export function reusableTools(ws: WorkspaceLike): ToolOverrides {
  const overrides = Object.create(null) as ToolOverrides
  for (const install of ws.registry.tools.registrations().values()) {
    const name = toolName(install)
    if ('source' in install) overrides[name] = install.config
    else {
      overrides[name] = [install.cli, install.config as Record<string, unknown> | null]
    }
  }
  return overrides
}
