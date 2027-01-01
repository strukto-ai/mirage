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

import type { CacheManager } from '../../cache/manager.ts'
import { ConcurrencyLimiter } from '../../concurrency/limiter.ts'
import {
  bindCaller,
  type Caller,
  currentCaller,
  sessionVisibility,
  whilePaused,
} from '../../context/session_context.ts'
import { confirmMissing, isFsError, MissingPathError } from '../../errors/fs.ts'
import { posixPhrase } from '../../errors/posix.ts'
import { SearchIndexError } from '../../errors/types.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import {
  activeRecords,
  record,
  recordingScope,
  revisionFor,
  setMountContext,
  startOp,
} from '../../observe/context.ts'
import type { Boundary } from '../../policy/boundary.ts'
import { compareComponents, rstripSlash, stripSlash } from '../../stdlib/str.ts'
import {
  type FileEntry,
  FileStat,
  FileType,
  MetadataFields,
  PathSpec,
  ReadPolicy,
  type VfsCall,
} from '../../types.ts'
import { CycleError } from '../../utils/errors.ts'
import { getExtension } from '../../utils/filetype.ts'
import { hiddenUnder } from '../../utils/hidden.ts'
import { underPath } from '../../utils/key_prefix.ts'
import { getLogger } from '../../utils/log.ts'
import { normDir } from '../../utils/path.ts'
import { declared } from '../../vfs/call.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { keepsVersions } from '../mount/write_policy.ts'
import { READ_AHEAD_BYTES, READ_AHEAD_HELD } from '../planner/constants.ts'
import type { Admission } from './admission.ts'
import { sized, withoutContent } from './answers.ts'
import { boundaryFor } from './boundary.ts'
import type { CachedReads } from './cached_reads.ts'
import {
  type Call,
  type DispatcherView,
  lineNames,
  probeAnswer,
  rendersRead,
  type SearchAnswer,
} from './call.ts'
import { CALLS } from './constants.ts'
import type { LinkOps } from './link_ops.ts'
import type { NamespaceMerge } from './merge.ts'
import { writtenFiles } from './opened.ts'
import type { PathWalk } from './path_walk.ts'
import { answered, fillAlone, fitsReadAhead } from './read_ahead.ts'
import { ReadBatch } from './read_batch.ts'
import { sees } from './reader.ts'
import { BatchCollector, FileBatch, type PageOrder, SearchCursor } from './search_batch.ts'
import type { SerialWrites } from './serial_writes.ts'
import type { HeldFile, SearchPage } from './types.ts'

const logger = getLogger('mirage.workspace.dispatcher.batch_reads')

/**
 * Files read together: what a command's next reads will want, fetched in
 * few requests, and each file admitted as its own read would be.
 * Mirrors Python's `BatchReads`.
 */
export class BatchReads {
  constructor(
    private readonly namespace: Namespace,
    private readonly merge: NamespaceMerge,
    private readonly walker: PathWalk,
    private readonly admission: Admission,
    private readonly links: LinkOps,
    private readonly cached: CachedReads,
    private readonly writes: SerialWrites,
  ) {}

