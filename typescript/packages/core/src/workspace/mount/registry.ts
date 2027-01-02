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

import type { BackendClient } from '../../core/api/base.ts'
import { ListingBodies } from '../../core/api/responses.ts'
import { mutationLock } from '../../cache/file/io.ts'
import type { FileCacheMixin } from '../../cache/file/mixin.ts'
import type { Evicted, IndexConfig } from '../../cache/index/config.ts'
import { buildIndex } from '../../cache/index/factory.ts'
import { commandStarted } from '../../cache/index/scope.ts'
import type { IndexCacheStore } from '../../cache/index/store.ts'
import { CacheManager } from '../../cache/manager.ts'
import { STAGED_LIMIT } from '../../cache/staged/constants.ts'
import { Stage, StagedRoom } from '../../cache/staged/stage.ts'
import type { StagedFile } from '../../cache/staged/types.ts'
import { GENERAL_COMMANDS } from '../../commands/builtin/general/index.ts'
import { GENERIC_COMMANDS } from '../../commands/builtin/generic_bind/factory.ts'
import { leafOptions, walk } from '../../commands/cli/walk.ts'
import { parseCommand } from '../../commands/spec/parser.ts'
import {
  type Caller,
  currentCaller,
  effectivePathMode,
  sessionVisibility,
  strongestModeUnder,
} from '../../context/session_context.ts'
import { noMount } from '../../errors/fs.ts'
import { IOConfig } from '../../io/config.ts'
import type { MemoryBudget } from '../../io/memory.ts'
import {
  narrowed,
  networkLayer,
  networkRoutes,
  type NetworkRule,
  type NetworkSetting,
} from '../../io/network.ts'
import type { Observer } from '../../observe/observer.ts'
import { ALL_COMMANDS } from '../../policy/constants.ts'
import { type Decisions, MountRootPolicy, Policies } from '../../policy/index.ts'
import type { SessionProcesses } from '../../execution/process/session.ts'
import type { Runtime } from '../../runtime/base.ts'
import type { StoredValues } from '../../runtime/stored.ts'
import { CODE_MODE } from '../../runtime/constants.ts'
import { CodeModeLimits } from '../code_mode/config.ts'
import type { CodeMode, DispatchFn } from '../../runtime/types.ts'
import {
  type Ceilings,
  DEFAULT_READ_SPEC,
  FileChangeKind,
  Limit,
  MountMode,
  PathSpec,
  ReadPolicy,
  type ReadSpec,
  VFSName,
  WritePolicy,
} from '../../types.ts'
import { type Clock, SystemClock } from '../../utils/clock.ts'
import { parseLimit } from '../../utils/size.ts'
import { pathVisible } from '../../utils/hidden.ts'
import { type IdSource, SystemIdSource } from '../../utils/ids.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { normDir } from '../../utils/path.ts'
import { asyncContextIsolatesTasks } from '../../stdlib/contextvars.ts'
import { rstripSlash, stripSlash, compareCodePoints } from '../../stdlib/str.ts'
import type { VFS } from '../../vfs/base.ts'
import { BinViewVFS } from '../../vfs/bin/bin.ts'
import { DevIndex, DevVFS } from '../../vfs/dev/dev.ts'
import { DocumentVFS } from '../../vfs/document/document.ts'
import { HistoryViewVFS } from '../../vfs/history/history.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { SessionAccess } from '../../view/types.ts'
import { ToolRegistry } from '../tools/registry.ts'
import { lineFacts } from '../lookup/constants.ts'
import type { SessionState } from '../session/session.ts'
import type { MountRow } from '../types.ts'
import type { MountSyncConfig } from '../../machine/sync/types.ts'
import { RecentChanges, SERVED_BY } from '../../mount/changes.ts'
import { KERNEL_CACHE_SECONDS } from '../../mount/constants.ts'
import { backendCommands } from './backends.ts'
import { MountCommandAmbiguous, SharedStorageError, MountCommandUnsupported } from './errors.ts'
import { MountEntry, type MountEntryInit } from './mount.ts'
import { keepsVersions } from './write_policy.ts'
import { getLogger } from '../../utils/log.ts'
import { DEV_PREFIX } from './constants.ts'
import { MAX_BODY_BYTES } from '../../io/constants.ts'

// What the registry needs from a reconciler. Depending on this local
// interface (not the concrete Reconciler) keeps the dependency pointing down:
// `reconcile` imports the mount layer, not the other way round. The Reconciler
// satisfies it structurally.
interface ReadReconciler {
  mayServeListing(mount: MountEntry, folder: string, version: string | null): Promise<boolean>
  onGone(gone: readonly Evicted[], excluded?: readonly string[]): Promise<void>
}

const logger = getLogger('mirage.workspace.mount.registry')

// The dispatcher's landing of a unit's stage: all of it, or the files given.
type WriteOut = (stage: Stage, caller: Caller, files: readonly StagedFile[] | null) => Promise<void>

/**
 * The mount owning `path` by `ownerPrefix`'s rule, every lookup of a file call
 * going through it: a mount keeps its prefix in the form the rule compares.
 */
function owningMount(mounts: readonly MountEntry[], path: string): MountEntry | null {
  const target = normDir(path)
  let found: MountEntry | null = null
  for (const mount of mounts) {
    if (
      target.startsWith(mount.prefix) &&
      (found === null || mount.prefix.length > found.prefix.length)
    )
      found = mount
  }
  return found
}

