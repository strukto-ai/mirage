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

import { keepVersions } from '../../cache/file/io.ts'
import { drainBudget, type FileCacheMixin } from '../../cache/file/mixin.ts'
import { Unshared } from '../../cache/errors.ts'
import { ListingCheckStore } from '../../cache/index/ram.ts'
import { type KeyHold, KeyLock } from '../../cache/lock.ts'
import { KEPT_TTL } from '../../cache/staged/constants.ts'
import type { Stage } from '../../cache/staged/stage.ts'
import type {
  LandedFile,
  LandingMemory,
  StagedFile,
  StagedLanding,
} from '../../cache/staged/types.ts'
import { heldStat, keptKey, rewritten, rewrittenSize } from '../../cache/staged/utils.ts'
import { expectOffset } from '../../core/generic/rewrite.ts'
import { OwnRead, type Measured } from '../../cache/types.ts'
import { WriteBatch, type WriteSeat } from '../../cache/write_batch.ts'
import type { CacheManager } from '../../cache/manager.ts'
import { ConcurrencyLimiter } from '../../concurrency/limiter.ts'
import {
  dispatchStat,
  entryKind,
  readHitADir,
  walkSpelling,
} from '../../commands/builtin/utils/paths.ts'
import {
  accessBy,
  type Caller,
  type CallerDispatchFn,
  callerSignal,
  currentCaller,
  namedOpen,
  whilePaused,
  effectivePathMode,
  explaining,
  getCurrentSession,
  hiddenRefusal,
  liveCallers,
  liveSessions,
  bindCaller,
  sessionAccess,
  sessionVisibility,
} from '../../context/session_context.ts'
import {
  confirmMissing,
  dotWalkError,
  eacces,
  ebusy,
  edquot,
  eexist,
  einval,
  eisdir,
  eloop,
  enoent,
  enotdir,
  enotempty,
  enotsup,
  erofs,
  exdev,
  staleWrite,
  isConfirmedMissing,
  isEacces,
  isEexist,
  isEnoent,
  isEnotdir,
  isFsError,
  isMissError,
  isMissingOp,
  isMissingPath,
  MissingPathError,
  noMount,
  noXattr,
  walkDeclined,
  walkRefusal,
} from '../../errors/fs.ts'
import { posixPhrase } from '../../errors/posix.ts'
import { type FsError, SearchIndexError } from '../../errors/types.ts'
import {
  Checked,
  type HeldRow,
  type Spelling,
  StatAnswer,
  type StatFields,
  type Subject,
  SubjectKind,
  type TreeEntry,
  WHICH_DST,
  WHICH_PATH,
  WalkEvent,
  type WalkEventRow,
  WalkOps,
  WalkRefusal,
} from '../../rs/namespace.ts'
import { visibilityConfig } from '../../rs/policy.ts'
import { MemoryExhausted, PipeClosed } from '../../io/errors.ts'
import { type Egress, liveEgress, runWithEgress } from '../../io/gateway.ts'
import { ResponseTooLargeError } from '../../core/api/errors.ts'
import { runWithMemory } from '../../io/memory.ts'
import { closeQuietly, ensureStream } from '../../io/stream.ts'
import { type ByteSource, materialize } from '../../io/types.ts'
import { IOResult, type OpenedStat, type OpReport, PipeStream } from '../../io/types.ts'
import {
  activeRecords,
  adopt,
  commandRecords,
  finishRecord,
  lostPaths,
  markLost,
  record,
  recordIndex,
  recordingScope,
  revisionFor,
  setMountContext,
  startOp,
} from '../../observe/context.ts'
import type { LostPaths, OpRecord, Recorder } from '../../observe/record.ts'
import { RETRACT_FINGERPRINT_OPS, WRITE_FINGERPRINT_OPS } from '../../observe/record.ts'
import { Boundary } from '../../policy/boundary.ts'
import { walkBound } from '../../policy/builtin/output_cap.ts'
import { METADATA_OPS } from '../../policy/constants.ts'
import type { Decisions } from '../../policy/decisions.ts'
import { PolicyError } from '../../policy/errors.ts'
import { Policies, PolicyDenied } from '../../policy/index.ts'
import type { DryRun, EntryGate, VfsExplanation } from '../../policy/types.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { encodeText } from '../../shell/bytes.ts'
import {
  DESCRIPTOR_FOLDER_LINK,
  DESCRIPTOR_FOLDER_TARGET,
  DESCRIPTOR_PATHS,
  DESCRIPTOR_ROOTS,
  FD_STDIN,
} from '../../shell/constants.ts'
import { type FileDescription, openedStats } from '../../shell/descriptors.ts'
import type { Visibility } from '../../types.ts'
import {
  type CacheFacts,
  type CapacityResult,
  CapacityState,
  DEFAULT_READ_TTL,
  Effect,
  FileChangeKind,
  type FileEntry,
  FileStat,
  FileType,
  MetadataFields,
  LINK_TARGET_KEY,
  MountMode,
  PathSpec,
  ReadPolicy,
  type SearchQuery,
  Target,
  type VfsCall,
  VFSName,
  WritePolicy,
} from '../../types.ts'
import { abortable } from '../../utils/abort.ts'
import { asyncContextIsolatesTasks } from '../../utils/async_context.ts'
import { runWithSystemClock, systemNow } from '../../utils/clock.ts'
import { epochToIso, Made, nowIso } from '../../utils/dates.ts'
import { getExtension } from '../../utils/filetype.ts'
import { hiddenUnder, moveReveals, pathVisible, visibleLinks } from '../../utils/hidden.ts'
import { mountKey, underPath } from '../../utils/key_prefix.ts'
import { CycleError, norm, normDir, ownerPrefix, parent, posixNormpath } from '../../utils/path.ts'
import { sliceWindow } from '../../utils/ranges.ts'
import { concat } from '../../utils/bytes.ts'
import { type RemnantChannel, removeRemnants, visibleBelow } from '../../utils/remnants.ts'
import { rstripSlash, stripSlash } from '../../utils/slash.ts'
import { compareCodePoints, compareComponents } from '../../utils/sort.ts'
import type { BaseVFS } from '../../vfs/base.ts'
import { declared } from '../../vfs/call.ts'
import { WRITE_EFFECTS } from '../../vfs/constants.ts'
import { mergeReaddir, namespaceListing } from '../../view/namespace_view.ts'
import { WALK_METADATA_FIELDS, WALK_REMAINING_DEPTH } from '../../view/constants.ts'
import { type OpKwargs, type SessionAccess, WalkRows } from '../../view/types.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { keepsVersions } from '../mount/write_policy.ts'
import { Reconciler } from '../reconcile.ts'
import type { DriftQueue } from '../snapshot/drift.ts'
import {
  CALLS,
  COPY_OPS,
  DESTINATION_OPS,
  DIRECTORY_OPEN_OPS,
  DISPATCH_READ_OPS,
  DISPATCH_WRITE_OPS,
  ENTRY_CREATE_OPS,
  FILE_CREATE_OPS,
  HELD_DECLINED_OPS,
  HELD_WRITE_OPS,
  HIDDEN_CREATE_OPS,
  HIDE_FILTERED_OPS,
  LINK_ENTRY_OPS,
  MISS_OPS,
  NAMESPACE_TABLE_OPS,
  NATIVE_WALK_OPS,
  NO_FOLLOW_OPS,
  POLICY_WRITE_OPS,
  READ_SHORTCUT_OPS,
  READ_STAND_IN_OPS,
  SERIAL_WRITE_OPS,
  SETATTR_KEYS,
  STAMP_WRITE_OPS,
  OPENING_OPS,
  UNLINKING_OPS,
  XATTR_OPS,
} from './constants.ts'
import { type HeldFile, READ_AHEAD_BYTES, READ_AHEAD_HELD, ReadBatch } from './read_batch.ts'
import {
  BatchCollector,
  FileBatch,
  type PageOrder,
  SearchCursor,
  type SearchPage,
} from './search_batch.ts'
import { sees } from './reader.ts'
import { LentPayload, memoryAnswered, primed, served, withMemory } from './stream.ts'
import { getLogger } from '../../utils/log.ts'

const logger = getLogger('mirage.workspace.dispatcher.dispatcher')

/**
 * Whether a completed write op was an append of no bytes. That is an open for
 * appending (`true >> f`): it may create the file, but it leaves an existing
 * one's times as they were. Mirrors Python's `_appends_nothing`.
 */
function appendsNothing(name: string, args: readonly unknown[]): boolean {
  const data = args[0]
  return name === 'append' && data instanceof Uint8Array && data.byteLength === 0
}

/**
 * Drop listing entries the bound session hides.
 *
 * Entry shapes vary by backend (bare names, trailing-slash names, full
 * paths), so each is keyed by its final segment against the listed
 * directory, the same normalization `mergeReaddir` dedups by.
 */
function visibleEntries(entries: string[], parent: string, vis = sessionVisibility()): string[] {
  if (vis?.paths == null) return entries
  const base = rstripSlash(parent)
  return entries.filter((e) => {
    const trimmed = rstripSlash(e)
    const name = trimmed.slice(trimmed.lastIndexOf('/') + 1)
    return pathVisible(vis, `${base}/${name}`)
  })
}

/**
 * Whether a walk guard's path is a directory: a file or a missing name has
 * nothing below it to walk. Mirrors Python's `_is_directory`.
 */
async function isDirectory(mount: MountEntry, path: PathSpec): Promise<boolean> {
  try {
    const found = (await mount.call('stat', path.virtual)) as FileStat | null
    return found?.type === FileType.DIRECTORY
  } catch (err) {
    if (!isMissingPath(err) && !isEnotdir(err)) throw err
    logger.debug?.(`walk guard at ${path.virtual}: ${String(err)}`)
    return false
  }
}

/**
 * A one-call read's answer without the entries the session hides: what the
 * walk the read stands in for would see, since every call it makes reads a
 * hidden path as absent. A `read_tree` answer keeps the entries left visible,
 * keyed below `path`; `files_containing` keeps the files left visible;
 * `search` keeps the hits whose path is visible. Mirrors Python's
 * `_visible_answer`.
 */
function visibleAnswer(
  name: string,
  vis: Visibility | null,
  path: PathSpec,
  result: unknown,
): unknown {
  if (name === 'read_tree') {
    const base = rstripSlash(path.virtual)
    return new Map(
      [...(result as Map<string, FileStat>)].filter(([key]) => pathVisible(vis, `${base}/${key}`)),
    )
  }
  if (name === 'files_containing') {
    return (result as PathSpec[]).filter((hit) => pathVisible(vis, hit.virtual))
  }
  return (result as [string, string][]).filter(([hit]) => pathVisible(vis, hit))
}

/**
 * Whether a mount may refuse a command that reads every file under a
 * directory: its VFS defines `beforeFullWalk`, or the command walks it
 * under a `walkLimit` (`limit`). Mirrors Python's `_guards_walks`.
 */
function guardsWalks(vfs: BaseVFS, limit: number): boolean {
  return vfs.supports('before_full_walk') || limit >= 0
}

/**
 * Whether a read-ahead fetches `path`, asked of the mount's index alone: a
 * file its listing sizes within READ_AHEAD_BYTES, and where the store reads a
 * batch, also a file the listing does not size. Mirrors Python's
 * `_fits_read_ahead`.
 */
function fitsReadAhead(entry: FileStat | null, batched: boolean): boolean {
  if (entry !== null && entry.type === FileType.DIRECTORY) return false
  const size = entry?.size ?? null
  return size === null ? batched : size <= READ_AHEAD_BYTES
}

/**
 * The bytes a batch read answered for `virtual`, null when it left the file
 * out. A failed batch is `Unshared`: a read of the file that joined the
 * read-ahead fetches its own, since the file's own read can succeed where the
 * batch failed. Mirrors Python's `_answered`.
 */
export async function answered(
  batch: Promise<Map<string, Uint8Array>>,
  virtual: string,
): Promise<Uint8Array | null> {
  let answers: Map<string, Uint8Array>
  try {
    answers = await batch
  } catch (err) {
    throw new Unshared(`read-ahead batch failed: ${String(err)}`)
  }
  return answers.get(virtual) ?? null
}

/**
 * The last of a write's records that one of `ops` made at `virtual`. Mirrors
 * Python's `_record_of`.
 */
function recordOf(
  records: readonly OpRecord[],
  ops: ReadonlySet<string>,
  virtual: string,
): OpRecord | undefined {
  return [...records].reverse().find((rec) => ops.has(rec.op) && rec.path === virtual)
}

/**
 * Whether a backend listing holds the final name of `virtual`. Compared on
 * the final segment, because backends disagree on entry shape: bare names,
 * a trailing slash to mark a directory, or full paths. The same
 * normalization `mergeReaddir` dedupes on. Mirrors Python's `_lists`.
 */
function lists(listing: readonly string[], virtual: string): boolean {
  const trimmed = rstripSlash(virtual)
  const name = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  return listing.some((entry) => {
    const segments = rstripSlash(entry).split('/')
    return segments[segments.length - 1] === name
  })
}

// A call a staged unit's stage leaves to the store. Mirrors Python's
// `_UNHELD`.
const UNHELD: unique symbol = Symbol('unheld')

/**
 * `result`, unless it is a following stat's answer of a link the store
 * reports itself: only the namespace follows a link, so such a link answers
 * as one whose target is gone. Mirrors Python's `_unfollowed`.
 */
function unfollowed(call: Call, result: unknown): unknown {
  if (
    call.name === 'stat' &&
    !call.noFollow &&
    result instanceof FileStat &&
    result.type === FileType.SYMLINK
  )
    throw enoent(call.path)
  return result
}

/**
 * What `mount`'s store holds at the folder `name` the namespace adds below
 * `path`: nothing there says the folder is the namespace's, and a folder the
 * store cannot be asked about is left to the store's count. Mirrors Python's
 * `_folder_held`.
 */
async function folderHeld(mount: MountEntry, path: string, name: string): Promise<number> {
  const base = rstripSlash(path)
  try {
    const held = (await mount.call('stat', `${base}/${name}`)) as FileStat
    return held.type === FileType.DIRECTORY ? Checked.DIRECTORY : Checked.OTHER
  } catch (err) {
    if (isMissError(err)) return Checked.MISSING
    if (!isFsError(err)) throw err
    logger.debug?.(`${base}/${name} not checked: ${String(err)}`)
    return Checked.UNCHECKED
  }
}

/** Only accept a built-in command's hint for its original operand. */
function requestedMetadata(kwargs: OpKwargs | undefined, path: PathSpec): MetadataFields {
  const hint = kwargs?.[WALK_METADATA_FIELDS]
  return hint?.path === path &&
    Number.isInteger(hint.fields) &&
    hint.fields > 0 &&
    hint.fields < MetadataFields.ALL
    ? hint.fields | MetadataFields.BASIC
    : MetadataFields.ALL
}

/**
 * `row` with the fields the namespace sets on it, its modified time written as
 * the stamp a row carries. Mirrors Python's `_patched`.
 */
function patched(row: FileStat, fields: StatFields): FileStat {
  const { modified, ...rest } = fields
  return row.with(modified === undefined ? rest : { ...rest, modified: epochToIso(modified) })
}

/**
 * `result` as the unit that holds files on its mount sees it: a listing names
 * the files it holds there, spelled as the listing spells its own
 * (`spelledUnder`). Mirrors Python's `_seen_held`.
 */
function seenHeld(stage: Stage | null, call: Call, result: unknown): unknown {
  if (stage === null || stage.size === 0) return result
  if (call.name !== 'readdir' || !Array.isArray(result)) return result
  const listing = result as string[]
  const names = spelledUnder(
    call,
    stage.namesIn(call.path.virtual).filter((virtual) => !lists(listing, virtual)),
  )
  return names.length > 0 ? [...listing, ...names] : result
}

/**
 * Await every write of a landing, then throw what the first that failed
 * threw: none outlives the names the landing holds, so a later write to one
 * of them never lands under an earlier one still running. Mirrors Python's
 * `_await_all`.
 */
async function awaitAll(work: readonly Promise<unknown>[]): Promise<void> {
  const settled = await Promise.allSettled(work)
  for (const outcome of settled) {
    if (outcome.status === 'rejected') throw outcome.reason
  }
}

/**
 * Where a mount keeps the bytes a landing writes, as its storage location
 * names it; empty for a backend that names none (Box, Dropbox), which a
 * restart cannot tell from another account or folder of the same service, so
 * it writes nothing there. Mirrors Python's `_landing_location`.
 */
function landingLocation(mount: MountEntry): string {
  return mount.vfs.storageLocation() ?? ''
}

/**
 * Whether a crash could cut a landing off with some of its files written: it
 * takes more than one request. One file takes one, and so does one mount
 * whose store writes every file in one batch. Mirrors Python's `_cut_short`.
 */
function cutShort(files: readonly StagedFile[], mounts: ReadonlyMap<string, MountEntry>): boolean {
  if (files.length === 1) return false
  const [only, ...others] = [...mounts.values()]
  if (only === undefined || others.length > 0) return true
  return !only.batchesWrite() || files.some((held) => held.appended)
}

/**
 * A streamed write's bytes, whole, for a unit to hold: a stream longer than
 * every unit may hold together refuses the write with EDQUOT before the rest
 * is read. Each chunk is copied as it comes, so a producer that reuses its
 * buffer does not change what is held. Mirrors Python's `_collected`.
 */
async function collected(data: unknown, limit: number, path: PathSpec): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of data as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength
      if (size > limit) throw edquot(path)
      chunks.push(new Uint8Array(chunk))
    }
  } finally {
    await closeQuietly(data as ByteSource)
  }
  return concat(chunks)
}

/**
 * Where a descriptor's name leads (`/dev/stdout`): the file the running command
 * has open there, or its stream's entry in `/dev`. Any other path is itself. A
 * closed stdout or stderr has no entry, which is ENOENT, and nor has one of a
 * session other than `owner`: without task isolation the async context's caller
 * may be another session's. Mirrors Python's _opened_path.
 */
function openedPath(path: PathSpec, caller: Caller, owner?: string): PathSpec {
  const own = owner === undefined || caller.session?.sessionId === owner
  const opened = own ? namedOpen(path.virtual, caller) : null
  if (opened === null) {
    if (
      caller.enclosing !== null &&
      Object.hasOwn(DESCRIPTOR_PATHS, path.virtual) &&
      DESCRIPTOR_PATHS[path.virtual] !== FD_STDIN
    )
      throw enoent(path)
    return path
  }
  const { virtual, directory, vfsPath } =
    opened instanceof PathSpec
      ? opened
      : PathSpec.fromStrPath(path.virtual.replace(DESCRIPTOR_FOLDER_TARGET, DESCRIPTOR_FOLDER_LINK))
  return new PathSpec({ virtual, directory, vfsPath, rawPath: path.rawPath })
}

/**
 * The files the redirects and the shells around a call write
 * (`Caller.streamed`), each once. Mirrors Python's _written_files.
 */
function writtenFiles(caller: Caller): FileDescription[] {
  return [...new Set(caller.streamed.flatMap((files) => [...files.descriptions()]))]
}

/** The stats of the files the caller's redirects and its session's `exec`
 * opened to read. Mirrors Python's _opened. */
function opened(caller: Caller): OpenedStat[] {
  const held = [...caller.reading]
  if (caller.session !== null)
    held.push(...openedStats([...caller.session.descriptors.values()].map((slot) => slot.source)))
  return held
}

/**
 * The opened files an op is about to take the name from, each with the stat
 * it has while the name still leads to it: one the op removes, itself or
 * through a directory above, and one another file is renamed over. `src` is
 * what the op renames or removes, `to` where a rename puts it. Mirrors
 * Python's _losing_name.
 */
async function losingName(
  reading: readonly OpenedStat[],
  src: string,
  to: string | null,
): Promise<[OpenedStat, FileStat | null][]> {
  const taken: [OpenedStat, FileStat | null][] = []
  for (const stat of reading) {
    const at = stat.where.virtual
    const removed = to === null && ownerPrefix([src], at) !== null
    const replaced =
      to !== null && ownerPrefix([src], at) === null && ownerPrefix([to], at) !== null
    if (removed || replaced) taken.push([stat, await stat()])
  }
  return taken
}

/**
 * Once the op ran: each opened file it took the name from keeps the stat it
 * had, and each a rename moved, itself or through a directory above, is asked
 * at its new name, as a descriptor holds its file wherever the name goes.
 * shortcut: only the line's own ops are seen, as `carry` sees them.
 * Mirrors Python's _carry_opened.
 */
function carryOpened(
  reading: readonly OpenedStat[],
  taken: readonly [OpenedStat, FileStat | null][],
  src: string,
  to: string | null,
): void {
  for (const [stat, found] of taken) stat.keep(found)
  if (to === null) return
  for (const stat of reading) {
    const at = stat.where.virtual
    if (ownerPrefix([src], at) !== null)
      stat.where = PathSpec.fromStrPath(to + at.slice(src.length))
  }
}

// The id of the session this dispatcher serves, empty for the unbound host
// view; the same binding the hides and modes above read.
function sessionId(): string {
  return getCurrentSession()?.sessionId ?? ''
}

/** The cache facts of the mount that owns a path, uncacheable without one. */
function factsOf(mount: MountEntry | null): CacheFacts {
  if (mount === null || mount.retiring || !mount.cachesReads) {
    return { cacheable: false, ttl: DEFAULT_READ_TTL }
  }
  return {
    cacheable: true,
    ttl: mount.read.ttl,
    keepsVersions: keepsVersions(mount.write),
  }
}

/**
 * Answer a mkdir on a read-only region the way the filesystem would. A
 * read-only filesystem refuses only a create it would really make, so the
 * answer is whatever the create runs into first, walking the components from
 * the mount root: a missing one is refused with EROFS, a file in the chain is
 * ENOTDIR, an existing leaf is EEXIST, and `mkdir -p` of a directory that is
 * already there succeeds. The blamed path is the first component that would
 * have been made, as GNU's `mkdir -p` names it (`'/ro/n'` for `/ro/n/m`).
 * Pinned against GNU coreutils 9.7 on a read-only tmpfs. Mirrors Python's
 * `_mkdir_on_read_only`.
 */
async function mkdirOnReadOnly(
  stat: (path: PathSpec) => Promise<FileStat>,
  prefix: string,
  mode: MountMode,
  path: PathSpec,
  parents: boolean,
  access?: SessionAccess,
): Promise<void> {
  const base = rstripSlash(prefix)
  const leaf = rstripSlash(path.virtual) || '/'
  if (leaf !== base && !leaf.startsWith(base + '/')) {
    throw erofs(path.virtual, `mount ${prefix} is read-only`)
  }
  const parts = leaf
    .slice(base.length)
    .split('/')
    .filter((part) => part !== '')
  const chain = parts.map((_, index) =>
    PathSpec.fromStrPath(`${base}/${parts.slice(0, index + 1).join('/')}`),
  )
  for (const [index, component] of chain.entries()) {
    let row: FileStat
    try {
      row = await stat(component)
    } catch (err) {
      if (!isEnoent(err)) throw err
      if (!parents && index < chain.length - 1) throw enoent(path.virtual)
      const blame =
        chain
          .slice(index)
          .find(
            (spec) => effectivePathMode(spec.virtual, prefix, mode, access) === MountMode.READ,
          ) ?? path
      throw erofs(blame.virtual, `mount ${prefix} is read-only`)
    }
    if (row.type !== FileType.DIRECTORY) {
      if (index === chain.length - 1) throw eexist(path.virtual)
      throw enotdir(parents ? component.virtual : path.virtual)
    }
  }
  if (!parents) throw eexist(path.virtual)
}

/**
 * The directories above `path` a `mkdir -p` makes, outermost first: each
 * missing name between the path and the nearest one that exists on its
 * mount. Asked before the create, since after it a directory it made and
 * one that was there look alike. A name that answers anything but ENOENT
 * (a file in the chain) ends the walk, and the create names it. Mirrors
 * Python's `_made_above`.
 */
async function madeAbove(
  stat: (path: PathSpec) => Promise<FileStat>,
  prefix: string,
  path: PathSpec,
): Promise<PathSpec[]> {
  const base = rstripSlash(prefix)
  const made: PathSpec[] = []
  let node = parent(rstripSlash(path.virtual))
  while (node.startsWith(base + '/')) {
    const spec = PathSpec.fromStrPath(node)
    try {
      await stat(spec)
    } catch (err) {
      if (isEnoent(err)) {
        made.push(spec)
        node = parent(node)
        continue
      }
      logger.debug?.(`mkdir -p walk stops at ${node}: ${String(err)}`)
    }
    break
  }
  return made.reverse()
}

/** Ask a command's gate once about each distinct path an op reaches. */
function judge(gate: EntryGate, ...paths: readonly unknown[]): void {
  const specs = paths.filter((p): p is PathSpec => p instanceof PathSpec)
  for (const virtual of new Set(specs.map((p) => p.virtual))) gate.check(virtual)
}

/**
 * Whether the running line's newest word on `virtual` is that a change it
 * made took the path's version (a copy, a move, a removal). Bytes cached
 * before that change are not served: a later step of the same op can still
 * be running, and the path is evicted only once the op ends. A read or write
 * since stamps a newer record. Mirrors Python's `_retracted`.
 */
function retracted(virtual: string): boolean {
  const records = activeRecords()
  if (records === undefined) return false
  const rec = recordIndex(records).newestVersion(virtual)
  return rec !== null && RETRACT_FINGERPRINT_OPS.has(rec.op)
}

/**
 * A custom function's other path arguments, by position or keyword; a
 * rename's or a copy's destination is walked on its own. Mirrors Python's
 * `_operands`.
 */
function operands(
  name: string,
  args: readonly unknown[] | undefined,
  kwargs: Record<string, unknown> | undefined,
): [number | string, PathSpec][] {
  if (DESTINATION_OPS.has(name)) return []
  const found: [number | string, PathSpec][] = []
  ;(args ?? []).forEach((value, at) => {
    if (value instanceof PathSpec) found.push([at, value])
  })
  for (const [key, value] of Object.entries(kwargs ?? {})) {
    if (value instanceof PathSpec) found.push([key, value])
  }
  return found
}

/** Reject invalid windows before a read can fall back to a full fetch. */
function validateReadWindow(path: PathSpec, kwargs: OpKwargs): void {
  const { offset = 0, size = null } = kwargs
  if (
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (size !== null &&
      (typeof size !== 'number' ||
        !Number.isSafeInteger(size) ||
        size < 0 ||
        size > 2 ** 53 - offset))
  )
    throw einval(path)
}

/** The byte window a read asked for, whole file when it asked none. */
function readWindow(kwargs: OpKwargs | undefined): [number, number | null] {
  return [
    typeof kwargs?.offset === 'number' ? kwargs.offset : 0,
    typeof kwargs?.size === 'number' ? kwargs.size : null,
  ]
}

/**
 * Warm the read cache with one file's own read, holding a permit of the
 * mount's `limiter` while it reads. Mirrors Python's `_fill_alone`.
 */
async function fillAlone(
  manager: CacheManager,
  mount: MountEntry,
  path: PathSpec,
  limiter: ConcurrencyLimiter,
  access: SessionAccess | undefined,
): Promise<void> {
  const release = await limiter.acquire()
  try {
    const filetype = getExtension(path.virtual)
    await manager.fill(path, () =>
      mount.call('read', path.virtual, [], filetype === null ? {} : { filetype }, access),
    )
  } finally {
    release()
  }
}

/** A search hit's row without its bytes, once they are served or let go. */
function withoutContent(entry: FileEntry): FileEntry {
  return entry.stat === undefined ? { path: entry.path } : { path: entry.path, stat: entry.stat }
}

/** A read's kwargs with its range, and the version the range is pinned to, dropped: the whole file. */
function wholeRead(kwargs: OpKwargs): OpKwargs {
  return Object.fromEntries(
    Object.entries(kwargs).filter(
      ([key]) => key !== 'offset' && key !== 'size' && key !== 'version',
    ),
  ) as OpKwargs
}

/**
 * A stat row with the length the file cache holds, when the backend named
 * none. An API mount cannot size a file without fetching it, so once a read
 * kept its bytes, their length is the size, for every caller of the
 * dispatcher (a command, `ws.vfs`, FUSE, a runtime's `fs.stat`). The length
 * alone, read without revalidating: it serves no content. Mirrors Python's
 * `_sized`.
 */
async function sized(mount: MountEntry, path: PathSpec, row: unknown): Promise<unknown> {
  const manager = mount.cacheManager
  if (
    !(row instanceof FileStat) ||
    row.type !== FileType.FILE ||
    row.size !== null ||
    manager === null
  )
    return row
  const [size] = await manager.cachedSizes([path])
  return size == null ? row : row.with({ size })
}

/**
 * A subtree read with each row sized as `sized` sizes a stat, so a walk
 * answered from it reads the sizes its stats would, in one ask of the file
 * cache. Mirrors Python's `_sized_tree`.
 */
async function sizedTree(
  mount: MountEntry,
  path: PathSpec,
  tree: Map<string, FileStat>,
): Promise<Map<string, FileStat>> {
  const manager = mount.cacheManager
  const unsized = [...tree].filter(([, row]) => row.type === FileType.FILE && row.size === null)
  if (manager === null || unsized.length === 0) return tree
  const base = rstripSlash(path.virtual)
  const sizes = await manager.cachedSizes(
    unsized.map(([rel]) => PathSpec.fromStrPath(`${base}/${rel}`)),
  )
  const out = new Map(tree)
  unsized.forEach(([rel, row], i) => {
    const size = sizes[i]
    if (size != null) out.set(rel, row.with({ size }))
  })
  return out
}

const walkOpsOf = new Map<string, number>()

/** The op sets the walk reads that `name` belongs to. Mirrors Python's `_walk_ops`. */
function walkOps(name: string): number {
  let ops = walkOpsOf.get(name)
  if (ops === undefined) {
    ops = 0
    for (const [member, names] of [
      [WalkOps.NO_FOLLOW, NO_FOLLOW_OPS],
      [WalkOps.HIDDEN_CREATE, HIDDEN_CREATE_OPS],
      [WalkOps.DESTINATION, DESTINATION_OPS],
      [WalkOps.COPY, COPY_OPS],
      [WalkOps.FILE_CREATE, FILE_CREATE_OPS],
      [WalkOps.ENTRY_CREATE, ENTRY_CREATE_OPS],
      [WalkOps.DIRECTORY_OPEN, DIRECTORY_OPEN_OPS],
    ] as const) {
      if (names.has(name)) ops |= member
    }
    walkOpsOf.set(name, ops)
  }
  return ops
}

/** A path's spellings as the walk reads them. Mirrors Python's `_spelling`. */
function spelling(path: PathSpec): Spelling {
  return [path.virtual, path.rawPath, path.dotted, path.walkError !== null]
}

/** The error a walk refusal raises. Mirrors Python's `_refusal`. */
function refusal(code: number, subject: PathSpec | string): Error {
  switch (code) {
    case WalkRefusal.ENOENT:
      return enoent(subject)
    case WalkRefusal.EACCES:
      return eacces(subject)
    case WalkRefusal.EISDIR:
      return eisdir(subject)
    case WalkRefusal.ENOTDIR:
      return enotdir(subject)
    case WalkRefusal.EINVAL:
      return einval(subject)
    case WalkRefusal.EEXIST:
      return eexist(subject)
    case WalkRefusal.ELOOP:
      return eloop(subject)
    case WalkRefusal.DOT_ENOENT:
      return dotWalkError(subject, 'ENOENT')
    case WalkRefusal.DOT_ENOTDIR:
      return dotWalkError(subject, 'ENOTDIR')
    default:
      return walkRefusal(subject as PathSpec)
  }
}

