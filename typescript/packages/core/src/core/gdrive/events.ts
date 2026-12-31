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

import type { GDriveClient } from './client.ts'
import { Delta, FileChangeKind, type PathSpec } from '../../types.ts'
import type { DeltaHook } from '../../events/base.ts'
import {
  changesUnder,
  folderPath,
  justMade,
  lostAt,
  movedBelow,
  settle,
} from '../../events/delta.ts'
import { virtualOf } from '../../events/payload.ts'
import { GoogleApiError } from '../google/errors.ts'
import type { DriveFile } from '../google/types.ts'
import type { DriveApi } from './api.ts'
import { itemsNaming, listedNames, uniqueSharedDriveName, vfsName } from './fs/readdir.ts'
import { rootContext } from './resolve.ts'
import { getLogger } from '../../utils/log.ts'
import { FOLDER_MIME } from '../google/constants.ts'
import { compareCodePoints } from '../../stdlib/str.ts'
import { sortedJson } from '../../stdlib/json.ts'

const logger = getLogger('mirage.core.gdrive.events')

/** What a Drive change-feed checkpoint holds. */
interface FeedState {
  token: string
  seen?: Record<string, string>
  root?: string
  folders?: Record<string, [string, string]>
}

/** What a change-feed checkpoint holds, null for a baseline. Mirrors Python's `_decode`. */
function decode(checkpoint: string | null): FeedState | null {
  if (checkpoint === null) return null
  const data = JSON.parse(checkpoint) as { drive?: Partial<FeedState> } | null
  const state = data?.drive
  return typeof state?.token === 'string' ? (state as FeedState) : null
}

/**
 * Whether a changed item is a folder the hook places by name; a shared drive's
 * root is named by the root listing instead. Mirrors Python's `_is_folder`.
 */
function isFolder(item: DriveFile): boolean {
  if (item.mimeType !== FOLDER_MIME) return false
  return !(item.driveId !== undefined && item.driveId !== '' && (item.parents ?? []).length === 0)
}

/** A virtual path on the mount as a path below its root, '' for the root. */
function relative(root: PathSpec, virtual: string): string {
  const top = virtualOf(root, '')
  const below = top === '/' ? virtual : virtual.slice(top.length)
  return below.replace(/^\/+|\/+$/g, '')
}

/**
 * Where items sit on a Drive mount, found by their parents up to the mount
 * root, for one read. Each folder looked up is kept (the name its folder's
 * listing gives it, and its parent, by id) in `folders`, which the checkpoint
 * carries to the next read. Mirrors Python's `_Places`.
 */
class Places {
  readonly folders: Record<string, [string, string]>
  private readonly drive: DriveApi
  private readonly top: string
  private readonly scoped: boolean
  private drives: Map<string, string> | null = null
  private readonly driveRoots = new Set<string>()

  constructor(
    drive: DriveApi,
    top: string,
    scoped: boolean,
    folders: Record<string, [string, string]>,
  ) {
    this.drive = drive
    this.top = top
    this.scoped = scoped
    this.folders = folders
  }

  /**
   * The folders the checkpoint carries: every one looked up but a shared
   * drive's root, whose name the root listing assigns afresh whenever My
   * Drive's own top entries change.
   */
  kept(): Record<string, [string, string]> {
    return Object.fromEntries(
      Object.entries(this.folders).filter(([id]) => !this.driveRoots.has(id)),
    )
  }

  /** The mount path of the folder an item sits in, '' for the root, null outside. */
  async under(parents: readonly string[]): Promise<string | null> {
    const parent = parents[0]
    if (parent === undefined) return null
    if (parent === this.top) return ''
    return this.folder(parent)
  }

  /** The mount path of a folder, null when it is outside the mount. */
  folder(folderId: string): Promise<string | null> {
    return folderPath(folderId, this.top, this.folders, (id) => this.lookUp(id))
  }

  /** The id of the folder at a mount path, among those looked up, null for none. */
  async folderAt(path: string): Promise<string | null> {
    if (path === '') return this.top
    for (const folderId of Object.keys(this.folders)) {
      if ((await this.folder(folderId)) === path) return folderId
    }
    return null
  }

  /**
   * The name its folder's listing gives `item`: its own, or with its id when a
   * newer item beside it shares it.
   */
  async listed(item: DriveFile, parent: string): Promise<string> {
    const [siblings] = await itemsNaming(
      this.drive,
      parent,
      item.driveId ?? null,
      new Set([vfsName(item)]),
    )
    const names = listedNames(siblings)
    const at = siblings.findIndex((one) => one.id === item.id)
    return names[at] ?? vfsName(item)
  }

