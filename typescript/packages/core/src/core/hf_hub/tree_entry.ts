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

import { asObject, pickString, stringOf } from '../../utils/records.ts'
import * as kp from '../../utils/key_prefix.ts'
import { rstripSlash } from '../../utils/slash.ts'

/**
 * One row of a Hub repository tree.
 *
 * `path` is repo-relative with no leading slash. A subtree listing
 * reports full repo-relative paths too, not paths relative to the
 * subtree, which is what lets a keyPrefix mount fetch only its own
 * subtree and strip the prefix.
 *
 * `size` is the *content* length. For an LFS file this is the real size,
 * never the 135-byte pointer; reporting the pointer would make wc -c and
 * ls -l lie and risk truncated copies over FUSE.
 *
 * `oid` is the git object sha. Content-addressed, so it is the strongest
 * fingerprint available and identical bytes carry an identical oid.
 */
export interface TreeEntry {
  path: string
  type: string
  oid: string
  size?: number | undefined
  /** The date of the commit that last touched the path, when the listing
   * was expanded; '' otherwise. */
  lastModified: string
  lastCommit: string
  /** The LFS sha256, '' for a regular git blob. */
  lfsOid: string
  /** The Xet content hash, '' when the file is not Xet-backed. */
  xetHash: string
}

/** Turn one tree row into a TreeEntry. */
export function parseEntry(item: Record<string, unknown>): TreeEntry {
  const lfs = asObject(item.lfs)
  const commit = asObject(item.lastCommit)
  const size = item.size
  return {
    path: stringOf(item, 'path'),
    type: pickString(item, 'type') ?? 'file',
    oid: stringOf(item, 'oid'),
    size: typeof size === 'number' ? size : undefined,
    lastModified: stringOf(commit, 'date'),
    lastCommit: stringOf(commit, 'id'),
    lfsOid: stringOf(lfs, 'oid'),
    xetHash: stringOf(item, 'xetHash'),
  }
}

/** Fold one page of tree rows into the mount's listing. */
export function collect(rows: unknown, prefix: string, into: Map<string, TreeEntry>): void {
  const stem = rstripSlash(prefix)
  for (const item of Array.isArray(rows) ? rows : []) {
    if (typeof item !== 'object' || item === null) continue
    const entry = parseEntry(item as Record<string, unknown>)
    if (entry.path === '') continue
    // A prefix mount lists its own subtree, and the row naming that directory
    // is not a child of anything. `kp.strip` cannot drop it on its own: the
    // prefix is normalized with a trailing slash, so the bare directory path
    // does not start with it and comes back unchanged, which would key the
    // prefix itself under the mount root.
    if (stem !== '' && entry.path === stem) continue
    const rel = prefix === '' ? entry.path : kp.strip(prefix, entry.path)
    if (rel !== '') into.set(rel, entry)
  }
}
