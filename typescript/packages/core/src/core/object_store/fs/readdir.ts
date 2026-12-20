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

import { DirListing, FileStat, FileType, type PathSpec } from '../../../types.ts'
import { contentTypeForPath } from '../../../utils/filetype.ts'
import type { ChildEntry, TreeEntry } from '../driver.ts'
import type { Accessor } from '../../../accessor/base.ts'
import { eacces, enotsup, isEacces, listingError } from '../../../errors/fs.ts'
import * as kp from '../../../utils/key_prefix.ts'
import { rawPathOf } from '../../../utils/key_prefix.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { compareCodePoints } from '../../../utils/sort.ts'
import type { ObjectStoreDriver, ReaddirFn, TreeFn, WalkFn } from '../driver.ts'
import { provesDirectory } from './stat.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.core.object_store.fs.readdir')

/** An unseen directory preceding a kept name must also prefix the last
 * sibling in that run. Stop at two distinct candidates. */
function lateDirs(keys: Iterable<string>, reached: string): string[] {
  let last = ''
  for (const key of keys) if (compareCodePoints(key, last) > 0) last = key
  const late: string[] = []
  for (let at = last.lastIndexOf('/') + 2; at < last.length; at++) {
    if (last.charAt(at) < '/' && compareCodePoints(reached, last.slice(0, at) + '/') <= 0) {
      late.push(last.slice(0, at))
      if (late.length === 2) break
    }
  }
  return late
}

async function probeFile<A extends Accessor, C>(
  driver: ObjectStoreDriver<A, C>,
  conn: C,
  kpfx: string,
  named: PathSpec,
  key: string,
): Promise<boolean> {
  try {
    return (await driver.head(conn, kp.apply(kpfx, key))) !== null
  } catch (err) {
    if (isEacces(err)) throw eacces(named)
    throw err
  }
}

async function probeDir<A extends Accessor, C>(
  driver: ObjectStoreDriver<A, C>,
  conn: C,
  kpfx: string,
  named: PathSpec,
  key: string,
  pagePrefix?: ChildEntry['pagePrefix'],
): Promise<boolean> {
  const prefix = kp.applyDir(kpfx, key)
  return pagePrefix?.(prefix) ?? provesDirectory(driver, conn, prefix, named)
}

/** Build a prefix listing over one driver. Mirrors Python's `make_readdir`. */
export function makeReaddir<A extends Accessor, C>(driver: ObjectStoreDriver<A, C>): ReaddirFn<A> {
  return async function readdir(accessor, path, limit) {
    // When called from resolveGlob with a pattern (e.g. *.txt), use
    // path.directory for the listing. Direct callers (ls, ops) pass
    // pattern=null so path.virtual is used. The store lists in key order, so
    // a walk's limit stops it at the first names, once it has listed past
    // where a kept file could still prove a directory (`b` then `b/`) or a
    // later revision.
    const rawPath = rawPathOf(path.pattern !== null ? path.dir : path)
    const kpfx = driver.keyPrefixOf(accessor)
    const pfx = kp.applyDir(kpfx, rawPath)
    const names = new Set<string>()
    const dirKeys = new Set<string>()
    const sizes = new Map<string, number | null>()
    const times = new Map<string, string>()
    const prints = new Map<string, string | null>()
    let sawKey = false
    let cut = false
    let past: string | null = null
    let scanTo: string | undefined
    let last = ''
    const { conn, close } = await driver.connect(accessor)
    try {
      for await (const child of driver.listChildren(conn, pfx)) {
        sawKey = true
        if (child.kind === 'marker') continue
        const key = '/' + kp.strip(kpfx, child.key)
        if (past !== null) {
          const reached = child.kind === 'd' ? key + '/' : key
          if (compareCodePoints(reached, past) > 0) {
            const [folder, another] = lateDirs([last], reached)
            cut = true
            if (folder === undefined) break
            if (another === undefined) {
              try {
                if (
                  folder + '/' === reached ||
                  (await probeDir(driver, conn, kpfx, path, folder, child.pagePrefix))
                ) {
                  names.add(folder)
                  dirKeys.add(folder)
                }
                break
              } catch (err) {
                if (!isEacces(err)) throw err
                logger.debug?.('probe refused, continuing listing', err)
              }
            }
            scanTo = folder
            past = folder + '/'
          }
          if (!names.has(key)) {
            cut = true
            if (child.kind !== 'd' || compareCodePoints(key, last) > 0) continue
          }
        }
        names.add(key)
        if (child.kind === 'd') {
          dirKeys.add(key)
          if (key === scanTo) break
        } else {
          sizes.set(key, child.size ?? null)
          times.set(key, child.modified ?? '')
          prints.set(key, child.fingerprint ?? null)
        }
        if (past === null && limit !== undefined && names.size >= limit) {
          past = ''
          for (const k of names) {
            if (compareCodePoints(k, last) > 0) last = k
            if (!dirKeys.has(k) && compareCodePoints(k + '/', past) > 0) past = k + '/'
          }
        }
      }
      if (!sawKey && rstripSlash(rawPath) !== '') {
        // An empty directory is a zero-byte marker object keyed at the
        // prefix itself, so a prefix holding no key at all -- not even that
        // marker -- is a path the store does not have. Without this, `ls`
        // on a missing path rendered an empty directory and exited 0 where
        // every real filesystem reports ENOENT. The mount root is exempt:
        // it exists because it is mounted.
        throw await listingError(
          path,
          rawPath,
          (p) => probeFile(driver, conn, kpfx, path, p),
          (p) => probeDir(driver, conn, kpfx, path, p),
        )
      }
    } finally {
      await close()
    }
    const unique = [...names].sort(compareCodePoints)
    if (limit !== undefined && unique.length > limit) unique.length = limit
    if (unique.length > driver.scopeError) {
      logger.warn?.(
        `${driver.vfs} readdir: ${path.virtual} returned ` +
          `${String(unique.length)} entries (limit ${String(driver.scopeError)})`,
      )
    }
    const rows = unique.map((key) => {
      const name = key.slice(key.lastIndexOf('/') + 1)
      // Store "folders" are synthetic prefixes with no object of their own,
      // so there is no mtime or size to record. A name that is a key and a
      // prefix both lists as the directory, as a walk enters it.
      if (dirKeys.has(key)) return new FileStat({ name, type: FileType.DIRECTORY })
      return fileRow(name, sizes.get(key) ?? null, times.get(key), prints.get(key) ?? null)
    })
    return cut ? new DirListing({ entries: rows, partial: true }) : rows
  }
}

