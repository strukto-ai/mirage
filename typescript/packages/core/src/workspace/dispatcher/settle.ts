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
import { isFsError } from '../../errors/fs.ts'
import { WRITE_FINGERPRINT_OPS } from '../../observe/constants.ts'
import type { LostPaths, OpRecord } from '../../observe/record.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import {
  type CacheFacts,
  DEFAULT_READ_TTL,
  FileChangeKind,
  FileStat,
  FileType,
  PathSpec,
  type Visibility,
} from '../../types.ts'
import { systemNow } from '../../utils/clock.ts'
import { nowIso } from '../../utils/dates.ts'
import { underPath } from '../../utils/key_prefix.ts'
import { getLogger } from '../../utils/log.ts'
import type { SessionAccess } from '../../view/types.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { keepsVersions } from '../mount/write_policy.ts'
import type { Call } from './call.ts'
import { COPY_OPS, DESTINATION_OPS, STAMP_WRITE_OPS } from './constants.ts'
import { sees } from './reader.ts'

const logger = getLogger('mirage.workspace.dispatcher.settle')

/** The cache facts of the mount that owns a path, uncacheable without one. */
export function factsOf(mount: MountEntry | null): CacheFacts {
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
 * Whether a completed write op was an append of no bytes. That is an open for
 * appending (`true >> f`): it may create the file, but it leaves an existing
 * one's times as they were. Mirrors Python's `_appends_nothing`.
 */
function appendsNothing(name: string, args: readonly unknown[]): boolean {
  const data = args[0]
  return name === 'append' && data instanceof Uint8Array && data.byteLength === 0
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
 * What a write changes beside the store: the caches above its path, the bytes
 * kept for the next read, and the node table's links and attributes at its
 * names. Mirrors Python's `WriteSettler`.
 */
export class WriteSettler {
  constructor(
    private readonly namespace: Namespace,
    private readonly cache: FileCacheMixin,
  ) {}

  /**
   * What a write changes beside the store: the caches above the path, and the
   * node table's links and attributes at its names. A copy reads its path, so
   * only its destination changes. A create that answers its new entry's stat
   * (`created`) has it kept where its parent's listing names it, in place of
   * dropping that listing for a re-list: the create is the one change to it,
   * and the next level of a nested create finds its parent there. Mirrors
   * Python's WriteSettler.settle_write.
   */
  async settleWrite(
    name: string,
    p: PathSpec,
    dst: PathSpec | null,
    args: readonly unknown[],
    others: readonly [number | string, PathSpec][],
    vis: Visibility | null,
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

  /**
   * What a tree copy changed under `dst`: each entry it wrote. The copy
   * merges into what `dst` already held, so a file it left keeps its cached
   * copy and the version a conditional write needs; the files and
   * directories it wrote are the source's, listed after the copy, so an
   * empty directory it made drops its folder's listing too. Mirrors Python's
   * WriteSettler._settle_tree_copy.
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
   * WriteSettler.evict_failed_write, whose timed-out call is cancelled and
   * never lands late.
   */
  async evictFailedWrite(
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
   * Drop what a change to `rawPath` made stale above the store.
   *
   * The mount's caches take it under every mount of its store
   * (`CacheManager.invalidate`); a removal through the dispatcher knows
   * nothing was below the name, so its index is not asked. The overlay times
   * a content write moves go too, under each name: `observed` is the epoch
   * seconds of a content write to record, null for a removal, and `times`
   * false keeps them, for a change that moved no times. `row` is a CREATE's
   * new entry, kept in its parent's listing; null drops that entry. Mirrors
   * Python's WriteSettler.changed.
   */
  async changed(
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
   * Move the time of the folder a link is made in, removed from or renamed
   * through, as a directory's moves when a name in it changes. Only a store on
   * this host dates the folder: the link is the namespace's alone, so it sends
   * a machine or a service no command, and a folder whose store keeps no time
   * of its own keeps the time it has. Mirrors Python's
   * WriteSettler.touch_folder.
   */
  async touchFolder(link: string, access: SessionAccess | undefined): Promise<void> {
    const trimmed = rstripSlash(link)
    const cut = trimmed.lastIndexOf('/')
    const parent = cut > 0 ? trimmed.slice(0, cut) : '/'
    const mount = this.namespace.tryMountFor(parent)
    if (mount?.vfs.local !== true || !mount.answersAt('setattr', parent)) return
    try {
      await mount.call('setattr', parent, [], { mtime: nowIso() }, access)
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`${parent} keeps its time: ${String(err)}`)
      return
    }
    await this.changed(parent, FileChangeKind.UPDATE, null, { times: false })
  }

  /** Drop content without losing the conditional-write baseline. */
  async invalidateStream(mount: MountEntry, path: PathSpec): Promise<void> {
    const manager = mount.cacheManager
    if (manager === null) return
    const version = await manager.readVersion(path)
    await manager.invalidate(path, FileChangeKind.UPDATE)
    if (version !== null) await manager.keepVersion(path, version)
  }

  /**
   * The cached copy an append may extend, read under its name's hold before
   * the append runs: its bytes and their token. Mirrors Python's
   * WriteSettler.cached_before.
   */
  async cachedBefore(call: Call, mount: MountEntry): Promise<[Uint8Array, string | null] | null> {
    if (call.name !== 'append' || !factsOf(mount).cacheable) return null
    const kept = await this.cache.get(call.path.virtual)
    if (kept === null) return null
    return [kept, (await this.cache.fingerprints([call.path.virtual]))[0] ?? null]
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
   * Mirrors Python's WriteSettler.keep_written.
   */
  async keepWritten(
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
}
