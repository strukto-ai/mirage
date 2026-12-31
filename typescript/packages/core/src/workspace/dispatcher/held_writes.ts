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

import type { FileCacheMixin } from '../../cache/file/mixin.ts'
import { ListingCheckStore } from '../../cache/index/ram.ts'
import { KEPT_TTL } from '../../cache/staged/constants.ts'
import type { Stage } from '../../cache/staged/stage.ts'
import type {
  LandedFile,
  LandingMemory,
  StagedFile,
  StagedLanding,
} from '../../cache/staged/types.ts'
import { heldStat, keptKey, rewritten, rewrittenSize } from '../../cache/staged/utils.ts'
import { type Measured, OwnRead } from '../../cache/types.ts'
import { WriteBatch } from '../../cache/write_batch.ts'
import { bindCaller, type Caller, currentCaller } from '../../context/session_context.ts'
import { expectOffset } from '../../core/generic/rewrite.ts'
import { edquot, eisdir, enoent, enotdir, isMissingPath, staleWrite } from '../../errors/fs.ts'
import { ensureStream } from '../../io/stream.ts'
import { type ByteSource, materialize } from '../../io/types.ts'
import { markLost } from '../../observe/context.ts'
import type { Boundary } from '../../policy/boundary.ts'
import { concat } from '../../stdlib/bytes.ts'
import { compareCodePoints, rstripSlash } from '../../stdlib/str.ts'
import { FileChangeKind, FileStat, FileType, PathSpec, type VfsCall } from '../../types.ts'
import { nowIso } from '../../utils/dates.ts'
import { getLogger } from '../../utils/log.ts'
import { sliceWindow } from '../../utils/ranges.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { type Call, type DispatcherView, readWindow } from './call.ts'
import { DISPATCH_READ_OPS, HELD_DECLINED_OPS, HELD_WRITE_OPS } from './constants.ts'
import { awaitAll, collected, cutShort, landingLocation, UNHELD } from './landing.ts'
import type { NamespaceMerge } from './merge.ts'
import type { SerialWrites } from './serial_writes.ts'
import { memoryAnswered } from './stream.ts'

const logger = getLogger('mirage.workspace.dispatcher.held_writes')

/**
 * The writes a staged unit holds, from the call that makes one until the unit
 * lands them together. Mirrors Python's `HeldWrites`.
 *
 * Args:
 *   namespace (Namespace): the mount table, links and attributes.
 *   cache (FileCacheMixin): the workspace's file cache, which keeps the bytes a
 *     landing cut off is finished from.
 *   writes (SerialWrites): runs each write as it lands.
 *   merge (NamespaceMerge): lays the namespace over a held file's stat.
 *   view (DispatcherView): the dispatcher a landing's writes go through.
 */
export class HeldWrites {
  // Where landings under way are recorded; null records none.
  private landings: LandingMemory | null = null

  constructor(
    private readonly namespace: Namespace,
    private readonly cache: FileCacheMixin,
    private readonly writes: SerialWrites,
    private readonly merge: NamespaceMerge,
    private readonly view: DispatcherView,
  ) {}

  /**
   * Where landings under way are recorded, so a restart after a crash
   * finishes the ones it cut off; null records none. Mirrors Python's
   * `set_landings`.
   */
  setLandings(memory: LandingMemory | null): void {
    this.landings = memory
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
   * Python's `serve`.
   */
  async serve(
    call: Call,
    mount: MountEntry,
    stage: Stage,
    boundary: Boundary,
    mark: VfsCall,
  ): Promise<unknown> {
    if (HELD_WRITE_OPS.has(call.name)) return this.hold(call, mount, stage, boundary, mark)
    if (call.write) {
      await this.landTouched(stage, call, [call.path, call.dst, call.args?.[0]])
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
        await this.merge.statRow(call, mount, heldStat(call.path, size, stored, nowIso())),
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
    if (!stage.open) await this.landTouched(stage, call, [path])
    memoryAnswered(call.report)
    return boundary.complete(mark, call.path, call.write, null, call.issuer)
  }

  /**
   * Land the held files a change at once touches, each held for it
   * (`Stage.writing`) from the moment it is chosen until it is given up: a
   * write of one waits and builds on what the landing left, and two changes
   * that touch one file land it once. Mirrors Python's `_land_touched`.
   */
  private async landTouched(stage: Stage, call: Call, touched: readonly unknown[]): Promise<void> {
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
      if (files.length > 0)
        await this.writeOut(stage, call.caller ?? currentCaller(), files, call.view)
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
        const [row] = await call.view.dispatch('stat', at, [], {}, undefined, call.caller)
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
    view: DispatcherView = this.view,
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
        await this.writes.holdNames(named, async () => {
          const chosen = landing.filter((held) => stage.held(held.path.virtual) === held)
          try {
            if (chosen.length > 0) await this.landChosen(stage, unit, chosen, mounts, view)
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
    view: DispatcherView,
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
              view,
            ),
          ),
      )
    } finally {
      if (recorded !== null) await this.uncommit(recorded)
    }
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
    const memory = this.landings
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
    const memory = this.landings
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
      await this.writes.holdNames(named, async () => {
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
    view: DispatcherView = this.view,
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
            view,
            egress: null,
            readRecords: [],
            seat: batch === null || held.appended ? null : batch.seat(),
            namesHeld: true,
          }
          try {
            const args: unknown[] = [held.data]
            await this.writes.run(call, mount, args, (onCall) => {
              const stored = mount.call(call.name, held.path.virtual, args, {}, view.access)
              onCall(stored)
              return stored
            })
            this.namespace.registry.changes.note(held.path.virtual)
            stage?.noteLanded(held)
          } finally {
            call.seat?.leave()
          }
        }),
      ),
    )
  }
}
