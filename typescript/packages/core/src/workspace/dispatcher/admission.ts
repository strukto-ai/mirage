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

import { ListingCheckStore } from '../../cache/index/ram.ts'
import { namedOpen, sessionVisibility } from '../../context/session_context.ts'
import {
  eacces,
  enoent,
  enotdir,
  enotempty,
  exdev,
  isEexist,
  isEnotdir,
  isMissingPath,
} from '../../errors/fs.ts'
import type { Boundary } from '../../policy/boundary.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { FileChangeKind, FileStat, FileType, PathSpec, type VfsCall } from '../../types.ts'
import { hiddenUnder, moveReveals } from '../../utils/hidden.ts'
import { underPath } from '../../utils/key_prefix.ts'
import { getLogger } from '../../utils/log.ts'
import { normDir } from '../../utils/path.ts'
import { entryName } from '../../utils/remnants.ts'
import { declared } from '../../vfs/call.ts'
import { WRITE_EFFECTS } from '../../vfs/constants.ts'
import { mergeReaddir } from '../../view/namespace_view.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import type { DriftQueue } from '../snapshot/drift.ts'
import { visibleEntries } from './answers.ts'
import { boundaryFor } from './boundary.ts'
import { type Call, checkMoved, type DispatcherView, isDirectory, operands } from './call.ts'
import { CALLS, COPY_OPS, HIDE_FILTERED_OPS, NATIVE_WALK_OPS } from './constants.ts'
import type { PathProbes } from './probes.ts'
import type { WriteSettler } from './settle.ts'

const logger = getLogger('mirage.workspace.dispatcher.admission')

/**
 * What a walked call passes before its backend is asked: what the
 * namespace refuses, what a mount leaves to the caller, and the policies.
 * Mirrors Python's `Admission`.
 */