export class MountRegistry {
  private readonly indexConfig: IndexConfig | undefined
  private readonly workspaceId: string | undefined
  // The most rows each RAM index it builds holds, from max_memory; null for
  // no bound.
  private readonly indexRows: number | null
  sessionProcesses?: (session: SessionState) => SessionProcesses
  // Fetches the managed names a tree a mount serves reads, once the executor
  // has picked that mount; the workspace sets it.
  fillEnv?: (
    session: SessionState,
    names: ReadonlySet<string>,
    signal?: AbortSignal,
  ) => Promise<void>
  observer: Observer | null = null
  private readonly mountList: MountEntry[]
  private ramStores: RAMVFS[] | null = null
  // Moves with every mount and unmount, so a copy of the mount list knows
  // when to take it again.
  private listVersion = 0
  // Each mount's nested prefixes until the mount table changes.
  private readonly excluded = new Map<string, readonly string[]>()
  // `mountRows`, built once per change to the mount list.
  private rowCache: MountRow[] | null = null
  readonly retiringMounts = new Map<VFS, Promise<void>>()
  readonly retiredMounts = new WeakSet<VFS>()
  private rootRef: MountEntry | null = null
  private anchor: MountEntry | null = null
  private defaultRead: ReadSpec = DEFAULT_READ_SPEC
  private defaultWrite: WritePolicy = WritePolicy.UNCONDITIONAL
  private cacheStore: FileCacheMixin | null = null
  private reconciler: ReadReconciler | null = null
  private dispatchFn: DispatchFn | null = null
  private dispatchAsFn: ((owner: SessionAccess) => DispatchFn) | null = null
  // The room every unit's stage holds its files in, and the dispatcher's
  // landing of a stage, wired in by the workspace.
  readonly stagedRoom = new StagedRoom(parseLimit(STAGED_LIMIT, 'staged_limit'))
  private writeOutFn: WriteOut | null = null
  // Workspace-level command -> runtime bindings (first listed capturer
  // wins), written by Runtimes beside runtimeEntries.
  runtimeBindings: Readonly<Record<string, Runtime | undefined>> = Object.create(null) as Record<
    string,
    Runtime
  >
  // The ordered runtime world, set by Runtimes at construction (the
  // live array, so add() keeps it fresh). The CLI script arm selects
  // an interpreter from it (a machine: pin or the script's language),
  // which the bindings map cannot answer: an entry behind another
  // capturer never binds a command.
  runtimeEntries: readonly Runtime[] = []
  commandLimits: Readonly<Record<string, Limit>> = {}
  // The workspace's max_memory, over the bytes its RAM mounts hold; null
  // for no cap.
  memory: MemoryBudget | null = null
  // The workspace's max_env, the bytes each session's shell state may hold;
  // null for no cap.
  maxEnv: number | null = null
  /** The host's ceilings, which hold what the workspace sets. */
  ceilings: Ceilings = {}
  bodyLimit = MAX_BODY_BYTES
  // The rule the workspace's connections are judged by; null for no limit.
  network: NetworkRule | null = null
  // The workspace's system_time on its clock, which what the agent sees
  // reads; null for the host's time.
  systemClock: Clock | null = null
  // The rule each profile's `network` narrows it to, by the layer it adds,
  // with the rule it narrowed.
  private readonly narrowed = new Map<string, [NetworkRule | null, NetworkRule | null]>()
  // What starts judging the process's connections, which the host sets: a
  // profile can narrow a workspace that limits nothing itself.
  private watch: (() => void) | null = null
  /** Refuses a session's `network` setting its host could not hold. */
  checkNetwork: ((setting: NetworkSetting | null) => void) | null = null
  // Command admission policies. Policies itself is a bare mechanism;
  // the registry hands it the POSIX mount-root rule (mount-root semantics
  // are mount semantics) and the document's deny rules, then user
  // policies (Workspace policies option), follow it. Registry-hosted
  // like runtimeBindings so the executor reaches them without new
  // threading.
  readonly policies = new Policies([], new MountRootPolicy(this))
  /** The decisions an Ask is taken to, which the policies hold
   * (`Policies.decisions`) so a session write reaches it too. */
  get decisions(): Decisions {
    return this.policies.decisions
  }
  // Installed CLIs. Not mount state: CLIs are fully separate from
  // mounts (a CLI exists because it was installed, never because
  // storage was mounted). The registry object is just the vehicle that
  // already reaches every dispatch site, same as the runtime fields.
  readonly tools: ToolRegistry
  /** Whose code mode a program's functions answer as; the workspace sets it. */
  codeMode: CodeMode = CODE_MODE
  codeModeLimits = new CodeModeLimits()
  /**
   * What each session's programs keep for a later one (`store` and `load`),
   * by session id; a session's go when it closes.
   */
  readonly stored = new Map<string, StoredValues>()
  /** @internal Synchronous session storage on hosts that provide it. */
  storedBacking?: (sessionId: string) => ConstructorParameters<typeof StoredValues>[1]
  /** The file changes a machine's kernel may still hold, which a program waits out before it starts there. */
  readonly changes: RecentChanges
  // Whether mounts take the workspace clock as they are placed: false while
  // the workspace is being built, which binds them all at the end.
  private clocksBound = false

  /**
   * Drop what a write past the dispatcher may have made stale.
   *
   * Native code (an external program, a remote runtime line) or an account
   * CLI changed its service with no path the dispatcher saw, so per-path
   * invalidation has nothing to aim at: after `gws sheets spreadsheets
   * create` the new file has no cache entry to expire, which is exactly the
   * case that matters. Every mount the write may have reached drops what it
   * keeps (`MountEntry.dropCaches`). A write verb is rare next to reads, and
   * the cost is one cold listing on a mount's next read, never a wrong
   * answer. A host that drops them itself, outside any line, says what later
   * commands may be served and names no change: one already running keeps the
   * answers it has asked for, as a program keeps what it has read, and none of
   * them is kept for another command. Where async context does not isolate
   * tasks, a host's call reads as the command's that is running, so every call
   * that names no client counts as the host's there; a runtime's own goes
   * through `settle`. Mirrors Python's `MountRegistry.drop_caches`.
   *
   * @param by the client that wrote, whose `reaches` names the mounts it may
   *   have changed; null for every mount.
   */
  async dropCaches(by: BackendClient | null = null): Promise<void> {
    const within =
      asyncContextIsolatesTasks && (currentCaller().session !== null || commandStarted() !== null)
    await this.dropReached(by, by === null && !within)
  }

  private async dropReached(by: BackendClient | null, outside: boolean): Promise<void> {
    const mounts = this.allMounts()
    const reached = mounts.filter((m) => by === null || (by.reaches?.(m.vfs.client) ?? true))
    for (const mount of reached) this.changes.note(mount.prefix, outside)
    const cache = this.cacheStore
    // Every mount: one clear of the file cache, not a scan per mount.
    const every = cache !== null && reached.length === mounts.length
    if (every) {
      // Under the lock a fill checks its read generation with, so a read begun
      // before the write keeps nothing on any mount, as each mount's own drop
      // retires and evicts in one step.
      await mutationLock(cache, async () => {
        for (const mount of reached) {
          mount.cacheManager?.retire(null, FileChangeKind.UNKNOWN, outside)
        }
        await cache.clear()
      })
    }
    for (const mount of reached) await mount.dropCaches(!every, outside)
  }