  /**
   * A folder's name and parent, null when it is gone; a shared drive's root
   * sits under an unscoped mount's root by the name its listing gives it, and
   * nowhere on a scoped one.
   */
  private async lookUp(folderId: string): Promise<[string, string] | null> {
    let item: DriveFile
    try {
      item = await this.drive.getFile(folderId)
    } catch (err) {
      if (!(err instanceof GoogleApiError) || err.status !== 404) throw err
      logger.debug?.(`drive folder ${folderId} is gone: ${err.message}`)
      return null
    }
    const parents = item.parents ?? []
    if (item.driveId !== undefined && item.driveId !== '' && parents.length === 0) {
      this.driveRoots.add(folderId)
      const name = this.scoped ? '' : await this.driveName(folderId)
      return [name, name !== '' ? this.top : '']
    }
    const parent = parents[0]
    if (parent === undefined) return [vfsName(item), '']
    return [await this.listed(item, parent), parent]
  }

  /** The name the root listing gives a shared drive, '' when it is no longer listed. */
  private async driveName(driveId: string): Promise<string> {
    if (this.drives === null) {
      const taken = new Set(listedNames(await this.drive.listFiles({ folderId: 'root' })))
      this.drives = new Map()
      for (const shared of await this.drive.listSharedDrives()) {
        const name = uniqueSharedDriveName(shared.name, taken)
        taken.add(name)
        this.drives.set(shared.id, name)
      }
    }
    return this.drives.get(driveId) ?? ''
  }
}

/**
 * Checkpointed delta over Drive's change feed.
 *
 * Drive pings a channel with no body, so a ping reads `changes.list` from the
 * page token the last read handed out. A change names an item by id, with its
 * name and parents, so the hook places it by its parents up to the mount
 * root, keeping each folder it has looked up (name and parent, by id) in the
 * checkpoint, where the folders' own changes keep them current. An item whose
 * parents never reach the root is outside the mount. The checkpoint also keeps
 * the path of each item a read placed: one that moves leaves that path, with
 * everything below a folder, and one deleted, trashed or no longer shared
 * leaves it. An item seen for the first time is created when it is as Drive
 * made it (its created and modified times agree) and updated otherwise; one
 * removed before any read
 * placed it names nothing, and is left to the index's expiry. On an unscoped
 * mount, whose root lists the shared drives, a shared drive made, renamed or
 * left reports the root as unknown. Each read first applies the feed's folder
 * renames and moves, so an item listed before its folder is still placed where
 * the folder is now, and a shared drive is named afresh each read, as the root
 * listing may rename it. An item the feed lists more than once is taken at its
 * last change.
 *
 * Mirrors Python `GDriveDeltaHook` (`core/gdrive/events.py`).
 */
export class GDriveDeltaHook implements DeltaHook {
  private readonly client: GDriveClient

  constructor(client: GDriveClient) {
    this.client = client
  }

