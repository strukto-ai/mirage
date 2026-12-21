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

import type { GoogleApiAccessor } from '../../accessor/google_api.ts'
import { Delta, type FileChangeKind, type PathSpec } from '../../types.ts'
import { mountPrefixOf } from '../../utils/key_prefix.ts'
import { sortedJson } from '../../utils/sort.ts'
import type { DeltaHook } from '../../events/base.ts'
import { changesUnder, justMade, lostAt, settle } from '../../events/delta.ts'
import type { DriveFile } from './drive.ts'
import { appCorpus } from './entry.ts'

/** What a Drive change-feed checkpoint holds. */
export interface FeedState {
  token: string
  app?: string
  seen?: Record<string, string>
  root?: string
  folders?: Record<string, [string, string]>
}

/** What a Drive change-feed checkpoint holds, null for a baseline. Mirrors Python `feed_state`. */
export function feedState(checkpoint: string | null): FeedState | null {
  if (checkpoint === null) return null
  const data = JSON.parse(checkpoint) as { drive?: Partial<FeedState> } | null
  const state = data?.drive
  if (state === undefined || typeof state.token !== 'string') return null
  return state as FeedState
}

/** Encode a Drive change-feed checkpoint. Mirrors Python `feed_checkpoint`. */
export function feedCheckpoint(state: FeedState): string {
  return sortedJson({ drive: state })
}

/**
 * Checkpointed delta of a Google app mount over Drive's change feed.
 *
 * Drive pings a channel with no body, so a ping reads `changes.list` from the
 * page token the last read handed out, keeping the changes to the app's files.
 * Each goes under `owned` if the account is among its owners and `shared`
 * otherwise, named by title, id and modified day. The checkpoint keeps the
 * path of each file a read placed, so an edit on another day or a new title
 * moves it from the name it had, and a file deleted, trashed or no longer
 * shared leaves it. A file seen for the first time is created when it is as
 * Drive made it (its created and modified times agree) and updated otherwise;
 * the name it had before is left to the corpus listing the update evicts.
 * A checkpoint without this app's ownership rules or a removal with
 * neither a known path nor a file type calls for a fresh inventory.
 *
 * Mirrors Python `AppDeltaHook` (`core/google/events.py`).
 */
export class AppDeltaHook implements DeltaHook {
  private readonly accessor: GoogleApiAccessor
  private readonly mime: string
  private readonly makeFilename: (title: string, id: string, modified?: string) => string

  constructor(
    accessor: GoogleApiAccessor,
    mime: string,
    makeFilename: (title: string, id: string, modified?: string) => string,
  ) {
    this.accessor = accessor
    this.mime = mime
    this.makeFilename = makeFilename
  }

  async pull(root: PathSpec, checkpoint: string | null): Promise<Delta> {
    const drive = this.accessor.drive
    const observed = new Date()
    const state = feedState(checkpoint)
    if (state?.app !== this.mime) {
      const token = await drive.startPageToken()
      return new Delta({
        changes: checkpoint === null ? [] : [lostAt(root, observed)],
        checkpoint: feedCheckpoint({ app: this.mime, token, seen: {} }),
      })
    }
    const [found, token] = await drive.listChanges(state.token)
    const prefix = mountPrefixOf(root.virtual, root.vfsPath)
    const seen: Record<string, string> = { ...(state.seen ?? {}) }
    const changes: [FileChangeKind, string][] = []
    let unknown = false
    for (const change of found) {
      const itemId = change.fileId
      if (typeof itemId !== 'string') continue
      const item = change.file
      if (item?.mimeType !== this.mime) {
        if (change.removed === true) {
          const was = settle(changes, seen, itemId, null, false)
          if (was === null && !item?.mimeType) unknown = true
        }
        continue
      }
      const path = this.path(prefix, item)
      if (change.removed === true || item.trashed === true) {
        if (!Object.hasOwn(seen, itemId)) seen[itemId] = path
        settle(changes, seen, itemId, null, false)
        continue
      }
      settle(changes, seen, itemId, path, justMade(item.createdTime, item.modifiedTime))
    }
    const events = changesUnder(root, changes, observed)
    if (unknown) events.push(lostAt(root, observed))
    return new Delta({
      changes: events,
      checkpoint: feedCheckpoint({ app: this.mime, token, seen }),
    })
  }

  /** Where the app lists `item`. */
  private path(prefix: string, item: DriveFile): string {
    const corpus = appCorpus(item)
    const name = this.makeFilename(item.name, item.id, item.modifiedTime ?? '')
    return `${prefix}/${corpus}/${name}`
  }
}

/** The delta hook of a Google app mount (`AppDeltaHook`). Mirrors Python's `app_delta_hook`. */
export function appDeltaHook(
  accessor: GoogleApiAccessor,
  mime: string,
  makeFilename: (title: string, id: string, modified?: string) => string,
): DeltaHook {
  return new AppDeltaHook(accessor, mime, makeFilename)
}