/**
 * What a walk event names: an argument as typed, walked or followed, or a
 * spelling of its own. Mirrors Python's `_subject_of`.
 */
function subjectOf(subject: Subject, slots: ReadonlyMap<number, PathSpec[]>): PathSpec | string {
  const [kind, named] = subject
  if (kind === SubjectKind.TEXT) return named as string
  const held = slots.get(named as number)?.[kind]
  if (held === undefined) throw new Error(`the walk named no argument ${String(named)}`)
  return held
}

/**
 * Apply one walk event that names arguments: the gate's question, a refusal,
 * or an argument's walked or followed spelling. Mirrors Python's `_apply_event`.
 */
function applyEvent(
  event: WalkEventRow,
  slots: Map<number, PathSpec[]>,
  gate: EntryGate | null,
): void {
  switch (event[0]) {
    case WalkEvent.JUDGE:
      if (gate !== null) {
        const named = event[1] as readonly Subject[]
        judge(gate, ...named.map((subject) => subjectOf(subject, slots)))
      }
      return
    case WalkEvent.REFUSE: {
      const [, code, subject] = event as readonly [number, number, Subject]
      throw refusal(code, subjectOf(subject, slots))
    }
    case WalkEvent.WALKED: {
      const [, which, path] = event as readonly [number, number, string]
      const spec = PathSpec.fromStrPath(path)
      const slot = slots.get(which) ?? []
      slot[1] = spec
      slot[2] = spec
      return
    }
    case WalkEvent.FOLLOWED: {
      const [, which, path] = event as readonly [number, number, string]
      const slot = slots.get(which) ?? []
      slot[2] = PathSpec.fromStrPath(path)
      return
    }
    default:
      return
  }
}

/**
 * One op on its way through the dispatcher, as the stages hand it on. Mirrors
 * Python's `_Call`.
 */
interface Call {
  readonly caller: Caller | undefined
  /**
   * The egress the op runs under, taken as it starts, before any other call
   * can bind its own: a stream it hands back opens its connections there.
   */
  egress: Egress | null
  readRecords: OpRecord[]
  /** The provider was allowed to return partial metadata. */
  projected?: boolean
  readonly name: string
  /** The op's path: walked, then followed. */
  path: PathSpec
  /** The path as the caller named it. */
  readonly typed: PathSpec
  /** A rename's walked destination. */
  dst: PathSpec | null
  /** The op's positional arguments; the operand walk replaces path ones. */
  args: readonly unknown[] | undefined
  /** The op's arguments; `follow` consumes `nofollow`. */
  kwargs: Record<string, unknown> | undefined
  /** The session's view, read once at the dispatcher. */
  readonly vis: Visibility | null
  readonly ruleGate: EntryGate | null
  readonly report: OpReport | undefined
  readonly issuer: symbol | undefined
  /** Whether the op acts on the final name itself. */
  readonly noFollow: boolean
  /**
   * Whether policy judges the op a write: set from the op's name by the
   * walk, and from the VFS's own declaration at admission.
   */
  write: boolean
  /** Whether a read is answered as it is pulled. */
  stream: boolean
  /** The reader intends to drain this stream. */
  consumeAll?: boolean
  checkRemaining?: (remaining: number) => void
  /** Whether a read skips the file cache, neither served from it nor kept in it. */
  direct: boolean
  /**
   * Whether a read only asks whether the file cache holds a copy: true once the
   * caller's rule lets the read through, else null; never the bytes, never the
   * backend.
   */
  warm: boolean
  /**
   * Whether a stat asks the backend past the mount's index, through a
   * throwaway store as a `read: fresh` probe does, with the index's rows only
   * as hints, and reconciles the index and file cache with the answer; it
   * runs under its path's writer hold, so no write to the path lands between
   * the two.
   */
  fresh: boolean
  /** A size check may use this command's live fingerprinted stat under the same writer hold. */
  reuseProbe?: boolean
  /**
   * A size check may take the size from a listing this command fetched itself,
   * as a `fresh` mount does.
   */
  reuseListing?: boolean
  /**
   * The path before a link at its final name was followed, the one a
   * listing's names are spelled under; null when nothing was followed.
   */
  walked: PathSpec | null
  /** A write's seat in the batch of writes its caller makes together, null
   * for a write on its own. */
  seat: WriteSeat | null
  /**
   * Whether the names the write holds are held already, by the landing of a
   * staged unit that runs it.
   */
  namesHeld?: boolean
  /** Each path argument as typed, walked and followed, by the walk's `WHICH_*` or position. */
  slots?: Map<number, PathSpec[]>
  /** A function's other path arguments as typed, by position or keyword. */
  operands?: readonly [number | string, PathSpec][]
  /** The op as the walk was asked it. */
  walkArgs?: readonly [number, Spelling, Spelling | null, readonly Spelling[]]
  /** The session's visibility as the walk compiles it. */
  visConfig?: string | null
  /**
   * What the follow of the final name and the other arguments' walks found,
   * to apply once the op gets there; null to ask again.
   */
  followEvents?: WalkEventRow[] | null
}

/**
 * Answer a whole read another cold read of its file fetched as a warm hit is
 * answered: from memory, counting the window it asked for (`served`),
 * recorded with the token that read kept, so the reader's session holds the
 * version it read. Mirrors Python's `_joined`.
 */
function joined(call: Call, served: Uint8Array, token: string | null): void {
  memoryAnswered(call.report, served.byteLength)
  call.readRecords = [
    finishRecord('read', call.path.virtual, VFSName.RAM, served.byteLength, startOp(), {
      fingerprint: token,
    }),
  ]
}

/**
 * A directory a glob walk lists for a pattern (`PathSpec.dir` shaped), as the
 * mount at `prefix` lists it: with the pattern, which a backend whose listing
 * is a window moves the window by. Null for any other path; a glob word left
 * as typed names no directory. Mirrors Python's MountEntry._scope.
 */
function globScope(path: PathSpec, prefix: string): PathSpec | null {
  const folder = rstripSlash(path.virtual) || '/'
  if (path.pattern === null || folder !== (rstripSlash(path.directory) || '/')) return null
  return new PathSpec({
    virtual: folder,
    directory: folder,
    vfsPath: mountKey(folder, rstripSlash(prefix)),
    pattern: path.pattern,
    resolved: false,
  })
}

/**
 * A listing's names spelled under the directory the caller asked for.
 * Listing a link to a directory lists the directory it reaches, and readdir
 * names its children under the path it was handed, as a walk through the
 * link spells them. A caller that handed the directory the link reaches, its
 * typed spelling riding along, asked for that one. Mirrors Python's
 * `_spelled_under`.
 */
function spelledUnder(call: Call, entries: string[]): string[] {
  const reached = rstripSlash(call.path.virtual)
  if (call.walked === null || rstripSlash(call.typed.virtual) === reached) return entries
  const asked = rstripSlash(call.walked.virtual)
  return entries.map((entry) =>
    entry.startsWith(`${reached}/`) ? asked + entry.slice(reached.length) : entry,
  )
}

/**
 * Whether a lookup is of a path the running command's line names. Under
 * `read: fresh` such a path is checked against the backend the first time the
 * command looks it up (`Reconciler.reconcileRead`), whatever it asks first
 * (`ls` lists its operand before it stats it): a metadata command reads no
 * bytes, so the cache gate never checks its operand, and a copy the backend
 * replaced would stay cached. The answer is kept for the command, so its later
 * lookups and the cache gate reuse it. The entries a walk reaches are left to
 * their listings. A lookup meets no rule (`METADATA_OPS`), so the command's
 * gate rides on its caller rather than on the call. Mirrors Python's `_names`.
 */
function names(call: Call, caller: Caller | null): boolean {
  return (
    (call.name === 'stat' || call.name === 'readdir' || call.name === 'exists') &&
    !call.fresh &&
    caller?.ruleGate?.judged.has(rstripSlash(call.path.virtual) || '/') === true
  )
}

/**
 * What the freshness probe of the running command got from the backend for a
 * stat's path, null when it asked nothing. Under `read: fresh` the probe
 * already asked the backend about the command's operand; asking again resolves
 * through listings the command has not re-checked. A fresh stat asks again
 * unless a size check can pin the read to this command's probe. A cache drop
 * or a write retires that probe before it can answer.
 * Mirrors Python's `_probed`.
 */
function probed(call: Call, mount: MountEntry): FileStat | null {
  const manager = mount.cacheManager
  if (call.name !== 'stat' || manager === null) return null
  if (
    call.fresh &&
    !(call.reuseProbe && mount.vfs.pinsRanges() && mount.readsRanges(call.path.virtual))
  )
    return null
  const row = manager.probedStat(call.path)
  if (call.fresh && (!row?.fingerprint || (row.size === 0 && !mount.vfs.readProvesFile())))
    return null
  return row
}

/**
 * The virtual path each item of a custom function's answer names, null when
 * the answer is not a list of paths or of records with a `path`. Mirrors
 * Python's `_answer_paths`.
 */
function answerPaths(result: unknown): string[] | null {
  if (!Array.isArray(result)) return null
  const named: string[] = []
  for (const item of result as unknown[]) {
    const path =
      item instanceof PathSpec
        ? item
        : typeof item === 'object' && item !== null
          ? (item as { path?: unknown }).path
          : undefined
    if (!(path instanceof PathSpec)) return null
    named.push(path.virtual)
  }
  return named
}

/** What a grouped answer was asked under, which its rows are checked against. */
interface SearchAnswer {
  readonly call: Call
  readonly mount: MountEntry
  readonly explicit: boolean
  readonly scope: string
  readonly prefix: string
  readonly version: number | null
  links: ReturnType<Namespace['symlinkTargets']>
  count: number
  readonly searcher: Caller['session']
  readonly covering: () => boolean
  readonly policyGeneration: number
  /** Stop counting the rows, once the command has dropped them. */
  readonly letGo: () => void
}

/** Runs a write once the workspace admits it. */
type AdmitWrite = <T>(write: () => Promise<T>) => Promise<T>

export class Dispatcher {
  private readonly namespace: Namespace
  private readonly cache: FileCacheMixin & BaseVFS
  private readonly policies: Policies
  // The snapshot drift queue rides along because this is the one dispatcher:
  // a strict restore's pending fingerprint checks must run before ANY
  // op can touch a mount, and FUSE and `ws.vfs` reach here
  // without passing Workspace.dispatch.
  private readonly drift: DriftQueue | null
  // So does the workspace's write admission, which holds a write while a
  // capture reads.
  private readonly admitWrite: AdmitWrite | null
  // And the decisions, which a path rule that asks is put to where
  // no line is running.
  private readonly decisions: Decisions | null
  private access: SessionAccess | undefined
  // Who makes the op, when the entry point said so; null reads the
  // async context's, which on the fallback storage folds every live one.
  private caller: Caller | null = null
  // `made` is when the namespace was made, the time of a folder only it
  // holds; the views a session binds share it.
  private state: { writers: KeyLock; made: Made; landings: LandingMemory | null } = {
    writers: new KeyLock(),
    made: new Made(),
    landings: null,
  }
  private static readonly stores = new WeakMap<BaseVFS, number>()
  private static storeCount = 0
  readonly reconciler: Reconciler

  constructor(
    namespace: Namespace,
    cache: FileCacheMixin & BaseVFS,
    policies?: Policies,
    drift?: DriftQueue,
    admitWrite?: AdmitWrite,
    decisions?: Decisions,
  ) {
    this.namespace = namespace
    this.cache = cache
    this.policies = policies ?? new Policies()
    this.drift = drift ?? null
    this.admitWrite = admitWrite ?? null
    this.decisions = decisions ?? null
    this.reconciler = new Reconciler(cache, namespace)
  }

  /**
   * Where landings under way are recorded, so a restart after a crash
   * finishes the ones it cut off; null records none. Mirrors Python's
   * `set_landings`.
   */
  setLandings(memory: LandingMemory | null): void {
    this.state.landings = memory
  }

  forSession(session: SessionAccess | null): Dispatcher {
    const bound = new Dispatcher(
      this.namespace,
      this.cache,
      this.policies,
      this.drift ?? undefined,
      this.admitWrite ?? undefined,
      this.decisions ?? undefined,
    )
    bound.access = sessionAccess(session)
    bound.caller = this.caller
    bound.state = this.state
    return bound
  }

  /**
   * This dispatcher run as `caller`: its checks read that caller's
   * session, line, dry run and call, not the async context's. A session
   * a `forSession` view already bound stays its own. Mirrors Python's
   * `caller` keyword on Dispatcher.dispatch.
   */
  private forCaller(caller: Caller): Dispatcher {
    const bound = new Dispatcher(
      this.namespace,
      this.cache,
      this.policies,
      this.drift ?? undefined,
      this.admitWrite ?? undefined,
      this.decisions ?? undefined,
    )
    // Without task isolation a caller read off the async context may be
    // another task's, so its session counts only where tasks are isolated;
    // elsewhere the checks keep folding every live session, and what runs
    // below is told the streams the caller has open.
    bound.access = asyncContextIsolatesTasks
      ? (this.access ?? (caller.session === null ? undefined : sessionAccess(caller.session)))
      : this.access && accessBy(this.access, caller)
    bound.caller = caller
    bound.state = this.state
    return bound
  }

  private sessionId(): string {
    return this.access?.sessionId ?? sessionId()
  }

  /** The dry run the op is part of: the caller's, else the async context's. */
  private explaining(): VfsExplanation[] | DryRun | null {
    return this.caller === null ? explaining() : this.caller.explaining
  }

  /**
   * The namespace's own answer for a path no backend serves.
   *
   * Child mounts and symlinks are structure the dispatcher owns, so a
   * directory that exists only because a mount or link sits below it
   * still lists and stats. Null for any other op, or when the
   * namespace knows nothing at `virtual`.
   */
  private namespaceResult(name: string, virtual: string): string[] | FileStat | null {
    const vis = sessionVisibility(this.access)
    if (name === 'readdir') {
      return namespaceListing(vis, this.namespace.mountPrefixes(), this.namespace, virtual)
    }
    if (name === 'stat') {
      const made = this.namespace.namespaceStat(virtual, vis)
      if (made === null) return null
      const [named, nlink] = made
      return new FileStat({
        name: named,
        type: FileType.DIRECTORY,
        modified: this.state.made.iso(),
        nlink,
      })
    }
    return null
  }

  dispatch: CallerDispatchFn = async (name, path, args, kwargs, report, caller) => {
    try {
      const held = whilePaused(caller ?? this.caller ?? undefined)
      if (held !== null) await held
      const making = caller ?? this.caller ?? currentCaller()
      if (OPENING_OPS.has(name) && DESCRIPTOR_ROOTS.some((root) => path.virtual.startsWith(root)))
        path = openedPath(path, making, this.access?.sessionId)
      const written = writtenFiles(making)
      if (written.length > 0) await this.handOver(making, written, name, path, args, kwargs)
      if (caller !== undefined && caller !== this.caller) {
        const view = this.forCaller(caller)
        const run = (): ReturnType<DispatchFn> => view.dispatch(name, path, args, kwargs, report)
        // What runs below the dispatcher (a policy, a backend's record)
        // reads the caller the dispatcher judges by, all but its rule gate:
        // a policy's own read below is no call of the command's. Without
        // task isolation that binding would reach other tasks' ops, so there
        // only the dispatcher's own checks read it.
        return await (asyncContextIsolatesTasks
          ? bindCaller({ ...caller, ruleGate: null }, run)
          : run())
      }
      // Only forSession and forCaller know the owner. An unbound browser
      // call must keep the conservative live-session checks rather than
      // borrow the newest binding, which can belong to a wider concurrent
      // session.
      // Under the workspace's max_memory, network and system clock, which
      // FUSE and ws.vfs calls reach only here.
      const run = (): ReturnType<DispatchFn> =>
        runWithEgress(
          this.namespace.network,
          this.policies,
          () =>
            runWithMemory(
              this.namespace.memory,
              () =>
                runWithSystemClock(this.namespace.systemClock, async () => {
                  if (name === 'read' && kwargs) validateReadWindow(path, kwargs)
                  const [result, io] = await (name === 'read' &&
                  kwargs?.warm !== true &&
                  kwargs?.admit_only !== true &&
                  !('retained' in (kwargs ?? {}))
                    ? this.readRefusingDirs(path, args, kwargs, report)
                    : this.dispatchAdmitted(name, path, args, kwargs, report))
                  return [
                    result !== null && typeof result === 'object' && Symbol.asyncIterator in result
                      ? withMemory(
                          result as AsyncIterable<Uint8Array>,
                          this.namespace.memory,
                          this.namespace.bodyLimit,
                        )
                      : result,
                    io,
                  ]
                }),
              this.namespace.bodyLimit,
            ),
          this.access?.sessionId ?? this.caller?.session?.sessionId ?? null,
          true,
        )
      const dst = args?.[0] instanceof PathSpec ? args[0] : null
      const reading = UNLINKING_OPS.has(name) ? opened(making) : []
      const moved =
        (written.length > 0 || reading.length > 0) && UNLINKING_OPS.has(name)
          ? ([this.spelled(path, false), dst === null ? null : this.spelled(dst, false)] as const)
          : null
      const taken = moved === null ? [] : await losingName(reading, ...moved)
      const answer =
        this.admitWrite === null || !POLICY_WRITE_OPS.has(name)
          ? await run()
          : await this.admitWrite(run)
      if (moved !== null) {
        this.carry(written, ...moved)
        carryOpened(reading, taken, ...moved)
      }
      return answer
    } catch (error) {
      if (error instanceof ResponseTooLargeError) {
        Object.assign(error, { virtualPath: path.virtual })
      }
      throw error
    } finally {
      if (POLICY_WRITE_OPS.has(name)) {
        const changes = this.namespace.registry.changes
        const changed = COPY_OPS.has(name) ? [] : [path]
        if (args?.[0] instanceof PathSpec) changed.push(args[0])
        for (const spec of changed) {
          changes.note(spec.virtual)
          changes.note(this.spelled(spec))
        }
      }
      const data = args?.[0] ?? kwargs?.data
      if (
        (name === 'write' || name === 'append' || name === 'pwrite') &&
        data !== null &&
        typeof data === 'object' &&
        Symbol.asyncIterator in data
      ) {
        await closeQuietly(data as ByteSource)
      }
    }
  }

  /**
   * Have a redirect, or a shell its `exec` moved, that writes a file this op
   * reaches, by any spelling or, for a rename or removal, through a directory
   * above it, commit what its command wrote so far, so the op finds what a
   * descriptor's writes would have left there (`{ seq 3; wc -l < f; } > f`).
   * `written` is the caller's written files.
   */
  private async handOver(
    caller: Caller,
    written: readonly FileDescription[],
    name: string,
    path: PathSpec,
    args: readonly unknown[] | undefined,
    kwargs: Record<string, unknown> | undefined,
  ): Promise<void> {
    const reached = new Set(
      [path, ...(args ?? []), ...Object.values(kwargs ?? {})]
        .filter((p): p is PathSpec => p instanceof PathSpec)
        .map((p) => this.spelled(p)),
    )
    for (const file of written) {
      const target = this.followed(file.where.virtual)
      if (reached.has(target) || (UNLINKING_OPS.has(name) && ownerPrefix(reached, target) !== null))
        for (const files of caller.streamed) await files.hold(file)
    }
  }

  /**
   * Move each written description along a rename of its file or a directory
   * above it; lose it to a removal of either or to a file renamed over it, as
   * a descriptor keeps writing an unlinked file. The op's names are walked
   * before it runs, as the kernel walks them, a final link itself: a rename
   * can change the links that spelled them.
   * shortcut: only the line's own ops are seen, so a change from another
   * session or through FUSE leaves the old name bound; carry a backend's file
   * identity once every VFS reports one.
   */
  private carry(written: readonly FileDescription[], src: string, to: string | null): void {
    for (const file of written) {
      const at = file.where.virtual
      if (ownerPrefix([src], at) !== null) {
        if (to === null) file.lost = true
        else file.landed = PathSpec.fromStrPath(to + at.slice(src.length))
      } else if (to !== null && ownerPrefix([to], at) !== null) {
        file.lost = true
      }
    }
  }

  /**
   * Where a path leads walked as typed, links before `..`, its final link
   * followed only when `last`; a loop of links leaves it as typed.
   */
  private spelled(path: PathSpec, last = true): string {
    const spelled = walkSpelling(path, (p) => this.namespace.follow(p))
    let walked = spelled
    try {
      walked = last ? this.namespace.follow(spelled) : this.namespace.followParent(spelled)
    } catch (error) {
      if (!(error instanceof CycleError)) throw error
    }
    return posixNormpath(walked)
  }

  private followed(virtual: string): string {
    try {
      return this.namespace.follow(virtual)
    } catch (error) {
      if (error instanceof CycleError) return virtual
      throw error
    }
  }

  /** The observation owner known before this call can suspend. */
  private readCaller(): Caller | undefined {
    const caller = this.caller ?? currentCaller()
    if (
      this.caller === null &&
      !asyncContextIsolatesTasks &&
      liveCallers().some(
        (held) =>
          (held.session !== null || held.write?.context != null) &&
          (held.session?.versions ?? null) !== (caller.session?.versions ?? null),
      )
    )
      return undefined
    return caller
  }

  private dispatchAdmitted: DispatchFn = async (name, path, args, kwargs, report) => {
    const egressOwner = liveEgress().at(-1) ?? null
    const caller = this.readCaller()
    // The caller's own mark on the op (a profile policy's bridge stamps
    // its ops), lifted before any gate fires so each one is told whose op
    // it judges, and never forwarded to a backend.
    const stamp = kwargs?.issuer
    const issuer = typeof stamp === 'symbol' ? stamp : undefined
    if (issuer !== undefined) {
      kwargs = { ...kwargs }
      delete kwargs.issuer
    }
    // The dispatcher's own keywords: a read answered as it is pulled, a read of
    // what the backend holds now, past the file cache, a read of what the file
    // cache alone holds, and a stat of what the backend holds now, past the
    // mount's index.
    const admitOnly = (name === 'write' || name === 'stat') && kwargs?.admit_only === true
    if (admitOnly) {
      kwargs = { ...kwargs }
      delete kwargs.admit_only
    }
    const seat = (kwargs?.batch ?? null) as WriteSeat | null
    if (kwargs !== undefined && 'batch' in kwargs) {
      kwargs = { ...kwargs }
      delete kwargs.batch
    }
    const retained = kwargs?.retained
    if (
      'retained' in (kwargs ?? {}) &&
      !(
        (name === 'read' && retained instanceof Uint8Array) ||
        (name === 'stat' && retained instanceof FileStat)
      )
    ) {
      throw new TypeError('retained is only valid for read bytes or a stat row')
    }
    if (retained !== undefined) {
      kwargs = { ...kwargs }
      delete kwargs.retained
    }
    const {
      stream,
      consume_all: consumeAll,
      check_remaining: checkRemaining,
      direct,
      warm,
      fresh,
      reuse_probe: reuseProbe,
      reuse_listing: reuseListing,
      ...own
    } = (kwargs ?? {}) as {
      stream?: unknown
      consume_all?: unknown
      check_remaining?: (remaining: number) => void
      direct?: unknown
      warm?: unknown
      fresh?: unknown
      reuse_probe?: unknown
      reuse_listing?: unknown
    }
    if (name === 'read' && (stream !== undefined || direct !== undefined || warm !== undefined))
      kwargs = own
    if (
      name === 'stat' &&
      (fresh !== undefined || reuseProbe !== undefined || reuseListing !== undefined)
    )
      kwargs = own
    if (name === 'read_many') {
      const { paths, first_lines, last_lines } = (kwargs ?? {}) as {
        paths?: PathSpec[]
        first_lines?: number
        last_lines?: number
      }
      const offered = await this.readMany(
        [path, ...(paths ?? [])],
        issuer,
        caller,
        {
          ...(first_lines === undefined ? {} : { firstLines: first_lines }),
          ...(last_lines === undefined ? {} : { lastLines: last_lines }),
        },
        requestedMetadata(kwargs as OpKwargs | undefined, path),
      )
      return [offered, new IOResult()]
    }
    if (name === 'batch_read') {
      const { paths, stats, hold } = (kwargs ?? {}) as {
        paths?: PathSpec[]
        stats?: Map<string, FileStat>
        hold?: boolean
      }
      const batch = await this.batchRead(
        [path, ...(paths ?? [])],
        issuer,
        caller,
        stats ?? new Map(),
        hold ?? true,
      )
      return [batch, new IOResult()]
    }
    const prune = name === 'files_containing' && kwargs?.prune === true
    const grouped = name === 'search_files'
    const searchPrune = grouped && kwargs?.prune === true
    // A policy installed during admission or mount setup must also
    // invalidate permission to skip omitted files.
    const searchPolicyGeneration = grouped ? this.policies.generation : null
    if (prune || (grouped && kwargs !== undefined && 'prune' in kwargs)) {
      kwargs = { ...kwargs }
      delete kwargs.prune
    }
    const { scopes, ...searched } = (kwargs ?? {}) as { scopes?: PathSpec[] }
    if (name === 'search' && scopes !== undefined) {
      kwargs = searched
      if (scopes.length > 0) {
        const hits = await this.searchTogether(
          [path, ...scopes],
          args,
          searched,
          report,
          issuer,
          caller,
        )
        return [hits, new IOResult()]
      }
    }
    await this.prepare()
    // With no walk guard on any mount, no path reaches one to ask.
    if (
      name === 'before_full_walk' &&
      !this.namespace.mountPrefixes().some((p) => {
        const mount = this.namespace.mountFor(p)
        return guardsWalks(mount.vfs, this.walkBoundOf(mount))
      })
    ) {
      return [null, new IOResult()]
    }
    // The command's gate judges its own calls; a metadata call passes, as
    // its guards let stat pass, unless it only asks admission, and a walk
    // guard reads nothing: the rule judges each read it guards. A warm read
    // is judged in the cache stage, held or not: its answer stands in for the
    // read (a search's ruled-out file is read as empty), so it meets the rule
    // the read would.
    const isWarm = name === 'read' && warm === true
    const gate =
      (METADATA_OPS.has(name) && !admitOnly) || name === 'before_full_walk' || isWarm
        ? null
        : (this.caller?.ruleGate ?? null)
    // An unbound browser call merges overlapping sessions into a fresh
    // visibility object. Track its contributors before the path walk awaits.
    const levelSessions =
      name === 'read_tree' && kwargs?.level === true && this.access === undefined
        ? liveSessions().map((session) => [session, session.visibility] as const)
        : null
    const call = await this.walk(
      name,
      path,
      args,
      kwargs,
      gate,
      report,
      issuer,
      caller,
      name === 'stat' && fresh === true,
    )
    call.egress = egressOwner
    call.stream = name === 'read' && stream === true
    call.consumeAll = call.stream && consumeAll === true
    if (call.stream && typeof checkRemaining === 'function') call.checkRemaining = checkRemaining
    call.direct = name === 'read' && direct === true
    call.warm = isWarm
    call.fresh = name === 'stat' && fresh === true
    call.reuseProbe = call.fresh && reuseProbe === true
    call.reuseListing = call.fresh && reuseListing === true
    call.seat = name === 'write' ? seat : null
    await this.refuseRename(call)
    if (report) report.path = call.path.virtual
    if (retained !== undefined) {
      return [await this.judgeHeld(call, retained as Uint8Array | FileStat), new IOResult()]
    }
    if (admitOnly) {
      this.follow(call)
      if (name === 'stat') {
        const serving = this.namespace.tryMountFor(call.path.virtual)
        if (report && serving !== null) {
          report.store = `${String(this.storeId(serving.vfs))}:${mountKey(call.path.virtual, rstripSlash(serving.prefix))}`
        }
        memoryAnswered(report)
        return [null, new IOResult()]
      }
      const owner = this.namespace.tryMountFor(call.path.virtual)
      if (owner === null) throw enoent(call.path)
      const writeCall = CALLS.get('write')
      if (writeCall === undefined) throw new Error('missing write call definition')
      await this.admit(call, this.boundary(owner), writeCall)
      memoryAnswered(report)
      return [null, new IOResult()]
    }
    if (this.tableAnswers(name, call.path.virtual, call.kwargs)) {
      return [
        this.onDevice(
          name,
          call.path.virtual,
          await this.tableCall(name, call.path, call.args ?? [], call.kwargs ?? {}, report, issuer),
        ),
        new IOResult(),
      ]
    }
    this.follow(call)
    if (report) report.path = call.path.virtual
    await this.walkOperands(call)
    if (XATTR_OPS.has(name)) {
      return [
        await this.answerXattr(name, call.path, call.kwargs ?? {}, report, issuer),
        new IOResult(),
      ]
    }
    if (name === 'statfs') return [await this.statfs(call.path, issuer), new IOResult()]
    const owner = this.namespace.tryMountFor(call.path.virtual)
    if (name === 'rmdir' && owner !== null && owner.prefix === normDir(call.path.virtual)) {
      throw ebusy(call.path)
    }
    // A cross-mount search cannot check a current index miss against per-file pins.
    if (name === 'files_containing' && !caller?.mount && owner?.revisions.size)
      return [null, new IOResult()]
    if (
      grouped &&
      (owner === null ||
        owner.retiring ||
        caller === undefined ||
        !owner.vfs.supports(name) ||
        keepsVersions(owner.write) ||
        this.explaining() !== null)
    )
      return [null, new IOResult()]
    // A pruned walk cannot stop at an omitted entry to check its access,
    // consult a cached or pinned body, or cross into another filesystem.
    if (
      prune &&
      (!owner?.vfs.searchCoversTree ||
        owner.cachesReads ||
        owner.vfs.searchable !== null ||
        owner.revisions.size > 0 ||
        this.namespace.registry.descendantMounts(call.path.virtual).length > 0 ||
        hiddenUnder(call.vis, call.path.virtual) ||
        this.caller?.ruleGate?.scopes(call.path.virtual))
    )
      return [null, new IOResult()]
    // A mount with no walk guard has nothing to refuse, so a command asks
    // every mount it walks and only a guard costs a call.
    if (
      name === 'before_full_walk' &&
      (owner === null || !guardsWalks(owner.vfs, this.walkBoundOf(owner)))
    ) {
      return [null, new IOResult()]
    }
    // The cache stage answers first where the file cache decides: a call
    // standing in for a read gives way to the read for a file it holds,
    // which is judged, and a warm read answers whether it holds one, judged
    // as the read it stands in for. A content shortcut also gives way when a
    // postVfs policy would judge its answer: a count or a checksum carries
    // none of the bytes it would judge. Line queries see current content.
    // Version-aware checksums and follow streams receive the revision through their mount.
    if (
      (READ_SHORTCUT_OPS.has(name) &&
        ((name !== 'checksum' && name !== 'follow' && owner?.revisions.has(call.path.virtual)) ||
          (await this.policies.wantsFor('postVfs', this.sessionId())))) ||
      (READ_STAND_IN_OPS.has(name) && (await this.held(call, owner)))
    ) {
      memoryAnswered(report)
      return [null, new IOResult()]
    }
    if (call.warm) {
      const held = await this.held(call, owner)
      const ruleGate = this.caller?.ruleGate ?? null
      if (ruleGate !== null) judge(ruleGate, call.typed, call.walked, call.path)
      memoryAnswered(report)
      return [held ? true : null, new IOResult()]
    }
    // mkdir(2) looks its name up first, so on a read-only region that lookup
    // answers for the mode, after every other policy has spoken. A dry run
    // never looks, so it explains the mode's refusal.
    const looksUp =
      owner !== null &&
      name === 'mkdir' &&
      this.explaining() === null &&
      effectivePathMode(call.path.virtual, owner.prefix, owner.mode, this.access) === MountMode.READ
    const boundary = looksUp
      ? new Boundary(
          this.policies,
          owner.prefix,
          undefined,
          this.sessionId(),
          this.decisions,
          this.access,
          this.caller ?? undefined,
          owner.vfs.callMachine() ?? undefined,
        )
      : this.boundary(owner)
    const levelState =
      name === 'read_tree' && kwargs?.level === true && owner !== null && owner.index.ttl <= 0
        ? {
            policies: this.policies.generation,
            mounts: this.namespace.registry.version,
            count: this.namespace.registry.changes.count,
            links: this.namespace.symlinkTargets(),
            version: owner.vfs.listingStatVersion(),
          }
        : undefined
    if (owner !== null) {
      const across = this.copyTarget(call, owner)
      if (across === null) await this.refuseCrossMount(call, owner)
      if (await this.declines(call)) {
        if (across !== null) throw exdev(call.path)
        if (name === 'search' || name === 'files_containing' || grouped)
          return [null, new IOResult()]
        throw walkDeclined(owner.vfs.name, name, call.path)
      }
      const mark = declared(owner.vfs.constructor, name) ?? CALLS.get(name) ?? null
      if (mark === null) throw enotsup(owner.vfs.name, name, call.path)
      // A content shortcut stands in for a read and is admitted as one, as a
      // warm read is, so a policy that judges reads judges it; the backend
      // still answers the shortcut.
      const admitted = READ_SHORTCUT_OPS.has(name)
        ? (declared(owner.vfs.constructor, 'read') ?? CALLS.get('read') ?? mark)
        : mark
      await this.admit(call, boundary, admitted)
      if (name === 'read' && call.kwargs) owner.refuseKeywords(name, call.kwargs)
      if (looksUp) {
        await mkdirOnReadOnly(
          dispatchStat(this.dispatch),
          owner.prefix,
          owner.mode,
          call.path,
          call.kwargs?.parents === true,
          this.access,
        )
        await boundary.complete(mark, call.path, call.write, null, call.issuer)
        return [null, new IOResult()]
      }
      if (across !== null) {
        await this.copyAcross(call, owner, across)
        await boundary.complete(mark, call.path, call.write, null, call.issuer)
        return [null, new IOResult()]
      }
    }
    let resolved: [BaseVFS, PathSpec, MountMode]
    try {
      resolved = await this.namespace.resolve(call.path.virtual, false)
    } catch (err) {
      return [
        this.onDevice(name, call.path.virtual, await this.answerUnmounted(call, err)),
        new IOResult(),
      ]
    }
    const [vfs, resolvedScope, mode] = resolved
    // resolve() above already threw for a path outside every mount, so
    // this lookup cannot miss.
    const mount = this.namespace.mountFor(call.path.virtual)
    const scope = (name === 'readdir' ? globScope(call.path, mount.prefix) : null) ?? resolvedScope
    if (mount !== owner) throw ebusy(call.path.virtual)
    if (
      name === 'rmdir' &&
      this.namespace
        .linkStatsBelow(call.path.virtual)
        .some(([link]) => sees(call.vis, this.namespace, link))
    ) {
      throw enotempty(call.path.virtual)
    }
    const mark = declared(vfs.constructor, name) ?? CALLS.get(name) ?? null
    if (mark === null) throw enotsup(vfs.name, name, call.path)
    await mount.ensureReady()
    if (
      mount.write === WritePolicy.CONDITIONAL &&
      (DISPATCH_READ_OPS.has(name) || READ_SHORTCUT_OPS.has(name)) &&
      call.caller === undefined
    )
      throw enotsup('workspace', 'conditional read (overlapping sessions)', call.path)
    for (const named of [call.path, call.dst]) {
      if (named !== null && !mount.spells(named.virtual))
        await this.refuseUnspelled(call, mount, named)
    }
    const held = call.caller?.stage ?? null
    const stage = mount.write === WritePolicy.STAGED && held?.open === true ? held : null
    if (stage !== null) {
      const answered = await this.staged(call, mount, stage, boundary, mark)
      if (answered !== UNHELD) return [answered, new IOResult()]
    }
    const cached = await this.serveCached(call, mount, boundary, mark)
    if (cached !== null) return [seenHeld(stage, call, unfollowed(call, cached)), new IOResult()]
    if (searchPolicyGeneration !== null)
      return [
        await this.fileBatch(call, mount, searchPrune, searchPolicyGeneration, () =>
          this.perform(name, call, mount, vfs, scope, mode, boundary, mark),
        ),
        new IOResult(),
      ]
    let result = await this.perform(name, call, mount, vfs, scope, mode, boundary, mark)
    if (levelState !== undefined && result != null) {
      // Recheck the listed directory before each use. A link above
      // it can redirect the walk without touching the old target.
      const listed = [call.path.virtual]
      const vis = call.vis
      const session = this.sessionId()
      const codedOnly = call.ruleGate !== null
      const allowsReuse = async () =>
        !(await this.policies.wantsFor('preVfs', session, codedOnly)) &&
        !(await this.policies.wantsFor('postVfs', session))
      // Check identities synchronously on the caller's final turn. A session
      // or policy can change after the async check resolves.
      const current = () => {
        if (
          this.policies.generation !== levelState.policies ||
          this.namespace.registry.version !== levelState.mounts ||
          this.namespace.symlinkTargets() !== levelState.links ||
          levelState.version === null ||
          vfs.listingStatVersion() !== levelState.version ||
          this.namespace.registry.changes.reachedSince(levelState.count, listed)
        )
          return false
        if (levelSessions === null) return this.access?.visibility === vis
        const live = liveSessions()
        return (
          live.length === levelSessions.length &&
          levelSessions.every(([owner, view], i) => live[i] === owner && owner.visibility === view)
        )
      }
      if (!(await allowsReuse()) || !current()) return [null, new IOResult()]
      if (Array.isArray(result)) {
        const names = result.map((entry: string) => entry.slice(entry.lastIndexOf('/') + 1))
        result = new WalkRows(new Map(), allowsReuse, current, names)
      } else if (result instanceof Map) {
        result = new WalkRows(result as Map<string, FileStat>, allowsReuse, current)
      }
    }
    if (prune && result === null) throw walkDeclined(vfs.name, name, call.path)
    return [seenHeld(stage, call, unfollowed(call, result)), new IOResult()]
  }