  async pull(root: PathSpec, checkpoint: string | null): Promise<Delta> {
    const drive = this.client.drive
    const observed = new Date()
    const [folderId] = await rootContext(this.client)
    const scoped = folderId !== 'root'
    const state = decode(checkpoint)
    if (state === null) {
      const token = await drive.startPageToken()
      const top = scoped ? folderId : (await drive.getFile('root')).id
      return new Delta({ changes: [], checkpoint: encode(token, top, {}, {}) })
    }
    const [found, token] = await drive.listChanges(state.token)
    const top = String(state.root)
    const places = new Places(drive, top, scoped, { ...(state.folders ?? {}) })
    const seen: Record<string, string> = { ...(state.seen ?? {}) }
    const changes: [FileChangeKind, string][] = []
    let unknown = false
    const latest = new Map<string, [string, DriveFile | null, boolean]>()
    for (const change of found) {
      if (change.changeType === 'drive') {
        unknown ||= !scoped
        continue
      }
      const itemId = change.fileId
      if (typeof itemId !== 'string') continue
      const item = change.file ?? null
      const gone = change.removed === true || item === null || item.trashed === true
      if (itemId === top) {
        if (gone) changes.push([FileChangeKind.DELETE, virtualOf(root, '')])
        continue
      }
      latest.delete(itemId)
      latest.set(itemId, [itemId, item, gone])
    }
    const entries = [...latest.values()]
    for (const [itemId] of entries) {
      if (!Object.hasOwn(seen, itemId) && Object.hasOwn(places.folders, itemId)) {
        const placed = await places.folder(itemId)
        if (placed !== null) seen[itemId] = virtualOf(root, placed)
      }
    }
    const before = new Places(drive, top, scoped, { ...places.folders })
    for (const [itemId, item, gone] of entries) {
      if (item !== null && isFolder(item)) {
        places.folders[itemId] = [vfsName(item), item.parents?.[0] ?? '']
      } else if (gone) {
        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
        delete places.folders[itemId]
      }
    }
    const moves = new Map<string, string | null>()
    const shares = await Shares.read(drive, places, root, entries, seen)
    for (const [itemId] of entries) {
      const folder = places.folders[itemId]
      const listed = shares.listed.get(itemId)
      if (folder !== undefined && listed !== undefined) folder[0] = listed
    }
    await shares.follow(before, places, root, seen, moves)
    for (const [itemId, item, gone] of entries) {
      let where: string | null = null
      if (item !== null) {
        const base = await places.under(item.parents ?? [])
        const name = shares.listed.get(itemId) ?? vfsName(item)
        if (base !== null) where = virtualOf(root, `${base}/${name}`)
      }
      if (gone && where !== null && !Object.hasOwn(seen, itemId)) seen[itemId] = where
      const now = gone ? null : where
      const made = item !== null && justMade(item.createdTime, item.modifiedTime)
      const was = settle(changes, seen, itemId, now, made)
      if (was !== null && was !== now) moves.set(was, now)
    }
    movedBelow(seen, moves, new Set([...entries.map(([itemId]) => itemId), ...shares.placed]))
    for (const folder of [...shares.crowded].sort(compareCodePoints)) {
      changes.push([FileChangeKind.UNKNOWN, virtualOf(root, folder)])
    }
    const events = changesUnder(root, changes, observed)
    if (unknown) events.push(lostAt(root, observed))
    return new Delta({
      changes: events,
      checkpoint: encode(token, top, places.kept(), seen),
    })
  }
}

/**
 * The id of the folder that was at a mount path when the last read ended: one
 * placed there then, else one there now, null for none. Mirrors Python's
 * `_folder_was`.
 */
async function folderWas(
  places: Places,
  root: PathSpec,
  seen: Readonly<Record<string, string>>,
  path: string,
): Promise<string | null> {
  if (path !== '') {
    for (const folderId of Object.keys(places.folders)) {
      const was = seen[folderId]
      if (was !== undefined && relative(root, was) === path) return folderId
    }
  }
  return places.folderAt(path)
}

/**
 * How the names items share fall in the folders one read touches.
 *
 * Drive lets items of a folder share a name, and a listing names the newest by
 * it and each older one by its id (`listedNames`), so a change to one of them
 * moves the others' paths: a newer one filed takes the name, the newest
 * leaving gives it back. Each folder an item of the read is in, or left, is
 * asked once for the items that decide those names (`itemsNaming`). A folder where an
 * item the feed did not name holds a name beside another, or one the read's
 * newest left, or whose id a touched name spells, is crowded: names moved there
 * past what the feed says, so it is reported UNKNOWN for a fresh inventory.
 * Mirrors Python's `_Shares`.
 */
class Shares {
  readonly listed = new Map<string, string>()
  readonly crowded = new Set<string>()
  readonly placed = new Set<string>()
  private readonly crowdedFolders = new Set<string>()
  private readonly siblings: [string, DriveFile][] = []

