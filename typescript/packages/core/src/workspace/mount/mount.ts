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

import { MachineChanges } from '../../machine/sync/upper.ts'
import { shellVoice } from '../../shell/voice.ts'
import type { BackendClient } from '../../core/api/base.ts'
import { RAMState } from '../../core/ram/client.ts'
import { publishRead, readVersioned, requireSupported } from '../../cache/context.ts'
import { latestFingerprint } from '../../cache/file/io.ts'
import { type IndexConfig, LookupStatus } from '../../cache/index/config.ts'
import { buildIndex } from '../../cache/index/factory.ts'
import { indexLock } from '../../cache/index/lock.ts'
import { ListingCheckStore } from '../../cache/index/ram.ts'
import type { IndexCacheStore } from '../../cache/index/store.ts'
import { KeyLock } from '../../cache/lock.ts'
import type { CacheManager } from '../../cache/manager.ts'
import type { ReplaceRequest } from '../../cache/types.ts'
import { type Measured, type WriteContext } from '../../cache/types.ts'
import { STDIN_OPERAND } from '../../commands/builtin/utils/constants.ts'
import { linkView } from '../../commands/builtin/utils/links.ts'
import {
  parseFlags as grepFlags,
  searchTargetAdmitted,
} from '../../commands/builtin/generic/grep.ts'
import { fileAdmitted } from '../../commands/builtin/grep_select.ts'
import {
  dispatchStat,
  linkFollow,
  vfsStatPath,
  virtualFlags,
  virtualKey,
} from '../../commands/builtin/utils/paths.ts'
import { CLI, type CLIHandler, configClient } from '../../commands/cli/types.ts'
import { Command, type CommandFnResult, type Context } from '../../commands/config.ts'
import { ROOT_CWD } from '../../commands/constants.ts'
import { IncompatibleSearchGrammar } from '../../commands/errors.ts'
import { isBuiltinGrammar, specOf } from '../../commands/spec/builtins.ts'
import { SPECS } from '../../commands/spec/index.ts'
import { STDIN_DASH_COMMANDS, STDIN_DASH_LEADING } from '../../commands/spec/constants.ts'
import { FlagView, flagBag } from '../../commands/spec/flag_view.ts'
import { hasInjectedHelp, hasInjectedVersion } from '../../commands/spec/standard.ts'
import { CommandSpec, type CommandSpecInit, type FlagValue } from '../../commands/spec/types.ts'
import { failureExitCode } from '../../commands/spec/usage.ts'
import { boundedMap } from '../../concurrency/limiter.ts'
import {
  awaitsAs,
  bindCaller,
  type Caller,
  callerIterator,
  callerSignal,
  currentCaller,
  effectiveMountMode,
  requirePathsWritable,
  sessionVisibility,
  strongestModeUnder,
  withCaller,
} from '../../context/session_context.ts'
import { activePipe, pipeBelow } from '../../core/dev/device.ts'
import type { DevicePipe } from '../../core/dev/pipe.ts'
import {
  appendBySpooledRewrite,
  expectOffset,
  pwriteByStreamedRewrite,
  refuseTaken,
  truncateByRewrite,
} from '../../core/generic/rewrite.ts'
import {
  ebusy,
  enoent,
  enotdir,
  enotsup,
  invalidName,
  isEnoent,
  isWalkError,
  MissingPathError,
} from '../../errors/fs.ts'
import { type Egress, withEgress } from '../../io/gateway.ts'
import { checkMemory, memoryRoom } from '../../io/memory.ts'
import type { ByteSpool } from '../../io/spool.ts'
import { MEMORY_LIMIT } from '../../io/spool.ts'
import { closeQuietly, OutputStream, rechunk, sliceStream } from '../../io/stream.ts'
import { type ByteSource, IOResult, materialize } from '../../io/types.ts'
import type { MountSyncConfig } from '../../machine/sync/types.ts'
import {
  activeRecords,
  commandRecords,
  record,
  recordingScope,
  startOp,
  withMountContext,
} from '../../observe/context.ts'
import type { OpRecord } from '../../observe/record.ts'
import { encodeText, isUtf8 } from '../../shell/bytes.ts'
import { NOT_FOUND_STATUS } from '../../shell/constants.ts'
import {
  DEFAULT_READ_SPEC,
  DirListing,
  FileChangeKind,
  type FileEntry,
  type FileRead,
  FileStat,
  FileType,
  type MetadataFields,
  Limit,
  ListingVersion,
  MountMode,
  PathSpec,
  type Producer,
  ReadPolicy,
  type ReadSpec,
  fileSearchQueryArg,
  type SetAttrFields,
  WritePolicy,
  Effect,
} from '../../types.ts'
import { Activity } from '../../utils/activity.ts'
import { concat } from '../../utils/bytes.ts'
import type { Clock } from '../../utils/clock.ts'
import { getExtension } from '../../utils/filetype.ts'
import { pathVisible } from '../../utils/hidden.ts'
import { type IdSource, SystemIdSource } from '../../utils/ids.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { norm, ownerPrefix, parent as folderOf } from '../../utils/path.ts'
import {
  type ByteWindow,
  isUnsatisfiableRange,
  sliceWindow,
  windowFor,
} from '../../utils/ranges.ts'
import { rstripSlash, stripSlash } from '../../utils/slash.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import type { VFS } from '../../vfs/base.ts'
import { declared, declaredCalls, methodName } from '../../vfs/call.ts'
import { WRITE_EFFECTS } from '../../vfs/constants.ts'
import { DevVFS } from '../../vfs/dev/dev.ts'
import { HistoryViewVFS } from '../../vfs/history/history.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import {
  type Handed,
  type MountCommand,
  type MountCommandSpec,
  type ReadDirOptions,
  type WriteResult,
} from '../../vfs/types.ts'
import { WALK_METADATA_FIELDS, WALK_REMAINING_DEPTH } from '../../view/constants.ts'
import type { OpKwargs, SessionAccess } from '../../view/types.ts'
import {
  answered,
  cliVoice,
  closedStdin,
  type HandlerVoice,
  mountVoice,
  runHandler,
} from '../executor/command/handler.ts'
import { readerOf } from '../files.ts'
import { INTERPRETER_NAMES } from '../lookup/constants.ts'
import { BatchCollector, indexFailure } from '../dispatcher/search_batch.ts'
import { HANDED, STAGED_COPIES, STORED_OPS } from './constants.ts'
import {
  beyondWindow,
  entryAt,
  indexKey,
  keepListing,
  keepTree,
  keptWalk,
  publishListing,
  storedPrefix,
  storedWalk,
  unprovenMiss,
} from './listing.ts'
import { coerceReadPolicy } from './read_policy.ts'
import { WALK_ROWS } from '../planner/constants.ts'
import { coerceWritePolicy, createConditions, writeConditions } from './write_policy.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.mount.mount')

type CmdKey = string

/**
 * One way to answer an op on a mount: the scope keyed below the mount, the
 * op's positional arguments and its keywords.
 */
type OpCall = (scope: PathSpec, args: readonly unknown[], kwargs: OpKwargs) => unknown

type ReadFn = (
  path: PathSpec,
  handed?: Handed,
  offset?: number,
  size?: number | null,
) => Promise<ByteSource> | AsyncIterable<Uint8Array>

function cmdKey(name: string, filetype: string | null): CmdKey {
  return `${name}\u0000${filetype ?? ''}`
}

function writeSource(args: readonly unknown[]): ByteSource {
  const first = args[0]
  if (first instanceof Uint8Array) return first
  if (
    first !== null &&
    typeof first === 'object' &&
    Symbol.asyncIterator in first &&
    typeof first[Symbol.asyncIterator] === 'function'
  )
    return first as AsyncIterable<Uint8Array>
  throw new TypeError('write op requires bytes or an async byte source as the first arg')
}

function dstArg(value: unknown): PathSpec {
  if (!(value instanceof PathSpec)) {
    throw new TypeError('rename op requires a dst PathSpec as the first arg')
  }
  return value
}

/** What rides beside the path: the handed stats, and a walk's `limit`. */
function handedOf(kw: OpKwargs): Handed | undefined {
  const handed = kw.handed as Handed | undefined
  return typeof kw.limit === 'number' ? { ...handed, limit: kw.limit } : handed
}

/**
 * Refuse a keyword the function `name` does not take: the TypeError a direct
 * call raises in Python, never silently dropped. The mount hands every
 * function its `index` and a caller may name the `filetype`; a built-in takes
 * the keywords its Python signature names, and a custom function none, a
 * TypeScript function having no keyword parameters. Mirrors Python's `_taken`.
 */
function taken(name: string, kwargs: OpKwargs): void {
  const keywords: Readonly<Record<string, readonly string[]>> = {
    readdir: ['limit'],
    read_tree: ['limit'],
    walk_tree: ['limit'],
    read: ['offset', 'size', 'version'],
    write: ['atomic'],
    mkdir: ['parents'],
    truncate: ['no_create'],
    search_files: ['inline_bytes', 'search_budget'],
    files_containing: ['whole_word', 'ignore_case'],
    lines_containing: ['ignore_case'],
    before_full_walk: ['files'],
    setattr: ['mode', 'uid', 'gid', 'atime', 'mtime'],
  }
  const known = Object.hasOwn(keywords, name) ? (keywords[name] ?? []) : []
  const [first] = Object.keys(kwargs)
    .filter(
      (key) =>
        key !== 'index' && key !== 'filetype' && !known.includes(key) && kwargs[key] !== undefined,
    )
    .sort(compareCodePoints)
  if (first !== undefined) {
    throw new TypeError(`${name}() got an unexpected keyword argument '${first}'`)
  }
}

/**
 * A backend read's answer as a stream: a promise awaited on the first pull,
 * a stream passed through, bytes as one chunk. Mirrors Python's `_as_stream`.
 */
async function* asStream(
  answer: Promise<ByteSource> | AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  const found = await answer
  if (found instanceof Uint8Array) {
    if (found.byteLength > 0) yield found
    return
  }
  yield* found
}

/**
 * A streamed listing, asked for no more rows once its caller's file work is
 * aborted, as `observeStream` asks for no more of a file.
 */
async function* untilAborted<T>(batches: AsyncIterable<T>): AsyncGenerator<T> {
  currentCaller().fileSignal?.throwIfAborted()
  for await (const batch of batches) {
    currentCaller().fileSignal?.throwIfAborted()
    yield batch
    currentCaller().fileSignal?.throwIfAborted()
  }
}

/**
 * The files of a batch read that fit together, in `scopes`' order, in what
 * the workspace's `max_memory` has left beside `heldBytes` now, and in `total`
 * where given; one that does not fit is left out for its own read to meet,
 * and a smaller one after it may still fit. Mirrors Python's `_in_room`.
 *
 * @param scopes the files the batch asked for, in order
 * @param read what the batch read, by virtual path
 * @param heldBytes the bytes the batch already holds
 * @param total the most bytes the files kept may come to together, null for
 *   no bound but `max_memory`
 */
function inRoom(
  scopes: readonly PathSpec[],
  read: Map<string, Uint8Array>,
  heldBytes: number,
  total: number | null = null,
): Map<string, Uint8Array> {
  const room = memoryRoom()
  let left = room === null ? null : room - heldBytes
  if (total !== null) left = left === null ? total : Math.min(left, total)
  if (left === null) return read
  const kept = new Map<string, Uint8Array>()
  for (const scope of scopes) {
    const data = read.get(scope.virtual)
    if (data === undefined || kept.has(scope.virtual) || data.byteLength > left) continue
    kept.set(scope.virtual, data)
    left -= data.byteLength
  }
  return kept
}

/**
 * A backend read's answer as bytes, a stream collected. A whole read's
 * stream publishes the version it recorded for the bytes collected from it,
 * as a whole read answering bytes publishes its own, so a read-modify-write
 * still sends the version it read. Its records are its own, so a read
 * running beside it never lends it a version, and reach the block around it
 * too, so the write a rewrite makes still sees the read that proves the copy
 * it extends. Bytes answered whole must fit in what the workspace's
 * `max_memory` has left unless they are what a RAM store holds (`counted`),
 * already counted. A `ranged` reader already applied the requested window.
 * Mirrors Python's `_collected`.
 */
async function collected(
  answer: Promise<ByteSource> | AsyncIterable<Uint8Array>,
  path: PathSpec,
  window: ByteWindow | undefined,
  clock: Clock,
  counted = false,
  ranged = false,
): Promise<Uint8Array> {
  const found = await answer
  if (found instanceof Uint8Array) {
    if (!counted) checkMemory(found.byteLength)
    if (window !== undefined && !ranged) return sliceWindow(found, window.offset, window.size)
    return found
  }
  if (window !== undefined) {
    return materialize(ranged ? found : sliceStream(found, window.offset, window.size))
  }
  const [data, records] = await recorded(() => materialize(found), clock)
  publishRead(path.virtual, data, latestFingerprint(records, path.virtual))
  return data
}

/**
 * Run a whole read's pull with the records it makes its own, which reach the
 * block around it too. Mirrors Python's `_recorded`.
 */
async function recorded<T>(
  pull: () => Promise<T>,
  clock: Clock,
): Promise<readonly [T, OpRecord[]]> {
  const held = currentCaller().commandSink
  const outer = held !== null && held[1] !== held[0] ? held[1] : null
  const collect = (): Promise<readonly [T, OpRecord[]]> =>
    commandRecords(async (records) => {
      try {
        return [await pull(), records] as const
      } finally {
        outer?.push(...records)
      }
    })
  return activeRecords() === undefined
    ? (await recordingScope(collect, null, clock))[0]
    : await collect()
}

/**
 * A read, honoring a byte window when one is asked for.
 *
 * A VFS that reads ranges natively fetches only the window, which is the
 * whole point on an object store: one ranged GET instead of the whole file.
 * Otherwise we slice the answer locally, stopping a stream as soon as
 * the requested window is complete. A zero-length read is answered here
 * without contacting the backend. A window starting at or past EOF answers
 * empty, the POSIX answer, even where an HTTP store refuses with 416.
 * `counted` says `read` answers bytes a RAM store holds,
 * already counted against the workspace's `max_memory`. A window's
 * `version`, the token of the stat its reader sized the file by, is handed
 * on to the read. Mirrors Python's `_read_window`.
 */
async function readWindow(
  read: ReadFn,
  ranges: boolean,
  counted: boolean,
  path: PathSpec,
  kwargs: OpKwargs,
  handed: Handed | undefined,
  clock: Clock,
): Promise<Uint8Array> {
  const offset = typeof kwargs.offset === 'number' ? kwargs.offset : 0
  const size = typeof kwargs.size === 'number' ? kwargs.size : null
  if (size === 0) return new Uint8Array(0)
  const window = windowFor(offset, size)
  if (ranges && window !== undefined) {
    const pinned =
      typeof kwargs.version === 'string' ? { ...handed, version: kwargs.version } : handed
    try {
      return await collected(read(path, pinned, offset, size), path, window, clock, counted, true)
    } catch (err) {
      if (!isUnsatisfiableRange(err)) throw err
      return new Uint8Array(0)
    }
  }
  return collected(read(path, handed), path, window, clock, counted)
}

export interface MountInit {
  prefix: string
  vfs: VFS
  mode?: MountMode
  /** How this mount's cached bytes are revalidated. */
  read?: ReadSpec
  /** Whether this mount's writes carry the version they were based on. */
  write?: WritePolicy
  // The store this mount runs its driver under; the registry builds
  // one. A bare entry gets a RAM store at the driver's TTL.
  index?: IndexCacheStore
  indexConfig?: IndexConfig | undefined
  // Whether indexConfig is the workspace's, not one given to this mount.
  inheritsIndex?: boolean
  // The `vfs:` value the driver was built from, recorded for snapshots;
  // null for one constructed in code.
  vfsRef?: string | null
  sync?: MountSyncConfig | null
  /** Where the mount's id is drawn; omitted means the system source. */
  ids?: IdSource
}

