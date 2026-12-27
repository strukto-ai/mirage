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

import { normalizeCacheConfig } from '../../cache/file/config.ts'
import type { FileCacheMixin } from '../../cache/file/mixin.ts'
import {
  type IndexConfig,
  normalizeIndexConfig,
  type RedisIndexConfig,
} from '../../cache/index/config.ts'
import { rowLimit } from '../../cache/index/factory.ts'
import { ListingCheckStore } from '../../cache/index/ram.ts'
import { KeyLock } from '../../cache/lock.ts'
import { buildToolEntries, type ConfigHost } from '../../config.ts'
import { mcpSource } from '../../commands/cli/mcp/build.ts'
import { parseMCPConfig, type MCPConfig } from '../../core/mcp/config.ts'
import { CLI, type StructuredSource } from '../../commands/cli/types.ts'
import { CommandSpec, type CommandSpecInit } from '../../commands/spec/types.ts'
import {
  type Caller,
  currentCaller,
  getAdmission,
  getCurrentSessionFor,
  getCurrentSessionUnlessForeign,
  setProgramInvocation,
  setExplaining,
  bindCaller,
  runAsProcess,
  setDecisionSink,
  setCurrentSession,
  sessionAccess,
  sessionCaller,
  sessionVisibility,
} from '../../context/session_context.ts'
import { enoent } from '../../errors/fs.ts'
import type { EventRuntime } from '../../events/base.ts'
import { newLineId } from '../../execution/context.ts'
import { LineTable } from '../../execution/line/table.ts'
import type { Line, LineState } from '../../execution/line/types.ts'
import { IOConfig } from '../../io/config.ts'
import { MAX_BODY_BYTES, MAX_MEMORY, MemoryBudget } from '../../io/memory.ts'
import { networkRule, type NetworkSetting, runWithNetwork, sameNetwork } from '../../io/network.ts'
import { YieldBudget } from '../../io/yield_budget.ts'
import { HISTFILESIZE } from '../../core/history/constants.ts'
import { EVENT_COMMAND, EVENT_RESULT, EVENT_VFS } from '../../observe/log_entry.ts'
import { Observer } from '../../observe/observer.ts'
import { OpLog, type OpRecord } from '../../observe/record.ts'
import { checkCommandLimits } from '../../policy/builtin/output_cap.ts'
import { PermissionsPolicy } from '../../policy/builtin/permissions.ts'
import { RoutePolicy } from '../../policy/builtin/route.ts'
import { Decisions } from '../../policy/decisions.ts'
import { PolicyDenied, PolicyError, describeDecision } from '../../policy/errors.ts'
import type { Policies } from '../../policy/index.ts'
import {
  folderMountKey,
  parseProfileMounts,
  parseProfilePolicy,
  type CompiledProfile,
  type SessionProfile,
} from '../../policy/profile.ts'
import { runs } from '../../policy/match/allow.ts'
import { unreadNames } from '../../policy/match/grammar.ts'
import { ScriptPolicy } from '../../policy/script.ts'
import {
  AdmissionRules,
  DryRun,
  type Grammar,
  Outcome,
  policyCaller,
  type ShellExplanation,
} from '../../policy/types.ts'
import { ownsArgv } from '../../commands/cli/walk.ts'
import { ChildProcess } from '../../execution/process/child.ts'
import { statedProcesses, type ProcessPermissions } from '../../execution/process/config.ts'
import { ProcessInput, ProcessOutput } from '../../execution/process/stdio.ts'
import { ProcessTable } from '../../execution/process/table.ts'
import type { Process, ProcessState, SpawnRequest } from '../../execution/process/types.ts'
import { LINE_STOP_SIGNAL, LOCAL_MACHINE, PROCESS_DEPTH_LIMIT } from '../../execution/constants.ts'
import type { ProcessId } from '../../execution/types.ts'
import {
  type JobId,
  type LineId,
  type MachineName,
  type MachinePid,
  type MachineResources,
} from '../../execution/types.ts'
import type { SessionProcesses } from '../../execution/process/session.ts'
import { HOST } from '../../runtime/constants.ts'
import type { Runtime } from '../../runtime/base.ts'
import {
  captureBinding,
  restrictedMountsFor,
  type RuntimeContext,
  WorkspaceBinding,
} from '../../runtime/binding.ts'
import { PrefixResolver } from '../../runtime/resolver.ts'
import { WorkspaceRuntime } from '../../runtime/workspace.ts'
import { MachineTable } from '../../execution/machine/table.ts'
import type { MachineProcess } from '../../execution/machine/types.ts'
import type { Machine, MachineFinding } from '../../execution/machine/types.ts'
import type { MachineOwner } from '../../machine/types.ts'
import { SyncModeNotImplementedError } from '../../machine/sync/errors.ts'
import type { MachineChanges } from '../../machine/sync/upper.ts'
import {
  validateSyncMachine,
  validateSyncNarrowing,
  validateSyncPrefixes,
  validateSyncProfile,
} from '../../machine/sync/validation.ts'
import {
  programMachine,
  splitMachines,
  wholeLineRuntime,
  type MachineSpec,
} from '../../runtime/table.ts'
import type { CodeControl, CodeMode, CodeRuntime, DispatchFn } from '../../runtime/types.ts'
import { LanguageRuntime } from '../../runtime/language.ts'
import { CODE_MODE_RUNTIME, isCodeModeRuntime } from '../../runtime/mixin.ts'
import { ConnectionRegistry } from '../../auth/registry.ts'
import type { Connection } from '../../auth/types.ts'
import { SecretSource } from '../../secrets/config.ts'
import { SecretsError } from '../../secrets/errors.ts'
import { sourceFor } from '../../secrets/registry.ts'
import { resolveSources } from '../../secrets/sources.ts'
import type { ResolvedSource } from '../../secrets/types.ts'
import { Terminal } from '../../shell/console/terminal.ts'
import { BIN_PREFIX } from '../../shell/constants.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { HANGUP_EXIT_CODE, HANGUP_SIGNAL } from '../../execution/job/constants.ts'
import { type Job, type JobState, JobTable } from '../../execution/job/index.ts'
import { shellJoin } from '../../shell/join.ts'
import { literalTree } from '../../shell/literal.ts'
import { ParseScope } from '../../shell/parse/scope.ts'
import type { TSNodeLike } from '../../shell/types.ts'
import { makeVar, VarAttr } from '../../shell/variable.ts'
import type { FileEvent, JsonObject, JsonValue, PolicyDecision, Visibility } from '../../types.ts'
import {
  DEFAULT_READ_SPEC,
  DriftPolicy,
  MountMode,
  parseMountMode,
  PathSpec,
  type ReadSpec,
  underCeiling,
  WritePolicy,
} from '../../types.ts'
import { abortable, makeAbortError, SignalStop } from '../../utils/abort.ts'
import { asyncContextIsolatesTasks, callersOwn, serving } from '../../utils/async_context.ts'
import {
  type Clock,
  parseSystemTime,
  ShiftedClock,
  SystemClock,
  systemNow,
} from '../../utils/clock.ts'
import { pathVisible } from '../../utils/hidden.ts'
import { checkName, type IdSource, SystemIdSource } from '../../utils/ids.ts'
import { parseLimit } from '../../utils/size.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { normDir, parent } from '../../utils/path.ts'
import { rstripSlash } from '../../utils/slash.ts'
import type { VFS } from '../../vfs/base.ts'
import { BinViewVFS } from '../../vfs/bin/bin.ts'
import { HISTORY_PREFIX, HistoryViewVFS } from '../../vfs/history/history.ts'
import { MachineVFS } from '../../vfs/machine/machine.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { S3Config } from '../../vfs/s3/config.ts'
import type { OpKwargs, SessionView } from '../../view/types.ts'
import { runWithLineAbort } from '../abort.ts'
import {
  type ToolFunction,
  directStructured,
  compiledTools,
  functionVisible,
  visibleFunctions,
} from '../tools/functions.ts'
import { checkInterfaces, checkSourceName, sourceOf } from '../tools/registry.ts'
import type { ToolInput } from '../tools/input.ts'
import type { CLIInstall, ToolInstall } from '../tools/types.ts'
import { Dispatcher } from '../dispatcher/index.ts'
import { Documents } from '../documentation/documents.ts'
import { LineHandle } from '../../execution/line/handle.ts'
import { expandingAliases } from '../executor/builtins/alias/alias.ts'
import { recordStatus } from '../executor/statement.ts'
import { classifyBarePath } from '../expand/classify/path.ts'
import { resolveGlobs } from '../expand/globs.ts'
import { Files, withCaller, WorkspaceFiles } from '../files.ts'
import { lookup, program, programNote, programs } from '../lookup/lookup.ts'
import { lookupMachine } from '../lookup/machine/answers.ts'
import { Consumer } from '../lookup/types.ts'
import { WritePolicyError } from '../mount/errors.ts'
import type { MountEntry } from '../mount/mount.ts'
import { Namespace } from '../mount/namespace/namespace.ts'
import { checkReadCapability } from '../mount/read_policy.ts'
import { MountRegistry } from '../mount/registry.ts'
import { type CodeModeLimits, type SettingsUpdate, WorkspaceSettings } from '../code_mode/config.ts'
import { Mount } from '../mount/spec.ts'
import { checkWriteCapability, coerceWritePolicy } from '../mount/write_policy.ts'
import {
  explainedLine,
  explainRedirects,
  explainLine,
  JudgmentMode,
  holds,
  lineJudgments,
  offLineRefusal,
} from '../node/explain.ts'
import { decodeText } from '../../shell/bytes.ts'
import { DEFAULT_PROFILE, MAX_ENV } from '../session/constants.ts'
import { checkEnvFits } from '../session/budget.ts'
import { SessionManager } from '../session/manager.ts'
import { commandRules, compileProfile, resolveProfile, withInline } from '../session/resolve.ts'
import { type SessionState, varsFromEntries, varsFromEnv } from '../session/session.ts'
import { envSnapshot, sessionView } from '../session/state.ts'
import { BUILTIN_GRAMMARS, renormalized } from '../session/validate.ts'
import { ShellExecution } from '../shell_execution.ts'
import { readSnapshot, snapshot as writeSnapshot } from '../snapshot/api.ts'
import { indexConfigDump } from '../snapshot/config.ts'
import { DriftQueue, installFingerprints } from '../snapshot/drift.ts'
import { makeStagingDir, removeDir } from '../snapshot/fs.ts'
import {
  applyStateDict,
  buildMountArgs,
  checkFormatVersion,
  checkRestoredSync,
  type ToolOverrides,
  resolveToolOverrides,
  reusableTools,
  reusableMounts,
  toStateDict,
  withRebuiltMounts,
} from '../snapshot/state.ts'
import type { MountSnapshot, WorkspaceStateDict } from '../snapshot/types.ts'
import { QUIESCE_SECONDS } from '../snapshot/utils.ts'
import type { WorkspaceStateStore } from '../store/base.ts'
import { FileVersionTracker } from '../agent/file_version.ts'
import { INTERPRETERS } from '../agent/constants.ts'
import { ToolNotFoundError } from '../tools/errors.ts'
import { type ToolEntry, toolCatalog } from '../tools/catalog.ts'
import { MirageToolOperations } from '../agent/operations.ts'
import { CodeCells } from '../code_mode/execution.ts'
import { resolveControlStores } from './build.ts'
import { STAGED_LIMIT } from '../../cache/staged/constants.ts'
import type { StagedLanding } from '../../cache/staged/types.ts'
import { buildFileCache } from './cache.ts'
import { EventManager } from './events.ts'
import { type ExecuteEnv, executeLine } from './execute.ts'
import { Explainer } from './explainer.ts'
import { placementRefused } from './failure.ts'
import { fillEnv } from './fill.ts'
import { closeWorkspace } from './lifecycle.ts'
import { WorkspaceMeta } from './meta.ts'
import {
  bindMachineMounts,
  localMounts,
  normalizeMounts,
  prepareAddedMount,
  unmountPrefix,
} from './mounts.ts'
import { Router } from './routing.ts'
import { Runtimes } from './runtimes.ts'
import {
  type ExecuteOptions,
  type ExecuteResult,
  type MountSpec,
  type SessionExecuteOptions,
  type WorkspaceOptions,
} from './types.ts'
import { forkForCall } from './utils.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.workspace.workspace')

/** The grammar a command tree reads a line with. Mirrors Python's `_tree_grammar`. */
function treeGrammar(cli: CLI): Grammar {
  let { spec } = cli
  const { source } = cli
  if (source && 'operations' in source && spec.subcommands.length < source.operations.length) {
    // A hidden tree handles uploads and stdin. Policies also name the
    // operations that take JSON directly.
    const commands = new Map(spec.subcommands.map((child) => [child.name, child]))
    const init: CommandSpecInit = spec
    spec = new CommandSpec({
      ...init,
      subcommands: source.operations.map(
        (op) => commands.get(op.name) ?? new CommandSpec({ name: op.name }),
      ),
    })
  }
  return { spec, tree: true, passthrough: ownsArgv(cli) }
}

/** Let profiles name the original tools without installing a command. */
function addToolGrammar(
  grammars: Map<string, Grammar>,
  name: string,
  source: StructuredSource,
): void {
  const kind = 'tools' in source ? 'MCP server' : 'tool'
  if (grammars.has(name)) throw new Error(`${kind} name '${name}' is already in use`)
  const operations = 'tools' in source ? source.tools : source.operations
  const spec = new CommandSpec({
    name,
    subcommands: operations.map((tool) => new CommandSpec({ name: tool.name })),
  })
  grammars.set(name, { spec, tree: true, passthrough: false })
}

/** A workspace's secret source declarations and its seed variables. Mirrors Python's _declared_sources. */
function declaredSources(options: WorkspaceOptions) {
  // The env block, translated once: a literal entry becomes an
  // exported var, a managed one becomes a pointer the fill step
  // resolves at command time. Each managed entry's source is
  // resolved now, so a typo'd name (or a source nothing registered)
  // fails at construction, naming the known sources, rather than at
  // the first fetch.
  // The source table, kept as declarations: building one reads its
  // bootstrap pointers, which is I/O, and this constructor is sync.
  // `secretSources` builds them once, before the first fetch.
  // Checked here, so every caller-supplied route is covered at once:
  // an array arrives from an untyped REST override, and
  // `Object.entries` on one yields nothing, so the declarations
  // would silently vanish and every restored pointer would read as
  // an unknown source.
  // Read as `unknown` on purpose: the declared type says mapping,
  // and the value comes from an untyped REST override that can say
  // otherwise, which is exactly the case being caught.
  const declared: unknown = options.secrets
  if (
    declared !== undefined &&
    (typeof declared !== 'object' || declared === null || Array.isArray(declared))
  ) {
    throw new SecretsError('config `secrets` must be a mapping')
  }
  const sources: Record<string, SecretSource> = Object.fromEntries(
    Object.entries(options.secrets ?? {}).map(([name, block]) => [name, SecretSource.parse(block)]),
  )
  for (const block of Object.values(sources)) sourceFor(block.source)
  const seedVars = options.env !== undefined ? varsFromEntries(options.env) : undefined
  for (const seeded of Object.values(seedVars ?? {})) {
    if (seeded.managed !== undefined && !Object.hasOwn(sources, seeded.managed.source)) {
      sourceFor(seeded.managed.source)
    }
  }
  return [sources, seedVars] as const
}

export class Workspace {
  readonly #connections: ConnectionRegistry
  readonly io: IOConfig
  private readonly runtimeBinding: WorkspaceBinding
  readonly registry: MountRegistry
  private readonly networkSetting: NetworkSetting
  private readonly systemTimeSetting: string | null
  readonly sessionManager: SessionManager
  private readonly wsId: string
  private readonly stateStoreInternal: WorkspaceStateStore
  private readonly ownsStateStore: boolean
  private readonly sharedMounts = new Set<VFS>()
  private readonly meta: WorkspaceMeta
  private readonly indexConfig: IndexConfig | undefined
  private readonly readDefault: ReadSpec
  /** The write policy a mount added without one takes. */
  readonly writeDefault: WritePolicy
  readonly processTable: ProcessTable
  readonly jobTable: JobTable
  readonly lineTable: LineTable
  readonly cache: FileCacheMixin & VFS
  /** The clock this workspace reads time and waits on; a rebuild that shares its mounts runs on it too. */
  readonly clock: Clock
  private readonly ids: IdSource
  readonly namespace: Namespace
  private readonly dispatcher: Dispatcher
  readonly observer: Observer
  private readonly opLog = new OpLog()
  readonly vfs: WorkspaceFiles
  private readonly toolTables = new Map<string | null, MirageToolOperations>()
  private readonly reads = new Map<string, FileVersionTracker>()
  /** @internal */
  readonly codeCells = new CodeCells()
  private readonly shellExecutions = new Set<ShellExecution>()
  private readonly registrations = new Map<AbortController, Promise<unknown>>()
  private readonly toolListeners = new Set<() => void>()
  private closed = false
  readonly documents: Documents
  private readonly lineLock = new KeyLock()
  private readonly lineBudget = new YieldBudget()
  private readonly lineStops = new Map<
    AbortController,
    { sessionId: string | undefined; ended: Promise<void> }
  >()
  private admitting: Promise<void> = Promise.resolve()
  private captures: Promise<void> = Promise.resolve()
  private capturing = false
  private readonly admitted = new Set<AbortController>()
  private writes = 0
  private writesIdle: Promise<void> = Promise.resolve()
  private settleWrites: () => void = () => undefined
  private readonly closers: (() => Promise<void>)[] = []
  private closing: Promise<void> | null = null
  private metaWrite: Promise<void> | null = null
  private landingsFinished: Promise<void> | null = null
  private stateDropped = false
  // The machines the close that ran paused, by name (`pause`); null when it didn't pause.
  private machinesPaused: ReadonlySet<string> | null = null
  // The stores this workspace's state lives in, whether the state store
  // built them or the caller passed one in directly: delete clears these,
  // not only what the state store would hand out.
  private readonly planes: { clear(): Promise<void> }[]

