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

import { readVersioned, writeCondition } from '../../cache/context.ts'
import { OwnRead, type RewriteWriteFn } from '../../cache/types.ts'
import { eexist, einval, eisdir, enotsup, isEnotdir, isMissingPath } from '../../errors/fs.ts'
import { FileType, type FileStat, type PathSpec, type StatFn } from '../../types.ts'
import { chunks } from '../../io/cooperative.ts'
import { ByteSpool } from '../../io/spool.ts'
import { closeQuietly } from '../../io/stream.ts'
import type { ByteSource } from '../../io/types.ts'
import { CHUNK_SIZE } from '../../io/constants.ts'

export type ReadFn = (path: PathSpec) => Promise<Uint8Array>
export type WriteFn<Written = unknown> = RewriteWriteFn<Written>

/**
 * Append by spooling the file and writing it back whole, its bytes and the
 * new ones streamed, so memory holds a chunk at a time whatever the sizes and
 * the write carries the version the read did. The new bytes are spooled
 * before the file is read: a streamed write lets its path go while its source
 * is pulled, so a write landing meanwhile is in the file the replacement is
 * made from.
 *
 * Existing-file rewrites follow the mount's write policy, and a missing file
 * is created only while it is still absent. A zero-byte append is an open for
 * appending with nothing written after it (`cmd >> f` opens `f` before `cmd`
 * runs): it creates a missing file and leaves an existing one alone, so it
 * costs a stat rather than moving the whole object twice to add nothing, and
 * cannot put back bytes a concurrent writer had just replaced. `read` fills a
 * spool with the whole file and answers the version the read carried; only
 * ENOENT means empty. Mirrors Python's `append_by_spooled_rewrite`.
 */
export async function appendBySpooledRewrite<Written>(
  read: (path: PathSpec, spool: ByteSpool) => Promise<string | null>,
  write: RewriteWriteFn<Written>,
  stat: StatFn,
  path: PathSpec,
  data: ByteSource,
): Promise<Written | undefined> {
  const incoming = new ByteSpool()
  const spool = new ByteSpool()
  try {
    await incoming.fill(data)
    if (incoming.size === 0) {
      let found: FileStat
      try {
        found = await stat(path)
      } catch (error) {
        if (!isMissingPath(error)) throw error
        return await write({
          path,
          body: new Uint8Array(),
          condition: await writeCondition(path, 'put', OwnRead.ABSENT),
        })
      }
      if (found.type === FileType.DIRECTORY) throw eisdir(path)
      return
    }
    let own: string | OwnRead
    try {
      own = (await read(path, spool)) ?? OwnRead.UNKNOWN
    } catch (error) {
      if (!isMissingPath(error) || spool.size > 0) throw error
      own = OwnRead.ABSENT
    }
    return await write({
      path,
      body: spliced(spool, spool.size, incoming),
      condition: await writeCondition(path, 'put', own),
    })
  } finally {
    await incoming.close()
    await spool.close()
  }
}

/**
 * `appendBySpooledRewrite` over a streaming reader, which hands the version
 * it read to the callback it is given. Mirrors Python's
 * `append_by_streamed_rewrite`.
 */
export async function appendByStreamedRewrite<Written>(
  read: (path: PathSpec, onVersion: (version: string | null) => void) => AsyncIterable<Uint8Array>,
  write: RewriteWriteFn<Written>,
  stat: StatFn,
  path: PathSpec,
  data: ByteSource,
): Promise<Written | undefined> {
  return appendBySpooledRewrite(
    async (target, spool) => {
      let seen: string | null = null
      await spool.fill(
        read(target, (version) => {
          seen = version
        }),
      )
      return seen
    },
    write,
    stat,
    path,
    data,
  )
}

/**
 * Append over a plain whole-file read and write, as the layers above the
 * dispatcher have them (an open file's core, a runtime's files): the file is
 * read fresh into a spool, a chunk at a time in memory and the rest in the
 * host's scratch storage, and only then written back as one stream of its
 * bytes followed by the new ones, so memory holds a chunk whatever the sizes.
 * The read is staged rather than handed to the write as it comes: a writer
 * that empties its file before it pulls its source (disk opens it for
 * writing, RAM resets the key) would read back nothing. A missing file starts
 * empty; any other failure, or a read that fails once it has bytes,
 * propagates, since writing the new bytes alone would replace content never
 * read. `data` is consumed once. Mirrors Python's `append_through_spool`.
 */
export async function appendThroughSpool(
  read: () => Promise<ByteSource>,
  write: (body: ByteSource) => Promise<void>,
  data: ByteSource,
): Promise<void> {
  const spool = new ByteSpool()
  try {
    try {
      await spool.fill(await read())
    } catch (error) {
      if (!isMissingPath(error) || spool.size > 0) throw error
    }
    await write(appended(spool, data))
  } finally {
    await spool.close()
    await closeQuietly(data)
  }
}

/** The spooled file, then the bytes added to it. Mirrors Python's `_appended`. */
async function* appended(spool: ByteSpool, data: ByteSource): AsyncGenerator<Uint8Array> {
  yield* spool.stream()
  yield* chunks(data)
}

