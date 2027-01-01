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
import type { FileCacheMixin } from '../../cache/file/mixin.ts'
import { ListingCheckStore } from '../../cache/index/ram.ts'
import type { CacheManager } from '../../cache/manager.ts'
import type { WriteSeat } from '../../cache/write_batch.ts'
import { dispatchStat, readHitADir } from '../../commands/builtin/utils/paths.ts'
import {
  accessBy,
  bindCaller,
  type Caller,
  type CallerDispatchFn,
  callerSignal,
  currentCaller,
  effectivePathMode,
  endsCaller,
  explaining,
  liveCallers,
  liveSessions,
  sessionAccess,
  sessionVisibility,
  whilePaused,
} from '../../context/session_context.ts'
import { ResponseTooLargeError } from '../../core/api/errors.ts'
import {
  confirmMissing,
  ebusy,
  eisdir,
  enoent,
  enotempty,
  enotsup,
  exdev,
  isConfirmedMissing,
  isEacces,
  isEnoent,
  isEnotdir,
  isFsError,
  isMissingPath,
  type MissingPathError,
  walkDeclined,
} from '../../errors/fs.ts'
import { PipeClosed } from '../../io/errors.ts'
import { liveEgress, runWithEgress } from '../../io/gateway.ts'
import { runWithMemory } from '../../io/memory.ts'
import { closeQuietly, ensureStream } from '../../io/stream.ts'
import { type ByteSource, IOResult, type OpReport, PipeStream } from '../../io/types.ts'
import { activeLost, activeRecords, commandRecords, recordingScope } from '../../observe/context.ts'
import type { LostPaths, OpRecord } from '../../observe/record.ts'
import { Boundary } from '../../policy/boundary.ts'
import { METADATA_OPS } from '../../policy/constants.ts'
import { PolicyError } from '../../policy/errors.ts'
import { PolicyDenied } from '../../policy/index.ts'
import type { DryRun, VfsExplanation } from '../../policy/types.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { DESCRIPTOR_ROOTS } from '../../shell/constants.ts'
import type { FileDescription } from '../../shell/descriptors.ts'
import { asyncContextIsolatesTasks } from '../../stdlib/contextvars.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import {
  type CacheFacts,
  FileChangeKind,
  FileStat,
  FileType,
  MetadataFields,
  MountMode,
  PathSpec,
  ReadPolicy,
  type VfsCall,
  VFSName,
  WritePolicy,
} from '../../types.ts'
import { runWithSystemClock, systemNow } from '../../utils/clock.ts'
import { CycleError } from '../../utils/errors.ts'
import { getExtension } from '../../utils/filetype.ts'
import { hiddenUnder } from '../../utils/hidden.ts'
import { mountKey } from '../../utils/key_prefix.ts'
import { getLogger } from '../../utils/log.ts'
import { normDir, ownerPrefix, parent } from '../../utils/path.ts'
import { sliceWindow } from '../../utils/ranges.ts'
import type { VFS } from '../../vfs/base.ts'
import { declared } from '../../vfs/call.ts'
import { WALK_METADATA_FIELDS, WALK_REMAINING_DEPTH } from '../../view/constants.ts'
import { type OpKwargs, type SessionAccess, WalkRows } from '../../view/types.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { keepsVersions } from '../mount/write_policy.ts'
import { Reconciler } from '../reconcile.ts'
import type { DriftQueue } from '../snapshot/drift.ts'
import { Admission } from './admission.ts'
import { sized, sizedTree, visibleEntries } from './answers.ts'
import { AttributeOps } from './attribute_ops.ts'
import { BatchReads } from './batch_reads.ts'
import { boundaryFor } from './boundary.ts'
import { CachedReads } from './cached_reads.ts'
import {
  actingSessionId,
  type Call,
  type DispatcherView,
  isDirectory,
  joined,
  lineNames,
  operands,
  probeAnswer,
  readWindow,
  rendersRead,
  seenHeld,
  unfollowed,
  validateReadWindow,
  wholeRead,
} from './call.ts'
import {
  CALLS,
  COPY_OPS,
  DIRECTORY_OPEN_OPS,
  DISPATCH_READ_OPS,
  DISPATCH_WRITE_OPS,
  MISS_OPS,
  OPENING_OPS,
  POLICY_WRITE_OPS,
  READ_SHORTCUT_OPS,
  READ_STAND_IN_OPS,
  SERIAL_WRITE_OPS,
  UNLINKING_OPS,
  XATTR_OPS,
} from './constants.ts'
import { FullWalk, guardsWalks } from './full_walk.ts'
import { HeldWrites } from './held_writes.ts'
import { UNHELD } from './landing.ts'
import { LinkOps } from './link_ops.ts'
import { NamespaceMerge } from './merge.ts'
import { madeAbove, mkdirOnReadOnly } from './mkdir.ts'
import { observeReads, observeStream } from './observed_reads.ts'
import { carryOpened, losingName, opened, openedPath, writtenFiles } from './opened.ts'
import { PathWalk } from './path_walk.ts'
import { PathProbes } from './probes.ts'
import { sees } from './reader.ts'
import { rmdirRemnants } from './remnants.ts'
import { traceSearch } from './search_batch.ts'
import { SerialWrites, storeKey } from './serial_writes.ts'
import { factsOf, WriteSettler } from './settle.ts'
import { memoryAnswered, primed, served, withMemory } from './stream.ts'
import { judge } from './walk_events.ts'