  /**
   * Whether no new work should be accepted.
   *
   * True from the moment `close()` is called, not from the moment teardown
   * finishes. The two differ because `closed` is now set at the end so a
   * runtime can still replay its journal, and that window would otherwise let
   * a caller start a job after `killAll`, or add a mount after the close list
   * was taken. Internal dispatch and recursive execution stay open until
   * teardown finishes; their public entry points do not. A method keeps TypeScript
   * from treating a pre-await check as proof that the state is still open.
   */
  isShuttingDown(): boolean {
    return this.closing !== null || this.closed
  }
  private readonly eventManager: EventManager
  private readonly runtimeWorld: Runtimes
  /** The machines its programs run on, by name. */
  readonly machineTable: MachineTable
  // The machine that runs the programs nothing in Mirage resolves, where a
  // machine mount's new names land by default; null without machines.
  private readonly programMachine: string | null
  // Named for what it holds: the source declarations, never a secret.
  private readonly declaredSecretSources: Readonly<Record<string, SecretSource>>
  private keptView: {
    session: SessionState
    policies: Policies
    view: SessionView
    vfs: Files
  } | null = null
  private secretSourcesBuilt: Readonly<Record<string, ResolvedSource>> | null = null
  private readonly policyFunctions: Readonly<Record<string, (...args: never[]) => unknown>>
  private secretSourcesPending: Promise<Record<string, ResolvedSource>> | null = null
  private readonly router: Router
  private readonly scriptPolicy: ScriptPolicy
  // No prototype, so every name is an own entry: `__proto__` is stored
  // rather than reparenting the table, and `toString` resolves to nothing.
  private readonly profilesInternal = Object.create(null) as Record<string, SessionProfile>
  /** The workspace's `processes` block as stated, which each profile's overrides. */
  readonly workspaceProcesses: Partial<ProcessPermissions> | null
  private defaultProfileInternal: string | null = null
  // True when `/` is an anchor the workspace added or a restore mounted (see syntheticRoot).
  // The anchor is internal and is not forwarded into the Pyodide filesystem.
  private syntheticRootAnchor = false
  // Drift check state populated by Workspace.load. Empty during normal
  // runs; drained on the first dispatch/execute after load.
  protected readonly drift = new DriftQueue()

  // FUSE lives entirely in the node Workspace (FUSE needs the OS; the browser
  // can't mount), so the core Workspace carries no FUSE state.

  constructor(mounts: Record<string, MountSpec | string>, options: WorkspaceOptions = {}) {
    // A JavaScript caller is not held to the type, so a key outside it is
    // refused here rather than ignored.
    const known: Record<keyof WorkspaceOptions, true> = {
      io: true,
      mode: true,
      read: true,
      write: true,
      commandLimits: true,
      driftPolicy: true,
      sessionId: true,
      maxMemory: true,
      maxBodyBytes: true,
      maxEnv: true,
      network: true,
      systemTime: true,
      cache: true,
      index: true,
      clock: true,
      ids: true,
      observe: true,
      namespaceStore: true,
      sessionStore: true,
      workspaceId: true,
      daemonId: true,
      store: true,
      ownsStore: true,
      machines: true,
      routePolicy: true,
      profiles: true,
      profile: true,
      processes: true,
      ceilings: true,
      policies: true,
      onAsk: true,
      policyFunctions: true,
      tools: true,
      codeMode: true,
      codeModeLimits: true,
      env: true,
      secrets: true,
      connections: true,
    }
    for (const key of Object.keys(options)) {
      if (!Object.hasOwn(known, key)) throw new Error(`Workspace: unknown option \`${key}\``)
    }
    this.checkNetwork(options.network)
    // The workspace-level default a mount overrides, as `mode` is.
    this.#connections = new ConnectionRegistry(options.connections)
    this.io = new IOConfig(options.io)
    this.readDefault = options.read ?? DEFAULT_READ_SPEC
    this.writeDefault = coerceWritePolicy(options.write)
    const index = options.index === undefined ? undefined : normalizeIndexConfig(options.index)
    // Before the mounts: the write verdict asks whether the cache keeps anything.
    this.clock = options.clock ?? new SystemClock()
    this.ids = options.ids ?? new SystemIdSource(this.clock)
    // Minted before any mount, so a seeded source hands out the same draws in
    // the same order on both hosts.
    this.wsId = options.workspaceId ?? this.ids.uuid7()
    const sessionId = options.sessionId ?? this.ids.uuid7()
    // A line binds the system clock only once its process has started.
    this.processTable = new ProcessTable(
      this.wsId,
      this.hostMachine(),
      runAsProcess,
      () => {
        this.jobTable.processesChanged()
      },
      () => this.registry.systemClock?.now() ?? systemNow(),
      (record) => {
        this.observer.traceProcess(record)
        this.jobTable.processEnded()
      },
      (record) => {
        this.jobTable.store.note(record)
      },
    )
    this.cache = buildFileCache(options.cache, this.clock, this.wsId)
    // The machines come first: a workspace with machines mounts their own
    // /tmp and /dev/shm, and "@<machine>" names one's files.
    const [handles, entries] = splitMachines(options.machines)
    const normalized = normalizeMounts(
      localMounts(mounts, Object.keys(handles)),
      this.readDefault,
      index,
      {
        mode: options.mode ?? MountMode.READ,
        write: this.writeDefault,
        caching: this.cache.cacheLimit > 0,
      },
    )
    const synced = new Map(Object.entries(normalized.sync))
    validateSyncPrefixes(Object.keys(normalized.bare), synced)
    const declarations = [...synced.values()]
    for (const [name, handle] of Object.entries(handles)) {
      validateSyncMachine(name, handle.config.mountType, declarations)
    }
    const syncedRoots = [...synced.keys()]
    for (const [name, profile] of Object.entries(options.profiles ?? {})) {
      validateSyncProfile(name, profile, syncedRoots)
    }
    this.indexConfig = index
    this.registry = new MountRegistry(
      normalized.bare,
      options.mode ?? MountMode.READ,
      normalized.modes,
      this.readDefault,
      normalized.read,
      {
        ...(index !== undefined ? { index } : {}),
        refs: normalized.refs,
        sync: normalized.sync,
        indexes: normalized.indexes,
        defaultWrite: this.writeDefault,
        writes: normalized.write,
        workspaceId: this.wsId,
        indexRows: rowLimit(this.memoryLimit(options)),
      },
      this.io,
      this.clock,
      this.ids,
    )
    this.registry.checkNetwork = (setting) => {
      this.checkNetwork(setting)
    }
    this.registry.tools.machines = new Map(Object.entries(handles))
    this.registry.sessionProcesses = (session) => this.sessionProcesses(session)
    this.registry.fillEnv = (session, names) => this.fillTreeEnv(session, names)
    const stores = resolveControlStores(this.wsId, options)
    this.jobTable = new JobTable(
      stores.execution,
      this.processTable,
      null,
      this.clock,
      options.daemonId ?? null,
    )
    this.jobTable.started = (record) => {
      this.traceJob(record)
    }
    this.jobTable.ended = (record) => {
      this.traceJob(record)
    }
    this.jobTable.taken = () => this.endLost()
    this.lineTable = new LineTable(this.clock, (record) => {
      this.jobTable.store.note(record)
    })
    this.ownsStateStore = stores.owned
    this.stateStoreInternal = stores.stateStore
    const [sources, seedVars] = declaredSources(options)
    this.declaredSecretSources = sources
    this.sessionManager = new SessionManager(
      sessionId,
      stores.sessions,
      seedVars,
      this.clock,
      this.ids,
    )
    this.sessionManager.validateNarrowing = (id, profile) => {
      this.checkSyncNarrowing(id, profile)
    }
    this.meta = new WorkspaceMeta(
      this.wsId,
      this.stateStoreInternal,
      this.sessionManager,
      options.sessionId !== undefined,
      {
        owner: () => this.hostOwner(),
        ownerRuns: (owner) => this.ownerRuns(owner),
      },
    )
    this.eventManager = new EventManager(this.registry)
    const sandboxResolver = new PrefixResolver(
      () => this.sandboxVisibleMounts(),
      (directory) => this.namespace.sessionLinks().linkNamesUnder(directory),
    )
    // The permission profiles: one per name, and the one a session
    // gets when it names none. A profile is the whole document a
    // session runs under; only `processes` has a workspace-wide block,
    // which each profile's overrides field by field.
    this.workspaceProcesses = options.processes == null ? null : statedProcesses(options.processes)
    // The host's ceilings hold what the workspace sets, a lifted bound
    // included: a session's processes.max as a process starts, max_memory
    // and max_env below, a line's time limit as the line starts.
    this.registry.ceilings = options.ceilings ?? {}
    this.processTable.ceiling = this.registry.ceilings.maxProcesses ?? null
    // Mounts keys wait for the built-in mounts (`mountViews`): checked once
    // every mount is in place, below.
    for (const [name, profile] of Object.entries(options.profiles ?? {})) {
      this.takeProfile(name, profile, false)
    }
    // Admission policies, consulted in registration order after the
    // built-ins the registry seeds: the document's command tiers
    // (PermissionsPolicy, reading each session's compiled layers from
    // the manager by the id the entry point puts in the context), the
    // profile's policy (ScriptPolicy, calling its method per command through
    // the same manager), then Policy instances, then anything added later
    // through ws.policies.add(). The route policy (routePolicy option)
    // answers preExecute ahead of them all, through the same program
    // runner as the profile's policy.
    this.registry.policies.add(new PermissionsPolicy(this.sessionManager))
    this.policyFunctions = { ...options.policyFunctions }
    const settings = new WorkspaceSettings(options.codeMode, options.codeModeLimits)
    this.registry.codeMode = settings.codeMode
    this.registry.codeModeLimits = settings.codeModeLimits
    this.scriptPolicy = new ScriptPolicy(
      this.sessionManager,
      // The entry points the runtime world attaches, so a profile policy reads
      // the mounts an agent's program would, and through the same gate,
      // with its ops stamped as its own for its `preVfs` to recognize. Its
      // program runs only while a policy decides, so each op says so on its
      // own caller: its reads run, its writes are refused.
      {
        dispatch: (issuer) =>
          this.programDispatch(issuer, this.dispatcher, {
            explaining: DryRun.DECIDING,
            versionReads: false,
          }),
        resolver: sandboxResolver,
      },
      {
        externalLookup: this.policyFunctions,
        secretSources: () => this.secretSources(),
      },
    )
    this.registry.policies.add(this.scriptPolicy)
    for (const entry of options.policies ?? []) this.registry.policies.add(entry)
    // The decisions an Ask is taken to (design 3.9): grants live on
    // the sessions, the host answers through `onAsk` (or just records
    // the question when none is wired) and reads `ws.decisions`.
    this.registry.policies.decisions = new Decisions(this.sessionManager, options.onAsk ?? null)
    this.registry.policies.views = (sessionId, given) => this.policyViews(sessionId, given)
    // Installed CLIs, fully separate from mounts: a spec name resolves
    // against the named registry and every entry installs through the
    // same fail-loud path as registerCli.
    this.registry.tools.installEntries(options.tools ?? {})
    // What the agent sees as now starts at system_time and ticks with the
    // workspace clock; credentials, ids and timeouts stay on that clock.
    this.systemTimeSetting = options.systemTime ?? null
    this.registry.systemClock =
      this.systemTimeSetting === null
        ? null
        : ShiftedClock.starting(this.clock, parseSystemTime(this.systemTimeSetting))
    this.observer = new Observer(
      stores.observe,
      this.registry.recordClock,
      this.wsId,
      this.processTable.machine.name,
      () => this.processTable.records(),
      (machine) => this.machineTable.instance(machine),
    )
    this.registry.observer = this.observer
    this.planes = [stores.namespace, stores.observe, stores.sessions]
    this.mountViews()
    this.registry.attachFileCache(this.cache)
    if (options.cache !== undefined)
      this.registry.stagedRoom.limit = parseLimit(
        normalizeCacheConfig(options.cache).stagedLimit ?? STAGED_LIMIT,
        'staged_limit',
      )
    this.namespace = new Namespace(this.registry, (p) => this.resolveInternal(p), stores.namespace)
    this.dispatcher = new Dispatcher(
      this.namespace,
      this.cache,
      this.registry.policies,
      this.drift,
      (write) => this.admitWrite(write),
      this.registry.decisions,
    )
    this.registry.setReconciler(this.dispatcher.reconciler)
    this.registry.setDispatch(
      this.dispatcher.dispatch,
      (owner) => this.dispatcher.forSession(owner).dispatch,
    )
    this.registry.setWriteOut(this.dispatcher.writeOut)
    this.dispatcher.setLandings(this.meta)
    // The file cache is a hidden store (attached above), never a mount. Arg-less
    // commands and root listing resolve against a neutral root anchor: reuse the
    // user's `/` mount if they gave one, else add a plain empty RAM mount at `/`.
    // A synthetic anchor is internal to Mirage and must NOT be forwarded to Pyodide,
    // whose own `/` filesystem (holding the Python stdlib) would be hijacked.
    if (this.registry.rootMount === null) {
      // Pinned bounded, not inherited. This anchor is synthesized after
      // normalizeMounts has run, so it never meets the capability verdict
      // -- and RAM does not cache reads, so a workspace-level `fresh`
      // would stamp on it exactly the combination the verdict refuses. It
      // is snapshotted like any other mount, so that stray policy came
      // back as a refusal on restore.
      this.registry.anchorRoot(
        this.registry.mount('/', new RAMVFS(), options.mode ?? MountMode.READ, DEFAULT_READ_SPEC, {
          write: WritePolicy.UNCONDITIONAL,
        }),
      )
      this.syntheticRootAnchor = true
    }
    for (const [name, doc] of Object.entries(this.profiles)) {
      this.checkProfileMounts(`profile ${name}`, doc)
    }
    this.useDefaultProfile(options.profile ?? null)
    this.applyLimits(options)
    // Every connection a line or an op opens must clear the workspace's
    // network setting and the process's ceiling.
    this.networkSetting = options.network ?? true
    this.registry.network = networkRule(this.networkSetting)
    for (const [prefix, limits] of Object.entries(normalized.commandLimits)) {
      const mount = this.registry.mountForPrefix(prefix)
      for (const [name, limit] of Object.entries(limits)) mount.commandLimits.set(name, limit)
    }
    for (const mount of this.registry.allMounts()) this.registry.settleWalkLimit(mount)
    // The facade delegates every op to the dispatcher, so FUSE and
    // programmatic ws.vfs walk the same pipeline as a shell command and
    // the policy gates fire exactly once, at that entry point. It keeps the
    // op log, which is its own; the sink is only the observer's copy.
    // It runs as the default session, as a bare `shell` does, so the
    // default profile confines it too.
    this.vfs = new WorkspaceFiles(
      (op, path, args, kwargs, report, caller) => {
        if (this.isShuttingDown()) throw new Error('Workspace is closed')
        return this.dispatcher.dispatch(op, path, args, kwargs, report, caller)
      },
      this.namespace.readers((sessionId) => this.facadeVisibility(sessionId)),
      (rec, sessionId) => serving(() => this.observer.logOp(rec, sessionId)),
      {
        clock: this.registry.recordClock,
        records: this.opLog,
        admitWrite: (write) => this.admitWrite(write),
        openStage: () => this.registry.openStage(),
        writeOut: (stage, caller) => this.registry.writeOut(stage, caller),
        bind: (sessionId, run) => this.bindSession(sessionId, run),
        // A facade that bound its own session dispatches as that owner,
        // so on the fallback storage a newer binding cannot judge its op.
        dispatchAs: (owner) => {
          const bound = this.dispatcher.forSession(owner)
          return (op, path, args, kwargs, report, caller) => {
            if (this.isShuttingDown()) throw new Error('Workspace is closed')
            return bound.dispatch(op, path, args, kwargs, report, caller)
          }
        },
      },
    )
    this.documents = new Documents(
      this.registry,
      this.vfs,
      this.sessionManager,
      (sessionId) => this.facadeSession(sessionId) ?? this.callSession(),
      (name) => this.compile(this.baseProfile(name), name),
      () => this.ensureSessionsLoaded(),
      (path) => this.unmount(path),
      (path) => this.namespace.sessionLinks().followParent(path),
    )
    const checkMachineSync = () => {
      this.checkMachineSync()
    }
    this.runtimeBinding = new WorkspaceBinding(
      this.programDispatch(),
      sandboxResolver,
      () => this.runtimeContext(),
      this.vfs,
      (sessionId) => this.getSession(sessionId),
      () => this.sandboxMounts(),
      null,
      this.processTable,
      this.registry.changes,
      (machine) => this.localPrefixes(machine),
      (sessionId) => this.watched(sessionId),
      checkMachineSync,
      (prefix) => this.machineChanges(prefix),
    )
    this.machineTable = new MachineTable(
      handles,
      (groups) => this.scanHost(groups),
      (target, signum) => this.signalHost(target, signum),
      (target, seenAt, signum) => this.stopHostRun(target, seenAt, signum),
      (machine, cpu) => this.hostResources(machine, cpu),
      this.processTable.machine,
      checkMachineSync,
    )
    this.wireMachines()
    this.programMachine = programMachine(entries, handles)
    bindMachineMounts(this.registry.allMounts(), this.machineTable, this.programMachine)
    if (options.routePolicy !== undefined) {
      this.registry.policies.place(new RoutePolicy(options.routePolicy, this.scriptPolicy))
    }
    this.runtimeWorld = new Runtimes({
      registry: this.registry,
      entries,
      binding: this.runtimeBinding,
      machines: this.machineTable,
    })
    this.closers.push(() => this.runtimeWorld.close())
    this.machineTable.bindMemory(this.meta)
    // A delete removes the machines Mirage started; a close or pause pauses them.
    this.closers.push(() => this.machineTable.close(this.machinesPaused, this.stateDropped))
    this.closers.push(() => this.registry.tools.close())
    this.router = new Router(this.registry, this.runtimeWorld, this.namespace)
    this.registry.bindClocks()
    this.treesChanged()
    for (const mount of this.registry.allMounts())
      mount.treesChanged = () => {
        this.treesChanged()
      }
    this.sessionManager.rulesRead = (rules) => this.readBack(rules)
    this.machineTable.holdHandles()
  }

  /**
   * Name the profile a session gets when it names none, and shape the
   * workspace's own session by it: that session is one created without a
   * name, so `profiles.default` reaches it too (design 3.4), and the
   * primary agent is not the one agent the document cannot reach. Throws
   * PolicyError when the table has no profile of that name. Mirrors
   * Python's `_use_default_profile`.
   */
  private useDefaultProfile(profile: string | null): void {
    if (profile !== null && !(profile in this.profiles)) {
      throw new PolicyError(`unknown profile ${JSON.stringify(profile)}`)
    }
    this.defaultProfileInternal = profile
    const defaultBase = this.baseProfile(null)
    this.sessionManager.defaultProfile =
      defaultBase === null && this.workspaceProcesses === null
        ? null
        : this.compile(defaultBase, null)
  }

  /**
   * Take a recorded profile table as the workspace held it. A key the
   * table puts on a folder stays: the mount it named may have been
   * unmounted since, leaving the folder inside another mount, and a
   * session taking that profile is refused then, not the restore. A
   * default the caller picks (`picked`) is such a session taking it, so it
   * is held against the mounts as `createSession` holds it. Mirrors
   * Python's `_adopt_profiles`.
   */
  private adoptProfiles(
    profiles: Readonly<Record<string, SessionProfile>>,
    profile: string | null,
    picked: boolean,
  ): void {
    for (const [name, doc] of Object.entries(profiles)) {
      this.takeProfile(name, doc, false)
    }
    const chosen = profile === null ? undefined : this.profilesInternal[profile]
    if (picked && profile !== null && chosen !== undefined) {
      this.checkProfileMounts(`profile ${profile}`, chosen)
    }
    this.useDefaultProfile(profile)
    checkEnvFits(this.sessionManager.get(this.sessionManager.defaultId), this.registry.maxEnv)
  }