  /**
   * Land a runtime's writes when its line ends, however it ended, and drop
   * the caches when they went past the dispatcher.
   *
   * A runtime serving the workspace over SFTP sent each write through the
   * dispatcher, which invalidated that path as it went
   * (`fileEffectsDispatched`). Any other may have written anywhere in its
   * view of the workspace, so every mount drops its caches and the next
   * command refetches instead of serving pre-line state: `cat /data/x`
   * caches "old", `python3 job.py` writes "new" straight to S3 through the
   * sandbox's own FUSE mount, and without the drop the next `cat /data/x`
   * would serve the stale "old". The drop is the runtime's machine's own
   * change, which that machine's kernel needs no wait for. Mirrors Python's
   * `MountRegistry.settle`.
   */
  async settle(runtime: Runtime): Promise<void> {
    await runtime.settle()
    if (runtime.fileEffectsDispatched) return
    const machine = runtime.machine
    if (machine === null) await this.dropReached(null, false)
    else await SERVED_BY.run(machine.name, () => this.dropReached(null, false))
  }

  /**
   * The clock a record of what ran is stamped on: the system clock when the
   * workspace has one, so the times history shows are what the agent sees as
   * now, else the workspace clock. Its monotonic time is the workspace
   * clock's either way. Mirrors Python's `MountRegistry.record_clock`.
   */
  get recordClock(): Clock {
    return this.systemClock ?? this.clock
  }

  /**
   * The rule a session's lines are held to: the workspace's, narrowed by the
   * `network` its profile states, its routes over the workspace's, built once
   * per setting. Mirrors Python's `MountRegistry.network_of`.
   */
  networkOf(setting: NetworkSetting | null): NetworkRule | null {
    const layer = setting === null ? null : networkLayer(setting)
    const routes = setting === null ? {} : networkRoutes(setting)
    if (layer === null && Object.keys(routes).length === 0) return this.network
    const key = JSON.stringify([layer, routes])
    let held = this.narrowed.get(key)
    if (held?.[0] !== this.network) {
      this.checkNetwork?.(setting)
      held = [this.network, narrowed(this.network, setting ?? true)]
      this.narrowed.set(key, held)
      this.watch?.()
    }
    return held[1]
  }

  /** Set what starts judging the process's connections, once a rule needs it. */
  setNetworkWatch(watch: () => void): void {
    this.watch = watch
  }

  /** The rules `networkOf` built, whose connections close with the workspace. */
  narrowedNetworks(): NetworkRule[] {
    return [...this.narrowed.values()].flatMap(([base, rule]) =>
      rule === null || rule === base ? [] : [rule],
    )
  }

  setReconciler(reconciler: ReadReconciler): void {
    this.reconciler = reconciler
  }

  /**
   * The workspace's dispatcher, which a shell glob lists and stats through;
   * null until the workspace wires it in, and for a bare registry with no
   * workspace behind it. Mirrors Python's `MountRegistry.dispatch`.
   */
  get dispatch(): DispatchFn | null {
    return this.dispatchFn
  }

  /**
   * The workspace's dispatcher bound to `owner`, the ambient one without. On
   * the browser's fallback storage the ambient session is whichever line ran
   * last, so a glob lists as its own line's session only through a dispatch
   * bound to it. Python's task context keeps each line's session, so it has no
   * twin.
   */
  dispatchFor(owner?: SessionAccess): DispatchFn | null {
    if (owner === undefined || this.dispatchAsFn === null) return this.dispatchFn
    return this.dispatchAsFn(owner)
  }

  /**
   * Wire in the workspace's dispatcher, and how to bind it to a session.
   * Mirrors Python's `set_dispatch`.
   */
  setDispatch(dispatch: DispatchFn, dispatchAs?: (owner: SessionAccess) => DispatchFn): void {
    this.dispatchFn = dispatch
    this.dispatchAsFn = dispatchAs ?? null
  }

  /** Wire in the dispatcher's landing of a unit's stage. Mirrors Python's `set_write_out`. */
  setWriteOut(writeOut: WriteOut): void {
    this.writeOutFn = writeOut
  }

  /**
   * The stage for a unit about to run, null when no mount holds writes, so
   * the unit's writes land at once. Mirrors Python's `open_stage`.
   */
  openStage(): Stage | null {
    if (!this.mountList.some((m) => m.write === WritePolicy.STAGED)) return null
    return new Stage(this.stagedRoom)
  }

  /**
   * End a unit and land every file its stage holds; throws STALE_WRITE when a
   * file changed since the session read it. Mirrors Python's `write_out`.
   */
  async writeOut(stage: Stage, caller: Caller): Promise<void> {
    stage.close()
    if (this.writeOutFn === null) {
      stage.drop()
      return
    }
    await this.writeOutFn(stage, caller, null)
  }

  /**
   * Attach the workspace file cache and build per-mount CacheManagers.
   * Called once by Workspace after the cache store exists; mounts
   * added later get their manager in `mount()`. The cache is a hidden
   * store, never a mount.
   */
  attachFileCache(cache: FileCacheMixin | null): void {
    this.cacheStore = cache
    for (const m of this.mountList) this.attachManager(m)
  }

  /**
   * Run the shared listing verdict for one mount's cached listing.
   *
   * The reconciler is read at call time because `attachFileCache` runs
   * before `setReconciler`, and a manager with none trusts its listings. A
   * retiring mount answers false without asking. Python also answers false
   * for EBUSY from a mount that began retiring mid-check; this side's probe
   * never enters `mount.use()`, so the `retiring` check is the whole guard.
   */
  private async mayServeListing(
    m: MountEntry,
    folder: string,
    version: string | null,
  ): Promise<boolean> {
    const reconciler = this.reconciler
    if (reconciler === null) return true
    if (m.retiring) return false
    return reconciler.mayServeListing(m, folder, version)
  }

  private attachManager(m: MountEntry): void {
    const kept = m.client.caches?.() ?? []
    m.cacheManager = new CacheManager(
      this.cacheStore,
      m.indexStore,
      m.prefix,
      m.vfs.cachesReads && this.cacheStore !== null && this.cacheStore.cacheLimit > 0,
      (path) => !m.retiring && this.tryMountFor(path) === m,
      m.read.ttl,
      // Read at call time, as the listing gate is; a retiring mount's
      // leftovers go with its teardown instead.
      async (gone) => {
        const reconciler = this.reconciler
        if (reconciler !== null && !m.retiring)
          await reconciler.onGone(
            gone,
            this.descendantMounts(m.prefix).map((entry) => entry.prefix.replace(/\/$/, '')),
          )
      },
      m.read.policy === ReadPolicy.FRESH
        ? (folder, version) => this.mayServeListing(m, folder, version)
        : undefined,
      () => this.excludedPrefixes(m),
      keepsVersions(m.write),
      true,
      kept.some((cache) => cache instanceof ListingBodies),
      kept.length === 0
        ? undefined
        : (path, kind) => {
            for (const cache of kept) cache.changed(path, kind)
          },
    )
  }

