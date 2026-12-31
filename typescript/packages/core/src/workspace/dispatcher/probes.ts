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

import { hiddenRefusal, sessionVisibility } from '../../context/session_context.ts'
import { enoent, enotdir, isEnotdir, isMissError } from '../../errors/fs.ts'
import type { FsError } from '../../errors/types.ts'
import { PolicyError } from '../../policy/errors.ts'
import { PolicyDenied } from '../../policy/index.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { type FileStat, FileType, PathSpec } from '../../types.ts'
import { norm, normDir, parent } from '../../utils/path.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { boundaryFor } from './boundary.ts'
import { type DispatcherView, lists } from './call.ts'
import { CALLS } from './constants.ts'
import { sees } from './reader.ts'
import { type MountEntry } from '../mount/mount.ts'

/**
 * What stands at a path, asked of every channel that could know: the
 * namespace, the path's store and the listing of the folder it is in.
 * Mirrors Python's `PathProbes`.
 */
export class PathProbes {
  constructor(private readonly namespace: Namespace) {}

  /**
   * Whether anything at all is at `path`, the parent's listing, and the
   * backend's row when that is what settled it.
   *
   * Four channels, asked in the order of what they prove. The namespace
   * goes first: a link, and a directory that exists only because a
   * mount or a link sits below it, are structure no backend can see,
   * and a mount root is the deployment's own configuration. The backend's
   * stat can prove a file exists. An API can synthesize a directory for any
   * matching path, so check for the name in its parent's listing. A prefix
   * store can also prove a directory this way even if it holds only keys
   * below it. Calling `resolvePathStat` here would reenter the dispatcher.
   *
   * The parent's listing comes back beside the answer, null when no probe
   * reached it or it gave none, because a listing with entries in it also
   * proves the parent a directory: a create in a directory that holds
   * anything costs no round trip beyond this one. Mirrors Python's
   * PathProbes.occupancy.
   */
  async occupancy(
    path: PathSpec,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<[boolean, readonly string[] | null, FileStat | null]> {
    if (this.namespace.isLink(path.virtual)) return [true, null, null]
    if (this.namespace.namespaceStat(path.virtual, sessionVisibility(view.access)) !== null) {
      return [true, null, null]
    }
    const mount = this.namespace.tryMountFor(path.virtual)
    // Only "no mount serves this path" is the absence being probed for.
    if (mount === null) return [false, null, null]
    if (normDir(mount.prefix) === normDir(path.virtual)) return [true, null, null]
    let listing: readonly string[] | null
    try {
      const row = (await this.probeRead('stat', mount, path, view, issuer)) as FileStat | null
      if (row !== null && row.type !== FileType.DIRECTORY) return [true, null, row]
      listing = await this.parentListing(path.virtual, view, issuer)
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
   * The type of what stands at `virtual`, null when nothing does.
   *
   * The channels `occupancy` asks, for a path the walk above a new name
   * reaches: namespace structure and a mount root are directories, then
   * the backend's row, then the path's own entry in its parent's
   * listing, which is how a prefix store holds a directory that is
   * nothing but a set of keys. Mirrors Python's PathProbes.entry_type.
   */
  async entryType(
    virtual: string,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<FileType | null> {
    if (virtual === '/') return FileType.DIRECTORY
    if (this.namespace.namespaceStat(virtual, sessionVisibility(view.access)) !== null) {
      return FileType.DIRECTORY
    }
    const mount = this.namespace.tryMountFor(virtual)
    if (mount === null) return null
    if (normDir(mount.prefix) === normDir(virtual)) return FileType.DIRECTORY
    const spec = PathSpec.fromStrPath(virtual)
    const row = (await this.probeRead('stat', mount, spec, view, issuer)) as FileStat | null
    if (row !== null) return row.type
    const listing = await this.parentListing(virtual, view, issuer)
    return listing !== null && lists(listing, virtual) ? FileType.DIRECTORY : null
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
   * PathProbes.parent_refusal.
   */
  async parentRefusal(
    path: PathSpec,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<FsError | null> {
    const immediate = parent(norm(path.virtual))
    let node = immediate
    let kind: FileType | null
    try {
      kind = await this.entryType(node, view, issuer)
      while (kind === null) {
        node = parent(node)
        kind = await this.entryType(node, view, issuer)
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
   * The backend listing of the directory `virtual` sits in: null when no
   * mount serves that directory, its backend lists nothing there, or the
   * path has no name to sit in one. Mirrors Python's
   * PathProbes._parent_listing.
   */
  private async parentListing(
    virtual: string,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<readonly string[] | null> {
    const trimmed = rstripSlash(virtual)
    const cut = trimmed.lastIndexOf('/')
    const name = trimmed.slice(cut + 1)
    if (cut < 0 || name === '') return null
    const above = trimmed.slice(0, cut) || '/'
    const mount = this.namespace.tryMountFor(above)
    if (mount === null) return null
    const entries = await this.probeRead(
      'readdir',
      mount,
      PathSpec.fromStrPath(above),
      view,
      issuer,
    )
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
   * Args:
   *   name: `stat` or `readdir`.
   *   mount: the mount owning the path.
   *   path: the path to probe.
   *   view: who asked.
   *   issuer: the mark on the op being served, carried to the probe's
   *     gate so the probe is judged as its caller's.
   */
  private async probeRead(
    name: 'stat' | 'readdir',
    mount: MountEntry,
    path: PathSpec,
    view: DispatcherView,
    issuer?: symbol,
  ): Promise<unknown> {
    const mark = CALLS.get(name)
    if (mark === undefined || !mount.answersAt(name, path.virtual)) return null
    const vis = sessionVisibility(view.access)
    if (!sees(vis, this.namespace, path.virtual)) {
      throw hiddenRefusal(vis, path.virtual, false, this.namespace.symlinkTargets())
    }
    const boundary = boundaryFor(this.namespace, mount, view)
    await boundary.admit(mark, path, false, {}, issuer)
    try {
      const result = await mount.call(name, path.virtual)
      return await boundary.complete(mark, path, false, result, issuer)
    } catch (err) {
      // Final on every channel: a plain file above the path means nothing
      // can be at it or under it, and symlink(2) and readlink(2) answer
      // with this errno.
      if (isEnotdir(err)) throw err
      // The "nothing here" set exactly: a miss on one channel is not absence
      // on its own, so the caller tries the other.
      if (isMissError(err)) return null
      throw err
    }
  }
}