  /**
   * Refuse a document whose `mounts` key is a folder inside one of the
   * mounts there are now rather than a mount. `label` is what the error
   * names: `profile <name>`, or `session <id>` for an inline document.
   * Mirrors Python's `_check_profile_mounts`.
   */
  private checkProfileMounts(label: string, doc: SessionProfile | null): void {
    if (doc === null) return
    const key = folderMountKey(
      doc,
      this.registry.allMounts().map((entry) => entry.prefix),
    )
    if (key !== null) throw new PolicyError(`${label}: mounts key ${key} is not a mount`)
  }

  /**
   * What a refusal of the profile a session takes names: the profile by
   * its name, or the session for a document passed whole. Mirrors
   * Python's `_profile_label`.
   */
  private profileLabel(profile: string | SessionProfile | null, sessionId: string): string {
    const name = this.profileName(profile)
    return name ? `profile ${name}` : `session ${sessionId}`
  }

  private checkSyncNarrowing(sessionId: string, compiled: CompiledProfile): void {
    validateSyncNarrowing(
      `session '${sessionId}'`,
      compiled,
      this.registry
        .allMounts()
        .flatMap(({ prefix, sync }) => (sync === null ? [] : [rstripSlash(prefix) || '/'])),
    )
  }

  /** The workspace's max_memory in bytes under the host's ceiling; null for no cap. */
  private memoryLimit(options: WorkspaceOptions): number | null {
    const maxMemory = options.maxMemory === undefined ? MAX_MEMORY : options.maxMemory
    return underCeiling(
      maxMemory === null ? null : parseLimit(maxMemory, 'max_memory'),
      options.ceilings?.maxMemory,
    )
  }

  /** Set the workspace's bounds on its registry. */
  private applyLimits(options: WorkspaceOptions): void {
    checkCommandLimits(options.commandLimits ?? {}, 'workspace', true)
    this.registry.commandLimits = { ...options.commandLimits }
    // What the RAM mounts store and what a command builds share the
    // workspace's max_memory; null runs uncapped.
    this.registry.bodyLimit =
      options.maxBodyBytes == null
        ? MAX_BODY_BYTES
        : parseLimit(options.maxBodyBytes, 'max_body_bytes')
    const memory = this.memoryLimit(options)
    this.registry.memory =
      memory === null ? null : new MemoryBudget(memory, () => this.registry.heldInMemory())
    const maxEnv = options.maxEnv === undefined ? MAX_ENV : options.maxEnv
    this.registry.maxEnv = underCeiling(
      maxEnv === null ? null : parseLimit(maxEnv, 'max_env'),
      this.registry.ceilings.maxEnv,
    )
    // Every session starts within max_env, this one with the workspace's
    // env and its profile's.
    this.sessionManager.maxEnv = this.registry.maxEnv
    checkEnvFits(this.sessionManager.get(this.sessionManager.defaultId), this.registry.maxEnv)
  }

  /** Tell the observer a job started or ended, with its process's record. */
  private traceJob(record: Job): void {
    const process = this.processTable.records().find((p) => p.id.pid === record.pid) ?? null
    this.observer.traceJob(record, process)
  }

  /** End what the daemon before this one left running, as its jobs ended: hung up. */
  private async endLost(): Promise<void> {
    const now = this.clock.now()
    const hangup = HANGUP_EXIT_CODE - 128
    const store = this.jobTable.store
    // Read the store first: a process or line started, or ended, while it
    // answers is this workspace's own by the time it is checked, and keeps
    // the record it wrote.
    const records = await store.findProcesses()
    const own = new Set(this.processTable.records().map((record) => record.id.pid))
    for (const record of records) {
      if (record.endedAt === null && !own.has(record.id.pid)) {
        store.note({
          ...record,
          state: 'exited',
          endedAt: now,
          exit: HANGUP_EXIT_CODE,
          signal: hangup,
        })
      }
    }
    const lines = await store.findLines()
    const read = new Set(this.lineTable.lines().map((line) => line.id.value))
    for (const line of lines) {
      if (line.endedAt === null && !read.has(line.id.value)) {
        store.note({
          ...line,
          state: 'exited',
          endedAt: now,
          exit: HANGUP_EXIT_CODE,
          signal: hangup,
        })
      }
    }
  }

  /**
   * What a policy method sees of its session.
   *
   * What every method sees of its session: the one its context was built
   * from when given (a line explain walks, a call's cwd and env), else
   * the one the call is made under when the method's is it, else the
   * session the id names, the default for none; nothing for an id this
   * workspace holds no session for. Its caller is a copy of that session's
   * id and working directory, so nothing a method does to it reaches the
   * session. The view holds no state of its own, so the last session's is
   * kept.
   */
  private policyViews(sessionId: string, given?: SessionState | null) {
    let session =
      given ??
      (asyncContextIsolatesTasks ? getCurrentSessionUnlessForeign(this.sessionManager) : null)
    if (session === null || (sessionId !== '' && session.sessionId !== sessionId)) {
      const wanted = sessionId === '' ? this.sessionManager.defaultId : sessionId
      session = this.sessionManager.has(wanted) ? this.sessionManager.get(wanted) : null
    }
    if (session === null) return null
    if (
      this.keptView?.session !== session ||
      this.keptView.policies !== this.policies ||
      this.keptView.vfs.sessionId !== session.sessionId
    )
      this.keptView = {
        session,
        policies: this.policies,
        view: Object.freeze(sessionView(session, undefined, true)),
        // A method decides: its files say so on each op's own caller, so its
        // reads run and its writes are refused wherever it runs.
        vfs: withCaller(this.vfs.forSession(session.sessionId), {
          explaining: DryRun.DECIDING,
        }),
      }
    const { view, vfs } = this.keptView
    return { session: view, vfs, caller: policyCaller(session, this.policies.account) }
  }

  /** Mount the views the workspace itself serves. */
  private mountViews(): void {
    // Explicit at the construction site: the history view does not cache
    // reads, so its policy can only ever be bounded.
    this.registry.mount(
      HISTORY_PREFIX,
      new HistoryViewVFS(this.observer),
      MountMode.READ,
      DEFAULT_READ_SPEC,
      { write: WritePolicy.UNCONDITIONAL },
    )
    // One file per program, where PATH finds it: the same lookup which,
    // type and command -v answer from. A program a machine runs is the file
    // the mount beneath shows, the machine's own where its disk lies under
    // the view.
    this.registry.mount(
      BIN_PREFIX,
      new BinViewVFS(
        () => programs(this.callSession(), this.registry),
        (name) => programNote(name, this.callSession(), this.registry),
        (name) => this.binLeaves(name),
        (virtual) => this.binBeneath(virtual),
      ),
      MountMode.READ,
      DEFAULT_READ_SPEC,
      { write: WritePolicy.UNCONDITIONAL },
    )
  }

  /** Send what the job and process tables do to a machine through the machine table. */
  private wireMachines(): void {
    this.jobTable.runStopper = (record, signum) =>
      this.machineTable.stop(this.processTable, record, signum)
    this.processTable.scanner = (machine) =>
      this.machineTable.scan(this.processTable, this.workspaceId, machine)
    this.processTable.sender = (handle, signum) =>
      this.machineTable.send(this.processTable, handle, signum)
    this.processTable.machineNames = () => [
      ...this.machineTable.handles().map((h) => h.machine.toString()),
      ...this.hostEntries().map((machine) => machine.toString()),
    ]
    this.processTable.machineResources = (machine, cpu) => this.machineTable.resources(machine, cpu)
    this.processTable.machineInstance = (machine) => this.machineTable.instance(machine)
  }

  /**
   * The prefixes reserved for local replicas or held by the machine at the same path.
   *
   * @param machine the machine's name under `machines:`.
   */
  private localPrefixes(machine: string): string[] {
    return this.registry
      .allMounts()
      .filter(
        (entry) =>
          entry.sync?.mode === 'lifecycle' ||
          entry.sync?.mode === 'command' ||
          (entry.vfs instanceof MachineVFS && entry.vfs.showsOwn(machine, entry.prefix)),
      )
      .map((entry) => entry.prefix)
  }

  /**
   * The paths machines changed under the `sync: never` mount at `prefix`;
   * null for any other mount. Mirrors Python's `_machine_changes`.
   */
  machineChanges(prefix: string): MachineChanges | null {
    const want = rstripSlash(prefix)
    const entry = this.registry.allMounts().find((e) => rstripSlash(e.prefix) === want)
    return entry?.machineChanges ?? null
  }

  private checkMachineSync(): void {
    for (const entry of this.registry.allMounts()) {
      if (entry.sync !== null && entry.sync.mode !== 'never') {
        throw new SyncModeNotImplementedError(entry.sync.mode, rstripSlash(entry.prefix) || '/')
      }
    }
  }

  /**
   * Whether a policy judges `sessionId`'s file calls (`preVfs` or
   * `postVfs`), so a machine keeps none of them. Mirrors Python's
   * `_watched`.
   *
   * @param sessionId the session a machine is served as.
   */
  private async watched(sessionId: string): Promise<boolean> {
    const policies = this.registry.policies
    return (
      (await policies.wantsFor('preVfs', sessionId)) ||
      (await policies.wantsFor('postVfs', sessionId))
    )
  }

  /**
   * Mount prefixes the sandboxed runtimes (python3 and node/js) may be told
   * of: the mounts the embedder actually made.
   *
   * Two are withheld, and neither is withheld for being `/`. An explicit
   * root mount is forwarded like any other prefix, and a runtime that
   * cannot serve it refuses on its own (Pyodide does, because Emscripten
   * already owns `/`). What is withheld is the history and program views,
   * which are shell surfaces rather than places to put files (a runtime
   * has its own `/usr/bin`), and the synthetic root anchor, which nobody
   * mounted: the workspace adds it so arg-less commands and root listing
   * have somewhere to resolve, so announcing it as a mount would make
   * every runtime report a claim on a VFS the embedder never asked for.
   */
  private sandboxMounts(): string[] {
    const prefixes: string[] = []
    for (const m of this.registry.allMounts()) {
      if (m.prefix === HISTORY_PREFIX || m.prefix === HISTORY_PREFIX + '/') continue
      if (m.prefix === BIN_PREFIX + '/') continue
      if (this.syntheticRootAnchor && m.prefix === '/') continue
      prefixes.push(m.prefix)
    }
    return prefixes
  }

  /**
   * Those of `sandboxMounts` the bound session sees: a runtime that builds
   * its own tree from this list (Pyodide) would otherwise show a hidden
   * mount's name.
   */
  private sandboxVisibleMounts(): string[] {
    const vis = sessionVisibility()
    return this.sandboxMounts().filter((prefix) => pathVisible(vis, rstripSlash(prefix) || '/'))
  }

  /**
   * The runtime each machine runs, first capturer first, each named for its
   * machine. Mirage's own command engine is no machine, so it is not among
   * them.
   */
  engines(): readonly Runtime[] {
    return this.runtimeWorld.entries.filter((entry) => !(entry instanceof WorkspaceRuntime))
  }

  /**
   * Stop a host program a lapsed workspace left on this host, answering
   * whether it is stopped or gone. A host whose processes this package
   * cannot reach (a browser) reaches none; Node's workspace does.
   */
  protected stopHostRun(
    _machinePid: MachinePid,
    _seenAt: number | null,
    _signum: number,
  ): Promise<boolean> {
    return Promise.resolve(false)
  }

  /**
   * What the host holds now. A host this package cannot read (a browser)
   * says nothing; Node's workspace does.
   */
  protected hostResources(_machine: string, _cpu: boolean): Promise<MachineResources> {
    return Promise.reject(new Error('this host says nothing of its resources'))
  }

  /**
   * Every process of the host programs' process groups, each tagged as the
   * Mirage process whose program leads it. A host whose processes this
   * package cannot see (a browser) shows none; Node's workspace does.
   */
  protected scanHost(
    _groups: ReadonlyMap<number, readonly [string, number]>,
  ): Promise<MachineProcess[]> {
    return Promise.resolve([])
  }

  /**
   * This process, as the owner of a machine start it keeps. A host whose
   * processes this package cannot name (a browser, a Worker) gives no host,
   * so a start it keeps is held for `MACHINE_START_HOLD_SECONDS`; Node's
   * workspace names its pid.
   */
  protected hostOwner(): Promise<MachineOwner> {
    return Promise.resolve({ host: '', pid: 0, started: 0 })
  }

  /**
   * Whether the owner of a machine start still runs; null when this host
   * cannot tell, as a host this package cannot see the processes of never
   * can. Node's workspace reads its `ps`.
   */
  protected ownerRuns(_owner: MachineOwner): Promise<boolean | null> {
    return Promise.resolve(null)
  }

  /**
   * Send a signal to a host process as `kill` sent it, answering whether it
   * ran. A host whose processes this package cannot reach (a browser)
   * reaches none; Node's workspace does.
   */
  protected signalHost(_target: MachinePid, _signum: number): Promise<boolean> {
    return Promise.resolve(false)
  }

  /**
   * The machine this workspace runs on, where its builtins and the programs
   * it runs here run. Core cannot name its host; Node's and the browser's
   * workspaces do.
   */
  protected hostMachine(): MachineName {
    return LOCAL_MACHINE
  }

  /**
   * Refuse a `network` setting this host could not hold its requests to.
   * Core takes any; a host that sends a request by its host name alone never
   * sees the address it reaches, so it refuses to deny one.
   */
  protected checkNetwork(_setting: NetworkSetting | null | undefined): void {
    // A host that judges each connection's address holds every setting.
  }

  /** Add a machine to the workspace's ordered set; `Runtimes.add` places it. */
  addMachine(name: string, spec: MachineSpec): Runtime {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const runtime = this.runtimeWorld.add(name, spec)
    this.toolsChanged()
    return runtime
  }