/**
 * A command tree's root, which never runs: the executor walks the tree and
 * runs the leaf the line names (`MountEntry.runLeaf`). Mirrors Python's
 * `_tree_root`.
 */
function treeRoot(
  _client: BackendClient,
  _paths: PathSpec[],
  _texts: string[],
  ctx: Context,
): CommandFnResult {
  throw new Error(`${ctx.spec?.name ?? '?'}: a command tree runs the leaf its walk names`)
}

/**
 * The command a mount registers for a command tree: its root, under the
 * tree's name. The tree runs on the mount's client, so it declares none of
 * an installation's own: no config, no client, no script, no machine.
 * Mirrors Python's `_tree_command`.
 */
function treeCommand(cli: CLI): Command {
  const name = cli.spec.name
  for (const [setting, own] of [
    ['configModel', cli.configModel !== null],
    ['client', cli.client !== configClient],
    ['script', cli.script !== null],
    ['program', cli.program !== null],
  ] as const) {
    if (own) {
      throw new Error(
        `cli '${name}': a command tree on a mount runs on the mount's client; it cannot declare ${setting}`,
      )
    }
  }
  return new Command({
    name,
    spec: cli.spec,
    vfs: null,
    filetype: null,
    fn: treeRoot,
    write: Object.values(cli.handlers).some(
      (handler) => handler.write || handler.writeWhen.length > 0 || handler.writeIf !== null,
    ),
  })
}

/**
 * Whether a line asks for the help or version mirage gives a command that
 * declares none, so its handler never runs. Mirrors Python's `_answers_itself`.
 */
function answersItself(cmd: Command, flags: Record<string, FlagValue>): boolean {
  return (
    (flags.help === true && hasInjectedHelp(cmd.spec)) ||
    (flags.version === true && hasInjectedVersion(cmd.spec))
  )
}

/** How many leading operands of a line name standard input by `-`. */
function stdinSlots(cmdName: string, count: number): number {
  if (!STDIN_DASH_COMMANDS.has(cmdName)) return 0
  return STDIN_DASH_LEADING.get(cmdName) ?? count
}

/** The files a line's options name, without one the parser read as standard
 * input. Mirrors Python's `_named_by`. */
function namedBy(flags: Record<string, FlagValue>): PathSpec[] {
  return (Object.values(flags).flat() as FlagValue[]).filter(
    (item): item is PathSpec => item instanceof PathSpec && item.virtual !== STDIN_OPERAND.virtual,
  )
}

/** What a command says that met a file that is not there. */
function missing(voice: HandlerVoice, path: PathSpec): [ByteSource | null, IOResult] {
  const [printed, stderr, exitCode] = voice.fail(enoent(path))
  return [printed, new IOResult({ exitCode, stderr })]
}

// The grammar a handler sees at `ctx.spec`, named for the command it runs as
// (python3 or python, js or node). Mirrors Python's _named_spec.
function namedSpec(cmd: Command, cmdName: string): CommandSpec {
  if (cmd.spec.name === cmdName) return cmd.spec
  const spec: CommandSpecInit = cmd.spec
  return new CommandSpec({ ...spec, name: cmdName })
}

/**
 * The version a staged landing's file was based on, which its write sends;
 * null for a file it holds no version for. Mirrors Python's
 * `_landed_version`.
 */
function landedVersion(
  landing: ReadonlyMap<string, Measured | null>,
  path: PathSpec,
): Promise<Measured | null> {
  return Promise.resolve(landing.get(path.virtual) ?? null)
}

/** `landedVersion` for several files at once. Mirrors Python's `_landed_versions`. */
function landedVersions(
  landing: ReadonlyMap<string, Measured | null>,
  paths: readonly PathSpec[],
): Promise<(Measured | null)[]> {
  return Promise.resolve(paths.map((path) => landing.get(path.virtual) ?? null))
}

export class MountEntry {
  visible: ((sessionId: string | null) => boolean) | null = null
  readonly mountId: string
  readonly prefix: string
  readonly vfs: VFS
  // The backend's own walkLimit, kept from before any mount settles the VFS's.
  readonly backendWalkLimit: number
  // The functions the VFS answers itself, read once when it is mounted: each
  // dispatcher call it defines, and `read_range` when the backend
  // takes byte windows. A command asks its mount's row (`MountView.answers`).
  calls: ReadonlySet<string>
  mode: MountMode
  readonly read: ReadSpec
  readonly write: WritePolicy
  // `index` is this same store scoped by the cache manager, which is
  // what ops and commands receive.
  readonly indexStore: IndexCacheStore
  readonly indexConfig: IndexConfig | undefined
  readonly inheritsIndex: boolean
  readonly vfsRef: string | null
  readonly sync: MountSyncConfig | null
  /**
   * The paths machines changed under a `sync: never` mount, which host calls
   * must not read past or write over.
   */
  readonly machineChanges: MachineChanges | null
  readonly activity = new Activity()
  retiring = false
  beforeUse: (() => Promise<void>) | null = null
  private readonly readyLock = new KeyLock()

  /**
   * Per-path revision pins installed at Workspace.load time. Read
   * functions consult these via the {@link revisionFor} contextvar
   * lookup; on a hit, the backend GET pins to the recorded revision so
   * replay serves the exact bytes the agent saw. Empty during normal
   * runs; populated only by the snapshot loader.
   */
  readonly revisions = new Map<string, string>()

  cacheManager: CacheManager | null = null
  private writeContextFor: { manager: CacheManager; context: WriteContext } | null = null

  private cmds = new Map<CmdKey, Command>()
  // The keys of `cmds` a user registered (`registerCommands`), not mirage.
  private userKeys = new Set<CmdKey>()
  private readonly generalCmds = new Map<string, Command>()
  // name -> the root command registered and the tree it walks
  private trees = new Map<string, [Command, CLI]>()
  private cmdSpecs = new Map<string, MountCommandSpec>()
  readonly commandLimits = new Map<string, Limit>()
  treesChanged: (() => void) | null = null

  /**
   * The functions the VFS answers itself, read when it is mounted and again
   * when its `walkLimit` is settled (a backend answers `files_containing` only
   * under a cap), plus `read_range` when the backend takes byte windows.
   * A staged mount answers no copy of its store's own: a copy is its
   * destination's bytes, which the mount holds, so `cp` reads and writes.
   * Mirrors Python's `answered_calls`.
   */
  answeredCalls(): ReadonlySet<string> {
    const vfs = this.vfs
    const held = this.write === WritePolicy.STAGED ? STAGED_COPIES : new Set<string>()
    const calls = new Set(
      [...declaredCalls(vfs.constructor as { prototype: unknown }).keys()].filter(
        (name) => vfs.supports(name) && !held.has(name),
      ),
    )
    if (vfs.readsRanges) {
      calls.add('read_range')
      if (vfs.pinsRanges()) calls.add('read_versioned_range')
    }
    if (vfs.searchCoversTree && vfs.searchInWalkOrder) calls.add('search_in_walk_order')
    if (vfs.supportsMetadataProjection()) calls.add('metadata_projection')
    if (vfs.individualStatRequests) calls.add('individual_stat_requests')
    if (vfs.supports('readMany')) calls.add('read_many')
    const whole = calls.has('read_many') && !vfs.windowedBatchesOnly()
    const batch = vfs.supports('batchRead')
    if (vfs.boundedReadAhead) {
      if (whole) calls.add('bounded_read_many')
      // Read-ahead prefers batchRead, whose per-file limit alone
      // does not bound the sum of unknown-size files.
      if (!batch) calls.add('bounded_read_ahead')
    }
    if (whole || batch) calls.add('batches_whole_files')
    return calls
  }

  /** The bottom layer of a command's limit on this mount: its backend's `walkLimit`. */
  get defaultLimit(): Limit {
    return new Limit({ walkLimit: this.vfs.walkLimit })
  }
  // first token -> descending token counts of multi-word command names
  // (e.g. "gws docs documents get"); backs longest-prefix command
  // resolution. null until first built; invalidated on register.
  private prefixIndex: Map<string, number[]> | null = null

  constructor(init: MountInit) {
    const prefix = init.prefix
    if (!prefix.startsWith('/')) {
      throw new Error(`prefix must start with /: ${prefix}`)
    }
    if (!prefix.endsWith('/')) {
      throw new Error(`prefix must end with /: ${prefix}`)
    }
    if (prefix.includes('//')) {
      throw new Error(`prefix must not contain //: ${prefix}`)
    }
    for (const [filetype, renderer] of Object.entries(init.vfs.renderers)) {
      if (typeof (init.vfs as unknown as Record<string, unknown>)[renderer] !== 'function') {
        throw new TypeError(
          `${init.vfs.constructor.name}.renderers maps '${filetype}' to '${renderer}', which is not a method`,
        )
      }
    }
    this.mountId = (init.ids ?? new SystemIdSource()).uuid7()
    this.prefix = prefix
    this.vfs = init.vfs
    this.backendWalkLimit = init.vfs.walkLimit
    this.mode = init.mode ?? MountMode.READ
    // A frozen copy carrying the coerced policy, not the caller's object.
    //
    // Frozen because Python's `ReadSpec` is a frozen dataclass, so the
    // same spec cannot be edited after the mount-time verdict passed it;
    // a plain JS object can, which would let a caller flip a RAM mount to
    // `fresh` behind the verdict's back.
    //
    // Coerced because `ReadPolicy` is a string-const object: a runtime
    // spec carrying `'FRESH'` matches no `===` downstream -- the gate, the
    // operand probe -- so the mount would pass its capability check
    // and then read as `bounded` everywhere, which is the silent
    // downgrade the policy exists to remove. The Python twin normalizes
    // at this same point.
    const spec = init.read ?? DEFAULT_READ_SPEC
    this.read = Object.freeze({ ...spec, policy: coerceReadPolicy(spec.policy) })
    // What the client keeps of its own (a store's search results) is served
    // under the same policy.
    init.vfs.client.govern?.(this.read)
    // Coerced so an untyped caller's bare string still matches `===`.
    this.write = coerceWritePolicy(init.write)
    this.calls = this.answeredCalls()
    this.indexStore = init.index ?? buildIndex(undefined, init.vfs.indexTtl)
    this.indexConfig = init.indexConfig === undefined ? undefined : { ...init.indexConfig }
    this.inheritsIndex = init.inheritsIndex ?? false
    this.vfsRef = init.vfsRef ?? null
    this.sync = init.sync ?? null
    this.machineChanges =
      this.sync?.mode === 'never' ? new MachineChanges(this.prefix, () => this.mode) : null
  }

  /** Whether this mount answers the op `name`. */
  answers(name: string): boolean {
    return this.callers(name, null).length > 0
  }

  /**
   * The VFS as the owner of `access` sees it: the device mount's view of that
   * session's descriptors, or the history view of its commands, which a
   * browser call cannot find any other way.
   */
  private viewFor(access?: SessionAccess): VFS {
    if (access === undefined) return this.vfs
    if (this.vfs instanceof DevVFS) return this.vfs.forSession(access.sessionId, access.streamAt)
    if (this.vfs instanceof HistoryViewVFS) return this.vfs.forSession(access.sessionId)
    return this.vfs
  }

  /** The live pipe a read of `path` takes bytes from, which another task is still writing. Mirrors Python's `live_pipe`. */
  livePipe(path: string, access?: SessionAccess): DevicePipe | null {
    const client = this.viewFor(access).client
    if (!(client instanceof RAMState)) return null
    return activePipe(client, norm('/' + mountKey(path, rstripSlash(this.prefix))))
  }

  /** Whether a live pipe sits at `path` or below it. Mirrors Python's `holds_live_pipe`. */
  holdsLivePipe(path: string, access?: SessionAccess): boolean {
    const client = this.viewFor(access).client
    if (!(client instanceof RAMState)) return false
    return pipeBelow(client, norm('/' + mountKey(path, rstripSlash(this.prefix))))
  }

  /**
   * Whether the workspace's file cache keeps this mount's reads: its backend
   * caches them and the workspace has a cache that keeps anything, which it
   * has only where its options ask for one.
   */
  get cachesReads(): boolean {
    return this.cacheManager?.cachesReads ?? false
  }

  /** Metadata access bound to this mount's ownership. */
  get index(): IndexCacheStore {
    return this.cacheManager?.scopeIndex() ?? this.indexStore
  }

  /** Finish deferred mount preparation before any backend or cache read. */
  async use<T>(fn: () => Promise<T>): Promise<T> {
    await this.ensureReady()
    this.checkActive()
    const release = this.activity.acquire()
    try {
      return await fn()
    } finally {
      release()
    }
  }

  async ensureReady(): Promise<void> {
    this.checkActive()
    if (this.beforeUse === null) return
    await this.readyLock.withLock('', async () => {
      if (this.beforeUse !== null) {
        await this.beforeUse()
        this.beforeUse = null
      }
    })
    this.checkActive()
  }

  private checkActive(): void {
    if (this.retiring) throw ebusy(this.prefix)
    currentCaller().fileSignal?.throwIfAborted()
  }

  /**
   * This mount's mode narrowed by the owner's cap, or the live sessions'
   * when no owner is supplied. The configured mode is the ceiling; a
   * session's mode can only weaken it.
   */
  effectiveMode(access?: SessionAccess): MountMode {
    return effectiveMountMode(this.prefix, this.mode, access)
  }

  // ── command registration ──────────────────────────

  register(cmd: Command): void {
    this.userKeys.add(this.put(cmd))
  }

  private put(cmd: Command): CmdKey {
    const key = cmdKey(cmd.name, cmd.filetype)
    this.cmds.set(key, cmd)
    this.cmdSpecs.set(cmd.name, cmd.spec)
    this.prefixIndex = null
    return key
  }

  registerGeneral(cmd: Command): void {
    this.generalCmds.set(cmd.name, cmd)
    this.cmdSpecs.set(cmd.name, cmd.spec)
    this.prefixIndex = null
  }

  /**
   * The command every mount shares by this name, which `resolveCommand`
   * falls back to; null for a name it has none of. Mirrors Python's
   * `general_command`.
   */
  generalCommand(cmdName: string): Command | null {
    return this.generalCmds.get(cmdName) ?? null
  }

  resolveCommand(cmdName: string, extension: string | null = null): Command | null {
    if (extension !== null && extension !== '') {
      const specific = this.cmds.get(cmdKey(cmdName, extension))
      if (specific !== undefined) return specific
    }
    const byVfs = this.cmds.get(cmdKey(cmdName, null))
    if (byVfs !== undefined) return byVfs
    const general = this.generalCmds.get(cmdName)
    if (general !== undefined) return general
    // Fall back to any filetype variant so callers without an extension can
    // still find the command; the actual handler is picked by runCommand.
    for (const rc of this.cmds.values()) {
      if (rc.name === cmdName) return rc
    }
    return null
  }

  /**
   * Whether a run of `cmdName` on an operand with `extension` can reach a
   * handler that declares it may write. Every handler the run's cascade tries
   * counts, the filetype one first, since one that declines hands the run to
   * the next. The directory probe a run makes (`pickHandlers`) is not made,
   * so a directory named like a file counts its filetype handler too.
   * `builtins` is false when the line's options leave mirage's own handlers
   * nothing to write (`LineFacts.writes`); a user command counts either way.
   * Mirrors Python's MountEntry.may_write.
   */
  mayWrite(cmdName: string, extension: string | null = null, builtins = true): boolean {
    return this.resolveCascade(cmdName, extension).some(
      (cmd) => cmd.write && (builtins || this.isUserCommand(cmd)),
    )
  }

