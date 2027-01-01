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

import { drainBudget, type FileCacheMixin } from '../../cache/file/mixin.ts'
import { type KeyHold, KeyLock } from '../../cache/lock.ts'
import { bindCaller, callerSignal, currentCaller } from '../../context/session_context.ts'
import { exdev, isAborting } from '../../errors/fs.ts'
import type { ByteSource } from '../../io/types.ts'
import {
  activeLost,
  activeRecords,
  adopt,
  commandRecords,
  freshRecorder,
  recordingScope,
} from '../../observe/context.ts'
import type { LostPaths, OpRecord } from '../../observe/record.ts'
import { abortable } from '../../stdlib/asyncio.ts'
import { compareCodePoints, rstripSlash } from '../../stdlib/str.ts'
import type { PathSpec } from '../../types.ts'
import { mountKey, underPath } from '../../utils/key_prefix.ts'
import { getLogger } from '../../utils/log.ts'
import type { VFS } from '../../vfs/base.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import type { Admission } from './admission.ts'
import { type Call, operands } from './call.ts'
import { factsOf, type WriteSettler } from './settle.ts'
import { LentPayload, served } from './stream.ts'

const logger = getLogger('mirage.workspace.dispatcher.serial_writes')

/** Takes the store's own call as it starts, which may outlive its caller. */
type OnCall = (storeCall: Promise<unknown>) => void

// A number for each store object, the same for every mount of it in every
// workspace, as Python's id() of the store is.
const STORES = new WeakMap<VFS, number>()
let stores = 0

/**
 * The name a write of `virtual` holds: its store and its path there, so two
 * mounts of one store wait on each other. Mirrors Python's `store_key`.
 */
export function storeKey(mount: MountEntry, virtual: string): string {
  let id = STORES.get(mount.vfs)
  if (id === undefined) STORES.set(mount.vfs, (id = ++stores))
  return `${String(id)}:${mountKey(virtual, rstripSlash(mount.prefix))}`
}

/**
 * The dispatcher's writes, one at a time for each name of a store. Mirrors
 * Python's `SerialWrites`.
 */
export class SerialWrites {
  private readonly locks = new KeyLock()

  constructor(
    private readonly namespace: Namespace,
    private readonly cache: FileCacheMixin,
    private readonly settler: WriteSettler,
    private readonly admission: Admission,
  ) {}

  /** Run `work` holding one name of a store. */
  hold<T>(mount: MountEntry, virtual: string, work: () => Promise<T>): Promise<T> {
    return this.locks.withLock(storeKey(mount, virtual), work)
  }

  /** Whether a write holds or awaits a name of a store. */
  held(mount: MountEntry, virtual: string): boolean {
    return this.locks.held(storeKey(mount, virtual))
  }

  /**
   * Whether a write holds or awaits a name of a store, or one above or below
   * it. Mirrors Python's `held_around`.
   */
  heldAround(mount: MountEntry, virtual: string): boolean {
    const parts = (key: string): [string, string] => {
      const at = key.indexOf(':')
      return [key.slice(0, at), '/' + key.slice(at + 1)]
    }
    const [store, path] = parts(storeKey(mount, virtual))
    return this.locks.anyHeld((key) => {
      const [owner, other] = parts(key)
      return owner === store && (underPath(path, other) || underPath(other, path))
    })
  }

