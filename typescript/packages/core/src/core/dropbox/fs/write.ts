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

import { CONDITION_SUPPORT } from '../constants.ts'
import { requireSupported } from '../../../cache/context.ts'
import { chunks } from '../../../io/cooperative.ts'
import type { ByteSource } from '../../../io/types.ts'
import { closeQuietly } from '../../../io/stream.ts'
import type { ReplaceRequest, WriteCondition } from '../../../cache/types.ts'
import type { DropboxAccessor } from '../../../accessor/dropbox.ts'
import { nativeCondition, writeCondition } from '../../../cache/context.ts'
import { record, startOp } from '../../../observe/context.ts'
import type { FileStat, PathSpec } from '../../../types.ts'
import { uploadStat } from '../../../utils/upload.ts'
import { lookup, refused, type DropboxEntry } from '../api.ts'
import { liveOf } from '../fingerprint.ts'
import { dropboxUpload } from '../client.ts'
import { checkPath, dropboxPathOf } from '../paths.ts'
import { statFromEntry } from './readdir.ts'

// Uploads a body as it is read (see `dropboxUpload`); `signal` stops the
// read. A held version costs one get_metadata and goes out as the file's rev
// in `update` mode. Answers the stored file's stat, null for a reply that
// names none.
export async function write(
  accessor: DropboxAccessor,
  path: PathSpec,
  data: ByteSource,
  signal?: AbortSignal,
): Promise<FileStat | null> {
  let condition: WriteCondition
  try {
    condition = await writeCondition(path, 'put')
    await checkPath(accessor, path)
  } catch (error) {
    await closeQuietly(data)
    throw error
  }
  return uploadPrepared(accessor, path, data, condition, signal)
}

export async function replace(
  accessor: DropboxAccessor,
  request: ReplaceRequest,
  signal?: AbortSignal,
): Promise<FileStat | null> {
  try {
    await checkPath(accessor, request.path)
    requireSupported(CONDITION_SUPPORT, 'dropbox', request.path, 'put', request.condition)
  } catch (error) {
    await closeQuietly(request.body)
    throw error
  }
  return uploadPrepared(accessor, request.path, request.body, request.condition, signal)
}

async function uploadPrepared(
  accessor: DropboxAccessor,
  path: PathSpec,
  data: ByteSource,
  cond: WriteCondition,
  signal?: AbortSignal,
): Promise<FileStat | null> {
  const tm = accessor.tokenManager
  const apiPath = dropboxPathOf(accessor, path)
  let size = 0
  let started = false as boolean
  async function* counted(): AsyncIterable<Uint8Array> {
    started = true
    for await (const part of chunks(data, signal)) {
      size += part.byteLength
      yield part
    }
  }
  let entry: unknown
  let timer: ReturnType<typeof startOp>
  try {
    requireSupported(CONDITION_SUPPORT, 'dropbox', path, 'put', cond)
    let rev: string | null = null
    if (cond.kind === 'match' && cond.version !== '') {
      rev = await nativeCondition(path, cond, liveOf(await lookup(tm, apiPath)), 'put')
    }
    timer = startOp()
    try {
      entry = await dropboxUpload(tm, apiPath, counted(), rev, cond.kind === 'absent', signal)
    } catch (err) {
      throw (await refused(path, err, cond, rev)) ?? err
    }
  } catch (error) {
    // A body the upload began reading is closed by that read (`chunks`),
    // which leaves a pull an abort cut short unawaited; one never read is
    // closed here.
    if (!started) await closeQuietly(data)
    throw error
  }
  const stored = uploadStat(entry as DropboxEntry | null, statFromEntry, path.virtual)
  record('write', path.virtual, 'dropbox', size, timer, {
    fingerprint: stored?.fingerprint ?? null,
  })
  return stored
}