  /**
   * How many leading words form a registered command name here. Command
   * names may span several words ("gws docs documents get"), git-style.
   * Returns the length of the longest registered name that is a prefix of
   * `words`, or 1 (the bare first token) if no multi-word name matches; 0
   * for no words.
   */
  longestCommandMatch(words: string[]): number {
    if (words.length === 0) return 0
    if (this.prefixIndex === null) {
      const index = new Map<string, Set<number>>()
      const names = new Set<string>([
        ...this.cmdSpecs.keys(),
        ...[...this.cmds.values()].map((rc) => rc.name),
        ...this.generalCmds.keys(),
      ])
      for (const name of names) {
        const tokens = name.split(' ')
        const [first] = tokens
        if (first === undefined || tokens.length <= 1) continue
        const lengths = index.get(first) ?? new Set<number>()
        lengths.add(tokens.length)
        index.set(first, lengths)
      }
      this.prefixIndex = new Map([...index].map(([k, v]) => [k, [...v].sort((a, b) => b - a)]))
    }
    const [first] = words
    if (first === undefined) return 1
    for (const length of this.prefixIndex.get(first) ?? []) {
      if (
        length <= words.length &&
        this.resolveCommand(words.slice(0, length).join(' ')) !== null
      ) {
        return length
      }
    }
    return 1
  }

  allCommands(): readonly Command[] {
    const seen = new Set<string>()
    const out: Command[] = []
    for (const rc of this.cmds.values()) {
      if (seen.has(rc.name)) continue
      seen.add(rc.name)
      out.push(rc)
    }
    for (const rc of this.generalCmds.values()) {
      if (seen.has(rc.name)) continue
      seen.add(rc.name)
      out.push(rc)
    }
    return out
  }

  specFor(cmdName: string): CommandSpec | null {
    return this.cmdSpecs.get(cmdName) ?? null
  }

  /**
   * The grammar this mount reads a builtin's name by in place of the builtin's,
   * null where it has none and for a name no builtin has.
   *
   * Null as well where its commands by that name differ, as one it registers for
   * a file type alone can: no one of them then reads a line for the others.
   * Mirrors Python's `own_grammar`.
   */
  ownGrammar(cmdName: string): CommandSpec | null {
    const spec = this.specFor(cmdName)
    if (spec === null || SPECS[cmdName] === undefined || isBuiltinGrammar(cmdName, spec))
      return null
    const said = (each: CommandSpec): string => JSON.stringify([each, [...each.ignoreTokens]])
    const plain = this.resolveCommand(cmdName)
    const commands = [...this.cmds.values()].filter((cmd) => cmd.name === cmdName)
    if (plain !== null) commands.push(plain)
    return commands.every((cmd) => said(cmd.spec) === said(spec)) ? spec : null
  }

  /** Whether a builtin directory search can select handlers by suffix. */
  requiresFileScopes(cmdName: string): boolean {
    for (const cmd of this.cmds.values()) {
      if (cmd.name === cmdName && cmd.filetype !== null && cmd.filetype !== '') {
        const directory = this.resolveCascade(cmdName, null)
        return (
          directory.length > 0 &&
          directory.every((handler) => isBuiltinGrammar(cmdName, handler.spec))
        )
      }
    }
    return false
  }

  commands(): Record<string, (string | null)[]> {
    const result = new Map<string, (string | null)[]>()
    for (const rc of this.cmds.values()) {
      const list = result.get(rc.name) ?? []
      list.push(rc.filetype)
      result.set(rc.name, list)
    }
    for (const name of this.generalCmds.keys()) {
      if (!result.has(name)) result.set(name, [])
    }
    const out: Record<string, (string | null)[]> = {}
    for (const name of [...result.keys()].sort(compareCodePoints)) {
      out[name] = (result.get(name) ?? []).sort((a, b) =>
        a === null || b === null
          ? Number(a !== null) - Number(b !== null)
          : compareCodePoints(a, b),
      )
    }
    return out
  }

  /**
   * Whether the backend handles byte windows for this path. A filetype
   * renderer can change the offsets. A backend may fetch more than the
   * requested bytes to assemble a window.
   */
  readsRanges(path: string): boolean {
    return this.vfs.readsRanges && !this.renders(getExtension(path))
  }

  /**
   * Refuse a write the mount's mode no longer grants at any path. Admission
   * judged the mode before the call waited for the mount and for its write
   * lock; `setMountMode` can make the mount read-only in between, so the mode
   * is read again as the backend call starts. A call that reaches a subtree
   * (a rename, a tree removal or copy) is refused by a read-only region
   * anywhere below its paths, and a copy only reads its source. Mirrors
   * Python's `require_writable`.
   */
  requireWritable(
    name: string,
    path: PathSpec,
    values: readonly unknown[],
    access?: SessionAccess,
  ): void {
    const mark = declared(this.vfs.constructor, name)
    if (mark === null || !WRITE_EFFECTS.includes(mark.effect)) return
    const others = values.filter((value): value is PathSpec => value instanceof PathSpec)
    requirePathsWritable(
      mark.effect === Effect.COPY ? others : [path, ...others],
      this.prefix,
      this.mode,
      mark.subtree,
      access,
    )
  }

  /**
   * The first name down `virtual` that this VFS cannot hold (`byteNames`), as
   * the path that ends there; null when it can hold them all. Mirrors Python's
   * `unspelled`.
   */
  unspelled(virtual: string): string | null {
    if (this.vfs.byteNames || isUtf8(virtual)) return null
    const base = rstripSlash(this.prefix)
    const names = stripSlash(virtual.slice(base.length)).split('/')
    const at = names.findIndex((name) => !isUtf8(name))
    return at < 0 ? null : [base, ...names.slice(0, at + 1)].join('/')
  }

  /** Whether this VFS can hold every name down `virtual`. Mirrors Python's `spells`. */
  spells(virtual: string): boolean {
    return this.unspelled(virtual) === null
  }

  /**
   * Refuse a name this VFS cannot hold: nothing is there (ENOENT), and the name
   * itself cannot be made (EINVAL). Mirrors Python's `require_spelled`.
   */
  requireSpelled(
    name: string,
    path: PathSpec,
    args: readonly unknown[] = [],
    kwargs: OpKwargs = {},
  ): void {
    const mark = declared(this.vfs.constructor, name)
    const first = this.unspelled(path.virtual)
    if (first !== null) {
      const makes =
        (mark?.creates === true || mark?.effect === Effect.CREATE) && kwargs.no_create !== true
      if (makes && first === rstripSlash(path.virtual)) throw invalidName(path)
      throw makes && kwargs.parents === true ? invalidName(first) : enoent(path)
    }
    if (mark?.effect !== Effect.RENAME && mark?.effect !== Effect.COPY) return
    const dst = args[0]
    if (!(dst instanceof PathSpec)) return
    const landing = this.unspelled(dst.virtual)
    if (landing !== null)
      throw landing === rstripSlash(dst.virtual) ? invalidName(dst) : enoent(dst)
  }

  /** Refuse a keyword `name` does not take, as a cold call would. Mirrors Python's `refuse_keywords`. */
  refuseKeywords(name: string, kwargs: OpKwargs): void {
    taken(name, kwargs)
  }

  /**
   * Whether the VFS renders a read of `filetype`. A rendered read is never
   * served from or kept in the file cache.
   */
  renders(filetype: string | null): boolean {
    return filetype !== null && Object.hasOwn(this.vfs.renderers, filetype)
  }

  /**
   * Batch-register user commands. Mirrors Python's `Mount.register_commands(...)`.
   * Each one is this mount's own, keyed by name and filetype, so it wins
   * over the shared commands of that name, and is a user command
   * (`isUserCommand`): refused before it writes to a read-only one. Multi-VFS entries are filtered as
   * `ownCommands` says. A `CLI` serves its verbs as a command tree on this
   * mount, under its root's name: a line naming it walks the tree as an
   * installed CLI's does and runs the leaf on this mount's client
   * (`runLeaf`); a tree that declares an installation's own setting throws.
   * A tree the workspace's command rules name is checked against its
   * grammar as it arrives (`treesChanged`); one a rule no longer fits
   * throws `PolicyError` and is not served.
   */
  registerCommands(items: readonly MountCommand[]): void {
    if (items.length === 0) return
    const [commands, trees] = this.ownCommands(items)
    const held =
      trees.length > 0 && this.treesChanged !== null
        ? {
            cmds: new Map(this.cmds),
            cmdSpecs: new Map(this.cmdSpecs),
            userKeys: new Set(this.userKeys),
            trees: new Map(this.trees),
          }
        : null
    for (const cmd of commands) this.register(cmd)
    for (const [root, cli] of trees) this.trees.set(root.name, [root, cli])
    if (held === null || this.treesChanged === null) return
    try {
      this.treesChanged()
    } catch (err) {
      this.cmds = held.cmds
      this.cmdSpecs = held.cmdSpecs
      this.userKeys = held.userKeys
      this.trees = held.trees
      this.prefixIndex = null
      throw err
    }
  }

  /**
   * Register mirage's own commands for this mount's VFS (a builtin backend's
   * table), filtered as `registerCommands` filters; they are not user
   * commands. Mirrors Python's `Mount._register_builtins`.
   */
  registerBuiltinCommands(items: readonly Command[]): void {
    for (const cmd of this.ownCommands(items)[0]) {
      this.userKeys.delete(this.put(cmd))
    }
  }

  /**
   * The entries of `items` this mount registers: multi-VFS entries (sharing
   * the same name across mounts) are filtered to this mount's VFS kind; if a
   * name has entries but none match this mount, throw.
   */
  private ownCommands(items: readonly MountCommand[]): [Command[], [Command, CLI][]] {
    const kind = this.vfs.name
    interface Group {
      toRegister: Command[]
      attempted: Set<string>
    }
    const groups = new Map<string, Group>()
    const trees: [Command, CLI][] = []
    for (const entry of items) {
      let item: Command
      if (entry instanceof CLI) {
        item = treeCommand(entry)
        trees.push([item, entry])
      } else {
        item = entry
      }
      let g = groups.get(item.name)
      if (!g) {
        g = { toRegister: [], attempted: new Set() }
        groups.set(item.name, g)
      }
      if (item.vfs === null || item.vfs === kind) g.toRegister.push(item)
      else g.attempted.add(item.vfs)
    }
    for (const [name, g] of groups) {
      if (g.toRegister.length === 0) {
        const list = [...g.attempted].sort(compareCodePoints)
        throw new Error(
          `command '${name}' is for VFS(s) [${list.map((r) => `'${r}'`).join(', ')}], not '${kind}'`,
        )
      }
    }
    return [[...groups.values()].flatMap((g) => g.toRegister), trees]
  }

  /**
   * Each command tree this mount serves, keyed by its name (`cliFor`).
   * Mirrors Python's `MountEntry.served_trees`.
   */
  servedTrees(): Map<string, CLI> {
    const out = new Map<string, CLI>()
    for (const name of this.trees.keys()) {
      const tree = this.cliFor(name)
      if (tree !== null) out.set(name, tree)
    }
    return out
  }

  /**
   * The command tree this mount serves under `cmdName`, null when the name
   * resolves to any other command here. Mirrors Python's
   * `MountEntry.cli_for`.
   */
  cliFor(cmdName: string): CLI | null {
    const tree = this.trees.get(cmdName)
    if (this.resolveCommand(cmdName) !== tree?.[0]) return null
    return tree[1]
  }

  /**
   * What answers `name` on this mount, in the order to try.
   *
   * A rendered filetype's renderer answers a read before `read` does,
   * window and all, and the first answer that is not null wins. The rest
   * is the dispatcher's own shape around the VFS's functions: a read takes a
   * window, `append` and `pwrite` are a rewrite where the VFS only writes
   * whole files, and `mkdir` refuses a taken name first. Only a method
   * marked `@vfsCall` is reachable by name, and a custom one is handed the
   * scope and the op's positional arguments.
   * Mirrors Python's `MountEntry._callers`.
   */
  callers(name: string, filetype: string | null, vfs: VFS = this.vfs): OpCall[] {
    if (name === 'read') {
      const levels: OpCall[] = []
      const renderer = filetype !== null ? vfs.renderers[filetype] : undefined
      const render =
        renderer === undefined
          ? undefined
          : (vfs as unknown as Record<string, ReadFn | undefined>)[renderer]
      if (render !== undefined) {
        levels.push((scope, _args, kw) =>
          readWindow(render.bind(vfs), true, false, scope, kw, handedOf(kw), this.indexStore.clock),
        )
      }
      if (vfs.supports('read')) {
        const read: ReadFn = (path, given, offset, size) =>
          vfs.read(path, given, offset, size, callerSignal())
        levels.push(async (scope, _args, kw) => {
          const data = await readWindow(
            read,
            vfs.readsRanges,
            vfs instanceof RAMVFS,
            scope,
            kw,
            handedOf(kw),
            this.indexStore.clock,
          )
          if (kw.size !== 0) await this.observe(kw.index ?? this.index, [scope])
          return data
        })
      }
      return levels
    }
    if (name === 'write' && vfs.supports('write')) {
      return [(scope, args, kw) => this.writeSource(vfs, scope, writeSource(args), false, kw)]
    }
    if (name === 'append' && (vfs.supports('append') || vfs.supports('write'))) {
      return [(scope, args, kw) => this.writeSource(vfs, scope, writeSource(args), true, kw)]
    }
    if (name === 'truncate' || name === 'pwrite') {
      const native = vfs.supports(name)
      if (native ? declared(vfs.constructor, name) === null : !vfs.supports('write')) return []
      if (name === 'truncate') {
        return [
          (scope, [length], kw) => {
            if (typeof length !== 'number')
              throw new TypeError('truncate op requires a number length as the first arg')
            const noCreate = kw.no_create === true
            return native
              ? vfs.truncate(scope, length, noCreate, handedOf(kw))
              : this.truncateByRewrite(scope, length, noCreate, kw.index)
          },
        ]
      }
      return [
        (scope, args, kw) => {
          const data = writeSource(args)
          if (typeof args[1] !== 'number')
            throw new TypeError('pwrite op requires a number offset as the second arg')
          const offset = expectOffset(args[1], scope)
          return native
            ? this.pwriteSource(vfs, scope, data, offset, handedOf(kw))
            : this.pwriteByRewrite(scope, data, offset, kw.index)
        },
      ]
    }
    if (declared(vfs.constructor, name) === null) return []
    if (!vfs.supports(name)) return []
    switch (name) {
      case 'readdir':
        return [
          (scope, _args, kw) => {
            const advice = kw[WALK_REMAINING_DEPTH]
            const remainingDepth =
              typeof advice === 'function' &&
              (kw.index ?? this.index) === this.index &&
              this.index.ttl > 0
                ? advice()
                : 1
            currentCaller().fileSignal?.throwIfAborted()
            const options: ReadDirOptions = Object.freeze({ ...handedOf(kw), remainingDepth })
            return vfs.readdir(scope, options)
          },
        ]
      case 'stat':
        return [(scope, _args, kw) => vfs.stat(scope, handedOf(kw))]
      case 'create':
        return [(scope, _args, kw) => vfs.create(scope, handedOf(kw))]
      case 'mkdir':
        return [
          (scope, _args, kw) => this.mkdir(scope, kw.parents === true, kw.index, handedOf(kw)),
        ]
      case 'unlink':
        return [(scope, _args, kw) => vfs.unlink(scope, handedOf(kw))]
      case 'rmdir':
        return [(scope, _args, kw) => vfs.rmdir(scope, handedOf(kw))]
      case 'rename':
        return [(scope, args, kw) => vfs.rename(scope, dstArg(args[0]), handedOf(kw))]
      case 'copy':
        return [(scope, args, kw) => vfs.copy(scope, dstArg(args[0]), callerSignal(), handedOf(kw))]
      case 'dir_copy':
        return [(scope, args, kw) => vfs.dirCopy(scope, dstArg(args[0]), handedOf(kw))]
      case 'rm_r':
        return [(scope, _args, kw) => vfs.rmR(scope, handedOf(kw))]
      case 'first_lines':
        return [(scope, args, kw) => vfs.firstLines(scope, args[0] as number, handedOf(kw))]
      case 'last_lines':
        return [(scope, args, kw) => vfs.lastLines(scope, args[0] as number, handedOf(kw))]
      case 'line_count':
        return [(scope, _args, kw) => vfs.lineCount(scope, handedOf(kw))]
      case 'checksum':
        return [(scope, args, kw) => vfs.checksum(scope, args[0] as string, handedOf(kw))]
      case 'follow':
        return [
          (scope, args, kw) =>
            vfs.follow(scope, args[0] as number, args[1] as number, handedOf(kw)),
        ]
      case 'read_tree':
        return [(scope, _args, kw) => vfs.readTree(scope, handedOf(kw))]
      case 'walk_tree':
        return [
          async (scope, _args, kw) => {
            const batches = await vfs.walkTree(scope, handedOf(kw))
            return batches === null ? null : untilAborted(batches)
          },
        ]
      case 'search_files':
        return [
          (scope, args, kw) =>
            vfs.searchFiles(scope, fileSearchQueryArg(args.length === 1 ? args[0] : undefined), {
              inlineBytes: Number(kw.inline_bytes),
              handed: handedOf(kw),
              signal: callerSignal(),
            }),
        ]
      case 'files_containing':
        return [
          (scope, args, kw) =>
            vfs.filesContaining(
              scope,
              args[0] as string,
              { wholeWord: kw.whole_word === true, ignoreCase: kw.ignore_case === true },
              handedOf(kw),
            ),
        ]
      case 'lines_containing':
        return [
          (scope, args, kw) =>
            vfs.linesContaining(
              scope,
              args[0] as string,
              { ignoreCase: kw.ignore_case === true },
              handedOf(kw),
            ),
        ]
      case 'before_full_walk':
        return [
          (scope, _args, kw) =>
            vfs.beforeFullWalk(scope, typeof kw.files === 'number' ? kw.files : null, handedOf(kw)),
        ]
      case 'setattr':
        return [(scope, _args, kw) => vfs.setattr(scope, kw as SetAttrFields, handedOf(kw))]
      default: {
        const method = (vfs as unknown as Record<string, (...args: unknown[]) => unknown>)[name]
        return method === undefined ? [] : [(scope, args) => method.call(vfs, scope, ...args)]
      }
    }
  }