  /**
   * Run a write with its names held, one writer at a time per name.
   *
   * Held per VFS object and mount-relative name, so writes to one name of one
   * backend run one at a time; a rename or a copy holds both of its names,
   * taken in one order so two between the same pair cannot deadlock. What the
   * write changes beside the store (caches, the node table's links and
   * attributes) changes under the same hold: a chain of renames finishing out
   * of order would move one name's attributes onto another. A streamed write
   * drops what the read cache keeps of its file and notes the file changed as
   * it starts, not only once it ends, so nothing read before it is served
   * while its bytes land. A pwrite that fails stamps the caller's report with
   * the bytes its store's own pwrites landed, from their records: what a
   * store that pwrites lands window by window, and nothing for one that
   * rewrites the file. Mirrors Python's `SerialWrites.run`.
   *
   * Args:
   *   call (Call): the admitted write.
   *   mount (MountEntry): the mount serving its path.
   *   args (unknown[]): what the store receives; a stream is lent in place.
   *   store: makes the store's own call, handing it over once it starts.
   */
  async run(
    call: Call,
    mount: MountEntry,
    args: unknown[],
    store: (onCall: OnCall) => Promise<unknown>,
  ): Promise<unknown> {
    const { name, path } = call
    const { dst } = call
    // A copy meeting a live pipe holds no name: the pipe's other end may need
    // it (`cp f >(cat > f)`).
    const meetsPipe =
      dst !== null &&
      [path, dst].some((each) => mount.livePipe(each.virtual, call.view.access) !== null)
    const names = [path, ...(dst !== null ? [dst] : [])]
    const keys =
      meetsPipe || call.namesHeld === true
        ? []
        : [...new Set(names.map((each) => storeKey(mount, each.virtual)))].sort(compareCodePoints)
    let mine: OpRecord[] = []
    let lost: LostPaths | null = null
    let before: [Uint8Array, string | null] | null = null
    let payload: LentPayload | null = null
    const joins = this.joinsBatch(call, mount, keys, args[0])
    const others = operands(name, call.args, call.kwargs)
    const owners = this.owners([...names, ...others.map(([, other]) => other)])
    const own = async (onCall: OnCall, holds: readonly KeyHold[]): Promise<unknown> => {
      await this.admission.refuseEscapes(call, mount)
      lost = activeLost()
      before = await this.settler.cachedBefore(call, mount)
      if (
        (name === 'write' || name === 'append' || name === 'pwrite') &&
        !(args[0] instanceof Uint8Array)
      ) {
        const budget = factsOf(mount).cacheable ? drainBudget(this.cache) : 0
        payload = new LentPayload(args[0] as ByteSource, holds, budget)
        args[0] = payload.chunks()
        this.namespace.registry.changes.note(path.virtual)
        await this.settler.invalidateStream(mount, path)
      }
      try {
        return await commandRecords(async (records) => {
          mine = records
          if (joins && call.seat !== null) {
            const stored = call.seat.join(
              mount.prefix,
              (files) => this.flushBatch(mount, files),
              path.virtual,
              args[0] as Uint8Array,
            )
            onCall(stored)
            adopt(await stored)
            return undefined
          }
          return store(onCall)
        })
      } finally {
        if (payload !== null) await this.settler.invalidateStream(mount, path)
      }
    }
    try {
      return await this.holdWrite(
        keys,
        `${name} ${path.virtual}`,
        (onCall, holds) =>
          activeRecords() === undefined
            ? recordingScope(() => own(onCall, holds), null, this.namespace.clock).then(
                ([value]) => value,
              )
            : own(onCall, holds),
        async (value) => {
          served(call.report, value, payload?.moved ?? null)
          await this.settler.settleWrite(name, path, dst, args, others, call.vis, value)
          await this.settler.keepWritten(
            call,
            mount,
            payload === null ? args[0] : payload.whole(),
            mine,
            payload === null || payload.moved > 0 ? before : null,
          )
        },
        async () => {
          await this.settler.evictFailedWrite(name, path, dst, others, lost, owners)
        },
        owners,
      )
    } catch (err) {
      if (name === 'pwrite' && call.report !== undefined)
        call.report.bytes = mine
          .filter((rec) => rec.op === 'pwrite' && rec.path === path.virtual)
          .reduce((sum, rec) => sum + rec.bytes, 0)
      await this.settler.evictFailedWrite(name, path, dst, others, lost)
      throw err
    }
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
          if (!turn.late) return
          const told = `${label} failed after its timeout: ${String(err)}`
          // A source the stop ended too is the timeout its caller was told of.
          if (isAborting(err)) logger.debug?.(told)
          else logger.warn?.(told)
        })
      }
      void keys.reduceRight<(holds: readonly KeyHold[]) => Promise<void>>(
        (inner, key) => (holds) =>
          this.locks.withLock(key, (hold) => Promise.race([inner([...holds, hold]), gaveUp])),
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
   * Copy a file onto another mount, store to store.
   *
   * Admission judged the source as a read and the destination as a create
   * under its own mount's mode, as for a copy within one mount. The
   * destination's store copies from the source's where it can (one bucket to
   * another under one set of credentials); otherwise it answers EXDEV, as a
   * copy between two mounts always did, and the caller moves the bytes
   * itself. The destination's name is held, and its caches settled, on its
   * own mount; a copy past its timeout keeps the name until the store
   * answers. Mirrors Python's
   * `SerialWrites.copy_across`.
   */
  async copyAcross(call: Call, owner: MountEntry, other: MountEntry): Promise<void> {
    const dst = call.dst
    if (dst === null) throw exdev(call.path)
    await owner.ensureReady()
    await other.ensureReady()
    if (!(await other.canCopyFrom(owner, call.path.virtual))) throw exdev(call.path)
    const key = storeKey(other, dst.virtual)
    const lost = activeLost()
    const owners = this.owners([dst])
    try {
      await this.holdWrite(
        [key],
        `copy ${call.path.virtual}`,
        (onCall) => other.copyFrom(owner, call.path.virtual, dst.virtual, onCall),
        async () => {
          await this.settler.settleWrite('copy', call.path, dst, [dst], [], call.vis)
        },
        async () => {
          await this.settler.evictFailedWrite('copy', call.path, dst, [], lost, owners)
        },
        owners,
      )
    } catch (err) {
      await this.settler.evictFailedWrite('copy', call.path, dst, [], lost)
      throw err
    }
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
      !keys.some((key) => this.locks.held(key))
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
    const own = freshRecorder(null, this.namespace.clock)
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
   * Run `inner` holding the name of every file a landing writes, taken in
   * one order, so two landings never each wait on a name the other holds.
   * Mirrors Python's `hold_names`.
   */
  holdNames(
    paths: readonly (readonly [string, MountEntry])[],
    inner: () => Promise<void>,
  ): Promise<void> {
    const keys = new Set(paths.map(([path, mount]) => storeKey(mount, path)))
    return [...keys]
      .sort(compareCodePoints)
      .reduceRight<() => Promise<void>>(
        (next, key) => () => this.locks.withLock(key, next),
        inner,
      )()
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
}