  /** Admit explicit reads before any grouped request to the mount. */
  private async readMany(
    paths: readonly PathSpec[],
    issuer: symbol | undefined,
    caller: Caller | undefined,
    options: { firstLines?: number; lastLines?: number },
    metadataFields: MetadataFields,
  ): Promise<FileBatch | SearchCursor | null> {
    const generation = this.policies.generation
    const first = paths[0]
    if (
      first === undefined ||
      caller === undefined ||
      this.explaining() !== null ||
      (await this.policies.wantsFor('preVfs', this.sessionId())) ||
      (await this.policies.wantsFor('postVfs', this.sessionId()))
    )
      return null
    await this.prepare()
    const mount = this.namespace.tryMountFor(first.virtual)
    if (
      mount === null ||
      mount.retiring ||
      !mount.vfs.supports('readMany') ||
      (options.firstLines === 0 && !mount.vfs.batchesStats()) ||
      (options.firstLines === undefined &&
        options.lastLines === undefined &&
        mount.vfs.windowedBatchesOnly()) ||
      !(
        mount.vfs.supports('read') ||
        (options.firstLines === 0 &&
          mount.vfs.supportsMetadataProjection() &&
          mount.vfs.supports('stat'))
      ) ||
      mount.cachesReads ||
      keepsVersions(mount.write) ||
      mount.read.policy === ReadPolicy.FRESH
    )
      return null
    await mount.ensureReady()
    const project =
      options.firstLines === 0 &&
      metadataFields !== MetadataFields.ALL &&
      mount.index.ttl === 0 &&
      mount.revisions.size === 0 &&
      mount.vfs.supportsMetadataProjection()
    const mark = declared(mount.vfs.constructor, 'read') ?? CALLS.get('read')
    if (mark === undefined) throw new Error('missing read call definition')
    const admitted = new Map<string, Call>()
    for (const path of paths) {
      if (admitted.has(path.virtual)) continue
      const call = await this.batchReadCall(path, mount, caller, issuer, mark)
      if (call !== null) admitted.set(path.virtual, call)
    }
    const call = admitted.values().next().value
    const names = [...admitted.keys()]
    if (
      call === undefined ||
      this.policies.generation !== generation ||
      names.some(
        (name) =>
          mount.retiring ||
          this.namespace.tryMountFor(name) !== mount ||
          !this.batchReadable(name, mount, caller),
      )
    )
      return null
    try {
      return await this.fileBatch(
        call,
        mount,
        false,
        generation,
        () =>
          mount.readMany(
            names,
            READ_AHEAD_BYTES,
            project ? { ...options, metadataFields } : options,
            true,
          ),
        true,
      )
    } catch (err) {
      if (!isFsError(err) && !(err instanceof MemoryExhausted)) throw err
      logger.debug?.('read-ahead on ' + mount.prefix + ' dropped', err)
      return null
    }
  }

  /**
   * The read of `path` a grouped request to `mount` may fetch bytes for,
   * walked and admitted now, or null to leave the path to its own read.
   */
  private async batchReadCall(
    path: PathSpec,
    mount: MountEntry,
    caller: Caller,
    issuer: symbol | undefined,
    mark: VfsCall,
  ): Promise<Call | null> {
    const { virtual } = path
    const gate = caller.ruleGate
    if (
      virtual.endsWith('/') ||
      path.rawPath.endsWith('/') ||
      path.walkError !== null ||
      path.dotted !== null ||
      !path.resolved ||
      this.namespace.tryMountFor(virtual) !== mount ||
      this.tableAnswers('read', virtual, {}) ||
      gate?.scopes(virtual) === true ||
      !this.batchReadable(virtual, mount, caller)
    )
      return null
    try {
      const call = await this.walk(
        'read',
        path,
        [],
        { filetype: null },
        gate,
        undefined,
        issuer,
        caller,
      )
      this.follow(call)
      if (call.path.virtual !== virtual || this.rendersRead(call, mount)) return null
      await this.refuseCrossMount(call, mount)
      await this.admit(call, this.boundary(mount), mark)
      return call
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.('read-ahead passes over ' + virtual, err)
      return null
    }
  }

  /** Whether the mount's stored bytes can answer this path now. */
  private batchReadable(virtual: string, mount: MountEntry, caller: Caller): boolean {
    const key = mountKey(virtual, rstripSlash(mount.prefix))
    const stage = caller.stage
    return (
      sees(sessionVisibility(this.access), this.namespace, virtual) &&
      this.storedBatchPath(virtual) &&
      !mount.revisions.has(virtual) &&
      revisionFor(virtual) === null &&
      !mount.holdsLivePipe(virtual, this.access) &&
      !this.state.writers.held(`${String(this.storeId(mount.vfs))}:${key}`) &&
      !this.batchRedirected(virtual, caller) &&
      (stage?.open !== true || stage.under(virtual).length === 0)
    )
  }

  /** Whether a stored-key miss would be the namespace's answer too. */
  private canConfirmMissing(call: Call, mount: MountEntry): boolean {
    const path = call.typed
    const virtual = call.path.virtual
    const caller = currentCaller()
    const owner = `${String(this.storeId(mount.vfs))}:`
    const key = '/' + mountKey(virtual, rstripSlash(mount.prefix))
    const overlaps = (held: string): boolean => {
      if (!held.startsWith(owner)) return false
      const other = '/' + held.slice(owner.length)
      return underPath(key, other) || underPath(other, key)
    }
    return (
      virtual === path.virtual &&
      !path.rawPath.endsWith('/') &&
      path.walkError === null &&
      path.dotted === null &&
      path.resolved &&
      normDir(virtual) !== mount.prefix &&
      !mount.retiring &&
      this.namespace.tryMountFor(virtual) === mount &&
      caller.session === (call.caller ?? caller).session &&
      sessionVisibility(this.access) === call.vis &&
      this.namespace.namespaceStat(virtual, call.vis) === null &&
      this.batchReadable(virtual, mount, caller) &&
      !this.state.writers.anyHeld(overlaps) &&
      !(call.name === 'read' && this.rendersRead(call, mount))
    )
  }

  /** Capture freshness before running a grouped search or read. */
  private async fileBatch(
    call: Call,
    mount: MountEntry,
    prune: boolean,
    policyGeneration: number,
    collect: () => Promise<unknown>,
    explicit = false,
  ): Promise<FileBatch | SearchCursor | null> {
    const prefix = rstripSlash(mount.prefix)
    const scope = explicit ? prefix || '/' : call.path.virtual
    // A versioned driver may be changed outside workspace operations.
    const version = explicit ? mount.vfs.listingStatVersion() : null
    const changes = this.namespace.registry.changes
    const searcher = (call.caller ?? currentCaller()).session
    const covering = (): boolean =>
      prune &&
      mount.vfs.searchCoversTree &&
      mount.vfs.searchable === null &&
      !mount.cachesReads &&
      mount.revisions.size === 0 &&
      (currentCaller().revisions?.map?.size ?? 0) === 0 &&
      !mount.holdsLivePipe(scope, this.access) &&
      call.typed.virtual === scope &&
      this.namespace.registry.descendantMounts(scope).length === 0 &&
      this.namespace.linkStatsBelow(scope).length === 0 &&
      !hiddenUnder(call.vis, scope) &&
      !this.batchRedirected(scope, currentCaller())

    const collector = call.kwargs?.search_budget
    if (collector instanceof BatchCollector && !covering()) collector.pageFiles = null
    const ask = async (): Promise<
      [SearchAnswer, (FileEntry | MissingPathError)[] | SearchCursor | null]
    > => {
      const answer: SearchAnswer = {
        call,
        mount,
        explicit,
        scope,
        prefix,
        version,
        links: this.namespace.symlinkTargets(),
        count: changes.count,
        searcher,
        covering,
        policyGeneration,
        letGo: () => {
          if (collector instanceof BatchCollector) collector.letGo()
        },
      }
      const result = await collect()
      if (result === null || Array.isArray(result))
        return [answer, result as (FileEntry | MissingPathError)[] | null]
      const pages = (result as AsyncIterable<SearchPage>)[Symbol.asyncIterator]()
      const cursor = new SearchCursor(pages, (rows, after) => this.heldBatch(answer, rows, after))
      await cursor.turn()
      return [answer, cursor]
    }
    let [answer, result] = await ask()
    // A change below the scope leaves a paged answer, a snapshot, what it was.
    // One at the scope or above it, a cache drop, leaves nothing the answer
    // holds fit to read.
    if (
      result !== null &&
      !explicit &&
      changes.reachedSince(answer.count, [scope], result instanceof SearchCursor) &&
      this.policies.generation === policyGeneration &&
      sessionVisibility(this.access) === call.vis &&
      !mount.retiring &&
      this.namespace.tryMountFor(scope) === mount &&
      !(await this.policies.wantsFor('preVfs', this.sessionId())) &&
      !(await this.policies.wantsFor('postVfs', this.sessionId()))
    ) {
      // The change landed while the mount searched, so the answer cannot stand
      // in for the walk. Ask once more, which costs one search where the walk
      // reads every file, as long as the search is still admitted as it was (no
      // policy, hide or mount changed since) and no file policy applies to the
      // session now, which a fresh search would have to answer to.
      if (result instanceof SearchCursor) await result.close()
      if (collector instanceof BatchCollector) collector.dropPage()
      ;[answer, result] = await ask()
    }
    if (result === null || result instanceof SearchCursor) return result
    if (this.namespace.tryMountFor(scope) !== mount) return null
    return this.heldBatch(answer, result)
  }

  /**
   * Hold the rows of one answer, or of one page of it, for the walk. `after`
   * is the rows before a page, which its rows must follow: a page has let
   * earlier files go unread, so a row that breaks the index's promise cannot
   * be repaired and fails the search.
   */
  private heldBatch(
    answer: SearchAnswer,
    result: readonly (FileEntry | MissingPathError)[],
    after?: PageOrder,
  ): FileBatch | null {
    const { call, mount, explicit, scope, prefix, version, links, count, searcher, covering } =
      answer
    const { policyGeneration } = answer
    const changes = this.namespace.registry.changes
    const held = new Map<string, FileEntry | MissingPathError | null>()
    // The host may have hidden more since the search began.
    const vis = sessionVisibility(this.access)
    let complete = true
    const scopeKey = stripSlash(scope.slice(prefix.length))
    if (after !== undefined && this.namespace.tryMountFor(scope) !== mount)
      throw new SearchIndexError(posixPhrase('ENOENT'))
    for (const entry of result) {
      const key = entry.path.vfsPath
      // A page may name the searched folder itself, which the walk is in already.
      if (after !== undefined && key === scopeKey) continue
      if (
        key.includes('\0') ||
        key.split('/').some((part) => part === '' || part === '.' || part === '..')
      ) {
        if (after !== undefined)
          throw new SearchIndexError(`search index named an invalid path: '${key}'`)
        complete = false
        continue
      }
      const virtual = prefix + '/' + key
      if (
        !underPath(virtual, scope) ||
        this.namespace.tryMountFor(virtual) !== mount ||
        !sees(vis, this.namespace, virtual) ||
        !this.storedBatchPath(virtual)
      )
        continue
      if (after !== undefined) after.follow(key)
      // A duplicate or inconsistently named hit is only a candidate.
      const consistent = entry.path.virtual === virtual || entry.path.virtual === '/' + key
      held.set(virtual, !held.has(virtual) && consistent ? entry : null)
    }

    let scopeCheckedAt = count
    let scopeClean = true
    const unchangedWithinScope = (virtual: string): boolean => {
      const currentCount = changes.count
      if (scopeClean && currentCount !== scopeCheckedAt) {
        scopeClean = !changes.reachedSince(scopeCheckedAt, [scope])
        scopeCheckedAt = currentCount
      }
      // The caller has confined the path to this scope. A dirty subtree
      // still permits individual files that no write reached.
      return scopeClean || (virtual !== scope && !changes.reachedSince(count, [virtual]))
    }

    const candidatesCurrent = (path?: PathSpec): boolean => {
      if (version !== null && mount.vfs.listingStatVersion() !== version) return false
      const virtual = path?.virtual ?? scope
      // Hits go through live admission. Omissions skip it.
      if (
        (path === undefined || !held.has(virtual)) &&
        (!mount.vfs.searchCoversTree || this.policies.generation !== policyGeneration)
      )
        return false
      const caller = currentCaller()
      const stage = caller.stage
      return (
        complete &&
        (!explicit || this.policies.generation === policyGeneration) &&
        caller.session === searcher &&
        sessionVisibility(this.access) === call.vis &&
        underPath(virtual, scope) &&
        this.namespace.tryMountFor(virtual) === mount &&
        !mount.retiring &&
        this.namespace.symlinkTargets() === links &&
        ((path === undefined && after !== undefined) || unchangedWithinScope(virtual)) &&
        (path === undefined
          ? stage?.open !== true || stage.under(virtual).length === 0
          : this.batchReadable(virtual, mount, caller))
      )
    }

    const canPrune = (): boolean => covering() && candidatesCurrent()

    // File hits a search named without their bytes, read together when the
    // command reaches the first of them: the hit it asks for, then the ones
    // after it in name order, the order a walk reads them in, as many as a
    // held read-ahead reads (READ_AHEAD_HELD files whose known sizes fit in
    // READ_AHEAD_BYTES) and the reader may still read (`ahead`, the files its
    // walk limit leaves). Each is admitted as its own read would be before
    // its bytes are fetched, and none is fetched while a file policy watches
    // reads; a hit left out is read on its own. The bytes of one such read
    // are held until served, and let go when the next one starts.
    const unread = new Set<string>()
    const tried = new Set<string>()
    if (
      !explicit &&
      mount.vfs.supports('readMany') &&
      !mount.vfs.windowedBatchesOnly() &&
      mount.vfs.supports('read') &&
      !mount.cachesReads &&
      !keepsVersions(mount.write) &&
      mount.read.policy !== ReadPolicy.FRESH
    ) {
      for (const [virtual, entry] of held) {
        if (
          entry !== null &&
          !(entry instanceof MissingPathError) &&
          entry.content === undefined &&
          entry.stat?.type !== FileType.DIRECTORY
        )
          unread.add(virtual)
      }
    }
    const readMark = declared(mount.vfs.constructor, 'read') ?? CALLS.get('read')
    // The hits in walk order (`walkOrder`: depth first, each folder's entries
    // by name), ordered once: each fetch looks on from its first hit, and back
    // from `earliest`, before which no hit is unread, so a fetch never sorts
    // what is left.
    const order = [...unread].sort(compareComponents)
    const position = new Map(order.map((name, at) => [name, at]))
    let earliest = 0
    const walkFrom = function* (first: string): Generator<string> {
      const at = position.get(first) ?? order.length
      yield first
      for (let later = at + 1; later < order.length; later++) yield order[later] ?? ''
      while (earliest < at && !unread.has(order[earliest] ?? '')) earliest += 1
      for (let before = earliest; before < at; before++) yield order[before] ?? ''
    }
    const fetched: string[] = []
    let fetching: Promise<void> = Promise.resolve()
    const knownSize = (virtual: string): number | null => {
      const entry = held.get(virtual)
      return entry == null || entry instanceof MissingPathError ? null : (entry.stat?.size ?? null)
    }
    const fetchingCaller = async (): Promise<Caller | null> => {
      const caller = this.readCaller()
      if (
        caller === undefined ||
        readMark === undefined ||
        this.explaining() !== null ||
        (await this.policies.wantsFor('preVfs', this.sessionId())) ||
        (await this.policies.wantsFor('postVfs', this.sessionId()))
      )
        return null
      return caller
    }
    const window = async (
      first: PathSpec,
      caller: Caller,
      mark: VfsCall,
      ahead: number | null,
      generation: number,
    ): Promise<string[]> => {
      const chosen: string[] = []
      let left = READ_AHEAD_BYTES
      const most = ahead === null ? READ_AHEAD_HELD : Math.min(READ_AHEAD_HELD, ahead + 1)
      for (const name of walkFrom(first.virtual)) {
        if (chosen.length === most) break
        if (name !== first.virtual && !unread.has(name)) continue
        const size = knownSize(name)
        if (size !== null && size > left) {
          if (size <= READ_AHEAD_BYTES) break
          unread.delete(name)
          continue
        }
        const path = name === first.virtual ? first : PathSpec.fromStrPath(name)
        if (
          !candidatesCurrent(path) ||
          (await this.batchReadCall(path, mount, caller, undefined, mark)) === null
        ) {
          unread.delete(name)
          continue
        }
        chosen.push(name)
        left -= size ?? 0
      }
      // The admissions above awaited: what they admitted holds only while no
      // policy landed and each hit is still current. The generation is
      // compared after the awaited check, so a policy added while it ran is
      // seen too.
      if ((await fetchingCaller()) === null || this.policies.generation !== generation) return []
      return chosen.filter((name) =>
        candidatesCurrent(name === first.virtual ? first : PathSpec.fromStrPath(name)),
      )
    }
    const fetch = async (first: PathSpec, ahead: number | null): Promise<void> => {
      for (const virtual of fetched) {
        const entry = held.get(virtual)
        if (entry != null && !(entry instanceof MissingPathError) && entry.content !== undefined) {
          held.set(virtual, withoutContent(entry))
          unread.add(virtual)
          earliest = Math.min(earliest, position.get(virtual) ?? earliest)
        }
      }
      fetched.length = 0
      const generation = this.policies.generation
      const caller = await fetchingCaller()
      if (caller === null || readMark === undefined) {
        unread.clear()
        return
      }
      unread.delete(first.virtual)
      const names = await window(first, caller, readMark, ahead, generation)
      // Awaiting the window yields, so the generation is compared once more
      // right before the mount is asked.
      if (names.length === 0 || this.policies.generation !== generation) return
      for (const name of names) tried.add(name)
      let rows: (FileEntry | MissingPathError)[] | null = null
      try {
        rows = await mount.readMany(names, READ_AHEAD_BYTES, {})
      } catch (err) {
        if (!isFsError(err) && !(err instanceof MemoryExhausted)) throw err
        logger.debug?.(`hits on ${scope} read one by one`, err)
      }
      let kept = 0
      for (const row of rows ?? []) {
        if (row instanceof MissingPathError || row.content === undefined) continue
        const entry = held.get(row.path.virtual)
        if (entry == null || entry instanceof MissingPathError || entry.content !== undefined)
          continue
        // The read's own row describes the bytes it answered, which may be
        // newer than the search's.
        const stat = row.stat ?? entry.stat
        held.set(row.path.virtual, {
          path: entry.path,
          ...(stat === undefined ? {} : { stat }),
          content: row.content,
        })
        unread.delete(row.path.virtual)
        fetched.push(row.path.virtual)
        kept += 1
      }
      if (kept === 0) unread.clear()
    }

    const read = async (
      path: PathSpec,
      ahead: number | null = null,
      take = false,
    ): Promise<Uint8Array | null> => {
      if (unread.has(path.virtual)) {
        const turn = fetching.then(() =>
          unread.has(path.virtual) ? fetch(path, ahead) : undefined,
        )
        fetching = turn.catch(() => undefined)
        await turn
      }
      const entry = held.get(path.virtual)
      if (entry == null || (!(entry instanceof MissingPathError) && entry.content === undefined))
        return null
      // Detach before yielding. Only this read can own the collector's copy.
      const move = take && !(entry instanceof MissingPathError)
      if (move) held.set(path.virtual, withoutContent(entry))
      const answer = await this.batchHit('read', path, entry, mount, candidatesCurrent, move)
      const at = fetched.indexOf(path.virtual)
      if (at >= 0 && !(entry instanceof MissingPathError)) {
        fetched.splice(at, 1)
        if (!move) held.set(path.virtual, withoutContent(entry))
      }
      return answer instanceof Uint8Array ? answer : null
    }

    const retainedRead = async (path: PathSpec): Promise<Uint8Array | null> => {
      const entry = held.get(path.virtual)
      if (entry == null || entry instanceof MissingPathError || entry.content === undefined)
        return null
      const extension = getExtension(path.virtual)
      const current = (check?: PathSpec): boolean =>
        !mount.renders(extension) && candidatesCurrent(check)
      const answer = await this.batchHit('read', path, entry, mount, current)
      return answer instanceof Uint8Array ? answer : null
    }

    const stat = async (path: PathSpec): Promise<FileStat | null> => {
      const entry = held.get(path.virtual)
      if (entry == null || (!(entry instanceof MissingPathError) && entry.stat === undefined))
        return null
      const answer = await this.batchHit('stat', path, entry, mount, candidatesCurrent)
      return answer instanceof FileStat ? answer : null
    }

    const leaves = (path: PathSpec): boolean => {
      const entry = held.get(path.virtual)
      if (entry instanceof MissingPathError) return false
      if (entry?.content !== undefined) return !candidatesCurrent(path)
      return !unread.has(path.virtual) && !tried.has(path.virtual)
    }

    if (explicit && held.size === 0) return null
    const paths = new Set<string>()
    for (const [virtual, entry] of held) {
      if (!(entry instanceof MissingPathError)) paths.add(virtual)
    }
    return new FileBatch(
      paths,
      candidatesCurrent,
      read,
      stat,
      retainedRead,
      canPrune,
      leaves,
      (path) => unread.has(path.virtual),
      answer.letGo,
    )
  }

  /** Whether a search hit names the backend path its read reaches. */
  private storedBatchPath(virtual: string): boolean {
    try {
      return this.namespace.follow(virtual) === virtual
    } catch (error) {
      if (!(error instanceof CycleError)) throw error
      logger.debug?.(`search candidate ${virtual} reaches a link loop: ${String(error)}`)
      return false
    }
  }

  /** Whether an output descriptor can replace a search answer. */
  private batchRedirected(virtual: string, caller: Caller): boolean {
    for (const file of writtenFiles(caller)) {
      if (underPath(this.followed(file.where.virtual), virtual)) return true
    }
    return caller.outputFile !== null && underPath(this.followed(caller.outputFile), virtual)
  }

  /** Use a retained value through the ordinary per-file boundary. */
  private async batchHit(
    name: 'read' | 'stat',
    path: PathSpec,
    entry: FileEntry | MissingPathError,
    mount: MountEntry,
    current: (path?: PathSpec) => boolean,
    move = false,
  ): Promise<unknown> {
    if (!current(path)) return null
    const caller = currentCaller()
    const paused = whilePaused(caller)
    if (paused !== null) await paused
    await this.prepare()
    const call = await this.walk(
      name,
      path,
      undefined,
      name === 'read' ? { filetype: null } : undefined,
      name === 'read' ? caller.ruleGate : null,
      undefined,
      undefined,
      this.readCaller(),
    )
    if (
      call.path.virtual !== path.virtual ||
      !current(path) ||
      (name === 'read' && !mount.vfs.supports('read')) ||
      (name === 'stat' &&
        ((mount.read.policy === ReadPolicy.FRESH && names(call, caller)) ||
          probed(call, mount) !== null))
    )
      return null

    if (entry instanceof MissingPathError) {
      const mark = declared(mount.vfs.constructor, name) ?? CALLS.get(name)
      if (mark === undefined || !mount.vfs.supports(name) || !this.canConfirmMissing(call, mount))
        return null
      await this.admit(call, this.boundary(mount), mark)
      const stillCurrent = (): boolean => current(path) && this.canConfirmMissing(call, mount)
      if (stillCurrent()) throw confirmMissing(path, stillCurrent)
      return null
    }

    const answer = name === 'stat' ? entry.stat : entry.content
    if (answer === undefined) return null

    const result = await this.judgeHeld(
      call,
      answer,
      (followed) => followed.virtual === path.virtual && current(path),
      async (held) => {
        if (held instanceof Uint8Array) {
          if (await this.held(call, mount)) return null
          return move ? held : held.slice()
        }
        const row = await this.statRow(call, mount, await sized(mount, call.path, held))
        return row instanceof FileStat ? row : null
      },
    )
    if (result === null || !current(path)) return null
    await mount.observeBatchHit(path)
    if (!current(path)) return null
    if (answer instanceof Uint8Array) {
      await setMountContext(() => {
        record(name, call.path.virtual, mount.vfs.name, answer.byteLength, startOp(), {
          fingerprint: entry.stat?.fingerprint ?? null,
          revision: entry.stat?.revision ?? null,
        })
        return Promise.resolve()
      }, mount.mountId)
    }
    return result
  }

