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

import type { BigIntStats, Dirent } from 'node:fs'
import { close as fsClose, fstat as fsFstat, open as fsOpen, read as fsRead } from 'node:fs'
import { constants, lstat, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { DiskAccessor } from '../../accessor/disk.ts'
import type { FileEntry, FileStat, PathSpec, SearchFilter } from '@struktoai/mirage-core/types'
import { wallNs } from '@struktoai/mirage-core/utils/dates'
import { BINARY_EXTENSIONS, getExtension } from '@struktoai/mirage-core/utils/filetype'
import { mountedPath } from '@struktoai/mirage-core/utils/key_prefix'
import { getLogger } from '@struktoai/mirage-core/utils/log'
import { rstripSlash } from '@struktoai/mirage-core/utils/slash'
import { compareCodePoints } from '@struktoai/mirage-core/utils/sort'
import { statOf } from './stat.ts'
import { insidePath, resolveInside, shownTarget } from './utils.ts'

const logger = getLogger('mirage.core.disk.search')

// Past this many candidates the ordinary walk, which reads ahead in
// batches, costs no more than reading each candidate on its own.
export const MAX_CANDIDATES = 512
// The entries rg reads to decide which files it searches.
const IGNORE_NAMES = new Set(['.git', '.gitignore', '.ignore', '.rgignore'])
export const CHUNK = 1 << 20
// Never through a link, and never waiting on a FIFO that replaced a file.
const OPEN_FILE = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

// The letters whose case folds reach ASCII, as UTF-8 read one byte a
// character, with the letter each counts as when case is ignored: grep and rg
// fold ı to i, ſ to s and the Kelvin sign to k, and İ lowers to i.
const FOLDS: readonly (readonly [string, string])[] = [
  ['\u00c4\u00b0', 'i'],
  ['\u00c4\u00b1', 'i'],
  ['\u00c5\u00bf', 's'],
  ['\u00e2\u0084\u00aa', 'k'],
]

/**
 * The bytes a file holds when it may match one of `texts`, one character a
 * byte: each text as UTF-8, or under `ignoreCase` printable ASCII lowered.
 * Null when a text yields none. Mirrors Python's `_literals`.
 */
function literals(texts: readonly string[], ignoreCase: boolean): string[] | null {
  const found = new Set<string>()
  for (const text of texts) {
    if (!text) return null
    if (!ignoreCase) found.add(Buffer.from(text, 'utf8').toString('latin1'))
    else if (/^[ -~]+$/.test(text)) found.add(text.toLowerCase())
    else return null
  }
  return found.size ? [...found] : null
}

/**
 * `window` as a search ignoring case compares it: each letter whose case folds
 * reach ASCII rewritten as that letter, then lowered. Mirrors Python's
 * `_folded`.
 */
function folded(window: Buffer): string {
  let text = window.toString('latin1')
  for (const [letter, ascii] of FOLDS) text = text.replaceAll(letter, ascii)
  return text.toLowerCase()
}

/**
 * Whether the open file may match, and its bytes when they come to no more
 * than `keep`. It may match when it holds one of `needles`, a match across two
 * reads included, or starts with a UTF-16 byte order mark, which rg decodes
 * before it matches. Under `ignoreCase` a match may take up to three bytes a
 * letter (`folded`). Reading stops at the first match unless the bytes are
 * still wanted, and each read is sized from `size`, so a small file costs no
 * full chunk. The file is read through its descriptor: a FileHandle's
 * bookkeeping costs more than the read of a small file. The walk decides a
 * file, which is then a candidate without its bytes, once it has grown past
 * `size`, once a read of a file longer than a chunk finds a NUL byte before
 * any match (rg stops reading there, grep reads on), and once `signal` is
 * aborted. Mirrors Python's `_holds`.
 *
 * @param fd the open file
 * @param size its size when opened
 * @param needles the bytes, one character a byte, one of which a match holds,
 *   lowered under `ignoreCase`
 * @param ignoreCase whether the file's bytes are folded (`folded`) before they
 *   are compared
 * @param keep the most bytes worth returning
 * @param signal the search's abort signal
 */
async function holds(
  fd: number,
  size: number,
  needles: readonly string[],
  ignoreCase: boolean,
  keep: number,
  signal?: AbortSignal,
): Promise<[boolean, Uint8Array | null]> {
  const overlap = (ignoreCase ? 3 : 1) * Math.max(...needles.map((needle) => needle.length)) - 1
  let parts: Buffer[] | null = []
  let held = 0
  let tail = Buffer.alloc(0)
  let hit = false
  for (let at = 0; ;) {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK, size - at + 1))
    const bytesRead = await new Promise<number>((resolve, reject) => {
      fsRead(fd, chunk, 0, chunk.byteLength, at, (err, n) => {
        if (err) reject(err)
        else resolve(n)
      })
    })
    if (bytesRead === 0) break
    const got = chunk.subarray(0, bytesRead)
    if (at === 0) hit = got[0] === 0xfe || got[0] === 0xff
    at += bytesRead
    if (at > size || signal?.aborted === true || (!hit && size > CHUNK && got.includes(0))) {
      return [true, null]
    }
    if (parts !== null) {
      held += bytesRead
      if (held <= keep) parts.push(got)
      else parts = null
    }
    if (!hit) {
      const window = tail.byteLength ? Buffer.concat([tail, got]) : got
      if (ignoreCase) {
        const text = folded(window)
        hit = needles.some((needle) => text.includes(needle))
      } else {
        hit = needles.some((needle) => window.includes(needle, 0, 'latin1'))
      }
      tail = Buffer.from(window.subarray(Math.max(window.byteLength - overlap, 0)))
    }
    if (hit && parts === null) break
  }
  if (parts === null) return [hit, null]
  const joined = Buffer.concat(parts, held)
  return [hit, new Uint8Array(joined.buffer, joined.byteOffset, joined.byteLength)]
}

