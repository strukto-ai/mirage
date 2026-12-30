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
import { isFsError } from '../../errors/fs.ts'
import { type FileStat, FileType, type PathSpec } from '../../types.ts'
import { mountedPath } from '../../utils/key_prefix.ts'
import { stripSlash } from '../../utils/slash.ts'
import { compareCodePoints } from '../../utils/sort.ts'
import { GoogleApiError } from '../google/errors.ts'
import type { DriveFile } from '../google/types.ts'
import { rootContext } from './resolve.ts'
import { listedNames, vfsName } from './fs/readdir.ts'
import { listLevel } from './fs/tree.ts'
import { getLogger } from '../../utils/log.ts'
import { FOLDER_MIME } from '../google/constants.ts'
import { PARENTS_PER_QUERY } from './constants.ts'

const logger = getLogger('mirage.core.gdrive.search')

// Drive keeps an amount as one word, so 45 does not find 45.00, nor 250 1,250,
// where grep -w does.
const NUMBER = /(?<!\S)\$?[\d.,]*\d[\d.,]*(?!\S)/

/**
 * Batch folders one level at a time with `listLevel`. Visit children in
 * listing order so each search result uses the same path as `readdir`,
 * including the alias of any duplicate name. Mirrors Python's `iter_tree`.
 */
export async function* iterTree(
  client: GDriveClient,
  path: PathSpec,
  folderId: string,
  driveId: string | null,
): AsyncIterable<[string, DriveFile, boolean]> {
  let level: [string, string, string | null][] = [[path.vfsPath, folderId, driveId]]
  while (level.length > 0) {
    const children = await listLevel(
      client,
      level.map(([, fid, did]) => [fid, did] as const),
    )
    const below: [string, string, string | null][] = []
    for (const [rel, fid, did] of level) {
      const items = children.get(fid) ?? []
      const names = listedNames(items)
      const named = items
        .map((item, at) => [names[at] ?? vfsName(item), item] as const)
        .sort((a, b) => compareCodePoints(a[0], b[0]))
      for (const [name, item] of named) {
        const childRel = rel !== '' ? `${rel}/${name}` : name
        const isDir = item.mimeType === FOLDER_MIME
        yield [childRel, item, isDir]
        if (isDir) below.push([childRel, item.id, item.driveId ?? did])
      }
    }
    level = below
  }
}

/**
 * The files under `under` Drive full-text search names. The folder is walked
 * by id and Drive is asked which files in the walked folders hold the text.
 * Null when a listing or the search fails or times out, nothing is found,
 * Drive skips a corpus, the scope is not a folder, or the text holds a plain
 * number.
 *
 * Drive searches the text it extracted, not the bytes grep reads, so the
 * answer can leave out a file that holds the text: a Docs, Sheets or Slides
 * file (its JSON keys and ids), an office file, PDF or archive, the end of a
 * large file, a word Drive splits differently (`foo.bar`), or a recent write.
 * Mirrors Python's `files_containing`.
 */
export async function filesContaining(
  client: GDriveClient,
  text: string,
  under: PathSpec,
  entry: FileStat | null | undefined,
): Promise<PathSpec[] | null> {
  if (NUMBER.test(text)) return null
  let root: string
  let driveId: string | null
  if (stripSlash(under.vfsPath) === '') {
    ;[root, driveId] = await rootContext(client)
  } else if (entry?.type !== FileType.DIRECTORY) {
    return null
  } else {
    root = entry.extra.file_id as string
    const entryDriveId = entry.extra.drive_id
    driveId = typeof entryDriveId === 'string' ? entryDriveId : null
  }
  const drive = client.drive
  const found: PathSpec[] = []
  try {
    const folders = [root]
    const files = new Map<string, PathSpec[]>()
    for await (const [rel, item, isDir] of iterTree(client, under, root, driveId)) {
      if (isDir) folders.push(item.id)
      else files.set(item.id, [...(files.get(item.id) ?? []), mountedPath(under, `/${rel}`)])
    }
    for (let start = 0; start < folders.length; start += PARENTS_PER_QUERY) {
      const parents = folders.slice(start, start + PARENTS_PER_QUERY)
      const answer = await drive.searchFiles(text, parents)
      if (!answer.complete) return null
      for (const id of answer.ids) found.push(...(files.get(id) ?? []))
    }
  } catch (err) {
    // fetch rejects with a TypeError when the connection fails and a
    // DOMException when its timeout aborts it
    const failed =
      isFsError(err) ||
      err instanceof GoogleApiError ||
      err instanceof TypeError ||
      err instanceof DOMException
    if (!failed) throw err
    logger.debug?.(`drive search failed (${String(err)}); reading every file`)
    return null
  }
  return found.length > 0 ? found : null
}