  /** Make the call on the backend and settle what it changed. */
  private async perform(
    name: string,
    call: Call,
    mount: MountEntry,
    vfs: BaseVFS,
    scope: PathSpec,
    mode: MountMode,
    boundary: Boundary,
    mark: VfsCall,
  ): Promise<unknown> {
    const settles =
      (DISPATCH_WRITE_OPS.has(name) || (call.write && !POLICY_WRITE_OPS.has(name))) &&
      !SERIAL_WRITE_OPS.has(name)
    const made =
      name === 'mkdir' && call.kwargs?.parents === true
        ? await madeAbove(dispatchStat(this.dispatch), mount.prefix, call.path)
        : []
    const changes = this.namespace.registry.changes
    const absenceSnapshot =
      name === 'read' || name === 'stat'
        ? ([changes.count, this.policies.generation, this.namespace.symlinkTargets()] as const)
        : null
    if (
      call.reuseListing === true &&
      mount.cacheManager?.listedThisCommand(parent(call.path.virtual)) === true
    ) {
      call.fresh = false
    }
    // A read past the file cache, a poll and a stat that checks a listing want
    // what the service holds now, past what its client keeps too.
    const live = call.direct || name === 'follow' || (call.fresh && call.reuseProbe !== true)
    let ran: Awaited<ReturnType<typeof this.callBackend>>
    try {
      const [answer, records] = await commandRecords(async (mine) => {
        const run = () =>
          call.fresh
            ? this.freshCall(call, mount, vfs, scope, mode)
            : this.callBackend(call, mount, vfs, scope, mode)
        const result = live
          ? await bindCaller(
              {
                ...currentCaller(),
                listingRead: { direct: true, path: call.path.virtual, reused: false },
              },
              run,
            )
          : await run()
        return [result, mine] as const
      })
      ran = answer
      if (call.readRecords.length === 0) call.readRecords = records
    } catch (err) {
      if (isEnoent(err) && MISS_OPS.has(name))
        mount.cacheManager?.observeMiss(call.path, call.caller)
      if (settles) {
        await this.evictFailedWrite(
          name,
          call.path,
          call.dst,
          operands(name, call.args, call.kwargs),
          lostPaths(activeRecords()),
        )
      }
      try {
        await this.dateMade(made, true)
      } catch (cleanup) {
        logger.debug?.(`timing after a failed ${name}: ${String(cleanup)}`)
      }
      // An error from another copy of this package fails instanceof. A stat's
      // miss is final, as a lookup's ENOENT is: the store describes a
      // directory deeper keys imply. A read's needs a MissingPathError, since
      // a keyed store reads a directory as a missing key.
      const named = err instanceof Error && err.name === 'MissingPathError'
      const statMiss = name === 'stat' && (err as { code?: string } | null)?.code === 'ENOENT'
      if ((named || statMiss) && absenceSnapshot !== null) {
        const missing = named ? (err as MissingPathError) : null
        const [count, generation, links] = absenceSnapshot
        const virtual = call.path.virtual
        const current = (): boolean =>
          this.policies.generation === generation &&
          this.namespace.symlinkTargets() === links &&
          !changes.reachedSince(count, [virtual]) &&
          this.canConfirmMissing(call, mount)
        if (
          (missing === null ||
            (missing.path.virtual === virtual && missing.path.vfsPath === scope.vfsPath)) &&
          !(name === 'read' && this.filler(call, mount) !== null) &&
          !(await this.policies.wantsFor('preVfs', this.sessionId())) &&
          !(await this.policies.wantsFor('postVfs', this.sessionId())) &&
          current()
        ) {
          throw confirmMissing(call.typed, current)
        }
      }
      throw err
    }
    const [answer, dst, fullArgs] = ran
    let result = this.filter(call, answer)
    if (settles) {
      await this.settleWrite(
        name,
        call.path,
        dst,
        fullArgs,
        operands(name, call.args, call.kwargs),
        answer,
      )
    }
    await this.dateMade(made, false)
    if (!CALLS.has(name)) result = this.customAnswer(call, vfs.name, result)
    if (call.projected && (name === 'stat' || name === 'read_tree') && result != null) {
      // Make one decision for the projected row. A second scope
      // check in complete() could suspend on a different snapshot.
      const policies = boundary.policies
      const generation = policies.generation
      if (
        !(await policies.wantsFor('postVfs', boundary.sessionId)) &&
        policies.generation === generation
      )
        return result
      // Decline a held level so every child is admitted again.
      result =
        name === 'stat'
          ? this.filter(call, (await this.callBackend(call, mount, vfs, scope, mode))[0])
          : null
    }
    // The transfer already happened, so a limit changes what the caller
    // receives, not what the backend moved; the report above already
    // carries the moved count.
    try {
      result = await boundary.complete(mark, call.path, call.write, result, call.issuer)
    } catch (err) {
      // No caller gets a refused stream, which holds its mount until it closes.
      if (result !== null && typeof result === 'object' && Symbol.asyncIterator in result)
        await closeQuietly(result as AsyncIterable<unknown>)
      throw err
    }
    if (DISPATCH_READ_OPS.has(name) || READ_SHORTCUT_OPS.has(name)) {
      if (
        DISPATCH_READ_OPS.has(name) &&
        call.stream &&
        keepsVersions(mount.write) &&
        result instanceof Uint8Array
      )
        result = ensureStream(result)
      if (result !== null && typeof result === 'object' && Symbol.asyncIterator in result) {
        if (DISPATCH_READ_OPS.has(name) && !(result instanceof PipeStream)) {
          const observed = this.observeStream(call, mount, result as AsyncIterable<Uint8Array>)
          await observed.next()
          result = observed
        }
      } else this.observeReads(call, mount, result instanceof Uint8Array && result.byteLength > 0)
    }
    return result
  }

  /** Publish only this admitted read's records for its captured caller. */
  private observeReads(call: Call, mount: MountEntry, delivered: boolean): void {
    const [offset, size] = readWindow(call.kwargs)
    for (const rec of call.readRecords)
      if (
        rec.op === 'read' &&
        rec.path === call.path.virtual &&
        ((offset === 0 && size === null && rec.complete) || (delivered && rec.fingerprint !== null))
      )
        mount.cacheManager?.observe(rec, call.caller)
  }

  /** Publish delivered chunks and normal empty completion, retaining stream cleanup. */
  private async *observeStream(
    call: Call,
    mount: MountEntry,
    source: AsyncIterable<Uint8Array>,
  ): AsyncGenerator<Uint8Array> {
    let delivered = false
    try {
      yield new Uint8Array()
      for await (const chunk of source) {
        delivered ||= chunk.byteLength > 0
        this.observeReads(call, mount, delivered)
        yield chunk
      }
      this.observeReads(call, mount, delivered)
    } finally {
      await closeQuietly(source)
    }
  }

  /**
   * A read that refuses a directory with GNU's EISDIR, at the path it was
   * handed.
   *
   * A store answers a read of a directory in its own voice: ENOENT from a
   * keyed store, whose directory is a set of keys rather than an object, an
   * opaque error from sftp, no bytes from some drivers. So a read that fails
   * or answers no bytes asks whether its path is a directory (`readHitADir`),
   * and any other answer stands. A stream is judged as it is pulled; a live
   * pipe is no directory. Mirrors Python's Dispatcher._read_refusing_dirs.
   */
  private async readRefusingDirs(
    path: PathSpec,
    args: readonly unknown[] | undefined,
    kwargs: Record<string, unknown> | undefined,
    report: OpReport | undefined,
  ): Promise<[unknown, IOResult]> {
    let answer: [unknown, IOResult]
    try {
      answer = await this.dispatchAdmitted('read', path, args, kwargs, report)
    } catch (err) {
      currentCaller().fileSignal?.throwIfAborted()
      if (await this.readHitADir(path, err)) throw eisdir(path)
      throw err
    }
    const [data, io] = answer
    if (data instanceof PipeStream) return answer
    if (data !== null && typeof data === 'object' && Symbol.asyncIterator in data) {
      const drained = this.drainRefusingDirs(path, data as AsyncIterable<Uint8Array>)
      await drained.next()
      return [drained, io]
    }
    if (
      ((data as Uint8Array | null)?.byteLength ?? 0) === 0 &&
      (await this.readHitADir(path, null))
    ) {
      throw eisdir(path)
    }
    return answer
  }

  /**
   * A streamed read that refuses a directory once it fails or ends with no
   * bytes. Run to its empty first step before it is handed on, as `primed`
   * runs a stream, so a caller that closes it before pulling still closes the
   * read. Mirrors Python's Dispatcher._drain_refusing_dirs.
   */
  private async *drainRefusingDirs(
    path: PathSpec,
    source: AsyncIterable<Uint8Array>,
  ): AsyncGenerator<Uint8Array> {
    let empty = true
    try {
      yield new Uint8Array()
      for await (const chunk of source) {
        empty = empty && chunk.byteLength === 0
        yield chunk
      }
    } catch (err) {
      if (err instanceof PipeClosed) throw err
      if (await this.readHitADir(path, err)) throw eisdir(path)
      throw err
    } finally {
      await closeQuietly(source)
    }
    if (empty && (await this.readHitADir(path, null))) throw eisdir(path)
  }

  /**
   * Whether a read of `path` that failed or answered no bytes reached a
   * directory, probed as this dispatcher's caller. The probes are the
   * dispatcher's own, no call of the command's, so its path rules do not
   * judge them; the caller's hides do. A policy's refusal is the dispatcher's
   * own answer rather than a store's, so it stands, and a dry run asks the
   * gates only, so it probes nothing. Mirrors Python's
   * Dispatcher._read_hit_a_dir.
   */
  private async readHitADir(path: PathSpec, err: unknown): Promise<boolean> {
    if (
      this.explaining() !== null ||
      err instanceof PolicyDenied ||
      err instanceof PolicyError ||
      isConfirmedMissing(err, path)
    ) {
      return false
    }
    // A name the caller cannot see, or one whose walk crosses hidden space,
    // stays missing: probing past it, to its link's target, would tell that
    // it is there.
    if (!sees(sessionVisibility(this.access), this.namespace, path.virtual)) return false
    const prober = this.caller === null ? undefined : { ...this.caller, ruleGate: null }
    // A read follows a final link, so the kind is its target's, as GNU's cat
    // calls a link to a directory one; the error keeps the name as typed.
    let followed: string
    try {
      followed = this.namespace.follow(path.virtual)
    } catch (e) {
      if (e instanceof CycleError) return false
      throw e
    }
    return readHitADir(
      (p) => this.lstat(prober, p, isEnoent(err) || isEacces(err)),
      followed === path.virtual ? path : PathSpec.fromStrPath(followed),
      err,
    )
  }

  /** The entry at `path` itself, as lstat answers; throws when nothing is there. */
  private async lstat(
    caller: Caller | undefined,
    path: PathSpec,
    recheckEmpty: boolean,
  ): Promise<FileStat> {
    // A missing or denied key may now be a prefix despite an empty file probe.
    const mount = recheckEmpty ? this.namespace.tryMountFor(path.virtual) : null
    const probe = mount?.cacheManager?.probedStat(path)
    const fresh =
      probe?.type === FileType.FILE && probe.size === 0 && mount?.vfs.readProvesFile() === true
    const [row] = await this.dispatch(
      'stat',
      path,
      [],
      { nofollow: true, fresh },
      undefined,
      caller,
    )
    if (!(row instanceof FileStat)) throw enoent(path)
    return row
  }

  /**
   * Whether the file cache holds a copy of the call's path, asked of the store
   * without fetching the bytes or checking the copy against the backend: a
   * read of a held file is checked as it is served. Mirrors Python's
   * Dispatcher._held.
   */
  private async held(call: Call, mount: MountEntry | null): Promise<boolean> {
    const manager = mount?.cacheManager ?? null
    return manager !== null && (await manager.isCached(call.path))
  }

  /**
   * Rank several scopes as one query, as a store's `searchMany` does. One
   * call answers for them all where one mount serves every scope and its VFS
   * ranks a batch, past the same checks each scope's own search meets: each
   * is walked and followed, a path rule or a coded preVfs policy reaching
   * below any of them declines the batch (null), and every hit the session
   * hides is dropped. Otherwise, and while a postVfs policy speaks for the
   * session (it judges each scope's answer on its own), each scope is
   * searched on its own and the hits joined in scope order. Mirrors Python's
   * Dispatcher._search_together.
   */
  private async searchTogether(
    scopes: readonly PathSpec[],
    args: readonly unknown[] | undefined,
    kwargs: Record<string, unknown>,
    report: OpReport | undefined,
    issuer: symbol | undefined,
    caller: Caller | undefined,
  ): Promise<[string, string][] | null> {
    await this.prepare()
    const gate = this.caller?.ruleGate ?? null
    const calls: Call[] = []
    for (const typed of scopes) {
      const call = await this.walk(
        'search',
        typed,
        args,
        { ...kwargs },
        gate,
        report,
        issuer,
        caller,
      )
      this.follow(call)
      calls.push(call)
    }
    const first = calls[0]
    const owner = first === undefined ? null : this.namespace.tryMountFor(first.path.virtual)
    if (
      first === undefined ||
      owner === null ||
      !owner.vfs.supports('searchMany') ||
      calls.some((call) => this.namespace.tryMountFor(call.path.virtual) !== owner) ||
      calls.some((call) => (call.caller?.stage?.under(call.path.virtual).length ?? 0) > 0) ||
      (await this.policies.wantsFor('postVfs', this.sessionId()))
    ) {
      const hits: [string, string][] = []
      for (const typed of scopes) {
        const [answer] = await this.dispatchAdmitted(
          'search',
          typed,
          args,
          issuer === undefined ? kwargs : { ...kwargs, issuer },
          report,
        )
        if (answer === null) return null
        for (const item of answer as [string, string][]) hits.push(item)
      }
      return hits
    }
    for (const call of calls) {
      if (await this.declines(call)) return null
    }
    const mark = declared(owner.vfs.constructor, 'search') ?? CALLS.get('search') ?? null
    if (mark === null) throw enotsup(owner.vfs.name, 'search', first.path)
    const boundary = this.boundary(owner)
    for (const call of calls) await this.admit(call, boundary, mark)
    await owner.ensureReady()
    const result = await owner.searchMany(
      calls.map((call) => call.path.virtual),
      args?.[0] as SearchQuery,
    )
    served(report, result)
    const visible = result === null ? null : result.filter(([hit]) => pathVisible(first.vis, hit))
    return (await boundary.complete(mark, first.path, false, visible, issuer)) as
      | [string, string][]
      | null
  }

  /**
   * Read ahead the small files `typed` names, for the reads a command is about
   * to make of them.
   *
   * On a mount that keeps reads this keeps them in the read cache, and the
   * answer's `kept` says it did, so a caller warms no more of a run that keeps
   * none. Each read that follows still meets every check of its own and is
   * served what this kept. On a mount that holds its data locally (`local`),
   * and on a store whose reads a cache would keep (`cachesReads`) in a
   * workspace that keeps none, this reads them for the caller instead, as
   * `readHeld` says, and the answer holds the bytes; unless `hold` is false,
   * where it reads none and only answers whether it would (`holds`), for a
   * caller that does not know yet whether its files are on such a mount and
   * reads nothing ahead there until it does. A live source, whose reads no
   * cache keeps, is read for the caller the same way: in one request for the
   * batch when it reads named files together (`readMany`), and otherwise each
   * file by its own read, as many at once as the mount reads at once, which
   * asks no more of it than the reads that follow would and waits on them
   * together; a file that runs past READ_AHEAD_BYTES is left to its own read.
   * The answer's `concurrentReads` then says how many that is, so the caller
   * asks for no more at a time and a read waits on no more than the reads that
   * went out beside its own.
   *
   * Nothing is fetched where a check could refuse a read before its backend is
   * asked: nothing in a dry run or while a coded preVfs policy speaks for the
   * session (the rule a one-call walk meets in `declines`), no path the session
   * hides or a path rule reaches, and no file the caller's unit holds a write
   * of, whose read its stage serves. A file already kept, one a renderer
   * answers and one pinned to a revision is passed over, and so is one on a
   * mount that holds its data locally and keeps reads too, whose read the read
   * cache answers. A mount whose writes are conditional keeps reads (it is
   * refused at load otherwise), so each read there publishes the version it saw
   * for the write that follows. A store that reads a batch (`batchRead`) is asked once for
   * the rest of its files; any other is asked for each file its listing, or the
   * stat the caller made of it (`stats`, by path), sizes within
   * READ_AHEAD_BYTES. A failure is logged and dropped: the read that follows
   * meets it itself. Mirrors Python's Dispatcher._batch_read.
   */
  private async batchRead(
    typed: readonly PathSpec[],
    issuer: symbol | undefined,
    caller: Caller | undefined,
    stats: ReadonlyMap<string, FileStat>,
    hold: boolean,
  ): Promise<ReadBatch> {
    if (this.explaining() !== null || (await this.policies.wantsFor('preVfs', this.sessionId()))) {
      return new ReadBatch()
    }
    await this.prepare()
    const gate = this.caller?.ruleGate ?? null
    const changes = this.namespace.registry.changes
    const count = changes.count
    const generation = this.policies.generation
    const access = this.access
    const vis = access?.visibility ?? null
    const links = this.namespace.symlinkTargets()
    const judged = await this.policies.wantsFor('postVfs', this.sessionId())
    let holdable = false
    const alone: number[] = []
    const reading = caller ?? this.caller ?? currentCaller()
    const redirected = new Set(
      writtenFiles(reading).map((file) => this.followed(file.where.virtual)),
    )
    const stage = reading.stage?.open === true ? reading.stage : null
    const batches = new Map<string, [MountEntry, CacheManager, PathSpec[]]>()
    const toHold = new Map<string, [MountEntry, [PathSpec, Call][]]>()
    for (const path of typed) {
      let call: Call
      try {
        call = await this.walk('read', path, [], {}, null, undefined, issuer, caller)
        this.follow(call)
      } catch (err) {
        logger.debug?.(`read-ahead passes over ${path.virtual}: ${String(err)}`)
        continue
      }
      const mount = this.namespace.tryMountFor(call.path.virtual)
      if (
        mount === null ||
        mount.retiring ||
        mount.revisions.has(call.path.virtual) ||
        stage?.held(call.path.virtual) != null ||
        (gate !== null && (gate.scopes(path.virtual) || gate.scopes(call.path.virtual)))
      ) {
        continue
      }
      const manager = this.filler(call, mount)
      if (mount.vfs.local || (mount.vfs.cachesReads && !mount.cachesReads) || manager === null) {
        if (
          !judged &&
          manager === null &&
          !redirected.has(this.spelled(path)) &&
          !this.tableAnswers('read', call.path.virtual, {}) &&
          !this.rendersRead(call, mount) &&
          mount.vfs.supports('read') &&
          !mount.holdsLivePipe(call.path.virtual, this.access)
        ) {
          holdable = true
          if (
            !mount.vfs.local &&
            !(mount.vfs.supports('batchRead') || mount.vfs.supports('readMany'))
          ) {
            alone.push(mount.vfs.concurrentReads)
          }
          if (hold) {
            const group = toHold.get(mount.prefix) ?? [mount, []]
            group[1].push([path, call])
            toHold.set(mount.prefix, group)
          }
        }
        continue
      }
      const batch = batches.get(mount.prefix) ?? [mount, manager, []]
      batch[2].push(call.path)
      batches.set(mount.prefix, batch)
    }
    const held = new Map<string, HeldFile>()
    for (const [mount, pairs] of toHold.values()) {
      let heldBytes = 0
      for (const file of held.values()) heldBytes += file.data.byteLength
      for (const [name, file] of await this.readHeld(mount, pairs, stats, heldBytes)) {
        held.set(name, file)
      }
    }
    const answer = new ReadBatch({
      kept: batches.size > 0,
      holds: holdable,
      held,
      changes: held.size > 0 ? changes : null,
      count,
      links: held.size > 0 ? links : null,
      currentLinks: held.size > 0 ? () => this.namespace.symlinkTargets() : null,
      checksStand:
        held.size > 0
          ? () => this.policies.generation === generation && (access?.visibility ?? null) === vis
          : null,
      concurrentReads:
        batches.size > 0 || alone.length > 0
          ? Math.min(...[...batches.values()].map(([mount]) => mount.vfs.concurrentReads), ...alone)
          : null,
    })
    if (batches.size === 0) return answer
    const warm = async (): Promise<void> => {
      for (const [mount, manager, paths] of batches.values()) {
        await mount.ensureReady()
        const batched = mount.vfs.supports('batchRead')
        const together = batched || mount.vfs.supports('readMany')
        const entries = await mount.index.getMany(paths.map((p) => p.virtual))
        const wanted: PathSpec[] = []
        for (const p of paths) {
          if (
            fitsReadAhead(entries.get(p.virtual) ?? stats.get(p.virtual) ?? null, batched) &&
            !(await manager.isCached(p))
          ) {
            wanted.push(p)
          }
        }
        if (wanted.length === 0) continue
        let settle: (answers: Promise<Map<string, Uint8Array>>) => void = () => undefined
        const answers = new Promise<Map<string, Uint8Array>>((resolve) => {
          settle = resolve
        })
        answers.catch((err: unknown) => {
          logger.debug?.(`read-ahead batch failed: ${String(err)}`)
        })
        // Each fill takes its generation, and the place its records start,
        // before the one request goes out: a write landing while it runs
        // keeps none of it. One read per file goes out at most as many at
        // once as the mount reads at once, as its own batch read would.
        const limiter = new ConcurrencyLimiter(
          mount.vfs.local ? 1 : Math.max(1, mount.vfs.concurrentReads),
        )
        const fills = wanted.map((p) =>
          together
            ? manager.fill(p, () => answered(answers, p.virtual))
            : fillAlone(manager, mount, p, limiter, this.access),
        )
        if (together) {
          settle(
            mount.batchRead(
              wanted.map((p) => p.virtual),
              READ_AHEAD_BYTES,
            ),
          )
        }
        for (const outcome of await Promise.allSettled(fills)) {
          if (outcome.status === 'rejected') {
            logger.debug?.(`read-ahead dropped: ${String(outcome.reason)}`)
          }
        }
      }
    }
    await bindCaller({ ...currentCaller(), versionReads: false }, async () => {
      if (activeRecords() === undefined) await recordingScope(warm, null, this.namespace.clock)
      else await warm()
    })
    return answer
  }

  /**
   * Read files for the caller on a mount whose reads the read-ahead holds,
   * each past the checks its own read meets: admitted as that read is, its
   * answer completed through the same boundary.
   *
   * A file the mount's index or the caller's stat does not size as a file of
   * at most READ_AHEAD_BYTES, an empty one (whose read asks whether a directory
   * is there), one past the room the batch has left, one the walk declines and
   * one refused here is left to its own read. The mount reads the rest in one
   * call (`MountEntry.batchRead`), which observes its index once for all of
   * them and keeps only what fits together in the room the batch had left, a
   * file no row sized included. Mirrors Python's Dispatcher._read_held.
   *
   * @param mount the mount, which holds its data locally or is a store in a
   *   workspace that keeps no reads.
   * @param pairs each file as the caller named it, with its walked and
   *   followed read.
   * @param stats the caller's stats of them, by the path it named.
   * @param heldBytes the bytes the batch already holds from the mounts read
   *   before this one.
   */
  private async readHeld(
    mount: MountEntry,
    pairs: readonly [PathSpec, Call][],
    stats: ReadonlyMap<string, FileStat>,
    heldBytes: number,
  ): Promise<Map<string, HeldFile>> {
    const held = new Map<string, HeldFile>()
    await mount.ensureReady()
    const entries = await mount.index.getMany(pairs.map(([, call]) => call.path.virtual))
    const mark = declared(mount.vfs.constructor, 'read') ?? CALLS.get('read')
    if (mark === undefined) throw new Error('missing read call definition')
    const admitted: [PathSpec, Call, Boundary][] = []
    const total = READ_AHEAD_BYTES - heldBytes
    let room = total
    // A live source reads named files together (`readMany`), which bounds
    // what it answers, or each file by its own read, which stops past
    // READ_AHEAD_BYTES, so a file no row sizes joins it.
    const unsized = !mount.vfs.local && !mount.vfs.cachesReads
    for (const [path, call] of pairs) {
      const row = entries.get(call.path.virtual) ?? stats.get(path.virtual) ?? null
      const size = row?.size ?? null
      if (row !== null && row.type !== FileType.FILE) continue
      if (size === null ? !unsized : size === 0 || size > room) continue
      try {
        await this.refuseCrossMount(call, mount)
        if (await this.declines(call)) continue
        const boundary = this.boundary(mount)
        await this.admit(call, boundary, mark)
        room -= size ?? 0
        admitted.push([path, call, boundary])
      } catch (err) {
        logger.debug?.(`read-ahead leaves ${path.virtual} to its read: ${String(err)}`)
      }
    }
    if (admitted.length === 0) return held
    let read: Map<string, Uint8Array>
    try {
      read = await mount.batchRead(
        admitted.map(([, call]) => call.path.virtual),
        READ_AHEAD_BYTES,
        heldBytes,
        total,
      )
    } catch (err) {
      logger.debug?.(`read-ahead on ${mount.prefix} dropped: ${String(err)}`)
      return held
    }
    for (const [path, call, boundary] of admitted) {
      const data = read.get(call.path.virtual)
      if (data === undefined || data.byteLength === 0) continue
      let answer: unknown
      try {
        answer = await boundary.complete(
          mark,
          call.path,
          false,
          this.filter(call, data),
          call.issuer,
        )
      } catch (err) {
        logger.debug?.(`read-ahead leaves ${path.virtual} to its read: ${String(err)}`)
        continue
      }
      if (answer instanceof Uint8Array && answer.byteLength > 0) {
        held.set(path.virtual, { followed: call.path.virtual, data: answer })
      }
    }
    return held
  }

  /**
   * Load the namespace and run what a snapshot restore left owed.
   *
   * Pending fingerprint checks from a strict snapshot restore run before
   * the op can touch a mount, whichever surface called: FUSE and `ws.vfs`
   * come straight here, so a drain that lived any higher would let a
   * first write clobber drifted state. drain() clears pending before it
   * stats, so its own probes cannot recurse into it. A dry run leaves them
   * pending, its policies' reads included: the check is no policy's
   * answer, and the op that does run still owes it. Mirrors Python's
   * Dispatcher._prepare.
   */
  private async prepare(): Promise<void> {
    await this.namespace.ensureLoaded()
    if (this.drift?.pending === true && this.explaining() === null) {
      // Resolve backend IDs afresh without consulting the restored index:
      // the check's own throwaway store, which a backend may answer by
      // asking for the one path.
      await this.drift.drain(this.namespace, async (p) => {
        const [stat] = await this.dispatch('stat', PathSpec.fromStrPath(p), [], {
          index: new ListingCheckStore(),
        })
        return stat
      })
    }
  }

  /**
   * Refuse a host call at a path a machine changed under a `sync: never`
   * mount, or above or below one: only the machine holds it now. The
   * machine's own client reading the store is let through.
   * @param virtual the walked path.
   * @throws DirtyOnMachineError a machine changed it.
   */
  private refuseMachineChanged(virtual: string): void {
    this.namespace.tryMountFor(virtual)?.machineChanges?.check(virtual)
  }

  /**
   * Walk the op's path, as the kernel does before a call sees it.
   *
   * Hidden paths answer before anything else can: the typed path is
   * checked so a link inside hidden space cannot be followed out of it,
   * the followed path is re-checked (`follow`) so a visible link cannot
   * lead in, and a rename's or a copy's destination is a create. Every link
   * above the
   * final name is then followed, whatever the op does with the name:
   * command dispatch walks the operands it classifies, and this is the
   * same walk for every other caller (a relative word ln resolves itself,
   * `ws.vfs`, a runtime's os.symlink), so a link made, read or
   * removed under a linked directory lands in the directory the link
   * names. Mirrors Python's Dispatcher._walk.
   */
  private async walk(
    name: string,
    path: PathSpec,
    args: readonly unknown[] | undefined,
    kwargs: Record<string, unknown> | undefined,
    ruleGate: EntryGate | null,
    report: OpReport | undefined,
    issuer: symbol | undefined,
    caller: Caller | undefined,
    fresh = false,
  ): Promise<Call> {
    const vis = sessionVisibility(this.access)
    const dstArg = DESTINATION_OPS.has(name) ? args?.[0] : undefined
    const typedDst = dstArg instanceof PathSpec ? dstArg : null
    const others = operands(name, args, kwargs)
    const walkArgs = [
      walkOps(name),
      spelling(path),
      typedDst === null ? null : spelling(typedDst),
      others.map(([, typed]) => spelling(typed)),
    ] as const
    const config = visibilityConfig(vis)
    const nofollow = kwargs?.nofollow === true
    const nodes = this.namespace.nodes
    const [ops, spelled, spelledDst, spelledOthers] = walkArgs
    let events = nodes.walk(ops, spelled, spelledDst, spelledOthers, nofollow, config, [])
    if (events[events.length - 1]?.[0] === WalkEvent.PROBE) {
      events = await this.probed(
        events,
        (probed) => nodes.walk(ops, spelled, spelledDst, spelledOthers, nofollow, config, probed),
        fresh,
      )
    }
    const slots = new Map<number, PathSpec[]>()
    slots.set(WHICH_PATH, [path, path, path])
    if (typedDst !== null) slots.set(WHICH_DST, [typedDst, typedDst, typedDst])
    let position = 0
    for (const [, typed] of others) slots.set(position++, [typed, typed, typed])
    let noFollow = false
    let rest: WalkEventRow[] = []
    for (let at = 0; at < events.length; at++) {
      const event = events[at]
      if (event === undefined) break
      if (event[0] === WalkEvent.FOLLOW) {
        rest = events.slice(at + 1)
        break
      }
      if (event[0] === WalkEvent.KEEP_FOLLOWING) {
        if (kwargs !== undefined) {
          const kept = { ...kwargs }
          delete kept.nofollow
          kwargs = kept
        }
      } else if (event[0] === WalkEvent.NO_FOLLOW) noFollow = true
      else applyEvent(event, slots, ruleGate)
    }
    const walked = (slots.get(WHICH_PATH) ?? [path])[1] ?? path
    const walkedDst = typedDst === null ? null : ((slots.get(WHICH_DST) ?? [])[1] ?? typedDst)
    if (walkedDst !== null) args = [walkedDst, ...(args ?? []).slice(1)]
    for (const checked of [walked, walkedDst]) {
      if (checked !== null) this.refuseMachineChanged(checked.virtual)
    }
    return {
      name,
      path: walked,
      typed: path,
      dst: walkedDst,
      args,
      kwargs,
      vis,
      ruleGate,
      report,
      issuer,
      noFollow,
      write: POLICY_WRITE_OPS.has(name),
      stream: false,
      direct: false,
      warm: false,
      fresh: false,
      walked: null,
      caller,
      egress: null,
      readRecords: [],
      seat: null,
      slots,
      operands: others,
      walkArgs,
      visConfig: config,
      followEvents: rest,
    }
  }

  /**
   * Ask the walk again from its first round's `events` until it needs no
   * more probes, answering each with the dispatcher's own stat, as a chain
   * walk reads one. Mirrors Python's Dispatcher._probed.
   */
  private async probed(
    events: WalkEventRow[],
    ask: (probed: readonly (readonly [string, boolean, boolean])[]) => WalkEventRow[],
    fresh: boolean,
  ): Promise<WalkEventRow[]> {
    const walkStat = dispatchStat(
      fresh ? (op, p, a, k, r) => this.dispatch(op, p, a, { ...k, fresh: true }, r) : this.dispatch,
    )
    const probed: (readonly [string, boolean, boolean])[] = []
    for (;;) {
      const last = events.at(-1)
      if (last?.[0] !== WalkEvent.PROBE) return events
      const [, probe, kept] = last as readonly [number, string, number]
      probed.length = kept
      const kind = await entryKind(walkStat, PathSpec.fromStrPath(probe))
      probed.push([probe, kind.exists, kind.isDir])
      events = ask(probed)
    }
  }

  /**
   * Refuse a rename the namespace forbids before any backend runs.
   *
   * A rename re-anchors everything below its source while the hides stay
   * where they are written, so hidden content would land at paths the
   * session can see. Destroying hidden content is silent (rmR, the remnant
   * rmdir); relocating it into view is refused. Only a directory has
   * anything below it to re-anchor, so a file source passes. rename(2)
   * also replaces a destination directory only when it is empty, and the
   * node table is half of what empty means here: a link is invisible to
   * every backend, so a destination the backend reads as empty can still
   * hold one. Left to the backend the rename succeeded and the purge then
   * deleted the link with it, losing namespace state silently where POSIX
   * promises ENOTEMPTY. Mirrors Python's Dispatcher._refuse_rename.
   */
  private async refuseRename(call: Call): Promise<void> {
    const dst = call.dst
    if (call.name !== 'rename' || dst === null) return
    if (moveReveals(call.vis, call.path.virtual, dst.virtual)) {
      // The probe lets other calls run: the follow is walked again once the
      // rename gets there.
      call.followEvents = null
      if (await this.movedSourceIsDir(call.path, call.issuer)) throw eacces(call.path.virtual)
    }
    if (this.namespace.linkStatsBelow(dst.virtual).length > 0) throw enotempty(dst.virtual)
  }