  /**
   * A write or append of bytes or a stream, handed to the VFS's `write` /
   * `append` as it came, an append by rewrite where it has none. Every
   * `write` is told `atomic`; one that collects first already lands whole.
   * Mirrors Python's `MountEntry._write_op` / `_append_op`.
   */
  private async writeSource(
    vfs: VFS,
    path: PathSpec,
    data: ByteSource,
    append: boolean,
    kw: OpKwargs,
  ): Promise<WriteResult> {
    try {
      if (!append) {
        return await vfs.write(path, data, callerSignal(), handedOf(kw), kw.atomic === true)
      }
      if (vfs.supports('append')) return await vfs.append(path, data, handedOf(kw), callerSignal())
      return await this.appendByRewrite(path, data, kw.index)
    } finally {
      await closeQuietly(data)
    }
  }

  private appendByRewrite(
    path: PathSpec,
    data: ByteSource,
    index: IndexCacheStore = this.index,
  ): Promise<WriteResult> {
    return appendBySpooledRewrite(
      (p, spool) => this.readInto(index, p, spool),
      (request) => this.replaceAt(index, request),
      (p) => this.statAt(index, p),
      path,
      data,
    )
  }

  /**
   * A pwrite handed to the VFS's `pwrite`: bytes as they came, a stream a
   * window at a time at increasing offsets, so memory holds one window
   * whatever its length. Mirrors Python's `MountEntry._pwrite`.
   */
  private async pwriteSource(
    vfs: VFS,
    path: PathSpec,
    data: ByteSource,
    offset: number,
    handed: Handed | undefined,
  ): Promise<WriteResult> {
    if (data instanceof Uint8Array) return vfs.pwrite(path, data, offset, handed, callerSignal())
    let at = offset
    let result: WriteResult = undefined
    for await (const window of rechunk(data, MEMORY_LIMIT)) {
      result = await vfs.pwrite(path, window, at, handed, callerSignal())
      at += window.byteLength
    }
    if (at === offset) {
      result = await vfs.pwrite(path, new Uint8Array(), at, handed, callerSignal())
    }
    return result
  }

  private pwriteByRewrite(
    path: PathSpec,
    data: ByteSource,
    offset: number,
    index: IndexCacheStore = this.index,
  ): Promise<void> {
    return pwriteByStreamedRewrite(
      (p, spool) => this.readInto(index, p, spool),
      (request) => this.replaceAt(index, request),
      (p) => this.statAt(index, p),
      path,
      data,
      offset,
    )
  }

  private truncateByRewrite(
    path: PathSpec,
    length: number,
    noCreate: boolean,
    index: IndexCacheStore = this.index,
  ): Promise<void> {
    return truncateByRewrite(
      (p) => this.readAt(index, p),
      (request) => this.replaceAt(index, request),
      path,
      length,
      noCreate,
    )
  }

  private async replaceAt(index: IndexCacheStore, request: ReplaceRequest): Promise<WriteResult> {
    try {
      requireSupported(
        this.vfs.conditionSupport,
        this.vfs.name,
        request.path,
        'put',
        request.condition,
      )
      if (request.condition.kind === 'any' && !this.vfs.supports('_replace'))
        return await this.writeAt(index, request.path, request.body)
      return await this.vfs._replace(
        request,
        callerSignal(),
        await this.handedFor('write', request.path, null, index),
      )
    } finally {
      await closeQuietly(request.body)
    }
  }

  /** The VFS's read of a whole file, handed what is at its path. */
  private readAt(index: IndexCacheStore, path: PathSpec): Promise<Uint8Array> {
    return collected(
      this.answer(this.vfs, index, path),
      path,
      undefined,
      index.clock,
      this.vfs instanceof RAMVFS,
    )
  }

  /**
   * Fill `spool` with the VFS's read of a whole file, answering the version
   * the read carried, as `readAt` publishes it. Mirrors Python's `_read_into`.
   */
  private async readInto(
    index: IndexCacheStore,
    path: PathSpec,
    spool: ByteSpool,
  ): Promise<string | null> {
    const [found, version] = await readVersioned(path, () => this.answer(this.vfs, index, path))
    if (found instanceof Uint8Array) {
      await spool.fill(found)
      return version
    }
    const [, records] = await recorded(() => spool.fill(found), index.clock)
    return latestFingerprint(records, path.virtual)
  }

  /**
   * What `vfs`'s read of a whole file answers, called with the stats it
   * declares. Mirrors Python's `_answer`.
   */
  private async answer(
    vfs: VFS,
    index: IndexCacheStore,
    path: PathSpec,
    signal?: AbortSignal,
    demand: Pick<Handed, 'consumeAll' | 'checkRemaining'> = {},
  ): Promise<ByteSource> {
    const handed = await this.handedFor('read', path, null, index)
    currentCaller().fileSignal?.throwIfAborted()
    return vfs.read(path, { ...handed, ...demand }, 0, null, signal)
  }

  /** The VFS's write of a whole file, handed what is at its path and the directory it goes in. */
  private async writeAt(
    index: IndexCacheStore,
    path: PathSpec,
    data: ByteSource,
  ): Promise<WriteResult> {
    return this.vfs.write(
      path,
      data,
      callerSignal(),
      await this.handedFor('write', path, null, index),
    )
  }

  private async mkdir(
    path: PathSpec,
    parents: boolean,
    index: IndexCacheStore = this.index,
    handed?: Handed,
  ): Promise<WriteResult> {
    if (!this.vfs.refusesTaken) await refuseTaken((p) => this.statAt(index, p), path, parents)
    currentCaller().fileSignal?.throwIfAborted()
    if (parents && this.wants('mkdir').includes('parent')) return this.mkdirLevels(path, index)
    const made = await this.vfs.mkdir(path, parents, handed)
    // A directory made new holds nothing yet.
    if (!parents && made instanceof FileStat) await index.setDir(indexKey(this.prefix, path), [])
    return made
  }

  /**
   * `mkdir -p` on a backend that makes a directory inside its parent's entry:
   * one level at a time, from the mount root down. The level above does not
   * exist yet when the one below needs it as its parent, so each level's
   * create answers its new stat and the index keeps it where the next level
   * looks for its parent, with its own listing, which is empty. A level that
   * is there already is passed, a directory or not: a file there is ENOTDIR
   * for the level below, as mkdir(2) finds. Mirrors Python's `_mkdir_levels`.
   */
  private async mkdirLevels(path: PathSpec, index: IndexCacheStore): Promise<WriteResult> {
    const names = path.vfsPath.split('/').filter((name) => name !== '')
    const root = rstripSlash(this.prefix)
    let made: WriteResult = undefined
    for (let depth = 1; depth <= names.length; depth++) {
      const level = this.scope(`${root}/${names.slice(0, depth).join('/')}`)
      const key = indexKey(this.prefix, level)
      const found = await this.entry(level, index)
      if (found !== null) {
        if (found.type !== FileType.DIRECTORY) throw enotdir(level)
        continue
      }
      const parent = await this.entry(this.folder(level), index)
      made = await this.vfs.mkdir(level, false, parent === null ? {} : { parent })
      if (made instanceof FileStat) {
        await index.addEntry(key, made)
        await index.setDir(key, [])
      }
    }
    return made
  }

  /**
   * Whether the VFS lists, so the mount keeps its listings as stats. Mirrors
   * Python's `_lists`.
   */
  private get lists(): boolean {
    return this.vfs.supports('readdir')
  }

  /** The index key of this mount's root, which no listing names. */
  private get rootKey(): string {
    return rstripSlash(this.prefix) || '/'
  }

  /**
   * The directory holding `scope`, keyed below this mount; a glob word stands
   * for the directory it lists, and the root holds itself.
   */
  private folder(scope: PathSpec): PathSpec {
    const target = scope.pattern !== null ? scope.dir : scope
    if (indexKey(this.prefix, target) === this.rootKey) return target
    const virtual = rstripSlash(target.virtual)
    return this.scope(virtual.slice(0, virtual.lastIndexOf('/')) || '/')
  }

  /** The stats the VFS's function `name` declares it is handed. */
  private wants(name: string): readonly (keyof Handed)[] {
    return this.vfs.handed[methodName(name)] ?? []
  }

  /**
   * What is at `scope`, as its parent's listing names it, listing the parent
   * when no stored listing does. Under `fresh` the running command's check of
   * `scope` already asked the backend, so its answer stands in for the walk;
   * a check itself always walks. A miss right after a listing of the parent
   * landed, with no listing left now, says only that a check cleared the index
   * mid-lookup, so it is looked up once more. Mirrors Python's `_entry`.
   */
  private async entry(scope: PathSpec, index: IndexCacheStore): Promise<FileStat | null> {
    const key = indexKey(this.prefix, scope)
    if (key === this.rootKey || !this.lists) return null
    if (this.cacheManager !== null && !(index instanceof ListingCheckStore)) {
      const probed = this.cacheManager.probedStat(scope)
      if (probed !== null) return probed
    }
    const asked: string[] = []
    const listed: string[] = []
    const fetched = new Map<string, FileStat | null>([[key, null]])
    const warm = async (): Promise<string[]> => {
      asked.push(key)
      const names = await this.listed(this.folder(scope), index, fetched)
      listed.push(key)
      return names
    }
    let row = (await entryAt(index, key, warm)) ?? fetched.get(key) ?? null
    if (
      row === null &&
      listed.length > 0 &&
      fetched.has(key) &&
      (await index.listDir(folderOf(key), key)).status === LookupStatus.NOT_FOUND
    ) {
      row = (await entryAt(index, key, warm)) ?? fetched.get(key) ?? null
    }
    if (row !== null) return row
    if (!fetched.has(key)) return null
    if (await beyondWindow(index, key)) return this.beyond(scope, index)
    if (!(await this.unproven(index, key))) {
      // A stored listing this lookup missed in may since have been replaced
      // by one running beside it; a listing it asked for itself stands.
      if (asked.length > 0) return null
      return (await entryAt(index, key, warm)) ?? fetched.get(key) ?? null
    }
    if (this.asksByPath) return this.beyond(scope, index)
    await index.invalidateDir(folderOf(key))
    return (await entryAt(index, key, warm)) ?? fetched.get(key) ?? null
  }

  /**
   * The row the stored listings answer a stat of `key` with, null for one the
   * backend must answer, a miss they do not prove (`unproven`) included.
   * Mirrors Python's `_stored_row`.
   */
  private async storedRow(index: IndexCacheStore, key: string): Promise<FileStat | null> {
    const row = await index.storedStat(key, (folder) => this.proves(index, folder))
    return row === null ? null : this.vfs.listedStat(row)
  }

  /**
   * Whether a complete listing of `folder` proves a name it leaves out absent:
   * always, but on a VFS that checks such a name again (`unproven`), only a
   * listing the running command fetched. Mirrors Python's `_proves`.
   */
  private proves(index: IndexCacheStore, folder: string): boolean {
    const checks = this.asksByPath || this.vfs.supports('write')
    return !checks || index.listedThisCommand(folder)
  }

  /** Whether the VFS's stat asks by path, handed no stored row. */
  private get asksByPath(): boolean {
    return this.lists && this.wants('stat').length === 0
  }

  /**
   * Whether the stored listings leave `key` out without proving it absent
   * (`unprovenMiss`), on a VFS that checks such a name again: one whose stat
   * asks by path (one stat) or one that writes (its folder is listed again),
   * where a stale miss would let a write land over a file another client
   * made. Mirrors Python's `_unproven`.
   */
  private async unproven(index: IndexCacheStore, key: string): Promise<boolean> {
    return (this.asksByPath || this.vfs.supports('write')) && unprovenMiss(index, key)
  }

  /** Expire listings contradicted by an admitted search answer. */
  async observeBatchHit(path: PathSpec): Promise<void> {
    await this.observe(this.index, [this.scope(path.virtual)])
  }

  /** Invalidate cached absences disproved by current backend answers. Mirrors Python's _observe. */
  private async observe(index: IndexCacheStore, scopes: readonly PathSpec[]): Promise<void> {
    if (!this.lists || index instanceof ListingCheckStore) return
    const paths = new Set<string>()
    for (const scope of scopes) {
      if (this.revisions.has(scope.virtual) || this.livePipe(scope.virtual) !== null) continue
      let key = indexKey(this.prefix, scope)
      while (key !== this.rootKey && key !== '/') {
        paths.add(key)
        key = folderOf(key)
      }
    }
    if (paths.size > 0) {
      try {
        await index.invalidateMissing([...paths].sort(compareCodePoints))
      } catch (err) {
        logger.warn?.(`listing observation not kept for ${this.prefix}`, err)
      }
    }
  }

  /** Observe existence once without pulling beyond the consumer's demand. */
  private async *observeStream(
    scope: PathSpec,
    index: IndexCacheStore,
    source: AsyncIterable<Uint8Array>,
  ): AsyncIterable<Uint8Array> {
    const iterator = source[Symbol.asyncIterator]()
    let observed = false
    try {
      for (;;) {
        currentCaller().fileSignal?.throwIfAborted()
        const next = await iterator.next()
        currentCaller().fileSignal?.throwIfAborted()
        if (next.done === true) break
        const chunk = next.value
        if (chunk.byteLength > 0 && !observed) {
          await this.observe(index, [scope])
          observed = true
          currentCaller().fileSignal?.throwIfAborted()
        }
        yield chunk
      }
      if (!observed) await this.observe(index, [scope])
    } finally {
      await closeQuietly(iterator)
    }
  }

