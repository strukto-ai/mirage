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

import { record, recordStream, startOp } from '../../../observe/context.ts'
import { VFSName } from '../../../types.ts'
import type { FileRead, PathSpec } from '../../../types.ts'
import { LINE_WINDOW } from '../../generic/constants.ts'
import { leadingLines, trailingLines } from '../../generic/lines.ts'
import { keyStats } from './stat.ts'
import { lookupError } from './dest.ts'
import { eisdir } from '../../../errors/fs.ts'
import type { RedisAccessor } from '../../../accessor/redis.ts'
import { getLogger } from '../../../utils/log.ts'
import { norm } from '../../../utils/path.ts'

const logger = getLogger('mirage.core.redis.fs.read')

/**
 * Read a file, optionally only a byte range of it.
 *
 * Args:
 *   accessor: Redis accessor.
 *   path: the path to read.
 *   options: `{offset, size}`, the byte window, or absent for the whole file.
 */
export async function read(
  accessor: RedisAccessor,
  path: PathSpec,
  options?: { offset?: number; size?: number },
): Promise<Uint8Array> {
  const offset = options?.offset ?? 0
  const size = options?.size ?? null
  const timer = startOp()
  const p = norm(path.mountPath)
  const data =
    offset !== 0 || size !== null
      ? await accessor.store.getFileRange(p, offset, size)
      : await accessor.store.getFile(p)
  if (data === null) {
    if (await accessor.store.hasDir(p)) throw eisdir(path)
    throw await lookupError(accessor.store, path, p)
  }
  record('read', path.virtual, VFSName.REDIS, data.byteLength, timer)
  return data
}

/**
 * Several whole files by virtual path, in one round trip whatever their
 * number (`RedisStoreLike.getFiles`): one that is absent, empty or no file,
 * one longer than `limit`, and one that does not fit in `room` beside the
 * files read before it is left out for its own read to meet. A path named
 * twice is read once. Each file read is recorded as a whole streamed read
 * records it. Mirrors Python's `batch_read`.
 *
 * Args:
 *   accessor: Redis accessor.
 *   paths: the files, all on this mount.
 *   limit: the most bytes worth fetching for one file.
 *   room: the most bytes the files read may come to together, null for no
 *     bound.
 */
export async function batchRead(
  accessor: RedisAccessor,
  paths: readonly PathSpec[],
  limit: number,
  room: number | null = null,
): Promise<Map<string, Uint8Array>> {
  const files = [...new Map(paths.map((p) => [p.virtual, p])).values()]
  const found = await accessor.store.getFiles(
    files.map((p) => norm(p.mountPath)),
    limit,
    room,
  )
  const read = new Map<string, Uint8Array>()
  files.forEach((spec, i) => {
    const data = found[i] ?? null
    if (data === null) return
    const rec = recordStream('read', spec.virtual, VFSName.REDIS)
    if (rec !== null) {
      rec.bytes = data.byteLength
      rec.complete = true
    }
    read.set(spec.virtual, data)
  })
  return read
}

/**
 * Read many files for `BaseVFS.readMany` in two round trips, fetching only
 * bytes a row keeps. The first gets every stat (`keyStats`); a stat request
 * stops there. The second reads the files that fit in `inlineBytes`: whole
 * values (`RedisStoreLike.getFiles`) or a `LINE_WINDOW` slice of each value
 * still at its stat's length (`RedisStoreLike.getWindows`). The Worker store
 * adds a round trip per 500 keys. A file that changed since its stat is
 * skipped. Empty files, directories, missing paths and every file of a failed
 * call are left to the ordinary read. Mirrors Python's `read_many`.
 */
export async function* readMany(
  accessor: RedisAccessor,
  paths: readonly PathSpec[],
  options: { firstLines?: number; lastLines?: number; inlineBytes?: number },
): AsyncIterable<FileRead> {
  const { firstLines, lastLines, inlineBytes } = options
  const files = [...new Map(paths.map((p) => [p.virtual, p])).values()]
  const keys = files.map((p) => norm(p.mountPath))
  let stats: Awaited<ReturnType<typeof keyStats>>
  try {
    stats = await keyStats(
      accessor.store,
      keys.map((key) => [key, false]),
    )
  } catch (err) {
    leave(files.length, err)
    return
  }
  const sized = files.flatMap((path, i) => {
    const stat = stats[i] ?? null
    return stat !== null && (stat.size ?? 0) > 0 ? [{ path, key: keys[i] ?? '', stat }] : []
  })
  if (firstLines === 0) {
    for (const { path, stat } of sized) yield { path, data: new Uint8Array(), stat }
    return
  }
  const whole = firstLines === undefined && lastLines === undefined
  const expected = (size: number): number => (whole ? size : Math.min(size, LINE_WINDOW))
  let left = inlineBytes ?? null
  const chosen = sized.filter(({ stat }) => {
    const take = expected(stat.size ?? 0)
    if (left === null) return true
    if (take > left) return false
    left -= take
    return true
  })
  if (chosen.length === 0) return
  const names = chosen.map(({ key }) => key)
  const lengths = chosen.map(({ stat }) => stat.size ?? 0)
  let found: readonly (Uint8Array | null)[]
  try {
    if (whole) {
      found = await accessor.store.getFiles(names, Math.max(...lengths), inlineBytes ?? null)
    } else {
      if (accessor.store.getWindows === undefined) return
      const windows = await accessor.store.getWindows(
        names,
        firstLines !== undefined ? 0 : -LINE_WINDOW,
        LINE_WINDOW,
        lengths,
      )
      found = windows.map(([length, data], i) => (length === lengths[i] ? data : null))
    }
  } catch (err) {
    leave(chosen.length, err)
    return
  }
  for (const [i, { path, stat }] of chosen.entries()) {
    const size = stat.size ?? 0
    const data = found[i] ?? null
    if (data?.byteLength !== expected(size)) continue
    const complete = data.byteLength === size
    const lines = whole
      ? data
      : firstLines !== undefined
        ? leadingLines(data, firstLines, complete)
        : trailingLines(data, lastLines ?? 0, complete)
    if (lines !== null) yield { path, data: lines, stat }
  }
}

/**
 * Log at debug level that a failed batch call left `count` files to the
 * ordinary read, naming only the error's type: a store's message may carry its
 * URL or a credential. Mirrors Python's `_leave`.
 */
function leave(count: number, err: unknown): void {
  const kind = err instanceof Error ? err.constructor.name : typeof err
  logger.debug?.(`batch read leaves ${String(count)} files: ${kind}`)
}