const logger = getLogger('mirage.workspace.dispatcher.dispatcher')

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

/** Runs a write once the workspace admits it. */
type AdmitWrite = <T>(write: () => Promise<T>) => Promise<T>

/**
 * Route a VFS op to its mount, and keep the file cache and the index in step
 * with what it did.
 *
 * An op passes through parts of its own: the walk of its names (`PathWalk`),
 * what it must pass before a backend is asked (`Admission`), the ops the
 * namespace answers itself (`LinkOps`, `AttributeOps`), what the file cache
 * holds or a batch fetched (`CachedReads`, `BatchReads`), the writes a staged
 * unit keeps (`HeldWrites`), the store's own call, a write's turn at its names
 * (`SerialWrites`) with what it changes beside the store (`WriteSettler`), and
 * the namespace laid over the answer (`NamespaceMerge`). Mirrors Python's
 * `Dispatcher`, whose `caller` argument is a view here (`DispatcherView`).
 */
export class Dispatcher implements DispatcherView {
  private readonly namespace: Namespace
  private readonly cache: FileCacheMixin & VFS
  // The workspace's write admission, which holds a write while a capture
  // reads.
  private readonly admitWrite: AdmitWrite | null
  readonly access: SessionAccess | undefined
  // Who makes the op, when the entry point said so; null reads the
  // async context's, which on the fallback storage folds every live one.
  readonly caller: Caller | null
  readonly reconciler: Reconciler
  readonly heldWrites: HeldWrites
  private readonly merge: NamespaceMerge
  private readonly settler: WriteSettler
  private readonly probes: PathProbes
  private readonly walker: PathWalk
  private readonly admission: Admission
  private readonly links: LinkOps
  private readonly attributes: AttributeOps
  private readonly cached: CachedReads
  private readonly fullWalk: FullWalk
  private readonly writes: SerialWrites
  private readonly batches: BatchReads