  /**
   * Follow the final name, unless the op acts on the name itself.
   *
   * `nofollow` is the caller's AT_SYMLINK_NOFOLLOW: an op that acts on a
   * link entry itself (chown -h writing the link's own attrs) keeps the
   * typed path. Consumed here, never forwarded. A copy writes its
   * destination as a write does, through a link at the final name; a
   * rename moves the name itself. A copy whose two ends then name one file
   * is refused: a backend that replaces its destination would delete the
   * source first. A write can pin an `expected_target` across an await.
   * Compare it to the final destination of this same walk, after checking
   * the typed path. Mirrors Python's Dispatcher._follow.
   */
  private follow(call: Call): void {
    const nofollow = call.kwargs?.nofollow === true
    if (call.kwargs !== undefined && 'nofollow' in call.kwargs) {
      const rest = { ...call.kwargs }
      delete rest.nofollow
      call.kwargs = rest
    }
    const slots = call.slots ?? new Map<number, PathSpec[]>()
    const [ops, spelled, spelledDst, spelledOthers] = call.walkArgs ?? [
      0,
      spelling(call.typed),
      null,
      [],
    ]
    const events =
      call.followEvents ??
      this.namespace.nodes.followLater(
        ops,
        spelled,
        spelledDst,
        spelledOthers,
        [call.path.virtual, call.dst?.virtual ?? null, nofollow, call.noFollow],
        call.visConfig ?? null,
        [],
      )
    for (let at = 0; at < events.length; at++) {
      const event = events[at]
      if (event === undefined) break
      if (event[0] === WalkEvent.OPERANDS) {
        call.followEvents = events.slice(at)
        break
      }
      applyEvent(event, slots, call.ruleGate)
    }
    const slot = slots.get(WHICH_PATH)
    if (slot?.[2] !== undefined && slot[2] !== slot[1]) {
      call.walked = slot[1] ?? call.path
      call.path = slot[2]
      // The walk checked the link's own name; the link reaches a path a
      // machine may have changed.
      this.refuseMachineChanged(call.path.virtual)
    }
    if (call.name === 'write' && call.kwargs?.expected_target !== undefined) {
      if (call.path.virtual !== call.kwargs.expected_target) throw eacces(call.typed.virtual)
      const rest = { ...call.kwargs }
      delete rest.expected_target
      call.kwargs = rest
    }
    const landed = slots.get(WHICH_DST)?.[2]
    if (call.dst !== null && landed !== undefined && landed !== call.dst) {
      call.dst = landed
      call.args = [landed, ...(call.args ?? []).slice(1)]
    }
    if (call.dst !== null) this.refuseMachineChanged(call.dst.virtual)
  }

  /**
   * Walk and follow each other path argument the way the path is: the same
   * hides, spelling checks and rule gate apply, and the followed spelling
   * replaces it. Mirrors Python's Dispatcher._walk_operands.
   */
  private async walkOperands(call: Call): Promise<void> {
    const events = call.followEvents ?? []
    const last = events[events.length - 1]?.[0]
    const slots = call.slots ?? new Map<number, PathSpec[]>()
    if (last !== WalkEvent.FOLLOW_LATER && last !== WalkEvent.PROBE) {
      for (let at = 1; at < events.length; at++) {
        const event = events[at]
        if (event !== undefined) applyEvent(event, slots, call.ruleGate)
      }
    } else {
      // Each argument is judged before the next one's dots are probed, as
      // one walk after another judged them: a round goes on from the events
      // the last one applied while it opens with them, and walks every
      // argument again where the table changed under a probe, so no
      // argument's refusal is passed over.
      const nodes = this.namespace.nodes
      const [ops, spelled, spelledDst, spelledOthers] = call.walkArgs ?? [
        0,
        spelling(call.typed),
        null,
        [],
      ]
      const walkStat = dispatchStat(this.dispatch)
      let probed: (readonly [string, boolean, boolean])[] = []
      let applied: string[] = []
      for (;;) {
        const round = nodes.followLater(
          ops,
          spelled,
          spelledDst,
          spelledOthers,
          null,
          call.visConfig ?? null,
          probed,
        )
        if (!applied.every((seen, at) => JSON.stringify(round[at]) === seen)) {
          ;(call.operands ?? []).forEach(([, typed], position) =>
            slots.set(position, [typed, typed, typed]),
          )
          probed = []
          applied = []
          continue
        }
        let probe: readonly [number, string, number] | null = null
        for (let at = applied.length; at < round.length; at++) {
          const event = round[at]
          if (event === undefined) break
          if (event[0] === WalkEvent.PROBE) {
            probe = event as readonly [number, string, number]
            break
          }
          applyEvent(event, slots, call.ruleGate)
          applied.push(JSON.stringify(event))
        }
        if (probe === null) break
        const [, path, kept] = probe
        probed.length = kept
        const kind = await entryKind(walkStat, PathSpec.fromStrPath(path))
        probed.push([path, kind.exists, kind.isDir])
      }
    }
    ;(call.operands ?? []).forEach(([at], position) => {
      const landed = slots.get(position)?.[2]
      if (landed === undefined) return
      if (typeof at === 'number') {
        call.args = (call.args ?? []).map((value, i) => (i === at ? landed : value))
      } else {
        call.kwargs = { ...call.kwargs, [at]: landed }
      }
    })
  }

  /**
   * The mount a copy's destination is on, when that is another mount whose
   * store may copy from this one's; null otherwise. Mirrors Python's
   * Dispatcher._copy_target.
   */
  private copyTarget(call: Call, owner: MountEntry): MountEntry | null {
    if (call.name !== 'copy' || call.dst === null) return null
    const other = this.namespace.tryMountFor(call.dst.virtual)
    if (other === null || other === owner || !other.vfs.supports('copyFrom')) return null
    return other
  }

  /**
   * Copy a file onto another mount, store to store.
   *
   * Admission judged the source as a read and the destination as a create
   * under its own mount's mode, as for a copy within one mount. The
   * destination's store copies from the source's where it can (one bucket to
   * another under one set of credentials); otherwise it answers EXDEV, as a
   * copy between two mounts always did, and the caller moves the bytes
   * itself. The destination's name is held, and its caches settled, on its
   * own mount; a copy past its timeout keeps the name until the store
   * answers. Mirrors Python's Dispatcher._copy_across.
   */
  private async copyAcross(call: Call, owner: MountEntry, other: MountEntry): Promise<void> {
    const dst = call.dst
    if (dst === null) throw exdev(call.path)
    await owner.ensureReady()
    await other.ensureReady()
    if (!(await other.canCopyFrom(owner, call.path.virtual))) throw exdev(call.path)
    const key = `${String(this.storeId(other.vfs))}:${mountKey(dst.virtual, rstripSlash(other.prefix))}`
    const line = activeRecords()
    const owners = this.owners([dst])
    try {
      await this.holdWrite(
        [key],
        `copy ${call.path.virtual}`,
        (onCall) => other.copyFrom(owner, call.path.virtual, dst.virtual, onCall),
        async () => {
          await this.settleWrite('copy', call.path, dst, [dst], [])
        },
        async () => {
          await this.evictFailedWrite('copy', call.path, dst, [], lostPaths(line), owners)
        },
        owners,
      )
    } catch (err) {
      await this.evictFailedWrite('copy', call.path, dst, [], lostPaths(line))
      throw err
    }
  }

  /**
   * Answer EXDEV for a rename or a copy between two mounts.
   *
   * A mount is a filesystem boundary: rename(2) moves a name within one and
   * answers EXDEV across two, before any permission is weighed, so `mv`
   * falls back to copy and unlink instead of the source's backend taking
   * the destination for one of its keys; a backend copies only within
   * itself, the same way. It resolves both parent directories first, so a
   * missing one is ENOENT (ENOTDIR through a file) ahead of EXDEV. Mirrors
   * Python's Dispatcher._refuse_cross_mount.
   */
  private async refuseCrossMount(call: Call, owner: MountEntry): Promise<void> {
    // A function runs on one backend, so every path it is handed must be
    // on the mount that serves it.
    for (const [, other] of operands(call.name, call.args, call.kwargs)) {
      if (this.namespace.tryMountFor(other.virtual) !== owner) throw exdev(other)
    }
    const dst = call.dst
    if (dst === null || this.namespace.tryMountFor(dst.virtual) === owner) return
    // A copy between two stores that cannot make it is the caller's cue to
    // move the bytes, whose read and write word any missing parent
    // themselves, so it asks the backends nothing.
    if (call.name === 'copy') throw exdev(call.path)
    throw (
      (await this.parentRefusal(call.path, call.issuer)) ??
      (await this.parentRefusal(dst, call.issuer)) ??
      exdev(call.path)
    )
  }

  /**
   * Whether a one-call walk gives way to the caller's own walk.
   *
   * A backend's find, du, search, tree copy or tree removal answers for
   * every entry under its path in one call, past the checks each entry would
   * meet on its own. Path rules and file policies decline that shortcut so
   * the caller walks through calls that are each judged, including inside
   * commands. A path rule declines no `files_containing` on its own: its
   * answer only rules files out of a walk that still
   * lists every one, and each file it rules out meets the rule as a warm read,
   * so one the rule refuses reports `Permission denied` as its read would. A
   * hide declines the copies and the removal, which would reach hidden
   * entries; a read in HIDE_FILTERED_OPS
   * runs and `filter` drops what the session hides from its answer. A file
   * copy is declined the same way: the bytes it moves never pass through a
   * read. A tree copy is declined too when a link stands below its
   * destination: the backend writes each child name as it is, where the
   * walk's copies follow the link; and a file copy onto a descriptor's name
   * (`/dev/stderr`), whose write opens what the descriptor has open. Mirrors
   * Python's Dispatcher._declines.
   */
  private async declines(call: Call): Promise<boolean> {
    if (!NATIVE_WALK_OPS.has(call.name)) return false
    if (
      call.name === 'dir_copy' &&
      call.dst !== null &&
      this.namespace.linkStatsBelow(call.dst.virtual).length > 0
    ) {
      return true
    }
    const paths = call.dst === null ? [call.path] : [call.path, call.dst]
    if (!HIDE_FILTERED_OPS.has(call.name) && paths.some((p) => hiddenUnder(call.vis, p.virtual))) {
      return true
    }
    if (
      call.ruleGate !== null &&
      call.name !== 'files_containing' &&
      paths.some((p) => call.ruleGate?.scopes(p.virtual) === true)
    )
      return true
    // A file copy names both its ends, and admission judges each, the source
    // as a read. Only a postVfs hook needs the bytes, and then the caller moves
    // them through a read and a write, so the bytes it judges are the bytes
    // that land.
    if (call.name === 'copy')
      return (
        (call.dst !== null && namedOpen(call.dst.virtual, this.caller ?? undefined) !== null) ||
        this.policies.wantsFor('postVfs', this.sessionId())
      )
    // Inside a line the gate above answered for the profile's path rules,
    // scoped to these paths; only a coded hook is left to ask.
    return (
      (await this.policies.wantsFor('preVfs', this.sessionId(), call.ruleGate !== null)) ||
      ((call.name === 'dir_copy' ||
        call.name === 'files_containing' ||
        call.name === 'search_files') &&
        (await this.policies.wantsFor('postVfs', this.sessionId())))
    )
  }

  /**
   * Run admission for an op on a mounted path.
   *
   * Admission policies fire at the dispatcher, before the warm-cache early
   * return: a cached read must be refused exactly like a cold one, or the
   * cache becomes a policy bypass. This dispatcher is the one dispatcher in
   * TypeScript: shell internals, programmatic access, `ws.vfs`, and
   * FUSE all end up here. A rename's or a copy's destination is a create
   * there: it passes the same gate as the source, so a path rule holds
   * against moving or copying into a protected scope (or onto the directory
   * that holds one) the way it holds against writing there, under the mode
   * of the mount that owns it. A copy only reads its source. Mirrors
   * Python's Dispatcher._admit.
   */
  private async admit(call: Call, boundary: Boundary, mark: VfsCall): Promise<void> {
    // A function the VFS declares a write is judged as one, whatever its
    // name: the POSIX names are known here, a custom one only to the VFS
    // that defines it.
    call.write = call.write || WRITE_EFFECTS.includes(mark.effect)
    const gate = call.ruleGate === null ? {} : { gate: call.ruleGate }
    // A file copy reads its source, whatever the backend does with it, so the
    // source is admitted as the read a policy judges reads by.
    const owner = call.name === 'copy' ? this.namespace.tryMountFor(call.path.virtual) : null
    const source =
      owner === null ? mark : (declared(owner.vfs.constructor, 'read') ?? CALLS.get('read') ?? mark)
    await boundary.admit(
      source,
      call.path,
      call.write && !COPY_OPS.has(call.name),
      { final: call.dst === null, ...gate },
      call.issuer,
    )
    if (call.dst !== null) {
      await this.boundary(this.namespace.tryMountFor(call.dst.virtual)).admit(
        { ...mark, creates: true },
        call.dst,
        true,
        gate,
        call.issuer,
      )
    }
    for (const [, other] of operands(call.name, call.args, call.kwargs)) {
      await boundary.admit(mark, other, call.write, gate, call.issuer)
    }
  }

  /**
   * Answer an op on a path no mount serves.
   *
   * The namespace may still know a directory there (a deeper mount, a
   * link). No mount means no cache to keep straight and no owning prefix
   * (the gates see ''), but admission still fires: a policy that bounds
   * readdir or stat by path must cover the synthetic answer too. A real but
   * ungranted mount is the same case: a granted mount below it already put
   * this path's name in a listing, so walking down to the grant must
   * answer, and the merged names are session-filtered individually, so
   * nothing of the mount's own content leaks. A setattr with no owning
   * mount lands in the overlay (a link above every mount still takes
   * chown -h), gated exactly like the mounted overlay write; an ungranted
   * mount is not that case and keeps the canonical denial. Mirrors Python's
   * Dispatcher._answer_unmounted.
   */
  private async answerUnmounted(call: Call, err: unknown): Promise<unknown> {
    const bare = this.boundary(null)
    const mark = CALLS.get(call.name)
    if (mark === undefined) throw enotsup('namespace', call.name, call.path)
    if (call.name === 'setattr' && isMissingPath(err)) {
      await bare.admit(mark, call.path, true, {}, call.issuer)
      const stored = await this.overlaySetattr(call.path, call.kwargs ?? {})
      memoryAnswered(call.report)
      await bare.complete(mark, call.path, true, stored, call.issuer)
      return stored
    }
    let fallback = isMissingPath(err) ? this.namespaceResult(call.name, call.path.virtual) : null
    if (fallback === null) throw err
    if (call.name === 'readdir' && Array.isArray(fallback)) {
      fallback = visibleEntries(fallback, call.path.virtual, sessionVisibility(this.access))
    }
    await bare.admit(mark, call.path, call.write, {}, call.issuer)
    // A synthetic namespace answer (a directory that exists only because a
    // mount or a link sits below it) contacts nothing, so attributing it to
    // the mount that lexically owns the path would invent a network op
    // against that backend. Stamped before the gate and the cap, so
    // whatever they throw cannot erase it.
    memoryAnswered(call.report)
    return bare.complete(mark, call.path, call.write, fallback, call.issuer)
  }

  /**
   * Whether a read is answered as it is pulled. A whole read of stored bytes
   * streams as the VFS's `read` answers it, a stream as it is pulled and bytes
   * as one chunk. A window, a rendering, a VFS with no `read` of its own and a
   * postVfs policy that may read the result each get the whole bytes instead,
   * which are a stream of one chunk, including inside commands and runtimes. Mirrors
   * Python's Dispatcher._streams.
   */
  private async streams(call: Call, mount: MountEntry, vfs: BaseVFS): Promise<boolean> {
    const [offset, size] = readWindow(call.kwargs)
    if (
      !call.stream ||
      offset !== 0 ||
      size !== null ||
      !vfs.supports('read') ||
      this.rendersRead(call, mount)
    ) {
      return false
    }
    // A live pipe answers what its writer has sent, and a bounded reader
    // leaves the rest for the next: collecting it whole would wait for the
    // writer to close. Its bytes come from the line's own writer, whose reads
    // met the gates already.
    if (mount.holdsLivePipe(call.path.virtual, this.access)) return true
    return !(await this.policies.wantsFor('postVfs', this.sessionId()))
  }

  /**
   * Open a streamed read, its first chunk pulled before it returns. A cold
   * read fills the cache as it is pulled; one of a file another cold stream
   * is reading joins it, answered from memory with that stream's records. A
   * live pipe's read is neither pulled nor cached: it answers as a
   * `PipeStream`. Mirrors Python's Dispatcher._open_stream.
   */
  private async openStream(
    call: Call,
    mount: MountEntry,
    scope: PathSpec,
    filler: CacheManager | null,
  ): Promise<AsyncIterable<Uint8Array>> {
    const open = (): Promise<readonly [AsyncIterable<Uint8Array>, OpRecord[]]> =>
      commandRecords((mine) =>
        Promise.resolve([
          mount.readStream(
            scope,
            this.access,
            call.consumeAll && (filler === null || call.checkRemaining === undefined),
            filler === null ? call.checkRemaining : undefined,
          ),
          mine,
        ] as const),
      )
    if (filler !== null && mount.livePipe(scope.virtual, this.access) === null) {
      const [stream, records, joined] = await filler.fillStream(
        call.path,
        open,
        () => !this.rendersRead(call, mount),
        { fresh: mount.read.policy === ReadPolicy.FRESH, signal: callerSignal() },
      )
      call.readRecords = records
      const answer = await primed(stream, call.report, true, joined ? VFSName.RAM : null)
      if (joined) memoryAnswered(call.report)
      return answer
    }
    const [source, records] = await open()
    call.readRecords = records
    const pipe = mount.livePipe(scope.virtual, this.access)
    if (pipe !== null) {
      const live = new PipeStream(await primed(source, call.report, false), call.path, pipe)
      pipe.readers.add(new WeakRef(live))
      return live
    }
    return await primed(source, call.report)
  }

  /** Whether a filetype renderer answers this read on `vfs`; asked each
   * time, since a renderer can land while the read runs. */
  private rendersRead(call: Call, mount: MountEntry): boolean {
    const requested = call.kwargs?.filetype
    if (requested === undefined) return mount.renders(getExtension(call.path.virtual))
    return mount.renders(typeof requested === 'string' ? requested : null)
  }

  /**
   * Judge bytes or a row its caller already holds, as a cache hit. A runtime
   * descriptor and a kernel mount's handle keep what they fetched; each later
   * read or stat of it meets the hides, the rules and the file policies in
   * force now, through the boundary a fetch and the file cache answer
   * through, and nothing is fetched. The bytes were recorded when they were
   * fetched, so this is not. Mirrors Python's Dispatcher._judge_held.
   */
  private async judgeHeld(
    call: Call,
    held: Uint8Array | FileStat,
    current?: (path: PathSpec) => boolean,
    prepare?: (held: Uint8Array | FileStat) => Promise<Uint8Array | FileStat | null>,
  ): Promise<unknown> {
    this.follow(call)
    if (current !== undefined && !current(call.path)) return null
    const owner = this.namespace.tryMountFor(call.path.virtual)
    const mark =
      (owner === null ? undefined : declared(owner.vfs.constructor, call.name)) ??
      CALLS.get(call.name)
    if (mark === undefined) throw new Error(`missing ${call.name} call definition`)
    const boundary = this.boundary(owner)
    await this.admit(call, boundary, mark)
    const answer = prepare === undefined ? held : await prepare(held)
    if (answer === null || (current !== undefined && !current(call.path))) return null
    memoryAnswered(call.report, answer instanceof Uint8Array ? answer.byteLength : 0)
    return boundary.complete(mark, call.path, call.write, answer, call.issuer)
  }

  /**
   * Answer a read from the file cache, or null to read the backend.
   *
   * The file cache holds what commands read, keyed on the path alone: the
   * stored bytes, which are the rendering for a VFS with no `read` of its
   * own. A read through a filetype renderer (whoever registered it) asks
   * for a different value under the same key, so it is neither served
   * from that cache nor kept in it, and neither is a direct read
   * (`direct: true`), which asks for what the backend holds now: a
   * follow's poll for bytes the cached copy cannot have yet. The cache
   * holds the whole object, so a ranged read is answered by slicing it,
   * never by handing back the whole file: the window is what the caller
   * asked for instead of the file, and git reads pack indexes this way.
   * sliceWindow is the same helper the ranged read op falls back to, so
   * warm and cold agree. A window pinned to a version is answered only by a
   * copy of that version.
   * Mirrors Python's Dispatcher._serve_cached.
   */
  private async serveCached(
    call: Call,
    mount: MountEntry,
    boundary: Boundary,
    mark: VfsCall,
  ): Promise<ByteSource | null> {
    if (call.direct || !mount.cachesReads || !DISPATCH_READ_OPS.has(call.name)) return null
    const held = await this.cache.getVersioned(call.path.virtual)
    const cached = held?.[0] ?? null
    const pinned = call.kwargs?.version
    if (
      cached === null ||
      (typeof pinned === 'string' && held?.[1] !== pinned) ||
      retracted(call.path.virtual) ||
      !(await this.reconciler.mayServeCached(mount, call.path.virtual)) ||
      this.rendersRead(call, mount) ||
      mount.retiring ||
      this.namespace.tryMountFor(call.path.virtual) !== mount
    ) {
      return null
    }
    const [offset, size] = readWindow(call.kwargs)
    const window = sliceWindow(cached, offset, size)
    // Nothing crossed the network, and neither a gate nor a hard cap leaves
    // the caller able to tell: without the stamp a refused warm read is
    // recorded against the backend and counted as traffic that never
    // happened.
    memoryAnswered(call.report, window.byteLength)
    const result = (await boundary.complete(
      mark,
      call.path,
      call.write,
      window,
      call.issuer,
    )) as Uint8Array
    if (keepsVersions(mount.write)) {
      call.readRecords = [
        finishRecord('read', call.path.virtual, 'ram', window.byteLength, startOp(), {
          fingerprint: held?.[1] ?? null,
        }),
      ]
      if (call.stream) {
        const observed = this.observeStream(call, mount, ensureStream(result))
        await observed.next()
        return observed
      }
      this.observeReads(call, mount, result.byteLength > 0)
    }
    return result
  }

  /**
   * The cache manager a cold read fills, or null to keep nothing.
   *
   * A cold read keeps the whole file it fetched for the next reader,
   * through the mount's own manager, the one a command's read fills: a
   * write racing the fetch retires its generation, so the bytes it read
   * are not kept. Without native ranges, eager reads share one whole
   * fetch. A bounded stream leaves the window on the mount so it can
   * close a source as soon as those bytes arrive. A raw read uses the
   * store's range support even when the file has a renderer. A renderer
   * can register while the mount opens, so the fill checks again before
   * keeping any bytes.
   * Mirrors Python's Dispatcher._filler.
   */
  private filler(call: Call, mount: MountEntry): CacheManager | null {
    const [offset, size] = readWindow(call.kwargs)
    const whole = offset === 0 && size === null
    return mount.cachesReads &&
      !call.direct &&
      DISPATCH_READ_OPS.has(call.name) &&
      size !== 0 &&
      (size === null || !call.stream) &&
      (whole || !mount.vfs.readsRanges) &&
      !this.rendersRead(call, mount)
      ? mount.cacheManager
      : null
  }

  /**
   * The running command's `walkLimit` on `mount` (walkBound): its entry,
   * its declared limit and the session's profile over the mount's and the
   * workspace's. Mirrors Python's Dispatcher._walk_bound.
   */
  private walkBoundOf(mount: MountEntry): number {
    const caller = this.caller ?? currentCaller()
    return walkBound(
      mount,
      caller.command,
      caller.declared,
      this.namespace.commandLimits,
      caller.session?.commandLimits ?? {},
    )
  }

  /**
   * The files a walk guard's path holds, once the command's own `walkLimit`
   * lets the walk run: past it the walk is refused before any backend rule
   * is asked. Mirrors Python's Dispatcher._full_walk_files.
   */
  private async fullWalkFiles(mount: MountEntry, vfs: BaseVFS, call: Call): Promise<number | null> {
    const limit = this.walkBoundOf(mount)
    const files = await this.visibleFiles(mount, vfs, call, limit)
    if (limit >= 0 && files !== null && files > limit) {
      throw new Error(`more than ${String(limit)} files in scope (walk_limit); narrow the path`)
    }
    return files
  }

  /**
   * How many files the session sees under a walk guard's path, counted off
   * the mount's `readTree` with every hidden file dropped, and every file a
   * nested mount covers, so a guard's refusal never counts what the command
   * would not read. Without one, or where
   * it cannot read the whole tree, a mount with a `walkLimit` is walked
   * listing by listing, hidden entries skipped, until one file past the
   * limit; a folder below the path it cannot open counts nothing, as the
   * command reports it itself. null otherwise. Mirrors Python's
   * Dispatcher._visible_files.
   */
  private async visibleFiles(
    mount: MountEntry,
    vfs: BaseVFS,
    call: Call,
    limit: number,
  ): Promise<number | null> {
    const root = call.path.virtual
    const own = `${rstripSlash(mount.prefix)}/`
    const covered = this.namespace
      .mountPrefixes()
      .map((p) => `${rstripSlash(p)}/`)
      .filter((p) => p !== own && p.startsWith(own))
    const counted = (virtual: string): boolean =>
      pathVisible(call.vis, virtual) &&
      !covered.some((p) => `${rstripSlash(virtual)}/`.startsWith(p))
    if (vfs.supports('read_tree')) {
      let found: Map<string, FileStat> | null
      try {
        found = (await mount.call(
          'read_tree',
          root,
          [],
          limit < 0 ? {} : { limit: limit + 1 },
        )) as Map<string, FileStat> | null
      } catch (err) {
        if (!isFsError(err)) throw err
        logger.debug?.(`walk count of ${root} lists instead: ${String(err)}`)
        found = null
      }
      if (found !== null) {
        const base = rstripSlash(root)
        let files = 0
        for (const [key, st] of found) {
          if (st.type === FileType.FILE && counted(`${base}/${key}`)) files += 1
        }
        return files
      }
    }
    if (limit < 0) return null
    let count = 0
    const pending: [string, boolean][] = [[root, false]]
    const seen = new Map<string, Set<string>>()
    for (let next = pending.pop(); next !== undefined && count <= limit; next = pending.pop()) {
      const [directory, whole] = next
      const asked = whole ? null : limit - count + 1
      let entries: string[]
      try {
        entries = (await mount.call(
          'readdir',
          directory,
          [],
          asked === null ? {} : { limit: asked },
        )) as string[]
      } catch (err) {
        if (directory === root || !isFsError(err)) throw err
        logger.debug?.(`walk count skips ${directory}: ${String(err)}`)
        continue
      }
      // Maybe cut: listed in full once what is below it is counted, if the
      // count is still short then.
      if (asked !== null && entries.length >= asked) pending.push([directory, true])
      const known = seen.get(directory) ?? new Set<string>()
      seen.set(directory, known)
      for (const entry of entries) {
        const child = rstripSlash(entry)
        if (known.has(child)) continue
        known.add(child)
        if (!counted(child)) continue
        let row: FileStat
        try {
          row = (await mount.call('stat', child)) as FileStat
        } catch (err) {
          if (!isFsError(err)) throw err
          logger.debug?.(`walk count skips ${child}: ${String(err)}`)
          continue
        }
        if (row.type === FileType.DIRECTORY) pending.push([child, false])
        else if (row.type === FileType.FILE) {
          count += 1
          if (count > limit) break
        }
      }
    }
    return count
  }

  /**
   * Run a fresh stat under its path's writer hold, so no local write to the
   * path lands between the backend's answer and its reconcile; the reconcile
   * runs to its end under the hold. Mirrors Python's Dispatcher._fresh_call.
   */
  private async freshCall(
    call: Call,
    mount: MountEntry,
    vfs: BaseVFS,
    scope: PathSpec,
    mode: MountMode,
  ): Promise<[unknown, PathSpec | null, readonly unknown[]]> {
    const key = `${String(this.storeId(vfs))}:${mountKey(call.path.virtual, rstripSlash(mount.prefix))}`
    return await this.state.writers.withLock(key, () =>
      this.callBackend(call, mount, vfs, scope, mode),
    )
  }

  private async admitDirectoryDepth(
    call: Call,
    mount: MountEntry,
    scope: PathSpec,
    requested: number,
  ): Promise<(() => number) | null> {
    const path = scope.virtual
    const gate = call.caller?.ruleGate ?? call.caller?.gate ?? call.ruleGate
    if (
      !(call.name === 'readdir' || (call.name === 'read_tree' && call.kwargs?.level === true)) ||
      call.fresh ||
      mount.index.ttl <= 0 ||
      this.explaining() !== null ||
      scope.pattern !== null ||
      call.typed.virtual !== path ||
      hiddenUnder(call.vis, path) ||
      gate?.scopes(path) === true
    )
      return null
    const generation = this.policies.generation
    if (
      (await this.policies.wantsFor('preVfs', this.sessionId(), gate !== null)) ||
      (await this.policies.wantsFor('postVfs', this.sessionId()))
    )
      return null

    return () => {
      const stage = call.caller?.stage
      const links = this.namespace.symlinkTargets()
      const directory = normDir(path)
      if (
        generation !== this.policies.generation ||
        mount.retiring ||
        this.namespace.tryMountFor(path) !== mount ||
        sessionVisibility(this.access) !== call.vis ||
        (stage?.open === true && stage.under(path).length > 0) ||
        links.size !== this.namespace.nodes.size ||
        this.namespace.registry
          .allMounts()
          .some((other) => other !== mount && other.prefix.startsWith(directory))
      )
        return 1
      for (const link of links.keys()) if (underPath(link, path)) return 1
      return requested
    }
  }