  /**
   * What is at a path its folder's stored listing leaves out without proving
   * it absent (a window, or a listing another command fetched): the backend's
   * stat of it, handed what is at its parent; null when nothing is. Mirrors
   * Python's `_beyond`.
   */
  private async beyond(scope: PathSpec, index: IndexCacheStore): Promise<FileStat | null> {
    const handed: { -readonly [K in keyof Handed]: Handed[K] } = {}
    if (this.wants('stat').includes('parent')) {
      handed.parent = await this.entry(this.folder(scope), index)
    }
    const generation = this.cacheManager?.generation
    try {
      currentCaller().fileSignal?.throwIfAborted()
      const row = await this.vfs.stat(scope, handed)
      currentCaller().fileSignal?.throwIfAborted()
      if (this.wants('stat').length === 0) await this.observe(index, [scope])
      this.noteLive(scope, index, row, generation)
      return row
    } catch (err) {
      if (!isEnoent(err)) throw err
      logger.debug?.(`nothing unlisted at ${scope.virtual}: ${String(err)}`)
      return null
    }
  }

  /**
   * A directory's children, from its stored listing or listed through the
   * backend and kept. Finding the rows a listing is handed lists its parent,
   * whose fetch may have proved this listing too (a seed). Mirrors Python's
   * `_listed`.
   */
  private async listed(
    path: PathSpec,
    index: IndexCacheStore,
    fetched?: Map<string, FileStat | null>,
  ): Promise<string[]> {
    const key = indexKey(this.prefix, path)
    const glob = path.pattern !== null
    const stored = await index.storedListing(key, glob)
    if (stored !== null) return stored
    const handed = await this.handedFor('readdir', path, null, index)
    const seeded = await index.storedListing(key, glob)
    if (seeded !== null) return seeded
    const refill = await index.refillToken()
    const generation = this.cacheManager?.generation
    currentCaller().fileSignal?.throwIfAborted()
    const listed = await this.vfs.readdir(path, Object.freeze({ ...handed, remainingDepth: 1 }))
    currentCaller().fileSignal?.throwIfAborted()
    return keepListing(
      index,
      key,
      listed,
      refill,
      fetched,
      () => this.cacheManager?.generation === generation,
    )
  }

  /**
   * Answer one zero-TTL walk from its own readdir, subject to the usual
   * invalidation fence. Mirrors Python's `_listed_level`.
   */
  private async listedLevel(
    scope: PathSpec,
    index: IndexCacheStore,
    listed: readonly FileStat[] | DirListing,
    refill: string | null,
    generation?: number,
  ): Promise<Map<string, FileStat> | string[] | null> {
    const listing = listed instanceof DirListing ? listed : new DirListing({ entries: listed })
    const found = new Map<string, FileStat>()
    for (const row of listing.entries) {
      if (
        row.name === '' ||
        row.name === '.' ||
        row.name === '..' ||
        row.name.includes('/') ||
        found.has(row.name)
      )
        return null
      found.set(row.name, row)
    }
    const reusable =
      !listing.partial &&
      !listing.window &&
      listing.entries.every((row) => this.vfs.listedStat(row) !== null)
    const accepted = await publishListing(
      index,
      indexKey(this.prefix, scope),
      listing,
      refill,
      () => this.cacheManager?.generation === generation,
    )
    if (!accepted) return null
    if (!reusable) {
      // Keep the single listing, but let the dispatcher stat each child.
      const base = rstripSlash(scope.virtual)
      return Array.from(found.keys(), (name) => `${base}/${name}`)
    }
    return found
  }

  /** Answer a walk from a live listing and its complete child stats. */
  private async level(
    virtual: string,
    limit: number | undefined,
    advice: OpKwargs[typeof WALK_REMAINING_DEPTH],
    access?: SessionAccess,
  ): Promise<Map<string, FileStat> | null> {
    const index = this.index
    if (limit !== undefined && !this.namesOnly) {
      const key = indexKey(this.prefix, this.scope(virtual))
      const cached = await this.use(() =>
        indexLock(index, key, () => index.storedTree(key, limit, true)),
      )
      if (cached !== null) {
        for (const row of cached.values()) if (this.vfs.listedStat(row) === null) return null
        return cached
      }
    }
    const names = (await this.call(
      'readdir',
      virtual,
      [],
      {
        ...(limit === undefined ? {} : { limit }),
        ...(advice === undefined ? {} : { [WALK_REMAINING_DEPTH]: advice }),
      },
      access,
    )) as string[]
    const listing = await index.listDir(indexKey(this.prefix, this.scope(virtual)))
    const held = listing.entries ?? listing.partialEntries ?? null
    if (held === null) return null
    const live = new Set(held)
    const rows = await index.getMany(names)
    const found = new Map<string, FileStat>()
    for (const child of names) {
      const row = live.has(child) ? rows.get(child) : null
      const stat = row == null ? null : this.vfs.listedStat(row)
      if (stat === null) return null
      found.set(child.slice(child.lastIndexOf('/') + 1), stat)
    }
    return found
  }

  /** A stat of `path` on this mount, as `callKeyed` answers one. Mirrors Python's `_stat`. */
  private async statAt(index: IndexCacheStore, path: PathSpec): Promise<FileStat> {
    const stored = (await this.stored('stat', path, index)) as FileStat | null
    if (stored !== null) return stored
    return this.vfs.stat(path, await this.handedFor('stat', path, null, index))
  }

  /**
   * The stats the VFS's function `name` declares, each found in the stored
   * listings. Mirrors Python's `_handed`.
   */
  private async handedFor(
    name: string,
    scope: PathSpec,
    dst: PathSpec | null,
    index: IndexCacheStore,
  ): Promise<Handed> {
    const wants = this.wants(name)
    const handed: { -readonly [K in keyof Handed]: Handed[K] } = {}
    if (wants.includes('index')) {
      handed.index = index
      // Under a fresh check such a function answers from the check's hints:
      // walking for its stats would cost the requests it saves.
      if (index instanceof ListingCheckStore) return handed
    }
    for (const stat of HANDED) {
      if (!wants.includes(stat)) continue
      if (stat === 'entry') handed.entry = await this.entry(scope, index)
      else if (stat === 'parent') handed.parent = await this.entry(this.folder(scope), index)
      else if (dst !== null) {
        const there = this.scope(dst.virtual)
        if (stat === 'dstEntry') handed.dstEntry = await this.entry(there, index)
        else handed.dstParent = await this.entry(this.folder(there), index)
      }
    }
    return handed
  }

  /**
   * Run one level with the stats its function declares. A stat a stored
   * listing handed in may be stale: the backend answering ENOENT for it drops
   * the listings it came from, which lists them again, and the level runs once
   * more. A level handed nothing is not run again, nor a stat the listings
   * found nothing at: the backend agrees with them. `found` is the stats
   * already found for this level, null to find them here. Mirrors Python's
   * `_run`.
   */
  private async run(
    name: string,
    call: OpCall,
    scope: PathSpec,
    args: readonly unknown[],
    kwargs: OpKwargs,
    index: IndexCacheStore,
    found: Handed | null = null,
  ): Promise<unknown> {
    // A rename's or a copy's destination is its first argument; a function
    // is handed a stat there only where it declares one.
    const dst = args[0] instanceof PathSpec ? args[0] : null
    let handed = found ?? (await this.handedFor(name, scope, dst, index))
    const metadata = kwargs[WALK_METADATA_FIELDS]
    if (metadata?.path === scope && index instanceof ListingCheckStore)
      handed = { ...handed, metadataFields: metadata.fields }
    currentCaller().fileSignal?.throwIfAborted()
    try {
      return await call(scope, args, { ...kwargs, handed })
    } catch (err) {
      if (
        !isEnoent(err) ||
        !HANDED.some((stat) => handed[stat] != null) ||
        (name === 'stat' && handed.entry == null)
      )
        throw err
      logger.debug?.(
        `${name} ${scope.virtual} missed its handed rows, asking again: ${String(err)}`,
      )
    }
    await this.forget(scope, dst, index)
    const again = await this.handedFor(name, scope, dst, index)
    currentCaller().fileSignal?.throwIfAborted()
    return call(scope, args, { ...kwargs, handed: again })
  }

  /** Drop the listings a stale stat was handed from. Mirrors Python's `_forget`. */
  private async forget(
    scope: PathSpec,
    dst: PathSpec | null,
    index: IndexCacheStore,
  ): Promise<void> {
    const paths = [scope]
    if (dst !== null) paths.push(this.scope(dst.virtual))
    for (const path of paths) {
      const key = indexKey(this.prefix, path)
      await index.invalidateDir(folderOf(key))
      await index.invalidateDir(key)
    }
  }

  /**
   * A listing or a stat the stored listings answer, null for one the backend
   * must. Mirrors Python's `_stored`.
   */
  private async stored(name: string, scope: PathSpec, index: IndexCacheStore): Promise<unknown> {
    const key = indexKey(this.prefix, scope)
    if (name === 'readdir') return index.storedListing(key, scope.pattern !== null)
    if (key === this.rootKey) return null
    const row = await this.storedRow(index, key)
    if (row === null || !this.namesOnly) return row
    return this.cacheManager?.listingTrusted(folderOf(key)) === true ? row : null
  }

  /**
   * Whether a kept listing vouches for its children's names only. A folder's
   * version moves when its names change, not when a child is edited in place,
   * so under `fresh` a mount whose listings are checked by folder answers a
   * child's stat from its listing only when the running command listed it.
   * Mirrors Python's `_names_only`.
   */
  private get namesOnly(): boolean {
    return (
      this.read.policy === ReadPolicy.FRESH && this.vfs.listingVersion === ListingVersion.FOLDER
    )
  }

  /**
   * The VFS's read of `scope` as a stream, called on the first pull and
   * handed the stats it declares. Mirrors Python's `_streamed`.
   */
  private async *streamed(
    vfs: VFS,
    scope: PathSpec,
    index: IndexCacheStore,
    signal: AbortSignal | undefined,
    demand: Pick<Handed, 'consumeAll' | 'checkRemaining'>,
  ): AsyncIterable<Uint8Array> {
    yield* asStream(this.answer(vfs, index, scope, signal, demand))
  }

  /**
   * Run `name` on this mount's VFS over a scope already keyed below the
   * mount: each level in turn until one answers with something other than
   * null. A read resolves its renderer by `kwargs.filetype` when the caller
   * names one (null asks for the stored bytes) and by the path's extension
   * otherwise. A VFS with no `read` of its own
   * stores the rendering, so its stored bytes are the renderer's. A
   * `read_tree` of one level (`level: true`) is the mount's own listing with
   * each child's row (`level`).
   */
  async callKeyed(
    name: string,
    scope: PathSpec,
    args: readonly unknown[] = [],
    kwargs: OpKwargs = {},
    access?: SessionAccess,
  ): Promise<unknown> {
    const level = name === 'read_tree' && kwargs.level === true
    if (level) {
      if (!this.lists || this.read.policy === ReadPolicy.FRESH) return null
      const limit = kwargs.limit as number | undefined
      const advice = kwargs[WALK_REMAINING_DEPTH]
      if (this.index.ttl > 0) return this.level(scope.virtual, limit, advice, access)
      // Only a sole writer can invalidate held rows for every change.
      // A separate writer can replace a child after readdir returns.
      if (this.revisions.size > 0 || !this.vfs.soleWriter || this.vfs.listingStatVersion() === null)
        return null
      // Keep the normal listing lock and limits, returning the fetched
      // rows to this walk even when the index expires them immediately.
      name = 'readdir'
      args = []
      const metadata = kwargs[WALK_METADATA_FIELDS]
      kwargs = {
        ...(metadata?.path === scope && kwargs.index instanceof ListingCheckStore
          ? { [WALK_METADATA_FIELDS]: metadata, index: kwargs.index }
          : {}),
        ...(limit === undefined ? {} : { limit }),
        ...(advice === undefined ? {} : { [WALK_REMAINING_DEPTH]: advice }),
      }
    }
    const named = kwargs.filetype === undefined ? getExtension(scope.virtual) : kwargs.filetype
    const filetype =
      named === null && !this.vfs.supports('read') ? getExtension(scope.virtual) : named
    const vfs = this.viewFor(access)
    const levels = this.callers(name, filetype, vfs)
    if (levels.length === 0) {
      // A copy only reads its source, so the path it is refused at is the
      // destination it would have made.
      const dst = args[0]
      const copies = declared(this.vfs.constructor, name)?.effect === Effect.COPY
      throw enotsup(this.vfs.name, name, copies && dst instanceof PathSpec ? dst : scope)
    }
    taken(name, kwargs)
    // What a command's search collects its rows in; a direct call has none.
    let collector: BatchCollector | null = null
    if (name === 'search_files' && kwargs.search_budget instanceof BatchCollector) {
      collector = kwargs.search_budget
      delete kwargs.search_budget
    }
    this.requireWritable(name, scope, [...args, ...Object.values(kwargs)], access)
    this.requireSpelled(name, scope, args, kwargs)
    const index = kwargs.index ?? this.index
    const answer = async (): Promise<unknown> => {
      let found: Handed | null = null
      if ((name === 'walk_tree' || name === 'read_tree') && this.lists && !this.namesOnly) {
        const key = indexKey(this.prefix, scope)
        const limit = kwargs.limit as number | undefined
        try {
          const tree = await index.storedTree(key, limit)
          if (tree !== null) return name === 'walk_tree' ? storedWalk(tree) : tree
        } catch (err) {
          if ((err as { declined?: boolean }).declined !== true) throw err
          logger.debug?.(`no cached ${name}: ${String(err)}`)
          if (name === 'walk_tree' && limit !== undefined && limit > WALK_ROWS) {
            return storedPrefix(index, key, limit)
          }
          return null
        }
      }
      if (this.lists && STORED_OPS.has(name)) {
        let stored = await this.stored(name, scope, index)
        if (stored === null && name === 'readdir') {
          // Finding the rows a listing is handed lists its parent, whose
          // fetch may have proved this listing too (a seed).
          found = await this.handedFor(name, scope, null, index)
          stored = await this.stored(name, scope, index)
        }
        if (stored !== null) return level ? null : stored
      }
      for (const call of levels) {
        const refill =
          this.lists && (name === 'readdir' || name === 'read_tree' || name === 'walk_tree')
            ? await index.refillToken()
            : null
        const generation = this.cacheManager?.generation
        if (name === 'search_files') {
          const requested = Number(kwargs.inline_bytes ?? 0)
          kwargs.inline_bytes = Number.isSafeInteger(requested)
            ? Math.max(0, Math.min(requested, memoryRoom() ?? requested))
            : 0
        }
        let result: unknown
        try {
          result = await this.run(name, call, scope, args, kwargs, index, found)
          if (name === 'search_files' && result != null && collector?.pageFiles == null)
            return await (collector ?? new BatchCollector()).candidates(
              result as AsyncIterable<FileEntry>,
              Number(kwargs.inline_bytes),
            )
        } catch (error) {
          throw collector === null ? error : indexFailure(error)
        }
        found = null
        if (result === null || result === undefined) continue
        if (level) {
          return this.listedLevel(
            scope,
            index,
            result as readonly FileStat[] | DirListing,
            refill,
            generation,
          )
        }
        if (collector !== null) {
          // The index runs on each pull, after this call is gone, so a pull
          // gets the caller the call had and the mount is held to the end.
          const pages = collector.pages(
            result as AsyncIterable<FileEntry>,
            Number(kwargs.inline_bytes),
          )
          const framed = callerIterator(pages, currentCaller()) as AsyncIterator<unknown>
          return this.activity.hold(
            withEgress({ [Symbol.asyncIterator]: () => framed as AsyncIterator<Uint8Array> }),
          )
        }
        const kept = this.lists
          ? await this.kept(name, scope, index, result, refill, generation)
          : result
        if (name === 'stat') {
          if (kept instanceof FileStat && this.wants('stat').length === 0) {
            await this.observe(index, [scope])
          }
          this.noteLive(scope, index, kept, generation)
        }
        return kept
      }
      return null
    }
    // One listing of a folder at a time: a reader arriving while another
    // lists it waits, then answers from what that one kept.
    if (name === 'readdir' && this.lists) {
      return indexLock(index, indexKey(this.prefix, scope), answer)
    }
    return answer()
  }