  /**
   * The prefixes, without their trailing slash, of the mounts under `m` the
   * current session sees: each owns every key below it, so `m`'s index leaves
   * them alone. Kept until the list changes while no mount is a view a
   * callback shows per session. Mirrors Python's `excluded_prefixes`.
   */
  excludedPrefixes(m: MountEntry): readonly string[] {
    const read = (): readonly string[] =>
      this.descendantMounts(m.prefix).map((entry) => entry.prefix.replace(/\/$/, ''))
    if (this.mountList.some((entry) => entry.visible !== null)) return read()
    const held = this.excluded.get(m.prefix)
    if (held !== undefined) return held
    const prefixes = read()
    this.excluded.set(m.prefix, prefixes)
    return prefixes
  }

  constructor(
    mounts: Record<string, VFS>,
    defaultMode: MountMode,
    modeOverrides: Record<string, MountMode> = {},
    defaultRead: ReadSpec = DEFAULT_READ_SPEC,
    readOverrides: Record<string, ReadSpec> = {},
    /** The placements of the mounts it is constructed with, keyed by raw prefix. */
    placements: {
      index?: IndexConfig
      indexes?: Record<string, IndexConfig>
      refs?: Record<string, string>
      sync?: Record<string, MountSyncConfig>
      /** The write policy a mount takes when it names none. */
      defaultWrite?: WritePolicy
      /** Each mount's own write policy, keyed by raw prefix. */
      writes?: Record<string, WritePolicy>
      /** Scopes the redis index stores this registry builds. */
      workspaceId?: string
      /** The most rows each RAM index this registry builds holds; null for no bound. */
      indexRows?: number | null
    } = {},
    readonly io: IOConfig = new IOConfig(),
    readonly clock: Clock = new SystemClock(),
    readonly ids: IdSource = new SystemIdSource(clock),
  ) {
    this.tools = new ToolRegistry(() => this.mountList.map((m) => m.vfs.client), clock)
    this.changes = new RecentChanges(clock, KERNEL_CACHE_SECONDS)
    this.indexConfig = placements.index
    this.workspaceId = placements.workspaceId
    this.indexRows = placements.indexRows ?? null
    const list: MountEntry[] = []
    const seen = new Set<string>()
    const overrides: Record<string, MountMode> = {}
    for (const [k, v] of Object.entries(modeOverrides)) {
      overrides[normDir(k)] = v
    }
    const readByPrefix: Record<string, ReadSpec> = {}
    for (const [k, v] of Object.entries(readOverrides)) {
      readByPrefix[normDir(k)] = v
    }
    this.defaultRead = defaultRead
    this.defaultWrite = placements.defaultWrite ?? WritePolicy.UNCONDITIONAL
    // Explicit at the construction site: /dev does not cache reads, so
    // its policy can only ever be bounded, and it keeps no index, since a
    // path-only index would publish one session's descriptors to another.
    list.push(
      MountRegistry.place({
        prefix: DEV_PREFIX,
        vfs: new DevVFS(),
        mode: MountMode.WRITE,
        read: DEFAULT_READ_SPEC,
        write: WritePolicy.UNCONDITIONAL,
        index: new DevIndex(),
        ids: this.ids,
      }),
    )
    seen.add(DEV_PREFIX)
    for (const [rawPrefix, vfs] of Object.entries(mounts)) {
      const prefix = normDir(rawPrefix)
      if (seen.has(prefix)) {
        throw new Error(`duplicate mount prefix: ${prefix}`)
      }
      if (vfs.isClosed) throw new Error('VFS is closed; create a new VFS instance')
      this.checkStorageUnshared(prefix, vfs, list)
      seen.add(prefix)
      const mode = overrides[prefix] ?? defaultMode
      const read = readByPrefix[prefix] ?? defaultRead
      const index = this.indexFor(vfs, placements.indexes?.[rawPrefix])
      const vfsRef = placements.refs?.[rawPrefix] ?? null
      list.push(
        MountRegistry.place({
          prefix,
          vfs,
          mode,
          read,
          write: placements.writes?.[rawPrefix] ?? this.defaultWrite,
          index,
          vfsRef,
          sync: placements.sync?.[rawPrefix] ?? null,
          indexConfig: placements.indexes?.[rawPrefix] ?? this.indexConfig,
          inheritsIndex: placements.indexes?.[rawPrefix] === undefined,
          ids: this.ids,
        }),
      )
    }
    list.sort((a, b) => b.prefix.length - a.prefix.length)
    this.mountList = list
    this.rootRef = list.find((m) => m.prefix === '/') ?? null
  }

  /**
   * Build one mount with everything the tree needs to run its driver:
   * the driver's command and op tables registered on the entry, the
   * general commands beside them. The constructor and `mount()`
   * both place through here, so a mount is the same whichever entry point
   * built it. Mirrors the Python registry, whose constructor mounts
   * through `mount()` as well.
   */
  private static place(init: MountEntryInit): MountEntry {
    const m = new MountEntry(init)
    for (const cmd of [...GENERIC_COMMANDS, ...GENERAL_COMMANDS]) {
      m.registerGeneral(cmd)
    }
    // Filtered as `registerCommands` filters, as python's `registry.mount`
    // does, so a family table that fans out over sibling VFS names registers
    // only this mount's entries instead of letting the last sibling win on a
    // shared key. After the shared set, so a command the VFS replaces keeps
    // its own spec, not the generic one of that name. The backend's table is
    // mirage's own; the commands the VFS was handed are the user's.
    m.registerBuiltinCommands(backendCommands(init.vfs))
    m.registerCommands(init.vfs.commands())
    return m
  }