  /** Remove a machine, closing its runtime once its runs finish; `workspace` is permanent. */
  async removeMachine(name: string): Promise<void> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    await this.runtimeWorld.remove(name, () => {
      this.toolsChanged()
    })
  }

  /** Host support for loading local tool files and module references. */
  protected toolHost(): ConfigHost | undefined {
    return undefined
  }

  /** Track changes to tools, mounts, machines and profiles, plus closure. */
  onToolsChanged(callback: () => void): () => void {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    this.toolListeners.add(callback)
    return () => {
      this.toolListeners.delete(callback)
    }
  }

  private toolsChanged(): void {
    for (const callback of [...this.toolListeners]) {
      try {
        callback()
      } catch {
        logger.debug?.('tool change listener failed')
      }
    }
  }

  /** Register named Tool declarations for existing and future sessions. */
  async addTools(
    tools: ToolInput,
    options: {
      secrets?: Readonly<Record<string, SecretSource>>
      connections?: Readonly<Record<string, Connection>>
    } = {},
  ): Promise<void> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const entries = await this.registering((signal) =>
      buildToolEntries(
        tools,
        this.registry.tools.machines,
        { ...this.declaredSources, ...options.secrets },
        this.network,
        this.toolHost(),
        this.#connections.forRegistration(options.connections),
        signal,
        (name, server) => this.admitServer(name, server),
      ),
    )
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    await this.registry.tools.extend(entries, () => {
      this.treesChanged()
    })
    this.toolsChanged()
  }

  /**
   * Refuse an MCP server whose command line the default session's policy
   * would not run as typed (`explain`), before it starts: the server is a
   * program on a machine like any the agent types, judged by the config it
   * starts with. The line is read as a new shell started from the default
   * session reads it, from the server's `cwd` or else the session's, as a
   * typed line runs, with none of the session's functions, since the machine
   * runs the program itself. An ask refuses like a deny, approved or not, as
   * at every entry point that cannot ask. A server reached by URL starts
   * nothing and passes. `name` is what the refusal names (`tools.<key>` or
   * the server's name). Mirrors Python's `Workspace._admit_server`.
   *
   * @throws PolicyDenied a policy refuses the line or asks about it.
   */
  private async admitServer(name: string, server: MCPConfig): Promise<void> {
    if (typeof server.command !== 'string') return
    await this.ensureSessionsLoaded()
    const shell = this.getSession(this.defaultSessionId).newShell()
    shell.functions = {}
    if (typeof server.cwd === 'string') shell.cwd = server.cwd
    const explained = await this.dryRun(shellJoin([server.command, ...(server.args ?? [])]), shell)
    if (explained.outcome === Outcome.ALLOW) return
    const decision: PolicyDecision =
      explained.decision === null || explained.decision.kind === 'pending'
        ? { kind: 'deny', reason: explained.reason, policy: '', askId: null }
        : explained.decision
    throw new PolicyDenied(`${name}: ${describeDecision(decision)}`, '', decision)
  }

  /**
   * Run a registration's discovery with a signal the workspace's close aborts
   * and waits out, so no listing reaches a machine once the machines close; a
   * caller the close cut off gets `Workspace is closed`. Mirrors Python's
   * `Workspace._registering`.
   */
  private async registering<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const controller = new AbortController()
    const running = work(controller.signal)
    this.registrations.set(controller, running)
    try {
      return await running
    } catch (error) {
      if (controller.signal.aborted) throw new Error('Workspace is closed')
      throw error
    } finally {
      this.registrations.delete(controller)
    }
  }

  /** Remove a source by its tools key, including every exposed interface. */
  async removeTool(name: string): Promise<void> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const install = this.registry.tools.bySource(name)
    if (!install) throw new ToolNotFoundError(`tool '${name}' is not installed`)
    await this.unregisterCli(install.name)
  }

  /**
   * Install a CLI under a head word, fully separate from mounts. The
   * name is the dispatch key (two installs of one spec under different
   * names are two accounts); config validates through the spec's
   * configModel, fail loud at install time. `options.codeMode` defaults
   * to false for machine programs and true for other CLIs.
   * Set `options.mcp` to true to expose its operations as individual MCP tools.
   * Set `options.shell` to false to hide the command in the virtual shell.
   */
  registerCli(
    name: string,
    spec: CLI,
    config: Record<string, unknown> | null = null,
    options: { codeMode?: boolean; mcp?: boolean; shell?: boolean } = {},
  ): CLIInstall {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const grammars = new Map(this.grammars())
    grammars.set(name, treeGrammar(spec))
    this.checkTrees(grammars)
    const install = this.registry.tools.install(name, spec, config, options)
    this.restateTrees(grammars)
    this.toolsChanged()
    return install
  }

  /** Connect an MCP server, optionally installing a virtual command.
   * The connection uses the server name unless given a shell alias.
   */
  async registerMcp(
    name: string,
    config: Record<string, unknown>,
    options: { cli?: string; codeMode?: boolean; mcp?: boolean } = {},
  ): Promise<ToolInstall> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const { cli, codeMode = true, mcp = true } = options
    checkSourceName(name)
    checkInterfaces(name, cli !== undefined, codeMode, mcp)
    if (cli === undefined) this.registry.tools.checkName(name, 'MCP server')
    const validated = parseMCPConfig(config)
    await this.admitServer(name, validated)
    const source = await this.registering((signal) =>
      runWithNetwork(this.registry.network, () =>
        mcpSource(validated, this.registry.tools.machineFor(validated), signal),
      ),
    )
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    await this.registry.tools.extend(
      {
        [name]: {
          spec: source,
          config,
          interfaces: { shell: cli !== undefined, alias: cli ?? name, codeMode, mcp },
        },
      },
      () => {
        this.treesChanged()
      },
    )
    this.toolsChanged()
    const install = this.registry.tools.bySource(name)
    if (!install) throw new Error('Tool unavailable')
    return install
  }

  /** Disconnect an MCP server by its original source name. */
  async unregisterMcp(name: string): Promise<void> {
    const install = this.registry.tools.bySource(name)
    const source = install && sourceOf(install)
    if (!install || !source || !('tools' in source))
      throw new Error(`MCP server '${name}' is not registered`)
    await this.unregisterCli(install.name)
  }

  /** Remove an installed CLI and close its client; its head word stops
   * resolving (127). */
  async unregisterCli(name: string): Promise<void> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    await this.registry.tools.uninstall(name, () => {
      this.toolsChanged()
    })
  }

  /** Snapshot of the installed CLIs keyed by head word. */
  clis(): Map<string, CLIInstall> {
    return this.registry.tools.items()
  }

  /**
   * What the hidden recorder holds, oldest first: a `command` entry when a
   * command a line reads starts and a `result` entry when it ends, naming
   * it as its `parent`, and with `vfs` a `vfs` entry for every call it made
   * to a mount. `sessionId` keeps one session's entries, `since`
   * those at or after an epoch millisecond, `last` the newest that many,
   * never more than HISTFILESIZE. Mirrors Python's `Workspace.history`.
   */
  async history(
    options: { sessionId?: string; since?: number; last?: number; vfs?: boolean } = {},
  ): Promise<JsonObject[]> {
    const { sessionId, since, last, vfs = false } = options
    const kinds = new Set<unknown>([EVENT_COMMAND, EVENT_RESULT, ...(vfs ? [EVENT_VFS] : [])])
    const picked = (await this.observer.events(sessionId)).filter(
      (e) =>
        kinds.has(e.type) &&
        (since === undefined || (typeof e.timestamp === 'number' ? e.timestamp : 0) >= since),
    )
    const keep = last === undefined ? HISTFILESIZE : Math.min(last, HISTFILESIZE)
    return picked.slice(Math.max(0, picked.length - keep))
  }

  /**
   * Whether the `/usr/bin` view leaves `name` to the mount beneath it: a
   * program a machine runs, or a name none of Mirage's layers runs as a
   * program.
   *
   * @param name a name under the view.
   */
  private binLeaves(name: string): boolean {
    const session = this.callSession()
    return (
      lookupMachine(name, session, this.registry, undefined, true) !== null ||
      program(name, session, this.registry) === null
    )
  }

  /**
   * The mount beneath the `/usr/bin` view and the path in it, for a virtual
   * path under the view; null when nothing lies there.
   *
   * @param virtual an absolute virtual path under the view.
   * @throws DirtyOnMachineError a machine changed the path under a
   *   `sync: never` mount beneath.
   */
  private binBeneath(virtual: string): readonly [VFS, PathSpec] | null {
    const view = this.registry.tryMountForPrefix(BIN_PREFIX)
    const entry = view === null ? null : this.registry.mountBeneath(view, virtual)
    if (entry === null) return null
    entry.machineChanges?.check(virtual)
    return [
      entry.vfs,
      new PathSpec({
        virtual,
        directory: parent(virtual),
        vfsPath: mountKey(virtual, entry.prefix),
      }),
    ]
  }

  /** The session an op runs under: the bound one, else the default. */
  private callSession(): SessionState {
    return (
      getCurrentSessionFor(this.sessionManager) ??
      this.sessionManager.get(this.sessionManager.defaultId)
    )
  }

  /** Capture local adapter calls under this workspace's active or explicitly named session. */
  runtimeContext(sessionId?: string): RuntimeContext {
    const session =
      sessionId === undefined ? this.callSession() : this.sessionManager.get(sessionId)
    // Only a named owner binds the bridge: the session an unnamed capture
    // finds on the fallback storage may be a newer, wider binding, so that
    // capture keeps the dispatcher's fold across every live session.
    const dispatcher =
      sessionId === undefined ? this.dispatcher : this.dispatcher.forSession(session)
    const gate = getAdmission()
    return captureBinding(
      this.runtimeBinding,
      {
        ctx: {
          vfs: new Files(
            dispatcher.dispatch,
            this.namespace.readers(() => session.visibility),
            null,
            { clock: this.registry.recordClock },
          ),
          session: sessionView(session),
          processes: this.sessionProcesses(session),
          cwd: PathSpec.fromStrPath(session.cwd),
          env: envSnapshot(session),
        },
        dispatch: this.programDispatch(
          undefined,
          dispatcher,
          gate === null ? null : { ruleGate: gate },
        ),
        restrictedMounts: restrictedMountsFor(session, this.sandboxMounts()),
      },
      sessionCaller(session, this.sessionManager),
    )
  }

  /** Spawn argv in an isolated session fork through the normal admission gate. */
  spawn(request: SpawnRequest, sessionId?: string): ChildProcess {
    const session =
      sessionId === undefined ? this.callSession() : this.sessionManager.get(sessionId)
    return serving(() => this.spawnForSession(request, session))
  }

  private sessionProcesses(session: SessionState): SessionProcesses {
    const parentPid = session.processId
    const processes = this.processTable.forSession(session.sessionId, () => session.processes)
    return Object.freeze({
      ...processes,
      depth: session.processDepth,
      pid: session.bashPid,
      spawn: (request: SpawnRequest) => {
        processes.checkSpawn()
        const child = session.fork()
        child.processId = parentPid

        return serving(() => this.spawnForSession(request, child))
      },
    })
  }

  private spawnForSession(request: SpawnRequest, session: SessionState): ChildProcess {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    if (session.processDepth >= PROCESS_DEPTH_LIMIT)
      throw new Error(`process nesting limit (${String(PROCESS_DEPTH_LIMIT)}) reached`)
    const argv = [...request.argv]
    literalTree(argv)
    const head = argv[0] ?? ''
    const name = head.startsWith(`${BIN_PREFIX}/`) ? head.slice(BIN_PREFIX.length + 1) : head
    if (!name.includes('/')) {
      if (
        program(name, session, this.registry) === null &&
        lookup(name, session, this.registry) !== Consumer.EXTERNAL
      )
        throw enoent(head)
      argv[0] = name
    }
    const cwd = request.cwd ?? PathSpec.fromStrPath(session.cwd)
    const inheritedEnv = request.replaceEnv === true ? {} : envSnapshot(session)
    const child = session.fork({
      cwd: cwd.virtual,
      processDepth: session.processDepth + 1,
      vars: varsFromEnv(inheritedEnv),
      functions: {},
    })
    if (!Object.hasOwn(inheritedEnv, 'PWD')) child.vars.set('PWD', makeVar(cwd.virtual, new Set()))
    child.aliases = {}
    // The child's stdout is its handle's result, as a typed line's is the
    // terminal, so the command limits bound what it hands back wherever
    // the parent's own output goes.
    child.terminalOutput = true
    const caller = sessionCaller(child, this.sessionManager)
    const input = new ProcessInput(this.io.bufferBytes),
      output = new ProcessOutput(request.mergeStderr, this.io.bufferBytes),
      abort = new AbortController()
    const env = request.env === undefined ? undefined : { ...request.env }
    const owner = this.sessionManager.get(session.sessionId)
    const admission = this.processTable.forSession(session.sessionId, () => owner.processes)
    const process = this.processTable.start({
      sessionId: session.sessionId,
      command: shellJoin(argv),
      cwd,
      parent: session.processId,
      limit: session.processes.max,
      cancel: () => {
        abort.abort(process.revoked ? undefined : new SignalStop(process))
        input.stop()
        output.stop()
      },
      run: async () => {
        try {
          await this.jobTable.claim()
          await this.ensureSessionsLoaded()
          if (this.sessionManager.get(session.sessionId) !== owner)
            throw new Error(
              'session changed during hydration; retry spawn after ensureSessionsLoaded',
            )
          admission.checkSpawn()
          // The handle bound itself around this run; the caller captured at
          // spawn holds the spawning one's.
          const { process: runner } = currentCaller()
          const bound = { ...caller, process: runner }
          const result = await bindCaller(bound, async () => {
            const view = sessionView(child)
            for (const [name, value] of Object.entries(env ?? {})) {
              await view.set(name, value)
              await view.mark(name, VarAttr.Export, true)
            }
            return setProgramInvocation(child, () =>
              executeLine(
                this.executeEnv(),
                shellJoin(argv),
                {
                  sessionId: session.sessionId,
                  stdin: input.stream(),
                  sink: output,
                  signal: abort.signal,
                },
                argv,
              ),
            )
          })
          return result.exitCode
        } finally {
          input.stop()
          output.end()
        }
      },
    })
    child.processId = process.record.id.pid
    child.shellPid = process.record.id.pid
    return new ChildProcess(process, input, output, (signal) => {
      process.terminate(signal)
    })
  }

  /**
   * A program's own file call: the sandboxed runtimes' sole data path
   * (quickjs, pyodide, monty), which `ctx.vfs` carries into a run.
   *
   * Routes through the dispatcher itself, not the raw Files facade, so
   * runtime journal replay stays open during close and sandbox I/O takes
   * the same path as shell commands: cache read-through on reads,
   * post-write invalidation, and mount-mode enforcement narrowed by the
   * current session all come from the Dispatcher. Mirrors Python's
   * `Workspace._program_dispatch`.
   *
   * @param issuer rides every op as the `issuer` kwarg, which the
   *   dispatcher lifts onto its context and never forwards to a backend:
   *   it is how a profile policy's own reads reach its `preVfs` marked as
   *   its own, as an argument rather than ambient state.
   * @param dispatcher the dispatcher, bound to a session when one is named.
   * @param changes what every op says of its caller: the command running the
   *   program, so a rule scoped to `python3` reaches its `open()`, or a
   *   policy deciding.
   */
  private programDispatch(
    issuer?: symbol,
    dispatcher: Dispatcher = this.dispatcher,
    changes: Partial<Caller> | null = null,
  ): DispatchFn {
    return (name, path, args = [], kwargs = {}, report) =>
      dispatcher.dispatch(
        name,
        path,
        args,
        issuer === undefined ? kwargs : { ...kwargs, issuer },
        report,
        changes === null ? undefined : { ...currentCaller(), ...changes },
      )
  }

  // ── Public clients aligned with Python's Workspace API ────────────

  /**
   * The workspace's admission policies; add() registers more. Ordered,
   * built-ins first; on a pre method the first Deny wins, and adding a
   * policy can only tighten the workspace.
   */
  get policies(): Policies {
    return this.registry.policies
  }

  /**
   * The host's entry point on asked commands: `list()` the requests waiting,
   * `grant(id, scope)` or `deny(id)` one, and the agent's retry passes
   * or is refused.
   */
  get decisions(): Decisions {
    return this.registry.decisions
  }

  /** The agent tools as the default session; `Session.tools` for another. */
  get tools(): MirageToolOperations {
    return this.sessionTools(null)
  }

  /**
   * The one tool table a session has, made on first use. Every caller in
   * the process shares it, so a file the agent read through one is
   * guarded when it writes through another. Closing the session drops it.
   * Null is the default session as it is when each call runs, so its
   * table keeps working when a snapshot load or an attach re-keys the
   * default; an id stays that session.
   *
   * @internal `Session.tools` is the entry point.
   */
  sessionTools(sessionId: string | null): MirageToolOperations {
    let tools = this.toolTables.get(sessionId)
    if (tools === undefined) {
      tools = new MirageToolOperations(new Session(this, sessionId))
      this.toolTables.set(sessionId, tools)
    }
    return tools
  }

  /**
   * The read history the agent tools keep for one session. Every guarded
   * table of the session shares it, the one following the default
   * included, so a read through `ws.tools` guards a write through
   * `new Session(ws, id).tools`. Sessions load first, so the default's id
   * is final before it is looked up. Closing the session drops it, and a
   * snapshot restore drops them all; null is the default as it is now.
   *
   * @internal `Session.tools` is the entry point.
   */
  async sessionReads(sessionId: string | null): Promise<FileVersionTracker> {
    await this.ensureSessionsLoaded()
    const id = sessionId ?? this.defaultSessionId
    let reads = this.reads.get(id)
    if (reads === undefined) {
      reads = new FileVersionTracker(this.vfs.forSession(id))
      this.reads.set(id, reads)
    }
    return reads
  }

  get cwd(): string {
    return this.sessionManager.cwd
  }

  set cwd(value: string) {
    this.sessionManager.cwd = value
  }

  get env(): Record<string, string> {
    return this.sessionManager.env
  }

  set env(value: Record<string, string>) {
    this.sessionManager.env = value
  }

  /**
   * The base profile a session is created under, which the inline
   * `permissions`/`mounts` options then layer onto: the profile as
   * named, else the workspace default.
   */
  private baseProfile(profile: string | SessionProfile | null): SessionProfile | null {
    if (profile === null && this.defaultProfileName !== null) {
      return this.profiles[this.defaultProfileName] ?? null
    }
    return resolveProfile(this.profiles, profile)
  }

  /**
   * A session's profile compiled over the workspace's `processes`, the one
   * way a profile reaches a session. `base` is the resolved profile,
   * `profile` what the caller named, for the profile's name, and `inline`
   * the inline document `createSession` adds. `defer` keeps a command no
   * grammar reads yet as written, where a CLI may still be registered; a
   * session being created refuses its options and subcommands. Mirrors
   * Python's `_compile`.
   */
  private compile(
    base: SessionProfile | null,
    profile: string | SessionProfile | null,
    inline: SessionProfile | null = null,
    defer = true,
  ): CompiledProfile {
    this.checkNetwork(base?.network)
    return compileProfile(
      withInline(base, inline, this.workspaceProcesses),
      this.profileName(profile),
      this.workspaceProcesses,
      commandRules(base, inline, this.grammars(), defer),
    )
  }

  /**
   * The name of the profile `baseProfile` resolves, which its programs
   * read as `ctx.profile` and the session runs as; empty for a profile
   * document passed without one, null for no profile at all, which runs as
   * root.
   */
  private profileName(profile: string | SessionProfile | null): string | null {
    if (typeof profile === 'string') return profile
    if (profile === null && this.defaultProfileName !== null) return this.defaultProfileName
    if (profile === null && DEFAULT_PROFILE in this.profiles) return DEFAULT_PROFILE
    return profile === null ? null : ''
  }

  /**
   * Create a session under one profile, with an optional inline
   * document of its own.
   *
   * The profile is a name from the workspace's `profiles`, or the
   * workspace default when none is named, or a profile document. The
   * inline `permissions` and `mounts` may add ask and deny rules, hides
   * and weaker modes; they may never add an allow entry, which is the
   * one rule about combining two documents. `mounts` is sugar for
   * `permissions.mounts`: a mapping assigns each prefix a mode ('read',
   * 'write', 'exec', or the filesystem aliases 'r', 'rw', 'rwx'), which
   * may only be weaker than the mount's own. A mount the mapping omits
   * keeps its own mode, so this narrows and never confines; a profile
   * that must keep a session away from a mount hides it. Throws
   * PolicyError on an unknown profile name, or on an inline document
   * that states a script, or on a `mounts` key that is a folder inside a
   * mount.
   */
  createSession(
    sessionId: string,
    options: {
      mounts?: ReadonlyMap<string, unknown> | Record<string, unknown> | null
      profile?: string | SessionProfile | null
      permissions?: SessionProfile | null
    } = {},
  ): SessionState {
    const base = this.baseProfile(options.profile ?? null)
    let inline: SessionProfile | null = options.permissions ?? null
    if (options.mounts != null) {
      inline = withInline(inline, { mounts: parseProfileMounts(options.mounts) })
    }
    this.checkProfileMounts(this.profileLabel(options.profile ?? null, sessionId), base)
    this.checkProfileMounts(`session ${sessionId}`, inline)
    const compiled = this.compile(base, options.profile ?? null, inline, false)
    this.checkSyncNarrowing(sessionId, compiled)
    return this.sessionManager.create(sessionId, { profile: compiled })
  }

  /**
   * One session's two entry points: `shell` and `vfs` bound to it.
   *
   * Creates the session under the given profile when the id is new (the
   * same call as `createSession`), and adopts it as is when it exists.
   * Options for an existing session are refused rather than ignored: a
   * profile is set once, at creation, and the object it returns must not look like
   * it narrowed a session it merely adopted. The session store is
   * hydrated first, so a session a previous process persisted is
   * adopted with its stored profile rather than recreated over it; that
   * is why this is async where `createSession` is not.
   */
  async session(
    sessionId: string,
    options: Parameters<Workspace['createSession']>[1] = {},
  ): Promise<Session> {
    await this.ensureSessionsLoaded()
    if (this.sessionManager.has(sessionId)) {
      if (options.mounts != null || options.profile != null || options.permissions != null) {
        throw new Error(`session '${sessionId}' exists; its profile was set when it was created`)
      }
      return new Session(this, sessionId)
    }
    this.createSession(sessionId, options)
    return new Session(this, sessionId)
  }

  /**
   * Check every profile's and live session's command trees against the
   * commands and CLIs the workspace will have, and return those grammars
   * for `restateTrees`. A command no grammar reads yet is left as written,
   * for `registerCli` to check when it arrives and for `createSession` to
   * refuse if it never does. Throws `PolicyError` when a tree names
   * something a grammar lacks.
   */
  private checkTrees(grammars: ReadonlyMap<string, Grammar>): ReadonlyMap<string, Grammar> {
    for (const doc of Object.values(this.profiles)) commandRules(doc, null, grammars, true)
    for (const session of this.sessionManager.list()) renormalized(session.commands, grammars)
    return grammars
  }

  /**
   * Check and restate every command tree against the grammars the
   * workspace has now: at construction, and as a mount serves a command
   * tree. Mirrors Python's `_trees_changed`.
   */
  private treesChanged(): void {
    this.restateTrees(this.checkTrees(this.grammars()))
  }

  /**
   * Rules a session record held, marked again with the commands whose
   * options or subcommands no grammar here reads, which a record does not
   * keep. Mirrors Python's `_read_back`.
   */
  private readBack(rules: AdmissionRules): AdmissionRules {
    const unread = unreadNames(rules.trees, this.grammars())
    const held = rules.unread ?? new Set<string>()
    const same = unread.size === held.size && [...unread].every((name) => held.has(name))
    return same ? rules : new AdmissionRules(rules.trees, unread)
  }

  /**
   * Hold every live session's command trees by the names the grammars
   * `checkTrees` passed give them.
   */
  private restateTrees(grammars: ReadonlyMap<string, Grammar>): void {
    this.sessionManager.restateCommands((rules) => renormalized(rules, grammars))
  }

  /**
   * The grammar each command name is read by: a command tree's
   * (`cliGrammars`), else the built-in command's spec, as the line reader
   * picks one. `handed` are the trees a mount about to be added will
   * serve.
   */
  private grammars(handed: readonly CLI[] = []): ReadonlyMap<string, Grammar> {
    const grammars = new Map([...BUILTIN_GRAMMARS, ...this.cliGrammars(handed)])
    for (const [name, install] of this.registry.tools.registrations()) {
      if ('source' in install) addToolGrammar(grammars, name, install.source)
    }
    return grammars
  }

  /**
   * The grammar of each command tree, keyed by head word: an installed
   * CLI's, else the first one a mount serves, as lookup resolves the name,
   * holding every other tree a mount serves under that name in `others`,
   * since the line's mount picks which one reads it.
   *
   * Read at `createSession` rather than at compile time because a CLI is
   * registered on the workspace after it is built. `handed` are the trees
   * a mount about to be added will serve.
   */
  private cliGrammars(handed: readonly CLI[]): ReadonlyMap<string, Grammar> {
    const served = new Map<string, CLI[]>()
    const mounted = this.registry.allMounts().map((mount) => mount.servedTrees())
    for (const trees of [...mounted, new Map(handed.map((cli) => [cli.spec.name, cli]))]) {
      for (const [name, cli] of trees) {
        const held = served.get(name) ?? []
        if (held.every((other) => other.spec !== cli.spec)) held.push(cli)
        served.set(name, held)
      }
    }
    for (const [name, install] of this.registry.tools.registrations()) {
      if ('cli' in install) served.set(name, [install.cli])
    }
    const out = new Map<string, Grammar>()
    for (const [name, [first, ...rest]] of served) {
      if (first !== undefined)
        out.set(name, { ...treeGrammar(first), others: rest.map(treeGrammar) })
    }
    return out
  }

  getSession(sessionId: string): SessionState {
    return this.sessionManager.get(sessionId)
  }

  /** The workspace's `network` setting, as it was written. */
  get network(): NetworkSetting {
    return this.networkSetting
  }

  /** Whose code mode a program's functions answer as: `codex` or `claude_code`. */
  get codeMode(): CodeMode {
    return this.registry.codeMode
  }

  get codeModeLimits(): CodeModeLimits {
    return this.registry.codeModeLimits
  }

  /** Read the effective settings without exposing the workspace config. */
  getSettings(): Promise<WorkspaceSettings> {
    return Promise.resolve(new WorkspaceSettings(this.codeMode, this.codeModeLimits))
  }

  /** Apply validated changes to subsequent programs. Null restores a default. */
  async updateSettings(changes: SettingsUpdate): Promise<WorkspaceSettings> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const current = new WorkspaceSettings(this.codeMode, this.codeModeLimits)
    const settings = WorkspaceSettings.update(current, changes)
    if (
      settings.codeMode !== current.codeMode ||
      Object.entries(settings.codeModeLimits).some(
        ([name, value]) => current.codeModeLimits[name as keyof CodeModeLimits] !== value,
      )
    ) {
      this.registry.codeMode = settings.codeMode
      this.registry.codeModeLimits = settings.codeModeLimits
      this.toolsChanged()
    }
    return this.getSettings()
  }

  /**
   * The sandboxes `code_execute` runs a program on: `monty` when `python3`
   * runs on Monty, `quickjs` when `node` runs on QuickJS, each handing a
   * program the workspace's functions (`CodeModeMixin`). Pyodide and the
   * host's own python3 do not count. Mirrors Python's `code_runtimes`.
   */
  codeRuntimes(): readonly CodeRuntime[] {
    const bound = this.registry.runtimeBindings
    return (Object.keys(INTERPRETERS) as CodeRuntime[]).filter((name) => {
      const runtime = bound[INTERPRETERS[name]]
      return (
        runtime instanceof LanguageRuntime &&
        isCodeModeRuntime(runtime) &&
        runtime[CODE_MODE_RUNTIME] === name
      )
    })
  }

  /**
   * The machine `code_execute` places a `runtime` program on: the one its
   * interpreter is bound to. Mirrors Python's `code_machine`.
   */
  codeMachine(runtime: CodeRuntime): string {
    return this.registry.runtimeBindings[INTERPRETERS[runtime]]?.name ?? ''
  }

  /** The workspace's `system_time`, as it was written; null for the host's time. */
  get systemTime(): string | null {
    return this.systemTimeSetting
  }

  /** The profile table's default. */
  get defaultProfileName(): string | null {
    return this.defaultProfileInternal
  }

  /** The profile table every session here runs under. */
  get profiles(): Readonly<Record<string, SessionProfile>> {
    return this.profilesInternal
  }

  /**
   * Define a named profile, or replace the one the name has.
   *
   * Compilation succeeds before the table changes. A session created or
   * set to the name afterwards runs the new document under that name;
   * a live session keeps the rules it was compiled with until
   * `setSessionProfile` moves it. This is a host-side operation, like
   * creating a session.
   */
  setProfile(name: string, profile: SessionProfile): void {
    this.takeProfile(name, profile, true)
  }

  /**
   * Check a named profile and put it in the table: its name, its fields, the
   * env sources it names, and, when held, its compatibility with current
   * mounts. Constructor and restore preflight check sync compatibility
   * before registering mounts. A recorded table can name mounts that were
   * subsequently unmounted. Mirrors the Python `_take_profile`.
   */
  private takeProfile(name: string, profile: SessionProfile, held: boolean): void {
    checkName('profile name', name)
    // A typed caller does not pass the parser, so this entry point repeats
    // its checks: no field outside the type, and a policy block is whole.
    const fields: Record<keyof SessionProfile, true> = {
      cwd: true,
      env: true,
      mounts: true,
      paths: true,
      vars: true,
      commands: true,
      policy: true,
      commandLimits: true,
      processes: true,
      network: true,
    }
    for (const key of Object.keys(profile)) {
      if (!Object.hasOwn(fields, key)) {
        throw new PolicyError(
          `profile '${name}': unknown field \`${key}\` (allowed: ${Object.keys(fields).join(', ')})`,
        )
      }
    }
    if (profile.policy != null) {
      parseProfilePolicy(profile.policy, `profile '${name}' policy`, true)
    }
    if (profile.commandLimits != null) {
      checkCommandLimits(profile.commandLimits, `profile '${name}'`, true)
    }
    // Its env names pointers in the workspace env grammar, so the
    // sources it names are checked here too, before a session runs.
    for (const entry of Object.values(varsFromEntries(profile.env ?? {}))) {
      if (
        entry.managed !== undefined &&
        !Object.hasOwn(this.declaredSecretSources, entry.managed.source)
      ) {
        sourceFor(entry.managed.source)
      }
    }
    if (held) {
      this.checkProfileMounts(`profile ${name}`, profile)
      validateSyncProfile(
        name,
        profile,
        this.registry.allMounts().flatMap(({ prefix, sync }) => (sync === null ? [] : [prefix])),
      )
    }
    this.compile(profile, name)
    this.profilesInternal[name] = profile
  }

  /**
   * Replace a live session's permissions, including its policy runtime.
   * Compilation succeeds before anything changes. Cwd/env presets apply only
   * at creation; cwd, variables, functions and history survive this change.
   * Null selects the workspace default; an empty document clears restrictions.
   * This is a host-side operation, like creating a session.
   */
  async setSessionProfile(
    sessionId: string,
    profile: string | SessionProfile | null,
  ): Promise<SessionState> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const base = this.baseProfile(profile)
    this.checkProfileMounts(this.profileLabel(profile, sessionId), base)
    const compiled = this.compile(base, profile, null, false)
    this.checkSyncNarrowing(sessionId, compiled)
    const wasDefault = sessionId === this.defaultSessionId
    await this.ensureSessionsLoaded()
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    if (wasDefault) sessionId = this.defaultSessionId
    const session = await this.sessionManager.setProfile(sessionId, compiled)
    this.processTable.revokeSession(sessionId)
    this.registry.changes.note('/')
    this.toolsChanged()
    return session
  }

  listSessions(): SessionState[] {
    return this.sessionManager.list()
  }

  /**
   * The lines the workspace keeps, oldest first: every one not ended yet,
   * and the newest ended ones, as its store keeps them, so a daemon that
   * does not hold the workspace's lease lists the same ones; the holder
   * reads its own as they are now. A session's or those in a state when
   * named.
   */
  async lines(filter: { sessionId?: string; state?: LineState } = {}): Promise<Line[]> {
    const found = new Map<string, Line>()
    for (const line of await this.jobTable.store.findLines(filter.sessionId)) {
      found.set(line.id.value, line)
    }
    if (this.jobTable.claimed) {
      for (const line of this.lineTable.lines(filter.sessionId)) found.set(line.id.value, line)
    }
    return [...found.values()]
      .filter((line) => filter.state === undefined || line.state === filter.state)
      .sort((a, b) => a.startedAt - b.startedAt)
  }

  /** One line's record, while the workspace keeps it. */
  async line(id: LineId): Promise<Line | null> {
    const own = this.jobTable.claimed ? this.lineTable.get(id) : null
    return own ?? (await this.jobTable.store.getLine(id))
  }

  /**
   * The jobs the workspace's sessions list, as `jobs` does: each until its
   * ending is reported; a session's, those in a state or those a line
   * started when named. A daemon that does not hold the workspace's lease
   * reads each session's list from the store first.
   */
  async jobs(
    filter: { sessionId?: string; state?: JobState; lineId?: LineId } = {},
  ): Promise<Job[]> {
    if (!this.jobTable.claimed) {
      // Every session the store keeps a list for, and every one this table
      // lists jobs of, whose list may have gone with its session.
      const ids =
        filter.sessionId !== undefined
          ? [filter.sessionId]
          : [
              ...new Set([
                ...(await this.jobTable.store.sessions()),
                ...this.jobTable.allJobs().map((job) => job.sessionId),
              ]),
            ].sort(compareCodePoints)
      for (const id of ids) await this.jobTable.sync(id)
    }
    const handles =
      filter.sessionId === undefined
        ? this.jobTable.allJobs()
        : this.jobTable.listJobs(filter.sessionId)
    return handles
      .filter((job) => !job.reported)
      .map((job) => job.record)
      .filter(
        (job) =>
          (filter.state === undefined || job.state === filter.state) &&
          (filter.lineId === undefined || job.line?.value === filter.lineId.value),
      )
  }

  /** One job's record, while a session lists it. */
  async job(id: JobId): Promise<Job | null> {
    return (
      (await this.jobs()).find(
        (job) => job.id.workspaceId === id.workspaceId && job.id.console === id.console,
      ) ?? null
    )
  }

  /**
   * The processes the workspace keeps, by pid: every live one, and the
   * newest ended ones, as its store keeps them, so a daemon that does not
   * hold the workspace's lease lists the same ones; the holder reads its
   * own as they are now, its machines scanned first. A session's, those in
   * a state, those a line ran, those a job ran (its own and every one under
   * it, while a session lists it) or those run on a machine when named.
   */
  async processes(
    filter: {
      sessionId?: string
      state?: ProcessState
      lineId?: LineId
      jobId?: JobId
      machine?: MachineName
    } = {},
  ): Promise<Process[]> {
    const claimed = this.jobTable.claimed
    if (claimed) await this.processTable.scan(filter.machine?.toString())
    const found = new Map<number, Process>()
    for (const process of await this.jobTable.store.findProcesses(filter.sessionId)) {
      found.set(process.id.pid, process)
    }
    if (claimed) {
      for (const process of this.processTable.records()) {
        if (filter.sessionId === undefined || process.sessionId === filter.sessionId)
          found.set(process.id.pid, process)
      }
    }
    const records = [...found.values()].sort((a, b) => a.id.pid - b.id.pid)
    let tree: Set<number> | null = null
    if (filter.jobId !== undefined) {
      const pid = (await this.job(filter.jobId))?.pid ?? null
      tree = new Set()
      if (pid !== null && claimed) {
        tree = this.processTable.tree(pid)
      } else if (pid !== null) {
        tree = new Set([
          pid,
          ...records.filter((process) => process.ancestors.includes(pid)).map((p) => p.id.pid),
        ])
      }
    }
    return records.filter(
      (process) =>
        (filter.state === undefined || process.state === filter.state) &&
        (filter.lineId === undefined || process.line?.value === filter.lineId.value) &&
        (tree === null || tree.has(process.id.pid)) &&
        (filter.machine === undefined || process.machine.toString() === filter.machine.toString()),
    )
  }

  /** One process's record, while the workspace keeps it; none for another workspace's. */
  async process(id: ProcessId): Promise<Process | null> {
    if (id.workspaceId !== this.wsId) return null
    const own = this.jobTable.claimed
      ? (this.processTable
          .records()
          .find(
            (process) => process.id.workspaceId === id.workspaceId && process.id.pid === id.pid,
          ) ?? null)
      : null
    return own ?? (await this.jobTable.store.getProcess(id))
  }

  /** The machine each `host` entry names, the host under the entry's name, once each in entry order. */
  private hostEntries(): MachineName[] {
    const named = new Map<string, MachineName>()
    for (const entry of this.runtimeWorld.entries) {
      const machine = entry.machine
      if (machine?.provider === HOST) named.set(machine.toString(), machine)
    }
    return [...named.values()]
  }

  /**
   * The machines the workspace runs programs on, each as a check of it finds
   * it now: its own host first, which Mirage always manages, and each `host`
   * machine, the host under its entry's name, then every other machine
   * `machines:` names, checked at once; only `machine` when named. A machine
   * whose connect would start or resume it is reported unreachable without
   * waking it. Mirrors
   * Python's `Workspace.machines`.
   */
  async machines(machine?: MachineName): Promise<Machine[]> {
    const host = this.processTable.machine
    const hosts = new Map([[host.toString(), host]])
    for (const named of this.hostEntries()) hosts.set(named.toString(), named)
    const found: Machine[] = [...hosts.values()]
      .filter((each) => machine === undefined || machine.toString() === each.toString())
      .map((each) => ({ name: each, state: 'managed', checkedAt: this.clock.now() }))
    return [
      ...found,
      ...(await this.machineTable.check(() => this.clock.now(), machine?.toString())),
    ]
  }

  /**
   * What each machine the workspace runs programs on has of what Mirage needs
   * there, read and never changed: whether it answers, what serving the
   * workspace there takes, whether its runs join a cgroup, each finding with
   * what to do about it. A machine that reaching would start or resume is
   * left alone unless the workspace is connected to it now. Its own host and
   * each `host` machine come first, which Mirage always reaches; then every
   * other machine, checked at once. Mirrors Python's `Workspace.doctor`.
   *
   * @param machine only this machine; null or undefined for every one.
   */
  async doctor(machine?: MachineName | null): Promise<MachineFinding[]> {
    const host = this.processTable.machine
    const hosts = new Map([[host.toString(), host]])
    for (const named of this.hostEntries()) hosts.set(named.toString(), named)
    const found: MachineFinding[] = [...hosts.values()]
      .filter((each) => machine == null || machine.toString() === each.toString())
      .map((each) => ({
        name: each,
        check: 'reachable',
        state: 'ok',
        detail: "the workspace's own host",
        fix: null,
      }))
    return [...found, ...(await this.machineTable.doctor(machine?.toString()))]
  }

  async closeSession(sessionId: string): Promise<void> {
    // The manager refuses the default and an unknown id first; a session
    // that did close takes its jobs with it, so a later session reusing
    // the id inherits nothing, even when its durable record failed to go.
    // Its lines are cancelled first, as a hangup ends a terminal's
    // foreground job.
    if (sessionId !== this.defaultSessionId) await this.cancel(sessionId)
    const wasOpen = this.sessionManager.has(sessionId)
    try {
      await this.sessionManager.close(sessionId)
    } finally {
      if (wasOpen && !this.sessionManager.has(sessionId)) {
        this.toolsChanged()
        this.toolTables.delete(sessionId)
        this.reads.delete(sessionId)
        await this.codeCells.close(sessionId)
        this.registry.stored.delete(sessionId)
        await this.documents.releaseSession(sessionId)
        await this.jobTable.closeSession(sessionId)
      }
    }
  }

  /**
   * Hydrate sessions from the session store (idempotent). The discovery
   * record resolves first so a minted default session id can adopt the
   * stored pointer before hydration keys off it. The first call also starts
   * stopping what lapsed instances of the workspace left running
   * (`JobTable.stopLapsed`) and finishes the staged landings a crash cut off
   * in them. Closing waits for the record's write in flight, so it never
   * races the state's drop.
   */
  ensureSessionsLoaded(): Promise<void> {
    return serving(async () => {
      this.jobTable.stopLapsed()
      this.metaWrite ??= this.meta.ensure().finally(() => {
        this.metaWrite = null
      })
      await this.metaWrite
      await this.sessionManager.ensureLoaded()
      this.landingsFinished ??= this.finishLandings()
      await this.landingsFinished
    })
  }

  /**
   * Finish, once per process, the staged landings a crash cut off in lapsed
   * instances of the workspace, as the default session, and warn of the
   * files no restart can finish. One that fails stays recorded for the next
   * start. None starts once the workspace is closing; closing waits out one
   * under way. Mirrors Python's `_finish_landings`.
   */
  private async finishLandings(): Promise<void> {
    if (!this.meta.keepsLandings || this.isShuttingDown()) return
    let landings: StagedLanding[]
    try {
      landings = await this.meta.lapsedLandings()
    } catch (err) {
      logger.warn?.(`could not read the staged writes a crash cut off: ${String(err)}`)
      return
    }
    if (landings.length === 0) return
    const session = this.sessionManager.get(this.sessionManager.defaultId)
    await setCurrentSession(
      session,
      async () => {
        for (const landing of landings) {
          try {
            await this.finishLanding(landing)
          } catch (err) {
            logger.warn?.(
              `could not finish the staged writes a crash cut off; the next start tries again: ${String(err)}`,
            )
          }
        }
      },
      { owner: this.sessionManager },
    )
  }

  /**
   * Finish one landing a crash cut off, warn of the files it could not, and
   * forget it. It is claimed first, so of two starts at once only one writes
   * it: a replay twice would append twice. Mirrors Python's `_finish_landing`.
   */
  private async finishLanding(landing: StagedLanding): Promise<void> {
    if (!(await this.meta.claimLanding(landing.unit))) return
    const unfinished = await this.dispatcher.finishLanding(landing, currentCaller())
    if (unfinished.length > 0) {
      const hint = this.cache.outlivesProcess
        ? ''
        : ' (a Redis cache keeps staged writes, so a restart can finish them)'
      logger.warn?.(
        `a crash cut off staged writes; these files may hold their old content or part of the new: ${unfinished.join(', ')}${hint}`,
      )
    }
    await this.meta.endLanding(landing.unit)
  }

  /**
   * What a line would do under a session's profile, without running any of
   * it: the line's verdict and its parse tree.
   *
   * The dry run of the gate every command passes through, so this and the
   * refusal an agent would read come out of one place and cannot disagree.
   * It runs no command, expands nothing, spends no grant and puts no
   * question to a host, which is what makes it safe to call about a line
   * nobody typed; a policy deciding it reads for real but changes nothing
   * (`DryRun`). The line carries
   * the verdict its result would, every answer at `preExecute` and its
   * parse tree, each command with every policy's answer to it and the
   * runtime that would run it. A line a rule refuses, or that waits on the
   * host, is never placed, as it is never placed when it runs, and a
   * placement that refuses the line gives it the placement's refusal. A
   * hidden path is no path to any of it. `session.explain` is
   * the same dry run for each of a session's entry points.
   *
   * Host-side only. The structure of a profile's rules is an operator's
   * business, so there is no builtin an agent can type to read it.
   */
  async explain(line: string, sessionId = ''): Promise<ShellExplanation> {
    await this.ensureSessionsLoaded()
    return this.dryRun(line, this.getSession(sessionId === '' ? this.defaultSessionId : sessionId))
  }

  /** `explain` of a line as `session` reads it. */
  private async dryRun(line: string, session: SessionState): Promise<ShellExplanation> {
    // Without task isolation the bindings would reach other tasks' ops; there
    // the deciding mark rides each method's own files and program alone.
    if (!asyncContextIsolatesTasks) return this.explained(line, session)
    // Judged inside a line, as the line runs: an ask a deciding policy's
    // read meets refuses like a deny and records nothing.
    return setDecisionSink(
      () => undefined,
      () => setExplaining(DryRun.DECIDING, () => serving(() => this.explained(line, session))),
    )
  }

  /** `explain`'s judging, run with its policies deciding. */
  private async explained(line: string, session: SessionState): Promise<ShellExplanation> {
    const parser = new ParseScope()
    try {
      const aliases = expandingAliases(session)
      const reparse = (text: string): TSNodeLike => parser.parse(text, aliases)
      const root = parser.parse(line, aliases)
      const verdicts = await explainLine(
        root,
        session,
        this.registry,
        this.namespace,
        reparse,
        JudgmentMode.PREPASS,
      )
      const opened = await explainRedirects(root, session, this.registry, this.namespace, reparse)
      if (holds(verdicts)) {
        // The run leaves a held line on its static bindings for the gate to
        // answer (`Router.decide`), whole when they take it whole.
        const whole = wholeLineRuntime(this.registry.runtimeBindings)
        const wholeLine = whole !== null
        const judged = await explainLine(
          root,
          session,
          this.registry,
          this.namespace,
          reparse,
          wholeLine ? JudgmentMode.EXPLAIN_WHOLE_LINE : JudgmentMode.EXPLAIN,
        )
        return explainedLine(
          line,
          judged,
          wholeLine ? judged : verdicts,
          (one) => (wholeLine ? this.router.placementFor(one, this.router.unplaced()) : ''),
          reparse,
          wholeLine,
          opened,
          session,
        )
      }
      const [answers, placed] = await this.router.placement(line, session, () =>
        lineJudgments(
          root,
          session,
          this.registry,
          this.namespace,
          { claimed: [], parent: null, origin: null },
          reparse,
        ),
      )
      // The run reads a line its placed runtime takes whole as typed, and
      // that reading is its only gate (`admitLine`).
      const wholeLine = !('kind' in placed) && wholeLineRuntime(placed.bindings) !== null
      const judged = await explainLine(
        root,
        session,
        this.registry,
        this.namespace,
        reparse,
        wholeLine ? JudgmentMode.EXPLAIN_WHOLE_LINE : JudgmentMode.EXPLAIN,
      )
      if ('kind' in placed) {
        const refused = placementRefused(placed, line)
        return {
          ...explainedLine(line, judged, verdicts, () => '', reparse, false, [], session),
          answers,
          outcome: placed.kind === 'pending' ? Outcome.ASK : Outcome.DENY,
          reason: placed.reason,
          source: '',
          decision: refused.decision,
          exitCode: refused.exitCode,
          stderr: refused.stderrText,
        }
      }
      const shown = wholeLine ? judged : this.router.refuseDisagreeing(judged, placed)
      // A mount command whose paths are a machine's own runs there, as its
      // run hands it over, unless a coded file policy speaks for the
      // session (`operandMachine`).
      const filePolicy = await this.registry.policies.wantsFor('preVfs', session.sessionId)
      const said = explainedLine(
        line,
        shown,
        wholeLine ? judged : verdicts,
        this.router.placements(shown, placed, filePolicy),
        reparse,
        wholeLine,
        opened,
        session,
      )
      if (wholeLine && said.outcome === Outcome.ALLOW) {
        // A command routed off the runtime that runs the line whole
        // refuses the line, as the run's admission does.
        for (const one of judged) {
          const off = await offLineRefusal(one, (each) => this.router.offLine(each, placed))
          if (off?.decision == null) continue
          return {
            ...said,
            answers,
            outcome: Outcome.DENY,
            reason: off.decision.reason,
            source: '',
            decision: off.decision,
            exitCode: off.exitCode,
            stderr: decodeText(off.stderr),
          }
        }
      }
      return { ...said, answers }
    } finally {
      parser.release()
    }
  }

  get workspaceId(): string {
    return this.wsId
  }

  get defaultSessionId(): string {
    return this.sessionManager.defaultId
  }

  get stateStore(): WorkspaceStateStore {
    return this.stateStoreInternal
  }

  /**
   * Snapshot restore: adopt the snapshot's default session identity and
   * point the discovery record at it.
   */
  async adoptDefaultSession(sessionId: string): Promise<void> {
    await this.meta.adoptDefault(sessionId)
  }

  /**
   * Snapshot restore: every session the snapshot restores is a new one
   * to the agent tools, so none keeps what was read before.
   *
   * @internal
   */
  async forgetReads(): Promise<void> {
    await this.codeCells.close()
    this.reads.clear()
  }

  /** Write every session's durable fields through to the session store. */
  flushSessions(): Promise<void> {
    return this.sessionManager.flush()
  }

  mounts(): readonly MountEntry[] {
    return this.registry.allMounts()
  }

  mount(prefix: string): MountEntry {
    return this.registry.mountFor(prefix)
  }

  attachEventRuntime(runtime: EventRuntime): void {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    this.eventManager.attach(runtime)
  }

  async detachEventRuntime(): Promise<void> {
    await this.eventManager.detach()
  }

  events(path: string | PathSpec | readonly (string | PathSpec)[]): AsyncIterable<FileEvent> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    return this.eventManager.events(path)
  }

  async notify(change: FileEvent): Promise<void> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    this.registry.changes.note(change.path.virtual)
    if (change.previousPath !== null) this.registry.changes.note(change.previousPath.virtual)
    await this.eventManager.notify(change)
  }

  /**
   * Add a mount to a running workspace.
   *
   * The runtime entry point runs the same read-policy verdict the constructor
   * does: a mount added here is no more able to declare a policy its
   * backend cannot honour than one declared in config.
   *
   * `index` is the mount's own index; left out, the workspace's.
   *
   * `write` is the mount's write policy; left out or null, the workspace
   * default, as Python's None.
   * It is judged on the mount's mode and on whether the cache keeps
   * anything, as the constructor does.
   *
   * @throws SharedStorageError when the VFS, or a disk on the same folder, is
   *   already mounted.
   */
  addMount(
    prefix: string,
    vfs: VFS,
    mode: MountMode = MountMode.READ,
    read?: ReadSpec,
    vfsRef: string | null = null,
    index?: IndexConfig | RedisIndexConfig,
    write?: string | null,
  ): MountEntry {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const previous = this.registry.allMounts()
    const synced = new Map(
      previous.flatMap(({ prefix, sync }) => (sync === null ? [] : [[prefix, sync]])),
    )
    validateSyncPrefixes([prefix], synced)
    const own = index === undefined ? this.indexConfig : normalizeIndexConfig(index)
    this.registry.checkVfsAvailable(vfs)
    const handed = vfs.commands().filter((cmd): cmd is CLI => cmd instanceof CLI)
    if (handed.length > 0) this.checkTrees(this.grammars(handed))
    const resolvedRead = read ?? this.readDefault
    checkReadCapability(prefix, vfs, resolvedRead, own)
    const resolvedWrite = write == null ? this.writeDefault : coerceWritePolicy(write)
    checkWriteCapability(
      prefix,
      vfs,
      resolvedWrite,
      mode,
      this.cache.cacheLimit > 0 && vfs.cachesReads,
    )
    if (vfs instanceof MachineVFS) {
      if (this.programMachine === null)
        throw new Error(`mount '${prefix}': a machine mount needs a workspace with machines`)
      vfs.bindMachines(this.machineTable, this.programMachine)
    }
    const m = this.registry.mount(prefix, vfs, mode, resolvedRead, {
      ...(own !== undefined ? { index: own } : {}),
      vfsRef,
      write: resolvedWrite,
    })
    prepareAddedMount(this.registry, m, previous)
    this.namespace.mountAdded(m.prefix)
    m.treesChanged = () => {
      this.treesChanged()
    }
    if (handed.length > 0) this.restateTrees(this.grammars())
    this.toolsChanged()
    return m
  }

  /** Change an exact mount's ceiling, retaining its data and every session's cap. */
  setMountMode(prefix: string, mode: MountMode): void {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const parsed = parseMountMode(mode)
    const entry = this.registry.mountForPrefix(prefix)
    entry.mode = parsed
    this.registry.changes.note(entry.prefix)
    this.toolsChanged()
  }

  /**
   * Remove a mount by prefix. Closes the owned VFS, including mounts used
   * without an explicit open. Drops cache entries under the
   * unmounted prefix. Forbidden prefixes: cache root, history view, /dev/.
   * Waits for admitted calls and returned streams before closing the VFS.
   * Callers must consume or close streams; closed instances cannot be remounted.
   */
  async unmount(prefix: string): Promise<void> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    await unmountPrefix(
      this.registry,
      prefix,
      () => this.isShuttingDown(),
      this.sharedMounts,
      (normalized) => {
        this.documents.views.delete(rstripSlash(normalized))
        this.toolsChanged()
      },
    )
  }

  /**
   * True when the `/` mount is an anchor the workspace added itself (no user
   * `/` mount), or one a restore mounted from a saved scratch root. Consumers that distinguish "genuinely mounted" from
   * "merely caught by the root anchor" (e.g. the node fs monkey-patch) check
   * this before treating a root-matched path as backed by a real mount.
   */
  get syntheticRoot(): boolean {
    return this.syntheticRootAnchor
  }

  get maxDrainBytes(): number | null {
    return this.cache.maxDrainBytes
  }

  set maxDrainBytes(value: number | null) {
    this.cache.maxDrainBytes = value
  }

  /**
   * The op log. It lives on `ws.vfs`, a `WorkspaceFiles` (python parity);
   * these are thin delegates so the public workspace API keeps reading.
   */
  get records(): OpRecord[] {
    return this.vfs.records
  }

  /** Total bytes transferred over the network. */
  get networkBytes(): number {
    return this.vfs.networkBytes
  }

  /** Total bytes served from cache. */
  get cacheBytes(): number {
    return this.vfs.cacheBytes
  }

  /** Render VFS Markdown, optionally exposing a live, profile-aware workspace file. */
  vfsMd(
    path?: string | PathSpec,
    options: { profile?: string | undefined; sessionId?: string | undefined } = {},
  ): Promise<string> {
    return this.documents.get('vfs', path, options.profile, options.sessionId)
  }

  /**
   * Render the skill: the registered CLIs and their help, as the profile
   * allows them; `vfsMd` says what each mount supports. Optionally exposes
   * a live workspace file.
   */
  skillMd(
    path?: string | PathSpec,
    options: { profile?: string | undefined; sessionId?: string | undefined } = {},
  ): Promise<string> {
    return this.documents.get('skill', path, options.profile, options.sessionId)
  }

  /**
   * Install a loaded snapshot's fingerprint manifest: revision pins on
   * the owning mounts, fingerprint-only entries queued on the drift
   * queue (drained on the first dispatch/execute).
   */
  protected installFingerprints(
    state: WorkspaceStateDict,
    policy: DriftPolicy = DriftPolicy.STRICT,
  ): Promise<void> {
    return installFingerprints(this.registry, this.cache, this.drift, state, policy)
  }

  /**
   * Read-only view of every mount's installed revision pins. Useful for
   * tests, audit, and debugging. Empty until a snapshot is loaded with
   * revisions in its manifest.
   */
  get revisions(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const m of this.registry.allMounts()) {
      for (const [path, revision] of m.revisions) out[path] = revision
    }
    return out
  }

  async stat(path: string): Promise<unknown> {
    return this.vfs.stat(path)
  }

  async readdir(path: string): Promise<string[]> {
    return this.vfs.readdir(path)
  }

  /**
   * The paths a pathname pattern matches, as the shell expands it.
   *
   * The shell's own resolver matches it, so a pattern crosses mounts,
   * sees namespace links, and honors the session's hides and `dotglob`.
   * A `**` segment matches any number of directories (bash's
   * `globstar`); a pattern that matches nothing gives no paths
   * (`nullglob`), and a path with no glob character gives itself when it
   * exists. A relative pattern is read from the session's working
   * directory. Mirrors Python's `Workspace.glob`.
   */
  async glob(pattern: string, sessionId?: string): Promise<string[]> {
    return this.bindSession(sessionId ?? null, async (bound) => {
      const session = bound ?? getCurrentSessionFor(this.sessionManager)
      // A session this call bound is its owner, captured before the first
      // await so a newer binding on the fallback storage cannot lend the
      // expansion its hides or glob options; an ambient one keeps the fold
      // across every live session.
      const access = bound === null ? undefined : sessionAccess(bound)
      const spec = classifyBarePath(pattern, this.registry, session?.cwd ?? '/', access)
      if (typeof spec === 'string') return []
      if (spec.pattern === null) return (await this.vfs.exists(spec.virtual)) ? [spec.virtual] : []
      const links = this.namespace.sessionLinks(session)
      const matches = await resolveGlobs([spec], this.registry, false, links, {
        nullglob: true,
        failglob: false,
        globstar: true,
        extglob: false,
        ...(access === undefined ? {} : { access }),
      })
      return matches.filter((m): m is PathSpec => m instanceof PathSpec).map((m) => m.virtual)
    })
  }

  /**
   * Run one dispatcher call as `sessionId`.
   *
   * A session already bound in this context is kept: a command's
   * runtime reaching `ws.vfs` stays in its own session, and a kernel
   * mount serving one session keeps that one, so the entry point never widens
   * a caller's view. A session another workspace bound is the
   * exception: its hides and grants describe that workspace, so an
   * embedder callback reaching this entry point from inside the other's line
   * runs as the session it asked for, judged by this workspace's own
   * profile. Otherwise the named session is bound the way `shell`
   * binds it.
   *
   * On the fallback storage (no task isolation) the newest live frame
   * may be another task's, so a facade that names its session binds it
   * rather than trusting an ambient one; only the unnamed entry point (`ws.vfs`,
   * `ws.dispatch`) keeps whatever is bound there, which is what a
   * command's runtime reaching it relies on.
   */
  private bindSession<T>(
    sessionId: string | null,
    run: (bound: SessionState | null) => Promise<T>,
  ): Promise<T> {
    return serving(async () => {
      if (this.ambientFor(sessionId) !== null) return run(null)
      // The full hydration path, discovery record first: a workspace
      // attached to a shared store adopts the persisted default session's
      // id there, and binding before that would run as a freshly minted,
      // unrestricted default instead.
      await this.ensureSessionsLoaded()
      const session = this.sessionManager.get(sessionId ?? this.sessionManager.defaultId)
      return setCurrentSession(session, () => run(session), { owner: this.sessionManager })
    })
  }

  /**
   * The session a facade's call would run as, as `bindSession` picks it;
   * null for one not loaded yet. Mirrors Python's `_facade_session`.
   */
  private facadeSession(sessionId: string | null): SessionState | null {
    const wanted = sessionId ?? this.sessionManager.defaultId
    return (
      this.ambientFor(sessionId) ??
      (this.sessionManager.has(wanted) ? this.sessionManager.get(wanted) : null)
    )
  }

  /**
   * What the session a facade's call would run as sees. A session not loaded
   * yet answers with the default profile's, which every session starts from.
   * Mirrors Python's `_facade_visibility`.
   */
  private facadeVisibility(sessionId: string | null): Visibility | null {
    const found = this.facadeSession(sessionId)
    if (found !== null) return found.visibility
    return this.sessionManager.defaultProfile?.visibility ?? null
  }

  /** The ambient session the dispatcher keeps for a facade, or null. */
  private ambientFor(sessionId: string | null): SessionState | null {
    const ambient = getCurrentSessionUnlessForeign(this.sessionManager)
    if (ambient !== null && (sessionId === null || asyncContextIsolatesTasks)) return ambient
    return null
  }

  async dispatch(
    name: string,
    path: string,
    args: readonly unknown[] = [],
    kwargs: OpKwargs = {},
  ): Promise<unknown> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    // Runs as the default session unless one is bound, like `ws.vfs`.
    return this.bindSession(null, () => this.dispatchInternal(name, path, args, kwargs))
  }

  private async dispatchInternal(
    name: string,
    path: string,
    args: readonly unknown[] = [],
    kwargs: OpKwargs = {},
    dispatch: DispatchFn = this.dispatcher.dispatch,
  ): Promise<unknown> {
    // The Dispatcher owns the whole pipeline: pre-dispatch
    // initialization (namespace load, pending drift checks), symlink
    // follow, resolution (its resolveFn is resolveInternal, so lazy
    // open and mount grants happen there), cache read-through, mode
    // enforcement, per-op commandLimits on the executing mount,
    // revisions, overlay stat, and post-write invalidation. The same
    // single path Python's Workspace.dispatch delegates to.
    const [result] = await dispatch(name, PathSpec.fromStrPath(path), args, kwargs)
    return result
  }

  async resolve(path: string): Promise<[VFS, PathSpec, MountMode]> {
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    return this.resolveInternal(path)
  }

  private async resolveInternal(path: string): Promise<[VFS, PathSpec, MountMode]> {
    if (this.closed) {
      throw new Error('Workspace is closed')
    }
    const result = this.registry.resolve(path)
    await this.registry.mountFor(path).ensureReady()
    return result
  }

  /**
   * The `secrets:` declarations this workspace was built with.
   *
   * Read by the paths that rebuild a workspace from state: a snapshot
   * never carries the block, because it is the deployment's
   * credentials, so a same-process rebuild has to carry it across or
   * the restored pointers name instances the new workspace never heard
   * of.
   */
  get declaredSources(): Readonly<Record<string, SecretSource>> {
    return this.declaredSecretSources
  }

  /**
   * Fetch the managed names a tree a mount serves reads. The line's own fill
   * cannot tell which mount's tree a head word reaches, since a `cd` before
   * it on the line picks another, so the executor asks here once it has
   * picked the mount. Like the line's fill, a failed fetch throws
   * SecretsError. Mirrors Python's `Workspace._fill_tree_env`.
   */
  private async fillTreeEnv(session: SessionState, names: ReadonlySet<string>): Promise<void> {
    if (names.size > 0 && this.sessionManager.hasManagedEnv) {
      await fillEnv(session, names, await this.secretSources())
    }
  }

  /**
   * The declared source instances, built once.
   *
   * Deferred rather than done in the constructor because building one
   * reads its bootstrap pointers, and a dotenv file is I/O. The first
   * line that fills pays for it; every later line reads the table.
   * Resolution touches only the process env and dotenv files, never a
   * remote store, so a failure here is a bad declaration and rightly
   * fails every line, while an unreachable store still fails only the
   * names that want it.
   */
  private async secretSources(): Promise<Readonly<Record<string, ResolvedSource>>> {
    if (this.secretSourcesBuilt !== null) return this.secretSourcesBuilt
    // The in-flight resolution is cached, not just its result: two
    // sessions filling concurrently would both find the memo empty
    // across the await and read every bootstrap source twice, and a
    // rotation between the two reads would leave the loser's config on
    // one of the lines. Cleared either way, so a failed resolution is
    // retried by the next line rather than pinned forever.
    const pending = this.secretSourcesPending ?? resolveSources(this.declaredSecretSources)
    this.secretSourcesPending = pending
    let built
    try {
      built = await pending
    } finally {
      this.secretSourcesPending = null
    }
    this.secretSourcesBuilt = built
    return built
  }

  /** Everything the module-level executor needs, assembled from this workspace. */
  private executeEnv(): ExecuteEnv {
    return {
      meta: this.meta,
      drift: this.drift,
      statFn: (p) => this.dispatchInternal('stat', p, [], { index: new ListingCheckStore() }),
      namespace: this.namespace,
      sessions: this.sessionManager,
      registry: this.registry,
      dispatcher: this.dispatcher,
      observer: this.observer,
      records: this.opLog,
      jobTable: this.jobTable,
      lineTable: this.lineTable,
      runtimes: this.runtimeWorld,
      router: this.router,
      secretSources: () => this.secretSources(),
      execute: (cmd, opts) => this.executeInternal(cmd, opts),
    }
  }

  /** @internal */
  codeShell(
    sessionId: string,
    command: string,
    machine: string,
    control: CodeControl,
  ): Promise<ShellExecution> {
    const lineHandle = new LineHandle(newLineId(this.ids), sessionId, command, undefined, () =>
      this.clock.now(),
    )
    lineHandle.codeControl = control
    return this.shell(command, { sessionId, machine, stream: true, lineHandle })
  }

  shell(command: string, options: ExecuteOptions & { stream: true }): Promise<ShellExecution>
  shell(command: string, options?: ExecuteOptions & { stream?: false }): Promise<ExecuteResult>
  shell(command: string, options: ExecuteOptions): Promise<ExecuteResult | ShellExecution>
  async shell(
    command: string,
    options: ExecuteOptions = {},
  ): Promise<ExecuteResult | ShellExecution> {
    if (options.stream && options.sink !== undefined)
      throw new Error('stream and sink are mutually exclusive')
    if (
      !options.stream &&
      (options.sink !== undefined ||
        options.evaluation !== undefined ||
        options.lineHandle !== undefined)
    )
      return this.runShell(command, options)
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const stdin = callersOwn(options.stdin)
    const execution = new ShellExecution(
      (sink, signal, lineHandle) =>
        this.runShell(command, {
          ...options,
          ...(stdin === undefined ? {} : { stdin }),
          stream: false,
          sink,
          signal,
          lineHandle,
        }),
      options.lineHandle ??
        new LineHandle(
          newLineId(this.ids),
          options.session?.sessionId ?? options.sessionId ?? this.defaultSessionId,
          command,
          undefined,
          () => this.clock.now(),
        ),
      options.signal,
      this.io.bufferBytes,
    )
    if (options.stream) {
      this.shellExecutions.add(execution)
      execution.onSettled(() => {
        this.shellExecutions.delete(execution)
      })
      return execution
    }
    return execution.collect()
  }

  private runShell(command: string, options: ExecuteOptions): Promise<ExecuteResult> {
    return this.runTopLevel(options.sessionId, options.signal, (signal) =>
      this.executeInternal(command, { ...options, signal }),
    )
  }

  /** @internal Admit and track a shell line or a direct MCP call until it settles. */
  async runTopLevel<T>(
    sessionId: string | undefined,
    cancel: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    // The top-level entry point, so it shuts as soon as a close starts. A line that
    // got in after `jobTable.killAll()` could submit a background job that
    // teardown then never stops, and mounts would close under it. The
    // internal dispatch path stays open, which is what the journal replay
    // uses.
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    // A top-level line also answers the workspace's own stop, set by
    // `cancel`; nested lines take the internal path and inherit it. It is
    // listed before it waits out a capture, so `cancel` reaches it queued;
    // a capture waits only for the lines it let in.
    const stop = new AbortController()
    let settle = (): void => undefined
    const ended = new Promise<void>((resolve) => {
      settle = resolve
    })
    this.lineStops.set(stop, { sessionId, ended })
    const signal = cancel === undefined ? stop.signal : AbortSignal.any([cancel, stop.signal])
    try {
      while (this.capturing) await abortable(this.admitting, signal)
      this.admitted.add(stop)
      return await serving(() => bindCaller({ ...currentCaller(), stop }, () => run(signal)))
    } finally {
      this.lineStops.delete(stop)
      this.admitted.delete(stop)
      settle()
    }
  }

  /**
   * Cancel the top-level lines running or queued in a session, or in
   * every session when `sessionId` is undefined. What Ctrl-C does to a
   * foreground line, for every entry point at once: HTTP jobs, SSH and codex
   * lines and SDK callers alike reject with the abort error, their `$?`
   * left as they found it. Resolves once those lines have ended, so the
   * session is quiet; a line cancelling its own session is stopped but
   * not waited for. Returns how many lines were cancelled.
   */
  async cancel(sessionId?: string): Promise<number> {
    const own = currentCaller().stop
    const hit = [...this.lineStops].filter(
      ([, line]) =>
        sessionId === undefined || (line.sessionId ?? this.defaultSessionId) === sessionId,
    )
    const cancelled = hit.filter(([stop]) => !stop.signal.aborted).length
    for (const [stop] of hit) stop.abort()
    await Promise.all(hit.filter(([stop]) => stop !== own).map(([, line]) => line.ended))
    return cancelled
  }

  /**
   * End a session's lines as a dropped terminal ends its foreground job:
   * each process the session runs gets SIGHUP (`HANGUP_SIGNAL`), so a
   * program on a machine stops as a hangup stops it, sparing what left its
   * session, then the lines are cancelled as `cancel` cancels them. A
   * runner `setsid` made the leader of a session of its own (`leader`) left
   * it, so it keeps running. Returns how many lines were cancelled.
   */
  async hangup(sessionId: string): Promise<number> {
    for (const runner of this.processTable.live()) {
      if (runner.record.sessionId === sessionId && (runner.record.leader ?? null) === null) {
        runner.terminate(HANGUP_SIGNAL)
      }
    }
    return this.cancel(sessionId)
  }

  /**
   * Run `capture` while new top-level lines wait and the running ones have
   * ended. A capture (a snapshot, a copy, a clone) reads disk files after
   * its state names them, so what it reads is the revision the lines left.
   * Lines still running after `seconds` reject it with EBUSY; cancel them
   * first to capture at once. The caller's own line is not waited for, and
   * captures take turns.
   */
  async quiesced<T>(capture: () => Promise<T>, seconds = QUIESCE_SECONDS): Promise<T> {
    const previous = this.captures
    let finished = (): void => undefined
    this.captures = new Promise<void>((resolve) => {
      finished = resolve
    })
    await previous
    let reopen = (): void => undefined
    this.admitting = new Promise<void>((resolve) => {
      reopen = resolve
    })
    this.capturing = true
    try {
      const own = currentCaller().stop
      const waited = ([stop]: [AbortController, unknown]): boolean =>
        stop !== own && this.admitted.has(stop)
      const running = [...this.lineStops].filter(waited).map(([, line]) => line.ended)
      if (this.writes > 0) running.push(this.writesIdle)
      if (running.length > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<true>((resolve) => {
          timer = setTimeout(() => {
            resolve(true)
          }, seconds * 1000)
        })
        const busy = await Promise.race([Promise.all(running).then(() => false), late])
        clearTimeout(timer)
        if (busy) {
          const pending = [...this.lineStops].filter(waited).length + (this.writes > 0 ? 1 : 0)
          throw Object.assign(
            new Error(`workspace busy: ${String(pending)} line(s) or write(s) still running`),
            { code: 'EBUSY' },
          )
        }
      }
      return await capture()
    } finally {
      this.capturing = false
      reopen()
      finished()
    }
  }

  /**
   * Hold a write while a capture reads, unless its line is waited for. A
   * write from a running top-level line passes: the capture waits for that
   * line. Any other (an entry point's file op, SFTP, FUSE, a background job) waits
   * for the capture to finish, and counts as under way until it ends, so a
   * capture that starts waits it out.
   */
  private async admitWrite<T>(write: () => Promise<T>): Promise<T> {
    // Without task-isolated context a running line's write looks like
    // anyone's, and holding it would stall the capture waiting on that
    // line; such hosts have no SFTP or FUSE entry point to hold, so writes pass.
    if (!asyncContextIsolatesTasks) return write()
    const { stop: line, writeHeld } = currentCaller()
    if (writeHeld || (line !== null && this.admitted.has(line))) {
      return write()
    }
    while (this.capturing) await this.admitting
    if (this.writes++ === 0) {
      this.writesIdle = new Promise<void>((resolve) => {
        this.settleWrites = resolve
      })
    }
    try {
      return await bindCaller({ ...currentCaller(), writeHeld: true }, write)
    } finally {
      if (--this.writes === 0) this.settleWrites()
    }
  }

  /**
   * Kill the background jobs and runners a session started, or every
   * session's when `sessionId` is undefined: what `kill` does to
   * `cmd &` jobs, leaving the session open. Runners outside the job list
   * (a runtime's spawned process) are stopped too. Returns how many jobs
   * and runners were stopped.
   */
  async kill(sessionId?: string): Promise<number> {
    if (sessionId !== undefined) await this.jobTable.sync(sessionId)
    const jobs =
      sessionId === undefined
        ? this.jobTable.allRunningJobs()
        : this.jobTable.runningJobs(sessionId)
    let killed = 0
    for (const job of jobs) {
      if (await this.jobTable.kill(job.id, job.sessionId)) killed += 1
    }
    for (const runner of this.processTable.live()) {
      if (sessionId !== undefined && runner.record.sessionId !== sessionId) continue
      if (runner.terminate()) killed += 1
    }
    return killed
  }

  private async executeInternal(command: string, options: ExecuteOptions): Promise<ExecuteResult> {
    // A line admitted before close may still recurse through eval/source/$(),
    // but no continuation can start after teardown has finished.
    if (this.closed) throw new Error('Workspace is closed')
    if (
      options.handed === undefined &&
      options.session === undefined &&
      (options.cwd !== undefined || options.env !== undefined)
    ) {
      return this.runBeside(command, options)
    }
    return this.serializeLine(
      options.sessionId,
      options.signal,
      () => executeLine(this.executeEnv(), command, options),
      options.session,
      options.lineHandle,
    )
  }

  /**
   * Run a line given a cwd or env of its own as a subshell of the session,
   * beside the session's other lines rather than after them.
   *
   * Beside them on the workspace's event loop, not in another OS process:
   * each line is a task that hands the loop over whenever it waits, so an
   * agent's quick line runs while its long one waits on its runtime:
   *
   *     python3 train.py  [running ==========================] done
   *     nvidia-smi          [runs]
   *
   * As `( ... )` does, it runs on a fork of the session, so what it changes
   * stays on the fork; its jobs are its own, which its `wait` waits on, a
   * callback fired in it included; it has its own entry in the workspace's
   * process table (`ps`, `kill`); and its status is the session's `$?` once
   * it ends. It writes to a terminal of its own, as a typed line does to its
   * session's: it answers with what waited on the session's terminal first,
   * unless a line of the session runs to answer with it, then with what it
   * and its jobs write; once it ends, what its jobs still write goes on to
   * the session's terminal, without the line waiting for it to be taken. A
   * line nested in one of the session's (a host callback fired mid-line)
   * continues in that line instead, as `serializeLine` runs it.
   *
   * @param command the line.
   * @param options the caller's options, with the `cwd` or `env`.
   */
  private async runBeside(command: string, options: ExecuteOptions): Promise<ExecuteResult> {
    const ambient = asyncContextIsolatesTasks ? getCurrentSessionFor(this.sessionManager) : null
    if (
      ambient !== null &&
      (options.sessionId === undefined || options.sessionId === ambient.sessionId)
    ) {
      return executeLine(this.executeEnv(), command, options)
    }
    await abortable(this.ensureSessionsLoaded(), options.signal)
    if (this.isShuttingDown()) throw new Error('Workspace is closed')
    const source = this.sessionManager.get(options.sessionId ?? this.sessionManager.defaultId)
    const session = forkForCall(source, options.cwd, options.env)
    session.processId = null
    session.jobTable = this.jobTable.child()
    session.tty = new Terminal()
    if (!this.lineLock.held(source.sessionId)) {
      session.tty.chunks = source.tty.chunks
      session.tty.held = source.tty.held
      source.tty.chunks = []
      source.tty.held = 0
    }
    let result: ExecuteResult
    try {
      result = await executeLine(this.executeEnv(), command, {
        ...options,
        session,
        tty: session.tty,
      })
    } finally {
      session.tty.handOver(source.tty)
    }
    // Stamped in a frame of its own, so the status is never credited to a
    // line still waiting on the session: where tasks share one frame stack
    // (a browser) that line's frame is live here too, and its abort would
    // put back what it found over this status.
    await runWithLineAbort(options.signal, [source], Symbol('line'), () => {
      recordStatus(source, result.exitCode)
      return Promise.resolve()
    })
    return result
  }

  /**
   * Run one line of a session at a time, as one bash process does.
   *
   * Two top-level lines on one session share its env, cwd and `$?`, so
   * letting them interleave hands one line the loop variable the other
   * just set: two `for f` loops both exit 0 and both print the other's
   * values. A nested line (`eval`, `source`, `$()`, `xargs`, a host
   * callback fired mid-line) is the same shell continuing and runs
   * inline: it already holds the session, and waiting on itself would
   * deadlock. Evaluators carry their session explicitly. Ambient re-entry
   * is accepted only with task-local storage, just as in `executeLine`:
   * the fallback's newest binding may belong to another call. Host callbacks
   * use their invocation's explicitly bound shell entry point on the fallback.
   *
   * @param sessionId the session named by the caller, or undefined for
   *   the default.
   * @param run the line, started only once the session is held.
   */
  private async serializeLine<T>(
    sessionId: string | undefined,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
    session?: SessionState,
    line?: LineHandle,
  ): Promise<T> {
    if (session !== undefined) return run()
    const ambient = asyncContextIsolatesTasks ? getCurrentSessionFor(this.sessionManager) : null
    if (ambient !== null && (sessionId === undefined || sessionId === ambient.sessionId)) {
      return run()
    }
    // Hydrate first: a workspace on a shared store adopts the persisted
    // default id there, and a key taken before that names a session no
    // later line would wait on.
    await abortable(this.ensureSessionsLoaded(), signal)
    const key = sessionId ?? this.sessionManager.defaultId
    // The line is listed as waiting from here, and ended as stopped, or
    // with the error, should it fail before it ends, as a line refused the
    // workspace's lease does.
    if (line !== undefined) this.lineTable.start(line)
    try {
      return await this.lineLock.withLock(
        key,
        async () => {
          // Consecutive short lines can otherwise stay in microtasks forever,
          // keeping each line's weak signal references alive until the next turn.
          const turn = this.lineBudget.run()
          if (turn !== undefined) {
            await turn
            if (signal?.aborted) throw makeAbortError(signal)
          }
          if (this.isShuttingDown()) throw new Error('Workspace is closed')
          return run()
        },
        signal,
      )
    } catch (err) {
      if (line !== undefined) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          line.stop(LINE_STOP_SIGNAL)
          line.end(128 + LINE_STOP_SIGNAL)
        } else {
          line.end(null, err instanceof Error ? `${err.name}: ${err.message}` : String(err))
        }
      }
      throw err
    }
  }

  /**
   * Serialize this workspace to a tar: its bytes, or with a target the
   * file it is written to, or with `s3` that key of an S3-like store.
   *
   * @returns The tar's bytes, or with a target its size.
   */
  snapshot(): Promise<Uint8Array>
  snapshot(target: string, options?: { s3?: S3Config }): Promise<number>
  async snapshot(target?: string, options: { s3?: S3Config } = {}): Promise<Uint8Array | number> {
    const tar = await serving(() => writeSnapshot(this, target, options))
    return target === undefined || typeof tar === 'number' ? tar : tar.byteLength
  }

  /**
   * Reconstruct a workspace from a snapshot tar: a file, its bytes, or
   * with `s3` a key of an S3-like store.
   */
  static async load<T extends typeof Workspace>(
    this: T,
    source: string | Uint8Array,
    options: WorkspaceOptions & {
      s3?: S3Config
      maxSnapshotBytes?: number
      maxSnapshotEncodedBytes?: number
    } = {},
    overrides: Record<string, VFS | Mount> = {},
    toolOverrides: ToolOverrides = {},
  ): Promise<InstanceType<T>> {
    const { s3, maxSnapshotBytes, maxSnapshotEncodedBytes, ...rest } = options
    // A tar file's disk mount files are staged on disk, not held in
    // memory, until the restored mounts have copied them in.
    const staging = typeof source === 'string' && s3 === undefined ? await makeStagingDir() : null
    try {
      // The store is the loader's to reach, not the workspace's: a rule
      // bound to the restore leaves the read of its tar alone.
      const state = (await runWithNetwork(null, () =>
        readSnapshot(source, {
          ...(maxSnapshotBytes !== undefined ? { maxBytes: maxSnapshotBytes } : {}),
          ...(maxSnapshotEncodedBytes !== undefined
            ? { maxEncodedBytes: maxSnapshotEncodedBytes }
            : {}),
          ...(s3 !== undefined ? { s3 } : {}),
          ...(staging !== null ? { staging } : {}),
        }),
      )) as WorkspaceStateDict
      return await this.fromState(state, rest, overrides, toolOverrides)
    } finally {
      if (staging !== null) await removeDir(staging)
    }
  }

  static async fromState<T extends typeof Workspace>(
    this: T,
    state: WorkspaceStateDict,
    options: WorkspaceOptions = {},
    overrides: Record<string, VFS | Mount> = {},
    toolOverrides: ToolOverrides = {},
  ): Promise<InstanceType<T>> {
    const ws = await this._fromState(state, options, overrides, toolOverrides)
    try {
      await ws.installFingerprints(state, options.driftPolicy ?? DriftPolicy.STRICT)
    } catch (err) {
      await ws.close().catch((closeError: unknown) => {
        logger.debug?.(`restore not closed: ${String(closeError)}`)
      })
      throw err
    }
    return ws
  }

  /**
   * Build the VFS a saved mount names, or null when this package
   * cannot. Core holds no VFS registry, so it never can; the node
   * and browser workspaces answer through theirs (`buildVfs`), which
   * is what lets `load` rebuild a registered custom backend from its
   * `type` the way Python's loader does, instead of substituting an
   * empty RAMVFS.
   */
  protected static buildSavedVfs(_entry: MountSnapshot): Promise<VFS | null> {
    return Promise.resolve(null)
  }

  protected static async _fromState<T extends typeof Workspace>(
    this: T,
    state: WorkspaceStateDict,
    options: WorkspaceOptions = {},
    overrides: Record<string, VFS | Mount> = {},
    toolOverrides: ToolOverrides = {},
    shared: ReadonlySet<string> = new Set(),
  ): Promise<InstanceType<T>> {
    checkFormatVersion(state)
    const rebuilt = await withRebuiltMounts(state, overrides, (m) => this.buildSavedVfs(m))
    // The caller's own overrides, named before the rebuilds are merged
    // in: past this point the two are one map, and only these are a
    // backend other than the one the snapshot saved.
    const args = await buildMountArgs(
      state,
      rebuilt,
      await resolveToolOverrides(state, toolOverrides, options.secrets),
      new Set(Object.keys(overrides).map(normDir)),
    )
    // The Mounts ride through whole; flattening them to [vfs, mode]
    // here is what would drop the restored read policy.
    const mounts: Record<string, MountSpec> = { ...args.mountArgs }
    // A caller's mode reaches a restored scratch root, as it does one the workspace adds.
    const root = args.mountArgs['/']
    if (args.anchored === true && root !== undefined && options.mode !== undefined) {
      mounts['/'] = new Mount(root.vfs, { ...root.options, mode: options.mode })
    }
    // The saved write default wins; an option naming another is refused.
    const asked = options.write !== undefined ? coerceWritePolicy(options.write) : undefined
    if (asked !== undefined && asked !== args.writeDefault) {
      throw new WritePolicyError(
        `Workspace.fromState: the workspace was saved write: ${args.writeDefault}; ` +
          `the options ask write: ${asked}`,
      )
    }
    const recorded = options.profiles === undefined
    const builtForState = recorded && options.profile === undefined
    checkRestoredSync(args, state, recorded, builtForState)
    const mergedOptions: WorkspaceOptions = {
      io: args.io,
      maxMemory: args.maxMemory,
      maxEnv: args.maxEnv,
      maxBodyBytes: args.maxBodyBytes,
      network: args.network,
      systemTime: args.systemTime,
      codeMode: args.codeMode,
      codeModeLimits: args.codeModeLimits,
      ...(args.cache !== null ? { cache: args.cache } : {}),
      sessionId: args.defaultSessionId,
      ...(args.tools !== undefined ? { tools: args.tools } : {}),
      commandLimits: args.commandLimits,
      processes: args.processes,
      ...options,
      // The state's profile table is taken once the workspace is built
      // (`adoptProfiles`); a caller's own table brings its own default.
      ...(recorded ? { profile: null } : {}),
      write: args.writeDefault,
    }
    const ws = new this(mounts, mergedOptions) as InstanceType<T>
    if (args.anchored === true) {
      ws.syntheticRootAnchor = true
      const root = ws.registry.rootMount
      if (root !== null) ws.registry.anchorRoot(root)
    }
    for (const override of Object.values(overrides)) {
      ws.sharedMounts.add(override instanceof Mount ? override.vfs : override)
    }
    // A caller's own profile table or default is a document the state did
    // not record, so the restored sessions keep the narrowing it gave
    // them, as a checkout's do, rather than the recorded one.
    try {
      if (recorded) {
        ws.adoptProfiles(
          args.profiles,
          options.profile === undefined ? args.profile : options.profile,
          options.profile != null,
        )
      }
      await applyStateDict(ws, state, {
        builtForState,
        shared,
      })
    } catch (err) {
      // A refused restore closes what it started, a profile program's
      // runtime among them, and lets go of the clocks.
      await ws.close().catch((closeError: unknown) => {
        logger.debug?.(`restore not closed: ${String(closeError)}`)
      })
      throw err
    }
    return ws
  }

  async copy(options: WorkspaceOptions = {}): Promise<this> {
    return serving(() => this.quiesced(() => this.copyQuiesced(options)))
  }

  private async copyQuiesced(options: WorkspaceOptions): Promise<this> {
    // Mirrors Python's Workspace.copy(): remote-backed mounts (Redis, S3,
    // GDrive — with redacted config) are reused; local mounts (RAM, Disk)
    // are reconstructed from snapshot state. Uses _fromState directly (no tar
    // round-trip, no drift install) like Python's `type(self)._from_state`.
    const state = await toStateDict(this)
    for (const mount of this.registry.allMounts()) {
      const saved = state.mounts.find((entry) => entry.prefix === mount.prefix)
      if (saved?.index_config != null) saved.index_config = indexConfigDump(mount.indexConfig, true)
    }
    const opts: WorkspaceOptions = {
      // Every restored mount keeps its saved mode, the scratch root
      // included, unless the caller names one.
      ...(options.mode !== undefined ? { mode: options.mode } : {}),
      io: options.io ?? this.io,
      // The copy stays under the host's ceilings, as a server clone does.
      ceilings: options.ceilings ?? this.registry.ceilings,
      // The declarations travel with the copy the way a live CLI
      // install does: an env pointer restores from state naming its
      // instance, and without the block the copy would answer the
      // first read with "unknown secrets source". Policy instances and
      // the route policy stay behind: a policy is a live host object whose
      // state two workspaces must not share, and the route names machines
      // the copy does not carry; the runtimes built from a machines: entry
      // are rebuilt. The policy functions travel, the host's code as a CLI's
      // spec is. A caller's own profile table brings its own default.
      secrets: options.secrets ?? this.declaredSecretSources,
      ...(options.connections !== undefined ? { connections: options.connections } : {}),
      machines: options.machines ?? this.runtimeWorld.specs(),
      policyFunctions: options.policyFunctions ?? this.policyFunctions,
      clock: options.clock ?? this.clock,
      ids: options.ids ?? this.ids,
      ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
      ...(options.commandLimits !== undefined ? { commandLimits: options.commandLimits } : {}),
      ...(options.network !== undefined ? { network: options.network } : {}),
      ...(options.systemTime !== undefined ? { systemTime: options.systemTime } : {}),
      ...(options.profiles != null ? { profiles: options.profiles, profile: null } : {}),
      ...(options.profile != null ? { profile: options.profile } : {}),
    }
    const overrides = reusableMounts(this.registry.allMounts(), state)
    // A shared mount keeps the client it connected under this workspace's
    // network, so a copy held to another rule cannot share it.
    const shared = Object.keys(overrides)
    if (
      shared.length > 0 &&
      options.network !== undefined &&
      !sameNetwork(options.network, this.networkSetting)
    ) {
      throw new Error(
        `copy: ${shared.join(', ')} keep this workspace's connections; ` +
          'a copy under another network cannot share them',
      )
    }
    const toolOverrides = reusableTools(this)
    const Ctor = this.constructor as typeof Workspace
    return (await Ctor._fromState(
      state,
      opts,
      overrides,
      toolOverrides,
      new Set(Object.keys(overrides)),
    )) as this
  }

  async close(): Promise<void> {
    // Re-entry is guarded by the in-flight promise, not by flipping `closed`
    // up front. A runtime still replaying its journal has to see an open
    // workspace or its final writes fail, and an interrupted python program
    // loses its last mutations. Python guards the same way,
    // with `_close_lock`, and sets its flags once teardown is done.
    // Awaiting the memoized attempt rather than short-circuiting on `closed`
    // keeps every caller told: teardown runs once, and if it raised, each
    // caller sees why instead of the second one reading success.
    this.closing ??= this.runClose(false)
    await this.closing
  }

  /**
   * Close the workspace and delete its state from the store.
   *
   * Links, history, sessions and the metadata record all go, so a
   * workspace created later under this id starts empty. `close` keeps
   * them, which is how a daemon's workspace survives a restart. Throws
   * when the workspace was closed first: that closed the stores its
   * state lives in, so nothing was deleted.
   */
  async delete(): Promise<void> {
    this.closing ??= this.runClose(true)
    await this.closing
    if (!this.stateDropped) throw new Error('workspace was closed before delete; its state is kept')
  }

  /**
   * Close the workspace as `close` does, then pause its machines; the
   * others are only disconnected, and the state is kept. `machines` names
   * the machines to pause by their `machines` names, whatever their config
   * says; without it, those whose config asks pause
   * (`onPause: 'pause'`). Throws, closing nothing, when `machines` names a
   * machine the workspace lacks; throws after closing when the workspace
   * was closed first, which left its machines running, or when an earlier
   * pause closed it without pausing a machine this one names.
   */
  async pause(options: { machines?: readonly string[] } = {}): Promise<void> {
    const table = this.machineTable
    const names = new Set(
      options.machines ?? table.names().filter((name) => table.get(name).configAsksToPause()),
    )
    for (const name of names) table.get(name)
    this.closing ??= this.runClose(false, names)
    await this.closing
    const paused = this.machinesPaused
    if (paused === null)
      throw new Error('workspace was closed before pause; its machines are running')
    const missed = [...names].filter((name) => !paused.has(name)).sort(compareCodePoints)
    if (missed.length > 0) {
      const listed = missed.map((name) => `'${name}'`).join(', ')
      throw new Error(`workspace already paused without pausing ${listed}`)
    }
  }

  private runClose(dropState: boolean, pause: ReadonlySet<string> | null = null): Promise<void> {
    return serving(() => this.tearDown(dropState, pause))
  }

  private async tearDown(dropState: boolean, pause: ReadonlySet<string> | null): Promise<void> {
    this.#connections.close()
    await this.codeCells.close()
    const executions = [...this.shellExecutions]
    for (const execution of executions) execution.cancel()
    const registrations = [...this.registrations]
    for (const [controller] of registrations) controller.abort()
    const executionResults = await Promise.allSettled(
      executions.map((execution) => execution.close()),
    )
    await Promise.allSettled(registrations.map(([, running]) => running))
    this.toolsChanged()
    this.toolListeners.clear()
    const executionErrors: unknown[] = []
    for (const result of executionResults)
      if (result.status === 'rejected') {
        const error: unknown = result.reason
        executionErrors.push(error)
      }
    // A discovery record write in flight lands before teardown drops the
    // state or closes the store, and so does a pass finishing the landings a
    // crash cut off: a waiter that gave up on it (an aborted line) leaves it
    // running, and it writes through the mounts teardown closes.
    await Promise.allSettled([this.metaWrite, this.landingsFinished])
    this.stateDropped = dropState
    this.machinesPaused = pause
    try {
      await closeWorkspace({
        sessions: this.sessionManager,
        events: this.eventManager,
        cache: this.cache,
        ownsStateStore: this.ownsStateStore,
        stateStore: this.stateStoreInternal,
        closers: [
          () =>
            executionErrors.length > 0
              ? Promise.reject(
                  new AggregateError(executionErrors, 'shell execution cleanup failed'),
                )
              : Promise.resolve(),
          () => this.sessionManager.settle(),
          () => this.scriptPolicy.close(),
          ...this.closers.splice(0),
        ],
        settleObserver: () => this.observer.settle(),
        jobTable: this.jobTable,
        registry: this.registry,
        sharedMounts: this.sharedMounts,
        dropState,
        workspaceId: this.workspaceId,
        planes: this.planes,
        machineMemory: this.meta,
      })
    } finally {
      // Teardown has run either way, and `closing` is memoized, so it will
      // not run again. The guards that only read `closed` are the ones that
      // stop a settled runner resuming onto a released VFS, so a
      // teardown that raises must still close the entry point behind it.
      this.closed = true
      this.registry.releaseClocks()
    }
  }
}