/**
 * Every entry below the host folder `dir`, each with its path from the folder
 * the walk began in, the folder holding it, that folder's identity and whether
 * the search leaves it unread, in name order as a listing gives them, the
 * order a tree is most often written in, so cold reads run along the disk.
 * node:fs opens no folder relative to another, so each folder's path must
 * still name the folder proven once it is listed, and a subfolder's identity
 * is taken while its parent is still the one proven: a host folder swapped for
 * a link cannot lead the walk out of the tree. Mirrors Python's `_walk`.
 *
 * A hidden entry and all below it are left unread, and so is all below a
 * folder holding one of rg's ignore files or a repository: rg may never
 * search them, and grep reads them itself. A folder `admits` answers false
 * for is listed but not entered. Once `signal` is aborted the walk lists,
 * yields and enters nothing more.
 *
 * @param dir the host folder
 * @param folder its path from the folder the walk began in, with a trailing
 *   slash; empty for that folder
 * @param proven the identity `dir` was proven as
 * @param unread whether the search leaves this folder unread
 * @param admits whether the command's walk may search an entry, by its path
 *   and whether it is a folder; undefined for every entry
 * @param signal the search's abort signal
 */
async function* walk(
  dir: string,
  folder: string,
  proven: BigIntStats,
  unread = false,
  admits?: (key: string, isDir: boolean) => boolean,
  signal?: AbortSignal,
): AsyncGenerator<[string, string, Dirent, BigIntStats, boolean]> {
  const stopped = (): boolean => signal?.aborted === true
  if (stopped()) return
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    compareCodePoints(a.name, b.name),
  )
  const listed = await stat(dir, { bigint: true })
  if (listed.dev !== proven.dev || listed.ino !== proven.ino) {
    throw new Error(`${dir} moved during the search`)
  }
  const left = unread || entries.some((entry) => IGNORE_NAMES.has(entry.name))
  for (const entry of entries) {
    if (stopped()) return
    yield [folder + entry.name, dir, entry, proven, left || entry.name.startsWith('.')]
  }
  for (const entry of entries) {
    if (stopped()) return
    if (!entry.isDirectory()) continue
    if (admits !== undefined && !admits(folder + entry.name, true)) continue
    const child = join(dir, entry.name)
    const seen = await lstat(child, { bigint: true })
    const parent = await stat(dir, { bigint: true })
    if (!seen.isDirectory() || parent.dev !== proven.dev || parent.ino !== proven.ino) {
      throw new Error(`${child} moved during the search`)
    }
    yield* walk(
      child,
      `${folder}${entry.name}/`,
      seen,
      left || entry.name.startsWith('.'),
      admits,
      signal,
    )
  }
}

