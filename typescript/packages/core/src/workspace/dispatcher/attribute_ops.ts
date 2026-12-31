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

import { sessionVisibility } from '../../context/session_context.ts'
import {
  eacces,
  eexist,
  enoent,
  enotsup,
  isEnotdir,
  isMissingPath,
  noMount,
  noXattr,
} from '../../errors/fs.ts'
import type { OpReport } from '../../io/types.ts'
import { record, startOp } from '../../observe/context.ts'
import { compareCodePoints } from '../../stdlib/str.ts'
import {
  type CapacityResult,
  CapacityState,
  Effect,
  FileChangeKind,
  FileStat,
  type PathSpec,
  Target,
  type VfsCall,
  VFSName,
} from '../../types.ts'
import type { OpKwargs } from '../../view/types.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import type { Reconciler } from '../reconcile.ts'
import { boundaryFor } from './boundary.ts'
import type { DispatcherView } from './call.ts'
import { CALLS, POLICY_WRITE_OPS, SETATTR_KEYS } from './constants.ts'
import type { NamespaceMerge } from './merge.ts'
import type { WriteSettler } from './settle.ts'

/**
 * The attributes a path carries beside its bytes: extended ones, the
 * ones its backend keeps or the node table keeps for it, and statfs.
 * Mirrors Python's `AttributeOps`.
 */
export class AttributeOps {
  constructor(
    private readonly namespace: Namespace,
    private readonly reconciler: Reconciler,
    private readonly settler: WriteSettler,
    private readonly merge: NamespaceMerge,
  ) {}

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
   * writable turf. Mirrors Python's AttributeOps.answer_xattr.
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
  async answerXattr(
    name: string,
    path: PathSpec,
    kwargs: OpKwargs,
    report: OpReport | undefined,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<unknown> {
    const timer = startOp()
    const mount = this.namespace.tryMountFor(path.virtual)
    const boundary = boundaryFor(this.namespace, mount, view)
    const write = POLICY_WRITE_OPS.has(name)
    const mark = CALLS.get(name)
    if (mark === undefined) throw enotsup('namespace', name, path)
    await boundary.admit(mark, path, write, {}, issuer)
    const stat = await this.target(mount, path, view)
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
   * capacity unknown. Mirrors Python's AttributeOps.statfs.
   *
   * Args:
   *   path: the path, already followed.
   *   issuer: the mark on the op being served.
   */
  async statfs(
    path: PathSpec,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<[string, CapacityResult]> {
    const mount = this.namespace.tryMountFor(path.virtual)
    const boundary = boundaryFor(this.namespace, mount, view)
    const statfs: VfsCall = {
      name: 'statfs',
      effect: Effect.METADATA,
      target: Target.ANY,
      creates: false,
      subtree: false,
    }
    await boundary.admit(statfs, path, false, {}, issuer)
    await this.target(mount, path, view)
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
   * AttributeOps._target.
   */
  private async target(
    mount: MountEntry | null,
    path: PathSpec,
    view: DispatcherView,
  ): Promise<FileStat | null> {
    if (this.namespace.isLink(path.virtual)) return null
    let stat: FileStat | null = null
    let missing: unknown = null
    if (mount !== null) {
      await mount.ensureReady()
      try {
        const found = await mount.call('stat', path.virtual)
        stat = found instanceof FileStat ? found : null
      } catch (err) {
        if (!isMissingPath(err) && !isEnotdir(err)) throw err
        missing = err
        await this.reconciler.onEnoent(mount, 'stat', path.virtual, err)
      }
    }
    if (
      stat !== null ||
      this.merge.namespaceAnswer('stat', path.virtual, sessionVisibility(view.access)) instanceof
        FileStat
    )
      return stat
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
   * gates as the native half. Mirrors Python's AttributeOps.apply_setattr.
   */
  async applySetattr(
    mount: MountEntry,
    p: PathSpec,
    kwargs: OpKwargs,
    view: DispatcherView,
  ): Promise<Record<string, number | string>> {
    if (this.namespace.isLink(p.virtual) || !mount.answersAt('setattr', p.virtual)) {
      // No backend inode answers for the path here, so nothing would
      // refuse a missing one: the overlay would stamp it.
      await this.target(mount, p, view)
      return this.overlaySetattr(p, kwargs)
    }
    const raw = await mount.call('setattr', p.virtual, [], kwargs, view.access)
    const residual = raw as Record<string, number | string>
    const applied = SETATTR_KEYS.filter(
      (key) => kwargs[key] !== undefined && kwargs[key] !== null && !(key in residual),
    )
    if (applied.length > 0) {
      await this.namespace.dropAttrs(p.virtual, applied)
      await this.settler.changed(p.virtual, FileChangeKind.UPDATE, null, { times: false })
    } else {
      // A backend that applied nothing may not have looked for the path.
      await this.target(mount, p, view)
    }
    if (Object.keys(residual).length > 0) await this.writeOverlay(p.virtual, residual)
    return residual
  }

  /** Store every requested field in the namespace overlay. */
  async overlaySetattr(p: PathSpec, kwargs: OpKwargs): Promise<Record<string, number | string>> {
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
}