  /**
   * Keep a current stat the backend answered as the running command's
   * probe answer: the cache gate would ask the backend the same question
   * again. Only a stat that asked the backend counts: one that takes neither
   * an index of its own nor a row the mount hands it, either of which a
   * listing filled. A probe's own store records through the probe. Mirrors
   * Python's `_note_live`.
   */
  private noteLive(
    scope: PathSpec,
    index: IndexCacheStore,
    result: unknown,
    generation: number | undefined,
  ): void {
    const manager = this.cacheManager
    if (
      manager !== null &&
      manager.generation === generation &&
      result instanceof FileStat &&
      !(index instanceof ListingCheckStore) &&
      this.lists &&
      this.wants('stat').length === 0
    ) {
      manager.noteProbed(scope, result)
    }
  }

  /**
   * What a listing or a subtree read answered, kept as listings; a listing
   * answers its children's paths once kept. Mirrors Python's `_kept`.
   */
  private async kept(
    name: string,
    scope: PathSpec,
    index: IndexCacheStore,
    result: unknown,
    refill: string | null = null,
    generation?: number,
  ): Promise<unknown> {
    const key = indexKey(this.prefix, scope)
    if (name === 'readdir') {
      return keepListing(
        index,
        key,
        result as readonly FileStat[] | DirListing,
        refill,
        undefined,
        () => this.cacheManager?.generation === generation,
      )
    }
    if (name === 'read_tree' && result instanceof Map) {
      const tree = result as Map<string, FileStat>
      await keepTree(index, key, tree, refill)
      return new Map([...tree].filter(([path]) => path !== ''))
    }
    if (name === 'walk_tree' && !this.namesOnly) {
      return keptWalk(index, key, result as AsyncIterable<[string, FileStat][]>, refill)
    }
    return result
  }

  /**
   * The VFS's streamed read of a scope keyed below the mount, framed for later
   * pulls. The backend runs on each pull, after this frame is gone, so every
   * pull gets what a call gets around it: the caller's context (session,
   * recorder, cache scope), the mount's recording context, its write context
   * (a read hands its token on only where a write will send it) and its
   * revision pins. The mount is held until the stream ends or is closed. A read that
   * is neither async nor handed stats is called as the stream opens, so what
   * it binds (a pipe) is bound before the path can be released. Mirrors
   * Python's `read_stream`.
   */
  readStream(
    scope: PathSpec,
    access?: SessionAccess,
    consumeAll = false,
    checkRemaining?: (remaining: number) => void,
  ): AsyncIterable<Uint8Array> {
    const demand = {
      ...(consumeAll ? { consumeAll } : {}),
      ...(checkRemaining ? { checkRemaining } : {}),
    }
    const vfs = this.viewFor(access)
    this.checkActive()
    this.requireSpelled('read', scope)
    const caller = this.onMount(currentCaller())
    const signal = callerSignal()
    const stream =
      this.wants('read').length > 0 || vfs.read.constructor.name === 'AsyncFunction'
        ? this.streamed(vfs, scope, this.index, signal, demand)
        : asStream(bindCaller(caller, async () => vfs.read(scope, demand, 0, null, signal)))
    return this.activity.hold(
      withEgress(withCaller(this.observeStream(scope, this.index, stream), caller)),
    ) as AsyncIterable<Uint8Array>
  }

  private resolveCascade(name: string, extension: string | null): Command[] {
    const levels: Command[] = []
    if (extension !== null && extension !== '') {
      const specific = this.cmds.get(cmdKey(name, extension))
      if (specific !== undefined) levels.push(specific)
    }
    const byVfs = this.cmds.get(cmdKey(name, null))
    if (byVfs !== undefined) levels.push(byVfs)
    const generalEntry = this.generalCmds.get(name)
    if (generalEntry !== undefined) levels.push(generalEntry)
    return levels
  }

  // ── execution ─────────────────────────────────────

  /**
   * What a write through this mount must carry, null when its writes are
   * unconditional. A staged mount's writes carry one only while a unit's
   * landing runs (`landing`, its files' versions by virtual path) on a
   * backend that can condition a put: each file goes out on the version the
   * unit's writes were based on, so a change made after the landing's check
   * is refused by the store itself. Bound by both entry points whatever the
   * policy, so an unconditional mount clears a context an outer command's
   * mount set. Mirrors Python's `MountEntry.write_context`.
   */
  writeContext(landing: ReadonlyMap<string, Measured | null> | null = null): WriteContext | null {
    const manager = this.cacheManager
    if (manager === null) return null
    if (this.write === WritePolicy.STAGED) {
      if (landing === null || !this.landsConditioned()) return null
      return {
        vfs: this.vfs.name,
        conditions: writeConditions(this.vfs),
        creates: createConditions(this.vfs),
        readVersion: (path) => landedVersion(landing, path),
        readVersions: (paths) => landedVersions(landing, paths),
        drop: (path) => manager.invalidate(path, FileChangeKind.UPDATE),
        keep: (path, version) => manager.keepVersion(path, version),
        observe: (record) => {
          manager.observe(record)
        },
        lose: (path, version) => {
          manager.lose(path, version)
        },
      }
    }
    if (this.write !== WritePolicy.CONDITIONAL) return null
    // One object per manager, so this mount's frames compare equal.
    if (this.writeContextFor?.manager !== manager) {
      const vfs = this.vfs
      this.writeContextFor = {
        manager,
        context: {
          vfs: vfs.name,
          // Judged at each write: an S3 mount with no endpoint reads the environment.
          get conditions() {
            return writeConditions(vfs)
          },
          get creates() {
            return createConditions(vfs)
          },
          readVersion: (path) => manager.readVersion(path),
          readVersions: (paths) => manager.readVersions(paths),
          drop: (path) => manager.invalidate(path, FileChangeKind.UPDATE),
          keep: (path, version) => manager.keepVersion(path, version),
          observe: (record) => {
            manager.observe(record)
          },
          lose: (path, version) => {
            manager.lose(path, version)
          },
        },
      }
    }
    return this.writeContextFor.context
  }

  /**
   * Whether a unit's landing on this staged mount sends each file's version
   * with its write: the backend can condition a put. Mirrors Python's
   * `MountEntry.lands_conditioned`.
   */
  landsConditioned(): boolean {
    return this.write === WritePolicy.STAGED && writeConditions(this.vfs).includes('put')
  }

  /**
   * `caller` running on this mount: its records name this mount, its writes
   * are checked against this mount's write context and its reads keep this
   * mount's revision pins.
   * Mirrors Python's `MountEntry._on_mount`.
   */
  private onMount(caller: Caller): Caller {
    return {
      ...caller,
      recording: caller.recording === null ? null : { ...caller.recording, mountId: this.mountId },
      write: { prefix: this.prefix, context: this.writeContext(caller.landingVersions) },
      revisions: { map: this.revisions.size > 0 ? this.revisions : null },
    }
  }

  async runCommand(
    cmdName: string,
    paths: PathSpec[],
    texts: string[],
    flags: Record<string, FlagValue>,
    ctx: Partial<Context> = {},
    builtinSearch = false,
    resolveHint: PathSpec | null = null,
    chargeWalkFile?: (declared: Limit | null) => boolean,
  ): Promise<[ByteSource | null, IOResult]> {
    return this.use(async (): Promise<[ByteSource | null, IOResult]> => {
      const handlers = builtinSearch
        ? await this.searchHandlers(cmdName, paths, flags, ctx, resolveHint)
        : await this.pickHandlers(cmdName, paths, ctx)
      if (handlers === null) return [null, new IOResult({ exitCode: 1 })]
      if (handlers.length === 0) {
        return [
          null,
          new IOResult({
            exitCode: NOT_FOUND_STATUS,
            stderr: encodeText(`${shellVoice()}${cmdName}: command not found`),
          }),
        ]
      }
      const access = ctx.session?.access()
      return this.inCommandScope(ctx, async (): Promise<[ByteSource | null, IOResult]> => {
        for (const cmd of handlers) {
          const refusal = this.commandRefusal(cmdName, cmd, flags, access)
          if (refusal !== null) return [null, refusal]
          let run = cmd
          if (this.isUserCommand(cmd) && !answersItself(cmd, flags)) {
            const slots = stdinSlots(cmdName, paths.length)
            const named = [
              ...paths.filter((path, index) => path.rawPath !== '-' || index >= slots),
              ...namedBy(flags),
            ]
            const unseen = this.unseen(named, ctx)
            const first = unseen[0]
            if (first !== undefined) {
              const general = this.generalCommand(cmdName)
              if (
                unseen.length < named.length ||
                general === null ||
                !isBuiltinGrammar(cmdName, cmd.spec)
              )
                return missing(mountVoice(cmdName, paths), first)
              // Mirage's own reads the same options, and says what each makes
              // of a file that is not there.
              run = general
            }
          }
          const user = this.isUserCommand(run)
          const operands = user
            ? this.keyedPaths(cmdName, paths, resolveHint)
            : paths.map(virtualKey)
          const runCtx = user
            ? this.commandCtx(this.keyedFlags(flags), ctx, this.prefix)
            : this.commandCtx(virtualFlags(flags), ctx, '')
          if (chargeWalkFile?.(run.limit) === false) return [null, new IOResult({ exitCode: 2 })]
          const result = await this.runOne(
            cmdName,
            run,
            operands,
            texts,
            { ...runCtx, spec: namedSpec(run, cmdName) },
            access,
            paths,
          )
          if (result !== null) return result
        }
        return [null, new IOResult()]
      })
    })
  }

  /** Preflight a visible search operand, deferring ordinary metadata errors. */
  async validateSearchGrammar(
    cmdName: string,
    path: PathSpec,
    flags: Record<string, FlagValue>,
    ctx: Pick<Context, 'vfs' | 'session'>,
  ): Promise<void> {
    try {
      await this.searchHandlers(cmdName, [path], flags, ctx)
    } catch (err) {
      if (!isWalkError(err)) throw err
      logger.debug?.(`Search metadata probe for ${path.rawPath}: ${String(err)}`)
    }
  }

  private async searchHandlers(
    cmdName: string,
    paths: PathSpec[],
    flags: Record<string, FlagValue>,
    ctx: Partial<Context>,
    resolveHint: PathSpec | null = null,
  ): Promise<Command[] | null> {
    const path = paths[0]
    if (path === undefined) return this.pickHandlers(cmdName, paths, ctx)
    if (ctx.vfs?.mountOf(resolveHint ?? path) === null) throw enoent(path)
    const grep = cmdName === 'grep' ? grepFlags(new FlagView(flags, specOf(cmdName))) : null
    // An operand's stat decides whether grep searches it only when grep skips
    // a kind of entry or its name filters refuse the name; otherwise every
    // kind is searched and the stat would change nothing.
    const decides =
      grep !== null &&
      (grep.skipDirectories === true ||
        grep.skipDevices === true ||
        !fileAdmitted(path.rawPath || path.virtual, grep.filters))
    const admit = decides
      ? (entry: FileStat | null): boolean =>
          entry === null || searchTargetAdmitted(grep, path, entry)
      : undefined
    // A search's stat keeps a link loop an error, as Python's does, so a
    // looping operand reaches the caller, which defers it to the run.
    const handlers = await this.pickHandlers(cmdName, paths, ctx, admit, resolveHint, false)
    if (handlers === null) return null
    for (const cmd of handlers) {
      if (this.commandRefusal(cmdName, cmd, flags, ctx.session?.access()) !== null) break
      if (!isBuiltinGrammar(cmdName, cmd.spec)) {
        throw new IncompatibleSearchGrammar(cmdName, path.rawPath || path.virtual)
      }
    }
    return handlers
  }

  /**
   * The handlers to try in order.
   *
   * A filetype handler is selected from the operand's NAME, and a
   * directory can carry any extension, so the cascade would hand a
   * renderer a directory to read. One stat settles it, and only when a
   * handler for this exact extension exists, so a mount with no filetype
   * registrations never reaches the probe. The built-in is what a
   * directory should get: it owns GNU's `Is a directory` wording, and the
   * renderer owns nothing but its own format. The DISPATCHER's stat, not
   * the backend's, so a mount root and a namespace-only directory answer
   * too; null means neither plane saw anything, in which case the renderer
   * reports its own miss. Mirrors Python's MountEntry._pick_handlers.
   */
  private async pickHandlers(
    cmdName: string,
    paths: PathSpec[],
    ctx: Partial<Context>,
    admit?: (entry: FileStat | null) => boolean,
    resolveHint: PathSpec | null = null,
    loopsMissing = admit === undefined,
  ): Promise<Command[] | null> {
    const first = paths[0]
    const target = resolveHint ?? first
    let extension = target === undefined ? null : getExtension(target.virtual)
    const statPath = vfsStatPath(ctx.vfs, loopsMissing)
    const needsType =
      extension !== null &&
      extension !== '' &&
      first !== undefined &&
      statPath !== undefined &&
      this.cmds.has(cmdKey(cmdName, extension))
    const entry =
      first !== undefined && statPath !== undefined && (admit !== undefined || needsType)
        ? await statPath(first)
        : null
    if (admit !== undefined && !admit(entry)) return null
    if (entry?.type === FileType.DIRECTORY) extension = null
    return this.resolveCascade(cmdName, extension)
  }

  /** `p` with this mount's backend key stamped on. */
  private keyed(p: PathSpec, target = p.virtual): PathSpec {
    return new PathSpec({
      virtual: p.virtual,
      directory: p.directory,
      pattern: p.pattern,
      resolved: p.resolved,
      vfsPath: mountKey(target, rstripSlash(this.prefix)),
      rawPath: p.rawPath,
      dotted: p.dotted,
      walkError: p.walkError,
    })
  }

  /**
   * Stamp this mount's backend key onto each path operand, for a handler that
   * addresses its backend through the mount's client (a user command, a
   * command tree's leaf); mirage's own commands get every path keyed by its
   * whole virtual path (`virtualKey`) and reach it through their files. A
   * stdin `-` routed nowhere, so it rides on whichever mount runs the line,
   * beside the operands that chose it. Mirrors Python's
   * MountEntry._keyed_paths.
   */
  private keyedPaths(
    cmdName: string,
    paths: PathSpec[],
    resolveHint: PathSpec | null = null,
  ): PathSpec[] {
    const mountPrefix = rstripSlash(this.prefix)
    const slots = stdinSlots(cmdName, paths.length)
    return paths.map((p, index) =>
      index < slots && p.rawPath === '-'
        ? new PathSpec({
            virtual: `${mountPrefix}/-`,
            directory: p.directory,
            resolved: p.resolved,
            vfsPath: '-',
            rawPath: p.rawPath,
          })
        : this.keyed(p, index === 0 ? resolveHint?.virtual : undefined),
    )
  }

