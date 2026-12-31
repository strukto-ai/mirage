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

import { currentCaller } from '../../context/session_context.ts'
import { eexist, einval, eisdir, enoent, enotsup } from '../../errors/fs.ts'
import type { FsError } from '../../errors/types.ts'
import type { OpReport } from '../../io/types.ts'
import { record, startOp } from '../../observe/context.ts'
import { encodeText } from '../../shell/bytes.ts'
import { type FileStat, FileType, LINK_TARGET_KEY, PathSpec, VFSName } from '../../types.ts'
import { systemNow } from '../../utils/clock.ts'
import type { OpKwargs } from '../../view/types.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { boundaryFor } from './boundary.ts'
import type { DispatcherView } from './call.ts'
import { CALLS, LINK_ENTRY_OPS, NAMESPACE_TABLE_OPS, POLICY_WRITE_OPS } from './constants.ts'
import type { PathProbes } from './probes.ts'
import type { WriteSettler } from './settle.ts'
import { memoryAnswered } from './stream.ts'

/**
 * The ops the node table answers itself: the create and the read of a
 * link, and the removal, the rename and the no-follow stat of one.
 * Mirrors Python's `LinkOps`.
 */
export class LinkOps {
  constructor(
    private readonly namespace: Namespace,
    private readonly settler: WriteSettler,
    private readonly probes: PathProbes,
  ) {}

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
   * LinkOps.answers.
   */
  answers(name: string, virtual: string, kwargs: Record<string, unknown> | undefined): boolean {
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
   * LinkOps.run.
   */
  async run(
    name: string,
    path: PathSpec,
    args: readonly unknown[],
    kwargs: OpKwargs,
    report: OpReport | undefined,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<string | FileStat | null> {
    const timer = startOp()
    const mount = this.namespace.tryMountFor(path.virtual)
    const boundary = boundaryFor(this.namespace, mount, view)
    const write = POLICY_WRITE_OPS.has(name)
    const mark = CALLS.get(name)
    if (mark === undefined) throw enotsup('namespace', name, path)
    const signal = view.caller?.fileSignal ?? currentCaller().fileSignal
    await boundary.admit(mark, path, write, { final: name !== 'rename' }, issuer)
    signal?.throwIfAborted()
    let target: string
    let result: string | FileStat | null = null
    if (name === 'unlink') {
      target = this.namespace.readlink(path.virtual) ?? ''
      await this.namespace.unlink(path.virtual)
      await this.settler.touchFolder(path.virtual, view.access)
    } else if (name === 'rename') {
      target = this.namespace.readlink(path.virtual) ?? ''
      const dst = args[0]
      if (!(dst instanceof PathSpec)) throw new Error('rename op requires dst')
      // The destination is a create there, gated like the source and on
      // its own turf, the way the backend path gates both ends of a
      // rename. It is then replaced as rename(2) replaces it: any node
      // the table holds at that name (a link, an attr overlay) goes.
      const dstMount = this.namespace.tryMountFor(dst.virtual)
      await boundaryFor(this.namespace, dstMount, view).admit(
        { ...mark, creates: true },
        dst,
        true,
        {},
        issuer,
      )
      // The name the link moves to must have a directory above it, as for
      // a new link: the table alone would file it under an absent parent
      // and synthesize the directories above it.
      const refusal = await this.probes.parentRefusal(dst, view, issuer)
      if (refusal !== null) throw refusal
      const kind = this.namespace.isLink(dst.virtual)
        ? null
        : await this.probes.entryType(dst.virtual, view, issuer)
      if (kind === FileType.DIRECTORY) throw eisdir(dst)
      signal?.throwIfAborted()
      if (kind !== null)
        await view.dispatch('unlink', dst, [], issuer === undefined ? {} : { issuer })
      await this.namespace.unlink(dst.virtual)
      await this.namespace.rename(path.virtual, dst.virtual)
      await this.settler.touchFolder(path.virtual, view.access)
      await this.settler.touchFolder(dst.virtual, view.access)
    } else if (name === 'symlink') {
      target = String(kwargs.target)
      // symlink(2) refuses an occupied name and a name its parent cannot
      // hold, and the dispatcher is the only place that can tell: the node table
      // sees a link, and a probe sees what a backend holds. Left unchecked,
      // the new node shadowed live data (the bytes stayed, the name read as
      // a link), could bury a mount root, which is the one name a
      // deployment configured, and under an absent parent was an orphan
      // that invented the directories above it.
      const refusal = await this.symlinkRefusal(path, view, issuer)
      if (refusal !== null) throw refusal
      signal?.throwIfAborted()
      await this.namespace.symlink(path.virtual, target, systemNow())
      await this.settler.touchFolder(path.virtual, view.access)
    } else if (name === 'stat') {
      const row = this.namespace.linkStatAt(path.virtual)
      if (row === null) throw enoent(path)
      target = this.namespace.readlink(path.virtual) ?? ''
      result = row
    } else {
      const found =
        this.namespace.readlink(path.virtual) ?? (await this.storeReadlink(path, view, issuer))
      target = found
      result = found
    }
    record(name, path.virtual, VFSName.RAM, encodeText(target).byteLength, timer)
    memoryAnswered(report)
    return (await boundary.complete(mark, path, write, result, issuer)) as string | FileStat | null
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
   * LinkOps._store_readlink.
   */
  private async storeReadlink(
    path: PathSpec,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<string> {
    const [present, , row] = await this.probes.occupancy(path, view, issuer)
    const target = row?.type === FileType.SYMLINK ? row.extra[LINK_TARGET_KEY] : undefined
    if (typeof target === 'string') return target
    throw present ? einval(path) : enoent(path)
  }

  /**
   * What symlink(2) answers instead of making a link at `path`.
   *
   * Null when the link can be made. The name must be free (EEXIST) and
   * its parent a directory (`parentRefusal`), both read off the probes
   * `occupancy` makes: a parent whose listing answered with entries is a
   * directory, so only an empty or silent parent is walked, which is the
   * failure path nearly always. Mirrors Python's
   * LinkOps._symlink_refusal.
   */
  private async symlinkRefusal(
    path: PathSpec,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<FsError | null> {
    const [present, listing] = await this.probes.occupancy(path, view, issuer)
    if (present) return eexist(path)
    if (listing !== null && listing.length > 0) return null
    return this.probes.parentRefusal(path, view, issuer)
  }
}