  /**
   * The store a driver runs under: a new one from the mount's or the
   * workspace's index config, else a RAM store at the driver's own TTL.
   */
  private indexFor(vfs: VFS, config: IndexConfig | undefined): IndexCacheStore {
    // A view renders on every read, and bin lists each session's own
    // programs, so none of them keeps a listing.
    if (
      vfs instanceof DevVFS ||
      vfs instanceof DocumentVFS ||
      vfs instanceof BinViewVFS ||
      vfs instanceof HistoryViewVFS
    ) {
      return new DevIndex()
    }
    return buildIndex(
      config ?? this.indexConfig,
      vfs.indexTtl,
      this.clock,
      this.workspaceId,
      this.ids,
      this.indexRows,
    )
  }

  /**
   * Refuse a mount that would place one VFS object at a second prefix, or a
   * disk on a folder a mounted disk already has.
   * Mirrors Python's `check_storage_unshared`.
   *
   * @throws SharedStorageError naming the mount already there.
   */
  checkStorageUnshared(prefix: string, vfs: VFS, mounts: readonly MountEntry[]): void {
    const location = vfs.name === VFSName.DISK ? vfs.storageLocation() : null
    for (const other of mounts) {
      if (other.vfs === vfs || (location !== null && other.vfs.storageLocation() === location)) {
        // shortcut: realpath only; a bind mount, macOS case spelling or `..` after a link passes, upgrade to (dev, ino).
        throw new SharedStorageError(prefix, other.prefix, other.vfs === vfs ? null : location)
      }
    }
  }

  /** A removed VFS instance cannot start a second lifecycle. */
  checkVfsAvailable(vfs: VFS): void {
    if (this.retiringMounts.has(vfs) || this.mountList.some((m) => m.vfs === vfs && m.retiring)) {
      throw new Error('VFS is being unmounted')
    }
    if (vfs.isClosed || this.retiredMounts.has(vfs)) {
      throw new Error('VFS is closed; create a new VFS instance')
    }
  }

  /**
   * Add a mount dynamically. Mirrors Python's `registry.mount(...)`.
   * Registers the VFS's commands and ops on the new mount and
   * re-sorts mounts by prefix length (longest first). Once the workspace is
   * built, the VFS takes the workspace clock before anything is placed.
   *
   * @throws Error when the prefix is taken, or another workspace holds the
   *   VFS on another clock.
   */
  mount(
    prefix: string,
    vfs: VFS,
    mode: MountMode = MountMode.READ,
    read?: ReadSpec,
    placement: {
      index?: IndexConfig
      vfsRef?: string | null
      /** The mount's write policy; undefined takes the workspace default. */
      write?: WritePolicy
    } = {},
  ): MountEntry {
    this.checkVfsAvailable(vfs)
    const norm = normDir(prefix)
    for (const existing of this.mountList) {
      if (existing.prefix === norm) {
        throw new Error(`duplicate mount prefix: ${norm}`)
      }
    }
    this.checkStorageUnshared(norm, vfs, this.mountList)
    if (this.clocksBound) vfs.client.bindClock?.(this.clock, this)
    try {
      const index = this.indexFor(vfs, placement.index)
      const vfsRef = placement.vfsRef ?? null
      const m = MountRegistry.place({
        prefix: norm,
        vfs,
        mode,
        read: read ?? this.defaultRead,
        write: placement.write ?? this.defaultWrite,
        index,
        vfsRef,
        indexConfig: placement.index ?? this.indexConfig,
        inheritsIndex: placement.index === undefined,
        ids: this.ids,
      })
      this.settleWalkLimit(m)
      this.attachManager(m)
      this.mountList.push(m)
      this.mountList.sort((a, b) => b.prefix.length - a.prefix.length)
      this.tableChanged(norm)
      if (norm === '/') this.rootRef = m
      return m
    } catch (err) {
      if (this.clocksBound) vfs.client.releaseClock?.(this)
      throw err
    }
  }

  /**
   * Hand every mount's and CLI install's client the workspace clock, once
   * the workspace is built; a mount placed later takes it as it is placed. Mirrors Python's
   * `MountRegistry.bind_clocks`.
   *
   * @throws Error when another workspace holds one of the VFSes on another
   *   clock; nothing stays bound.
   */
  bindClocks(): void {
    try {
      for (const m of this.mountList) m.vfs.client.bindClock?.(this.clock, this)
      this.tools.bindClocks()
    } catch (err) {
      this.releaseClocks()
      throw err
    }
    this.clocksBound = true
  }

  /**
   * Let go of the workspace clock on `vfs`, as an unmounted mount finishes its
   * last call. Mirrors Python's `MountRegistry.release_clock`.
   */
  releaseClock(vfs: VFS): void {
    vfs.client.releaseClock?.(this)
  }

  /**
   * Let go of the workspace clock on every mount and CLI install, as the
   * workspace closes or fails to come to be, so another workspace may mount
   * its VFSes on its own. Mirrors Python's `MountRegistry.release_clocks`.
   */
  releaseClocks(): void {
    this.clocksBound = false
    for (const m of this.mountList) m.vfs.client.releaseClock?.(this)
    this.tools.releaseClocks()
  }

  /**
   * Remove a mount by exact prefix. Mirrors Python's `registry.unmount(...)`.
   * Per-mount commands and ops live on the Mount instance and die with it.
   * The /dev/ mount is reserved and cannot be removed.
   */
  unmount(prefix: string): MountEntry {
    const norm = normDir(prefix)
    if (norm === DEV_PREFIX) {
      throw new Error(`cannot unmount reserved prefix: ${norm}`)
    }
    const idx = this.mountList.findIndex((m) => m.prefix === norm)
    if (idx === -1) {
      throw new Error(`no mount at prefix: ${norm}`)
    }
    const [removed] = this.mountList.splice(idx, 1)
    this.tableChanged(norm)
    if (removed === undefined) {
      throw new Error(`no mount at prefix: ${norm}`)
    }
    if (removed === this.rootRef) this.rootRef = null
    return removed
  }

  /**
   * The mount at exactly this prefix; throws noMount for none. Callers
   * that expect the miss branch on `tryMountForPrefix` returning null.
   */
  mountForPrefix(prefix: string): MountEntry {
    const m = this.tryMountForPrefix(prefix)
    if (m === null) throw noMount(prefix)
    return m
  }

  /** The mount at exactly this prefix, or null when none matches. */
  tryMountForPrefix(prefix: string, includeHidden = false): MountEntry | null {
    const norm = normDir(prefix)
    for (const m of includeHidden ? this.mountList : this.visibleMounts()) {
      if (m.prefix === norm) return m
    }
    return null
  }