  /**
   * Args:
   *   namespace (Namespace): the mount table, links and attributes.
   *   cache (FileCacheMixin & VFS): the workspace's file cache.
   *   drift (DriftQueue | null): the pending fingerprint checks of a strict
   *     restore, which must run before any op can touch a mount: FUSE and
   *     `ws.vfs` reach here without passing Workspace.dispatch.
   *   admitWrite (AdmitWrite | null): runs a write once the workspace admits
   *     it.
   *   of (Dispatcher): the dispatcher this one is a view of, whose parts it
   *     shares.
   *   access (SessionAccess): the session the view is bound to.
   *   caller (Caller | null): the caller the view is bound to.
   */
  constructor(
    namespace: Namespace,
    cache: FileCacheMixin & VFS,
    drift: DriftQueue | null = null,
    admitWrite: AdmitWrite | null = null,
    of?: Dispatcher,
    access?: SessionAccess,
    caller: Caller | null = null,
  ) {
    this.namespace = namespace
    this.cache = cache
    this.admitWrite = admitWrite
    this.access = access
    this.caller = caller
    this.reconciler = of?.reconciler ?? new Reconciler(cache, namespace)
    this.merge = of?.merge ?? new NamespaceMerge(namespace)
    this.settler = of?.settler ?? new WriteSettler(namespace, cache)
    this.probes = of?.probes ?? new PathProbes(namespace)
    this.walker = of?.walker ?? new PathWalk(namespace)
    this.admission = of?.admission ?? new Admission(namespace, drift, this.settler, this.probes)
    this.links = of?.links ?? new LinkOps(namespace, this.settler, this.probes)
    this.attributes =
      of?.attributes ?? new AttributeOps(namespace, this.reconciler, this.settler, this.merge)
    this.cached =
      of?.cached ?? new CachedReads(namespace, cache, this.reconciler, this.walker, this.admission)
    this.fullWalk = of?.fullWalk ?? new FullWalk(namespace)
    this.writes = of?.writes ?? new SerialWrites(namespace, cache, this.settler, this.admission)
    this.batches =
      of?.batches ??
      new BatchReads(
        namespace,
        this.merge,
        this.walker,
        this.admission,
        this.links,
        this.cached,
        this.writes,
      )
    this.heldWrites =
      of?.heldWrites ?? new HeldWrites(namespace, cache, this.writes, this.merge, this)
  }

  /** This dispatcher bound to a session and a caller. */
  private view(access: SessionAccess | undefined, caller: Caller | null): Dispatcher {
    return new Dispatcher(this.namespace, this.cache, null, this.admitWrite, this, access, caller)
  }

  forSession(session: SessionAccess | null): Dispatcher {
    return this.view(sessionAccess(session), this.caller)
  }

  /**
   * This dispatcher run as `caller`: its checks read that caller's
   * session, line, dry run and call, not the async context's. A session
   * a `forSession` view already bound stays its own. Mirrors Python's
   * `caller` keyword on Dispatcher.dispatch.
   */
  private forCaller(caller: Caller): Dispatcher {
    // Without task isolation a caller read off the async context may be
    // another task's, so its session counts only where tasks are isolated;
    // elsewhere the checks keep folding every live session, and what runs
    // below is told the streams the caller has open.
    const access = asyncContextIsolatesTasks
      ? (this.access ?? (caller.session === null ? undefined : sessionAccess(caller.session)))
      : this.access && accessBy(this.access, caller)
    return this.view(access, caller)
  }

  sessionId(): string {
    return this.access?.sessionId ?? actingSessionId()
  }

  /** The dry run the op is part of: the caller's, else the async context's. */
  explaining(): VfsExplanation[] | DryRun | null {
    return this.caller === null ? explaining() : this.caller.explaining
  }

