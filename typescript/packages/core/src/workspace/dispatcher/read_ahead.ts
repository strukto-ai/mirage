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

import { type FileStat, FileType, type PathSpec } from '../../types.ts'
import { READ_AHEAD_BYTES } from '../planner/constants.ts'
import { Unshared } from '../../cache/errors.ts'
import type { CacheManager } from '../../cache/manager.ts'
import type { MountEntry } from '../mount/mount.ts'
import type { ConcurrencyLimiter } from '../../concurrency/limiter.ts'
import type { SessionAccess } from '../../view/types.ts'
import { getExtension } from '../../utils/filetype.ts'

/**
 * Whether a read-ahead fetches `path`, asked of the mount's index alone: a
 * file its listing sizes within READ_AHEAD_BYTES, and where the store reads a
 * batch, also a file the listing does not size. Mirrors Python's
 * `fits_read_ahead`.
 */
export function fitsReadAhead(entry: FileStat | null, batched: boolean): boolean {
  if (entry !== null && entry.type === FileType.DIRECTORY) return false
  const size = entry?.size ?? null
  return size === null ? batched : size <= READ_AHEAD_BYTES
}

/**
 * The bytes a batch read answered for `virtual`, null when it left the file
 * out. A failed batch is `Unshared`: a read of the file that joined the
 * read-ahead fetches its own, since the file's own read can succeed where the
 * batch failed. Mirrors Python's `answered`.
 */
export async function answered(
  batch: Promise<Map<string, Uint8Array>>,
  virtual: string,
): Promise<Uint8Array | null> {
  let answers: Map<string, Uint8Array>
  try {
    answers = await batch
  } catch (err) {
    throw new Unshared(`read-ahead batch failed: ${String(err)}`)
  }
  return answers.get(virtual) ?? null
}

/**
 * Warm the read cache with one file's own read, holding a permit of the
 * mount's `limiter` while it reads. Mirrors Python's `fill_alone`.
 */
export async function fillAlone(
  manager: CacheManager,
  mount: MountEntry,
  path: PathSpec,
  limiter: ConcurrencyLimiter,
  access: SessionAccess | undefined,
): Promise<void> {
  const release = await limiter.acquire()
  try {
    const filetype = getExtension(path.virtual)
    await manager.fill(
      path,
      () => mount.call('read', path.virtual, [], filetype === null ? {} : { filetype }, access),
      undefined,
      { ahead: true },
    )
  } finally {
    release()
  }
}