  /** Ask each touched folder for the items of the touched names. */
  static async read(
    drive: DriveApi,
    places: Places,
    root: PathSpec,
    entries: readonly [string, DriveFile | null, boolean][],
    seen: Readonly<Record<string, string>>,
  ): Promise<Shares> {
    const shares = new Shares()
    const changed = new Set(entries.map(([itemId]) => itemId))
    const wanted = new Map<string, Set<string>>()
    const left = new Map<string, Set<string>>()
    const corpus = new Map<string, string | null>()
    const want = (into: Map<string, Set<string>>, folder: string, name: string): void => {
      const names = into.get(folder) ?? new Set<string>()
      names.add(name)
      into.set(folder, names)
    }
    for (const [itemId, item, gone] of entries) {
      let slot: [string, string] | null = null
      const parent = item?.parents?.[0]
      if (item !== null && parent !== undefined) {
        const base = await places.under(item.parents ?? [])
        if (base !== null) {
          slot = [parent, vfsName(item)]
          want(wanted, parent, slot[1])
          if (gone) want(left, parent, slot[1])
          corpus.set(parent, item.driveId ?? null)
        }
      }
      const was = seen[itemId]
      if (was === undefined) continue
      const rel = relative(root, was)
      const cut = rel.lastIndexOf('/')
      const oldDir = cut === -1 ? '' : rel.slice(0, cut)
      const oldName = rel.slice(cut + 1)
      const folder = await folderWas(places, root, seen, oldDir)
      const base = folder === null ? null : await places.folder(folder)
      if (folder === null || base === null) {
        shares.crowded.add(oldDir)
        continue
      }
      if (gone || slot?.[0] !== folder || slot[1] !== oldName) {
        want(wanted, folder, oldName)
        want(left, folder, oldName)
        if (!corpus.has(folder)) corpus.set(folder, item?.driveId ?? null)
      }
    }
    for (const [folder, names] of wanted) {
      const [siblings] = await itemsNaming(drive, folder, corpus.get(folder) ?? null, names)
      const held = new Map<string, number>()
      const kept = new Set<string>()
      for (const sibling of siblings) {
        const name = vfsName(sibling)
        held.set(name, (held.get(name) ?? 0) + 1)
        if (!changed.has(sibling.id)) kept.add(name)
      }
      for (const name of names) {
        if (!kept.has(name)) continue
        if ((held.get(name) ?? 0) > 1 || left.get(folder)?.has(name) === true) {
          shares.crowdedFolders.add(folder)
        }
      }
      const listed = listedNames(siblings)
      siblings.forEach((sibling, at) => {
        shares.listed.set(sibling.id, listed[at] ?? vfsName(sibling))
        if (changed.has(sibling.id)) return
        shares.siblings.push([folder, sibling])
        // A touched name may spell this item's alias.
        if ([...names].some((name) => name.includes(`__${sibling.id}`))) {
          shares.crowdedFolders.add(folder)
        }
      })
    }
    return shares
  }

  /**
   * Carry what the read did not name to the names it lists under now: a kept
   * folder's name, and a placed item's path, a folder's new path among `moves`
   * so what it holds follows. Each path it writes is where the item is now, so
   * it joins `placed`, which the read's folder moves leave as it is. A kept
   * folder no read has named is placed first where the last read left it, since
   * paths below it are kept. Every kept folder's name is settled before any
   * path is read, so a path below a folder the read renamed is the folder's new
   * one, and so is a crowded folder's.
   */
  async follow(
    before: Places,
    places: Places,
    root: PathSpec,
    seen: Record<string, string>,
    moves: Map<string, string | null>,
  ): Promise<void> {
    for (const [folder, sibling] of this.siblings) {
      const name = this.listed.get(sibling.id) ?? vfsName(sibling)
      if (!Object.hasOwn(places.folders, sibling.id)) continue
      if (!Object.hasOwn(seen, sibling.id) && Object.hasOwn(before.folders, sibling.id)) {
        const placed = await before.folder(sibling.id)
        if (placed !== null) seen[sibling.id] = virtualOf(root, placed)
      }
      places.folders[sibling.id] = [name, folder]
    }
    for (const folder of this.crowdedFolders) {
      const path = await places.under([folder])
      if (path !== null) this.crowded.add(path)
    }
    for (const [folder, sibling] of this.siblings) {
      const name = this.listed.get(sibling.id) ?? vfsName(sibling)
      const was = seen[sibling.id]
      const base = await places.under([folder])
      if (was === undefined || base === null) continue
      const now = virtualOf(root, `${base}/${name}`)
      this.placed.add(sibling.id)
      if (was === now) continue
      seen[sibling.id] = now
      if (sibling.mimeType === FOLDER_MIME) moves.set(was, now)
    }
  }
}

/** Encode the state the next read starts from. Mirrors Python's `checkpoint`. */
function encode(
  token: string,
  top: string,
  folders: Record<string, [string, string]>,
  seen: Record<string, string>,
): string {
  return sortedJson({ drive: { token, root: top, folders, seen } })
}

export function buildDeltaHook(client: GDriveClient): DeltaHook {
  return new GDriveDeltaHook(client)
}