/**
 * Every key under a directory, in one recursive listing: every key under the
 * directory's prefix, as `listSubtree` gives them, markers included; null
 * once the listing passes `limit` keys, before it pages further. Mirrors
 * Python's `collect_tree_entries`.
 */
export async function collectTreeEntries<A extends Accessor, C>(
  driver: ObjectStoreDriver<A, C>,
  accessor: A,
  path: PathSpec,
  limit?: number,
): Promise<TreeEntry[] | null> {
  const prefix = kp.applyDir(driver.keyPrefixOf(accessor), path.mountPath)
  const { conn, close } = await driver.connect(accessor)
  const entries: TreeEntry[] = []
  try {
    for await (const entry of driver.listSubtree(conn, prefix)) {
      entries.push(entry)
      if (limit !== undefined && entries.length > limit) return null
    }
  } finally {
    await close()
  }
  return entries
}

/**
 * A listed file's row: the size, time and fingerprint the listing gives, and
 * the content type its name implies; an empty time is none. Mirrors Python's
 * `_file_row`.
 */
function fileRow(
  name: string,
  size: number | null,
  modified: string | undefined,
  fingerprint: string | null,
): FileStat {
  return new FileStat({
    name,
    size,
    modified: modified !== undefined && modified !== '' ? modified : null,
    fingerprint,
    type: FileType.FILE,
    content: contentTypeForPath(name),
  })
}

/** The listed directory's own row, under `''`: its name alone. Mirrors
 * Python's `_root_row`. */
function rootRow(path: PathSpec): FileStat {
  const own = rstripSlash(path.mountPath)
  return new FileStat({
    name: own.slice(own.lastIndexOf('/') + 1) || '/',
    type: FileType.DIRECTORY,
  })
}

/**
 * Build `readTree` over one driver: one recursive listing, and the directory
 * itself under `''`. A file stats as a listing gives it (its size, time and
 * content type); a directory, a marker or a key prefix alike, carries nothing but its name. A
 * marker for `path` itself names no entry. Null, so the walk's readdir and
 * stat answer instead, when nothing is under the prefix, when a row has no
 * size, when a key has an empty segment, and when one name is both a file and
 * a prefix, which a readdir lists as a directory; and null for a subtree of
 * more than `limit` keys. Mirrors Python's `make_read_tree`.
 */