  /**
   * Stamp this mount's backend key onto path-shaped flag values so backend
   * reads can address them: a single PathSpec (awk -f, tar -f) or a list
   * (repeated grep -f, jq's --rawfile pairs). Everything else passes
   * through unchanged. Mirrors Python's MountEntry._keyed_flags.
   */
  private keyedFlags(flags: Record<string, FlagValue>): Record<string, FlagValue> {
    const stampedFlags = flagBag(flags)
    for (const [key, value] of Object.entries(flags)) {
      if (value instanceof PathSpec) stampedFlags[key] = this.keyed(value)
      else if (Array.isArray(value) && value.some((item) => item instanceof PathSpec)) {
        const items: readonly (string | PathSpec)[] = value
        stampedFlags[key] = items.map((item) =>
          item instanceof PathSpec ? this.keyed(item) : item,
        )
      }
    }
    return stampedFlags
  }

  /**
   * The one typed bag a handler reads, built here and nowhere else.
   *
   * A pattern operand travels to the handler whole. The handler resolves it
   * once, through its files, which is where the namespace facts (links,
   * nested mount roots, a trailing slash) are in view, so expanding here
   * would lose what the handler needs. Python's dispatcher never expands
   * either. The working directory is keyed below `prefix`: this mount's for a
   * handler `keyedPaths` keys the operands of, empty for mirage's own
   * commands, whose paths keep their whole virtual path. Mirrors Python's
   * MountEntry._command_ctx.
   */
  private commandCtx(
    flags: Record<string, FlagValue>,
    ctx: Partial<Context>,
    mountPrefix: string,
  ): Context {
    const prefix = rstripSlash(mountPrefix)
    const cwd = (ctx.cwd ?? ROOT_CWD).virtual
    return {
      ...ctx,
      // Said on the files, not only bound in the async context, so a read of
      // this run's mount after an await answers for this run.
      ...(ctx.vfs !== undefined ? { vfs: ctx.vfs.servedBy([this.prefix, this.mode]) } : {}),
      stdin: ctx.stdin ?? null,
      flags,
      cwd: new PathSpec({
        virtual: cwd,
        directory: cwd,
        vfsPath: mountKey(cwd, prefix),
        resolved: false,
      }),
    }
  }

  /**
   * Run a handler with what its calls read from the context: the mount it
   * runs on, its cache manager, and the dispatcher's stat and link follow
   * the walk guard proves an operand's `.` and `..` with. No session files
   * (a mount driven directly) binds no probe. Mirrors Python's
   * `_command_scope`.
   */
  private inCommandScope<T>(ctx: Partial<Context>, fn: () => Promise<T>): Promise<T> {
    const outer = currentCaller()
    const files = ctx.vfs
    return bindCaller(
      {
        ...this.onMount(outer),
        cache: { manager: this.cacheManager },
        mount: [this.prefix, this.mode],
        walkProbe:
          files === undefined
            ? outer.walkProbe
            : [
                this.prefix,
                { stat: dispatchStat(files.dispatch), follow: linkFollow(linkView(files)) },
              ],
      },
      fn,
    )
  }

  /**
   * Refuse a user handler on a hidden mount, or a writer on a read-only one.
   *
   * A user handler can reach its client directly, so a hidden mount's
   * handler must never run, even when an explicit operand or cwd selected it.
   * It answers an unknown command without revealing the hidden mount's name.
   *
   * Mirage's own commands write through the dispatcher, which refuses each
   * write in the command's own GNU voice, because only the write knows
   * whether a line writes: `gzip -c`, `tar -t` and `split -n 1/2` read a
   * read-only mount like any reader, and `gzip f` is refused at the write of
   * `f.gz`. A user command (`isUserCommand`) may reach its service some other
   * way, which no gate would see, so one that writes is refused here, before
   * it runs. strongestModeUnder, not effectiveMode: a mount whose only
   * writable region is a show entry still runs it. Only wrapper-owned
   * responses (an injected help or version) bypass it: a handler that
   * declares `--help` itself is handed the flag and runs. The trailing
   * newline is load-bearing: stderr accumulates across a line. `served` is
   * the command this mount serves `cmd` under, which says whether it is a
   * user command: a tree's root for one of its leaves, which is built for its
   * one run and never registered. Mirrors Python's
   * MountEntry._command_refusal.
   */
  private commandRefusal(
    cmdName: string,
    cmd: Command,
    flags: Record<string, FlagValue>,
    access?: SessionAccess,
    served?: Command,
  ): IOResult | null {
    if (this.isUserCommand(served ?? cmd) && !pathVisible(sessionVisibility(access), this.prefix)) {
      return new IOResult({
        exitCode: NOT_FOUND_STATUS,
        stderr: encodeText(`${shellVoice()}${cmdName}: command not found\n`),
      })
    }
    if (
      cmd.write &&
      this.isUserCommand(served ?? cmd) &&
      !answersItself(cmd, flags) &&
      strongestModeUnder(this.prefix, this.mode, access) === MountMode.READ
    ) {
      return new IOResult({
        exitCode: failureExitCode(cmdName),
        stderr: encodeText(`${cmdName}: read-only mount at ${this.prefix}\n`),
      })
    }
    return null
  }

  /**
   * The paths of this mount among these that the session does not see.
   *
   * A user command can reach this mount's backend through its own handle, where
   * no gate stands between it and the path, so it is never handed one. The line
   * answers as if the command had met a file that is not there. A path of
   * another mount is its files' to answer. Mirrors Python's `MountEntry._unseen`.
   */
  private unseen(paths: readonly PathSpec[], ctx: Partial<Context>): PathSpec[] {
    const visibility = sessionVisibility(ctx.session?.access())
    return paths.filter(
      (path) =>
        ownerPrefix([this.prefix], path.virtual) !== null &&
        !(ctx.vfs !== undefined
          ? readerOf(ctx.vfs).visible(path)
          : pathVisible(visibility, path.virtual)),
    )
  }

  /**
   * Whether a user command (`isUserCommand`) answers to this name here, for one
   * file type alone or for every file. Mirrors Python's MountEntry.overrides.
   */
  overrides(cmdName: string): boolean {
    return [...this.userKeys].some((key) => this.cmds.get(key)?.name === cmdName)
  }

  /**
   * Whether `cmd` is a user command: one this mount serves that is not
   * mirage's own, registered through `registerCommands` (a VFS's handed
   * commands among them) rather than as a builtin. Mirrors Python's
   * MountEntry._is_user_command.
   */
  private isUserCommand(cmd: Command): boolean {
    const key = cmdKey(cmd.name, cmd.filetype)
    return this.userKeys.has(key) && this.cmds.get(key) === cmd
  }

  /**
   * Run one handler through the runner a CLI leaf shares, in this mount's
   * voice. `typed` are the operands as the line typed them, which a file
   * error names. A user
   * command that declares a write reaches its backend through its own
   * handle, past the dispatcher's per-path invalidation, so this mount drops
   * its caches once it has run; mirage's own commands write through the
   * dispatcher and drop nothing. Mirrors Python's MountEntry._run_one.
   */
  private async runOne(
    cmdName: string,
    cmd: Command,
    paths: PathSpec[],
    texts: string[],
    ctx: Context,
    access: SessionAccess | undefined,
    typed: readonly PathSpec[],
  ): Promise<CommandFnResult> {
    const client = this.viewFor(access).client
    const [stdin, closing] = closedStdin(ctx.stdin ?? null, cmdName)
    return this.runIn(
      cmdName,
      { ...ctx, stdin },
      mountVoice(cmdName, typed),
      { command: cmdName, prefixes: [this.prefix], declared: cmd.limit ?? null },
      cmd.write && this.isUserCommand(cmd),
      // Deferred, so a handler that throws before it returns a promise is
      // still the runner's to word and to drop the caches after.
      (runCtx) => Promise.resolve().then(() => cmd.fn(client, paths, texts, runCtx)),
      paths.length === 0 && stdin === null && !INTERPRETER_NAMES.has(cmdName),
      closing,
    )
  }

  /**
   * Run one leaf of a command tree this mount serves.
   *
   * The executor walked the line and parsed the leaf's words, as it does an
   * installed CLI's; the leaf runs here as a command does: on this mount's
   * client, in its scope, under the read-only refusal for its own `write`
   * and, being a user command that holds the raw handle, the refusal a
   * restricting session gets. Its failures speak in a CLI's voice. `writes`
   * says whether this invocation may change state (`CLIHandler.writes` over
   * the options the line carries). Mirrors Python's `MountEntry.run_leaf`.
   */
  async runLeaf(
    prog: string,
    cli: CLI,
    handler: CLIHandler,
    paths: PathSpec[],
    texts: string[],
    ctx: Context,
    writes: boolean,
  ): Promise<CommandFnResult> {
    const root = this.resolveCommand(cli.spec.name)
    const fn = handler.fn
    if (fn === null || root === null) throw new Error(`${prog}: no command tree serves it here`)
    const leaf = new Command({
      name: prog,
      spec: ctx.spec ?? cli.spec,
      vfs: null,
      filetype: null,
      fn,
      write: writes,
      limit: handler.limit,
    })
    return this.use(async (): Promise<CommandFnResult> => {
      const keyedPaths = this.keyedPaths(prog, paths)
      const access = ctx.session?.access()
      const flags = this.keyedFlags(ctx.flags)
      const runCtx = this.commandCtx(flags, ctx, this.prefix)
      return this.inCommandScope(ctx, async (): Promise<CommandFnResult> => {
        // No flag here is answered for the leaf: walkLeaf answered the
        // tree's own help, and the leaf is handed the rest.
        const refusal = this.commandRefusal(prog, leaf, {}, access, root)
        if (refusal !== null) return [null, refusal]
        if (this.isUserCommand(root)) {
          const named = paths.filter((path) => path.rawPath !== '-')
          const first = this.unseen([...named, ...namedBy(flags)], ctx)[0]
          if (first !== undefined) return missing(cliVoice(prog), first)
        }
        const client = this.viewFor(access).client
        return this.runIn(
          prog,
          runCtx,
          cliVoice(prog),
          { command: prog, prefixes: [this.prefix], declared: handler.limit },
          writes && this.isUserCommand(root),
          (leafCtx) =>
            answered(Promise.resolve().then(() => fn(client, keyedPaths, texts, leafCtx))),
        )
      })
    })
  }

  /**
   * Run a handler body through the shared runner with what this mount binds
   * around it. The runner abandons the promise, it cannot cancel it; the
   * context's signal (a background job's kill channel, the line's deadline)
   * lets a runtime kill what it spawned (python cancels the task instead).
   */
  private runIn(
    name: string,
    ctx: Context,
    voice: HandlerVoice,
    producer: Producer,
    writes: boolean,
    call: (ctx: Context) => Promise<CommandFnResult>,
    eager = false,
    closing: ((io: IOResult) => Promise<void>) | null = null,
  ): Promise<CommandFnResult> {
    // No hold past an abort: an unmount waits on this mount's activity
    // with no grace, so a body, or a renderer of the rows it handed over,
    // that ignores the abort is let go rather than waited on. The command's
    // walks resolve their walkLimit with its own declared limit.
    return bindCaller({ ...currentCaller(), declared: producer.declared }, () =>
      runHandler(call(ctx), name, producer, voice, {
        scope: (result) => wrapMountStreams(result, this.activity),
        ...(writes ? { drop: () => this.dropCaches() } : {}),
        ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
        ...(ctx.vfs !== undefined ? { vfs: ctx.vfs } : {}),
        ...(closing !== null ? { closing } : {}),
        eager,
      }),
    )
  }

  /**
   * Drop what this mount keeps after a write that went past the dispatcher:
   * its listings and bodies (`CacheManager.drop`), and the answers its client
   * keeps of its own (`BackendClient.forget`). Mirrors Python's
   * `MountEntry.drop_caches`.
   *
   * @param bodies drop the bodies too; false when the registry clears the
   *   whole file cache itself.
   */
  async dropCaches(bodies = true): Promise<void> {
    if (this.cacheManager !== null) await this.cacheManager.drop(bodies)
    else await this.indexStore.invalidate()
    this.client.forget?.()
  }

  /** The client this mount's VFS reaches its backend with. */
  get client(): BackendClient {
    return this.vfs.client
  }

  /**
   * Run an op on this mount's VFS. A read tries a rendered filetype's
   * renderer first, then the VFS's own function; the first answer that is
   * not null wins. A caller may name the filetype, and null asks for the
   * stored bytes even where the VFS renders the filetype: a
   * read-modify-write hands whatever it read straight back to `write`,
   * which always stores, so reading a rendered form would store the
   * rendering over the file. Mirrors Python's `MountEntry.call`.
   */
  async call(
    name: string,
    path: string,
    args: readonly unknown[] = [],
    kwargs: OpKwargs = {},
    access?: SessionAccess,
  ): Promise<unknown> {
    return this.use(async (): Promise<unknown> => {
      const mountPrefix = rstripSlash(this.prefix)
      const lastSlash = path.lastIndexOf('/')
      const scope = new PathSpec({
        virtual: path,
        directory: lastSlash > 0 ? path.slice(0, lastSlash + 1) : '/',
        vfsPath: mountKey(path, mountPrefix),
      })
      const effectiveKwargs: OpKwargs = {
        ...kwargs,
        ...(kwargs.index === undefined ? { index: this.index } : {}),
      }
      return this.framed(
        async () => (await this.callKeyed(name, scope, args, effectiveKwargs, access)) ?? null,
      )
    })
  }

  /**
   * A directory a glob walk lists for a pattern (`PathSpec.dir` shaped), as the
   * mount lists it: with the pattern, which a backend whose listing
   * is a window moves the window by. Null for any other path; a glob word left
   * as typed names no directory. Mirrors Python's MountEntry._scope.
   */
  globScope(path: PathSpec): PathSpec | null {
    const folder = rstripSlash(path.virtual) || '/'
    if (path.pattern === null || folder !== (rstripSlash(path.directory) || '/')) return null
    return new PathSpec({
      virtual: folder,
      directory: folder,
      vfsPath: mountKey(folder, rstripSlash(this.prefix)),
      pattern: path.pattern,
      resolved: false,
    })
  }

  /** `path` as this mount's VFS addresses it. Mirrors Python's _scope. */
  private scope(path: string): PathSpec {
    const lastSlash = path.lastIndexOf('/')
    return new PathSpec({
      virtual: path,
      directory: lastSlash > 0 ? path.slice(0, lastSlash) : '/',
      vfsPath: mountKey(path, rstripSlash(this.prefix)),
    })
  }

  /**
   * Whether this mount's store may copy `src` from `source`'s, store to
   * store. Not when this mount's VFS cannot copy from that one, nor when the
   * store's object is not what a move's read and write would carry: a cached,
   * pinned or rendered source reads other bytes, and a conditional mount on
   * either end holds a version for the write or for `mv`'s delete. Asked
   * before the copy's deadline starts. Mirrors Python's `can_copy_from`.
   */
  async canCopyFrom(source: MountEntry, src: string): Promise<boolean> {
    return !(
      !this.vfs.supports('copyFrom') ||
      this.write !== WritePolicy.UNCONDITIONAL ||
      source.write !== WritePolicy.UNCONDITIONAL ||
      source.revisions.has(src) ||
      source.renders(getExtension(src)) ||
      (source.cacheManager !== null && (await source.cacheManager.isCached(source.scope(src))))
    )
  }

  /**
   * Copy a file from `source`'s store into this mount's, store to store.
   * For `cp` and `mv` between two mounts,
   * once the dispatcher has judged `src` as a read and `dst` as a create and
   * `canCopyFrom` has said yes. The VFS rejects EXDEV when it cannot make the
   * copy after all, and the caller moves the bytes itself. `onCall` receives
   * the store's own call once it starts.
   * Mirrors Python's `copy_from`.
   */
  async copyFrom(
    source: MountEntry,
    src: string,
    dst: string,
    onCall?: (storeCall: Promise<unknown>) => void,
  ): Promise<void> {
    await this.use(() =>
      source.use(() =>
        this.framed(() => {
          this.requireWritable('write', PathSpec.fromStrPath(dst), [])
          source.requireSpelled('read', source.scope(src))
          this.requireSpelled('write', this.scope(dst))
          const pending = this.vfs.copyFrom(source.vfs, source.scope(src), this.scope(dst))
          onCall?.(pending)
          return pending
        }),
      ),
    )
  }