/**
 * One session's entry points, bound together.
 *
 * `shell` runs a line as the session, `vfs` is the file API run as it,
 * `tools` the agent tools over both and `explain` the same entry points as a dry
 * run, so a host holds one object per agent and every entry point answers under the same profile:
 * hides, mount
 * modes, grants and standing decisions. Nothing is stored here; the session record stays with the
 * session manager and `state` reads it. Obtained from
 * `Workspace.session`, which creates the session or adopts it. A null id
 * is the workspace's default session as it is when each call runs, the
 * way `ws.vfs` and `ws.shell` follow it when a snapshot load or an attach
 * re-keys it.
 */
export class Session {
  private readonly ws: Workspace
  private readonly id: string | null

  constructor(ws: Workspace, sessionId: string | null) {
    this.ws = ws
    this.id = sessionId
  }

  get sessionId(): string {
    return this.id ?? this.ws.defaultSessionId
  }

  /** The session record: cwd, env, modes, hides, decisions. */
  get state(): SessionState {
    return this.ws.getSession(this.sessionId)
  }

  /** The workspace's decisions, which this session's asked commands and ops are recorded in. */
  get decisions(): Decisions {
    return this.ws.decisions
  }

  /** The workspace's mounts, which the session's profile narrows. */
  mounts(): readonly MountEntry[] {
    return this.ws.mounts()
  }