export function makeReadTree<A extends Accessor, C>(driver: ObjectStoreDriver<A, C>): TreeFn<A> {
  return async function readTree(accessor, path, limit) {
    const rows = await collectTreeEntries(driver, accessor, path, limit)
    if (rows === null || rows.length === 0) return null
    const prefix = kp.applyDir(driver.keyPrefixOf(accessor), path.mountPath)
    const found = new Map<string, FileStat>()
    const dirs = new Set<string>()
    for (const row of rows) {
      const raw = row.key.slice(prefix.length)
      const isDir = raw.endsWith('/')
      const rel = rstripSlash(raw)
      if (rel === '') continue
      const parts = rel.split('/')
      if (parts.includes('') || (!isDir && (row.size ?? null) === null)) return null
      for (let depth = 1; depth < parts.length; depth++) dirs.add(parts.slice(0, depth).join('/'))
      if (isDir) {
        dirs.add(rel)
        continue
      }
      found.set(
        rel,
        fileRow(
          parts[parts.length - 1] ?? rel,
          row.size ?? null,
          row.modified,
          row.fingerprint ?? null,
        ),
      )
    }
    for (const rel of dirs) {
      if (found.has(rel)) return null
      found.set(
        rel,
        new FileStat({ name: rel.slice(rel.lastIndexOf('/') + 1), type: FileType.DIRECTORY }),
      )
    }
    found.set('', rootRow(path))
    return found
  }
}

/**
 * The key a walk's order sorts a subtree's entries by, a directory's names
 * sorted and each directory's own entries right after it: the names with `/`
 * before every other character. Mirrors Python's `walk_key`.
 */
export function walkKey(rel: string): string {
  return rel.replaceAll('/', '\0')
}

/**
 * The key a listing in code point order must reach before an entry takes its
 * place in a walk's order: past every key that could still sort ahead of it
 * once `/` sorts first (`a/` keys come after `a.txt` but walk before it), and,
 * for a file, past every key it could prefix, which would make its name a
 * directory, as a readdir lists it. A separator at the start of a segment
 * would create an empty name, so it cannot move a sibling ahead of this one.
 * Mirrors Python's `_settles_at`.
 */
function settlesAt(rel: string, isDir: boolean): string {
  for (let at = 1; at < rel.length; at++) {
    if ((rel[at] ?? '') < '/' && rel[at - 1] !== '/') return `${rel.slice(0, at)}0`
  }
  return isDir ? rel : `${rel}0`
}

/**
 * End a batch every `size` buffered descendants of any open level.
 * Each level consumes its own children immediately. Subtract them and
 * the starting position from the rows sent, modulo the batch size.
 */
export function walkBoundary(size: number): (rel: string) => boolean {
  const ancestors: number[] = []
  let current = 0
  let sent = 0
  return (rel) => {
    let depth = 0
    for (let at = rel.indexOf('/'); at !== -1; at = rel.indexOf('/', at + 1)) depth++
    while (depth > ancestors.length) {
      ancestors.push(current)
      current = sent
    }
    if (depth < ancestors.length) {
      current = ancestors[depth] ?? 0
      ancestors.length = depth
    }
    current = (current + 1) % size
    sent = (sent + 1) % size
    return ancestors.includes(sent)
  }
}

/**
 * Build `walkTree` over one driver: the recursive listing `readTree` takes,
 * handed on as its pages arrive, in a walk's order (`walkKey`), a batch at a
 * time, so a walk that stops early lists no further. Rows are `readTree`'s: a
 * file as the listing gives it, a directory, a marker or a key prefix alike by
 * its name. A name that is both a file and a prefix is the directory a readdir
 * lists; a key with an empty segment names no entry, though the segments before
 * it name directories, as a readdir lists them. A
 * listing read to its end that holds neither, nor a file of no size, and names
 * at least the directory's marker ends with the directory's own row under
 * `''`, as `readTree` answers it: that row vouches for the walk as a whole
 * read, which the mount keeps. Mirrors Python's `make_walk_tree`.
 */