  /** Admit explicit reads before any grouped request to the mount. */
  async readMany(
    paths: readonly PathSpec[],
    issuer: symbol | undefined,
    caller: Caller | undefined,
    options: { firstLines?: number; lastLines?: number },
    metadataFields: MetadataFields,
    view: DispatcherView,
  ): Promise<FileBatch | SearchCursor | null> {
    const generation = this.namespace.registry.policies.generation
    const first = paths[0]
    if (
      first === undefined ||
      caller === undefined ||
      view.explaining() !== null ||
      (await this.namespace.registry.policies.wantsFor('preVfs', view.sessionId())) ||
      (await this.namespace.registry.policies.wantsFor('postVfs', view.sessionId()))
    )
      return null
    await this.admission.prepare(view)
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
      const call = await this.batchReadCall(path, mount, caller, issuer, mark, view)
      if (call !== null) admitted.set(path.virtual, call)
    }
    const call = admitted.values().next().value
    const names = [...admitted.keys()]
    if (
      call === undefined ||
      this.namespace.registry.policies.generation !== generation ||
      names.some(
        (name) =>
          mount.retiring ||
          this.namespace.tryMountFor(name) !== mount ||
          !this.batchReadable(name, mount, caller, view),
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
   * meets it itself. Mirrors Python's BatchReads.batch_read.
   */
  async batchRead(
    typed: readonly PathSpec[],
    issuer: symbol | undefined,
    caller: Caller | undefined,
    stats: ReadonlyMap<string, FileStat>,
    hold: boolean,
    view: DispatcherView,
  ): Promise<ReadBatch> {
    if (
      view.explaining() !== null ||
      (await this.namespace.registry.policies.wantsFor('preVfs', view.sessionId()))
    ) {
      return new ReadBatch()
    }
    await this.admission.prepare(view)
    const gate = view.caller?.ruleGate ?? null
    const changes = this.namespace.registry.changes
    const count = changes.count
    const generation = this.namespace.registry.policies.generation
    const access = view.access
    const vis = access?.visibility ?? null
    const links = this.namespace.symlinkTargets()
    const judged = await this.namespace.registry.policies.wantsFor('postVfs', view.sessionId())
    let holdable = false
    const alone: number[] = []
    const reading = caller ?? view.caller ?? currentCaller()
    const redirected = new Set(
      writtenFiles(reading).map((file) => this.walker.followed(file.where.virtual)),
    )
    const stage = reading.stage?.open === true ? reading.stage : null
    const batches = new Map<string, [MountEntry, CacheManager, PathSpec[]]>()
    const toHold = new Map<string, [MountEntry, [PathSpec, Call][]]>()
    for (const path of typed) {
      let call: Call
      try {
        call = await this.walker.walk('read', path, [], {}, null, undefined, issuer, caller, view)
        this.walker.follow(call)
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
      const manager = this.cached.filler(call, mount)
      if (mount.vfs.local || (mount.vfs.cachesReads && !mount.cachesReads) || manager === null) {
        if (
          !judged &&
          manager === null &&
          !redirected.has(this.walker.spelled(path)) &&
          !this.links.answers('read', call.path.virtual, {}) &&
          !rendersRead(call, mount) &&
          mount.vfs.supports('read') &&
          !mount.holdsLivePipe(call.path.virtual, view.access)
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
      for (const [name, file] of await this.readHeld(mount, pairs, stats, heldBytes, view)) {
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
          ? () =>
              this.namespace.registry.policies.generation === generation &&
              (access?.visibility ?? null) === vis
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
            !manager.heldAhead(p) &&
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
            ? manager.fill(p, () => answered(answers, p.virtual), undefined, { ahead: true })
            : fillAlone(manager, mount, p, limiter, view.access),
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

  /** Capture freshness before running a grouped search or read. */
  async fileBatch(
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
      !mount.holdsLivePipe(scope, call.view.access) &&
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
      const cursor = new SearchCursor(pages, (rows, after) =>
        this.heldBatch(answer, rows, call.view, after),
      )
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
      this.namespace.registry.policies.generation === policyGeneration &&
      sessionVisibility(call.view.access) === call.vis &&
      !mount.retiring &&
      this.namespace.tryMountFor(scope) === mount &&
      !(await this.namespace.registry.policies.wantsFor('preVfs', call.view.sessionId())) &&
      !(await this.namespace.registry.policies.wantsFor('postVfs', call.view.sessionId()))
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
    return await this.heldBatch(answer, result, call.view)
  }

  /**
   * Hold the rows of one answer, or of one page of it, for the walk. `after`
   * is the rows before a page, which its rows must follow: a page has let
   * earlier files go unread, so a row that breaks the index's promise cannot
   * be repaired and fails the search.
   */
  private async heldBatch(
    answer: SearchAnswer,
    result: readonly (FileEntry | MissingPathError)[],
    view: DispatcherView,
    after?: PageOrder,
  ): Promise<FileBatch | null> {
    const { call, mount, explicit, scope, prefix, version, links, count, searcher, covering } =
      answer
    const { policyGeneration } = answer
    const changes = this.namespace.registry.changes
    const held = new Map<string, FileEntry | MissingPathError | null>()
    // The host may have hidden more since the search began.
    const vis = sessionVisibility(view.access)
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
        (!mount.vfs.searchCoversTree ||
          this.namespace.registry.policies.generation !== policyGeneration)
      )
        return false
      const caller = currentCaller()
      const stage = caller.stage
      return (
        complete &&
        (!explicit || this.namespace.registry.policies.generation === policyGeneration) &&
        caller.session === searcher &&
        sessionVisibility(view.access) === call.vis &&
        underPath(virtual, scope) &&
        this.namespace.tryMountFor(virtual) === mount &&
        !mount.retiring &&
        this.namespace.symlinkTargets() === links &&
        ((path === undefined && after !== undefined) || unchangedWithinScope(virtual)) &&
        (path === undefined
          ? stage?.open !== true || stage.under(virtual).length === 0
          : this.batchReadable(virtual, mount, caller, view))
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
      const caller = view.readCaller()
      if (
        caller === undefined ||
        readMark === undefined ||
        view.explaining() !== null ||
        (await this.namespace.registry.policies.wantsFor('preVfs', view.sessionId())) ||
        (await this.namespace.registry.policies.wantsFor('postVfs', view.sessionId()))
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
          (await this.batchReadCall(path, mount, caller, undefined, mark, view)) === null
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
      if (
        (await fetchingCaller()) === null ||
        this.namespace.registry.policies.generation !== generation
      )
        return []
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
      const generation = this.namespace.registry.policies.generation
      const caller = await fetchingCaller()
      if (caller === null || readMark === undefined) {
        unread.clear()
        return
      }
      unread.delete(first.virtual)
      const names = await window(first, caller, readMark, ahead, generation)
      // Awaiting the window yields, so the generation is compared once more
      // right before the mount is asked.
      if (names.length === 0 || this.namespace.registry.policies.generation !== generation) return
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
      const answer = await this.batchHit('read', path, entry, mount, candidatesCurrent, view, move)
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
      const answer = await this.batchHit('read', path, entry, mount, current, view)
      return answer instanceof Uint8Array ? answer : null
    }

    const stat = async (path: PathSpec): Promise<FileStat | null> => {
      const entry = held.get(path.virtual)
      if (entry == null || (!(entry instanceof MissingPathError) && entry.stat === undefined))
        return null
      const answer = await this.batchHit('stat', path, entry, mount, candidatesCurrent, view)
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
    const found: string[] = []
    for (const [virtual, entry] of held) {
      if (entry instanceof MissingPathError) continue
      paths.add(virtual)
      const described = entry?.stat !== undefined || entry?.content !== undefined
      if (described && unchangedWithinScope(virtual)) found.push(virtual)
    }
    // What a search found is there, whichever of it the walk reads, so no
    // stored listing may leave it out. A batch read observes its own rows.
    if (!explicit) await mount.observeHits(found)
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
    view: DispatcherView,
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
      this.links.answers('read', virtual, {}) ||
      gate?.scopes(virtual) === true ||
      !this.batchReadable(virtual, mount, caller, view)
    )
      return null
    try {
      const call = await this.walker.walk(
        'read',
        path,
        [],
        { filetype: null },
        gate,
        undefined,
        issuer,
        caller,
        view,
      )
      this.walker.follow(call)
      if (call.path.virtual !== virtual || rendersRead(call, mount)) return null
      await this.admission.refuseCrossMount(call, mount)
      await this.admission.admit(call, boundaryFor(this.namespace, mount, view), mark)
      return call
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.('read-ahead passes over ' + virtual, err)
      return null
    }
  }

  /** Whether the mount's stored bytes can answer this path now. */
  private batchReadable(
    virtual: string,
    mount: MountEntry,
    caller: Caller,
    view: DispatcherView,
  ): boolean {
    const stage = caller.stage
    return (
      sees(sessionVisibility(view.access), this.namespace, virtual) &&
      this.storedBatchPath(virtual) &&
      !mount.revisions.has(virtual) &&
      revisionFor(virtual) === null &&
      !mount.holdsLivePipe(virtual, view.access) &&
      !this.writes.held(mount, virtual) &&
      !this.batchRedirected(virtual, caller) &&
      (stage?.open !== true || stage.under(virtual).length === 0)
    )
  }

  /** Whether a stored-key miss would be the namespace's answer too. */
  canConfirmMissing(call: Call, mount: MountEntry): boolean {
    const path = call.typed
    const virtual = call.path.virtual
    const caller = currentCaller()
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
      sessionVisibility(call.view.access) === call.vis &&
      this.namespace.namespaceStat(virtual, call.vis) === null &&
      this.batchReadable(virtual, mount, caller, call.view) &&
      !this.writes.heldAround(mount, virtual) &&
      !(call.name === 'read' && rendersRead(call, mount))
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
      if (underPath(this.walker.followed(file.where.virtual), virtual)) return true
    }
    return caller.outputFile !== null && underPath(this.walker.followed(caller.outputFile), virtual)
  }

  /** Use a retained value through the ordinary per-file boundary. */
  private async batchHit(
    name: 'read' | 'stat',
    path: PathSpec,
    entry: FileEntry | MissingPathError,
    mount: MountEntry,
    current: (path?: PathSpec) => boolean,
    view: DispatcherView,
    move = false,
  ): Promise<unknown> {
    if (!current(path)) return null
    const caller = currentCaller()
    const paused = whilePaused(caller)
    if (paused !== null) await paused
    await this.admission.prepare(view)
    const call = await this.walker.walk(
      name,
      path,
      undefined,
      name === 'read' ? { filetype: null } : undefined,
      name === 'read' ? caller.ruleGate : null,
      undefined,
      undefined,
      view.readCaller(),
      view,
    )
    if (
      call.path.virtual !== path.virtual ||
      !current(path) ||
      (name === 'read' && !mount.vfs.supports('read')) ||
      (name === 'stat' &&
        ((mount.read.policy === ReadPolicy.FRESH && lineNames(call, caller)) ||
          probeAnswer(call, mount) !== null))
    )
      return null

    if (entry instanceof MissingPathError) {
      const mark = declared(mount.vfs.constructor, name) ?? CALLS.get(name)
      if (mark === undefined || !mount.vfs.supports(name) || !this.canConfirmMissing(call, mount))
        return null
      await this.admission.admit(call, boundaryFor(this.namespace, mount, view), mark)
      const stillCurrent = (): boolean => current(path) && this.canConfirmMissing(call, mount)
      if (stillCurrent()) throw confirmMissing(path, stillCurrent)
      return null
    }

    const answer = name === 'stat' ? entry.stat : entry.content
    if (answer === undefined) return null

    const result = await this.cached.judgeHeld(
      call,
      answer,
      (followed) => followed.virtual === path.virtual && current(path),
      async (held) => {
        if (held instanceof Uint8Array) {
          if (await this.cached.holds(call, mount)) return null
          return move ? held : held.slice()
        }
        const row = await this.merge.statRow(call, mount, await sized(mount, call.path, held))
        return row instanceof FileStat ? row : null
      },
    )
    if (result === null || !current(path)) return null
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
   * file no row sized included. Mirrors Python's BatchReads._read_held.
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
    view: DispatcherView,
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
        await this.admission.refuseCrossMount(call, mount)
        if (await this.admission.declines(call)) continue
        const boundary = boundaryFor(this.namespace, mount, view)
        await this.admission.admit(call, boundary, mark)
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
          this.merge.filter(call, data),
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
}