export class Admission {
  constructor(
    private readonly namespace: Namespace,
    private readonly drift: DriftQueue | null,
    private readonly settler: WriteSettler,
    private readonly probes: PathProbes,
  ) {}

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
   * Admission.prepare.
   */
  async prepare(view: DispatcherView): Promise<void> {
    await this.namespace.ensureLoaded()
    if (this.drift?.pending === true && view.explaining() === null) {
      // Resolve backend IDs afresh without consulting the restored index:
      // the check's own throwaway store, which a backend may answer by
      // asking for the one path.
      await this.drift.drain(this.namespace, async (p) => {
        const [stat] = await view.dispatch('stat', PathSpec.fromStrPath(p), [], {
          index: new ListingCheckStore(),
        })
        return stat
      })
    }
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
   * Python's Admission.admit.
   */
  async admit(call: Call, boundary: Boundary, mark: VfsCall): Promise<void> {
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
      await boundaryFor(
        this.namespace,
        this.namespace.tryMountFor(call.dst.virtual),
        call.view,
      ).admit({ ...mark, creates: true }, call.dst, true, gate, call.issuer)
    }
    for (const [, other] of operands(call.name, call.args, call.kwargs)) {
      await boundary.admit(mark, other, call.write, gate, call.issuer)
    }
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
   * Python's Admission.declines.
   */
  async declines(call: Call): Promise<boolean> {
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
        (call.dst !== null &&
          namedOpen(call.dst.virtual, call.view.caller ?? undefined) !== null) ||
        this.namespace.registry.policies.wantsFor('postVfs', call.view.sessionId())
      )
    // Inside a line the gate above answered for the profile's path rules,
    // scoped to these paths; only a coded hook is left to ask.
    return (
      (await this.namespace.registry.policies.wantsFor(
        'preVfs',
        call.view.sessionId(),
        call.ruleGate !== null,
      )) ||
      ((call.name === 'dir_copy' ||
        call.name === 'files_containing' ||
        call.name === 'search_files') &&
        (await this.namespace.registry.policies.wantsFor('postVfs', call.view.sessionId())))
    )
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
   * promises ENOTEMPTY. Mirrors Python's Admission.refuse_rename.
   */
  async refuseRename(call: Call): Promise<void> {
    const dst = call.dst
    if (call.name !== 'rename' || dst === null) return
    if (moveReveals(call.vis, call.path.virtual, dst.virtual)) {
      // The probe lets other calls run: the follow is walked again once the
      // rename gets there.
      call.followEvents = null
      if (await this.movedSourceIsDir(call.path, call.view)) throw eacces(call.path.virtual)
    }
    if (this.namespace.linkStatsBelow(dst.virtual).length > 0) throw enotempty(dst.virtual)
  }

  /**
   * Whether a rename's source stats as a directory.
   *
   * Only a directory can carry hidden content into view, so the reveal
   * refusal probes the source before it fires and lets a file rename
   * pass. An absent source moves nothing (the rename itself reports
   * it); a source the mount cannot classify fails toward refusal, the
   * same stance the pattern arm takes. Mirrors Python's
   * Admission._moved_source_is_dir.
   */
  private async movedSourceIsDir(path: PathSpec, view: DispatcherView): Promise<boolean> {
    const mount = this.namespace.tryMountFor(path.virtual)
    if (mount === null) return true
    try {
      const row = await mount.call('stat', path.virtual, [], {}, view.access)
      return !(row instanceof FileStat) || row.type === FileType.DIRECTORY
    } catch (err) {
      return !isMissingPath(err) && !isEnotdir(err)
    }
  }

  /**
   * Refuse a rename that takes an entry of the folder out from under a path
   * rule, or puts one under a rule or where it is hidden.
   *
   * The walk judged the folder's own two names, and everything in the folder
   * changes its name with it. So each entry is judged by both of its names
   * too (`checkMoved`), from a listing the backend answers now: what a cached
   * one leaves out would move unasked. A rename asks under its names' hold,
   * so what a rename ahead of it put there is seen; a file another job writes
   * there after the listing still goes along. A folder is listed only while a
   * rule or a hide could tell its two places apart, and an entry the session
   * cannot see is passed over, since a refusal would name it. Mirrors
   * Python's Admission.refuse_escapes.
   */
  async refuseEscapes(call: Call, mount: MountEntry): Promise<void> {
    const { dst } = call
    if (call.name !== 'rename' || dst === null) return
    if (checkMoved(call, call.path.virtual, dst.virtual).length === 0) return
    await this.settler.changed(call.path.virtual, FileChangeKind.UNKNOWN, null, { times: false })
    const mounts = this.namespace.mountPrefixes()
    const pending = [[rstripSlash(call.path.virtual), rstripSlash(dst.virtual)] as const]
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const [folder, landing] = next
      let entries: string[]
      try {
        entries = (await mount.call('readdir', folder)) as string[]
      } catch (err) {
        if (!isMissingPath(err) && !isEnotdir(err)) throw err
        logger.debug?.(`no folder to judge at ${folder}`, err)
        continue
      }
      const merged = mergeReaddir(call.vis, entries, mounts, this.namespace, folder)
      const names = visibleEntries(merged, folder, call.vis).map(entryName)
      for (const name of checkMoved(call, folder, landing, names)) {
        const child = PathSpec.fromStrPath(`${folder}/${name}`)
        if (await isDirectory(mount, child)) pending.push([child.virtual, `${landing}/${name}`])
      }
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
   * Python's Admission.refuse_cross_mount.
   */
  async refuseCrossMount(call: Call, owner: MountEntry): Promise<void> {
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
      (await this.probes.parentRefusal(call.path, call.view, call.issuer)) ??
      (await this.probes.parentRefusal(dst, call.view, call.issuer)) ??
      exdev(call.path)
    )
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
  async refuseUnspelled(call: Call, mount: MountEntry, path: PathSpec): Promise<void> {
    const name = PathSpec.fromStrPath(mount.unspelled(path.virtual) ?? path.virtual)
    if (call.name !== 'mkdir' || call.kwargs?.parents !== true) {
      const refusal = await this.probes.parentRefusal(name, call.view, call.issuer)
      if (refusal !== null) throw isEnotdir(refusal) ? enotdir(path) : enoent(path)
    } else if (name.parent.virtual !== rstripSlash(mount.prefix)) {
      const kwargs = { parents: true, ...(call.issuer && { issuer: call.issuer }) }
      try {
        await call.view.dispatch('mkdir', name.parent, [], kwargs, undefined, call.caller)
      } catch (err) {
        throw isEexist(err) ? enotdir(name.parent) : err
      }
    }
    mount.requireSpelled(call.name, call.path, call.args, call.kwargs)
  }

  /**
   * The mount a copy's destination is on, when that is another mount whose
   * store may copy from this one's; null otherwise. Mirrors Python's
   * Admission.copy_target.
   */
  copyTarget(call: Call, owner: MountEntry): MountEntry | null {
    if (call.name !== 'copy' || call.dst === null) return null
    const other = this.namespace.tryMountFor(call.dst.virtual)
    if (other === null || other === owner || !other.vfs.supports('copyFrom')) return null
    return other
  }

  async admitDirectoryDepth(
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
      call.view.explaining() !== null ||
      scope.pattern !== null ||
      call.typed.virtual !== path ||
      hiddenUnder(call.vis, path) ||
      gate?.scopes(path) === true
    )
      return null
    const generation = this.namespace.registry.policies.generation
    if (
      (await this.namespace.registry.policies.wantsFor(
        'preVfs',
        call.view.sessionId(),
        gate !== null,
      )) ||
      (await this.namespace.registry.policies.wantsFor('postVfs', call.view.sessionId()))
    )
      return null

    return () => {
      const stage = call.caller?.stage
      const links = this.namespace.symlinkTargets()
      const directory = normDir(path)
      if (
        generation !== this.namespace.registry.policies.generation ||
        mount.retiring ||
        this.namespace.tryMountFor(path) !== mount ||
        sessionVisibility(call.view.access) !== call.vis ||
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
}