/**
 * Whether the host folder holds more than `limit` entries that are no folder,
 * counted before any file is read, or `signal` was aborted before the count
 * ended. Mirrors Python's `_over`.
 */
async function over(
  dir: string,
  proven: BigIntStats,
  limit: number,
  signal?: AbortSignal,
): Promise<boolean> {
  let count = 0
  for await (const [, , entry] of walk(dir, '', proven, false, undefined, signal)) {
    if (!entry.isDirectory() && ++count > limit) return true
  }
  return signal?.aborted === true
}

/**
 * The entries below the folder `spec` a search for `needles` may match, each
 * with its path from that folder, or null when the search cannot answer for
 * every file there.
 *
 * Every regular file but those `walk` leaves unread, those with a binary
 * extension, which the walk reads only under -a, and those `admits` excludes
 * by name or size is read, `width` at once, and each read keeps its
 * folder's path naming the folder proven, as a batch read does. A read sets
 * aside room for its file's bytes before it starts, so the reads at once hold
 * no more than `keep` together, and a file the room left cannot hold is read
 * only to its first match. A file
 * `admits` answers false for is left out, with every file below a folder it
 * answers false for. A file left unread, a host link the mount shows, and an
 * entry that is neither a regular file nor a folder, is a candidate unread,
 * so the walk meets it as it would anyway; a link the mount hides is left
 * out, as every listing leaves it out. rg's ignore files and repository markers are
 * candidates whatever they hold, and each regular candidate it reads carries
 * its stat and, while the bytes kept fit in `keep`, its bytes. Null when
 * `spec` is no folder, a
 * folder or file cannot be opened or read (the walk then meets it and reports
 * it), the folder holds more than `limit` entries that are no folder, more
 * than `MAX_CANDIDATES` entries are candidates, or `signal` is aborted.
 * Mirrors Python's `_scan`.
 *
 * @param accessor the mount's disk handle
 * @param spec the folder searched
 * @param needles the bytes, one character a byte, one of which a match holds
 * @param ignoreCase whether ASCII letters compare without case
 * @param limit the mount's walk limit; -1 for none
 * @param keep the most bytes of candidates to return
 * @param width how many files are read at once (`concurrentReads`)
 * @param admits whether the command's walk may search an entry, by its path
 *   and whether it is a folder; undefined for every entry
 * @param signal the search's abort signal, which ends the walk and leaves
 *   every file unread
 */
