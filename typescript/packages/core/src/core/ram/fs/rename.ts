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

import type { RAMState } from '../client.ts'
import type { PathSpec } from '../../../types.ts'
import { nowIso } from '../../../utils/dates.ts'
import { norm } from '../../../utils/path.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { fsError } from '../../../errors/fs.ts'
import { activePipe } from '../../dev/device.ts'
import { checkDestParents, checkRename, lookupError, touchParent } from './dest.ts'

function moveAttrs(client: RAMState, src: string, dst: string): void {
  const attrs = client.store.attrs.get(src)
  if (attrs !== undefined) {
    client.store.attrs.delete(src)
    client.store.attrs.set(dst, attrs)
  }
}

// Re-key every descendant of a renamed directory. A synthetic-directory
// store keeps subdirectories as entries of their own, so moving only the
// files leaves those behind. The phantom tree the orphans imply makes the
// old name reappear in its parent's listing and then stat as missing --
// the same shape checkDestParents refuses on the way in.
function moveSubtree(client: RAMState, s: string, d: string): void {
  const srcPrefix = `${rstripSlash(s)}/`
  const dstPrefix = `${rstripSlash(d)}/`
  const { store } = client
  for (const key of [...store.dirs]) {
    if (!key.startsWith(srcPrefix)) continue
    store.dirs.delete(key)
    store.dirs.add(dstPrefix + key.slice(srcPrefix.length))
  }
  for (const key of [...store.files.keys()]) {
    if (!key.startsWith(srcPrefix)) continue
    const data = store.files.get(key)
    if (data !== undefined) {
      store.files.set(dstPrefix + key.slice(srcPrefix.length), data)
      store.files.delete(key)
    }
  }
  for (const key of [...store.modified.keys()]) {
    if (!key.startsWith(srcPrefix)) continue
    const mod = store.modified.get(key)
    if (mod !== undefined) {
      store.modified.set(dstPrefix + key.slice(srcPrefix.length), mod)
      store.modified.delete(key)
    }
  }
  for (const key of [...store.attrs.keys()]) {
    if (!key.startsWith(srcPrefix)) continue
    moveAttrs(client, key, dstPrefix + key.slice(srcPrefix.length))
  }
}

/**
 * Move one key, a directory with its subtree. A live descriptor at either
 * end is the shell's to release, so moving one or over one is EPERM (GNU:
 * `mv /dev/fd/63 /dev/fd/62` is "Operation not permitted"). Mirrors
 * Python's rename.
 */
export async function rename(client: RAMState, src: PathSpec, dst: PathSpec): Promise<void> {
  const s = norm(src.mountPath)
  const d = norm(dst.mountPath)
  if (activePipe(client, s) !== null) throw fsError(src, 'EPERM')
  if (activePipe(client, d) !== null) throw fsError(dst, 'EPERM')
  const now = nowIso()
  checkDestParents(client, dst, d)
  // rename(2) onto its own name succeeds and changes nothing; moving the
  // key onto itself would delete it, and a directory's whole subtree.
  if (s === d) {
    if (client.store.files.has(s) || client.store.dirs.has(s)) return
    throw lookupError(client, src, s)
  }
  checkRename(client, src, s, dst, d)
  const srcFile = client.store.files.get(s)
  if (srcFile !== undefined) {
    client.store.files.set(d, srcFile)
    client.store.files.delete(s)
    client.store.modified.set(d, client.store.modified.get(s) ?? now)
    client.store.modified.delete(s)
    moveAttrs(client, s, d)
    touchParent(client.store, s, now)
    touchParent(client.store, d, now)
    // A file has nothing beneath it: both ends take the unlink flavor.
    return Promise.resolve()
  }
  if (client.store.dirs.has(s)) {
    client.store.dirs.delete(s)
    client.store.dirs.add(d)
    client.store.modified.set(d, client.store.modified.get(s) ?? now)
    client.store.modified.delete(s)
    moveAttrs(client, s, d)
    moveSubtree(client, s, d)
    touchParent(client.store, s, now)
    touchParent(client.store, d, now)
    return Promise.resolve()
  }
  throw lookupError(client, src, s)
}
