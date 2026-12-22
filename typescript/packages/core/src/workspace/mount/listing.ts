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

import type { IndexCacheStore } from '../../cache/index/store.ts'
import { IndexView } from '../../cache/index/view.ts'
import { entryOrWarm } from '../../cache/index/warm.ts'
import { walkBoundary, walkKey } from '../../core/object_store/fs/readdir.ts'
import { closeQuietly } from '../../io/stream.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { DirListing, FileStat, FileType, type PathSpec } from '../../types.ts'
import { rstripSlash, stripSlash } from '../../utils/slash.ts'
import { WALK_ROWS } from '../planner/constants.ts'

/**
 * The key a mount keeps `path` under in its index: the virtual path, the
 * mount root spelled without its slash. A glob word is keyed as the
 * directory it lists. Mirrors Python's `index_key`.
 */
export function indexKey(prefix: string, path: PathSpec): string {
  const root = rstripSlash(prefix)
  const key = stripSlash((path.pattern !== null ? path.dir : path).vfsPath)
  return key !== '' ? `${root}/${key}` : root || '/'
}

/** The key of the directory holding `key`; the root holds itself. */
export function folderOf(key: string): string {
  return key.slice(0, key.lastIndexOf('/')) || '/'
}

/**
 * Whether `key`'s folder holds a window that does not name it. A window shows
 * everything to show but proves nothing absent: a day it does not list may
 * still be there, and only the backend says. Mirrors Python's
 * `beyond_window`.
 */
export async function beyondWindow(index: IndexCacheStore, key: string): Promise<boolean> {
  const listing = await index.listDir(folderOf(key), key)
  return listing.window === true && listing.entries != null && !listing.entries.includes(key)
}

/**
 * Keep what a backend listed, and answer the children's paths. A plain list is
 * the directory's whole listing. A `DirListing` may also prove descendant
 * listings (`seeds`), be a view rather than the whole directory (`partial`),
 * or prove nothing absent (`window`); each is kept for what it proves, and a
 * seed at the version its listing was read at.
 */
export async function keepListing(
  index: IndexCacheStore,
  key: string,
  listed: readonly FileStat[] | DirListing,
  refill: string | null = null,
  fetched?: Map<string, FileStat | null>,
  seedsCurrent?: () => boolean,
): Promise<string[]> {
  const listing = listed instanceof DirListing ? listed : new DirListing({ entries: listed })
  const accepted = await publishListing(index, key, listing, refill, seedsCurrent)
  const stem = key === '/' ? '' : key
  if (!accepted && fetched !== undefined) {
    const named = new Map(listing.entries.map((row) => [`${stem}/${row.name}`, row]))
    const complete = !listing.partial && !listing.window
    for (const child of [...fetched.keys()]) {
      const row = named.get(child)
      if (row !== undefined) fetched.set(child, row)
      else if (complete) fetched.delete(child)
    }
  }
  return listing.entries.map((row) => `${stem}/${row.name}`)
}

/** Publish a listing and its seeds, returning false if the fetch was retired. */
export async function publishListing(
  index: IndexCacheStore,
  key: string,
  listing: DirListing,
  refill: string | null,
  seedsCurrent?: () => boolean,
): Promise<boolean> {
  const rows: [string, FileStat][] = listing.entries.map((row) => [row.name, row])
  if (refill !== null) {
    const accepted = await index.refillDir(key, rows, refill, null, {
      partial: listing.partial,
      window: listing.window,
      version: listing.version,
    })
    if (accepted === null) return false
  } else if (listing.partial) await index.setPartialDir(key, rows)
  else await index.setDir(key, rows, null, { window: listing.window, version: listing.version })
  const stem = key === '/' ? '' : key
  for (const [relative, children] of listing.seeds) {
    if (seedsCurrent?.() === false) break
    const seeded: [string, FileStat][] = children.map((row) => [row.name, row])
    const folder = `${stem}/${stripSlash(relative)}`
    const options = { window: listing.window, version: listing.version }
    if (refill === null) await index.setDir(folder, seeded, null, options)
    else if (index instanceof IndexView)
      await index.refillDir(folder, seeded, refill, null, options, seedsCurrent)
    else await index.refillDir(folder, seeded, refill, null, options)
  }
  return true
}

/**
 * Whether the stored listing of the path's folder leaves it out without
 * proving it absent: a complete listing the running command did not fetch,
 * which another client may have added the name to since. Mirrors Python's
 * `unproven_miss`.
 */
export async function unprovenMiss(index: IndexCacheStore, key: string): Promise<boolean> {
  const folder = folderOf(key)
  const listing = await index.listDir(folder, key)
  return (
    listing.entries != null &&
    listing.window !== true &&
    !listing.entries.includes(key) &&
    !index.listedThisCommand(folder)
  )
}

/**
 * What is at `key`, as its parent's listing names it, listing the parent
 * through `warm` when no listing proves it; null when nothing is there. `key`
 * is below the mount root, which no listing names.
 */
export async function entryAt(
  index: IndexCacheStore,
  key: string,
  warm: (() => Promise<string[]>) | null,
): Promise<FileStat | null> {
  const row = await entryOrWarm(index, key, warm)
  return row instanceof FileStat ? row : null
}

/**
 * Keep a subtree read as the listings it proves: it names everything below the
 * directory, so it is a complete listing of the directory and of each
 * directory below it. The directory's own stat, which a read may name under
 * `''`, is kept where a stat of it finds it. A folder whose listing is live
 * keeps it: one that landed while the read ran may be newer than the read, and
 * replacing it would report its newer children gone. Mirrors Python's
 * `keep_tree`.
 */
