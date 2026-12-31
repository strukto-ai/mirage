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

import type { Boundary } from '../../policy/boundary.ts'
import type { EntryGate } from '../../policy/types.ts'
import { rstripSlash } from '../../stdlib/str.ts'
import { FileChangeKind, type PathSpec } from '../../types.ts'
import { hiddenUnder, pathVisible } from '../../utils/hidden.ts'
import { type RemnantChannel, removeRemnants, visibleBelow } from '../../utils/remnants.ts'
import { mergeReaddir } from '../../view/namespace_view.ts'
import type { SessionAccess } from '../../view/types.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { Namespace } from '../mount/namespace/namespace.ts'
import { boundaryFor } from './boundary.ts'
import type { Call } from './call.ts'
import { CALLS } from './constants.ts'
import { sees } from './reader.ts'
import type { WriteSettler } from './settle.ts'

/**
 * The remnant walk's channel: every step goes through `MountEntry.call`, the
 * same entry point a first-class op takes, so the mode axis refuses a
 * protected path exactly as normal dispatch would. Only the dispatcher's own
 * visibility filter sits above that entry point, which is what lets the
 * cascade see hidden entries.
 *
 * Each deletion answers the same pre-vfs admission a dispatched op answers,
 * with its own child path, and the running command's path rules: the gate that
 * admitted the rmdir judged the directory, not what the cascade found under
 * it. Each also drops what it made stale, whether it succeeds or not: a
 * missing-path failure means the tree changed under the walk, and the walk's
 * own earlier listing is exactly the entry that must not survive. A deletion
 * is not completed through postVfs, which could only refuse after the entry is
 * gone and strand the cascade. Mirrors Python's `MountChannel`.
 */
export class MountChannel implements RemnantChannel {
  constructor(
    private readonly mount: MountEntry,
    private readonly boundary: Boundary,
    private readonly invalidate: (path: PathSpec) => Promise<void>,
    private readonly ruleGate: EntryGate | null,
    private readonly access?: SessionAccess,
    private readonly issuer?: symbol,
  ) {}

  async readdir(path: PathSpec): Promise<string[]> {
    const listed = await this.mount.call('readdir', path.virtual, [], {}, this.access)
    return Array.isArray(listed) ? listed.map(String) : []
  }

  stat(path: PathSpec): Promise<unknown> {
    return this.mount.call('stat', path.virtual, [], {}, this.access)
  }

  unlink(path: PathSpec): Promise<void> {
    return this.remove('unlink', path)
  }

  rmdir(path: PathSpec): Promise<void> {
    return this.remove('rmdir', path)
  }

  private async remove(name: 'unlink' | 'rmdir', path: PathSpec): Promise<void> {
    this.ruleGate?.check(path.virtual)
    const mark = CALLS.get(name)
    if (mark !== undefined) await this.boundary.admit(mark, path, true, {}, this.issuer)
    try {
      await this.mount.call(name, path.virtual, [], {}, this.access)
    } finally {
      await this.invalidate(path)
    }
  }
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
 * cannot resurface from the node table once the hide lifts. Mirrors Python's `rmdir_remnants`.
 */
export async function rmdirRemnants(
  namespace: Namespace,
  settler: WriteSettler,
  mount: MountEntry,
  call: Call,
  refusal: unknown,
): Promise<void> {
  const { path, vis, view } = call
  if (!hiddenUnder(vis, path.virtual)) throw refusal
  const channel = new MountChannel(
    mount,
    boundaryFor(namespace, mount, view),
    (at) => settler.changed(at.virtual, FileChangeKind.DELETE),
    call.ruleGate,
    view.access,
    call.issuer,
  )
  let entries: string[]
  try {
    entries = await channel.readdir(path)
  } catch {
    // A backend that cannot list (or later, remove) the remnants keeps the
    // original refusal: the dispatcher has no way to take them.
    throw refusal
  }
  // Emptiness is the dispatcher's own readdir pipeline: backend entries merged
  // with the namespace's children (nested mounts, links) and judged by
  // visibility, so a visible child no backend can see keeps the refusal
  // instead of reporting a successful rmdir while the mounted child remains.
  const merged = mergeReaddir(vis, entries, namespace.mountPrefixes(), namespace, path.virtual)
  const visible = (virtual: string): boolean => pathVisible(vis, virtual)
  if (entries.length === 0 || visibleBelow(path.virtual, merged, visible)) throw refusal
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
  for (const link of namespace.symlinkTargets().keys()) {
    if (link.startsWith(base) && sees(vis, namespace, link)) throw refusal
  }
  await namespace.purgeUnder(path.virtual)
}