  /** Whose code mode a program's functions answer as. */
  get codeMode(): CodeMode {
    return this.ws.codeMode
  }

  get codeModeLimits(): CodeModeLimits {
    return this.ws.codeModeLimits
  }

  /** @internal */
  callStructured(
    fn: ToolFunction,
    args: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): Promise<Record<string, JsonValue>> {
    return this.ws.runTopLevel(this.sessionId, signal, (stop) => {
      const session = this.state
      return setCurrentSession(
        session,
        () => directStructured(this.ws.registry, session, fn, args, stop),
        { owner: this.ws.sessionManager },
      )
    })
  }

  /** @internal */
  toolCatalog(): ToolEntry[] {
    return toolCatalog(this.ws.registry, this.state, this.codeRuntimes())
  }

  /** The functions this session can discover, as in SKILL.md, for programs, MCP or Codex programs. */
  toolFunctions(target: 'code' | 'mcp' | 'codex'): ReadonlyMap<string, ToolFunction> {
    return new Map([...this.boundTools(target)].map(([name, fn]) => [name, fn.snapshot()]))
  }

  private toolState(): SessionState | undefined {
    return this.ws.sessionManager.has(this.sessionId) ? this.state : undefined
  }

  /** @internal Resolve one call without filtering the entire catalog. */
  boundMcp(name: string): ToolFunction | undefined {
    const session = this.toolState()
    if (!session) return undefined
    const registry = this.ws.registry
    const fn = compiledTools(registry.tools).resolve('mcp').get(name)
    return fn && functionVisible(registry, session, fn) ? fn : undefined
  }