export async function keepTree(
  index: IndexCacheStore,
  key: string,
  tree: ReadonlyMap<string, FileStat>,
  refill: string | null = null,
): Promise<void> {
  const listings = new Map<string, FileStat[]>([['', []]])
  for (const relative of [...tree.keys()].sort(compareCodePoints)) {
    const row = tree.get(relative)
    if (relative !== '' && row !== undefined) addRow(listings, relative, row)
  }
  await keepListings(index, key, listings, tree.get(''), refill)
}

function addRow(listings: Map<string, FileStat[]>, relative: string, row: FileStat): void {
  const folder = relative.substring(0, relative.lastIndexOf('/'))
  let children = listings.get(folder)
  if (children === undefined) {
    children = []
    listings.set(folder, children)
  }
  if (children.at(-1)?.name === row.name) children[children.length - 1] = row
  else children.push(row)
  if (row.type === FileType.DIRECTORY && !listings.has(relative)) listings.set(relative, [])
}

async function keepListings(
  index: IndexCacheStore,
  key: string,
  listings: Map<string, FileStat[]>,
  root: FileStat | undefined,
  refill: string | null,
): Promise<void> {
  if (root !== undefined) await index.put(key, root)
  const base = key === '/' ? '' : key
  for (const [relative, entries] of listings) {
    const folder = relative === '' ? key : `${base}/${relative}`
    if ((await index.listDir(folder)).entries == null) {
      const rows = entries.map((row): [string, FileStat] => [row.name, row])
      if (refill === null) await index.setDir(folder, rows)
      else await index.refillDir(folder, rows, refill)
    }
  }
}

/**
 * Stream a depth-first prefix, charging pending siblings against the same
 * limit. Never pass the cut to later siblings or imply a complete listing.
 * Mirrors Python's `stored_prefix`.
 */
export async function* storedPrefix(
  index: IndexCacheStore,
  key: string,
  limit: number,
): AsyncGenerator<[string, FileStat][]> {
  const pending: [string, Iterator<[string, FileStat]>][] = []
  const boundary = walkBoundary(WALK_ROWS)
  let batch: [string, FileStat][] = []
  let folder = ''
  while (limit > 0) {
    const children = await index.storedTree(
      folder ? `${rstripSlash(key)}/${folder}` : key,
      limit,
      true,
    )
    if (children === null) break
    limit -= children.size
    if (limit === 0) pending.length = 0
    pending.push([folder ? `${folder}/` : '', children.entries()])
    while (pending.length) {
      const frame = pending.at(-1)
      if (frame === undefined) break
      const [base, entries] = frame
      const next = entries.next()
      if (next.done) {
        pending.pop()
        continue
      }
      const [name, row] = next.value
      const rel = base + name
      batch.push([rel, row])
      if (boundary(rel) || batch.length === WALK_ROWS) {
        yield batch
        batch = []
      }
      if (row.type === FileType.DIRECTORY) {
        folder = rel
        break
      }
    }
    if (!pending.length) break
  }
  if (batch.length) yield batch
  throw Object.assign(new Error('cached walk prefix exhausted'), { code: 'ENOTSUP' })
}

/**
 * A subtree read the index keeps, handed on as `walkTree` hands on a listing:
 * in a walk's order, the directory's own row last. Mirrors Python's
 * `stored_walk`.
 */
export function storedWalk(
  tree: ReadonlyMap<string, FileStat>,
): AsyncIterable<[string, FileStat][]> {
  const names = [...tree.keys()]
    .filter((rel) => rel !== '')
    .sort((a, b) => compareCodePoints(walkKey(a), walkKey(b)))
  return {
    [Symbol.asyncIterator]: () => {
      let at = 0
      const boundary = names.length > WALK_ROWS ? walkBoundary(WALK_ROWS) : undefined
      return {
        next: () => {
          if (at > names.length) return Promise.resolve({ done: true, value: undefined })
          const value: [string, FileStat][] = []
          if (at === names.length) {
            at++
            value.push(['', new FileStat({ name: '', type: FileType.DIRECTORY })])
          }
          while (at < names.length) {
            const rel = names[at++]
            if (rel === undefined) break
            const row = tree.get(rel)
            if (row === undefined) continue
            value.push([rel, row])
            if (boundary?.(rel) === true || value.length === WALK_ROWS) break
          }
          return Promise.resolve({ done: false, value })
        },
      }
    },
  }
}

/**
 * A streamed subtree read handed on as it comes, and kept as the listings it
 * proves (`keepTree`) once its backend vouched for it as a whole read: its last
 * row is the directory's own, under `''`, as a `readTree` answer names it.
 * `refill` is the index's refill token, taken before the read began. Mirrors
 * Python's `kept_walk`.
 */
export async function* keptWalk(
  index: IndexCacheStore,
  key: string,
  batches: AsyncIterable<[string, FileStat][]>,
  refill: string | null = null,
): AsyncGenerator<[string, FileStat][]> {
  // Siblings arrive in name order. Only the final batch can prove completeness.
  const listings = new Map<string, FileStat[]>([['', []]])
  let root: FileStat | undefined
  const iterator = batches[Symbol.asyncIterator]()
  try {
    for (;;) {
      const step = await iterator.next()
      if (step.done === true) break
      for (const [rel, row] of step.value) {
        if (rel === '') root = row
        else addRow(listings, rel, row)
      }
      yield step.value
    }
  } finally {
    await closeQuietly(iterator)
  }
  if (root !== undefined) await keepListings(index, key, listings, root, refill)
}