  /**
   * Run the op on its mount and stamp what it moved.
   *
   * Returns the op's answer with the rename destination and the arguments
   * the backend received, which the write's settling reads. Mirrors
   * Python's Dispatcher._call.
   */
  private async callBackend(
    call: Call,
    mount: MountEntry,
    vfs: BaseVFS,
    scope: PathSpec,
    mode: MountMode,
  ): Promise<[unknown, PathSpec | null, readonly unknown[]]> {
    const { name, path: p, kwargs, report } = call
    const mountPrefix = mount.prefix
    const filler = this.filler(call, mount)
    const filetype = getExtension(p.virtual)
    const [readOffset, readSize] = readWindow(kwargs)
    const whole = readOffset === 0 && readSize === null
    // Ops registered under a rendered filetype (gdocs/gsheets/gslides/
    // gmail reads) resolve by the path's extension; Python reaches them
    // because its dispatcher routes through Mount.call, which
    // stamps the filetype. Stamp it here the same way.
    // Every path argument beside the path (a rename's destination, a
    // custom function's other paths) is addressed against the same mount.
    const prefix = rstripSlash(mountPrefix)
    const keyed = (value: unknown): unknown =>
      value instanceof PathSpec
        ? new PathSpec({
            virtual: value.virtual,
            directory: value.virtual.slice(0, value.virtual.lastIndexOf('/')) || '/',
            vfsPath: mountKey(value.virtual, prefix),
          })
        : value
    const fullKwargs: OpKwargs = {
      ...Object.fromEntries(Object.entries(kwargs ?? {}).map(([key, v]) => [key, keyed(v)])),
      ...(kwargs?.index === undefined ? this.indexKwargs(mount) : {}),
      ...(call.fresh ? { index: new ListingCheckStore({ hints: mount.index }) } : {}),
      ...(filetype !== null && kwargs?.filetype === undefined ? { filetype } : {}),
    }
    // A listing cut at a walk's limit is filtered after the backend answers,
    // so under a hide it could come back short of the limit and read as the
    // whole folder: the walk then lists in full.
    if (DIRECTORY_OPEN_OPS.has(name) && hiddenUnder(call.vis, p.virtual)) delete fullKwargs.limit
    const advice = (kwargs as OpKwargs | undefined)?.[WALK_REMAINING_DEPTH] ?? null
    if (
      typeof advice === 'object' &&
      advice !== null &&
      advice.path === call.typed &&
      Number.isSafeInteger(advice.depth) &&
      advice.depth > 1
    ) {
      const onMiss = await this.admitDirectoryDepth(call, mount, scope, advice.depth)
      if (onMiss !== null) fullKwargs[WALK_REMAINING_DEPTH] = onMiss
    }
    const dst =
      DESTINATION_OPS.has(name) && call.args?.[0] instanceof PathSpec ? call.args[0] : null
    const fullArgs = (call.args ?? []).map(keyed)
    // A fill keeps the token its backend records with the read; a read
    // outside a line (FUSE, ws.vfs) records into a scope of its own for that.
    const recorded = <T>(fill: () => Promise<T>): Promise<T> =>
      filler !== null && activeRecords() === undefined
        ? recordingScope(fill, null, this.namespace.clock).then(([value]) => value)
        : fill()
    let result
    try {
      if (await this.streams(call, mount, vfs)) {
        return [await recorded(() => this.openStream(call, mount, scope, filler)), dst, fullArgs]
      }
      const run = (opKwargs: OpKwargs, onCall?: (call: Promise<unknown>) => void) =>
        mount.use(() =>
          mount.framed(() => {
            const pending = Promise.resolve(
              name === 'setattr'
                ? this.applySetattr(mount, scope, p, opKwargs)
                : mount.callKeyed(name, scope, fullArgs, opKwargs, this.access),
            )
            onCall?.(pending)
            return pending
          }, call.egress),
        )
      if (filler !== null) {
        const kept = await recorded(() =>
          filler.fill(
            p,
            () => run(wholeRead(fullKwargs)),
            () => !this.rendersRead(call, mount),
            {
              fresh: mount.read.policy === ReadPolicy.FRESH,
              joined: (data, token) => {
                joined(call, whole ? data : sliceWindow(data, readOffset, readSize), token)
              },
            },
          ),
        )
        result =
          whole || !(kept instanceof Uint8Array) ? kept : sliceWindow(kept, readOffset, readSize)
      } else if (SERIAL_WRITE_OPS.has(name)) {
        // Held per VFS object and mount-relative name, so writes to one name
        // of one backend run one at a time; a rename or a copy holds both of
        // its names, taken in one order so two between the same pair cannot
        // deadlock. What the write
        // changes beside the store (caches, the node table's links and
        // attributes) changes under the same hold: a chain of renames
        // finishing out of order would move one name's attributes onto
        // another. A streamed write drops what the read cache keeps of its
        // file and notes the file changed as it starts, not only once it
        // ends, so nothing read before it is served while its bytes land.
        // A copy meeting a live pipe holds no name: the pipe's other end may
        // need it (`cp f >(cat > f)`).
        const meetsPipe =
          dst !== null &&
          [p.virtual, dst.virtual].some((path) => mount.livePipe(path, this.access) !== null)
        const keys =
          meetsPipe || call.namesHeld === true
            ? []
            : [...new Set([p.virtual, ...(dst !== null ? [dst.virtual] : [])])]
                .map((virtual) => `${String(this.storeId(vfs))}:${mountKey(virtual, prefix)}`)
                .sort(compareCodePoints)
        let mine: OpRecord[] = []
        let line: readonly OpRecord[] | undefined
        let before: [Uint8Array, string | null] | null = null
        let payload: LentPayload | null = null
        const joins = this.joinsBatch(call, mount, keys, fullArgs[0])
        const others = operands(name, call.args, kwargs)
        const owners = this.owners([
          p,
          ...(dst !== null ? [dst] : []),
          ...others.map(([, other]) => other),
        ])
        const own = async (
          onCall: (storeCall: Promise<unknown>) => void,
          holds: readonly KeyHold[],
        ): Promise<unknown> => {
          line = activeRecords()
          before = await this.cachedBefore(call, mount)
          if (
            (name === 'write' || name === 'append' || name === 'pwrite') &&
            !(fullArgs[0] instanceof Uint8Array)
          ) {
            const budget = factsOf(mount).cacheable ? drainBudget(this.cache) : 0
            payload = new LentPayload(fullArgs[0] as ByteSource, holds, budget)
            fullArgs[0] = payload.chunks()
            this.namespace.registry.changes.note(p.virtual)
            await this.invalidateStream(mount, p)
          }
          try {
            return await commandRecords(async (records) => {
              mine = records
              if (joins && call.seat !== null) {
                const stored = call.seat.join(
                  mount.prefix,
                  (files) => this.flushBatch(mount, files),
                  p.virtual,
                  fullArgs[0] as Uint8Array,
                )
                onCall(stored)
                adopt(await stored)
                return undefined
              }
              return run(fullKwargs, onCall)
            })
          } finally {
            if (payload !== null) await this.invalidateStream(mount, p)
          }
        }
        try {
          result = await this.holdWrite(
            keys,
            `${name} ${p.virtual}`,
            (onCall, holds) =>
              activeRecords() === undefined
                ? recordingScope(() => own(onCall, holds), null, this.namespace.clock).then(
                    ([value]) => value,
                  )
                : own(onCall, holds),
            async (value) => {
              served(report, value, payload?.moved ?? null)
              await this.settleWrite(name, p, dst, fullArgs, others, value)
              await this.keepWritten(
                call,
                mount,
                payload === null ? fullArgs[0] : payload.whole(),
                mine,
                payload === null || payload.moved > 0 ? before : null,
              )
            },
            async () => {
              await this.evictFailedWrite(name, p, dst, others, lostPaths(line), owners)
            },
            owners,
          )
        } catch (err) {
          // A failed pwrite reports what its store's own pwrites landed, as
          // their records count them: none for a store that rewrites.
          if (name === 'pwrite' && report !== undefined)
            report.bytes = mine
              .filter((rec) => rec.op === 'pwrite' && rec.path === p.virtual)
              .reduce((sum, rec) => sum + rec.bytes, 0)
          await this.evictFailedWrite(name, p, dst, others, lostPaths(line))
          throw err
        }
      } else if (
        name === 'read_tree' &&
        fullKwargs.level === true &&
        mount.index.ttl <= 0 &&
        (this.namespace.registry.descendantMounts(call.path.virtual).length > 0 ||
          (await this.policies.wantsFor('postVfs', this.sessionId())))
      ) {
        // A single backend cannot see nested mounts or judge
        // each child's stat through the session's policies.
        result = null
      } else if (name === 'before_full_walk' && !(await isDirectory(mount, p))) {
        result = null
      } else if (name === 'before_full_walk' && !vfs.supports(name)) {
        await this.fullWalkFiles(mount, vfs, call)
        result = null
      } else {
        if (name === 'before_full_walk')
          fullKwargs.files = await this.fullWalkFiles(mount, vfs, call)
        if (names(call, this.caller)) await this.reconciler.reconcileRead(mount, p.virtual)
        const answered = probed(call, mount)
        // A partial row belongs to this call alone. Never seed the mount's
        // shared index or the current command's full-stat probe with it.
        const fields = call.projected
          ? MetadataFields.ALL
          : requestedMetadata(kwargs as OpKwargs | undefined, call.typed)
        const project =
          fields !== MetadataFields.ALL &&
          (name === 'stat' ||
            name === 'readdir' ||
            (name === 'read_tree' && kwargs?.level === true)) &&
          vfs.supportsMetadataProjection() &&
          !call.fresh &&
          kwargs?.index === undefined &&
          mount.index.ttl === 0 &&
          mount.read.policy !== ReadPolicy.FRESH &&
          mount.revisions.size === 0 &&
          call.typed.virtual === scope.virtual &&
          scope.pattern === null &&
          this.explaining() === null &&
          !(await this.policies.wantsFor('preVfs', this.sessionId(), call.ruleGate !== null)) &&
          !(await this.policies.wantsFor('postVfs', this.sessionId()))
        if (project) call.projected = true
        result =
          answered ??
          (await run(
            project
              ? {
                  ...fullKwargs,
                  index: new ListingCheckStore(),
                  [WALK_METADATA_FIELDS]: {
                    path: scope,
                    fields,
                  },
                }
              : fullKwargs,
          ))
        if (call.fresh) {
          await this.reconciler.onFreshStat(
            mount,
            p.virtual,
            result instanceof FileStat ? result : null,
          )
        }
        if (name === 'stat') result = await this.statRow(call, mount, await sized(mount, p, result))
        else if (name === 'read_tree' && result instanceof Map) {
          result = await sizedTree(mount, p, result as Map<string, FileStat>)
        }
      }
    } catch (err) {
      const code = (err as { code?: string }).code
      if (name === 'rmdir' && (code === 'ENOTEMPTY' || code === 'EEXIST')) {
        await this.rmdirRemnants(vfs, scope, mountPrefix, mode, err, call.ruleGate, call.issuer)
        result = null
      } else {
        const missing = isMissingPath(err) || isEnotdir(err)
        const fallback = !missing
          ? null
          : name === 'stat'
            ? await this.statRow(call, mount, null)
            : this.namespaceResult(name, p.virtual)
        if (fallback === null) {
          if (call.fresh && (isMissingPath(err) || isEnotdir(err))) {
            await this.reconciler.onFreshStat(mount, p.virtual, null)
          } else {
            await this.reconciler.onEnoent(mount, name, p.virtual, err)
          }
          throw err
        }
        result = fallback
        memoryAnswered(report)
      }
    }
    // The op ran, whatever invalidation, the post gate, or an output
    // cap do next: stamped here so a failure in any of them cannot
    // erase a transfer the backend already made.
    served(report, result)
    return [result, dst, fullArgs]
  }

  /**
   * The cached copy an append may extend, read under its name's hold before
   * the append runs: its bytes and their token. Mirrors Python's
   * Dispatcher._cached_before.
   */
  private async cachedBefore(
    call: Call,
    mount: MountEntry,
  ): Promise<[Uint8Array, string | null] | null> {
    if (call.name !== 'append' || !factsOf(mount).cacheable) return null
    const kept = await this.cache.get(call.path.virtual)
    if (kept === null) return null
    return [kept, (await this.cache.fingerprints([call.path.virtual]))[0] ?? null]
  }

  /** Drop content without losing the conditional-write baseline. */
  private async invalidateStream(mount: MountEntry, path: PathSpec): Promise<void> {
    const manager = mount.cacheManager
    if (manager === null) return
    const version = await manager.readVersion(path)
    await manager.invalidate(path, FileChangeKind.UPDATE)
    if (version !== null) await manager.keepVersion(path, version)
  }

  /**
   * Keep a write's bytes for the next read, under its name's hold. The
   * write's own record labels them with the token the backend answered, so
   * a `fresh` mount does not refetch what it just wrote; a record moving
   * another length than was sent keeps nothing. An append extends the cached
   * copy only where the file is proven to have been that copy: the backend
   * rewrote it whole, its read saw the copy's token, and its write moved the
   * copy's length plus the appended bytes. A store with no tokens, or one
   * that appends by itself, proves nothing, so the copy stays dropped. An
   * append of nothing that wrote nothing (`cmd >> f` opening `f`) leaves the
   * copy as it was; one that made the file anew drops it, and so does a
   * streamed one, whose name another writer could take while it waited.
   * Mirrors Python's Dispatcher._keep_written.
   */
  private async keepWritten(
    call: Call,
    mount: MountEntry,
    sent: unknown,
    records: readonly OpRecord[],
    before: [Uint8Array, string | null] | null,
  ): Promise<void> {
    if ((call.name !== 'write' && call.name !== 'append') || !factsOf(mount).cacheable) {
      return
    }
    const record = recordOf(records, WRITE_FINGERPRINT_OPS, call.path.virtual)
    let fingerprint = record?.fingerprint ?? null
    if (!(sent instanceof Uint8Array)) {
      if (fingerprint !== null) await mount.cacheManager?.keepVersion(call.path, fingerprint)
      return
    }
    let data: Uint8Array = sent.slice()
    if (call.name === 'append') {
      if (before === null) return
      const [kept, token] = before
      const seen = recordOf(records, new Set(['read']), call.path.virtual)?.fingerprint ?? ''
      if (sent.byteLength === 0 && record === undefined) {
        data = kept
        fingerprint = token
      } else if (
        record?.bytes !== kept.byteLength + sent.byteLength ||
        seen === '' ||
        seen !== token
      ) {
        return
      } else {
        data = new Uint8Array(kept.byteLength + sent.byteLength)
        data.set(kept)
        data.set(sent, kept.byteLength)
      }
    } else if (record !== undefined && record.bytes !== sent.byteLength) {
      await this.cache.remove(call.path.virtual)
      return
    }
    await mount.cacheManager?.keepWritten(call.path, data, fingerprint)
  }

  /**
   * Merge the namespace into a backend answer and drop hidden names.
   *
   * A listing gains the child mounts and links the namespace holds below
   * it and loses every name the session hides; a stat gains the attribute
   * overlay recorded at its path. Mirrors Python's Dispatcher._filter.
   */
  private filter(call: Call, result: unknown): unknown {
    if (
      (call.name === 'readdir' || (call.name === 'read_tree' && call.kwargs?.level === true)) &&
      Array.isArray(result)
    ) {
      return spelledUnder(
        call,
        visibleEntries(
          mergeReaddir(
            call.vis,
            result,
            this.namespace.mountPrefixes(),
            this.namespace,
            call.path.virtual,
          ),
          call.path.virtual,
          call.vis,
        ),
      )
    }
    if (call.name === 'read_tree' && result instanceof Map) {
      result = this.treeRows(
        call,
        this.withLinks(call.path, result as Map<string, FileStat>, call.vis),
      )
    }
    // A tree read keys its entries below the path; a search names each hit
    // itself, and a store can rank a hit from outside the scope (a whole
    // table, a filter it ignores), so every hit is checked.
    if (
      HIDE_FILTERED_OPS.has(call.name) &&
      call.name !== 'search_files' &&
      result !== null &&
      result !== undefined &&
      (call.name !== 'read_tree' || hiddenUnder(call.vis, call.path.virtual))
    ) {
      return visibleAnswer(call.name, call.vis, call.path, result)
    }
    return result
  }

  /**
   * A custom function's answer as the session may see it. A list of paths,
   * or of records with a `path`, loses what the session hides, as a
   * `files_containing` answer does. Any other answer cannot be told apart
   * from what it names, so it is declined while the session hides anything
   * under the call's path. No answer reveals nothing. Mirrors Python's
   * Dispatcher._custom_answer.
   */
  private customAnswer(call: Call, vfs: string, result: unknown): unknown {
    if (result === null || result === undefined) return result
    const named = answerPaths(result)
    if (named !== null) {
      return (result as unknown[]).filter((_, i) => sees(call.vis, this.namespace, named[i] ?? ''))
    }
    if (hiddenUnder(call.vis, call.path.virtual)) throw walkDeclined(vfs, call.name, call.path)
    return result
  }

  /**
   * A stat the namespace answers itself (a link's own row, a directory no
   * mount serves) on the device `virtual` is on (`Namespace.device`), as the
   * stats of a backend are (`statRow`). Anything but a stat passes
   * unchanged. Mirrors Python's Dispatcher._on_device.
   */
  private onDevice(name: string, virtual: string, result: unknown): unknown {
    if (name !== 'stat' || !(result instanceof FileStat)) return result
    return result.with({ dev: this.namespace.device(virtual) })
  }

  /**
   * A stat its store answered (`row`, null for a miss) as the dispatcher
   * answers it: the fields the namespace sets laid over the row
   * (`Namespace.statAnswer`), or the directory it makes where the store
   * holds nothing; null where the miss stands. A folder the namespace adds
   * to a directory is asked of the store, as the answer asks for it.
   * Mirrors Python's Dispatcher._stat_row.
   */
  private async statRow(call: Call, mount: MountEntry, row: unknown): Promise<unknown> {
    if (row !== null && !(row instanceof FileStat)) return row
    const held: HeldRow | null =
      row === null
        ? null
        : [row.type === FileType.DIRECTORY, row.name === '/', row.modified !== null, row.nlink]
    let checked: number[] = []
    for (;;) {
      const answer = this.namespace.statAnswer(
        call.path.virtual,
        call.visConfig ?? null,
        held,
        checked,
      )
      if (answer[0] === StatAnswer.MISSING) return null
      if (answer[0] !== StatAnswer.CHECK) {
        const base =
          row ??
          new FileStat({ name: '', type: FileType.DIRECTORY, modified: this.state.made.iso() })
        return patched(base, answer[1])
      }
      checked = []
      for (const name of answer[1]) checked.push(await folderHeld(mount, call.path.virtual, name))
    }
  }

  /**
   * A subtree read with the fields the namespace sets on each row
   * (`Namespace.treeAnswer`): a link for each mount point a directory in it
   * holds that the read does not, as a stat counts one, the overlay, and the
   * device. Mirrors Python's Dispatcher._tree_rows.
   */
  private treeRows(call: Call, tree: Map<string, FileStat>): Map<string, FileStat> {
    const entries: TreeEntry[] = []
    for (const [rel, row] of tree) entries.push([rel, row.modified !== null, row.nlink])
    const fields = this.namespace.treeAnswer(call.path.virtual, call.visConfig ?? null, entries)
    const out = new Map<string, FileStat>()
    let index = 0
    for (const [rel, row] of tree) {
      const held = fields[index++]
      out.set(rel, held === undefined ? row : patched(row, held))
    }
    return out
  }

  /**
   * A subtree read with the links the namespace holds below `path` on the
   * same mount, each as the link it is. No backend stores a link, so a walk
   * that reads the subtree in one call meets them only here, as a listing
   * meets them in `readdir`; a link that leads where the session cannot see
   * is left out, as a listing leaves it out. A link shadows what the backend
   * holds at its name and below it, as a stat of the name answers the link.
   * Mirrors Python's Dispatcher._with_links.
   */
  private withLinks(
    path: PathSpec,
    tree: Map<string, FileStat>,
    vis: Visibility | null,
  ): Map<string, FileStat> {
    const base = rstripSlash(path.virtual)
    const owner = this.namespace.tryMountFor(path.virtual)
    const links = this.namespace.symlinkTargets()
    const merged = new Map(tree)
    const candidates = this.namespace
      .linkStatsBelow(path.virtual)
      .filter(([virtual]) => this.namespace.tryMountFor(virtual) === owner)
    const visible = visibleLinks(
      vis,
      candidates.map(([virtual]) => virtual),
      links,
    )
    for (const [index, [virtual, row]] of candidates.entries()) {
      if (!visible[index]) continue
      const rel = virtual.slice(base.length + 1)
      if (merged.has(rel)) {
        for (const key of [...merged.keys()]) if (key.startsWith(`${rel}/`)) merged.delete(key)
      }
      merged.set(rel, row)
    }
    return merged
  }

  /**
   * Run one write with its names held, one writer at a time per name.
   *
   * The caller's abort covers only its wait for the hold: a writer the
   * abort finds queued lets go of any name it already holds and never
   * runs. One that comes after the abort (a stopped run landing what its
   * guest left open, within the stop's grace) waits its turn. One holding
   * its names runs to the end and the caller waits for it and for `after`
   * (the bookkeeping), since an abort cannot stop a store's call under way,
   * as Python's cancelled line is joined whole; an abort that lands during
   * that call still makes it late, since the line may have gone on past its
   * grace. `after` runs for a caller still waiting, and for a late call that
   * succeeded while every name is still on the mount that ran it (`owners`),
   * so a rename still moves its links; any other late call runs `landed`,
   * which drops what the landing made stale where its names still belong to
   * that mount (a read between the abort and the landing may have cached
   * the old bytes); a failure nobody waits for any more is reported.
   *
   * Args:
   *   keys: the names to hold, in the one order every writer takes them.
   *   label: the op and path, for a late failure's report.
   *   call: runs the op, handing over the store's own call once it starts.
   *   after: the bookkeeping, run while the caller still waits.
   *   landed: run once a call that outlived its timeout settles.
   *   owners: the mount each name was on when the call started.
   */
  private async holdWrite(
    keys: readonly string[],
    label: string,
    call: (
      onCall: (storeCall: Promise<unknown>) => void,
      holds: readonly KeyHold[],
    ) => Promise<unknown>,
    after: (value: unknown) => Promise<void>,
    landed: () => Promise<void>,
    owners: ReadonlyMap<string, MountEntry | null>,
  ): Promise<unknown> {
    // The caller's abort (the line's deadline among its reasons) stops the
    // wait for the hold, so a write still queued never runs; a write made
    // after it is the caller's own choice and waits.
    currentCaller().fileSignal?.throwIfAborted()
    const caller = callerSignal()
    const signal = caller?.aborted === true ? undefined : caller
    const turn = { entered: false, abandoned: false, late: false, started: false, settled: false }
    let giveUp = (): void => undefined
    const gaveUp = new Promise<void>((resolve) => {
      giveUp = resolve
    })
    let answer: Promise<unknown> = Promise.resolve()
    let finished: Promise<void> = Promise.resolve()
    const entered = new Promise<void>((enter) => {
      const held = async (holds: readonly KeyHold[]): Promise<void> => {
        if (turn.abandoned) return
        turn.entered = true
        const started: { call?: Promise<unknown> } = {}
        answer = call((storeCall) => {
          started.call = storeCall
          turn.started = true
          storeCall.then(
            () => {
              turn.settled = true
            },
            () => {
              turn.settled = true
            },
          )
        }, holds)
        // The store's own call once it started, else the run's answer: a
        // timeout answers the caller, not the store.
        const stored = answer.then(
          () => started.call ?? answer,
          () => started.call ?? answer,
        )
        finished = stored.then(
          async (value) => {
            if (turn.late && !this.stillOwned(owners)) await landed()
            else await after(value)
          },
          async (err: unknown) => {
            if (turn.late) await landed()
            throw err
          },
        )
        enter()
        await finished.catch((err: unknown) => {
          if (turn.late) logger.warn?.(`${label} failed after its timeout: ${String(err)}`)
        })
      }
      void keys.reduceRight<(holds: readonly KeyHold[]) => Promise<void>>(
        (inner, key) => (holds) =>
          this.state.writers.withLock(key, (hold) =>
            Promise.race([inner([...holds, hold]), gaveUp]),
          ),
        held,
      )([])
    })
    try {
      await abortable(entered, signal)
    } catch (err) {
      if (!turn.entered) {
        turn.abandoned = true
        giveUp()
        throw err
      }
    }
    const lateOnAbort = (): void => {
      if (turn.started && !turn.settled) turn.late = true
    }
    signal?.addEventListener('abort', lateOnAbort, { once: true })
    let value: unknown
    try {
      value = await answer
    } catch (err) {
      lateOnAbort()
      throw err
    } finally {
      signal?.removeEventListener('abort', lateOnAbort)
    }
    await finished
    return value
  }

  /**
   * What a write changes beside the store: the caches above the path, and the
   * node table's links and attributes at its names. A copy reads its path, so
   * only its destination changes. A create that answers its new entry's stat
   * (`created`) has it kept where its parent's listing names it, in place of
   * dropping that listing for a re-list: the create is the one change to it,
   * and the next level of a nested create finds its parent there. Mirrors
   * Python's Dispatcher._settle_write.
   */
  private async settleWrite(
    name: string,
    p: PathSpec,
    dst: PathSpec | null,
    args: readonly unknown[],
    others: readonly [number | string, PathSpec][],
    created: unknown = null,
  ): Promise<void> {
    const opened = appendsNothing(name, args)
    const observed = STAMP_WRITE_OPS.has(name) && !opened ? systemNow() : null
    const removes = name === 'unlink' || name === 'rmdir' || name === 'rm_r'
    const row = created instanceof FileStat ? created : null
    // A copy reads its path, so only its destination changes: the copy is a
    // new file there, or a new tree, written now.
    if (COPY_OPS.has(name) && dst !== null) {
      const copied = systemNow()
      await this.changed(dst.virtual, FileChangeKind.CREATE, row, { observed: copied })
      if (name === 'dir_copy') await this.settleTreeCopy(p, dst, copied)
      return
    }
    // rename(2) moves a file without touching its times, which the node
    // table carries to the new name below. rm_r takes everything below with
    // it: the cached bodies and listings, and the links and overlays only the
    // node table holds there.
    await this.changed(
      p.virtual,
      name === 'rm_r'
        ? FileChangeKind.UNKNOWN
        : removes
          ? FileChangeKind.DELETE
          : FileChangeKind.CREATE,
      name === 'rename' ? null : row,
      { observed, times: !opened && name !== 'rename' },
    )
    for (const [, other] of others) await this.changed(other.virtual, FileChangeKind.UPDATE)
    if (name === 'rm_r') await this.namespace.purgeUnder(p.virtual)
    if (removes) {
      // The name no longer holds that file, so what was set on it
      // (overlay mode and owner, extended attributes) goes with it, as
      // the shell's rm already drops it: a file created there next
      // starts bare on every surface.
      await this.namespace.dropOverlay(p.virtual)
      if (name === 'rmdir') {
        // The link check ran before the backend was asked, so a visible
        // link below now was created since: it is younger than this
        // rmdir, lands after it in the serial order (a link synthesizes
        // its parents), and the purge taking the directory's hidden nodes
        // must not take it too.
        const arrived = new Set<string>()
        const vis = sessionVisibility(this.access)
        for (const [link] of this.namespace.linkStatsBelow(p.virtual)) {
          if (sees(vis, this.namespace, link)) arrived.add(link)
        }
        await this.namespace.purgeUnder(p.virtual, arrived)
      }
    }
    if (name === 'rename' && dst !== null) {
      // A rename re-anchors the whole subtree under its source, so what was
      // cached one level down under either name is stale, not just the two
      // paths and their parents: left there, a moved directory's old name
      // answered `stat` and `ls` from its cached children.
      for (const moved of [p, dst]) {
        await this.changed(moved.virtual, FileChangeKind.UNKNOWN, null, { times: false })
      }
      if (row !== null) {
        await this.changed(dst.virtual, FileChangeKind.CREATE, row, { times: false })
      }
      // rename(2) replaces the destination, so a node the table holds
      // at that name does not survive the move. A link left there
      // shadowed the file that had just landed: the listing showed the
      // new file, every read followed the old link, and the moved
      // content was reachable under no name at all.
      await this.namespace.unlink(dst.virtual)
      // The subtree moves with it, and only the node table can move the
      // part of it no backend holds: a link or an attr overlay below the
      // source is addressed by absolute path, so it would otherwise stay
      // behind at a name the rename has emptied. The destination's own
      // subtree is replaced first, as rename(2) replaces what it lands on.
      await this.namespace.purgeUnder(dst.virtual)
      // The node at the source itself is not part of the subtree below it,
      // so re-anchoring that subtree leaves it behind: the mode or ownership
      // a chmod recorded stayed at the emptied name, never reached the
      // landing, and was inherited by whatever was created at the old name
      // next. Shell mv compensates for this in its own prepare step; a verb
      // reaching the dispatcher directly, as git mv does, had nothing to.
      await this.namespace.rename(p.virtual, dst.virtual)
      await this.namespace.renameUnder(p.virtual, dst.virtual)
    }
  }

  /** Whether each name is still on the mount it was on in `owners`. */
  private stillOwned(owners: ReadonlyMap<string, MountEntry | null>): boolean {
    for (const [virtual, mount] of owners) {
      if (this.namespace.tryMountFor(rstripSlash(virtual) || '/') !== mount) return false
    }
    return true
  }

  /**
   * The mount serving each of a write's names as it starts, keyed by the
   * name, for the cleanup after a call that lands past its timeout.
   */
  private owners(paths: readonly PathSpec[]): ReadonlyMap<string, MountEntry | null> {
    return new Map(
      paths.map((path) => [
        path.virtual,
        this.namespace.tryMountFor(rstripSlash(path.virtual) || '/'),
      ]),
    )
  }

  /**
   * Serve an admitted call on a staged mount from its unit's stage where the
   * stage answers it, `UNHELD` where the store does. A write of a file's
   * bytes is held (`hold`). Any other change lands at once, but only once
   * the held files it touches have landed, so it finds them as the unit left
   * them. A read of a held file is the bytes the unit holds, and a read the
   * store answers in a way of its own gives way to anything held under its
   * path, so its caller reads plainly. A listing or a stat goes on to the
   * store and takes in what the unit holds after (`seenHeld`). Mirrors
   * Python's `_staged`.
   */
  private async staged(
    call: Call,
    mount: MountEntry,
    stage: Stage,
    boundary: Boundary,
    mark: VfsCall,
  ): Promise<unknown> {
    if (HELD_WRITE_OPS.has(call.name)) return this.hold(call, mount, stage, boundary, mark)
    if (call.write) {
      await this.landTouched(stage, call.caller ?? currentCaller(), [
        call.path,
        call.dst,
        call.args?.[0],
      ])
      return UNHELD
    }
    if (stage.under(call.path.virtual).length === 0) return UNHELD
    const held = stage.held(call.path.virtual)
    if (DISPATCH_READ_OPS.has(call.name) && held !== null) {
      const [offset, size] = readWindow(call.kwargs)
      const served =
        size === 0
          ? new Uint8Array(0)
          : sliceWindow(await this.heldBytes(held, mount), offset, size)
      memoryAnswered(call.report, served.byteLength)
      const result = await boundary.complete(mark, call.path, call.write, served, call.issuer)
      return call.stream ? ensureStream(result as ByteSource) : result
    }
    if (call.name === 'stat' && held !== null) {
      const stored = await this.storedStat(mount, call.path)
      const size =
        held.data.byteLength + (held.appended && stored !== null ? (stored.size ?? 0) : 0)
      return boundary.complete(
        mark,
        call.path,
        call.write,
        await this.statRow(call, mount, heldStat(call.path, size, stored, nowIso())),
        call.issuer,
      )
    }
    if (HELD_DECLINED_OPS.has(call.name)) {
      memoryAnswered(call.report)
      return null
    }
    return UNHELD
  }

  /**
   * Hold a write of a file's bytes in its unit's stage. The file is checked
   * as the write would be: a folder there, or no folder to make it in,
   * refuses it now. An append to a file the unit has not otherwise written
   * holds only what it adds, so it lands as an append; any other write holds
   * the whole content, made from what the unit holds or the store has, with
   * the version the session had seen of it. A copy holds its source's bytes
   * at its destination, and a create of a file that is there changes
   * nothing. One write of a file is held at a time, so two at once each build
   * on what the other left, and a resize past the room left is refused before
   * its bytes are made. Mirrors Python's `_hold`.
   */
  private async hold(
    call: Call,
    mount: MountEntry,
    stage: Stage,
    boundary: Boundary,
    mark: VfsCall,
  ): Promise<unknown> {
    // A held write joins no batch: the unit lands it with the rest.
    call.seat?.leave()
    let name = call.name
    let path = call.path
    let data: unknown = name === 'truncate' || name === 'create' ? new Uint8Array() : call.args?.[0]
    if (name === 'copy') {
      const source = stage.held(path.virtual)
      const copied =
        source === null ? await this.storedBytes(mount, path) : await this.heldBytes(source, mount)
      if (copied === null) throw enoent(path)
      const dst = call.dst ?? call.args?.[0]
      if (!(dst instanceof PathSpec)) throw enoent(path)
      ;[name, path, data] = ['write', dst, copied]
    }
    // A streamed write is read before it waits its turn, so a stream that
    // writes the same file does not wait on itself. The caller's own array is
    // copied, a Buffer too (whose slice shares its memory): one it reuses must
    // not change what is held.
    const bytes = await collected(data, stage.limit, path)
    const own = name === 'write' && bytes === data ? new Uint8Array(bytes) : bytes
    await stage.writing(path.virtual, () => this.holdOne(call, mount, stage, name, path, own))
    call.caller?.heldAs?.push(path.virtual)
    // The unit ended while the stream was read: a write it makes late lands
    // at once.
    if (!stage.open) await this.landTouched(stage, call.caller ?? currentCaller(), [path])
    memoryAnswered(call.report)
    return boundary.complete(mark, call.path, call.write, null, call.issuer)
  }