  /**
   * Set the mount's `walkLimit`, which decides how its backend searches (its
   * own search API under a cap, every file without): the mount's `@all` entry,
   * else the workspace's, else the backend's default, a null one lifting the
   * cap. A command's own `walkLimit` changes only how far that command walks.
   * Mirrors Python's `settle_walk_limit`.
   */
  settleWalkLimit(entry: MountEntry): void {
    const found = Limit.layered([
      entry.commandLimits.get(ALL_COMMANDS) ?? null,
      Object.hasOwn(this.commandLimits, ALL_COMMANDS)
        ? (this.commandLimits[ALL_COMMANDS] ?? null)
        : null,
      new Limit({ walkLimit: entry.backendWalkLimit }),
    ])
    entry.vfs.walkLimit = found === null ? entry.backendWalkLimit : (found.walkLimit ?? -1)
    entry.calls = entry.answeredCalls()
    this.rowCache = null
  }

  /**
   * The mount a command's output guard resolves a stamped prefix to; null
   * for a prefix that matches no mount (unmounted between stamp and
   * boundary). Mirrors Python's `limit_mount`.
   */
  limitMount(prefix: string): MountEntry | null {
    for (const m of this.mountList) {
      if (m.prefix === prefix || rstripSlash(m.prefix) === prefix) return m
    }
    return null
  }

  isMountRoot(path: string): boolean {
    return this.tryMountForPrefix(path) !== null
  }

  descendantMounts(path: string): MountEntry[] {
    const norm = normDir(path)
    const out: MountEntry[] = []
    for (const m of this.visibleMounts()) {
      if (m.prefix === norm) continue
      if (!m.prefix.startsWith(norm)) continue
      out.push(m)
    }
    return out.sort((a, b) => compareCodePoints(a.prefix, b.prefix))
  }

  mountPrefixes(): string[] {
    return this.visibleMounts().map((m) => m.prefix)
  }

  get rootMount(): MountEntry | null {
    return this.rootRef
  }

  // Mark `entry` as the root the workspace added, not one mounted: the
  // scratch root made because no mount claims `/`, or the one a restore
  // mounts from a saved scratch root. Mirrors Python's anchor_root.
  anchorRoot(entry: MountEntry): void {
    this.anchor = entry
  }

  // Whether `entry` is the root the workspace added (`anchorRoot`). Mirrors
  // Python's is_anchor.
  isAnchor(entry: MountEntry): boolean {
    return entry === this.anchor
  }

  get fileCache(): FileCacheMixin | null {
    return this.cacheStore
  }

  resolve(path: string): [VFS, PathSpec, MountMode] {
    const m = this.mountFor(path)
    const norm = `/${stripSlash(path)}`
    const virtual = norm !== '/' && path.endsWith('/') ? `${norm}/` : norm
    const mountPrefix = rstripSlash(m.prefix)
    return [m.vfs, PathSpec.fromStrPath(virtual, mountKey(virtual, mountPrefix)), m.mode]
  }

  /**
   * The mount that handles this path; throws noMount for none.
   *
   * The lookup contract pair: `mountFor` is for callers whose path must
   * be mounted (a miss is a broken invariant and propagates as a typed
   * noMount error), `tryMountFor` is for callers with a real fallback
   * for the miss. Never catch around this method — call the try variant
   * instead.
   */
  mountFor(path: string): MountEntry {
    const m = this.tryMountFor(path)
    if (m === null) throw noMount(path)
    return m
  }

  /** The mount that handles this path, or null when none does. */
  tryMountFor(path: string): MountEntry | null {
    return owningMount(this.visibleMounts(), path)
  }

  /**
   * The mount whose storage holds `path`: the mount that shows it, or, where
   * that mount is a view leaving `path` to what lies beneath, the mount
   * beneath; null when no mount shows it.
   *
   * @param path an absolute virtual path.
   */
  mountHolding(path: string): MountEntry | null {
    const entry = this.tryMountFor(path)
    if (entry === null || !(entry.vfs instanceof BinViewVFS)) return entry
    if (!entry.vfs.leaves(mountKey(path, rstripSlash(entry.prefix)))) return entry
    return this.mountBeneath(entry, path) ?? entry
  }

  /**
   * The mount that would handle `path` were `entry` not mounted: where a
   * view that leaves a name to what lies under it (the `/usr/bin` view)
   * hands that name; null when nothing lies there.
   *
   * @param entry the mount on top.
   * @param path an absolute virtual path under it.
   */
  mountBeneath(entry: MountEntry, path: string): MountEntry | null {
    return owningMount(
      this.visibleMounts().filter((m) => m !== entry),
      path,
    )
  }

  /**
   * One row per registered mount, for the namespace reader the dispatcher
   * hands out; built once per change to the mount list. The functions a VFS
   * answers are the ones its mount read when it was mounted
   * (`MountEntry.calls`); who is told of a mount is read off the mount when
   * asked, since a session's documents mount is narrowed after it is made.
   * Mirrors Python's `mount_rows`.
   */
  mountRows(): MountRow[] {
    this.rowCache ??= this.mountList.map((mount) => {
      const vfs = mount.vfs
      return {
        prefix: mount.prefix,
        kind: vfs.name,
        get mode() {
          return mount.mode
        },
        visible: (sessionId: string | null) => mount.visible === null || mount.visible(sessionId),
        calls: mount.calls,
        searchable: vfs.searchable,
        unsearchable: vfs.unsearchable,
        walkLimit: vfs.walkLimit,
        searchLimit: vfs.searchLimit,
        searchInlineBytes: vfs.searchInlineBytes,
        concurrentReads: Math.max(1, vfs.concurrentReads),
        local: vfs.local,
        soleWriter: vfs.soleWriter,
        renders: (filetype: string | null) => mount.renders(filetype),
        sizesAlwaysKnown: vfs.sizesAlwaysKnown,
        commandLimits: mount.commandLimits,
        workspaceLimits: this.commandLimits,
        namedPipes: mount.vfs.namedPipes,
        keepsListings: mount.indexStore.ttl > 0,
        keepsStat: (path: string) => mount.keepsStat(path),
        keepsBodies: mount.cachesReads && mount.read.policy === ReadPolicy.BOUNDED,
        pinned: (path: string) => mount.revisions.has(path),
        storage: mount.storage,
      }
    })
    return [...this.rowCache]
  }

  /** A count that moves whenever a mount or an unmount changes the mount list. Mirrors Python's `version`. */
  get version(): number {
    return this.listVersion
  }