/**
 * Write at an offset by spooling the file and writing it back whole, its
 * head, the new bytes and its tail streamed, so memory holds a chunk at a
 * time whatever the sizes. The new bytes are spooled before the file is
 * read: a streamed write lets its path go while its source is pulled, so a
 * write landing meanwhile is in the file the replacement is made from.
 *
 * A zero-length pwrite(2) on an existing file changes nothing and must not
 * read the file back: a concurrent writer's update between the stat and a
 * write would be clobbered by the stale contents. On a missing file it
 * creates an empty one. A key store answers a read of a directory's name as
 * a missing key, so a read that misses is checked against stat before
 * writing: writing there would put an object beside the directory. `read`
 * fills a spool with the whole file and answers the version the read
 * carried. Mirrors Python's `pwrite_by_streamed_rewrite`.
 */
export async function pwriteByStreamedRewrite(
  read: (path: PathSpec, spool: ByteSpool) => Promise<string | null>,
  write: RewriteWriteFn<unknown>,
  stat: StatFn,
  path: PathSpec,
  data: ByteSource,
  offset: number,
): Promise<void> {
  const incoming = new ByteSpool()
  const spool = new ByteSpool()
  try {
    await incoming.fill(data)
    if (incoming.size === 0) {
      let found: FileStat
      try {
        found = await stat(path)
      } catch (error) {
        if (!isMissingPath(error)) throw error
        await write({
          path,
          body: new Uint8Array(),
          condition: await writeCondition(path, 'put', OwnRead.ABSENT),
        })
        return
      }
      if (found.type === FileType.DIRECTORY) throw eisdir(path)
      return
    }
    let own: string | OwnRead | null
    try {
      own = (await read(path, spool)) ?? OwnRead.UNKNOWN
    } catch (error) {
      if (!isMissingPath(error) || spool.size > 0) throw error
      let missing: FileStat | null = null
      try {
        missing = await stat(path)
      } catch (statError) {
        if (!isMissingPath(statError)) throw statError
      }
      if (missing !== null && missing.type === FileType.DIRECTORY) throw eisdir(path)
      own = OwnRead.ABSENT
    }
    await write({
      path,
      body: spliced(spool, offset, incoming),
      condition: await writeCondition(path, 'put', own),
    })
  } finally {
    await incoming.close()
    await spool.close()
  }
}

/**
 * The spooled file with new bytes laid over it from `offset`: its head,
 * zeros where it ends before `offset`, the new bytes, then what it holds past
 * them. Mirrors Python's `_spliced`.
 */
async function* spliced(
  spool: ByteSpool,
  offset: number,
  incoming: ByteSpool,
): AsyncGenerator<Uint8Array> {
  yield* spool.stream(0, offset)
  for (let at = spool.size; at < offset; at += CHUNK_SIZE)
    yield new Uint8Array(Math.min(CHUNK_SIZE, offset - at))
  yield* incoming.stream()
  yield* spool.stream(offset + incoming.size)
}

/**
 * Resize by reading the file and writing it back padded or cut.
 *
 * For a store with no partial write. It cannot hold `noCreate` atomically,
 * so it refuses that before writing anything, as it does a negative length
 * (EINVAL). Emptying reads nothing, so its
 * write carries the version the agent read. Mirrors Python's
 * `truncate_by_rewrite`.
 */
export async function truncateByRewrite(
  read: ReadFn,
  write: RewriteWriteFn<unknown>,
  path: PathSpec,
  length: number,
  noCreate: boolean,
): Promise<void> {
  if (noCreate) throw enotsup('emulated', 'truncate --no-create', path)
  expectOffset(length, path)
  if (length === 0) {
    await write({ path, body: new Uint8Array(0), condition: await writeCondition(path, 'put') })
    return
  }
  let data: Uint8Array
  let own: string | OwnRead | null
  try {
    ;[data, own] = await readVersioned(path, () => read(path))
    own = own ?? OwnRead.UNKNOWN
  } catch (error) {
    if (!isMissingPath(error)) throw error
    data = new Uint8Array(0)
    own = OwnRead.ABSENT
  }
  const out = new Uint8Array(length)
  out.set(data.subarray(0, length))
  await write({ path, body: out, condition: await writeCondition(path, 'put', own) })
}

/** A pwrite offset, refused with EINVAL when negative. Mirrors Python's `expect_offset`. */
export function expectOffset(offset: number, path: PathSpec): number {
  if (!Number.isInteger(offset) || offset < 0) throw einval(path)
  return offset
}

/**
 * Refuse a mkdir of a name that is taken, as mkdir(2) does.
 *
 * mkdir(2) refuses a name that exists, file or directory, and `mkdir -p`
 * passes only a directory. Not every backend's create says so (a Graph 409
 * on a folder, Nextcloud's MKCOL 405), so both callers look the name up
 * before the create. A directory under `-p` still reaches the
 * create, which keeps it durable (an object store writes the marker of a
 * directory only a key implied), and a name that cannot be looked up is left
 * to it too, to answer ENOENT or ENOTDIR. Mirrors Python's `refuse_taken`.
 */
export async function refuseTaken(stat: StatFn, path: PathSpec, parents: boolean): Promise<void> {
  let row: FileStat
  try {
    row = await stat(path)
  } catch (error) {
    if (isMissingPath(error) || isEnotdir(error)) return
    throw error
  }
  if (parents && row.type === FileType.DIRECTORY) return
  throw eexist(path)
}