  /** The observation owner known before this call can suspend. */
  readCaller(): Caller | undefined {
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
          this.namespace.registry.policies,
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
        (written.length > 0 || reading.length > 0) &&
        UNLINKING_OPS.has(name) &&
        kwargs?.admit_only !== true
          ? ([
              this.walker.spelled(path, false),
              dst === null ? null : this.walker.spelled(dst, false),
            ] as const)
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
          changes.note(this.walker.spelled(spec))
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
        .map((p) => this.walker.spelled(p)),
    )
    for (const file of written) {
      const target = this.walker.followed(file.where.virtual)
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
    const admitOnly =
      (name === 'write' || name === 'stat' || name === 'rename') && kwargs?.admit_only === true
    if (admitOnly) {
      kwargs = { ...kwargs }
      delete kwargs.admit_only
    }
    const directory = name === 'before_full_walk' && kwargs?.directory === true
    if (directory) {
      kwargs = { ...kwargs }
      delete kwargs.directory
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
      const offered = await this.batches.readMany(
        [path, ...(paths ?? [])],
        issuer,
        caller,
        {
          ...(first_lines === undefined ? {} : { firstLines: first_lines }),
          ...(last_lines === undefined ? {} : { lastLines: last_lines }),
        },
        requestedMetadata(kwargs as OpKwargs | undefined, path),
        this,
      )
      return [offered, new IOResult()]
    }
    if (name === 'batch_read') {
      const { paths, stats, hold } = (kwargs ?? {}) as {
        paths?: PathSpec[]
        stats?: Map<string, FileStat>
        hold?: boolean
      }
      const batch = await this.batches.batchRead(
        [path, ...(paths ?? [])],
        issuer,
        caller,
        stats ?? new Map(),
        hold ?? true,
        this,
      )
      return [batch, new IOResult()]
    }
    const prune = name === 'files_containing' && kwargs?.prune === true
    const grouped = name === 'search_files'
    const searchPrune = grouped && kwargs?.prune === true
    // A policy installed during admission or mount setup must also
    // invalidate permission to skip omitted files.
    const searchPolicyGeneration = grouped ? this.namespace.registry.policies.generation : null
    if (prune || (grouped && kwargs !== undefined && 'prune' in kwargs)) {
      kwargs = { ...kwargs }
      delete kwargs.prune
    }
    await this.admission.prepare(this)
    // With no walk guard on any mount, no path reaches one to ask.
    if (
      name === 'before_full_walk' &&
      !this.namespace.mountPrefixes().some((p) => {
        const mount = this.namespace.mountFor(p)
        return guardsWalks(mount.vfs, this.fullWalk.bound(mount, this))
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
    const call = await this.walker.walk(
      name,
      path,
      args,
      kwargs,
      gate,
      report,
      issuer,
      caller,
      this,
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
    call.directory = directory
    call.seat = name === 'write' ? seat : null
    if (!admitOnly) await this.admission.refuseRename(call)
    if (report) report.path = call.path.virtual
    if (retained !== undefined) {
      return [await this.cached.judgeHeld(call, retained as Uint8Array | FileStat), new IOResult()]
    }
    if (admitOnly) {
      this.walker.follow(call)
      if (name === 'stat') {
        const serving = this.namespace.tryMountFor(call.path.virtual)
        if (report && serving !== null) {
          report.store = storeKey(serving, call.path.virtual)
        }
        memoryAnswered(report)
        return [null, new IOResult()]
      }
      const owner = this.namespace.tryMountFor(call.path.virtual)
      if (owner === null) throw enoent(call.path)
      const mark = CALLS.get(name)
      if (mark === undefined) throw new Error(`missing ${name} call definition`)
      if (name === 'rename') await this.admission.refuseCrossMount(call, owner)
      await this.admission.admit(call, boundaryFor(this.namespace, owner, this), mark)
      await this.admission.refuseEscapes(call, owner)
      memoryAnswered(report)
      return [null, new IOResult()]
    }
    if (this.links.answers(name, call.path.virtual, call.kwargs)) {
      return [
        this.merge.onDevice(
          name,
          call.path.virtual,
          await this.links.run(
            name,
            call.path,
            call.args ?? [],
            call.kwargs ?? {},
            report,
            this,
            issuer,
          ),
        ),
        new IOResult(),
      ]
    }
    this.walker.follow(call)
    if (report) report.path = call.path.virtual
    await this.walker.walkOperands(call)
    if (XATTR_OPS.has(name)) {
      return [
        await this.attributes.answerXattr(name, call.path, call.kwargs ?? {}, report, this, issuer),
        new IOResult(),
      ]
    }
    if (name === 'statfs')
      return [await this.attributes.statfs(call.path, this, issuer), new IOResult()]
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
      (owner === null || !guardsWalks(owner.vfs, this.fullWalk.bound(owner, this)))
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
          (await this.namespace.registry.policies.wantsFor('postVfs', this.sessionId())))) ||
      (READ_STAND_IN_OPS.has(name) && (await this.cached.holds(call, owner)))
    ) {
      memoryAnswered(report)
      return [null, new IOResult()]
    }
    if (call.warm) {
      const held = await this.cached.holds(call, owner)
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
          this.namespace.registry.policies,
          owner.prefix,
          undefined,
          this.sessionId(),
          this.namespace.registry.decisions,
          this.access,
          this.caller ?? undefined,
          owner.vfs.callMachine() ?? undefined,
        )
      : boundaryFor(this.namespace, owner, this)
    const levelState =
      name === 'read_tree' && kwargs?.level === true && owner !== null && owner.index.ttl <= 0
        ? {
            policies: this.namespace.registry.policies.generation,
            mounts: this.namespace.registry.version,
            count: this.namespace.registry.changes.count,
            links: this.namespace.symlinkTargets(),
            version: owner.vfs.listingStatVersion(),
          }
        : undefined
    if (owner !== null) {
      const across = this.admission.copyTarget(call, owner)
      if (across === null) await this.admission.refuseCrossMount(call, owner)
      if (await this.admission.declines(call)) {
        if (across !== null) throw exdev(call.path)
        if (name === 'files_containing' || grouped) return [null, new IOResult()]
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
      await this.admission.admit(call, boundary, admitted)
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
        await this.writes.copyAcross(call, owner, across)
        await boundary.complete(mark, call.path, call.write, null, call.issuer)
        return [null, new IOResult()]
      }
    }
    let resolved: [VFS, PathSpec, MountMode]
    try {
      resolved = await this.namespace.resolve(call.path.virtual, false)
    } catch (err) {
      return [
        this.merge.onDevice(name, call.path.virtual, await this.answerUnmounted(call, err)),
        new IOResult(),
      ]
    }
    const [vfs, resolvedScope] = resolved
    // resolve() above already threw for a path outside every mount, so
    // this lookup cannot miss.
    const mount = this.namespace.mountFor(call.path.virtual)
    const scope = (name === 'readdir' ? mount.globScope(call.path) : null) ?? resolvedScope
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
        await this.admission.refuseUnspelled(call, mount, named)
    }
    const held = call.caller?.stage ?? null
    const stage = mount.write === WritePolicy.STAGED && held?.open === true ? held : null
    if (stage !== null) {
      const answered = await this.heldWrites.serve(call, mount, stage, boundary, mark)
      if (answered !== UNHELD) return [answered, new IOResult()]
    }
    const cached = await this.cached.serve(call, mount, boundary, mark)
    if (cached !== null) return [seenHeld(stage, call, unfollowed(call, cached)), new IOResult()]
    let result: unknown
    if (searchPolicyGeneration !== null || name === 'files_containing') {
      const collect = () => this.perform(name, call, mount, scope, boundary, mark)
      if (searchPolicyGeneration !== null) {
        const batch = await traceSearch(name, () =>
          this.batches.fileBatch(call, mount, searchPrune, searchPolicyGeneration, collect),
        )
        return [batch, new IOResult()]
      }
      result = await traceSearch(name, collect)
    } else result = await this.perform(name, call, mount, scope, boundary, mark)
    if (levelState !== undefined && result != null) {
      // Recheck the listed directory before each use. A link above
      // it can redirect the walk without touching the old target.
      const listed = [call.path.virtual]
      const vis = call.vis
      const session = this.sessionId()
      const codedOnly = call.ruleGate !== null
      const allowsReuse = async () =>
        !(await this.namespace.registry.policies.wantsFor('preVfs', session, codedOnly)) &&
        !(await this.namespace.registry.policies.wantsFor('postVfs', session))
      // Check identities synchronously on the caller's final turn. A session
      // or policy can change after the async check resolves.
      const current = () => {
        if (
          this.namespace.registry.policies.generation !== levelState.policies ||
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

  /** Make the call on the backend and settle what it changed. */
  private async perform(
    name: string,
    call: Call,
    mount: MountEntry,
    scope: PathSpec,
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
        ? ([
            changes.count,
            this.namespace.registry.policies.generation,
            this.namespace.symlinkTargets(),
          ] as const)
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
    let answer: unknown
    try {
      const [ran, records] = await commandRecords(async (mine) => {
        const run = () =>
          call.fresh ? this.freshCall(call, mount, scope) : this.callBackend(call, mount, scope)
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
      answer = ran
      if (call.readRecords.length === 0) call.readRecords = records
    } catch (err) {
      if (isEnoent(err) && MISS_OPS.has(name))
        mount.cacheManager?.observeMiss(call.path, call.caller)
      if (settles) {
        await this.settler.evictFailedWrite(
          name,
          call.path,
          call.dst,
          operands(name, call.args, call.kwargs),
          activeLost(),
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
          this.namespace.registry.policies.generation === generation &&
          this.namespace.symlinkTargets() === links &&
          !changes.reachedSince(count, [virtual]) &&
          this.batches.canConfirmMissing(call, mount)
        if (
          (missing === null ||
            (missing.path.virtual === virtual && missing.path.vfsPath === scope.vfsPath)) &&
          !(name === 'read' && this.cached.filler(call, mount) !== null) &&
          !(await this.namespace.registry.policies.wantsFor('preVfs', this.sessionId())) &&
          !(await this.namespace.registry.policies.wantsFor('postVfs', this.sessionId())) &&
          current()
        ) {
          throw confirmMissing(call.typed, current)
        }
      }
      throw err
    }
    let result = this.merge.filter(call, answer)
    if (settles) {
      await this.settler.settleWrite(
        name,
        call.path,
        call.dst,
        call.args ?? [],
        operands(name, call.args, call.kwargs),
        call.vis,
        answer,
      )
    }
    await this.dateMade(made, false)
    if (!CALLS.has(name)) result = this.merge.customAnswer(call, mount, result)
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
        name === 'stat' ? this.merge.filter(call, await this.callBackend(call, mount, scope)) : null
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
          const observed = observeStream(call, mount, result as AsyncIterable<Uint8Array>)
          await observed.next()
          result = observed
        }
      } else observeReads(call, mount, result instanceof Uint8Array && result.byteLength > 0)
    }
    return result
  }

  /**
   * A read that refuses a directory with GNU's EISDIR, at the path it was
   * handed.
   *
   * A store answers a read of a directory in its own voice: ENOENT from a
   * keyed store, whose directory is a set of keys rather than an object, an
   * opaque error or no bytes from some drivers. So a read that fails or
   * answers no bytes asks whether its path is a directory (`readHitADir`),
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
   * own answer rather than a store's, so it stands, and so does the end of a
   * stopped line's read. A dry run asks the gates only, so it probes nothing.
   * Mirrors Python's Dispatcher._read_hit_a_dir.
   */
  private async readHitADir(path: PathSpec, err: unknown): Promise<boolean> {
    if (
      this.explaining() !== null ||
      err instanceof PolicyDenied ||
      err instanceof PolicyError ||
      endsCaller(err) ||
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
    const bare = boundaryFor(this.namespace, null, this)
    const mark = CALLS.get(call.name)
    if (mark === undefined) throw enotsup('namespace', call.name, call.path)
    if (call.name === 'setattr' && isMissingPath(err)) {
      await bare.admit(mark, call.path, true, {}, call.issuer)
      const stored = await this.attributes.overlaySetattr(call.path, call.kwargs ?? {})
      memoryAnswered(call.report)
      await bare.complete(mark, call.path, true, stored, call.issuer)
      return stored
    }
    let fallback = isMissingPath(err)
      ? this.merge.namespaceAnswer(call.name, call.path.virtual, call.vis)
      : null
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
  private async streams(call: Call, mount: MountEntry): Promise<boolean> {
    const [offset, size] = readWindow(call.kwargs)
    if (
      !call.stream ||
      offset !== 0 ||
      size !== null ||
      !mount.vfs.supports('read') ||
      rendersRead(call, mount)
    ) {
      return false
    }
    // A live pipe answers what its writer has sent, and a bounded reader
    // leaves the rest for the next: collecting it whole would wait for the
    // writer to close. Its bytes come from the line's own writer, whose reads
    // met the gates already.
    if (mount.holdsLivePipe(call.path.virtual, this.access)) return true
    return !(await this.namespace.registry.policies.wantsFor('postVfs', this.sessionId()))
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
        () => !rendersRead(call, mount),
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

  /**
   * Run a fresh stat under its path's writer hold, so no local write to the
   * path lands between the backend's answer and its reconcile; the reconcile
   * runs to its end under the hold. Mirrors Python's Dispatcher._fresh_call.
   */
  private async freshCall(call: Call, mount: MountEntry, scope: PathSpec): Promise<unknown> {
    return await this.writes.hold(mount, call.path.virtual, () =>
      this.callBackend(call, mount, scope),
    )
  }

  /**
   * Run the op on its mount and stamp what it moved.
   *
   * Mirrors Python's Dispatcher._call.
   */
  private async callBackend(call: Call, mount: MountEntry, scope: PathSpec): Promise<unknown> {
    const { name, path: p, kwargs, report } = call
    const { vfs } = mount
    const mountPrefix = mount.prefix
    const filler = this.cached.filler(call, mount)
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
      ...(kwargs?.index === undefined ? { index: mount.index } : {}),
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
      const onMiss = await this.admission.admitDirectoryDepth(call, mount, scope, advice.depth)
      if (onMiss !== null) fullKwargs[WALK_REMAINING_DEPTH] = onMiss
    }
    const fullArgs = (call.args ?? []).map(keyed)
    // A fill keeps the token its backend records with the read; a read
    // outside a line (FUSE, ws.vfs) records into a scope of its own for that.
    const recorded = <T>(fill: () => Promise<T>): Promise<T> =>
      filler !== null && activeRecords() === undefined
        ? recordingScope(fill, null, this.namespace.clock).then(([value]) => value)
        : fill()
    let result
    try {
      if (await this.streams(call, mount)) {
        return await recorded(() => this.openStream(call, mount, scope, filler))
      }
      const run = (opKwargs: OpKwargs, onCall?: (call: Promise<unknown>) => void) =>
        mount.use(() =>
          mount.framed(() => {
            const pending = Promise.resolve(
              mount.callKeyed(name, scope, fullArgs, opKwargs, this.access),
            )
            onCall?.(pending)
            return pending
          }, call.egress),
        )
      if (name === 'setattr') {
        result = await this.attributes.applySetattr(mount, p, fullKwargs, this)
      } else if (filler !== null) {
        const kept = await recorded(() =>
          filler.fill(
            p,
            () => run(wholeRead(fullKwargs)),
            () => !rendersRead(call, mount),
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
        result = await this.writes.run(call, mount, fullArgs, (onCall) => run(fullKwargs, onCall))
      } else if (
        name === 'read_tree' &&
        fullKwargs.level === true &&
        mount.index.ttl <= 0 &&
        (this.namespace.registry.descendantMounts(call.path.virtual).length > 0 ||
          (await this.namespace.registry.policies.wantsFor('postVfs', this.sessionId())))
      ) {
        // A single backend cannot see nested mounts or judge
        // each child's stat through the session's policies.
        result = null
      } else if (
        name === 'before_full_walk' &&
        call.directory !== true &&
        !(await isDirectory(mount, p))
      ) {
        result = null
      } else if (name === 'before_full_walk' && !vfs.supports(name)) {
        await this.fullWalk.files(mount, call)
        result = null
      } else {
        if (name === 'before_full_walk') fullKwargs.files = await this.fullWalk.files(mount, call)
        if (lineNames(call, this.caller)) await this.reconciler.reconcileRead(mount, p.virtual)
        const answered = probeAnswer(call, mount)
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
          !(await this.namespace.registry.policies.wantsFor(
            'preVfs',
            this.sessionId(),
            call.ruleGate !== null,
          )) &&
          !(await this.namespace.registry.policies.wantsFor('postVfs', this.sessionId()))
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
        if (name === 'stat')
          result = await this.merge.statRow(call, mount, await sized(mount, p, result))
        else if (name === 'read_tree' && result instanceof Map) {
          result = await sizedTree(mount, p, result as Map<string, FileStat>)
        }
      }
    } catch (err) {
      const code = (err as { code?: string }).code
      if (name === 'rmdir' && (code === 'ENOTEMPTY' || code === 'EEXIST')) {
        await rmdirRemnants(this.namespace, this.settler, mount, call, err)
        result = null
      } else {
        const missing = isMissingPath(err) || isEnotdir(err)
        const fallback = !missing
          ? null
          : name === 'stat'
            ? await this.merge.statRow(call, mount, null)
            : this.merge.namespaceAnswer(name, p.virtual, call.vis)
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
    return result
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
      await this.settler.changed(spec.virtual, FileChangeKind.CREATE, null, {
        observed: systemNow(),
      })
    }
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