  /** @internal */
  boundTools(target: 'code' | 'mcp' | 'codex'): ReadonlyMap<string, ToolFunction> {
    const session = this.toolState()
    if (!session) return new Map()
    return visibleFunctions(
      this.ws.registry,
      session,
      compiledTools(this.ws.registry.tools).resolve(target),
    )
  }

  /**
   * The sandboxes this session can run inline code on. A stored session
   * reports the workspace's bindings until loaded. A shell function or an
   * active alias can replace an interpreter even on its own machine.
   */
  codeRuntimes(): readonly CodeRuntime[] {
    const bound = this.ws.codeRuntimes()
    if (bound.length === 0) return bound
    const session = this.toolState()
    if (!session) return bound
    const registry = this.ws.registry
    if (!registry.isExecAllowed(sessionAccess(session))) return []
    const aliases = expandingAliases(session)
    return bound.filter((runtime) => {
      const name = INTERPRETERS[runtime]
      return (
        !aliases.has(name) &&
        lookup(name, session, registry) !== Consumer.FUNCTION &&
        runs(name, session.commands)
      )
    })
  }

  /** The machine `code_execute` places a `runtime` program on. */
  codeMachine(runtime: CodeRuntime): string {
    return this.ws.codeMachine(runtime)
  }

  /** @internal */
  get codeCells(): CodeCells {
    return this.ws.codeCells
  }