  /**
   * Land the held files a change at once touches, each held for it
   * (`Stage.writing`) from the moment it is chosen until it is given up: a
   * write of one waits and builds on what the landing left, and two changes
   * that touch one file land it once. Mirrors Python's `_land_touched`.
   */
  private async landTouched(
    stage: Stage,
    caller: Caller,
    touched: readonly unknown[],
  ): Promise<void> {
    const virtuals = [
      ...new Set(
        touched
          .filter((path): path is PathSpec => path instanceof PathSpec)
          .flatMap((path) => stage.under(path.virtual).map((held) => held.path.virtual)),
      ),
    ].sort(compareCodePoints)
    const land = async (at: number): Promise<void> => {
      const virtual = virtuals[at]
      if (virtual !== undefined) {
        await stage.writing(virtual, () => land(at + 1))
        return
      }
      const files = virtuals.flatMap((each) => {
        const held = stage.held(each)
        return held === null ? [] : [held]
      })
      if (files.length > 0) await this.writeOut(stage, caller, files)
    }
    await land(0)
  }

  /**
   * Hold one write of `path` in the unit's stage, its file held for the write
   * (`Stage.writing`). Mirrors Python's `_hold_one`.
   */
  private async holdOne(
    call: Call,
    mount: MountEntry,
    stage: Stage,
    name: string,
    path: PathSpec,
    bytes: Uint8Array,
  ): Promise<void> {
    const held = stage.held(path.virtual)
    let row = held === null ? await this.holdable(call, path) : null
    if (name === 'create' && (held !== null || row !== null)) return
    const at =
      name === 'pwrite' || name === 'truncate'
        ? expectOffset(Number((name === 'pwrite' ? call.args?.[1] : call.args?.[0]) ?? 0), path)
        : 0
    if (name === 'append' && (held === null || held.appended)) {
      stage.hold(
        path,
        mount.prefix,
        rewritten('append', held?.data ?? new Uint8Array(), bytes, 0),
        null,
        call.vis,
        true,
        mount.mountId,
      )
      return
    }
    let whole = bytes
    if (name !== 'write') {
      if (name === 'truncate' && held === null && row === null && call.kwargs?.no_create === true)
        throw enoent(path)
      if (held?.appended === true) row = await this.storedStat(mount, path)
      const known = (held?.data.byteLength ?? 0) + (row?.size ?? 0)
      stage.ensureRoom(path, rewrittenSize(name, known, bytes.byteLength, at))
      const current = await this.rewriteBase(held, row, mount, path, name, at, stage.limit)
      stage.ensureRoom(path, rewrittenSize(name, current.byteLength, bytes.byteLength, at))
      whole = rewritten(name, current, bytes, at)
    }
    stage.hold(
      path,
      mount.prefix,
      whole,
      await this.readBase(mount, path),
      call.vis,
      false,
      mount.mountId,
    )
  }

  /**
   * What a held pwrite or truncate of `path` rewrites, asked of the store no
   * further than it can use: a truncate's first `at` bytes, and for a pwrite
   * one byte past the room, EDQUOT when the file runs past it. A store that
   * reads a window natively fetches no more, so a file it answers no size for
   * is never read whole. Mirrors Python's `_rewrite_base`.
   */
  private async rewriteBase(
    held: StagedFile | null,
    row: FileStat | null,
    mount: MountEntry,
    path: PathSpec,
    name: string,
    at: number,
    limit: number,
  ): Promise<Uint8Array> {
    if (held !== null && !held.appended) return held.data
    if (held === null && row === null) return new Uint8Array()
    const cap = name === 'truncate' ? at : limit
    let stored: Uint8Array = new Uint8Array()
    try {
      stored = await materialize(
        (await mount.call('read', path.virtual, [], {
          filetype: null,
          offset: 0,
          size: cap + 1,
        })) as ByteSource,
      )
    } catch (err) {
      if (!isMissingPath(err)) throw err
    }
    if (stored.byteLength > cap && name !== 'truncate') throw edquot(path)
    const kept = stored.subarray(0, cap)
    return held === null ? kept.slice() : concat([kept, held.data])
  }

  /**
   * What the store holds at a path a unit is about to hold a file at, null
   * for nothing: refused as its write would be, EISDIR for a folder there and
   * ENOENT or ENOTDIR for no folder to make it in. Mirrors Python's
   * `_holdable`.
   */
  private async holdable(call: Call, path: PathSpec): Promise<FileStat | null> {
    const stat = async (at: PathSpec): Promise<FileStat | null> => {
      try {
        const [row] = await this.dispatch('stat', at, [], {}, undefined, call.caller)
        return row instanceof FileStat ? row : null
      } catch (err) {
        if (isMissingPath(err)) return null
        throw err
      }
    }
    const row = await stat(path)
    if (row !== null) {
      if (row.type === FileType.DIRECTORY) throw eisdir(path)
      return row
    }
    const trimmed = rstripSlash(path.virtual)
    const folder = await stat(
      PathSpec.fromStrPath(trimmed.slice(0, trimmed.lastIndexOf('/')) || '/'),
    )
    if (folder === null) throw enoent(path)
    if (folder.type !== FileType.DIRECTORY) throw enotdir(path)
    return null
  }

  /**
   * The version the session has seen of a file a unit holds, which its
   * landing is checked against. Mirrors Python's `_read_base`.
   */
  private async readBase(mount: MountEntry, path: PathSpec): Promise<Measured | null> {
    return mount.cacheManager === null ? null : mount.cacheManager.readVersion(path)
  }

  /**
   * The store's own row for a file a unit holds, past the stage, null for no
   * file there. Mirrors Python's `_stored_stat`.
   */
  private async storedStat(mount: MountEntry, path: PathSpec): Promise<FileStat | null> {
    try {
      const row = await mount.call('stat', path.virtual, [], {})
      return row instanceof FileStat ? row : null
    } catch (err) {
      if (isMissingPath(err)) return null
      throw err
    }
  }

  /**
   * What the store holds at `path` now, null for no file: the bytes a held
   * write changes. Mirrors Python's `_stored_bytes`.
   */
  private async storedBytes(mount: MountEntry, path: PathSpec): Promise<Uint8Array | null> {
    try {
      const data = await mount.call('read', path.virtual, [], { filetype: null })
      return await materialize(data as ByteSource)
    } catch (err) {
      if (isMissingPath(err)) return null
      throw err
    }
  }

  /**
   * The whole content of a file a unit holds, as the unit reads it: what the
   * store has, then what the unit appended, for a file it only appended to.
   * Mirrors Python's `_held_bytes`.
   */
  private async heldBytes(held: StagedFile, mount: MountEntry): Promise<Uint8Array> {
    if (!held.appended) return held.data
    return rewritten(
      'append',
      (await this.storedBytes(mount, held.path)) ?? new Uint8Array(),
      held.data,
      0,
    )
  }

  /**
   * Land what a unit holds: every file of its stage, or `files`. Each file's
   * name is held for the whole landing. The files are checked first against
   * the versions their writes were based on, and a file that moved since
   * refuses them all with STALE_WRITE, before any lands. A file lands once:
   * under its name, only a file the stage still holds is written, and it is
   * given up before the name is. Then each mount takes its files at once:
   * the whole ones together, in one request where
   * its store writes a batch, and the appended ones as appends. A landing
   * that takes more than one request is recorded while it runs (`commit`),
   * so a restart after a crash can finish it. The stage gives the files up
   * whatever happens, so a unit that cannot land leaves nothing held.
   * Mirrors Python's `write_out`.
   */
  writeOut = async (
    stage: Stage,
    caller: Caller,
    files: readonly StagedFile[] | null = null,
  ): Promise<void> => {
    const landing = files ?? stage.files()
    if (landing.length === 0) return
    const unit: Caller = { ...caller, stage: null }
    try {
      await bindCaller(unit, async () => {
        const mounts = new Map<string, MountEntry>()
        const named: [string, MountEntry][] = []
        for (const held of landing) {
          const mount = this.namespace.tryMountFor(held.path.virtual)
          if (
            mount?.prefix !== held.prefix ||
            (held.mountId !== '' && held.mountId !== mount.mountId)
          )
            throw enoent(held.path)
          mounts.set(held.prefix, mount)
          named.push([held.path.virtual, mount])
        }
        await this.holdNames(named, async () => {
          const chosen = landing.filter((held) => stage.held(held.path.virtual) === held)
          try {
            if (chosen.length > 0) await this.landChosen(stage, unit, chosen, mounts)
          } finally {
            stage.release(chosen)
          }
        })
      })
    } finally {
      stage.release(landing)
    }
  }

  /**
   * Check, record and write the files a landing still holds, under their
   * names. Mirrors Python's `_land_chosen`.
   */
  private async landChosen(
    stage: Stage,
    unit: Caller,
    chosen: readonly StagedFile[],
    mounts: ReadonlyMap<string, MountEntry>,
  ): Promise<void> {
    await this.unchanged(chosen, mounts)
    const recorded = await this.commit(chosen, mounts)
    try {
      await awaitAll(
        [...mounts]
          .filter(([prefix]) => chosen.some((held) => held.prefix === prefix))
          .map(([prefix, mount]) =>
            this.land(
              mount,
              chosen.filter((held) => held.prefix === prefix),
              unit,
              stage,
            ),
          ),
      )
    } finally {
      if (recorded !== null) await this.uncommit(recorded)
    }
  }

  /**
   * Run `inner` holding the name of every file a landing writes, taken in
   * one order, so two landings never each wait on a name the other holds.
   * Mirrors Python's `_hold_names`.
   */
  private holdNames(
    paths: readonly (readonly [string, MountEntry])[],
    inner: () => Promise<void>,
  ): Promise<void> {
    const keys = new Set(
      paths.map(
        ([path, mount]) =>
          `${String(this.storeId(mount.vfs))}:${mountKey(path, rstripSlash(mount.prefix))}`,
      ),
    )
    return [...keys]
      .sort(compareCodePoints)
      .reduceRight<() => Promise<void>>(
        (next, key) => () => this.state.writers.withLock(key, next),
        inner,
      )()
  }

  /**
   * Record a landing that passed its check, when a crash could cut it off
   * with some files written: it takes more than one request, and the
   * workspace's record outlives the process. Each file is recorded with the
   * version the store holds of it now, and where the cache outlives the
   * process too, its bytes are kept there, so a restart writes the files the
   * store still holds as they were. A record that cannot be written, or a
   * version only the record needs that cannot be read, leaves the landing to
   * go on without one, as it would on a store that keeps no record. Answers
   * the landing recorded, null when none is. Mirrors Python's `_commit`.
   */
  private async commit(
    files: readonly StagedFile[],
    mounts: ReadonlyMap<string, MountEntry>,
  ): Promise<StagedLanding | null> {
    const memory = this.state.landings
    if (memory === null || !memory.keepsLandings || !cutShort(files, mounts)) return null
    const unit = crypto.randomUUID().replaceAll('-', '')
    let recorded: StagedLanding = { unit, files: [] }
    try {
      const befores = await Promise.all(
        files.map(async (held) => {
          if (held.base !== null) return held.base
          const mount = mounts.get(held.prefix)
          return mount === undefined ? null : await this.versionNow(mount, held.path)
        }),
      )
      const keeps = this.cache.outlivesProcess
      const landed = files.map((held, at): LandedFile => {
        const before = befores[at] ?? null
        const mount = mounts.get(held.prefix)
        return {
          path: held.path.virtual,
          prefix: held.prefix,
          before,
          appended: held.appended,
          location: mount === undefined ? '' : landingLocation(mount),
          kept: keeps && before !== null ? keptKey(unit, at) : null,
        }
      })
      recorded = { unit, files: landed }
      await Promise.all(
        landed.map(async (file, at) => {
          const held = files[at]
          if (file.kept !== null && held !== undefined) {
            await this.cache.set(file.kept, held.data, { ttl: KEPT_TTL })
          }
        }),
      )
      await memory.beginLanding(recorded)
    } catch (err) {
      logger.warn?.(`staged files land without a record a restart could finish: ${String(err)}`)
      await this.dropKept(recorded)
      return null
    }
    return recorded
  }

  /**
   * Forget a landing once its writes are done or failed, with the bytes it
   * kept. A record its store fails to forget stays harmless: a restart
   * writes only the files the store still holds as they were before the
   * landing. Mirrors Python's `_uncommit`.
   */
  private async uncommit(landing: StagedLanding): Promise<void> {
    const memory = this.state.landings
    if (memory !== null) {
      try {
        await memory.endLanding(landing.unit)
      } catch (err) {
        logger.debug?.(`landing ${landing.unit} stays recorded: ${String(err)}`)
      }
    }
    await this.dropKept(landing)
  }

  /**
   * Drop the bytes a landing kept in the cache; ones the cache fails to drop
   * expire on their own. Mirrors Python's `_drop_kept`.
   */
  private async dropKept(landing: StagedLanding): Promise<void> {
    try {
      await Promise.all(
        landing.files.flatMap((file) => (file.kept === null ? [] : [this.cache.remove(file.kept)])),
      )
    } catch (err) {
      logger.debug?.(`landing ${landing.unit} keeps its bytes until they expire: ${String(err)}`)
    }
  }

  /**
   * Finish a landing a crash cut off. A file the store still holds as it was
   * when the landing began is written from the bytes the cache kept, on that
   * version, so a write that comes between is refused by the store; one that
   * moved since was written by the landing, or by someone after it, and stays
   * as it is. Answers the files it could neither write nor find written:
   * their bytes were not kept, their version cannot be read, or their prefix
   * no longer mounts the store they were bound for. Mirrors Python's
   * `finish_landing`.
   */
  async finishLanding(landing: StagedLanding, caller: Caller): Promise<string[]> {
    const unit: Caller = { ...caller, stage: null }
    const unfinished: string[] = []
    await bindCaller(unit, async () => {
      const placed: [LandedFile, MountEntry][] = []
      for (const file of landing.files) {
        const mount = this.namespace.tryMountFor(file.path)
        if (
          mount?.prefix !== file.prefix ||
          file.location === '' ||
          landingLocation(mount) !== file.location
        )
          unfinished.push(file.path)
        else placed.push([file, mount])
      }
      const named = placed.map(([file, mount]): [string, MountEntry] => [file.path, mount])
      await this.holdNames(named, async () => {
        const nows = await Promise.all(
          placed.map(([file, mount]) => this.versionNow(mount, PathSpec.fromStrPath(file.path))),
        )
        const redo = new Map<string, [MountEntry, StagedFile[]]>()
        for (const [at, [file, mount]] of placed.entries()) {
          const now = nows[at] ?? null
          if (file.before !== null && now === null) {
            unfinished.push(file.path)
            continue
          }
          if (file.before !== null && now !== file.before) continue
          const data =
            file.kept !== null && file.before !== null ? await this.cache.get(file.kept) : null
          if (data === null) {
            unfinished.push(file.path)
            continue
          }
          const entry = redo.get(file.prefix) ?? [mount, []]
          entry[1].push({
            path: PathSpec.fromStrPath(file.path),
            prefix: file.prefix,
            data,
            base: file.before,
            vis: null,
            appended: file.appended,
            mountId: mount.mountId,
          })
          redo.set(file.prefix, entry)
        }
        await awaitAll([...redo.values()].map(([mount, held]) => this.land(mount, held, unit)))
      })
    })
    await this.dropKept(landing)
    return unfinished
  }

  /**
   * Refuse a unit's landing when a file it holds changed since the session
   * read it, as a conditional write is refused: where it saw no file, one
   * must still not be there, and where it saw a version, the store must
   * still have that one. A file never read, or only appended to, is checked
   * against nothing. Each file that moved loses its cached copy and keeps
   * the version the unit's writes were based on, so a retry without a read
   * is refused again and a read takes the store's newer one. Mirrors
   * Python's `_unchanged`.
   */
  private async unchanged(
    files: readonly StagedFile[],
    mounts: ReadonlyMap<string, MountEntry>,
  ): Promise<void> {
    const checked = files.filter((held) => held.base !== null)
    const nows = await Promise.all(
      checked.map(async (held) => {
        const mount = mounts.get(held.prefix)
        return mount === undefined ? OwnRead.ABSENT : await this.versionNow(mount, held.path)
      }),
    )
    const moved = checked.filter((held, i) => nows[i] !== held.base)
    for (const held of moved) {
      const mount = mounts.get(held.prefix)
      if (mount !== undefined) await this.dropMoved(mount, held)
    }
    const first = moved[0]
    if (first !== undefined) throw staleWrite(first.path)
  }

  /**
   * Drop the cached copy of a file a landing found moved, keeping the
   * version the unit's writes were based on, as a refused conditional write
   * keeps the one it lost on. Mirrors Python's `_drop_moved`.
   */
  private async dropMoved(mount: MountEntry, held: StagedFile): Promise<void> {
    const base = held.base
    markLost(held.path, typeof base === 'string' ? base : null)
    const manager = mount.cacheManager
    if (manager === null || base === null) return
    await manager.invalidate(held.path, FileChangeKind.UPDATE)
    await manager.keepVersion(held.path, base)
  }

  /**
   * The version the store has of a file now, past the mount's index: ABSENT
   * for no file, null for one whose store keeps none. Mirrors Python's
   * `_version_now`.
   */
  private async versionNow(mount: MountEntry, path: PathSpec): Promise<Measured | null> {
    let row: unknown
    try {
      row = await mount.call('stat', path.virtual, [], {
        index: new ListingCheckStore({ hints: mount.index }),
      })
    } catch (err) {
      if (isMissingPath(err)) return OwnRead.ABSENT
      throw err
    }
    if (!(row instanceof FileStat)) return null
    return row.fingerprint === '' ? null : row.fingerprint
  }

  /**
   * Write a unit's files to their mount, as one batch where the store writes
   * one, each as the dispatcher's own write would land it: its caches, node
   * and records settled under the name the landing holds. The unit's stage
   * notes each file written; a restart's replay has none. Mirrors Python's
   * `_land`.
   */
  private async land(
    mount: MountEntry,
    files: readonly StagedFile[],
    caller: Caller,
    stage: Stage | null = null,
  ): Promise<void> {
    const whole = files.filter((held) => !held.appended)
    const batch = whole.length > 1 ? new WriteBatch(whole.length) : null
    const landing: Caller = {
      ...caller,
      landingVersions: new Map(whole.map((held) => [held.path.virtual, held.base])),
    }
    await bindCaller(landing, () =>
      awaitAll(
        files.map(async (held) => {
          const call: Call = {
            name: held.appended ? 'append' : 'write',
            path: held.path,
            typed: held.path,
            dst: null,
            args: [held.data],
            kwargs: {},
            vis: held.vis,
            ruleGate: null,
            report: undefined,
            issuer: undefined,
            noFollow: false,
            write: true,
            stream: false,
            direct: false,
            warm: false,
            fresh: false,
            walked: null,
            caller: landing,
            egress: null,
            readRecords: [],
            seat: batch === null || held.appended ? null : batch.seat(),
            namesHeld: true,
          }
          try {
            const [vfs, scope, mode] = await this.namespace.resolve(held.path.virtual, false)
            await this.callBackend(call, mount, vfs, scope, mode)
            this.namespace.registry.changes.note(held.path.virtual)
            stage?.noteLanded(held)
          } finally {
            call.seat?.leave()
          }
        }),
      ),
    )
  }

  /**
   * Whether a write joins the batch its caller makes, or leaves it to land on
   * its own. It joins when its bytes are whole, its mount writes a batch
   * (`MountEntry.batchesWrite`) and can hold its name, and no other write
   * holds that name: a write that would wait for a name leaves first, so a
   * batch never waits on a write that waits on the batch. Mirrors Python's
   * `_joins_batch`.
   */
  private joinsBatch(
    call: Call,
    mount: MountEntry,
    keys: readonly string[],
    data: unknown,
  ): boolean {
    const seat = call.seat
    if (!seat?.open) return false
    if (
      data instanceof Uint8Array &&
      mount.batchesWrite() &&
      mount.spells(call.path.virtual) &&
      !keys.some((key) => this.state.writers.held(key))
    )
      return true
    seat.leave()
    return false
  }

  /**
   * Write the files a batch collected on `mount` in one request, and answer
   * what it recorded for each path. The request records into a recorder of
   * its own, as it runs on behalf of every write in the batch; each write
   * takes its own records back where it runs. Mirrors Python's
   * `_flush_batch`.
   */
  private async flushBatch(
    mount: MountEntry,
    files: readonly (readonly [string, Uint8Array])[],
  ): Promise<Map<string, OpRecord[]>> {
    const own: Recorder = { records: [], mountId: null, opLog: null, clock: this.namespace.clock }
    await bindCaller({ ...currentCaller(), recording: own, commandSink: null }, () =>
      mount.batchWrite(files),
    )
    const recorded = new Map<string, OpRecord[]>()
    for (const rec of own.records) {
      const kept = recorded.get(rec.path)
      if (kept === undefined) recorded.set(rec.path, [rec])
      else kept.push(rec)
    }
    return recorded
  }

  /**
   * Drop what a write that threw may have made stale.
   *
   * A write that fails partway may already have changed the store (a
   * paginated delete, a copy that merged some children), so the caches at
   * and below every name it reaches go either way; the node table moves only
   * with a write that landed. The version the line held for each name is
   * kept, so the next write there stays conditioned on what the agent read,
   * and so is each version `lost` marks under them, which a refused
   * conditional write kept: a retry without a read is refused again.
   * Over-dropping costs a refetch. An eviction error is logged, not thrown,
   * so the caller still learns why the write failed. `owners`, for a call
   * that landed after its timeout, holds the mount each name was on when the
   * call started: a name another mount has taken since is that mount's now,
   * so nothing at or under it is touched. Mirrors Python's
   * Dispatcher._evict_failed_write, whose timed-out call is cancelled and
   * never lands late.
   */
  private async evictFailedWrite(
    name: string,
    p: PathSpec,
    dst: PathSpec | null,
    others: readonly [number | string, PathSpec][],
    lost: LostPaths | null,
    owners: ReadonlyMap<string, MountEntry | null> | null = null,
  ): Promise<void> {
    const names = [
      ...(COPY_OPS.has(name) ? [] : [p]),
      ...(dst !== null && DESTINATION_OPS.has(name) ? [dst] : []),
      ...others.map(([, other]) => other),
    ]
    const taken = (target: PathSpec, mount: MountEntry): boolean =>
      owners !== null && owners.get(target.virtual) !== mount
    for (const target of names) {
      try {
        const path = rstripSlash(target.virtual) || '/'
        const mount = this.namespace.tryMountFor(path)
        if (mount === null || taken(target, mount)) continue
        const manager = mount.cacheManager
        const spec = PathSpec.fromStrPath(path)
        const version = manager === null ? null : await manager.readVersion(spec)
        await this.changed(path, FileChangeKind.UNKNOWN, null, { times: false })
        if (manager !== null && version !== null && version !== '') {
          await manager.keepVersion(spec, version)
        }
      } catch (err) {
        logger.debug?.(`evicting after a failed ${name}: ${String(err)}`)
      }
    }
    if (lost === null) return
    for (const key of [...lost.marks.keys()]) {
      const version = lost.version(key)
      const target = names.find((written) => underPath(key, written.virtual))
      if (version === null || target === undefined) continue
      try {
        const mount = this.namespace.tryMountFor(key)
        if (mount === null || taken(target, mount)) continue
        await mount.cacheManager?.keepVersion(PathSpec.fromStrPath(key), version)
      } catch (err) {
        logger.debug?.(`keeping ${key} after a refusal: ${String(err)}`)
      }
    }
  }

  /**
   * What a tree copy changed under `dst`: each entry it wrote. The copy
   * merges into what `dst` already held, so a file it left keeps its cached
   * copy and the version a conditional write needs; the files and
   * directories it wrote are the source's, listed after the copy, so an
   * empty directory it made drops its folder's listing too. Mirrors Python's
   * Dispatcher._settle_tree_copy.
   */
  private async settleTreeCopy(src: PathSpec, dst: PathSpec, observed: number): Promise<void> {
    const mount = this.namespace.tryMountFor(src.virtual)
    if (mount === null) return
    const base = rstripSlash(src.virtual)
    const landing = rstripSlash(dst.virtual)
    for (const virtual of await this.entriesBelow(mount, src.virtual)) {
      await this.changed(landing + virtual.slice(base.length), FileChangeKind.CREATE, null, {
        observed,
      })
    }
  }

  /**
   * Every file and directory at any depth under `root`, through the mount's
   * own listing.
   */
  private async entriesBelow(mount: MountEntry, root: string): Promise<string[]> {
    const found: string[] = []
    const pending = [root]
    for (let directory = pending.pop(); directory !== undefined; directory = pending.pop()) {
      const entries = (await mount.call('readdir', directory)) as string[]
      for (const entry of entries) {
        const child = rstripSlash(entry)
        found.push(child)
        const row = (await mount.call('stat', child)) as FileStat
        if (row.type === FileType.DIRECTORY) pending.push(child)
      }
    }
    return found
  }

  /**
   * A number naming one store object, the same for every mount of it in every
   * workspace, as Python's id() of the store is.
   */
  private storeId(vfs: BaseVFS): number {
    const known = Dispatcher.stores.get(vfs)
    if (known !== undefined) return known
    Dispatcher.storeCount += 1
    Dispatcher.stores.set(vfs, Dispatcher.storeCount)
    return Dispatcher.storeCount
  }

  /**
   * The index kwargs normal dispatch stamps on every registered op, for
   * the dispatcher's own raw registry calls: an indexed backend cannot
   * resolve a nested path without it.
   */
  private indexKwargs(mount: MountEntry | null): OpKwargs {
    const index = mount?.index
    return index !== undefined ? { index } : {}
  }

  /** The policy boundary for an op on a path `mount` owns: the mount's
   * prefix and mode, or for a path above every mount an empty prefix and
   * full write, governed by `/` (`MountModePolicy`). Mirrors Python's
   * Dispatcher._boundary. */
  private boundary(mount: MountEntry | null): Boundary {
    return new Boundary(
      this.policies,
      mount?.prefix ?? '',
      mount?.mode ?? MountMode.WRITE,
      this.sessionId(),
      this.decisions,
      this.access,
      this.caller ?? undefined,
      mount?.vfs.callMachine() ?? undefined,
    )
  }

  /**
   * The dispatcher's own channel for internal walks: the TS twin of Python's
   * Mount.call plus the dispatcher-side duties around it. The
   * same mode fence, index stamping and mount-prefix context normal
   * dispatch applies, plus the boundary's admission and completion for
   * writes (Python's `_MountChannel` holds the same `Boundary`) and the
   * dispatcher's own write invalidation, because a raw mount call
   * runs outside the cache context dispatch establishes, so the cores'
   * invalidation cannot land. Invalidation runs even when the op
   * fails: a missing-path failure means the tree changed under the
   * walk, and the walk's own earlier listing is exactly the entry that
   * must not survive. Only the visibility filter stays off, which is
   * what lets a remnant walk see hidden entries. Every internal
   * backend call in this class routes through here; a bare
   * `callKeyed` outside dispatch is a bug.
   */
  private async fencedCall(
    vfs: BaseVFS,
    mountPrefix: string,
    mode: MountMode,
    name: string,
    spec: PathSpec,
    issuer?: symbol,
    kwargs: OpKwargs = {},
  ): Promise<unknown> {
    const mount = this.namespace.mountFor(spec.virtual)
    const mark = declared(vfs.constructor, name) ?? CALLS.get(name) ?? null
    const write = mark !== null && WRITE_EFFECTS.includes(mark.effect)
    const boundary = new Boundary(
      this.policies,
      mountPrefix,
      mode,
      this.sessionId(),
      this.decisions,
      this.access,
      this.caller ?? undefined,
      vfs.callMachine() ?? undefined,
    )
    if (mark !== null && write) {
      // The same pre-vfs admission a dispatched op answers, with the
      // walk's own child path: the gate that admitted the rmdir judged
      // the directory, not what the cascade found under it, and a
      // policy that protects one of those paths must refuse its
      // deletion exactly as it would refuse a first-class op. The
      // caller folds the denial into its original refusal, so a
      // policy's protection of a hidden path never surfaces as its own
      // denial.
      await boundary.admit(mark, spec, true, {}, issuer)
    }
    // The fence reruns backend ops outside `dispatch`, so the mount's frame
    // has to ride here as on the main path above, or a cascade read answers
    // from the wrong version of a revision-pinned mount. Python's twin gets
    // it from `Mount.call`.
    await mount.ensureReady()
    try {
      const result = await mount.use(() =>
        mount.framed(() =>
          mount.callKeyed(
            name,
            spec,
            [],
            {
              ...this.indexKwargs(mount),
              ...kwargs,
            },
            this.access,
          ),
        ),
      )
      // A deletion is not completed through postVfs, which could only
      // refuse after the entry is gone and strand the cascade.
      return result
    } finally {
      if (write) {
        await this.changed(
          spec.virtual,
          name === 'unlink' || name === 'rmdir' ? FileChangeKind.DELETE : FileChangeKind.UPDATE,
        )
      }
    }
  }

  /**
   * Whether a rename's source stats as a directory.
   *
   * Only a directory can carry hidden content into view, so the reveal
   * refusal probes the source before it fires and lets a file rename
   * pass. An absent source moves nothing (the rename itself reports
   * it); a source the mount cannot classify fails toward refusal, the
   * same stance the pattern arm takes. Mirrors Python's
   * Dispatcher._moved_source_is_dir.
   */
  private async movedSourceIsDir(path: PathSpec, issuer?: symbol): Promise<boolean> {
    let resolved: [BaseVFS, PathSpec, MountMode]
    try {
      resolved = await this.namespace.resolve(path.virtual, false)
    } catch {
      // No mount to ask; classification fails toward refusal.
      return true
    }
    const [vfs, scope, mode] = resolved
    let row: unknown
    try {
      row = await this.fencedCall(
        vfs,
        this.namespace.mountFor(path.virtual).prefix,
        mode,
        'stat',
        scope,
        issuer,
      )
    } catch (err) {
      // An absent source moves nothing; the rename itself reports it.
      if (isMissingPath(err) || isEnotdir(err)) return false
      // Unanswerable classification fails toward refusal.
      return true
    }
    return !(row instanceof FileStat) || row.type === FileType.DIRECTORY
  }