  private tableChanged(prefix: string): void {
    this.listVersion += 1
    this.excluded.clear()
    this.rowCache = null
    this.ramStores = null
    this.changes.note(prefix)
  }

  /**
   * The places in `allMounts()` of the mounts a callback keeps from the
   * session the current context runs as (a document view it has not
   * opened), the ones `visibleMounts` leaves out. Mirrors Python's
   * `hidden_views`.
   */
  hiddenViews(): number[] {
    const hidden: number[] = []
    this.mountList.forEach((m, at) => {
      if (m.visible !== null && !m.visible(null)) hidden.push(at)
    })
    return hidden
  }

  /** The mounts the session a call through a facade of `sessionId` runs as
   * (null: the default facade) is told of at all, hides aside. */
  visibleMounts(sessionId: string | null = null): MountEntry[] {
    return this.mountList.filter((m) => m.visible === null || m.visible(sessionId))
  }

  /** The mounts whose roots a session sees. Mirrors Python's shown_mounts. */
  shownMounts(access?: SessionAccess): MountEntry[] {
    const visibility = sessionVisibility(access)
    return this.visibleMounts(access?.sessionId).filter((m) => pathVisible(visibility, m.prefix))
  }

  /**
   * The mount a session finds a path on, which for a path that is not there is
   * the one that would hold it. Mirrors Python's shown_mount_for.
   */
  shownMountFor(path: string, access?: SessionAccess): MountEntry | null {
    return owningMount(this.shownMounts(access), path)
  }

  allMounts(): readonly MountEntry[] {
    return this.mountList
  }

  /**
   * The bytes the workspace's RAM mounts hold, each store counted once, as a
   * remount's retiring entry shares its store. Mirrors Python's
   * `held_in_memory`.
   */
  heldInMemory(): number {
    if (this.ramStores === null) {
      const stores = new Set<RAMVFS>()
      for (const m of this.mountList) if (m.vfs instanceof RAMVFS) stores.add(m.vfs)
      this.ramStores = [...stores]
    }
    let held = 0
    for (const store of this.ramStores) held += store.held
    return held
  }

  isExecAllowed(access?: SessionAccess): boolean {
    for (const m of this.mountList) {
      if (m.prefix === DEV_PREFIX) continue
      // strongestModeUnder, not effectiveMode: a session whose only x
      // grant is a show entry still counts as having one.
      if (strongestModeUnder(m.prefix, m.mode, access) === MountMode.EXEC) return true
    }
    return false
  }

  /**
   * Whether code may be loaded from this path: the per-script form of
   * `isExecAllowed`, read by an interpreter running a file operand
   * (`python3 path.py`, `js app.js`, or a `./script` whose shebang names
   * one). Shell scripts (`bash script.sh`, `source`, a `./script` with no
   * shebang or an sh one) never ask: they run in the shell, which checks
   * each of their commands like a typed one.
   */
  execAllowedAt = (virtual: string, access?: SessionAccess): boolean => {
    const m = this.tryMountFor(virtual)
    if (m === null) return false
    return effectivePathMode(virtual, m.prefix, m.mode, access) === MountMode.EXEC
  }

  private fallbackCandidates(
    cmdName: string,
    access?: SessionAccess,
    visible: MountEntry[] = this.visibleMounts(access?.sessionId),
  ): MountEntry[] {
    return [...this.fallbacks(cmdName, access, visible)]
  }

  /**
   * The mounts a pathless run of `cmdName` can reach, the root first, each
   * read only once the one before it is passed over.
   */
  private *fallbacks(
    cmdName: string,
    access?: SessionAccess,
    visible: MountEntry[] = this.visibleMounts(access?.sessionId),
  ): Generator<MountEntry> {
    const ordered =
      this.rootRef === null
        ? visible
        : [this.rootRef, ...visible.filter((mount) => mount !== this.rootRef)]
    const visibility = sessionVisibility(access)
    for (const mount of ordered) {
      if (
        visible.includes(mount) &&
        mount.prefix !== DEV_PREFIX &&
        pathVisible(visibility, mount.prefix) &&
        mount.resolveCommand(cmdName) !== null
      ) {
        yield mount
      }
    }
  }

  mountForCommand(cmdName: string, access?: SessionAccess): MountEntry | null {
    for (const mount of this.fallbacks(cmdName, access)) return mount
    return null
  }

  /**
   * Whether some mount serves a command tree under `cmdName`, visible or not:
   * where none does, no invocation of the name walks one, whichever mount it
   * selects. Mirrors Python's serves_tree.
   */
  servesTree(cmdName: string): boolean {
    if ((this.rootRef?.cliFor(cmdName) ?? null) !== null) return true
    return this.mountList.some((mount) => mount.cliFor(cmdName) !== null)
  }

  /**
   * How many leading words form a registered command name. Command names
   * may span several words ("gws docs documents get"), git-style. A nested
   * name resolves from anywhere its owning mount is reachable, so this
   * scans every mount (mirroring mountForCommand) and returns the longest
   * prefix any mount the session sees recognises, or 1 (bare first token) when
   * none does.
   */
  matchCommandPrefix(words: string[], access?: SessionAccess): number {
    if (words.length === 0) return 0
    // An installed CLI head wins over any multiword mount command
    // under the same first word (`himalaya message send`): dispatch is
    // by name and the subcommand words belong to the tree walk, so the
    // head alone is the command name.
    if (words[0] !== undefined && this.tools.get(words[0]) !== null) return 1
    let best = 1
    const visibility = sessionVisibility(access)
    const candidates = [...this.mountList]
    if (this.rootRef !== null) candidates.push(this.rootRef)
    for (const mount of candidates) {
      const found = mount.longestCommandMatch(words)
      if (found > best && pathVisible(visibility, mount.prefix)) best = found
    }
    return best
  }

  /**
   * Candidates for discovery and admission, without readying a backend.
   * A path or working directory that owns the command selects it; fallback
   * retains root-first, then longest-prefix registration order. A bound
   * mount stays authoritative so the dispatcher owns visibility refusals, but
   * for one whose own command the session cannot run (`standIn`).
   */
  commandCandidates(
    cmdName: string,
    pathScopes: readonly PathSpec[],
    cwd: string,
    access?: SessionAccess,
  ): MountEntry[] {
    const first = pathScopes[0]
    const visible = this.visibleMounts(access?.sessionId)
    const at = first?.virtual ?? cwd
    let mount = owningMount(visible, at)
    if (
      mount !== null &&
      (mount.overrides(cmdName) ||
        (first !== undefined && mount.resolveCommand(cmdName) === null)) &&
      !pathVisible(sessionVisibility(access), mount.prefix)
    ) {
      mount = this.standIn(cmdName, mount, first, visible, access)
    }
    if (mount !== null && mount.resolveCommand(cmdName) !== null) {
      return [mount]
    }
    if (mount !== null && first !== undefined) return []
    return this.fallbackCandidates(cmdName, access, visible)
  }