  /** @internal */
  codeShell(command: string, machine: string, control: CodeControl): Promise<ShellExecution> {
    return this.ws.codeShell(this.sessionId, command, machine, control)
  }

  /** The file API run as this session. */
  get vfs(): Files {
    return this.id === null ? this.ws.vfs : this.ws.vfs.forSession(this.id)
  }

  /**
   * This session's calls explained instead of run, under the same names:
   * `explain.shell(line)`, `explain.vfs.<call>(...)`.
   */
  get explain(): Explainer {
    return new Explainer((line, sessionId) => this.ws.explain(line, sessionId), this.id, this.vfs)
  }

  /** The agent tools run as this session: one table per session, shared by every caller in the process. */
  get tools(): MirageToolOperations {
    return this.ws.sessionTools(this.id)
  }

  /**
   * Hydrate the workspace's sessions, so a stored one is known.
   *
   * @internal
   */
  loaded(): Promise<void> {
    return this.ws.ensureSessionsLoaded()
  }

  /**
   * The read history the session's agent tools share.
   *
   * @internal
   */
  reads(): Promise<FileVersionTracker> {
    return this.ws.sessionReads(this.id)
  }

  /** Run a shell line as this session; `Workspace.shell` with the session fixed. */
  shell(command: string, options: SessionExecuteOptions & { stream: true }): Promise<ShellExecution>
  shell(
    command: string,
    options?: SessionExecuteOptions & { stream?: false },
  ): Promise<ExecuteResult>
  shell(command: string, options: SessionExecuteOptions): Promise<ExecuteResult | ShellExecution>
  shell(
    command: string,
    options: SessionExecuteOptions = {},
  ): Promise<ExecuteResult | ShellExecution> {
    return this.ws.shell(command, this.id === null ? options : { ...options, sessionId: this.id })
  }

  /** The paths a pattern matches as this session; `Workspace.glob` with the session fixed. */
  glob(pattern: string): Promise<string[]> {
    return this.id === null ? this.ws.glob(pattern) : this.ws.glob(pattern, this.id)
  }
  /** Render this session's VFS Markdown, optionally at a virtual path. */
  vfsMd(path?: string | PathSpec): Promise<string> {
    return this.ws.vfsMd(path, { sessionId: this.sessionId })
  }

  /** Render this session's CLI skill, optionally at a virtual path. */
  skillMd(path?: string | PathSpec): Promise<string> {
    return this.ws.skillMd(path, { sessionId: this.sessionId })
  }
}