  /**
   * Take a visibly-empty directory's hidden remnants with it.
   *
   * The backend refused the rmdir because entries remain, but when the
   * session's view of the directory is empty the refusal would leak
   * that something invisible exists. A session's mutation may destroy
   * what it cannot see, never learn of it, so the remnants go with the
   * directory through the shared removeRemnants walk; a visible child,
   * or any cascade failure (a mode-protected entry, a visible entry
   * appearing mid-walk), re-raises the backend's refusal. Emptiness is
   * the dispatcher's own readdir pipeline: backend entries merged with the
   * namespace's children (nested mounts, links) and judged by
   * visibility, so a visible child no backend can see keeps the
   * refusal instead of reporting a successful rmdir while the mounted
   * child remains. The namespace's own hidden nodes under the subtree
   * (links, attr overlays) are purged with it, so the removed tree
   * cannot resurface from the node table once the hide lifts.
   */
  private async rmdirRemnants(
    vfs: BaseVFS,
    path: PathSpec,
    mountPrefix: string,
    mode: MountMode,
    refusal: unknown,
    ruleGate: EntryGate | null,
    issuer?: symbol,
  ): Promise<void> {
    const vis = sessionVisibility(this.access)
    if (!hiddenUnder(vis, path.virtual)) throw refusal
    let entries: unknown
    try {
      entries = await this.fencedCall(vfs, mountPrefix, mode, 'readdir', path, issuer)
    } catch {
      // A backend that cannot list (or later, remove) the remnants
      // keeps the original refusal: the dispatcher has no way to take them.
      throw refusal
    }
    if (!Array.isArray(entries)) throw refusal
    const names = entries.map(String)
    const merged = mergeReaddir(
      vis,
      names,
      this.namespace.mountPrefixes(),
      this.namespace,
      path.virtual,
    )
    const visible = (virtual: string): boolean => pathVisible(vis, virtual)
    if (names.length === 0 || visibleBelow(path.virtual, merged, visible)) throw refusal
    const channel: RemnantChannel = {
      readdir: async (at) => {
        const listed = await this.fencedCall(vfs, mountPrefix, mode, 'readdir', at, issuer)
        return Array.isArray(listed) ? listed.map(String) : []
      },
      stat: (at) => this.fencedCall(vfs, mountPrefix, mode, 'stat', at, issuer),
      // The command's path rules judge each deletion too: the gate that
      // admitted the rmdir judged the directory, not what is under it.
      unlink: async (at) => {
        ruleGate?.check(at.virtual)
        await this.fencedCall(vfs, mountPrefix, mode, 'unlink', at, issuer)
      },
      rmdir: async (at) => {
        ruleGate?.check(at.virtual)
        await this.fencedCall(vfs, mountPrefix, mode, 'rmdir', at, issuer)
      },
    }
    try {
      await removeRemnants(channel, visible, path)
    } catch {
      throw refusal
    }
    // The namespace's own nodes under the subtree go with it: a hidden
    // link is invisible to every backend, so the walk above cannot
    // take it, and left in the table it would resurface the removed
    // tree the moment the hide lifts (a link synthesizes its
    // ancestors). Classification proved every link below is hidden --
    // a visible one contributes its child segment to the merged
    // listing above -- so this is the walk's own revalidate-then-
    // destroy applied to the name plane: a link that became visible
    // mid-cascade keeps the refusal like any visible remnant, and the
    // purge also drops the attr overlays of paths the cascade just
    // destroyed, as `rm` does.
    const base = rstripSlash(path.virtual) + '/'
    for (const link of this.namespace.symlinkTargets().keys()) {
      if (link.startsWith(base) && sees(vis, this.namespace, link)) throw refusal
    }
    await this.namespace.purgeUnder(path.virtual)
  }

  /**
   * Whether the node table answers this op instead of a backend.
   *
   * `symlink` and `readlink` always, because a link exists nowhere else.
   * The rest only when the path itself is a link, and then for the same
   * reason the create and the read are the dispatcher's: forwarding reaches a
   * backend that has never heard of the name. A no-follow stat is the
   * read half of that fact (lstat asks for the link's own row, which
   * only the table holds); a following stat never arrives here, since
   * the follow below rewrote it to the target. Mirrors Python's
   * Dispatcher._table_answers.
   */
  private tableAnswers(
    name: string,
    virtual: string,
    kwargs: Record<string, unknown> | undefined,
  ): boolean {
    if (NAMESPACE_TABLE_OPS.has(name)) return true
    if (!LINK_ENTRY_OPS.has(name)) return false
    if (name === 'stat' && kwargs?.nofollow !== true) return false
    return this.namespace.isLink(virtual)
  }

  /**
   * Answer a node-table op at the dispatcher itself, gated like a backend.
   *
   * A symlink is namespace state with no backend behind it, so the dispatcher
   * owns every verb that names one. Admission still fires exactly as for
   * a backend write: the link's turf is the longest mount prefix above it
   * (the same ownership rule the link read filter uses), session grants
   * and both gates run, and the write leaves an OpRecord — a scoped
   * kernel mount refuses exactly like a scoped shell. The turf's mode
   * gates the write too (`MountModePolicy` at the `Boundary`), so a
   * read-only mount or grant answers EROFS for a link exactly as for a
   * file; a link above every mount is bare namespace structure, gated
   * with an empty prefix and governed by `/`. A rename's
   * destination is judged on its own turf, since the endpoints need not
   * share one. Also answers the `unlink`, `rename` and no-follow
   * `stat` of a path the node table holds a link for. Mirrors Python's
   * Dispatcher._namespace_table_op.
   */
  private async tableCall(
    name: string,
    path: PathSpec,
    args: readonly unknown[],
    kwargs: OpKwargs,
    report: OpReport | undefined,
    issuer?: symbol,
  ): Promise<string | FileStat | null> {
    const timer = startOp()
    const mount = this.namespace.tryMountFor(path.virtual)
    const boundary = this.boundary(mount)
    const write = POLICY_WRITE_OPS.has(name)
    const mark = CALLS.get(name)
    if (mark === undefined) throw enotsup('namespace', name, path)
    const signal = this.caller?.fileSignal ?? currentCaller().fileSignal
    await boundary.admit(mark, path, write, { final: name !== 'rename' }, issuer)
    signal?.throwIfAborted()
    let target: string
    let result: string | FileStat | null = null
    if (name === 'unlink') {
      target = this.namespace.readlink(path.virtual) ?? ''
      await this.namespace.unlink(path.virtual)
      await this.touchFolder(path.virtual)
    } else if (name === 'rename') {
      target = this.namespace.readlink(path.virtual) ?? ''
      const dst = args[0]
      if (!(dst instanceof PathSpec)) throw new Error('rename op requires dst')
      // The destination is a create there, gated like the source and on
      // its own turf, the way the backend path gates both ends of a
      // rename. It is then replaced as rename(2) replaces it: any node
      // the table holds at that name (a link, an attr overlay) goes.
      const dstMount = this.namespace.tryMountFor(dst.virtual)
      await this.boundary(dstMount).admit({ ...mark, creates: true }, dst, true, {}, issuer)
      // The name the link moves to must have a directory above it, as for
      // a new link: the table alone would file it under an absent parent
      // and synthesize the directories above it.
      const refusal = await this.parentRefusal(dst, issuer)
      if (refusal !== null) throw refusal
      const kind = this.namespace.isLink(dst.virtual)
        ? null
        : await this.entryType(dst.virtual, issuer)
      if (kind === FileType.DIRECTORY) throw eisdir(dst)
      signal?.throwIfAborted()
      if (kind !== null)
        await this.dispatch('unlink', dst, [], issuer === undefined ? {} : { issuer })
      await this.namespace.unlink(dst.virtual)
      await this.namespace.rename(path.virtual, dst.virtual)
      await this.touchFolder(path.virtual)
      await this.touchFolder(dst.virtual)
    } else if (name === 'symlink') {
      target = String(kwargs.target)
      // symlink(2) refuses an occupied name and a name its parent cannot
      // hold, and the dispatcher is the only place that can tell: the node table
      // sees a link, and a probe sees what a backend holds. Left unchecked,
      // the new node shadowed live data (the bytes stayed, the name read as
      // a link), could bury a mount root, which is the one name a
      // deployment configured, and under an absent parent was an orphan
      // that invented the directories above it.
      const refusal = await this.symlinkRefusal(path, issuer)
      if (refusal !== null) throw refusal
      signal?.throwIfAborted()
      await this.namespace.symlink(path.virtual, target, systemNow())
      await this.touchFolder(path.virtual)
    } else if (name === 'stat') {
      const row = this.namespace.linkStatAt(path.virtual)
      if (row === null) throw enoent(path)
      target = this.namespace.readlink(path.virtual) ?? ''
      result = row
    } else {
      const found =
        this.namespace.readlink(path.virtual) ?? (await this.storeReadlink(path, issuer))
      target = found
      result = found
    }
    record(name, path.virtual, VFSName.RAM, encodeText(target).byteLength, timer)
    memoryAnswered(report)
    return (await boundary.complete(mark, path, write, result, issuer)) as string | FileStat | null
  }

  /**
   * Move the time of the folder a link is made in, removed from or renamed
   * through, as a directory's moves when a name in it changes. Only a store on
   * this host dates the folder: the link is the namespace's alone, so it sends
   * a machine or a service no command, and a folder whose store keeps no time
   * of its own keeps the time it has. Mirrors Python's
   * Dispatcher._touch_folder.
   */
  private async touchFolder(link: string): Promise<void> {
    const trimmed = rstripSlash(link)
    const cut = trimmed.lastIndexOf('/')
    const parent = cut > 0 ? trimmed.slice(0, cut) : '/'
    const mount = this.namespace.tryMountFor(parent)
    if (mount?.vfs.local !== true || !mount.answers('setattr')) return
    try {
      await mount.call('setattr', parent, [], { mtime: nowIso() }, this.access)
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`${parent} keeps its time: ${String(err)}`)
      return
    }
    await this.changed(parent, FileChangeKind.UPDATE, null, { times: false })
  }

  /**
   * What readlink answers where the node table holds no link: the target of a
   * link the path's store reports itself (a host link on a disk mount), else
   * the miss.
   *
   * readlink(2) splits the two misses and callers read them differently:
   * a path that is there but is not a link is EINVAL, and one that is
   * not there at all is ENOENT, which is the code a guest's
   * `except FileNotFoundError` catches. One probe answers all three, on the
   * path a namespace link never takes. Mirrors Python's
   * Dispatcher._store_readlink.
   */
  private async storeReadlink(path: PathSpec, issuer?: symbol): Promise<string> {
    const [present, , row] = await this.occupancy(path, issuer)
    const target = row?.type === FileType.SYMLINK ? row.extra[LINK_TARGET_KEY] : undefined
    if (typeof target === 'string') return target
    throw present ? einval(path) : enoent(path)
  }

  /**
   * Whether anything at all is at `path`, the parent's listing, and the
   * backend's row when that is what settled it.
   *
   * Four channels, asked in the order of what they prove. The namespace
   * goes first: a link, and a directory that exists only because a
   * mount or a link sits below it, are structure no backend can see,
   * and a mount root is the deployment's own configuration. Then the
   * backend's row, which settles a file. A directory row settles
   * nothing, because an API tree synthesizes its directories: a
   * postgres schema lists `tables/` and `views/` before anything has
   * asked whether that schema is there, and a grouping mount stats
   * every path under a live collection as a directory. So a directory
   * is proven the way the hierarchy kit itself proves one, by appearing
   * in its parent's listing, which is also the only way a prefix store
   * can answer for a directory that is nothing but a set of keys.
   * Cannot reuse `resolvePathStat`: that dispatches, and the dispatcher is
   * what dispatch is inside of.
   *
   * The parent's listing comes back beside the answer, null when no probe
   * reached it or it gave none, because a listing with entries in it also
   * proves the parent a directory: a create in a directory that holds
   * anything costs no round trip beyond this one. Mirrors Python's
   * Dispatcher._occupancy.
   */
  private async occupancy(
    path: PathSpec,
    issuer?: symbol,
  ): Promise<[boolean, readonly string[] | null, FileStat | null]> {
    if (this.namespace.isLink(path.virtual)) return [true, null, null]
    if (this.namespace.namespaceStat(path.virtual, sessionVisibility(this.access)) !== null) {
      return [true, null, null]
    }
    const mount = this.namespace.tryMountFor(path.virtual)
    // Only "no mount serves this path" is the absence being probed for.
    if (mount === null) return [false, null, null]
    const resolved = await this.namespace.resolve(path.virtual, false)
    if (normDir(mount.prefix) === normDir(path.virtual)) return [true, null, null]
    let listing: readonly string[] | null
    try {
      const row = (await this.probeRead('stat', resolved, issuer)) as FileStat | null
      if (row !== null && row.type !== FileType.DIRECTORY) return [true, null, row]
      listing = await this.parentListing(path.virtual, issuer)
    } catch (err) {
      if (!(err instanceof PolicyDenied) && !(err instanceof PolicyError)) throw err
      // A channel that refuses to answer is not evidence of absence.
      // Reporting "present" keeps the answer at the EINVAL every miss
      // gave before the split, which asserts nothing the policy is
      // withholding; reporting absence would assert a fact the dispatcher was
      // not allowed to check.
      return [true, null, null]
    }
    return [listing !== null && lists(listing, path.virtual), listing, null]
  }

  /**
   * What symlink(2) answers instead of making a link at `path`.
   *
   * Null when the link can be made. The name must be free (EEXIST) and
   * its parent a directory (`parentRefusal`), both read off the probes
   * `occupancy` makes: a parent whose listing answered with entries is a
   * directory, so only an empty or silent parent is walked, which is the
   * failure path nearly always. Mirrors Python's
   * Dispatcher._symlink_refusal.
   */
  private async symlinkRefusal(path: PathSpec, issuer?: symbol): Promise<FsError | null> {
    const [present, listing] = await this.occupancy(path, issuer)
    if (present) return eexist(path)
    if (listing !== null && listing.length > 0) return null
    return this.parentRefusal(path, issuer)
  }

  /**
   * Refuse a path with a name `mount` cannot hold (`MountEntry.unspelled`), as
   * a walk down it meets that name.
   *
   * The folders above the name answer first, whatever the call: a missing one
   * is ENOENT and a plain file among them ENOTDIR. `mkdir -p` makes those
   * folders, and then names the one it cannot make. Mirrors Python's
   * `_refuse_unspelled`.
   *
   * @param path the refused path, the call's own or its destination
   */
  private async refuseUnspelled(call: Call, mount: MountEntry, path: PathSpec): Promise<void> {
    const name = PathSpec.fromStrPath(mount.unspelled(path.virtual) ?? path.virtual)
    if (call.name !== 'mkdir' || call.kwargs?.parents !== true) {
      const refusal = await this.parentRefusal(name, call.issuer)
      if (refusal !== null) throw isEnotdir(refusal) ? enotdir(path) : enoent(path)
    } else if (name.parent.virtual !== rstripSlash(mount.prefix)) {
      const kwargs = { parents: true, ...(call.issuer && { issuer: call.issuer }) }
      try {
        await this.dispatch('mkdir', name.parent, [], kwargs, undefined, call.caller)
      } catch (err) {
        throw isEexist(err) ? enotdir(name.parent) : err
      }
    }
    mount.requireSpelled(call.name, call.path, call.args, call.kwargs)
  }

  /**
   * The errno the parent chain of a name being created answers.
   *
   * symlink(2) and rename(2) resolve the directory a name goes in before
   * they look at the name: ENOENT when it is absent and ENOTDIR when a
   * non-directory stands anywhere in the chain. The chain is walked
   * upward until something is there, as `destKind` walks a copy's
   * destination, because a store answers a path under a plain file with
   * the same miss as an absent one: the parent itself being a directory
   * is the one clean answer, a directory higher up means the components
   * below it are absent, and anything else is ENOTDIR. Null when the
   * parent is a directory, and when a policy closes a channel, which
   * proves nothing either way. Mirrors Python's
   * Dispatcher._parent_refusal.
   */
  private async parentRefusal(path: PathSpec, issuer?: symbol): Promise<FsError | null> {
    const immediate = parent(norm(path.virtual))
    let node = immediate
    let kind: FileType | null
    try {
      kind = await this.entryType(node, issuer)
      while (kind === null) {
        node = parent(node)
        kind = await this.entryType(node, issuer)
      }
    } catch (err) {
      if (err instanceof PolicyDenied || err instanceof PolicyError) return null
      if (!isEnotdir(err)) throw err
      // A store that sees the file in the chain answers the probe itself
      // with ENOTDIR, which is the verdict.
      kind = FileType.FILE
    }
    if (kind !== FileType.DIRECTORY) return enotdir(path)
    return node === immediate ? null : enoent(path)
  }

  /**
   * The type of what stands at `virtual`, null when nothing does.
   *
   * The channels `occupancy` asks, for a path the walk above a new name
   * reaches: namespace structure and a mount root are directories, then
   * the backend's row, then the path's own entry in its parent's
   * listing, which is how a prefix store holds a directory that is
   * nothing but a set of keys. Mirrors Python's Dispatcher._entry_type.
   */
  private async entryType(virtual: string, issuer?: symbol): Promise<FileType | null> {
    if (virtual === '/') return FileType.DIRECTORY
    if (this.namespace.namespaceStat(virtual, sessionVisibility(this.access)) !== null) {
      return FileType.DIRECTORY
    }
    const mount = this.namespace.tryMountFor(virtual)
    if (mount === null) return null
    if (normDir(mount.prefix) === normDir(virtual)) return FileType.DIRECTORY
    const resolved = await this.namespace.resolve(virtual, false)
    const row = (await this.probeRead('stat', resolved, issuer)) as FileStat | null
    if (row !== null) return row.type
    const listing = await this.parentListing(virtual, issuer)
    return listing !== null && lists(listing, virtual) ? FileType.DIRECTORY : null
  }

  /**
   * The backend listing of the directory `virtual` sits in: null when no
   * mount serves that directory, its backend lists nothing there, or the
   * path has no name to sit in one. Mirrors Python's
   * Dispatcher._parent_listing.
   */
  private async parentListing(virtual: string, issuer?: symbol): Promise<readonly string[] | null> {
    const trimmed = rstripSlash(virtual)
    const cut = trimmed.lastIndexOf('/')
    const name = trimmed.slice(cut + 1)
    if (cut < 0 || name === '') return null
    const above = trimmed.slice(0, cut) || '/'
    if (this.namespace.tryMountFor(above) === null) return null
    const resolved = await this.namespace.resolve(above, false)
    const entries = await this.probeRead('readdir', resolved, issuer)
    return Array.isArray(entries) ? entries.map(String) : null
  }

  /**
   * Run one read op for a probe, or null when it found nothing.
   *
   * The probe reads on the caller's behalf but not at its request, so it
   * meets what the op would at the dispatcher: a path the caller cannot
   * see answers as the walk answers it (`sees`), and a policy that denies
   * `stat` must not be reachable through a readlink. That refusal is
   * raised, not swallowed, because only the caller knows what to answer
   * when a channel goes dark.
   *
   * The index and the path's filetype are the two kwargs that decide
   * which registered op answers, so a probe that omitted them would ask
   * a different question than the dispatcher does and report a rendered path
   * as absent. Python needs no twin of that half: its dispatcher routes
   * through `Mount.call`, which stamps both itself.
   *
   * Args:
   *   name: the function to run, `stat` or `readdir`.
   *   resolved: what the namespace resolved the path to.
   *   issuer: the mark on the op being served, carried to the probe's
   *     gate so the probe is judged as its caller's.
   */
  private async probeRead(
    name: string,
    resolved: [BaseVFS, PathSpec, MountMode],
    issuer?: symbol,
  ): Promise<unknown> {
    const [vfs, scope] = resolved
    const mount = this.namespace.tryMountFor(scope.virtual)
    if (mount === null) return null
    const mark = declared(vfs.constructor, name) ?? CALLS.get(name) ?? null
    if (mark === null) throw enotsup(vfs.name, name, scope)
    const vis = sessionVisibility(this.access)
    if (!sees(vis, this.namespace, scope.virtual)) {
      throw hiddenRefusal(vis, scope.virtual, false, this.namespace.symlinkTargets())
    }
    const boundary = this.boundary(mount)
    await boundary.admit(mark, scope, false, {}, issuer)
    await mount.ensureReady()
    const filetype = getExtension(scope.virtual)
    try {
      const result = await mount.use(() =>
        mount.callKeyed(name, scope, [], {
          ...this.indexKwargs(mount),
          ...(filetype !== null ? { filetype } : {}),
        }),
      )
      return await boundary.complete(mark, scope, false, result, issuer)
    } catch (err) {
      // Final on every channel: a plain file above the path means nothing
      // can be at it or under it, and symlink(2) and readlink(2) answer
      // with this errno.
      if (isEnotdir(err)) throw err
      // The "nothing here" set exactly, plus a backend with no such op:
      // a miss on one channel is not absence on its own, so the caller
      // tries the other.
      if (isMissError(err) || isMissingOp(err, name)) return null
      throw err
    }
  }

  /**
   * Answer an extended-attribute op from the node table.
   *
   * The attributes a caller sets live on the path's node, so they
   * survive on a backend that has no such slot and move with a rename;
   * the backend's own facts are read off its stat on every call and
   * refused to writers with EPERM, the answer for an attribute the
   * filesystem keeps for itself. The listing is sorted, so both hosts
   * and every backend agree on its order. Gated like a setattr: both
   * admission gates fire on the path's turf, and a write needs a
   * writable turf. Mirrors Python's Dispatcher._xattr_op.
   *
   * Args:
   *   name: `getxattr`, `listxattr`, `setxattr` or `removexattr`.
   *   path: the path, already followed unless the caller asked for its
   *     link node itself.
   *   kwargs: `name` for all but listxattr, `value` and the
   *     `create`/`replace` flags for setxattr.
   *   report: the caller's report.
   *   issuer: the mark on the op being served.
   */
  private async answerXattr(
    name: string,
    path: PathSpec,
    kwargs: OpKwargs,
    report: OpReport | undefined,
    issuer?: symbol,
  ): Promise<unknown> {
    const timer = startOp()
    const mount = this.namespace.tryMountFor(path.virtual)
    const boundary = this.boundary(mount)
    const write = POLICY_WRITE_OPS.has(name)
    const mark = CALLS.get(name)
    if (mark === undefined) throw enotsup('namespace', name, path)
    await boundary.admit(mark, path, write, {}, issuer)
    const stat = await this.xattrTarget(mount, path)
    const stored = this.namespace.xattrs(path.virtual)
    const attr = typeof kwargs.name === 'string' ? kwargs.name : ''
    const field = mount?.vfs.statXattrs.get(attr)
    if (field !== undefined) {
      if (write) throw eacces(path.virtual)
      const value = stat?.extra[field]
      if (typeof value !== 'string' || !value) throw noXattr(path.virtual)
      stored.set(attr, new TextEncoder().encode(value))
    }
    let result: Uint8Array | string[] | null = null
    if (name === 'listxattr') {
      result = [...stored.keys()].sort(compareCodePoints)
    } else if (name === 'getxattr') {
      const found = stored.get(attr)
      if (found === undefined) throw noXattr(path.virtual)
      result = found
    } else if (name === 'setxattr') {
      if (kwargs.create === true && stored.has(attr)) throw eexist(path.virtual)
      if (kwargs.replace === true && !stored.has(attr)) throw noXattr(path.virtual)
      const value = kwargs.value instanceof Uint8Array ? kwargs.value : new Uint8Array()
      await this.namespace.setXattr(path.virtual, attr, value)
    } else {
      if (!stored.has(attr)) throw noXattr(path.virtual)
      await this.namespace.removeXattr(path.virtual, attr)
    }
    record(
      name,
      path.virtual,
      VFSName.RAM,
      result instanceof Uint8Array ? result.byteLength : 0,
      timer,
    )
    report?.served(null, null)
    return boundary.complete(mark, path, write, result, issuer)
  }

  /**
   * Answer statfs(2) for a path: the type name and the capacity of the
   * mount that holds it, which is what df reports for that mount. The path
   * must exist, as statfs's own walk requires. The namespace above every
   * mount has no file system behind it, so its type is `-` and its
   * capacity unknown. Mirrors Python's Dispatcher._statfs.
   *
   * Args:
   *   path: the path, already followed.
   *   issuer: the mark on the op being served.
   */
  private async statfs(path: PathSpec, issuer?: symbol): Promise<[string, CapacityResult]> {
    const mount = this.namespace.tryMountFor(path.virtual)
    const boundary = this.boundary(mount)
    const statfs: VfsCall = {
      name: 'statfs',
      effect: Effect.METADATA,
      target: Target.ANY,
      creates: false,
      subtree: false,
    }
    await boundary.admit(statfs, path, false, {}, issuer)
    await this.xattrTarget(mount, path)
    const answer: [string, CapacityResult] =
      mount === null
        ? ['-', { state: CapacityState.UNKNOWN }]
        : [mount.vfs.name, await mount.use(() => mount.vfs.capacity())]
    // A policy may deny the reply as it may any op's; a capacity is no bytes,
    // so a bound has nothing to cap.
    await boundary.complete(statfs, path, false, answer, issuer)
    return answer
  }

  /**
   * Check that an attribute target exists and return its backend stat. A
   * link node's own attributes and a directory that exists only in the
   * namespace have no backend behind them; anything else the backend's
   * stat must find, or the op is ENOENT. Mirrors Python's
   * Dispatcher._xattr_target.
   */
  private async xattrTarget(mount: MountEntry | null, path: PathSpec): Promise<FileStat | null> {
    if (this.namespace.isLink(path.virtual)) return null
    let stat: FileStat | null = null
    let missing: unknown = null
    if (mount !== null) {
      const [, scope] = await this.namespace.resolve(path.virtual, false)
      await mount.ensureReady()
      const filetype = getExtension(scope.virtual)
      try {
        const found = await mount.use(() =>
          mount.callKeyed('stat', scope, [], {
            ...this.indexKwargs(mount),
            ...(filetype !== null ? { filetype } : {}),
          }),
        )
        stat = found instanceof FileStat ? found : null
      } catch (err) {
        if (!isMissingPath(err) && !isEnotdir(err)) throw err
        missing = err
        await this.reconciler.onEnoent(mount, 'stat', path.virtual, err)
      }
    }
    if (stat !== null || this.namespaceResult('stat', path.virtual) instanceof FileStat) return stat
    if (isEnotdir(missing)) throw missing
    throw mount === null ? noMount(path.virtual) : enoent(path.virtual)
  }

  /**
   * Apply attributes natively where the backend can, overlay the rest.
   *
   * A VFS with a registered setattr op applies what it can and
   * returns the residual; residual fields go to the overlay and
   * natively applied ones are dropped from it, so a stale overlay never
   * shadows a fresh backend value. A VFS without the op, and a
   * link path (which has no backend inode), overlay everything. The
   * overlay half is the dispatcher's own write, so it runs inside the same
   * gates as the native half. Mirrors Python's Dispatcher._apply_setattr.
   */
  private async applySetattr(
    mount: MountEntry,
    scope: PathSpec,
    p: PathSpec,
    kwargs: OpKwargs,
  ): Promise<Record<string, number | string>> {
    if (this.namespace.isLink(p.virtual) || !mount.answers('setattr')) {
      // No backend inode answers for the path here, so nothing would
      // refuse a missing one: the overlay would stamp it.
      await this.xattrTarget(mount, p)
      return this.overlaySetattr(p, kwargs)
    }
    const raw = await mount.callKeyed('setattr', scope, [], kwargs, this.access)
    const residual = raw as Record<string, number | string>
    const applied = SETATTR_KEYS.filter(
      (key) => kwargs[key] !== undefined && kwargs[key] !== null && !(key in residual),
    )
    if (applied.length > 0) {
      await this.namespace.dropAttrs(p.virtual, applied)
      await this.changed(p.virtual, FileChangeKind.UPDATE, null, { times: false })
    } else {
      // A backend that applied nothing may not have looked for the path.
      await this.xattrTarget(mount, p)
    }
    if (Object.keys(residual).length > 0) await this.writeOverlay(p.virtual, residual)
    return residual
  }

  /** Store every requested field in the namespace overlay. */
  private async overlaySetattr(
    p: PathSpec,
    kwargs: OpKwargs,
  ): Promise<Record<string, number | string>> {
    const timer = startOp()
    const overlay: Record<string, number | string> = {}
    for (const key of SETATTR_KEYS) {
      const value = kwargs[key]
      if (value !== undefined && value !== null) overlay[key] = value as number | string
    }
    await this.writeOverlay(p.virtual, overlay)
    record('setattr', p.virtual, VFSName.RAM, 0, timer)
    return overlay
  }

  /** Write one overlay entry, converting an ISO mtime to epoch seconds. */
  private async writeOverlay(
    virtual: string,
    fields: Record<string, number | string>,
  ): Promise<void> {
    const { mtime, ...rest } = fields
    await this.namespace.setAttrs(virtual, {
      ...rest,
      ...(mtime !== undefined
        ? { mtime: typeof mtime === 'string' ? new Date(mtime).getTime() / 1000 : mtime }
        : {}),
    })
  }

  /**
   * Time the directories a `mkdir -p` made above its path, as the path
   * itself is timed. After a failure only those that now exist are: a chain
   * is made outermost first, so the first one missing ends it. Mirrors
   * Python's `_date_made`.
   */
  private async dateMade(made: readonly PathSpec[], failed: boolean): Promise<void> {
    for (const spec of made) {
      if (failed) {
        try {
          const [row] = await this.dispatch('stat', spec, [], { fresh: true })
          if (row === null || row === undefined) return
        } catch (err) {
          if (!isFsError(err)) throw err
          logger.debug?.(`mkdir -p stopped at ${spec.virtual}: ${String(err)}`)
          return
        }
      }
      await this.changed(spec.virtual, FileChangeKind.CREATE, null, {
        observed: systemNow(),
      })
    }
  }

  /**
   * Drop what a change to `rawPath` made stale above the store.
   *
   * The mount's caches take it under every mount of its store
   * (`CacheManager.invalidate`); a removal through the dispatcher knows
   * nothing was below the name, so its index is not asked. The overlay times
   * a content write moves go too, under each name: `observed` is the epoch
   * seconds of a content write to record, null for a removal, and `times`
   * false keeps them, for a change that moved no times. `row` is a CREATE's
   * new entry, kept in its parent's listing; null drops that entry. Mirrors
   * Python's Dispatcher._changed.
   */
  private async changed(
    rawPath: string,
    kind: FileChangeKind,
    row: FileStat | null = null,
    options: { observed?: number | null; times?: boolean } = {},
  ): Promise<void> {
    // Directory writes (mkdir/rmdir via tree copies) arrive with a trailing
    // slash; normalize so the parent computation does not invalidate the
    // written directory itself instead of its parent (Python normalizes the
    // same way via PathSpec.mount_path).
    const path = rstripSlash(rawPath) || '/'
    const mount = this.namespace.tryMountFor(path)
    if (mount === null) return
    if (options.times ?? true) await this.namespace.clearTimes(path, options.observed ?? null)
    await mount.cacheManager?.invalidate(path, kind, row, {
      leaf: kind === FileChangeKind.DELETE,
    })
  }

  /**
   * Bind the end of a line to the mounts it started with.
   *
   * The mount table is pinned at the line's start, so a version kept when it
   * ends is judged by the mount that produced it rather than whatever holds
   * the prefix by then. Mirrors Python's Dispatcher.capture_cache_facts.
   */
  captureCacheFacts(): (path: string) => CacheFacts {
    const mounts = new Map(
      this.namespace.mountPrefixes().map((p) => [p, this.namespace.mountFor(p)]),
    )
    return (path) => {
      const prefix = ownerPrefix(mounts.keys(), path)
      const original = prefix === null ? null : mounts.get(prefix)
      const mount = this.namespace.tryMountFor(path)
      return factsOf(original === mount ? mount : null)
    }
  }

  /**
   * Keep the version each path last had on a line that ended; a nested
   * line's keeps only the versions of paths still lost. Mirrors Python's
   * Dispatcher.keep_versions.
   */
  async keepVersions(
    records: readonly OpRecord[],
    cacheFacts: (path: string) => CacheFacts,
    lost: LostPaths | null,
    nested = false,
  ): Promise<void> {
    await keepVersions(this.cache, records, cacheFacts, lost, nested)
  }
}