  /**
   * The mount a line binds to where `owner` is not shown: one that runs mirage's
   * own command, which asks the dispatcher for the path and reports it missing.
   * For a name mirage has no command by, the mount that would hold the path, else
   * `owner`, which refuses to run it. No mount's own command is handed the path
   * (`MountEntry.unseen`). Mirrors Python's `_stand_in`.
   */
  private standIn(
    cmdName: string,
    owner: MountEntry,
    path: PathSpec | undefined,
    visible: readonly MountEntry[],
    access?: SessionAccess,
  ): MountEntry {
    const shown = path === undefined ? null : this.shownMountFor(path.virtual, access)
    const runs = [...(shown === null ? [] : [shown]), ...visible].find(
      (mount) => !mount.overrides(cmdName) && mount.resolveCommand(cmdName) !== null,
    )
    return runs ?? shown ?? owner
  }

  /** The first discovery candidate; selecting execution may refuse ambiguity. */
  commandMount(
    cmdName: string,
    pathScopes: readonly PathSpec[],
    cwd: string,
    access?: SessionAccess,
  ): MountEntry | null {
    return this.commandCandidates(cmdName, pathScopes, cwd, access)[0] ?? null
  }

  /** The ordered execution candidates and grammar for the same invocation. */
  private invocationChoices(
    cmdName: string,
    pathScopes: readonly PathSpec[],
    cwd: string,
    argv: readonly string[] = [],
    access?: SessionAccess,
  ): [MountEntry[], MountEntry | null] {
    const candidates = this.commandCandidates(cmdName, pathScopes, cwd, access)
    const first = candidates[0] ?? null
    if (candidates.length < 2 || first === null) return [candidates, first]
    const builtins = lineFacts(cmdName, [cmdName, ...argv], cwd).writes
    const readers: MountEntry[] = []
    const writable: MountEntry[] = []
    const subcommands = new Set<MountEntry>()
    for (const mount of candidates) {
      const tree = mount.cliFor(cmdName)
      let writes: boolean
      if (tree === null) {
        writes = mount.mayWrite(cmdName, null, builtins)
      } else {
        const result = walk(cmdName, tree.spec, argv, cwd, undefined, true)
        if (result.leaf === null) continue
        if (result.path.length > 0) subcommands.add(mount)
        writes =
          tree.handlers[result.path.join(' ')]?.writes(leafOptions(tree, result, cwd)) === true
      }
      if (!writes) readers.push(mount)
      else if (strongestModeUnder(mount.prefix, mount.mode, access) !== MountMode.READ)
        writable.push(mount)
    }
    const reader = readers[0]
    const selected = writable.length > 0 ? writable : [reader ?? first]
    const grammar = selected.find((mount) => subcommands.has(mount)) ?? selected[0] ?? first
    // A selected tree's named verb owns its words. A root-only leaf has no
    // verb to distinguish it from a flat command's explicit path operands.
    if (pathScopes.length === 0 && first.cliFor(cmdName) === null && !subcommands.has(grammar)) {
      const spec = (grammar.cliFor(cmdName) === null ? grammar : first).specFor(cmdName)
      if (spec !== null) {
        const parsed = parseCommand(spec, [...argv], cwd, cmdName)
        const operands = parsed.args
          .filter(([, kind], index) => kind === 'path' && parsed.rawOperands[index]?.[0] !== '-')
          .map(([path]) => path)
        const inferred = [...operands, ...parsed.pathFlagValues]
          .filter((path) => path !== '-')
          .map((path) => PathSpec.fromStrPath(path, undefined, cwd))
        if (inferred.length > 0) {
          const bound = this.commandCandidates(cmdName, inferred, cwd, access)
          if (bound.length < 2) return [bound, bound[0] ?? null]
        }
      }
    }
    return [selected, grammar]
  }

  /** The targets this invocation can run, before fetching its environment. */
  invocationCandidates(
    cmdName: string,
    pathScopes: readonly PathSpec[],
    cwd: string,
    argv: readonly string[] = [],
    access?: SessionAccess,
  ): MountEntry[] {
    return this.invocationChoices(cmdName, pathScopes, cwd, argv, access)[0]
  }

  /** The grammar used to classify this invocation, without refusing ambiguity. */
  invocationMount(
    cmdName: string,
    pathScopes: readonly PathSpec[],
    cwd: string,
    argv: readonly string[] = [],
    access?: SessionAccess,
  ): MountEntry | null {
    return this.invocationChoices(cmdName, pathScopes, cwd, argv, access)[1]
  }

  /** Select an unambiguous write target without starting a backend. */
  executionMount(
    cmdName: string,
    pathScopes: readonly PathSpec[],
    cwd: string,
    argv: readonly string[] = [],
    access?: SessionAccess,
  ): MountEntry | null {
    const candidates = this.invocationCandidates(cmdName, pathScopes, cwd, argv, access)
    if (candidates.length > 1) {
      throw new MountCommandAmbiguous(
        cmdName,
        candidates.map((mount) => mount.prefix),
      )
    }
    const selected = candidates[0] ?? null
    const original = this.commandCandidates(cmdName, pathScopes, cwd, access)
    if (selected !== null && original.length > 1) {
      logger.debug?.(
        `${cmdName}: multiple mounts ${original.map((mount) => mount.prefix).join(', ')}; using ${selected.prefix}`,
      )
    }
    return selected
  }

  async resolveMount(
    cmdName: string,
    pathScopes: readonly PathSpec[],
    cwd: string,
    argv: readonly string[] = [],
    access?: SessionAccess,
  ): Promise<MountEntry | null> {
    const mount = this.executionMount(cmdName, pathScopes, cwd, argv, access)
    const first = pathScopes[0]
    if (mount === null && first !== undefined) {
      const owner = this.shownMountFor(first.virtual, access)
      if (owner !== null) {
        throw new MountCommandUnsupported(cmdName, owner.vfs.name, first.rawPath || first.virtual)
      }
    }
    if (mount === null) return null
    await mount.ensureReady()
    return mount
  }
}
