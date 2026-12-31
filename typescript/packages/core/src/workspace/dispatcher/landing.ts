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

import type { MountEntry } from '../mount/mount.ts'
import type { StagedFile } from '../../cache/staged/types.ts'
import type { PathSpec } from '../../types.ts'
import { edquot } from '../../errors/fs.ts'
import { closeQuietly } from '../../io/stream.ts'
import type { ByteSource } from '../../io/types.ts'
import { concat } from '../../stdlib/bytes.ts'

// A call a staged unit's stage leaves to the store. Mirrors Python's
// `UNHELD`.
export const UNHELD: unique symbol = Symbol('unheld')

/**
 * Await every write of a landing, then throw what the first that failed
 * threw: none outlives the names the landing holds, so a later write to one
 * of them never lands under an earlier one still running. Mirrors Python's
 * `await_all`.
 */
export async function awaitAll(work: readonly Promise<unknown>[]): Promise<void> {
  const settled = await Promise.allSettled(work)
  for (const outcome of settled) {
    if (outcome.status === 'rejected') throw outcome.reason
  }
}

/**
 * Where a mount keeps the bytes a landing writes, as its storage location
 * names it; empty for a backend that names none (Box, Dropbox), which a
 * restart cannot tell from another account or folder of the same service, so
 * it writes nothing there. Mirrors Python's `landing_location`.
 */
export function landingLocation(mount: MountEntry): string {
  return mount.vfs.storageLocation() ?? ''
}

/**
 * Whether a crash could cut a landing off with some of its files written: it
 * takes more than one request. One file takes one, and so does one mount
 * whose store writes every file in one batch. Mirrors Python's `cut_short`.
 */
export function cutShort(
  files: readonly StagedFile[],
  mounts: ReadonlyMap<string, MountEntry>,
): boolean {
  if (files.length === 1) return false
  const [only, ...others] = [...mounts.values()]
  if (only === undefined || others.length > 0) return true
  return !only.batchesWrite() || files.some((held) => held.appended)
}

/**
 * A streamed write's bytes, whole, for a unit to hold: a stream longer than
 * every unit may hold together refuses the write with EDQUOT before the rest
 * is read. Each chunk is copied as it comes, so a producer that reuses its
 * buffer does not change what is held. Mirrors Python's `collected`.
 */
export async function collected(data: unknown, limit: number, path: PathSpec): Promise<Uint8Array> {
  if (data instanceof Uint8Array) return data
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for await (const chunk of data as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength
      if (size > limit) throw edquot(path)
      chunks.push(new Uint8Array(chunk))
    }
  } finally {
    await closeQuietly(data as ByteSource)
  }
  return concat(chunks)
}