  /**
   * Whether a write here may join a batch: the VFS writes one (`batchWrite`)
   * and the mount's writes carry no condition, as a conditional write's
   * version, and a staged landing's, is checked file by file. Mirrors
   * Python's `batches_write`.
   */
  batchesWrite(): boolean {
    return (
      this.vfs.supports('batchWrite') && this.writeContext() === null && !this.landsConditioned()
    )
  }

  /**
   * Replace several whole files on this mount in one request. For the
   * dispatcher, once each write has passed every check of its own and joined
   * its caller's batch; the mode is read again for each, as `call` reads it
   * for one. Mirrors Python's `batch_write`.
   *
   * @param files each file's virtual path and whole content.
   */
  async batchWrite(files: readonly (readonly [string, Uint8Array])[]): Promise<void> {
    await this.use(async () => {
      for (const [virtual] of files) {
        this.requireWritable('write', PathSpec.fromStrPath(virtual), [])
      }
      await this.framed(() =>
        this.vfs.batchWrite(files.map(([virtual, data]) => [this.scope(virtual), data] as const)),
      )
    })
  }

  /**
   * Collect only requested answers while the mount is held. A request for no
   * lines asks for each file's stat alone, so it leaves out a path whose stat
   * the stored listings answer, and is not sent when they answer every one. A
   * whole read skips listed folders and files sized past the remaining budget.
   * The VFS gets that budget as `inlineBytes`. An explicit request for bytes
   * names a command's own operands, which it opens one by one: each one the
   * VFS was asked for and left out is stat'ed (`withMisses`). A request for
   * stats alone leaves them to the command, which may list a folder rather
   * than stat it.
   */
  async readMany(
    paths: readonly string[],
    limit: number,
    options: { firstLines?: number; lastLines?: number; metadataFields?: MetadataFields },
    explicit = false,
  ): Promise<(FileEntry | MissingPathError)[] | null> {
    const scopes = new Map(paths.map((p) => [p, this.scope(p)]))
    const whole = options.firstLines === undefined && options.lastLines === undefined
    const rowsOnly = options.firstLines === 0
    const room = memoryRoom()
    const inlineBytes = room === null ? limit : Math.min(limit, room)
    return this.use(async () => {
      if (rowsOnly) {
        for (const [path, scope] of [...scopes]) {
          if (await this.indexed(scope)) scopes.delete(path)
        }
      } else if (whole) {
        let left = inlineBytes
        for (const [path, scope] of [...scopes]) {
          const row = await this.listedEntry(scope)
          if (row === null) continue
          const size = row.size ?? 0
          if (row.type === FileType.DIRECTORY || size > left) scopes.delete(path)
          else left -= size
        }
      }
      if (scopes.size === 0) return null
      const asked = [...scopes].flatMap(([path, scope]) => (this.spells(path) ? [scope] : []))
      if (asked.length === 0) return null
      return this.framed(async () => {
        const stream = await this.vfs.readMany(asked, { ...options, inlineBytes })
        if (stream === null) return null
        return new BatchCollector().reads(
          explicit && !rowsOnly ? this.withMisses(stream, scopes) : stream,
          scopes,
          limit,
          whole,
          rowsOnly,
          null,
          explicit && this.vfs.boundedReadAhead,
        )
      })
    })
  }

  /**
   * `stream`'s rows, then a miss for each of `scopes` they left out that a
   * stat finds nothing at. The stats are asked as many at once as the VFS
   * reads, so the operands a batch did not answer (missing ones) cost one
   * round between them, and the misses count toward the batch's memory like
   * the VFS's own. A path a stat finds stays out, for its own read, which
   * takes the stat from the running command's probe (`call`); so does a path
   * whose stat fails. Mirrors Python's `_with_misses`.
   */
  private async *withMisses(
    stream: AsyncIterable<FileRead | MissingPathError>,
    scopes: ReadonlyMap<string, PathSpec>,
  ): AsyncIterable<FileRead | MissingPathError> {
    const seen = new Set<string>()
    try {
      for await (const row of stream) {
        seen.add(row.path.virtual)
        yield row
      }
    } finally {
      await closeQuietly(stream)
    }
    const left = [...scopes].filter(([virtual]) => !seen.has(virtual)).map(([, scope]) => scope)
    const missing = async (scope: PathSpec): Promise<boolean> => {
      try {
        await this.call('stat', scope.virtual)
      } catch (err) {
        if (isEnoent(err)) return true
        logger.debug?.(scope.virtual + ' left to its own read', err)
      }
      return false
    }
    const found = await boundedMap(left, missing, Math.max(1, this.vfs.concurrentReads))
    for (const [at, scope] of left.entries()) {
      if (found[at] === true) yield new MissingPathError(scope)
    }
  }

  /** The entry from the stored listings, or null. Mirrors Python's `_listed_entry`. */
  private async listedEntry(scope: PathSpec): Promise<FileStat | null> {
    if (!this.lists) return null
    try {
      return (await this.stored('stat', scope, this.index)) as FileStat | null
    } catch (err) {
      if ((err as { code?: string } | null)?.code !== 'ENOENT') throw err
      return null
    }
  }

  /**
   * Whether the stored listings answer a stat of `scope`: with a row, or with
   * a miss they prove. Mirrors Python's `_indexed`.
   */
  private async indexed(scope: PathSpec): Promise<boolean> {
    if (!this.lists) return false
    try {
      return (await this.stored('stat', scope, this.index)) !== null
    } catch (err) {
      if ((err as { code?: string } | null)?.code !== 'ENOENT') throw err
      return true
    }
  }

  /**
   * Read several whole files on this mount, in one request where its VFS reads
   * a batch and one file after another otherwise. For the dispatcher's
   * read-ahead, once it has walked and followed each path; keyed by virtual
   * path, a file left out is read on its own later. Mirrors Python's
   * `batch_read`.
   *
   * @param paths the files, as virtual paths.
   * @param limit the most bytes worth fetching for one file.
   * @param heldBytes the bytes the batch this read is for already holds,
   *   which what it builds must fit beside.
   * @param total the most bytes the files kept may come to together, null
   *   for no bound but `max_memory`.
   */
  async batchRead(
    paths: readonly string[],
    limit: number,
    heldBytes = 0,
    total: number | null = null,
  ): Promise<Map<string, Uint8Array>> {
    const scopes = paths.filter((p) => this.spells(p)).map((p) => this.scope(p))
    if (scopes.length === 0) return new Map()
    return this.use(() => this.framed(() => this.batchReadScopes(scopes, limit, heldBytes, total)))
  }

  /**
   * Run one backend call as `call` frames its own: as the caller on this
   * mount (`onMount`), an answer that streams wrapped to keep that frame and
   * `owner`'s egress. Public for the dispatcher, which keys and calls its ops
   * itself. Mirrors Python's `_framed`.
   */
  framed<T>(work: () => Promise<T>, owner?: Egress | null): Promise<T> {
    return bindCaller(
      this.onMount(currentCaller()),
      async () => wrapStream(await work(), this.mountId, this.activity, owner) as T,
    )
  }

  /**
   * The VFS's batch read, handed what is at each path and at its folder as
   * the stored listings name them, where it declares them, and the bytes the
   * files may come to together (`room`: what the workspace's `max_memory` has
   * left beside `heldBytes`, and at most `total`); what it answers is kept only as far as it fits
   * in what is left once it is done (`inRoom`), since the stores may have
   * grown while it read. A VFS with no batch read has each file read as its
   * own whole read reads it (`readEach`), no further one started once those
   * kept come to `total` and none fetched let go for that, and one longer than
   * `limit`, one that does not fit in what `max_memory` has left, or one that
   * fails is left out. A VFS
   * that reads named files together (`readMany`) but has no batch read
   * answers them in one request instead. Either way the index is observed
   * once. Mirrors Python's `_batch_read`.
   */
  private async batchReadScopes(
    scopes: PathSpec[],
    limit: number,
    heldBytes: number,
    total: number | null = null,
  ): Promise<Map<string, Uint8Array>> {
    if (total !== null && total <= 0) return new Map()
    const index = this.index
    if (!this.vfs.supports('batchRead')) {
      // Each file read on its own stops being started once what was kept
      // reaches `total`, and one already fetched is kept rather than read
      // again by its own read; what is kept must still fit in what
      // `max_memory` has left once they are done.
      let read = await this.readManyWhole(scopes, limit, heldBytes, total)
      if (read === null) {
        read = await this.readEach(scopes, limit, heldBytes, total)
        if (total !== null) read = inRoom(scopes, read, heldBytes)
      }
      await this.observe(
        index,
        scopes.filter((scope) => read.has(scope.virtual)),
      )
      return read
    }
    const wants = this.wants('batchRead')
    const handed: Handed[] = []
    for (const scope of scopes) {
      const one: { -readonly [K in keyof Handed]: Handed[K] } = {}
      if (wants.includes('entry')) one.entry = await this.entry(scope, index)
      if (wants.includes('parent')) one.parent = await this.entry(this.folder(scope), index)
      handed.push(one)
    }
    const free = memoryRoom()
    let room = free === null ? null : free - heldBytes
    if (total !== null) room = room === null ? total : Math.min(room, total)
    const result = inRoom(
      scopes,
      await this.vfs.batchRead(scopes, limit, handed, room),
      heldBytes,
      total,
    )
    await this.observe(
      index,
      scopes.filter((scope) => result.has(scope.virtual)),
    )
    return result
  }

  /**
   * Each file's whole bytes from one `readMany` request, by virtual path, for
   * a VFS that reads named files together; null when it has none or declines.
   * A file it leaves out, reports missing, answers past `limit`, or that does
   * not fit beside the files before it (`inRoom`) is left to its own read.
   * Each file kept is recorded as its own whole read records it, with the
   * version and revision its row carries, so a read cache it warms keeps that
   * version and a snapshot pins that revision. With no room left it asks the
   * store for nothing.
   * Mirrors Python's `_read_many_whole`.
   */
  private async readManyWhole(
    scopes: readonly PathSpec[],
    limit: number,
    heldBytes: number,
    total: number | null = null,
  ): Promise<Map<string, Uint8Array> | null> {
    if (!this.vfs.supports('readMany')) return null
    const free = memoryRoom()
    let budget = free === null ? limit * scopes.length : Math.max(0, free - heldBytes)
    if (total !== null) budget = Math.min(budget, total)
    if (budget <= 0) return new Map()
    const timer = startOp()
    const stream = await this.vfs.readMany(scopes, { inlineBytes: budget })
    if (stream === null) return null
    const rows = await new BatchCollector().reads(
      stream,
      new Map(scopes.map((scope) => [scope.virtual, scope])),
      budget,
      true,
      false,
      limit,
    )
    const found = new Map<string, Uint8Array>()
    const versions = new Map<string, FileStat | undefined>()
    for (const row of rows) {
      if (!('content' in row) || row.content.length > limit) continue
      found.set(row.path.virtual, row.content)
      versions.set(row.path.virtual, row.stat)
    }
    const read = inRoom(scopes, found, heldBytes, total)
    for (const [virtual, data] of read) {
      const stat = versions.get(virtual)
      record('read', virtual, this.vfs.name, data.byteLength, timer, {
        fingerprint: stat?.fingerprint ?? null,
        revision: stat?.revision ?? null,
      })
    }
    return read
  }

  /**
   * Each file's whole bytes as its own whole read answers them, by virtual
   * path. A store whose data is not local is asked for up to its
   * `concurrentReads` files at once, since each read waits a round trip; a
   * local one reads one file after another. The bytes built for the batch,
   * those still arriving among them, must fit together, and beside what it
   * already holds (`heldBytes`), in what the workspace's `max_memory` has left,
   * as one file's must for its own read (`collected`), what a RAM store holds
   * already counted; one longer than `limit` bytes, one that does not fit, or
   * one whose read fails, is left out for its own read to meet: its chunks are
   * dropped and the room they took goes back at once, while its source is still
   * closing, so a refusal never holds up the other reads. Once the files kept
   * come to `total`, no further read is started; one already under way is kept
   * when it lands. Mirrors Python's `_read_each`.
   */
  private async readEach(
    scopes: readonly PathSpec[],
    limit: number,
    heldBytes: number,
    total: number | null = null,
  ): Promise<Map<string, Uint8Array>> {
    const counted = this.vfs instanceof RAMVFS
    const read = new Map<string, Uint8Array>()
    let built = heldBytes
    let kept = 0
    const pending = scopes[Symbol.iterator]()
    const readRest = async (): Promise<void> => {
      for (const scope of pending) {
        if (total !== null && kept >= total) return
        const parts: Uint8Array[] = []
        let size = 0
        let whole = false
        let source: AsyncIterable<Uint8Array> | null = null
        // Leaving a for-await loop awaits the source's return() first, while
        // the other reads run on, so a refused file gives its room back
        // before it leaves.
        const drop = (): void => {
          parts.length = 0
          built -= size
          size = 0
        }
        try {
          const found = await this.answer(this.vfs, this.index, scope)
          if (found instanceof Uint8Array) {
            if (found.byteLength <= limit) {
              if (!counted) {
                checkMemory(built + found.byteLength)
                built += found.byteLength
              }
              read.set(scope.virtual, found)
              kept += found.byteLength
            }
            continue
          }
          source = asStream(found)
          whole = true
          for await (const chunk of source) {
            if (size + chunk.byteLength > limit) {
              whole = false
              drop()
              break
            }
            try {
              checkMemory(built + chunk.byteLength)
            } catch (err) {
              drop()
              throw err
            }
            built += chunk.byteLength
            size += chunk.byteLength
            parts.push(chunk)
          }
          if (whole) {
            read.set(scope.virtual, concat(parts))
            kept += size
          }
        } catch (err) {
          logger.debug?.(`batch read leaves ${scope.virtual} to its own read: ${String(err)}`)
        } finally {
          if (!read.has(scope.virtual)) drop()
          if (source !== null) await closeQuietly(source)
        }
      }
    }
    const width = this.vfs.local ? 1 : Math.max(1, this.vfs.concurrentReads)
    await Promise.all(Array.from({ length: Math.min(width, scopes.length) }, readRest))
    return read
  }
}

/**
 * Preserve a streaming operation's recording owner, caller and egress after
 * its dispatch frame exits.
 */
function wrapStream(
  result: unknown,
  mountId: string,
  activity: Activity,
  owner?: Egress | null,
): unknown {
  if (result !== null && typeof result === 'object' && Symbol.asyncIterator in result) {
    // The backend's own iterator, which the close reaches first: a pull
    // waiting inside it ends only once it is told.
    const iterator = (result as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    const caller = currentCaller()
    const kept = withCaller(
      withMountContext({ [Symbol.asyncIterator]: () => iterator }, mountId),
      caller,
    )
    // The close, a cleanup request it may send among it, runs as the
    // stream's own caller, whoever closes it and however late.
    return activity.hold(
      withEgress(
        new OutputStream(
          kept[Symbol.asyncIterator](),
          awaitsAs(caller, () => closeQuietly(iterator)),
        ),
        owner,
      ),
    )
  }
  return result
}

// Keep the command's caller on the stream the command handed back, so a
// deferred backend read records under the mount and reads the revisions its
// command bound, as an eager one does. Called inside the mount's command
// scope. Mirrors python's _wrap_mount_streams.
function wrapMountStreams(
  result: [ByteSource | null, IOResult],
  activity: Activity,
): [ByteSource | null, IOResult] {
  const [stream, io] = result
  if (stream === null || stream instanceof Uint8Array) return [stream, io]
  return [activity.hold(withCaller(stream, currentCaller())), io]
}