async function scan(
  accessor: DiskAccessor,
  spec: PathSpec,
  needles: readonly string[],
  ignoreCase: boolean,
  limit: number,
  keep: number,
  width: number,
  admits?: SearchFilter,
  signal?: AbortSignal,
): Promise<[string, FileStat | null, Uint8Array | null][] | null> {
  const root = accessor.root
  const found: [string, FileStat | null, Uint8Array | null][] = []
  const reading = new Set<Promise<void>>()
  let failed: unknown = null
  let room = keep
  const nowNs = wallNs()
  const check = async (
    rel: string,
    dir: string,
    name: string,
    proven: BigIntStats,
    marker: boolean,
  ): Promise<void> => {
    const file = join(dir, name)
    const fd = await new Promise<number>((resolve, reject) => {
      fsOpen(file, OPEN_FILE, (err, opened) => {
        if (err) reject(err)
        else resolve(opened)
      })
    })
    const described = () =>
      new Promise<BigIntStats>((resolve, reject) => {
        fsFstat(fd, { bigint: true }, (err, st) => {
          if (err) reject(err)
          else resolve(st)
        })
      })
    let info: BigIntStats
    let hit = false
    let data: Uint8Array | null = null
    let share = 0
    let kept = 0
    try {
      try {
        info = await described()
        if (!info.isFile()) throw new Error(`${file} changed during the search`)
        const size = Number(info.size)
        if (marker || admits?.maxFilesize === undefined || size <= admits.maxFilesize) {
          share = size <= room ? size : 0
          room -= share
          ;[hit, data] = await holds(fd, size, needles, ignoreCase, share, signal)
          if (hit || marker) info = await described()
        }
      } finally {
        await new Promise<void>((resolve, reject) => {
          fsClose(fd, (err) => {
            if (err) reject(err)
            else resolve()
          })
        })
      }
      const parent = await stat(dir, { bigint: true })
      if (parent.dev !== proven.dev || parent.ino !== proven.ino) {
        throw new Error(`${dir} moved during the search`)
      }
      if (!hit && !marker) return
      const row = await statOf(name, info, nowNs, accessor.folderVersions, file)
      kept = data?.byteLength ?? 0
      found.push([rel, row, data])
    } finally {
      room += share - kept
    }
  }
  try {
    const host = insidePath(root, spec.mountPath)
    const top = await stat(host, { bigint: true })
    if (!top.isDirectory()) return null
    await resolveInside(root, spec)
    if (limit >= 0 && (await over(host, top, limit, signal))) return null
    try {
      for await (const [rel, dir, entry, proven, unread] of walk(
        host,
        '',
        top,
        false,
        admits,
        signal,
      )) {
        if (failed !== null || found.length > MAX_CANDIDATES || signal?.aborted === true) break
        const marker = IGNORE_NAMES.has(entry.name)
        if (entry.isDirectory()) {
          if (marker) found.push([rel, null, null])
        } else if (!marker && admits !== undefined && entry.isFile() && !admits(rel, false)) {
          continue
        } else if (
          unread ||
          !entry.isFile() ||
          BINARY_EXTENSIONS.has(getExtension(entry.name) ?? '')
        ) {
          const shown =
            !entry.isSymbolicLink() || (await shownTarget(root, join(dir, entry.name))) !== null
          if (shown) found.push([rel, null, null])
        } else {
          const task: Promise<void> = check(rel, dir, entry.name, proven, marker).then(
            () => {
              reading.delete(task)
            },
            (err: unknown) => {
              failed ??= err
              reading.delete(task)
            },
          )
          reading.add(task)
          if (reading.size >= width) await Promise.race(reading)
        }
      }
    } finally {
      await Promise.all(reading)
    }
  } catch (err) {
    failed ??= err
  }
  if (signal?.aborted === true) failed ??= signal.reason
  if (failed !== null) {
    logger.debug?.(`search of ${spec.virtual} reads every file`, failed)
    return null
  }
  return found.length > MAX_CANDIDATES ? null : found
}

/**
 * The candidates below `scope` for any of `texts`, from one read of every file
 * the command's walk may search (`scan`), each regular one with its stat and,
 * while they fit in `inlineBytes` together, its bytes. Mirrors Python's
 * `search_files`.
 *
 * @param accessor the mount's disk handle
 * @param scope the folder searched
 * @param texts alternative literals
 * @param ignoreCase whether ASCII letters compare without case
 * @param inlineBytes the most bytes of contents to return
 * @param limit the mount's walk limit; -1 for none
 * @param width how many files are read at once (`concurrentReads`)
 * @param admits whether the command's walk may search an entry, by its path
 *   from `scope` and whether it is a folder; undefined for every entry
 * @param signal the search's abort signal, which stops the scan
 */
export async function searchFiles(
  accessor: DiskAccessor,
  scope: PathSpec,
  texts: readonly string[],
  ignoreCase: boolean,
  inlineBytes: number,
  limit: number,
  width: number,
  admits?: SearchFilter,
  signal?: AbortSignal,
): Promise<AsyncIterable<FileEntry> | null> {
  const needles = literals(texts, ignoreCase)
  if (needles === null) return null
  const found = await scan(
    accessor,
    scope,
    needles,
    ignoreCase,
    limit,
    Math.max(inlineBytes, 0),
    width,
    admits,
    signal,
  )
  if (found === null) return null
  const base = rstripSlash(scope.mountPath)
  // eslint-disable-next-line @typescript-eslint/require-await
  const entries = async function* (): AsyncIterable<FileEntry> {
    for (const [rel, row, content] of found) {
      yield {
        path: mountedPath(scope, `${base}/${rel}`),
        ...(row === null ? {} : { stat: row }),
        ...(content === null ? {} : { content }),
      }
    }
  }
  return entries()
}
