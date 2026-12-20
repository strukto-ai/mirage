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

import type { BoxAccessor } from '../../../accessor/box.ts'
import { conditioned, settleAfter, heldVersions, keepRefused } from '../../../cache/context.ts'
import { liftLost, lostCount, record, startOp } from '../../../observe/context.ts'
import type { PathSpec } from '../../../types.ts'
import type { Handed } from '../../../vfs/types.ts'
import { childSpec } from '../../../utils/key_prefix.ts'
import { enoent, enotdir, enotempty } from '../../../errors/fs.ts'
import { BoxApiError, type BoxTokenManager } from '../client.ts'
import { type BoxItem, deleteFile, deleteFolder, deleteWebLink, listFolderItems } from '../api.ts'
import { GONE_STATUS, LOST_STATUS, CONFLICT_STATUS } from '../constants.ts'
import { liveOf } from '../fingerprint.ts'
import { liveItemOf, pathParts } from '../resolve.ts'
import { deleteResolved } from './unlink.ts'
import { getLogger } from '../../../utils/log.ts'

const logger = getLogger('mirage.core.box.fs.rmdir')

export async function rmdir(
  accessor: BoxAccessor,
  path: PathSpec,
  handed: Handed = {},
): Promise<void> {
  const item = await liveItemOf(accessor, path, handed.entry)
  if (item === null) throw enoent(path.virtual)
  if (item.type !== 'folder') throw enotdir(path.virtual)
  await deleteEmptyFolder(accessor.tokenManager, item.id, path)
}

/**
 * Delete a folder only if it is empty: Box's 409 becomes ENOTEMPTY. Mirrors
 * Python's `delete_empty_folder`.
 */
export async function deleteEmptyFolder(
  tm: BoxTokenManager,
  folderId: string,
  path: PathSpec,
): Promise<void> {
  try {
    await deleteFolder(tm, folderId, false)
  } catch (err) {
    if (err instanceof BoxApiError && err.status === CONFLICT_STATUS) throw enotempty(path)
    throw err
  }
}

/** Delete a web link plainly, since it holds no content. Mirrors Python's `_delete_link`. */
async function deleteLink(tm: BoxTokenManager, linkId: string, path: PathSpec): Promise<void> {
  try {
    await deleteWebLink(tm, linkId)
  } catch (err) {
    if (!(err instanceof BoxApiError) || err.status !== GONE_STATUS) throw err
    logger.debug?.(`${path.virtual} already gone: ${String(err)}`)
  }
}

/**
 * Delete a folder file by file, each held to the version read or listed. A file
 * that changed stays, with the folders above it. Returns whether the folder
 * itself was deleted.
 */
async function deleteTree(
  accessor: BoxAccessor,
  folder: BoxItem,
  path: PathSpec,
  lost: [PathSpec, string | null][],
): Promise<boolean> {
  const tm = accessor.tokenManager
  const kids = await listFolderItems(tm, folder.id)
  const walk = kids.map((kid) => [kid, childSpec(path, kid.name)] as const)
  const held = await heldVersions(walk.map(([, spec]) => spec))
  let emptied = true
  for (const [i, [kid, spec]] of walk.entries()) {
    if (kid.type === 'folder') {
      emptied = (await deleteTree(accessor, kid, spec, lost)) && emptied
      continue
    }
    if (kid.type === 'web_link') {
      await deleteLink(tm, kid.id, spec)
      continue
    }
    const live = liveOf(kid)
    const want = held[i] ?? live?.content ?? null
    if (want !== live?.content) {
      lost.push([spec, want])
      emptied = false
      continue
    }
    try {
      await deleteFile(tm, kid.id, want !== null ? live.native : null)
    } catch (err) {
      if (!(err instanceof BoxApiError)) throw err
      if (err.status === GONE_STATUS) {
        logger.debug?.(`${spec.virtual} already gone: ${String(err)}`)
        continue
      }
      if (err.status !== LOST_STATUS) throw err
      lost.push([spec, want])
      emptied = false
    }
  }
  if (!emptied) return false
  await deleteEmptyFolder(tm, folder.id, path)
  return true
}

/** Delete `item`: a file alone, a folder walked or whole. Mirrors Python's `_remove`. */
async function remove(
  accessor: BoxAccessor,
  path: PathSpec,
  item: BoxItem,
  lost: [PathSpec, string | null][],
): Promise<boolean> {
  if (item.type !== 'folder') await deleteResolved(accessor, path, item)
  else if (conditioned(path, 'delete')) await deleteTree(accessor, item, path, lost)
  else await deleteFolder(accessor.tokenManager, item.id, true)
  return true
}

/**
 * Remove a file or folder; a conditional mount walks it file by file. Mirrors
 * Python's `rm_r`.
 */
export async function rmR(
  accessor: BoxAccessor,
  path: PathSpec,
  handed: Handed = {},
): Promise<void> {
  if (pathParts(path).length === 0) return
  const item = await liveItemOf(accessor, path, handed.entry)
  if (item === null) throw enoent(path.virtual)
  const upto = lostCount()
  const timer = startOp()
  const lost: [PathSpec, string | null][] = []
  await settleAfter(
    () => remove(accessor, path, item, lost),
    async (done) => {
      record('rm_r', path.virtual, 'box', 0, timer)
      const refusal = await keepRefused(lost)
      if (done === true && refusal !== null) throw refusal
    },
  )
  liftLost(path, upto, true)
}