export function makeWalkTree<A extends Accessor, C>(driver: ObjectStoreDriver<A, C>): WalkFn<A> {
  return async function* walkTree(accessor, path, limit) {
    const prefix = kp.applyDir(driver.keyPrefixOf(accessor), path.mountPath)
    const dirs = new Set<string>()
    const files = new Map<string, FileStat>()
    const held: [order: string, settles: string, placed: number, rel: string, row: FileStat][] = []
    let placed = 0
    let listed = false
    let whole = true
    const earlier = (i: number, j: number): boolean => {
      const a = held[i]
      const b = held[j]
      if (a === undefined || b === undefined) return false
      const order = compareCodePoints(a[0], b[0])
      if (order !== 0) return order < 0
      const settles = compareCodePoints(a[1], b[1])
      return settles !== 0 ? settles < 0 : a[2] < b[2]
    }
    const swap = (i: number, j: number): void => {
      const a = held[i]
      const b = held[j]
      if (a === undefined || b === undefined) return
      held[i] = b
      held[j] = a
    }
    const place = (rel: string, row: FileStat, isDir: boolean): void => {
      held.push([walkKey(rel), settlesAt(rel, isDir), placed++, rel, row])
      for (let at = held.length - 1; at > 0 && earlier(at, (at - 1) >> 1); at = (at - 1) >> 1) {
        swap(at, (at - 1) >> 1)
      }
    }
    const take = (): void => {
      const last = held.pop()
      if (last === undefined || held.length === 0) return
      held[0] = last
      for (let at = 0; ;) {
        const left = 2 * at + 1
        let least = at
        if (left < held.length && earlier(left, least)) least = left
        if (left + 1 < held.length && earlier(left + 1, least)) least = left + 1
        if (least === at) return
        swap(at, least)
        at = least
      }
    }
    const directory = (rel: string): void => {
      if (dirs.has(rel)) return
      if (files.delete(rel)) whole = false
      dirs.add(rel)
      const name = rel.slice(rel.lastIndexOf('/') + 1)
      place(rel, new FileStat({ name, type: FileType.DIRECTORY }), true)
    }
    const batchSize = 128
    let batch: [string, FileStat][] = []
    const boundary = limit === undefined ? undefined : walkBoundary(batchSize)
    const settle = (reached: string | null): boolean => {
      for (
        let top = held[0];
        top !== undefined && (reached === null || compareCodePoints(top[1], reached) <= 0);
        top = held[0]
      ) {
        take()
        const [, , , rel, row] = top
        if (row.type === FileType.FILE && files.get(rel) !== row) continue
        files.delete(rel)
        batch.push([rel, row])
        if (boundary?.(rel) === true || batch.length === batchSize) return true
      }
      return limit === undefined && batch.length > 0
    }
    let absent: string | undefined
    const siblings = async (conn: C, key: string): Promise<boolean> => {
      if (files.size === 0 || held.length !== files.size) return false
      const folder = key.slice(0, key.lastIndexOf('/') + 1)
      for (const rel of files.keys()) {
        if (
          rel.slice(0, rel.lastIndexOf('/') + 1) !== folder ||
          compareCodePoints(key, rel + '/') <= 0
        )
          return false
      }
      const late = lateDirs(files.keys(), key)
      const [candidate] = late
      return (
        candidate === undefined ||
        (late.length === 1 &&
          (candidate === absent ||
            !(await provesDirectory(driver, conn, prefix + candidate + '/', path))))
      )
    }
    const { conn, close } = await driver.connect(accessor)
    try {
      for await (const entry of driver.listSubtree(conn, prefix)) {
        const key = entry.key.slice(prefix.length)
        if (limit !== undefined && limit-- <= 0) {
          if (await siblings(conn, key)) {
            while (settle(null)) {
              yield batch
              batch = []
            }
          }
          if (batch.length > 0) yield batch
          throw enotsup(driver.vfs, 'walk_tree', path)
        }
        listed = true
        const rel = rstripSlash(key)
        const parts = rel.split('/')
        if (rel === '') continue
        const empty = parts.indexOf('')
        const parents = empty < 0 ? parts.length - 1 : empty
        for (let depth = 1; depth <= parents; depth++) {
          directory(parts.slice(0, depth).join('/'))
        }
        if (empty >= 0) whole = false
        else if (key.endsWith('/')) directory(rel)
        else if (dirs.has(rel)) whole = false
        else {
          whole &&= entry.size !== undefined
          const row = fileRow(
            parts[parts.length - 1] ?? rel,
            entry.size ?? null,
            entry.modified,
            entry.fingerprint ?? null,
          )
          files.set(rel, row)
          place(rel, row, false)
        }
        while (settle(key)) {
          yield batch
          batch = []
        }
        // Check a stalled run before spending the whole budget on pages
        // a level listing would have to reread.
        if (
          limit !== undefined &&
          held.length >= batchSize &&
          limit <= held.length &&
          held.length <= limit + 1 &&
          absent === undefined
        ) {
          absent = lateDirs([rel], key)[0]
          if (
            absent !== undefined &&
            (await provesDirectory(driver, conn, prefix + absent + '/', path))
          )
            throw enotsup(driver.vfs, 'walk_tree', path)
        }
      }
    } finally {
      await close()
    }
    while (settle(null)) {
      yield batch
      batch = []
    }
    if (batch.length > 0) yield batch
    if (listed && whole) yield [['', rootRow(path)]]
  }
}
